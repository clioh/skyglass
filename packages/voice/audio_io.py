"""Audio in and out: microphone (PortAudio via sounddevice), WAV file source,
speaker thread with sentence streaming, wake chime, device listing.

``sounddevice`` is imported lazily so the pure parts (resampler, frame
assembler, chime, WAV reader) work and are testable without PortAudio.

Microphone audio is never written to disk: frames live in memory only.
"""

from __future__ import annotations

import logging
import os
import queue
import threading
import time
import wave
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

import numpy as np

from voice_core import MicError

log = logging.getLogger("skyglass.voice")

SAMPLE_RATE = 16000
CHIME_S = 0.18
# One lock around every PortAudio open/close/re-initialise: re-scanning
# devices while another stream is being opened crashes PortAudio.
PA_LOCK = threading.RLock()


def _sd():
    import sounddevice  # noqa: WPS433 - optional at import time (needs libportaudio2)
    return sounddevice


# --------------------------------------------------------------------- DSP
class Resampler:
    """Streaming resampler (windowed-sinc low-pass + linear interpolation).

    Good enough for speech at 16 kHz and for playing 22.05 kHz speech on a
    48 kHz device; keeps state across blocks so there are no seams.
    """

    def __init__(self, src_rate: int, dst_rate: int, taps: int = 63):
        self.src = int(src_rate)
        self.dst = int(dst_rate)
        self.step = self.src / self.dst
        self._pos = 0.0          # read position in the filtered stream, relative to _buf[0]
        self._buf = np.zeros(0, dtype=np.float32)
        if self.dst < self.src:
            cutoff = 0.45 * self.dst / self.src  # cycles per input sample
            n = np.arange(taps) - (taps - 1) / 2
            h = 2 * cutoff * np.sinc(2 * cutoff * n) * np.hamming(taps)
            self._fir = (h / h.sum()).astype(np.float32)
            self._hist = np.zeros(taps - 1, dtype=np.float32)
        else:
            self._fir = None
            self._hist = None

    def process(self, x: np.ndarray) -> np.ndarray:
        x = np.asarray(x, dtype=np.float32).reshape(-1)
        if self.src == self.dst:
            return x.copy()
        if self._fir is not None:
            ext = np.concatenate([self._hist, x])
            self._hist = ext[-(len(self._fir) - 1):].copy()
            x = np.convolve(ext, self._fir, mode="valid").astype(np.float32)
        buf = np.concatenate([self._buf, x])
        if len(buf) < 2:
            self._buf = buf
            return np.zeros(0, dtype=np.float32)
        last = len(buf) - 1  # interpolating at p needs buf[floor(p)] and buf[floor(p) + 1]
        count = int(np.ceil((last - self._pos) / self.step)) if self._pos < last else 0
        pos = self._pos + self.step * np.arange(count)
        pos = pos[pos < last]
        if len(pos) == 0:
            self._buf = buf
            return np.zeros(0, dtype=np.float32)
        i = pos.astype(np.int64)
        frac = (pos - i).astype(np.float32)
        out = buf[i] * (1 - frac) + buf[i + 1] * frac
        next_pos = self._pos + self.step * len(pos)
        drop = int(np.floor(next_pos))
        self._buf = buf[drop:]
        self._pos = next_pos - drop
        return out.astype(np.float32)


class FrameAssembler:
    """Re-blocks arbitrary chunks into frames of exactly ``size`` samples."""

    def __init__(self, size: int):
        self.size = size
        self._buf = np.zeros(0, dtype=np.float32)

    def push(self, x: np.ndarray) -> List[np.ndarray]:
        self._buf = np.concatenate([self._buf, np.asarray(x, dtype=np.float32).reshape(-1)])
        frames = []
        while len(self._buf) >= self.size:
            frames.append(self._buf[:self.size].copy())
            self._buf = self._buf[self.size:]
        return frames


def to_mono(block: np.ndarray) -> np.ndarray:
    block = np.asarray(block, dtype=np.float32)
    if block.ndim == 2:
        return block.mean(axis=1) if block.shape[1] > 1 else block[:, 0]
    return block


def chime(rate: int, volume: float = 0.25) -> np.ndarray:
    """Short rising two-note chime, generated (no asset file)."""
    n = int(CHIME_S * rate)
    t = np.arange(n) / rate
    half = n // 2
    freq = np.where(np.arange(n) < half, 880.0, 1318.5)
    phase = 2 * np.pi * np.cumsum(freq) / rate
    env = np.minimum(1.0, np.minimum(t / 0.01, (CHIME_S - t) / 0.04))
    return (volume * np.sin(phase) * np.clip(env, 0, 1)).astype(np.float32)


# --------------------------------------------------------------------- WAV
def read_wav(path: Path) -> np.ndarray:
    """16 kHz mono float32 from a PCM WAV file (any rate / channel count, 8/16/32-bit)."""
    with wave.open(str(path), "rb") as w:
        rate, channels, width = w.getframerate(), w.getnchannels(), w.getsampwidth()
        raw = w.readframes(w.getnframes())
    if width == 2:
        data = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
    elif width == 4:
        data = np.frombuffer(raw, dtype="<i4").astype(np.float32) / 2147483648.0
    elif width == 1:
        data = (np.frombuffer(raw, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
    else:
        raise ValueError(f"{path}: unsupported sample width {width * 8} bit")
    if channels > 1:
        data = data.reshape(-1, channels).mean(axis=1)
    if rate != SAMPLE_RATE:
        rs = Resampler(rate, SAMPLE_RATE)
        # flush the filter delay so the end of the file is not cut short
        data = np.concatenate([rs.process(data), rs.process(np.zeros(64, dtype=np.float32))])
    return data.astype(np.float32)


class WavMic:
    """A WAV file as the microphone. Pull-based: the runtime asks for frames
    only while the listener wants audio, like a person waiting for a reply."""

    def __init__(self, path: Path, frame_samples: int):
        self.path = Path(path)
        self.name = f"wav:{self.path.name}"
        self._data = read_wav(self.path)
        self._frame = frame_samples
        self._pos = 0
        self.is_open = False

    def open(self) -> None:
        self.is_open = True

    def close(self) -> None:
        self.is_open = False

    def next_frame(self) -> Optional[np.ndarray]:
        if self._pos >= len(self._data):
            return None
        frame = self._data[self._pos:self._pos + self._frame]
        self._pos += self._frame
        if len(frame) < self._frame:
            frame = np.pad(frame, (0, self._frame - len(frame)))
        return frame


# --------------------------------------------------------------------- devices
def list_devices() -> Dict[str, List[Dict[str, Any]]]:
    sd = _sd()
    with PA_LOCK:
        devices = sd.query_devices()
        apis = sd.query_hostapis()
        try:
            default_in, default_out = sd.default.device
        except Exception:  # noqa: BLE001
            default_in = default_out = -1
    out: Dict[str, List[Dict[str, Any]]] = {"inputs": [], "outputs": []}
    for d in devices:
        info = {
            "index": d["index"],
            "name": d["name"],
            "hostapi": apis[d["hostapi"]]["name"],
            "default_samplerate": d["default_samplerate"],
        }
        if d["max_input_channels"] > 0:
            out["inputs"].append(dict(info, channels=d["max_input_channels"], default=d["index"] == default_in))
        if d["max_output_channels"] > 0:
            out["outputs"].append(dict(info, channels=d["max_output_channels"], default=d["index"] == default_out))
    return out


def resolve_device(spec: Optional[str], kind: str):
    """(device index or None for default, display name, PipeWire node to target or None).

    ``spec`` is a PortAudio device index or a (case-insensitive) name or part
    of one, as printed by --list-devices. If nothing matches and PortAudio
    has a "pipewire" device, the name is passed to it as the PipeWire node
    (PIPEWIRE_NODE), which is how a PipeWire sink/source name is selected.
    """
    sd = _sd()
    channels_key = "max_input_channels" if kind == "input" else "max_output_channels"
    with PA_LOCK:
        devices = [d for d in sd.query_devices() if d[channels_key] > 0]
        if not devices:
            raise MicError(f"no {kind} audio device found")
        if not spec:
            try:
                info = sd.query_devices(kind=kind)
                return None, info["name"], None
            except Exception as exc:  # noqa: BLE001
                raise MicError(f"no default {kind} device: {exc}") from exc
    if spec.isdigit():
        for d in devices:
            if d["index"] == int(spec):
                return d["index"], d["name"], None
    low = spec.lower()
    for d in devices:
        if d["name"].lower() == low:
            return d["index"], d["name"], None
    for d in devices:
        if low in d["name"].lower():
            return d["index"], d["name"], None
    for d in devices:
        if d["name"].lower() == "pipewire":
            return d["index"], f"pipewire:{spec}", spec
    raise MicError(f"{kind} device {spec!r} not found")


def refresh_devices() -> None:
    """Re-scan audio devices (hot-plugged USB microphones). Only when no stream is open."""
    sd = _sd()
    with PA_LOCK:
        try:
            sd._terminate()
            sd._initialize()
        except Exception:  # noqa: BLE001
            log.debug("PortAudio re-initialise failed", exc_info=True)


class _PipewireTarget:
    """Sets PIPEWIRE_NODE while a stream opens (read by the PipeWire ALSA plugin)."""

    def __init__(self, node: Optional[str]):
        self.node = node
        self._old: Optional[str] = None

    def __enter__(self):
        if self.node:
            self._old = os.environ.get("PIPEWIRE_NODE")
            os.environ["PIPEWIRE_NODE"] = self.node
        return self

    def __exit__(self, *exc):
        if self.node:
            if self._old is None:
                os.environ.pop("PIPEWIRE_NODE", None)
            else:
                os.environ["PIPEWIRE_NODE"] = self._old
        return False


# --------------------------------------------------------------------- microphone
class Microphone:
    """PortAudio input stream delivering 16 kHz mono frames to ``on_frame``.

    ``open`` really opens the device and ``close`` releases it. ``on_lost`` is
    called (from a PortAudio thread) if the stream stops on its own, e.g.
    the USB microphone was unplugged.
    """

    def __init__(self, device: Optional[str], frame_samples: int,
                 on_frame: Callable[[np.ndarray], None], on_lost: Callable[[str], None],
                 has_other_streams: Callable[[], bool] = lambda: False):
        self.spec = device
        self.frame = frame_samples
        self.on_frame = on_frame
        self.on_lost = on_lost
        self.has_other_streams = has_other_streams
        self.name = device or "default"
        self._stream = None
        self._closing = False
        self._opened_once = False

    @property
    def is_open(self) -> bool:
        return self._stream is not None

    def describe(self) -> str:
        try:
            _, name, _ = resolve_device(self.spec, "input")
            return name
        except Exception:  # noqa: BLE001
            return ""

    def open(self) -> None:
        if self._stream is not None:
            return
        try:
            sd = _sd()
        except OSError as exc:
            raise MicError(f"PortAudio library missing ({exc}); install libportaudio2") from exc
        if self._opened_once:
            with PA_LOCK:  # decide and re-scan atomically w.r.t. the speaker opening a stream
                if not self.has_other_streams():
                    refresh_devices()
        self._opened_once = True
        index, name, node = resolve_device(self.spec, "input")
        last: Optional[Exception] = None
        with PA_LOCK, _PipewireTarget(node):
            info = sd.query_devices(index if index is not None else None, "input")
            channels = 1 if info["max_input_channels"] >= 1 else 0
            rates = [SAMPLE_RATE] + [int(r) for r in (info["default_samplerate"], 48000, 44100)
                                     if int(r) != SAMPLE_RATE]
            for rate in dict.fromkeys(rates):
                try:
                    stream = self._make_stream(sd, index, rate, channels)
                    stream.start()
                except Exception as exc:  # noqa: BLE001 - PortAudioError and friends
                    last = exc
                    continue
                self._stream = stream
                self._closing = False
                self.name = name
                log.debug("input stream %s at %d Hz", name, rate)
                return
        raise MicError(f"cannot open microphone {name!r}: {last}")

    def _make_stream(self, sd, index, rate: int, channels: int):
        resampler = Resampler(rate, SAMPLE_RATE) if rate != SAMPLE_RATE else None
        assembler = FrameAssembler(self.frame)
        blocksize = int(round(self.frame * rate / SAMPLE_RATE))

        def callback(indata, frames, time_info, status):  # PortAudio thread
            if status and status.input_overflow:
                log.debug("input overflow")
            x = to_mono(indata)
            if resampler is not None:
                x = resampler.process(x)
            for f in assembler.push(x):
                self.on_frame(f)

        def finished():
            if not self._closing:
                self.on_lost("input stream stopped")

        return sd.InputStream(device=index, samplerate=rate, channels=max(1, channels), dtype="float32",
                              blocksize=blocksize, callback=callback, finished_callback=finished)

    def check_alive(self) -> None:
        """Report a stream PortAudio stopped without calling finished_callback."""
        s = self._stream
        if s is not None and not self._closing and not s.active:
            self.on_lost("input stream inactive")

    def close(self) -> None:
        s = self._stream
        if s is None:
            return
        self._closing = True
        self._stream = None
        with PA_LOCK:
            try:
                s.abort()
            except Exception:  # noqa: BLE001
                pass
            try:
                s.close()
            except Exception:  # noqa: BLE001
                log.debug("closing input stream failed", exc_info=True)


# --------------------------------------------------------------------- speaker
class Speaker:
    """Speaks replies and the wake chime on a worker thread.

    ``say`` and ``chime`` return immediately; ``on_done(id)`` runs (on the
    worker thread) when a reply has finished or failed. Playback problems
    are logged and reported once through ``on_error``; they never stop the
    listener. With ``playback=False`` speech is synthesised but not played.

    ``cancel`` stops the current reply and drops queued ones without waiting
    for the worker: if PortAudio is stuck inside a write, that worker is
    abandoned (it never calls ``on_done`` and only closes its own stream if it
    ever returns) and a fresh worker takes new jobs at once.
    """

    def __init__(self, tts, device: Optional[str], playback: bool,
                 on_done: Callable[[int], None], on_error: Callable[[str], None]):
        self.tts = tts
        self.device = device
        self.playback = playback
        self.on_done = on_done
        self.on_error = on_error
        self._stop = threading.Event()
        self._error_reported = False
        self._output_ok: Optional[bool] = None
        self._lock = threading.Lock()
        self._workers: List["_SpeakerWorker"] = []
        self._worker = self._new_worker()

    @property
    def last_latency(self) -> Optional[Dict[str, float]]:
        return self._worker.last_latency

    def _new_worker(self) -> "_SpeakerWorker":
        w = _SpeakerWorker(self)
        with self._lock:
            self._workers = [x for x in self._workers if x.thread.is_alive()] + [w]
        w.thread.start()
        return w

    # -- API used by Core
    def chime(self) -> float:
        if not self.playback or self._output_ok is False:
            return 0.0
        self._worker.jobs.put(("chime",))
        return CHIME_S

    def say(self, sid: int, text: str) -> None:
        self._worker.jobs.put(("say", sid, text))

    def cancel(self) -> None:
        old = self._worker
        self._worker = self._new_worker()
        old.abandon()

    @property
    def has_stream(self) -> bool:
        with self._lock:
            workers = list(self._workers)
        return any(w.stream is not None or w.busy.is_set() for w in workers if w.thread.is_alive())

    def shutdown(self, timeout: float = 2.0) -> None:
        self._stop.set()
        with self._lock:
            workers = list(self._workers)
        for w in workers:
            w.abandon()
        self._worker.thread.join(timeout)

    def _report(self, message: str) -> None:
        log.warning("%s", message)
        if not self._error_reported:
            self._error_reported = True
            self.on_error(message)


class _SpeakerWorker:
    """One playback thread with its own job queue and output stream."""

    def __init__(self, owner: Speaker):
        self.o = owner
        self.jobs: "queue.Queue[Any]" = queue.Queue()
        self.cancelled = threading.Event()
        self.busy = threading.Event()
        self.stream = None
        self.stream_rate = 0      # device rate
        self.stream_rate_in = 0   # rate of the samples written to it
        self.resampler: Optional[Resampler] = None
        self.job_failed = False   # output failed during the current job: stop retrying
        self.last_latency: Optional[Dict[str, float]] = None
        self.thread = threading.Thread(target=self._run, name="speaker", daemon=True)

    def _dead(self) -> bool:
        return self.cancelled.is_set() or self.o._stop.is_set()

    def abandon(self) -> None:
        self.cancelled.set()
        self.jobs.put(None)
        s = self.stream
        if s is not None:
            # abort() unblocks a pending write; on its own thread in case it hangs too
            threading.Thread(target=_quiet_abort, args=(s,), name="speaker-abort", daemon=True).start()

    def _run(self) -> None:
        while not self._dead():
            job = self.jobs.get()
            if job is None or self._dead():
                break
            self.busy.set()
            self.job_failed = False
            try:
                if job[0] == "chime":
                    self._play_chime()
                else:
                    self._speak(job[1], job[2])
            except Exception as exc:  # noqa: BLE001 - never let the worker die
                if not self._dead():
                    log.exception("speaker job failed")
                    self.o._report(f"speaker failed: {exc}")
                    if job[0] == "say":
                        self.o.on_done(job[1])
            finally:
                if self.jobs.empty() or self._dead():
                    self._close_stream()
                self.busy.clear()
        self._close_stream()

    def _play_chime(self) -> None:
        tts = self.o.tts
        rate = tts.sample_rate if tts is not None else 22050
        if self._ensure_stream(rate):
            self._write(chime(rate))

    def _speak(self, sid: int, text: str) -> None:
        tts = self.o.tts
        t0 = time.monotonic()
        first: List[float] = []
        total = [0]

        def on_chunk(samples: np.ndarray) -> bool:
            if self._dead():
                return False
            if not first:
                first.append(time.monotonic() - t0)
            total[0] += len(samples)
            if self.o.playback and self._ensure_stream(tts.sample_rate):
                self._write(samples)
            return not self._dead()

        if tts is None:
            self.o._report("no text-to-speech voice loaded")
        elif text.strip():
            try:
                tts.synthesize(text, on_chunk)
            except Exception as exc:  # noqa: BLE001
                if not self._dead():
                    log.exception("text to speech failed")
                    self.o._report(f"text to speech failed: {exc}")
        if self._dead():
            log.debug("reply %s abandoned", sid)
            return  # the core already reported it as spoke
        if self.stream is not None:
            self._drain()
        rate = tts.sample_rate if tts is not None else 1
        self.last_latency = {
            "first_audio_s": round(first[0], 3) if first else 0.0,
            "total_s": round(time.monotonic() - t0, 3),
            "audio_s": round(total[0] / rate, 3),
        }
        log.info("spoke id=%s: first audio after %.2fs, %.1fs of speech", sid,
                 self.last_latency["first_audio_s"], self.last_latency["audio_s"])
        self.o.on_done(sid)

    def _ensure_stream(self, rate: int) -> bool:
        if self.stream is not None and self.stream_rate_in == rate:
            return True
        if self.job_failed or self._dead():
            return False
        self._close_stream()
        try:
            sd = _sd()
            index, name, node = resolve_device(self.o.device, "output")
            last: Optional[Exception] = None
            with PA_LOCK, _PipewireTarget(node):
                info = sd.query_devices(index if index is not None else None, "output")
                for dev_rate in dict.fromkeys([rate, int(info["default_samplerate"]), 48000, 44100]):
                    try:
                        stream = sd.OutputStream(device=index, samplerate=dev_rate, channels=1, dtype="float32")
                        stream.start()
                    except Exception as exc:  # noqa: BLE001
                        last = exc
                        continue
                    self.stream = stream
                    self.stream_rate = dev_rate
                    self.stream_rate_in = rate
                    self.resampler = Resampler(rate, dev_rate) if dev_rate != rate else None
                    self.o._output_ok = True
                    self.o._error_reported = False
                    log.debug("output stream %s at %d Hz", name, dev_rate)
                    return True
            raise MicError(f"cannot open speaker {name!r}: {last}")
        except Exception as exc:  # noqa: BLE001 - MicError, OSError (no PortAudio), PortAudioError
            self.o._output_ok = False
            self.job_failed = True
            self.o._report(f"no audio output: {exc}")
            return False

    def _write(self, samples: np.ndarray) -> None:
        if self.stream is None:
            return
        if self.resampler is not None:
            samples = self.resampler.process(samples)
        try:
            step = max(1, self.stream_rate // 10)
            for i in range(0, len(samples), step):
                if self._dead():
                    return
                self.stream.write(np.ascontiguousarray(samples[i:i + step]).reshape(-1, 1))
        except Exception as exc:  # noqa: BLE001
            if not self._dead():
                self.o._report(f"audio output failed: {exc}")
            self._close_stream()

    def _drain(self) -> None:
        # Let the device play out what is buffered before reporting "spoke".
        s = self.stream
        if s is None:
            return
        try:
            latency = float(getattr(s, "latency", 0.1) or 0.1)
        except Exception:  # noqa: BLE001
            latency = 0.1
        end = time.monotonic() + min(1.0, latency + 0.05)
        while time.monotonic() < end and not self._dead():
            time.sleep(0.02)

    def _close_stream(self) -> None:
        s = self.stream
        self.stream = None
        self.stream_rate_in = 0
        if s is None:
            return
        if self._dead():
            # Never hold PA_LOCK here: if this stream is wedged, abort/close may
            # hang, and the lock is needed to open the microphone.
            _quiet_abort(s)
            try:
                s.close()
            except Exception:  # noqa: BLE001
                pass
            return
        with PA_LOCK:
            try:
                s.stop()
            except Exception:  # noqa: BLE001
                pass
            try:
                s.close()
            except Exception:  # noqa: BLE001
                pass


def _quiet_abort(stream) -> None:
    try:
        stream.abort()
    except Exception:  # noqa: BLE001
        pass
