"""Listener state machine: protocol, microphone control, wake -> record -> reply.

Pure logic: no models, no audio devices, no threads. Everything with side
effects comes in through small interfaces so tests drive it with fakes:

- ``Vad``      .frame_samples, .hangover_s, .is_speech(frame) -> bool, .reset()
- ``Asr``      .transcribe(samples) -> str
- ``Mic``      .open() (raises MicError), .close(), .is_open, .name
- ``Speaker``  .chime() -> seconds (0 when nothing plays), .say(id, text) (async;
               the runtime calls ``Core.on_spoken(id)`` when it finishes)
- ``clock``    () -> seconds (monotonic)

The runtime (listener.py) feeds 16 kHz mono float32 frames of exactly
``vad.frame_samples`` samples to ``feed``, stdin lines to ``handle_line``,
and calls ``tick`` a few times a second.

Audio time is counted in samples fed, so recording rules (trailing silence,
4 s no-speech, 10 s cap) behave the same for a live microphone and for a
WAV file read faster than real time. Waiting for the backend (20 s) and the
microphone retry use the wall clock.
"""

from __future__ import annotations

import json
import logging
from collections import deque
from dataclasses import dataclass
from typing import Any, Callable, Deque, Dict, List, Optional

import numpy as np

from wake import STRIP_THRESHOLD, WakeMatcher

log = logging.getLogger("skyglass.voice")

SAMPLE_RATE = 16000

LISTENING = "listening"   # waiting for the wake word (or mic closed)
RECORDING = "recording"   # wake heard, recording the command
WAITING = "waiting"       # utterance sent, waiting for say/resume
SPEAKING = "speaking"     # playing the reply


@dataclass
class Timings:
    # Audio kept from before the VAD fires. The VAD can flag a soft onset
    # ("wh-at's") 0.5 s late; cutting it makes the ASR drop or mangle the
    # first word, while leading silence costs nothing.
    preroll_s: float = 1.0
    end_silence_s: float = 0.8      # trailing silence that ends a command
    max_command_s: float = 10.0     # hard cap on a command recording
    no_speech_s: float = 4.0        # no command after the wake word -> utterance ""
    resume_timeout_s: float = 20.0  # no say/resume from the backend -> listen again
    speak_tail_s: float = 0.4       # capture stays muted this long after playback
    chime_tail_s: float = 0.15      # ... and after the wake chime
    mic_retry_s: float = 5.0        # reopen a missing microphone this often
    max_segment_s: float = 12.0     # longer speech without the wake word is dropped
    min_command_s: float = 0.25     # shorter recordings are not transcribed
    second_look_score: float = 0.35  # near-miss wake transcripts get a second look ...
    second_look_trim_s: float = 0.5  # ... with this much lead-in cut (0 = off)
    # Playback watchdog: a reply that has not finished after base + per_char x
    # len(text) seconds is abandoned (a stuck audio device must not leave the
    # listener deaf). Speech runs ~15 chars/s; synthesis on a Pi adds a fraction.
    speak_watchdog_base_s: float = 8.0
    speak_watchdog_per_char_s: float = 0.12


class MicError(Exception):
    """The microphone could not be opened (missing, busy, unplugged)."""


class Core:
    def __init__(self, *, emit: Callable[[Dict[str, Any]], None], mic, speaker, vad, asr,
                 wake: WakeMatcher, clock: Callable[[], float], timings: Optional[Timings] = None):
        self.emit = emit
        self.mic = mic
        self.speaker = speaker
        self.vad = vad
        self.asr = asr
        self.wake = wake
        self.clock = clock
        self.t = timings or Timings()
        self.frame = int(vad.frame_samples)

        self.phase = LISTENING
        self.mic_wanted = False
        self.samples = 0                 # audio time, in samples fed
        self.discard_until = 0           # capture muted until this sample
        self._mic_error_reported = False
        self._mic_retry_at: Optional[float] = None
        self._waiting_since = 0.0
        self._pending_say: List[int] = []
        self._speak_deadline = 0.0
        self._reset_listening()

    # ----------------------------------------------------------------- helpers
    def _s(self, seconds: float) -> int:
        return int(seconds * SAMPLE_RATE)

    def _reset_listening(self) -> None:
        self._preroll: Deque[np.ndarray] = deque(maxlen=max(1, self._s(self.t.preroll_s) // self.frame))
        self._seg: Optional[List[np.ndarray]] = None
        self._seg_pre = 0               # pre-roll frames at the start of _seg
        self._seg_checked = False
        self._skip_until_silence = False
        self._rec: List[np.ndarray] = []
        self._rec_speech = False
        self._rec_start = 0
        self._rec_has_wake = False      # the recording starts with the wake phrase
        self._last_speech = 0
        try:
            self.vad.reset()
        except Exception:  # noqa: BLE001 - a VAD reset failure must not kill the listener
            log.exception("VAD reset failed")

    def _to_listening(self, why: str) -> None:
        if self.phase != LISTENING:
            log.debug("%s -> listening (%s)", self.phase, why)
        self.phase = LISTENING
        self._reset_listening()

    @property
    def wants_audio(self) -> bool:
        """True while frames are being used (for pull-based sources such as WAV files)."""
        return self.mic_wanted and self.phase in (LISTENING, RECORDING)

    @property
    def idle(self) -> bool:
        """Listening for the wake word with nothing in flight."""
        return self.phase == LISTENING and self._seg is None and not self._pending_say

    # ----------------------------------------------------------------- protocol
    def handle_line(self, line: str) -> None:
        line = line.strip()
        if not line:
            return
        try:
            cmd = json.loads(line)
        except ValueError:
            log.warning("ignoring malformed line (%d bytes)", len(line))
            return
        if not isinstance(cmd, dict):
            log.warning("ignoring non-object line")
            return
        self.handle_command(cmd)

    def handle_command(self, cmd: Dict[str, Any]) -> None:
        name = cmd.get("cmd")
        if name == "listen":
            on = cmd.get("on")
            if not isinstance(on, bool):
                log.warning("ignoring listen without boolean 'on'")
                return
            self.set_listening(on)
        elif name == "say":
            sid = cmd.get("id")
            text = cmd.get("text")
            if isinstance(sid, bool) or not isinstance(sid, int) or not isinstance(text, str):
                log.warning("ignoring say without integer 'id' and string 'text'")
                return
            self.say(sid, text)
        elif name == "resume":
            self.resume()
        else:
            log.warning("ignoring unknown command %r", name)

    # ----------------------------------------------------------------- commands
    def set_listening(self, on: bool) -> None:
        self.mic_wanted = on
        if on:
            if self.phase in (RECORDING, WAITING):
                self._to_listening("listen on")
            self._try_open_mic()
        else:
            self._mic_retry_at = None
            self._mic_error_reported = False
            if self.mic.is_open:
                self.mic.close()
                log.info("microphone closed")
            if self.phase in (RECORDING, WAITING):
                self._to_listening("listen off")
            else:
                self._reset_listening()

    def say(self, sid: int, text: str) -> None:
        if self.phase == RECORDING:
            log.info("say arrived while recording; recording dropped")
        if self.phase == SPEAKING and self._pending_say:
            self._abort_speech("a new say arrived")  # the newest reply wins
        self._pending_say.append(sid)
        self.phase = SPEAKING
        self._speak_deadline = self.clock() + self.t.speak_watchdog_base_s + \
            self.t.speak_watchdog_per_char_s * len(text)
        self.speaker.say(sid, text)

    def resume(self) -> None:
        if self.phase == SPEAKING:
            self._abort_speech("resume")
            self._after_speech("resume")
            return
        self._to_listening("resume")

    def _abort_speech(self, why: str) -> None:
        """Stop playback now; every reply still pending is reported as spoke."""
        ids, self._pending_say = self._pending_say, []
        log.info("playback stopped (%s)", why)
        try:
            self.speaker.cancel()
        except Exception:  # noqa: BLE001 - never let a broken speaker block listening
            log.exception("cancelling playback failed")
        for sid in ids:
            self.emit({"event": "spoke", "id": sid})

    def _after_speech(self, why: str) -> None:
        self._to_listening(why)
        self.discard_until = self.samples + self._s(self.t.speak_tail_s)

    # ----------------------------------------------------------------- events from the runtime
    def on_spoken(self, sid: int) -> None:
        if sid not in self._pending_say:
            log.debug("late completion of aborted reply %s ignored", sid)
            return  # already reported when it was aborted
        self._pending_say.remove(sid)
        self.emit({"event": "spoke", "id": sid})
        if not self._pending_say and self.phase == SPEAKING:
            self._after_speech("spoke")

    def on_mic_lost(self, message: str) -> None:
        log.warning("microphone lost: %s", message)
        if self.mic.is_open:
            self.mic.close()
        if self.phase in (RECORDING, WAITING):
            self._to_listening("microphone lost")
        self._report_mic_error(message)
        self._mic_retry_at = self.clock() + self.t.mic_retry_s

    def tick(self) -> None:
        now = self.clock()
        if self.phase == SPEAKING and self._pending_say and now >= self._speak_deadline:
            log.warning("playback did not finish in time; abandoning it")
            self.emit({"event": "error", "code": "audio",
                       "message": "Playback did not finish in time and was stopped."})
            self._abort_speech("watchdog")
            self._after_speech("watchdog")
        if self.phase == WAITING and now - self._waiting_since >= self.t.resume_timeout_s:
            log.info("no say/resume within %.0f s; listening again", self.t.resume_timeout_s)
            self._to_listening("timeout")
        if self.mic_wanted and not self.mic.is_open and self._mic_retry_at is not None \
                and now >= self._mic_retry_at:
            self._try_open_mic()

    def end_of_input(self) -> None:
        """The audio source ran out (WAV mode): close any open segment or recording."""
        if self.phase == RECORDING:
            self._finish_recording("end of input")
        elif self.phase == LISTENING and self._seg is not None and not self._seg_checked:
            seg = self._seg
            self._seg = None
            self._check_wake(seg, ongoing=False)
            if self.phase == RECORDING:
                self._finish_recording("end of input")

    # ----------------------------------------------------------------- microphone
    def _try_open_mic(self) -> None:
        if self.mic.is_open:
            return
        try:
            self.mic.open()
        except MicError as exc:
            self._report_mic_error(str(exc))
            self._mic_retry_at = self.clock() + self.t.mic_retry_s
            return
        if self._mic_error_reported:
            log.info("microphone available again: %s", self.mic.name)
            # Lets the backend clear the "no microphone" problem it shows.
            self.emit({"event": "microphone", "input": self.mic.name})
        else:
            log.info("microphone open: %s", self.mic.name)
        self._mic_error_reported = False
        self._mic_retry_at = None
        self._reset_listening()

    def _report_mic_error(self, message: str) -> None:
        if not self._mic_error_reported:
            self.emit({"event": "error", "code": "no_microphone", "message": message})
            self._mic_error_reported = True
        else:
            log.debug("microphone still unavailable: %s", message)

    # ----------------------------------------------------------------- audio
    def feed(self, frame: np.ndarray) -> None:
        self.samples += len(frame)
        if not self.mic_wanted or self.phase in (WAITING, SPEAKING):
            return
        if self.samples <= self.discard_until:
            if self.phase == RECORDING:
                self._recording_clock()
            return
        speech = bool(self.vad.is_speech(frame))
        if self.phase == LISTENING:
            self._feed_listening(frame, speech)
        elif self.phase == RECORDING:
            self._feed_recording(frame, speech)

    def _feed_listening(self, frame: np.ndarray, speech: bool) -> None:
        if self._skip_until_silence:
            if not speech:
                self._skip_until_silence = False
            return
        if self._seg is None:
            self._preroll.append(frame)
            if speech:
                self._seg = list(self._preroll)
                self._seg_pre = max(0, len(self._seg) - 1)
                self._seg_checked = False
            return
        self._seg.append(frame)
        seg_s = (len(self._seg) - self._seg_pre) * self.frame / SAMPLE_RATE  # speech so far
        if not speech:
            seg, checked = self._seg, self._seg_checked
            self._seg = None
            self._preroll.clear()
            if not checked:
                self._check_wake(seg, ongoing=False)
            return
        if not self._seg_checked and seg_s >= self.wake.window_s:
            self._seg_checked = True
            self._check_wake(self._seg, ongoing=True)
            return
        if seg_s >= self.t.max_segment_s:
            log.debug("long speech without the wake word; skipping to the next pause")
            self._seg = None
            self._preroll.clear()
            self._skip_until_silence = True

    def _check_wake(self, seg: List[np.ndarray], ongoing: bool) -> None:
        audio = np.concatenate(seg)
        try:
            text = self.asr.transcribe(audio)
        except Exception as exc:  # noqa: BLE001
            log.exception("speech recognition failed")
            self.emit({"event": "error", "code": "model", "message": f"speech recognition failed: {exc}"})
            return
        matched, rest = self.wake.split(text)
        # Room speech is private: transcripts that are not commands only reach the debug log.
        log.debug("segment %.1fs%s: %r (wake=%s)", len(audio) / SAMPLE_RATE,
                  " (so far)" if ongoing else "", text, matched)
        if not matched and self.t.second_look_trim_s > 0 and \
                self.wake.score(text) >= self.t.second_look_score:
            # Near miss: the transcript of a segment depends on how much lead-in it
            # has. Look once more without the first part of the pre-roll.
            trimmed = audio[self._s(self.t.second_look_trim_s):]
            try:
                text = self.asr.transcribe(trimmed)
            except Exception:  # noqa: BLE001
                log.exception("speech recognition failed")
                return
            matched, rest = self.wake.split(text)
            log.debug("second look %.1fs: %r (wake=%s)", len(trimmed) / SAMPLE_RATE, text, matched)
        if not matched:
            return
        self.emit({"event": "wake"})
        self.phase = RECORDING
        self._rec_start = self.samples
        self._seg = None
        self._preroll.clear()
        chime_s = 0.0
        try:
            chime_s = float(self.speaker.chime() or 0.0)
        except Exception:  # noqa: BLE001 - playback problems are never fatal
            log.exception("wake chime failed")
        if ongoing or rest:
            # The command follows the wake phrase in the same breath: keep that audio.
            self._rec = list(seg)
            self._rec_has_wake = True
            self._rec_speech = True
            # Same accounting as live frames: the VAD flag was last up at this sample.
            self._last_speech = self.samples
        else:
            self._rec = []
            self._rec_has_wake = False
            self._rec_speech = False
            if chime_s > 0:
                self.discard_until = self.samples + self._s(chime_s + self.t.chime_tail_s)

    def _feed_recording(self, frame: np.ndarray, speech: bool) -> None:
        if speech:
            if not self._rec_speech:
                # Command speech starts: keep only a pre-roll of the silence before it.
                self._rec_speech = True
                self._rec = self._rec[-(self._preroll.maxlen or 1):]
            self._last_speech = self.samples
        self._rec.append(frame)
        self._recording_clock()

    def _recording_clock(self) -> None:
        elapsed = self.samples - self._rec_start
        if self._rec_speech:
            silence = self.samples - self._last_speech
            if silence >= self._s(max(0.0, self.t.end_silence_s - self.vad.hangover_s)):
                self._finish_recording("silence")
                return
        elif elapsed >= self._s(self.t.no_speech_s):
            self._finish_recording("no speech")
            return
        if elapsed >= self._s(self.t.max_command_s):
            self._finish_recording("max length")

    def _finish_recording(self, why: str) -> None:
        text = ""
        if self._rec_speech and self._rec:
            audio = np.concatenate(self._rec)
            if len(audio) >= self._s(self.t.min_command_s):
                try:
                    text = self.asr.transcribe(audio)
                except Exception as exc:  # noqa: BLE001
                    log.exception("speech recognition failed")
                    self.emit({"event": "error", "code": "model",
                               "message": f"speech recognition failed: {exc}"})
                    text = ""
                log.debug("command audio %.1fs: %r", len(audio) / SAMPLE_RATE, text)
                _, text = self.wake.split(text, STRIP_THRESHOLD if self._rec_has_wake else None)
        log.info("command recorded (%s, %.1fs)", why, (self.samples - self._rec_start) / SAMPLE_RATE)
        self._rec = []
        self.phase = WAITING
        self._waiting_since = self.clock()
        self.emit({"event": "utterance", "text": text})
