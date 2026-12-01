"""Fakes for the listener's interfaces: no models, no audio devices, no threads.

Audio frames carry a marker instead of sound: the fake VAD treats a frame
whose first sample is >= 0.5 as speech, and the fake ASR returns scripted
text, so tests describe a conversation as "speech, silence, ..." frames.
"""

import sys
from pathlib import Path

import numpy as np
import pytest

PKG = Path(__file__).resolve().parent.parent
if str(PKG) not in sys.path:
    sys.path.insert(0, str(PKG))

from voice_core import Core, MicError, SAMPLE_RATE, Timings  # noqa: E402
from wake import WakeMatcher  # noqa: E402

FRAME = 512
FRAME_S = FRAME / SAMPLE_RATE


def speech_frame():
    return np.full(FRAME, 0.9, dtype=np.float32)


def silence_frame():
    return np.zeros(FRAME, dtype=np.float32)


class FakeVad:
    frame_samples = FRAME
    hangover_s = 0.0

    def __init__(self):
        self.calls = 0
        self.resets = 0

    def is_speech(self, frame):
        self.calls += 1
        return bool(frame[0] >= 0.5)

    def reset(self):
        self.resets += 1


class FakeAsr:
    """Returns queued texts in order (then ""); records each audio length."""

    def __init__(self, *texts):
        self.texts = list(texts)
        self.lengths = []

    def transcribe(self, samples):
        self.lengths.append(len(samples) / SAMPLE_RATE)
        return self.texts.pop(0) if self.texts else ""


class FakeMic:
    def __init__(self, fail_times=0, name="fake mic"):
        self.is_open = False
        self.fail_times = fail_times
        self.opens = 0
        self.closes = 0
        self.name = name

    def open(self):
        if self.fail_times > 0:
            self.fail_times -= 1
            raise MicError("no microphone attached")
        self.is_open = True
        self.opens += 1

    def close(self):
        if self.is_open:
            self.closes += 1
        self.is_open = False

    def describe(self):
        return self.name


class FakeSpeaker:
    def __init__(self, chime_s=0.0):
        self.said = []
        self.chimes = 0
        self.chime_s = chime_s

    def chime(self):
        self.chimes += 1
        return self.chime_s

    def say(self, sid, text):
        self.said.append((sid, text))

    def cancel(self):  # like a device that never finishes: only cancel ends playback
        self.cancels = getattr(self, "cancels", 0) + 1


class FakeClock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now

    def advance(self, s):
        self.now += s


class Harness:
    def __init__(self, asr_texts=(), wake_word="hey mirror", mic=None, speaker=None, timings=None):
        self.events = []
        self.vad = FakeVad()
        self.asr = FakeAsr(*asr_texts)
        self.mic = mic or FakeMic()
        self.speaker = speaker or FakeSpeaker()
        self.clock = FakeClock()
        self.core = Core(emit=self.events.append, mic=self.mic, speaker=self.speaker, vad=self.vad,
                         asr=self.asr, wake=WakeMatcher(wake_word), clock=self.clock,
                         timings=timings or Timings())

    # audio helpers (each frame also advances the wall clock, like a live mic)
    def feed(self, frame, n=1):
        for _ in range(n):
            self.core.feed(frame)
            self.clock.advance(FRAME_S)
            self.core.tick()

    def speech(self, seconds):
        self.feed(speech_frame(), max(1, int(round(seconds / FRAME_S))))

    def silence(self, seconds):
        self.feed(silence_frame(), max(1, int(round(seconds / FRAME_S))))

    def line(self, obj_or_text):
        import json
        self.core.handle_line(obj_or_text if isinstance(obj_or_text, str) else json.dumps(obj_or_text))

    def names(self):
        return [e["event"] for e in self.events]


@pytest.fixture
def harness():
    return Harness
