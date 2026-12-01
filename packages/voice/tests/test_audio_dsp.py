"""Pure audio helpers: resampler, framing, chime, WAV reader (no PortAudio needed)."""

import time
import wave

import numpy as np
import pytest

from audio_io import CHIME_S, FrameAssembler, Resampler, WavMic, chime, read_wav, to_mono


def dominant_hz(x, rate):
    spec = np.abs(np.fft.rfft(x * np.hanning(len(x))))
    return np.argmax(spec) * rate / len(x)


@pytest.mark.parametrize("src,dst", [(48000, 16000), (44100, 16000), (22050, 48000), (16000, 16000)])
def test_resampler_keeps_pitch_and_length(src, dst):
    t = np.arange(src) / src
    x = np.sin(2 * np.pi * 440 * t).astype(np.float32)
    rs = Resampler(src, dst)
    out = np.concatenate([rs.process(x[i:i + 1000]) for i in range(0, len(x), 1000)])
    assert abs(len(out) - dst) <= dst * 0.01 + 64
    assert abs(dominant_hz(out[:dst // 2 * 2], dst) - 440) < 5


def test_resampler_streaming_matches_one_shot():
    rng = np.random.default_rng(0)
    x = rng.standard_normal(48000).astype(np.float32)
    one = Resampler(48000, 16000).process(x)
    rs = Resampler(48000, 16000)
    chunks = np.concatenate([rs.process(x[i:i + 777]) for i in range(0, len(x), 777)])
    n = min(len(one), len(chunks))
    assert n > 15900
    assert np.allclose(one[:n], chunks[:n], atol=1e-4)


def test_resampler_filters_out_aliases():
    rate = 48000
    t = np.arange(rate) / rate
    x = np.sin(2 * np.pi * 12000 * t).astype(np.float32)  # above the 8 kHz Nyquist of 16 kHz
    out = Resampler(rate, 16000).process(x)
    assert np.sqrt(np.mean(out[200:] ** 2)) < 0.05


def test_frame_assembler():
    fa = FrameAssembler(512)
    assert fa.push(np.zeros(300)) == []
    frames = fa.push(np.ones(1000))
    assert len(frames) == 2 and all(len(f) == 512 for f in frames)
    assert frames[0][299] == 0 and frames[0][300] == 1


def test_to_mono():
    stereo = np.array([[1.0, 0.0], [0.5, 0.5]], dtype=np.float32)
    assert np.allclose(to_mono(stereo), [0.5, 0.5])
    assert to_mono(np.ones((4, 1))).shape == (4,)


def test_chime():
    c = chime(22050)
    assert len(c) == int(CHIME_S * 22050)
    assert 0.1 < np.abs(c).max() <= 0.26
    assert abs(c[0]) < 0.01 and abs(c[-1]) < 0.05  # faded in and out, no click


def write_wav(path, data, rate, channels=1):
    with wave.open(str(path), "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes((np.clip(data, -1, 1) * 32767).astype("<i2").tobytes())


def test_read_wav_resamples_and_downmixes(tmp_path):
    rate = 44100
    t = np.arange(rate) / rate
    tone = 0.5 * np.sin(2 * np.pi * 300 * t)
    stereo = np.stack([tone, tone], axis=1).reshape(-1)
    write_wav(tmp_path / "s.wav", stereo, rate, channels=2)
    x = read_wav(tmp_path / "s.wav")
    assert abs(len(x) - 16000) < 400
    assert abs(dominant_hz(x[:16000], 16000) - 300) < 5


def test_wav_mic_frames(tmp_path):
    write_wav(tmp_path / "a.wav", np.zeros(1300), 16000)
    mic = WavMic(tmp_path / "a.wav", 512)
    assert mic.name == "wav:a.wav" and not mic.is_open
    frames = []
    while (f := mic.next_frame()) is not None:
        frames.append(f)
    assert [len(f) for f in frames] == [512, 512, 512]  # last one padded


def test_speaker_cancel_abandons_a_stuck_worker():
    import threading

    from audio_io import Speaker

    release = threading.Event()

    class StuckTts:
        sample_rate = 22050

        def synthesize(self, text, on_chunk):
            if text == "stuck":
                release.wait(10)  # like a write that never returns
            on_chunk(np.zeros(100, dtype=np.float32))

    done = []
    sp = Speaker(StuckTts(), None, playback=False, on_done=done.append, on_error=lambda m: None)
    sp.say(1, "stuck")
    sp.say(2, "queued behind it")
    sp.cancel()
    finished = threading.Event()
    sp.on_done = lambda sid: (done.append(sid), finished.set())
    sp.say(3, "fresh")
    assert finished.wait(5)
    assert done == [3]          # the new worker is not blocked by the stuck one
    release.set()               # the stuck worker returns ...
    time.sleep(0.3)
    assert done == [3]          # ... and reports nothing (the core already sent spoke)
    sp.shutdown()
