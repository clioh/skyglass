#!/usr/bin/env python3
"""SkyGlass voice listener: microphone -> wake word -> speech to text -> (backend) -> speech.

Spawned by the backend as a child process and driven over stdio:
stdout carries protocol events (one JSON object per line), stdin carries
commands, and all logging goes to stderr. Fully offline: no network, no
audio written to disk, no ports. See README.md for the protocol.

    listener.py --wake-word "hey mirror" [--input-device NAME] [--output-device NAME]
                [--models-dir DIR]
    listener.py --check                 # imports + model files, one JSON line
    listener.py --list-devices [--json]
    listener.py --wav FILE [--no-playback]   # a WAV file as the microphone (dev/test)
    listener.py --interactive           # mic open now, repeats what it heard
"""

from __future__ import annotations

import argparse
import json
import logging
import queue
import signal
import sys
import threading
import time
from pathlib import Path
from typing import Any, Dict, Optional

VERSION = "0.1.0"
HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:  # sibling modules, also under `python -I`
    sys.path.insert(0, str(HERE))

log = logging.getLogger("skyglass.voice")

MAX_LINE = 64 * 1024
MAX_QUEUED_FRAMES = 400   # ~13 s of 32 ms frames; older audio is dropped beyond that


class Output:
    """Protocol writer: one compact JSON object per line on stdout, flushed."""

    def __init__(self, stream=None):
        self.stream = stream or sys.stdout
        self.lock = threading.Lock()
        self.broken = False

    def event(self, obj: Dict[str, Any]) -> None:
        line = json.dumps(obj, separators=(",", ":"))
        with self.lock:
            if self.broken:
                return
            try:
                self.stream.write(line + "\n")
                self.stream.flush()
            except (BrokenPipeError, OSError, ValueError):
                self.broken = True


def setup_logging(verbose: bool) -> None:
    logging.basicConfig(
        level=logging.DEBUG if verbose else logging.INFO,
        stream=sys.stderr,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )


# --------------------------------------------------------------------- --check
def run_check(models_dir: Path, wake_word: Optional[str]) -> int:
    def fail(msg: str) -> int:
        print(json.dumps({"ok": False, "error": msg}, separators=(",", ":")), flush=True)
        return 1

    if wake_word is not None:
        # Exactly what startup does (run() builds the same WakeMatcher). Checked
        # first: the phone shows this sentence under the wake phrase field.
        from wake import WakeMatcher, WakeWordError
        try:
            WakeMatcher(wake_word)
        except WakeWordError as exc:
            return fail(str(exc))
    try:
        import numpy  # noqa: F401
    except ImportError as exc:
        return fail(f"numpy not installed: {exc}")
    try:
        import sherpa_onnx  # noqa: F401
    except ImportError as exc:
        return fail(f"sherpa-onnx not installed: {exc}")
    try:
        import sounddevice  # noqa: F401
    except ImportError as exc:
        return fail(f"sounddevice not installed: {exc}")
    except OSError as exc:
        return fail(f"PortAudio library not found (install libportaudio2): {exc}")
    try:
        import engines  # noqa: F401
    except Exception as exc:  # noqa: BLE001
        return fail(f"cannot import the speech engines: {exc}")
    from fetch_models import FetchError, load_manifest, missing_files
    try:
        models = load_manifest()
    except (FetchError, OSError, ValueError) as exc:
        return fail(f"models.json: {exc}")
    for model in models:
        bad = missing_files(model, models_dir)
        if bad:
            return fail(f"model {model['id']} incomplete in {models_dir} (missing or wrong size: "
                        f"{', '.join(bad)}); run fetch_models.py")
    import sherpa_onnx as so
    print(json.dumps({"ok": True, "version": VERSION, "sherpa_onnx": getattr(so, "__version__", ""),
                      "models": [m["id"] for m in models]}, separators=(",", ":")), flush=True)
    return 0


# --------------------------------------------------------------------- --list-devices
def run_list_devices(as_json: bool) -> int:
    try:
        from audio_io import list_devices
        devices = list_devices()
    except OSError as exc:
        print(f"PortAudio library not found (install libportaudio2): {exc}", file=sys.stderr)
        return 1
    if as_json:
        print(json.dumps(devices), flush=True)
        return 0
    for kind, title in (("inputs", "Input devices (microphones)"), ("outputs", "Output devices (speakers)")):
        print(title + ":")
        if not devices[kind]:
            print("  (none)")
        for d in devices[kind]:
            mark = "*" if d["default"] else " "
            print(f" {mark}{d['index']:3d}  {d['name']}  [{d['hostapi']}, {d['channels']} ch, "
                  f"{int(d['default_samplerate'])} Hz]")
        print()
    print("* = default. --input-device/--output-device take an index, a name or part of one.")
    return 0


# --------------------------------------------------------------------- main loop
class TimedAsr:
    """Logs how long each transcription takes (never the text: room speech is private)."""

    def __init__(self, asr):
        self.asr = asr

    def transcribe(self, samples) -> str:
        t0 = time.monotonic()
        text = self.asr.transcribe(samples)
        log.debug("transcribed %.2fs of audio in %.3fs", len(samples) / 16000, time.monotonic() - t0)
        return text


def _stdin_reader(q: "queue.Queue", stdin) -> None:
    buf = stdin.buffer if hasattr(stdin, "buffer") else stdin
    skipping = False
    try:
        while True:
            raw = buf.readline(MAX_LINE)
            if not raw:
                break
            if not raw.endswith(b"\n") and len(raw) >= MAX_LINE:
                skipping = True  # over-long line: drop it up to the next newline
                continue
            if skipping:
                skipping = False
                continue
            q.put(("line", raw.decode("utf-8", errors="replace")))
    except (OSError, ValueError):
        pass
    q.put(("eof",))


def run(args) -> int:
    out = Output()
    from wake import WakeMatcher, WakeWordError
    try:
        wake = WakeMatcher(args.wake_word)
    except WakeWordError as exc:
        out.event({"event": "error", "code": "model", "message": str(exc)})
        log.error("%s", exc)
        return 2

    log.info("loading models from %s", args.models_dir)
    t0 = time.monotonic()
    try:
        from engines import Engines
        eng = Engines(args.models_dir)
    except Exception as exc:  # noqa: BLE001 - missing files, broken install, bad model
        out.event({"event": "error", "code": "model", "message": f"cannot load models: {exc}"})
        log.error("cannot load models: %s", exc)
        return 2
    log.info("models loaded in %.1fs", time.monotonic() - t0)

    from audio_io import Microphone, Speaker, WavMic
    from voice_core import Core

    q: "queue.Queue" = queue.Queue()
    stop = threading.Event()

    def on_signal(signum, frame):
        stop.set()
        q.put(("stop",))

    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)

    def on_frame(frame):
        if q.qsize() < MAX_QUEUED_FRAMES:
            q.put_nowait(("frame", frame))

    speaker = Speaker(eng.tts, args.output_device, playback=not args.no_playback,
                      on_done=lambda sid: q.put(("spoken", sid)),
                      on_error=lambda msg: q.put(("audio_error", msg)))
    if args.wav:
        mic = WavMic(args.wav, eng.vad.frame_samples)
    else:
        mic = Microphone(args.input_device, eng.vad.frame_samples, on_frame=on_frame,
                         on_lost=lambda msg: q.put(("mic_lost", msg)),
                         has_other_streams=lambda: speaker.has_stream)

    say_ids = iter(range(1, 1 << 30))

    def emit(obj: Dict[str, Any]) -> None:
        out.event(obj)
        if args.interactive and obj.get("event") == "utterance":
            text = obj.get("text") or ""
            reply = f"You said: {text}" if text else "Sorry, I didn't catch that."
            q.put(("line", json.dumps({"cmd": "say", "id": next(say_ids), "text": reply})))

    core = Core(emit=emit, mic=mic, speaker=speaker, vad=eng.vad, asr=TimedAsr(eng.asr),
                wake=wake, clock=time.monotonic)

    input_name = mic.name if args.wav else mic.describe()
    out.event({"event": "ready", "wake_word": wake.phrase, "input": input_name})
    threading.Thread(target=_stdin_reader, args=(q, sys.stdin), name="stdin", daemon=True).start()

    if args.wav or args.interactive:
        core.set_listening(True)

    wav_done = False
    stdin_closed = False
    last_alive_check = time.monotonic()

    def handle(item) -> bool:
        """Process one queue item; False means shut down."""
        nonlocal stdin_closed
        kind = item[0]
        if kind == "frame":
            if mic.is_open:
                core.feed(item[1])
        elif kind == "line":
            core.handle_line(item[1])
        elif kind == "spoken":
            core.on_spoken(item[1])
        elif kind == "mic_lost":
            core.on_mic_lost(item[1])
        elif kind == "audio_error":
            out.event({"event": "error", "code": "audio", "message": item[1]})
        elif kind == "eof":
            if not args.wav:
                log.info("stdin closed; exiting")
                return False
            stdin_closed = True  # WAV mode: nothing more will arrive, finish the file
            if core.phase == "waiting":
                core.resume()
        elif kind == "stop":
            log.info("signal received; exiting")
            return False
        return True

    code = 0
    try:
        running = True
        while running and not stop.is_set() and not out.broken:
            if args.wav and not wav_done and core.wants_audio:
                while running:
                    try:
                        running = handle(q.get_nowait())
                    except queue.Empty:
                        break
                if not running:
                    break
                frame = mic.next_frame()
                if frame is None:
                    wav_done = True
                    core.end_of_input()
                else:
                    core.feed(frame)
                core.tick()
                continue
            try:
                item = q.get(timeout=0.1)
            except queue.Empty:
                item = None
            if item is not None:
                running = handle(item)
            if args.wav and stdin_closed and core.phase == "waiting":
                core.resume()  # no backend left to answer
            core.tick()
            now = time.monotonic()
            if not args.wav and now - last_alive_check >= 1.0:
                last_alive_check = now
                mic.check_alive()
            if args.wav and wav_done and core.idle and q.empty():
                if stdin_closed or core.phase == "listening":
                    break
    finally:
        try:
            core.set_listening(False)  # releases the microphone
        except Exception:  # noqa: BLE001
            log.exception("closing microphone failed")
        speaker.shutdown()
    return code


def build_parser() -> argparse.ArgumentParser:
    from fetch_models import default_models_dir
    ap = argparse.ArgumentParser(description="SkyGlass on-device voice listener (stdio protocol).")
    ap.add_argument("--wake-word", default=None, help='wake phrase (default "hey mirror")')
    ap.add_argument("--input-device", default=None, help="microphone: index, name or part of a name")
    ap.add_argument("--output-device", default=None, help="speaker: index, name or part of a name")
    ap.add_argument("--models-dir", type=Path, default=None,
                    help=f"model files (default {default_models_dir()})")
    ap.add_argument("--check", action="store_true", help="verify install and models, print one JSON line")
    ap.add_argument("--list-devices", action="store_true", help="print audio devices")
    ap.add_argument("--json", action="store_true", help="with --list-devices: JSON output")
    ap.add_argument("--wav", type=Path, default=None, help="use a WAV file as the microphone (dev/test)")
    ap.add_argument("--no-playback", action="store_true", help="synthesise speech but do not play it")
    ap.add_argument("--interactive", action="store_true",
                    help="open the microphone now and repeat each utterance back (no backend)")
    ap.add_argument("--verbose", "-v", action="store_true", help="debug logging (includes transcripts)")
    ap.add_argument("--version", action="version", version=VERSION)
    return ap


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    setup_logging(args.verbose)
    from fetch_models import default_models_dir
    from wake import DEFAULT_WAKE_WORD
    args.models_dir = (args.models_dir or default_models_dir()).resolve()
    if args.check:
        return run_check(args.models_dir, args.wake_word)
    if args.list_devices:
        return run_list_devices(args.json)
    if args.wake_word is None:
        args.wake_word = DEFAULT_WAKE_WORD
    if args.wav is not None and not args.wav.is_file():
        print(f"error: {args.wav} not found", file=sys.stderr)
        return 2
    return run(args)


if __name__ == "__main__":
    sys.exit(main())
