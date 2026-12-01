# SkyGlass voice listener (`packages/voice`)

The on-device half of the opt-in voice assistant (an add-on, like the Spotify
speaker). One Python process that the **backend spawns as a child** and talks
to over stdio:

```
microphone -> VAD -> wake phrase -> record command -> speech to text -> stdout
                                                                         | backend decides
speaker    <- text to speech <------------------------------ stdin {"cmd":"say"}
```

All speech processing is offline on the CPU with [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)
(Apache-2.0). Runs on Raspberry Pi 5 / Pi 4 (64-bit Raspberry Pi OS Trixie) and macOS arm64.

## Privacy properties

- **No network at runtime.** Only `fetch_models.py` downloads anything, once, at install.
- **No audio on disk.** Microphone audio lives in memory only: a pre-roll of about
  1 s, the current speech segment, and the command being recorded. Nothing is kept
  after it has been transcribed.
- **No ports.** The only interface is stdin/stdout of the backend that started it.
- **The microphone starts closed** and is really closed (device released) whenever
  the backend sends `listen` off. It also closes when stdin reaches EOF or on
  SIGTERM/SIGINT, so a dead backend never leaves a live microphone.
- **Room speech is not logged.** Transcripts of speech that was not a command only
  appear in the debug log (`--verbose`). At the default level the listener logs
  timings and lengths only, never transcript or reply text. The listener itself
  writes a command's text only to stdout, in `utterance`, for the backend that
  started it. What the backend then does with it (including the optional
  Claude path) is described in `docs/VOICE.md`.
- **Self-mute.** Capture is discarded while the mirror speaks, plus 0.4 s after,
  and during the wake chime, so the mirror never hears itself.

## Install

The installer does this (Python 3.11 or newer; Trixie ships 3.13):

```bash
sudo apt install libportaudio2          # PortAudio for sounddevice
cd packages/voice
python3 -m venv venv
venv/bin/pip install -r requirements.txt
venv/bin/python fetch_models.py         # ~178 MB into <repo>/data/voice/models
venv/bin/python listener.py --check     # {"ok":true,...}
```

`fetch_models.py` uses only the standard library. It is idempotent: files whose
sha256 already matches are skipped, so re-running it is cheap (about 0.2 s here).
The models directory is `<repo>/data/voice/models`. `SKYGLASS_VOICE_DIR=/some/dir`
changes it to `/some/dir/models`; `--models-dir` overrides both.

## CLI

```
listener.py --wake-word "hey mirror" [--input-device NAME] [--output-device NAME] [--models-dir DIR]
listener.py --check [--models-dir DIR] [--wake-word PHRASE]
listener.py --list-devices [--json]
listener.py --wav FILE [--no-playback]       # dev/test: a WAV file as the microphone
listener.py --interactive [--no-playback]    # dev: mic open now, repeats each utterance back
            --verbose / -v                   # debug log on stderr, includes transcripts
```

- `--check` verifies the imports (numpy, sherpa-onnx, sounddevice/PortAudio) and that every
  file in `models.json` is present at the right size. It needs no audio device. It prints
  **one** JSON line, `{"ok":true,"version":"0.1.0","sherpa_onnx":"2.0.1","models":[...ids]}`
  with exit 0, or `{"ok":false,"error":"..."}` with exit 1.
  With `--wake-word PHRASE` it first validates the phrase through the same code path as
  startup, so a phrase `--check` accepts never fails at start. An unusable phrase gives
  `{"ok":false,"error":"<one sentence for the person>"}` (exit 1), for example
  `Use 2 to 4 words (this phrase has 1).`. This check runs before any import or model
  check, loads no model and needs no audio device (about 0.06 s).
- `--list-devices` lists PortAudio inputs and outputs (`--json`:
  `{"inputs":[{index,name,hostapi,channels,default_samplerate,default}],"outputs":[...]}`).
- `--input-device` / `--output-device` take a PortAudio index, an exact name, or part of a
  name (case-insensitive). Empty or omitted means the system default. If nothing matches
  and PortAudio has a `pipewire` device, the name is treated as a **PipeWire node name**:
  the listener opens the `pipewire` ALSA device with `PIPEWIRE_NODE=<name>`. Not yet
  tested on a Pi, see below.
- `--wav` treats the microphone as open, reads the file only while the listener wants
  audio (so it waits for `say`/`resume` after an utterance, like a person would), and
  exits 0 once the file is done and the listener is idle. Any rate or channel count of
  8/16/32-bit PCM WAV is accepted. In this mode stdin EOF does **not** stop the run; it
  only means no reply will come. `--no-playback` synthesises speech without playing it.

## Protocol

stdout is protocol only: one compact JSON object per line, flushed. Everything else goes
to stderr.

Events (stdout):

| Event                                                                | Meaning                                                                                                                                                                  |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `{"event":"ready","wake_word":"hey mirror","input":"<device name>"}` | Models loaded. `wake_word` is the normalised phrase. `input` is the resolved microphone name (`""` if none is found; `wav:<file>` in WAV mode). The mic is still closed. |
| `{"event":"wake"}`                                                   | Wake phrase heard. Now recording the command.                                                                                                                            |
| `{"event":"utterance","text":"what's the weather"}`                  | The command, with the wake phrase stripped. `""` when nothing intelligible was said. Audio is then ignored until `say` or `resume` (self-resume after 20 s).             |
| `{"event":"spoke","id":3}`                                           | Finished (or gave up) speaking reply `id`. Always sent, even if there is no speaker or playback failed.                                                                  |
| `{"event":"error","code":"no_microphone","message":"..."}`           | Microphone missing, busy or unplugged. Sent once per outage; the listener stays alive and retries every 5 s while listening is on.                                       |
| `{"event":"microphone","input":"<device name>"}`                     | A microphone that was missing has been opened; the backend clears its "no microphone" problem.                                                                           |
| `{"event":"error","code":"audio","message":"..."}`                   | Speaker or playback problem (once per outage). Never fatal.                                                                                                              |
| `{"event":"error","code":"model","message":"..."}`                   | Unusable wake phrase or missing/broken model at start: the process then **exits with status 2**. Also sent, without exiting, if a single transcription fails.            |

Commands (stdin, one JSON object per line; malformed or unknown lines are logged and ignored,
and lines over 64 KiB are dropped):

| Command                             | Effect                                                                                                                                                                                                                                   |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{"cmd":"listen","on":true}`        | Open the microphone and wait for the wake phrase.                                                                                                                                                                                        |
| `{"cmd":"listen","on":false}`       | Close the microphone (device released). Any recording in progress is dropped without an `utterance`.                                                                                                                                     |
| `{"cmd":"say","id":3,"text":"..."}` | Speak, emit `spoke`, then wait for the wake phrase. Works with the mic closed. A new `say` while speaking stops the current reply (its `spoke` is sent at once) and speaks the new one. A `say` during a recording drops that recording. |
| `{"cmd":"resume"}`                  | Stop waiting and listen for the wake phrase again. Also cancels a recording, or stops playback (sending `spoke` for that reply).                                                                                                         |

Recording rules: after `wake`, recording ends after 0.8 s of trailing silence, with a
10 s cap. If no speech starts within 4 s, the `utterance` text is `""`. When there is an
output device, a short generated chime (two notes, 0.18 s, no asset file) plays on wake.
A reply that has not finished after 8 s + 0.12 s per character (for example, an audio
device stuck in a write) is abandoned: an `audio` error is sent, then `spoke`, and the
listener goes back to waiting for the wake phrase, so it can never go deaf. The wake phrase and command may be said in one breath ("hey mirror what's the weather")
or with a pause.

## How wake detection works (and why there is no keyword model)

1. Silero VAD runs on every 32 ms frame (about 0.3 % of one core on an M-series Mac).
2. Each speech segment, with 1 s of pre-roll, is transcribed by Whisper tiny.en once,
   when it ends or after `1.2 + 0.35 x words` s if the speaker keeps talking. Longer
   speech without the phrase is skipped until the next pause.
3. The wake phrase must open the transcript. Both are normalised (lowercase, digits as
   words, punctuation and word breaks removed) and compared with difflib's ratio
   (`WAKE_MATCH_THRESHOLD = 0.85`). The first word must also start with the phrase's
   first letter. One filler word ("ok", "um", ...) may come first.
4. A near miss (score ≥ 0.35) gets a second look with 0.5 s less lead-in, because a
   segment's transcript depends on how much lead-in it has.

Rejected for "hey mirror" (unit-tested): "the mirror is clean", "they admired the mirror",
"hey Miranda", "hey Miller", "hey Mira", "a mirror", "mirror mirror on the wall".

This replaces the planned open-vocabulary keyword spotter after testing:

- sherpa-onnx's only English KWS model (`kws-zipformer-gigaspeech-3.3M`) is trained on
  GigaSpeech, whose terms allow non-commercial research and education only. The zh-en
  KWS model does not say what it was trained on. Neither is safe for a commercial product.
- A LibriSpeech-only (CC BY 4.0) streaming zipformer used as a keyword spotter detected
  "hey mirror" in 0 of 8 test clips at any threshold. Its plain transcripts gave "HAY
  MIRROR", "U MIRROR", "HOMERA" (audiobook speech has almost no "hey").
- Moonshine base (MIT) often returned nothing for a short "hey mirror" once a realistic
  microphone noise floor was added (0 of 9 noisy clips), although it handles longer
  commands well. Whisper tiny.en recognised 8 of 9 clean and 8 of 9 noisy clips, so it
  does both jobs and one ASR model is loaded.

Any phrase works with no training. Validation (`wake.py`) uses the same rules as the
backend and phone app: letters a to z only (English model; spaces and `, . ! ? ' -` are
allowed and ignored, digits are not), 2 to 4 words, at least 6 letters as typed, and at
most 40 characters. Letters are counted as typed: "okay okay" has 8 letters even though
matching treats "okay" and "ok" as the same word. An unusable phrase is a `model` error at
start, with the same sentence `--check --wake-word` prints.

**Choosing the phrase matters.** These were tested with the listener's own TTS voice
(random each take), 15 takes each, Whisper tiny.en:

| Phrase                   | Hits                        | Typical misses                        |
| ------------------------ | --------------------------- | ------------------------------------- |
| hey magic mirror         | 13/15                       | "Hey Magit Mira"                      |
| okay mirror              | 11/15                       | "Okay, Mary"                          |
| hey captain              | 9/15                        | "A kept in"                           |
| **hey mirror** (default) | 7/15 (6/20 in a second run) | "Hey Mary", "Hey Mira", "Hey Merrick" |
| hello mirror             | 5/15                        | "Hello Bear"                          |
| hey skyglass             | 4/15                        | "Hey Sky Bliss", "Hey Skygless"       |
| mirror mirror            | 2/15                        | "Me, remember"                        |

Longer, distinctive phrases wake far more reliably. Human speakers were not tested.

## Models and licences

`models.json` lists every file with a pinned URL (a GitHub release **asset id**, whose
content never changes because a re-upload gets a new id, or a Hugging Face **commit**
revision), sha256, size, licence and purpose. Only the listed files are kept from an
archive.

| Model                                                                                                   | Purpose                               | Download          | On disk     | Licence                                                |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------- | ----------------- | ----------- | ------------------------------------------------------ |
| Silero VAD (sherpa-onnx export, `silero_vad.onnx`)                                                      | speech segments                       | 0.6 MB            | 0.6 MB      | MIT                                                    |
| Whisper tiny.en int8 (OpenAI; sherpa-onnx export, HF `csukuangfj/sherpa-onnx-whisper-tiny.en@d026532c`) | wake check + command transcript       | 103.6 MB          | 103.6 MB    | MIT                                                    |
| Piper `en_US-ljspeech-medium` (rhasspy/piper-voices; sherpa-onnx export)                                | the mirror's voice, 22.05 kHz         | 67.2 MB (archive) | 63.5 MB     | MIT; trained from scratch on LJ Speech (public domain) |
| `lexicon-en-us.txt` (k2-fsa/sherpa-onnx `tts-models` release)                                           | word -> phoneme lexicon for the voice | 6.3 MB            | 6.3 MB      | **not stated**, see below                              |
| **Total**                                                                                               |                                       | **~178 MB**       | **~174 MB** |                                                        |

Code dependencies: sherpa-onnx 2.0.1 (Apache-2.0, bundles onnxruntime, MIT), sounddevice
(MIT) with PortAudio (MIT), numpy (BSD).

Licence notes:

- sherpa-onnx **2.x removed espeak-ng (GPL-3.0)**, so nothing GPL is linked. As a
  consequence, Piper voices need a lexicon instead of espeak phonemization.
- **`lexicon-en-us.txt` has no stated licence.** Its header says it was generated from
  "CMUDict + en_list + compounds". CMUdict is BSD-style; `en_list` is presumably
  espeak-ng's word list (GPL-3.0). It is published by the Apache-2.0 sherpa-onnx project
  as the replacement for espeak. **Have this reviewed before a commercial release.** The
  fallback is a lexicon built from CMUdict alone, which needs ARPAbet-to-Piper phoneme
  mapping and would lower voice quality.
- Avoided on purpose: GigaSpeech-trained models (non-commercial data); openWakeWord's
  pretrained models (CC BY-NC-SA); Piper voices fine-tuned from `lessac` (Blizzard 2013,
  non-commercial) such as `libritts_r`, `sam` and `ryan`-based voices; `hfc_*` (CC BY-NC-SA
  data); non-English Moonshine (non-commercial community licence).

## Tuning

| Knob                                     | Where           | Default              | Notes                                                                                                                                                                                                                          |
| ---------------------------------------- | --------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `WAKE_MATCH_THRESHOLD`                   | `wake.py`       | 0.85                 | Raise for fewer false wakes, lower if the mirror misses you.                                                                                                                                                                   |
| `STRIP_THRESHOLD`                        | `wake.py`       | 0.6                  | Looser match used only to take a misheard phrase ("Hey Mira, ...") off a command said in the same breath as the wake phrase.                                                                                                   |
| `FILLERS`                                | `wake.py`       | ok, um, uh, ...      | Words allowed before the phrase.                                                                                                                                                                                               |
| `Timings`                                | `voice_core.py` | see file             | pre-roll 1.0 s, end silence 0.8 s, max 10 s, no-speech 4 s, backend timeout 20 s, speak tail 0.4 s, chime tail 0.15 s, mic retry 5 s, max segment 12 s, second look 0.35 / 0.5 s, playback watchdog 8 s + 0.12 s per character |
| VAD threshold / min silence / min speech | `engines.py`    | 0.5 / 0.3 s / 0.25 s | min silence splits "hey mirror ... (pause) ... command".                                                                                                                                                                       |
| `ASR_THREADS`, `TTS_THREADS`             | `engines.py`    | 2 / 2                | Leave cores for the presence detector and the kiosk.                                                                                                                                                                           |

The pre-roll is 1 s because Silero can flag a soft onset ("wh-at's") 0.5 s late. With a
0.5 s pre-roll the first word was cut and mangled.

## Measured on the dev Mac (Apple Silicon, macOS arm64)

| What                                                                     | Result                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Model load                                                               | 1.2 to 1.4 s                                                                                                                                                                                                                                                |
| Wake check (1.1 to 1.9 s segment)                                        | 0.02 to 0.10 s                                                                                                                                                                                                                                              |
| Command transcription (1.9 to 3.6 s)                                     | 0.05 to 0.15 s                                                                                                                                                                                                                                              |
| Reply "The weather at K J F K is VFR..." (7.7 s of speech)               | first audio 0.19 s; synthesis done 0.42 s after `say` (`--no-playback`)                                                                                                                                                                                     |
| VAD                                                                      | 0.2 s of CPU per 60 s of audio                                                                                                                                                                                                                              |
| Memory (RSS)                                                             | ~425 MB idle with models loaded, ~520 MB after speaking                                                                                                                                                                                                     |
| Wake hits, macOS voices "Hey mirror. What's the weather at the airport?" | 8/9 clean, 8/9 with a -54 dBFS noise floor (miss: "Hey Mira")                                                                                                                                                                                               |
| False wakes                                                              | 0 on the negative clips (incl. "They admired the mirror. Hey Miranda!")                                                                                                                                                                                     |
| Commands, 7 phrases x 3 macOS voices, clean and noisy                    | mostly exact ("When is my first flight tomorrow?", "Set a timer for 10 minutes.", "Show me the TFRs near me."). A fast leading "What's" often comes out as "Watch"/"Once". **"METAR" is heard as "matter"** every time, and "VFR" sometimes as "visit VFR". |

For the backend: match intents on key words rather than exact text, and treat "matter" (and
"metro", "meter") next to an airport or ICAO letters as METAR. Numbers arrive as digits
("10 minutes"). Text sent in `say` may use digits, times (`7:40`), `%`, `°`, `kt`, `SM` and
ICAO codes: the listener reads digits and units as words, spells unknown short tokens letter
by letter (KJFK reads as "K J F K") and respells METAR/TAF/NOTAM.

On a Pi expect roughly 5 to 10 times these times (not measured). Replies stream sentence by
sentence, so the first sentence plays while the rest is synthesised.

## Tests

```bash
cd packages/voice
venv/bin/python -m pytest -q                 # everything; model tests run if models are present
python -m pytest -q                          # CI: needs only pytest + numpy (model/audio tests skip)
venv/bin/python -m flake8 --max-line-length=120 --ignore=E501,W503 *.py tests/
```

The state machine (`voice_core.py`) is tested with fakes for the VAD, ASR, microphone,
speaker and clock. Tests marked `models` load the real models and build their test speech
with the listener's own voice, so no recordings are needed. Tests marked `audio` need
PortAudio.

## Files

| File                             | Role                                                                           |
| -------------------------------- | ------------------------------------------------------------------------------ |
| `listener.py`                    | CLI, stdio protocol, threads, main loop                                        |
| `voice_core.py`                  | State machine (pure; no models, devices or threads)                            |
| `wake.py`                        | Wake phrase validation, matching, stripping                                    |
| `textnorm.py`                    | Numbers to words, transcript normalisation, text prepared for the voice        |
| `engines.py`                     | sherpa-onnx VAD / Whisper / Piper adapters                                     |
| `audio_io.py`                    | PortAudio microphone and speaker, resampler, chime, WAV source, device listing |
| `fetch_models.py`, `models.json` | Model manifest and downloader (stdlib only)                                    |

## Still to check on a real mirror

None of this has run on a Raspberry Pi, a far-field USB microphone or PipeWire yet:

- `pip install -r requirements.txt` on Trixie aarch64 (wheels exist for cp313
  manylinux aarch64) and `--check`.
- `--list-devices` under PipeWire: which names appear (`pipewire`, `default`, `hw:`
  devices), and whether `default` reaches the PipeWire default source and sink.
- Selecting a PipeWire node by name through `PIPEWIRE_NODE` (needs `pipewire-alsa`).
- Opening a USB mic that only supports 44.1 or 48 kHz (the resampler path), stereo-only
  mics, and unplugging/replugging the mic (`no_microphone`, then automatic recovery).
- Wake rate and false wakes with real voices at 1 to 3 m, with TV or music playing, and
  the CPU use of one transcription per speech segment while people talk nearby.
- Wake-to-chime and command-to-`utterance` latency on Pi 4 and Pi 5; TTS real-time factor
  (Piper medium fp32 measured RTF 0.07 here).
- Memory (~0.5 GB) next to the presence detector and Chromium on 1 or 2 GB boards.
- Echo: is the 0.4 s tail enough with the speaker inches from the mic?
- Playback while Spotify Soloist holds the same sink (PipeWire should mix both).
