"""sherpa-onnx engines behind the small interfaces voice_core expects.

Imported only by the real listener: tests of the state machine never load it.
All inference is offline on the CPU (onnxruntime inside sherpa-onnx).
"""

from __future__ import annotations

import logging
import threading
from pathlib import Path
from typing import Callable, Dict, Optional

import numpy as np

import sherpa_onnx
from textnorm import lexicon_words, speakable

log = logging.getLogger("skyglass.voice")

SAMPLE_RATE = 16000

# Silero VAD settings. min_silence is also the "hangover": the VAD keeps
# reporting speech this long after it stops, and splits "hey mirror ...
# <pause> ... what's the weather" into two segments.
VAD_THRESHOLD = 0.5
VAD_MIN_SILENCE_S = 0.3
VAD_MIN_SPEECH_S = 0.25
VAD_WINDOW = 512  # samples per frame at 16 kHz (32 ms), fixed by Silero

ASR_THREADS = 2
TTS_THREADS = 2


def model_files(models_dir: Path) -> Dict[str, Path]:
    return {
        "vad": models_dir / "silero-vad" / "silero_vad.onnx",
        "asr_encoder": models_dir / "whisper-tiny.en" / "tiny.en-encoder.int8.onnx",
        "asr_decoder": models_dir / "whisper-tiny.en" / "tiny.en-decoder.int8.onnx",
        "asr_tokens": models_dir / "whisper-tiny.en" / "tiny.en-tokens.txt",
        "tts_model": models_dir / "piper-en_US-ljspeech-medium" / "en_US-ljspeech-medium.onnx",
        "tts_tokens": models_dir / "piper-en_US-ljspeech-medium" / "tokens.txt",
        "tts_lexicon": models_dir / "lexicon-en-us" / "lexicon-en-us.txt",
    }


class SherpaVad:
    frame_samples = VAD_WINDOW
    hangover_s = VAD_MIN_SILENCE_S

    def __init__(self, model: Path):
        cfg = sherpa_onnx.VadModelConfig()
        cfg.silero_vad.model = str(model)
        cfg.silero_vad.threshold = VAD_THRESHOLD
        cfg.silero_vad.min_silence_duration = VAD_MIN_SILENCE_S
        cfg.silero_vad.min_speech_duration = VAD_MIN_SPEECH_S
        cfg.silero_vad.window_size = VAD_WINDOW
        cfg.silero_vad.max_speech_duration = 30
        cfg.sample_rate = SAMPLE_RATE
        cfg.num_threads = 1
        self._vad = sherpa_onnx.VoiceActivityDetector(cfg, buffer_size_in_seconds=30)

    def is_speech(self, frame: np.ndarray) -> bool:
        self._vad.accept_waveform(frame)
        speech = self._vad.is_speech_detected()
        # The listener keeps its own audio; drop the VAD's copies of finished segments.
        while not self._vad.empty():
            self._vad.pop()
        return bool(speech)

    def reset(self) -> None:
        self._vad.reset()


class SherpaAsr:
    """Whisper tiny.en. Chosen over Moonshine v2 after testing: Moonshine often
    returned nothing for a short "hey mirror" with a microphone noise floor."""

    def __init__(self, encoder: Path, decoder: Path, tokens: Path):
        self._rec = sherpa_onnx.OfflineRecognizer.from_whisper(
            encoder=str(encoder), decoder=str(decoder), tokens=str(tokens),
            language="en", task="transcribe", num_threads=ASR_THREADS)

    def transcribe(self, samples: np.ndarray) -> str:
        if len(samples) < SAMPLE_RATE // 5:
            return ""
        stream = self._rec.create_stream()
        stream.accept_waveform(SAMPLE_RATE, np.ascontiguousarray(samples, dtype=np.float32))
        self._rec.decode_stream(stream)
        return stream.result.text.strip()


class SherpaTts:
    """Piper (VITS) voice with a lexicon frontend (sherpa-onnx 2.x has no espeak-ng)."""

    def __init__(self, model: Path, tokens: Path, lexicon: Path):
        cfg = sherpa_onnx.OfflineTtsConfig(
            model=sherpa_onnx.OfflineTtsModelConfig(
                vits=sherpa_onnx.OfflineTtsVitsModelConfig(
                    model=str(model), tokens=str(tokens), lexicon=str(lexicon)),
                num_threads=TTS_THREADS),
            max_num_sentences=1)
        self._tts = sherpa_onnx.OfflineTts(cfg)
        self.sample_rate = int(self._tts.sample_rate)
        with open(lexicon, encoding="utf-8") as f:
            self._known = lexicon_words(f)
        self._lock = threading.Lock()

    def known(self, word: str) -> bool:
        return word in self._known

    def synthesize(self, text: str, on_chunk: Callable[[np.ndarray], bool]) -> None:
        """Speak ``text`` sentence by sentence; ``on_chunk`` returns False to stop."""
        text = speakable(text, self.known)
        if not text:
            return

        def callback(samples, progress) -> int:
            return 1 if on_chunk(np.array(samples, dtype=np.float32)) else 0

        with self._lock:
            self._tts.generate(text, sid=0, speed=1.0, callback=callback)


class Engines:
    """Loads all models; raises with a readable message when one is missing or broken."""

    def __init__(self, models_dir: Path, load_tts: bool = True):
        files = model_files(models_dir)
        missing = [str(p) for p in files.values() if not p.is_file()]
        if missing:
            raise FileNotFoundError("missing model files (run fetch_models.py): " + ", ".join(missing))
        self.vad = SherpaVad(files["vad"])
        self.asr = SherpaAsr(files["asr_encoder"], files["asr_decoder"], files["asr_tokens"])
        self.tts: Optional[SherpaTts] = None
        if load_tts:
            self.tts = SherpaTts(files["tts_model"], files["tts_tokens"], files["tts_lexicon"])
