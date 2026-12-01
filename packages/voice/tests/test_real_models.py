"""End to end with the real models (skipped when sherpa-onnx or the model files are absent).

The test speech is made by the listener's own TTS voice, so nothing external
(macOS `say`, recordings) is needed.
"""

import json
import os
import subprocess
import sys
import wave
from pathlib import Path

import numpy as np
import pytest

import fetch_models
from conftest import PKG

pytestmark = pytest.mark.models

try:
    import sherpa_onnx  # noqa: F401
    HAVE_SHERPA = True
except ImportError:
    HAVE_SHERPA = False

MODELS = Path(os.environ.get("SKYGLASS_VOICE_MODELS") or fetch_models.default_models_dir())
HAVE_MODELS = all(not fetch_models.missing_files(m, MODELS) for m in fetch_models.load_manifest())

needs_models = pytest.mark.skipif(not (HAVE_SHERPA and HAVE_MODELS),
                                  reason="needs sherpa-onnx and the model files (fetch_models.py)")


@pytest.fixture(scope="module")
def engines():
    from engines import Engines
    return Engines(MODELS)


def synth(engines, text):
    from audio_io import Resampler
    chunks = []
    engines.tts.synthesize(text, lambda c: chunks.append(c) or True)
    audio = np.concatenate(chunks)
    rs = Resampler(engines.tts.sample_rate, 16000)
    return rs.process(audio)


def write_wav(path, x):
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes((np.clip(x, -1, 1) * 32767).astype("<i2").tobytes())


@needs_models
def test_tts_output_is_understood_by_asr(engines):
    x = synth(engines, "Good morning. Your first flight departs at 7:40.")
    text = engines.asr.transcribe(x).lower()
    assert "flight" in text and "morning" in text


def run_wav(wav, wake_word):
    p = subprocess.Popen([sys.executable, str(PKG / "listener.py"), "--wav", str(wav), "--no-playback",
                          "--wake-word", wake_word, "--models-dir", str(MODELS)],
                         stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    events = []
    try:
        for line in p.stdout:
            ev = json.loads(line)
            events.append(ev)
            if ev["event"] == "utterance":
                p.stdin.write(json.dumps({"cmd": "say", "id": 5, "text": "At seven forty."}) + "\n")
                p.stdin.flush()
            if ev["event"] == "spoke":
                p.stdin.close()
        assert p.wait(timeout=60) == 0
    finally:
        if p.poll() is None:
            p.kill()
    return events


@needs_models
def test_wav_mode_end_to_end(engines, tmp_path):
    # The VITS voice samples noise, so each take differs; allow three takes.
    rng = np.random.default_rng(0)
    gap = lambda s: (rng.standard_normal(int(s * 16000)) * 0.002).astype(np.float32)  # noqa: E731
    for attempt in range(3):
        audio = np.concatenate([gap(1.0), synth(engines, "Hey magic mirror."), gap(0.8),
                                synth(engines, "What time is my first flight tomorrow?"), gap(2.0)])
        wav = tmp_path / f"cmd{attempt}.wav"
        write_wav(wav, audio)
        events = run_wav(wav, "hey magic mirror")
        if len(events) > 1:
            break
    names = [e["event"] for e in events]
    assert names == ["ready", "wake", "utterance", "spoke"], events
    assert events[0]["wake_word"] == "hey magic mirror"
    assert "flight" in events[2]["text"].lower()
    assert events[3] == {"event": "spoke", "id": 5}


@needs_models
def test_no_wake_without_the_phrase(engines, tmp_path):
    rng = np.random.default_rng(1)
    gap = lambda s: (rng.standard_normal(int(s * 16000)) * 0.002).astype(np.float32)  # noqa: E731
    audio = np.concatenate([gap(1.0), synth(engines, "The mirror in the hallway is clean."), gap(0.8),
                            synth(engines, "What time is my first flight tomorrow?"), gap(2.0)])
    wav = tmp_path / "neg.wav"
    write_wav(wav, audio)
    assert [e["event"] for e in run_wav(wav, "hey mirror")] == ["ready"]


@needs_models
def test_check_passes_with_models():
    r = subprocess.run([sys.executable, str(PKG / "listener.py"), "--check", "--models-dir", str(MODELS)],
                       capture_output=True, text=True, timeout=60)
    msg = json.loads(r.stdout)
    assert r.returncode == 0 and msg["ok"] is True, msg


@pytest.mark.audio
def test_list_devices_json():
    try:
        import sounddevice  # noqa: F401
    except (ImportError, OSError):
        pytest.skip("PortAudio not available")
    r = subprocess.run([sys.executable, str(PKG / "listener.py"), "--list-devices", "--json"],
                       capture_output=True, text=True, timeout=60)
    assert r.returncode == 0
    data = json.loads(r.stdout)
    assert set(data) == {"inputs", "outputs"}
