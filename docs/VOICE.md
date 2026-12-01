# Voice assistant

The mirror can listen for a wake phrase ("hey mirror" by default) and answer spoken requests:
the airport's METAR, the weather, the time, the calendar, to-do lists, chores and reminders, a
widget shown large, the layout, sleeping the display, and the Spotify speaker. The answer is
spoken through a speaker if there is one, and always shown on the glass.

**Status:** built and unit tested (backend, listener state machine, mirror overlay, phone
helpers). The listener has only run on a Mac (Apple silicon) with its built-in microphone and
synthetic test speech. It has not run on a Raspberry Pi, with a far-field USB microphone, under
PipeWire, with real voices at a distance, or alongside the presence detector and Chromium. The
optional Claude call has never been made with a real API key. Finish the
[device checklist](#not-yet-tested-on-a-device) before relying on it.

## What it is

- **Opt-in add-on**, like the [Spotify speaker](SPOTIFY.md). Nothing is installed unless the
  owner runs `scripts/install-voice.sh`. It is not part of `scripts/setup-pi.sh`, a release or the
  kit card image, and `voice.enabled` is `false` by default.
- **Speech stays on the mirror.** Voice activity detection, the wake phrase check, speech to text
  (Whisper tiny.en) and text to speech (a Piper voice) all run on the mirror's CPU with
  [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx). The listener makes no network
  connections at runtime; only the installer downloads the models.
- **No audio is written to disk.** Microphone audio is held in memory only (about 1 s of
  pre-roll, the current speech segment and the command being recorded) and dropped once it has
  been transcribed.
- **No ports.** The listener talks only to the backend that started it, over stdin/stdout.
- **Built-in commands first.** A local grammar (`services/voice-grammar.ts`) understands the
  commands in the [table below](#commands), offline. Only if the owner adds their own Anthropic
  API key does a request the grammar does not understand go to Claude, as text
  ([Anthropic API key](#optional-anthropic-api-key)).
- **A fixed list of actions.** Whatever is said, the backend can only run one of the actions
  registered in `services/voice-actions.ts`, with parameters that pass that action's schema.
  There is nothing for WiFi, the license, pairing, users or faces, updates, setup or calendar
  accounts ([SECURITY.md](SECURITY.md#voice-assistant-optional)).
- **Replies are written by code,** from each service's data (`services/voice-phrasing.ts`),
  never by a language model.
- **Not** a general assistant: no questions about the world, no timers or alarms, no creating
  reminders or calendar events, no music search, no smart-home control. Weather is always for
  the mirror's own location.
- The listener (`packages/voice/listener.py`) runs as a **child process of the backend**
  (`skyglass-backend`, `packages/backend/src/services/voice.ts`), not as a PM2 app or a system
  service. The backend starts it when `voice.enabled` is true and the listener is installed
  (`packages/voice/venv/bin/python` exists and `listener.py --check` exits 0). It restarts the
  listener with backoff (2 s doubling to 60 s) if it exits, except after a startup error (exit
  status 2: an unusable wake phrase or model), which waits for the settings or the install to
  change. It stops the listener's process group on shutdown. Its pid is kept in
  `data/voice/listener.pid`, so a listener left by a backend that was killed is ended before a
  new one starts.
- **Platform:** 64-bit Raspberry Pi OS (Bookworm or Trixie) and macOS on Apple silicon (for
  development). Only the Mac has been tried.

## Requirements

- **A USB microphone** (part B3 in the [bill of materials](HARDWARE.md#optional-microphone)).
  Without one the listener keeps running and tries the microphone again every 5 s.
- **A speaker is optional.** Replies are always shown on the glass; set
  `voice.speak_replies: false` to keep the mirror silent. The same USB speaker as the Spotify
  speaker works (part B2).
- **Memory.** On the dev Mac the listener used about 425 MB (resident) with the models loaded
  and about 520 MB after speaking. Use the 4 GB Pi from the bill of materials; whether it fits
  next to the presence detector and Chromium on a Pi has not been measured, and boards with less
  memory have not been tried.
- **CPU.** Every speech segment the microphone picks up is transcribed to check for the wake
  phrase, so continuous talk, a TV or music in the room keeps a CPU core busy. How much on a Pi
  has not been measured (on the Mac a wake check took 0.02 to 0.1 s).
- Python 3.11 or newer (Bookworm ships 3.11, Trixie 3.13), PortAudio (`libportaudio2`) and
  PipeWire or PulseAudio for the SkyGlass user, with `pipewire-alsa`. The installer checks
  these.
- About 1.5 GB free for the Python packages and the speech models (about 178 MB of models).

## How it works

```
microphone -> VAD -> wake phrase -> record command -> speech to text -> backend
                                                                          | grammar, or Claude
                                                                          | -> one allowed action
speaker    <- text to speech <---------------------------------------- reply (written in code)
```

**The wake phrase.** There is no dedicated keyword-spotting model. Silero VAD finds speech in
the microphone stream; each speech segment is transcribed locally by Whisper tiny.en, and the
mirror wakes only if that transcript opens with the wake phrase (fuzzy match, one filler word
such as "ok" or "um" allowed before it). The wake phrase and the command can be said in one
breath ("hey mirror, what's the weather") or with a pause; after the wake phrase a short chime
plays (if there is a speaker) and the command is recorded until 0.8 s of silence (at most 10 s).

Why not a keyword model: the only English keyword-spotting model for sherpa-onnx is trained on
GigaSpeech, whose terms allow non-commercial research only; openWakeWord's pretrained models are
CC BY-NC-SA; and the commercially usable alternatives that were tried missed "hey mirror" in
most test clips. Whisper tiny.en (MIT) recognised it in 8 of 9 test clips and also transcribes
the command, so one speech model does both jobs. The cost is CPU: every segment is transcribed,
not just the ones that contain the phrase. Details, measurements and tuning:
[`packages/voice/README.md`](../packages/voice/README.md).

**Choose the phrase with care.** In the listener's synthetic tests (its own voice, 15 takes
each), "hey magic mirror" was recognised 13 times, "okay mirror" 11 and the default "hey mirror"
only 7. Longer, distinctive phrases wake more reliably. Human voices have not been tested.

**Protocol.** One JSON object per line. The backend sends `listen` (open or close the
microphone; it starts closed), `say` (speak a reply) and `resume`. The listener sends `ready`,
`wake`, `utterance` (the command text, wake phrase removed), `spoke`, `error`
(`no_microphone`, `audio`, `model`) and `microphone` (a missing microphone has been found
again, which clears the `no_microphone` problem). The microphone device is released whenever listening is off,
and the listener exits when its stdin closes, so a dead backend never leaves a live microphone.
While the mirror speaks (plus 0.4 s) and during the chime, captured audio is thrown away so the
mirror does not hear itself. Full protocol:
[`packages/voice/README.md`](../packages/voice/README.md#protocol).

**An exchange** (`services/voice.ts`): `wake` puts the mirror into `listening` (and lowers any
music, see [Spotify by voice](#spotify-by-voice)); the `utterance` moves it to `thinking`, where
`services/voice-commands.ts` turns the text into one action:

1. the local grammar;
2. if nothing matched and an API key is installed, Claude picks an action; without a key the
   reply is "Sorry, I can't do that yet." followed by a few examples;
3. the parameters are checked against the action's schema;
4. an action that needs someone at the mirror is refused while nobody is there (the only place
   this check is made, for spoken, Claude-chosen and typed commands alike);
5. the action runs and returns its reply, and sometimes a widget to show large.

Then `speaking` while the listener reads the reply (skipped with `speak_replies: false` or no
running listener), and the transcript and reply stay on the glass for about 8 s. Time limits:
20 s for a command after the wake phrase, 15 s to work out and run the action (then "That is
taking longer than usual. It may still go through.", because the action cannot be cancelled),
and 5 s plus about 0.6 s a word for speaking. A spoken command that arrives while a typed one is
being handled is dropped.

## Install

On the mirror, as the user that runs SkyGlass (not root, not with `sudo`; the script never calls
`sudo`). The mirror must be set up first (`config/config.yaml` exists).

```bash
cd ~/SkyGlass
./scripts/install-voice.sh                    # install, asks for an optional API key, enables, restarts the backend
./scripts/install-voice.sh --key-file <path>  # same, Anthropic key read from the first line of a file
./scripts/install-voice.sh --no-key           # same, without asking for a key
```

`npm run install:voice` runs the same script. The key is never passed as an argument. The script
is safe to interrupt and run again: each step checks first. It:

1. Checks the platform: 64-bit userland on Linux (a 32-bit OS stops; x86_64 only warns, for
   development), Bookworm or Trixie (other releases get a warning), or macOS on Apple silicon.
2. Checks for Python 3.11 or newer with `venv`, PortAudio (`libportaudio2`), a running PipeWire or
   PulseAudio for the user (installed but not running only warns) and `pipewire-alsa`. If
   anything is missing it prints one `sudo apt install ...` line and stops.
3. Takes a lock in `data/voice/` (mode 700) so two runs never overlap, and warns if less than
   about 1.5 GB is free.
4. Creates `packages/voice/venv` (or replaces a broken one) and installs
   `packages/voice/requirements.txt` (sherpa-onnx 2.0.1, sounddevice, numpy): prebuilt wheels
   only (nothing is compiled on the mirror), from PyPI over HTTPS only, with every `PIP_*`
   variable and `pip.conf` ignored. A `requirements.txt` line that is anything but a
   `name==version` pin (optionally with `--hash=`) is refused. If a package has no wheel for the
   platform, it says so and stops.
5. Downloads the speech models into `data/voice/models` (`fetch_models.py`; every file pinned by
   URL, size and sha256 in `packages/voice/models.json`; files that already match are skipped).
6. Runs `listener.py --check` (up to 120 s). If it fails, voice is not turned on.
7. Lists the audio devices and warns if there is no microphone.
8. Asks for an optional Anthropic API key (typing hidden; Enter skips) and stores it in
   `data/voice/api-key` (mode 600). A key already there is kept.
9. Sets `voice.enabled: true` in `config/config.yaml`, changing only that line, and checks the
   result with the backend's YAML parser (shared code: `scripts/lib/addon.sh`, also used by
   `install-spotify.sh`).
10. Restarts `skyglass-backend` under PM2 (skipped when nothing changed and the listener already
    runs) and waits up to 20 s for the listener.

Other modes (one at a time):

```bash
./scripts/install-voice.sh --check            # self-check and audio devices; changes nothing
./scripts/install-voice.sh --config-only      # only set voice.enabled: true (restart the backend yourself)
./scripts/install-voice.sh --disable          # set voice.enabled: false and restart the backend; files stay
./scripts/install-voice.sh --remove-key       # delete data/voice/api-key, restart the backend
./scripts/install-voice.sh --refresh          # pip install + models + self-check of an installed venv;
                                              # no prompts, no config change, no restart (used by update.sh)
./scripts/install-voice.sh --uninstall [--yes]  # disable, then delete packages/voice/venv and data/voice
```

`--uninstall` asks for confirmation unless `--yes` is given. Nothing is installed outside the
SkyGlass directory, so it removes everything.

**Updates** keep `packages/voice/venv` and `data/voice/`. When a release changes
`packages/voice/requirements.txt` or `models.json`, `scripts/update.sh` snapshots the venv and
runs `install-voice.sh --refresh`. A failed refresh never fails the update: it logs a warning,
puts the old venv back, and voice may stay off until `install-voice.sh` is run again. If the
update itself is rolled back after new models were fetched, the rollback runs `--refresh` again
to fetch the previous models (needs the network) ([UPDATES.md](UPDATES.md)).

### Dev machine (macOS)

The installer works on a Mac with Apple silicon (the macOS wheels bundle PortAudio; the Linux
checks are skipped) and warns that the backend is not under PM2. Then:

```bash
npm run dev:voice      # the listener alone: microphone open at once, repeats each command back (no backend)
npm run dev:mirror     # the backend starts the listener itself (voice.enabled: true)
```

With `require_presence: true` the backend keeps the microphone closed until someone is present:
run the detector, or `npm run setup:dev -- presence on`. More in
[LOCAL_DEVELOPMENT.md](LOCAL_DEVELOPMENT.md#voice-assistant).

## Configuration

`config/config.yaml` (defaults in `config/default.yaml`):

```yaml
voice:
  enabled: false
  wake_word: hey mirror
  input_device: '' # microphone name; empty = default input
  output_device: '' # speaker name; empty = default output
  require_presence: true # microphone is only open while someone is at the mirror
  speak_replies: true # false = replies are shown on the glass only (no speaker needed)
  model: claude-opus-5-5 # used only when data/voice/api-key exists
```

| Key                | Meaning                                                                                                                                                                                                                                                                              |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `enabled`          | Run the listener. Only `true` turns it on.                                                                                                                                                                                                                                           |
| `wake_word`        | Two to four words, letters a to z only, at least six letters, at most 40 characters; stored lower case. The backend, the phone app and the listener use the same rule. Anything else in `config.yaml` falls back to `hey mirror`.                                                    |
| `input_device`     | Microphone, passed as `--input-device`: a PortAudio index, an exact name or part of one (case-insensitive), or a PipeWire node name (opened through the `pipewire` ALSA device with `PIPEWIRE_NODE`). Empty = the default input. Leading dashes are removed; at most 128 characters. |
| `output_device`    | Speaker, `--output-device`, same rules. Empty = the default output.                                                                                                                                                                                                                  |
| `require_presence` | `true` (default): the microphone is open only while the presence detector sees someone. `false`: it is open whenever the listener runs ([Nobody at the mirror](#nobody-at-the-mirror)). Anything but `false` means on.                                                               |
| `speak_replies`    | `false`: replies are shown on the glass only. Anything but `false` means on.                                                                                                                                                                                                         |
| `model`            | Claude model id for [the optional API key](#optional-anthropic-api-key). Not set or not a model id: `claude-opus-5-5`.                                                                                                                                                               |

`enabled`, `wake_word`, `require_presence` and `speak_replies` can also be changed from the phone
app, which applies them at once. The devices and the model are set only in `config.yaml`; after
editing it by hand restart the backend (`pm2 restart skyglass-backend`). Device names are listed
by `./scripts/install-voice.sh --check` (or `listener.py --list-devices`).

### Files and environment

| Path                       | Written by        | Contents                                                     |
| -------------------------- | ----------------- | ------------------------------------------------------------ |
| `packages/voice/venv/`     | installer         | The listener's Python (git-ignored, kept by updates)         |
| `data/voice/` (mode 700)   | installer/backend | Git-ignored, kept by updates, emptied by the kit image scrub |
| `data/voice/models/`       | installer         | The speech models                                            |
| `data/voice/api-key`       | installer/backend | The owner's optional Anthropic API key, one line, mode 600   |
| `data/voice/listener.pid`  | backend           | Pid of the listener the backend started                      |
| `data/voice/.install-lock` | installer         | Present only while the installer runs                        |

| Variable                     | Read by                      | Effect                                                                                            |
| ---------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------- |
| `SKYGLASS_VOICE_DIR`         | backend, installer, listener | Moves `data/voice` (the path must end in `/voice` for the installer)                              |
| `SKYGLASS_VOICE_PYTHON`      | backend                      | Interpreter for the listener (default `packages/voice/venv/bin/python`; `PATH` is never searched) |
| `SKYGLASS_VOICE_VENV`        | installer                    | Where the installer creates the venv (must end in `/venv`); set `SKYGLASS_VOICE_PYTHON` to match  |
| `SKYGLASS_VOICE_BASE_PYTHON` | installer                    | The `python3` the venv is made from                                                               |
| `SKYGLASS_CONFIG_FILE`       | installer                    | Another `config.yaml`                                                                             |
| `SKYGLASS_VOICE_DEBUG`       | backend                      | `1`: log the text of each command and reply (default: only the action and lengths)                |

On Linux the backend sets `XDG_RUNTIME_DIR=/run/user/<uid>` for the listener when PM2 has not, so
it finds PipeWire.

## Optional Anthropic API key

Without a key the mirror understands only its built-in commands, fully offline. With the
owner's own key in `data/voice/api-key`, a request the grammar does not match is sent to
Anthropic's API, and Claude picks **one** action from the same list and its parameters
(`services/voice-interpreter.ts`). Claude does not write the reply: the action's code does, and
there is no second model turn. Usage is billed to the owner's Anthropic account; SkyGlass ships
no key.

- **What is sent:** the transcript text (at most 300 characters; never audio), a fixed system
  prompt, the action list as tools (names, descriptions, parameter schemas, including the list of
  widget ids), and three lines of context: the current date and time at the mirror, the names of
  the to-do lists, and the layout names of the recognised person. List and layout names are
  sent only while someone is at the mirror (layout names only when the person is recognised);
  otherwise both say "none". Nothing else: no calendar, list items, chores, location or names
  of people.
- **What is not sent:** anything the grammar understood. Those requests never leave the mirror.
- **Model:** `voice.model`, default `claude-opus-5-5`. To change it, set `model:` in the
  `voice:` block of `config/config.yaml` and restart the backend. The request uses one tool per
  action (strict for the actions that take parameters), `tool_choice: auto` (with parallel tool
  use off), effort `low` (left out for older models that reject it), Anthropic's server-side
  fallback on refusals (beta `server-side-fallback-2026-07-01`), `max_tokens` 8000, one attempt
  and a 10 s timeout.
- A refusal, a timeout, an API error or arguments that fail the schema all end in the
  "can't do that" reply. A tool call for an action that needs someone at the mirror is still
  refused while nobody is there.
- The key is read on every request, so adding, replacing or removing it takes effect at once.
  It is never logged or sent back by the API.
- **Not yet tried with a real key:** the request shape against the live API, the latency and the
  cost per request are unknown ([PRE_LAUNCH_CHECKLIST.md](PRE_LAUNCH_CHECKLIST.md)).

Add or remove the key from the phone (Widgets, Add-ons, Voice assistant) or with the installer
(`--key-file`, `--remove-key`). The installer accepts one token starting with `sk-ant-`.

## Commands

The grammar matches on a normalised transcript (lower case, no punctuation, "what's" read as
"what is", "to do" as "todo", the wake phrase and words like "please" or "can you" dropped). It
also reads Whisper's usual mishearings: "matter", "meter" or "meta" as METAR, "taff" as TAF, and
several spellings of Spotify. Phrases it does not match go to Claude when there is a key.

**At the mirror** means the action only runs while the presence detector reports someone;
otherwise the reply is "I can only do that when I can see you at the mirror." **Personal**: only
for widgets that show someone's own data (calendar, next event, countdown, birthdays, to-do
list, reminders, chores, meal plan, photo frame; `PERSONAL_WIDGETS` in `voice-actions.ts`).

| Action             | Examples                                                                                                                           | At the mirror | Notes                                                                   |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------- | :-----------: | ----------------------------------------------------------------------- |
| `airport_weather`  | "what's the METAR", "conditions at the airport", "is it VFR", "can I fly", "weather at KJFK", "metar for kilo juliet foxtrot kilo" |       -       | Home airport unless an ICAO code is said (letters or phonetic alphabet) |
| `weather_now`      | "what's the weather", "how cold is it", "is it raining"                                                                            |       -       | The mirror's location only                                              |
| `weather_forecast` | "what's the forecast", "will it rain tomorrow", "do I need an umbrella"                                                            |       -       | Today or tomorrow                                                       |
| `time_now`         | "what time is it"                                                                                                                  |       -       |                                                                         |
| `date_today`       | "what's the date", "what day is it"                                                                                                |       -       |                                                                         |
| `sun_times`        | "when is sunset", "when does the sun come up", "sunrise and sunset"                                                                |       -       |                                                                         |
| `next_event`       | "what's next", "when is my next flight"                                                                                            |      yes      | Calendar events and flight duties, next 14 days                         |
| `agenda`           | "what's on my calendar today", "what do I have tomorrow", "am I free tomorrow"                                                     |      yes      | Up to five events read out                                              |
| `todo_read`        | "what's on my shopping list", "read my to-do list"                                                                                 |      yes      | First list when none is named; shows the to-do widget large             |
| `todo_add`         | "add milk to my shopping list", "add call the bank"                                                                                |      yes      |                                                                         |
| `todo_done`        | "check off milk", "mark the laundry as done", "milk is done"                                                                       |      yes      | Changes nothing when several items match                                |
| `chores_today`     | "what are my chores"                                                                                                               |      yes      | Today's open chores, by person                                          |
| `reminders_today`  | "what are my reminders"                                                                                                            |      yes      | Reminders due today; voice cannot create one                            |
| `music_play`       | "play", "play music", "resume", "play Spotify"                                                                                     |       -       | [Spotify by voice](#spotify-by-voice); "play <something>" cannot search |
| `music_pause`      | "pause", "stop", "stop the music"                                                                                                  |       -       |                                                                         |
| `music_next`       | "next", "skip this song"                                                                                                           |       -       |                                                                         |
| `music_previous`   | "previous song", "play that again"                                                                                                 |       -       |                                                                         |
| `music_volume`     | "louder", "turn it down", "set the volume to 30", "forty percent"                                                                  |       -       | Steps of 10                                                             |
| `now_playing`      | "what's playing", "what song is this"                                                                                              |       -       |                                                                         |
| `show_widget`      | "show the radar", "show me the winds aloft", "open the calendar", "switch to the radar"                                            |   personal    | Shows the widget large for 30 s (below)                                 |
| `dismiss`          | "never mind", "close", "thanks"                                                                                                    |       -       | Closes the widget shown large                                           |
| `switch_layout`    | "switch to my weekend layout", "use the night layout"                                                                              |      yes      | The recognised person's saved layouts                                   |
| `display_sleep`    | "go to sleep", "good night", "turn off the screen"                                                                                 |       -       |                                                                         |
| `help`             | "help", "what can you do"                                                                                                          |       -       | Says a few examples                                                     |
| `unsupported`      | anything else                                                                                                                      |       -       | "Sorry, I can't do that yet." (plus examples when there is no key)      |

Spoken names for `show_widget` are listed in `WIDGET_NAMES` in `services/voice-actions.ts` (for
example "metar", "taf", "flight rules", "notams", "tfrs", "winds aloft", "weather", "forecast",
"hourly", "alerts", "radar", "sunrise", "tides", "clock", "calendar", "news", "stocks", "photos",
"now playing"). The QR code, text and spacer widgets cannot be shown this way. A test in
`voice-actions.test.ts` pins the exact list of actions.

## Nobody at the mirror

`require_presence` decides whether the microphone is open while the presence detector sees
nobody.

- **`true` (default):** the backend sends `listen` off when the last person leaves and on when
  someone arrives, and the listener releases the microphone device in between. Nothing is heard
  while nobody is in front of the mirror.
- **`false`:** the microphone is open whenever the listener runs, **including while the display is
  dark**, and nothing on the glass shows that it is open (the display is off). A wake phrase from
  across the room turns the display on for the exchange and the few seconds the reply stays up.
  Actions marked "at the mirror" (and showing a personal widget) are still refused until someone
  stands in front of it; music, the time, the weather, showing other widgets and sleeping the
  display work for anyone in earshot.

Typed commands (`POST /api/voice/command`) go through the same presence check.

## Spotify by voice

With the [Spotify speaker](SPOTIFY.md) installed, enabled and signed in, the music commands send
playback commands to Soloist over its loopback WebSocket (`services/voice-music.ts`,
`SpotifyService.play/pause/next/previous/setVolume` in `services/spotify.ts`). Replies are kept
very short ("Playing.", "Paused.", "Skipping.", "Volume forty.") so they do not talk over the
music. If the speaker is not set up, not running or not signed in, the reply says so.

- **Play** makes the mirror the active Spotify Connect device if it is not (`activate`), then
  resumes what is loaded. If nothing starts within 3 s and `spotify.default_uri` is set, it asks
  Soloist to play that playlist, album, track or episode ("Starting your default music.") without
  waiting again. With neither, the reply asks to start something from the Spotify app once or set
  a default playlist in the SkyGlass app.
- **No search.** SkyGlass does not use the Spotify Web API. "Play some jazz" resumes what was
  playing and says it cannot search.
- **Volume** steps by 10 from the volume the person set, or jumps to a level from 0 to 100.
- **Ducking:** when the wake phrase is heard while music plays, the volume drops to a quarter of
  its level (at least 5) until the exchange ends, then goes back. If the command itself set the
  volume, that volume is kept. If putting the volume back fails, the next exchange tries again.
  Typed commands do not duck.
- `spotify.default_uri` is set from the phone's Spotify screen (paste a share link) or in
  `config.yaml` as a `spotify:playlist|album|track|episode:<id>` URI or an `open.spotify.com` link.

**Untested:** Soloist's command interface is not covered by Spotify's documentation for these
cases, so `play` is written defensively. None of this has run against a real Soloist: a bare
`play` when Soloist is idle or not the active device, `activate`, whether `set_volume` is
confirmed by `volume_changed` events, and whether the ducking is audible and restores cleanly.

## On the mirror

`packages/frontend/src/components/VoiceOverlay.tsx` (rules in `voiceRules.ts`, status from
`GET /api/voice/status` and the `voice` WebSocket message, `modules/useVoiceStatus.ts`). Because
the mirror may have no speaker, everything said is also shown.

| State                                   | On the glass                                                                                      |
| --------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `off` / `standby` (microphone closed)   | Nothing                                                                                           |
| `idle` (microphone open)                | A small microphone mark at the top centre; for 6 s after it opens, the hint "Say “<wake phrase>”" |
| `listening`                             | The layout dims and "Listening" appears over a thin accent line                                   |
| `thinking`                              | What was heard, with the line sweeping                                                            |
| `speaking`, and about 8 s after a reply | The reply in large type, what was heard above it                                                  |
| `problem: no_microphone`                | A small "Voice: no microphone found" note while someone is present                                |

- **Spotlight:** an action that names a widget shows it large and centred over the dimmed layout
  for 30 s, with the settings of that widget in the current layout (or its defaults if the layout
  does not have it). "Never mind", pausing the music, switching layouts and sleeping the display
  close it. While nobody is present it shows only while the exchange is on screen.
- An exchange, its reply and a spotlight keep the display on; with nobody present, a wake phrase
  turns the display on (`server.ts`, stay-on reason `voice`).
- With nobody present and no exchange, the overlay shows nothing.
- The setup, license, registration and loading screens always win (the overlay is not mounted
  there); the pairing code and the orientation check sit above it. During a phone layout preview
  the conversation still shows, but no spotlight covers the layout being edited.

## Phone app

**Widgets, Add-ons, Voice assistant** (`packages/mobile/app/voice.tsx`):

- Not installed: what it is, what is needed (a USB microphone; a speaker optional) and the
  command to run over SSH (`./scripts/install-voice.sh`).
- Installed: an on/off switch with the live status ("Listening for ...", "Microphone off until
  someone is at the mirror", "No microphone found", ...), the wake phrase (two to four words),
  "Only listen when someone is at the mirror" (`require_presence`), "Speak replies"
  (`speak_replies`), the Anthropic API key (add, replace, remove; the phone never shows or stores
  it) and a few things to try.

The Widgets tab's Add-ons rows show On, Off or Not installed. The Spotify screen links here from
its "Voice control" row.

## API

All under the port 3001 gate ([SECURITY.md](SECURITY.md#port-3001)).

| Method | Path                  | Who                                             | Notes                                                                                                                                                                                                                                                                                                         |
| ------ | --------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/voice/status`   | any trusted caller                              | The status below                                                                                                                                                                                                                                                                                              |
| POST   | `/api/voice/command`  | the mirror itself (local) or the internal token | `{ text }` (1-300 chars) → `{ reply, action }`. Same path as a spoken command; spoken too when the listener runs. 409 `voice_disabled` or `busy`                                                                                                                                                              |
| GET    | `/api/voice/settings` | any trusted caller                              | `{ status, settings: { enabled, wakeWord, requirePresence, speakReplies, hasApiKey } }`                                                                                                                                                                                                                       |
| PUT    | `/api/voice/settings` | any trusted caller                              | Partial `{ enabled, wakeWord, requirePresence, speakReplies }`; answers like GET. A new wake phrase is also checked by the installed listener (`listener.py --check --wake-word`), 400 with its message if refused. 409 `not_configured` before setup, 409 `not_installed` when enabling without the listener |
| PUT    | `/api/voice/api-key`  | any trusted caller                              | `{ key }` → `{ hasApiKey: true }`; 400 `invalid_key` (the key is never echoed)                                                                                                                                                                                                                                |
| DELETE | `/api/voice/api-key`  | any trusted caller                              | → `{ hasApiKey: false }`                                                                                                                                                                                                                                                                                      |

```ts
{
  installed: boolean; // venv python exists and listener.py --check exits 0
  enabled: boolean; // voice.enabled
  state: 'off' | 'standby' | 'idle' | 'listening' | 'thinking' | 'speaking';
  wakeWord: string;
  transcript: string | null; // what was heard (kept about 8 s after the exchange)
  reply: string | null;
  spotlight: { module: string; until: number } | null; // widget id, epoch ms
  problem: null | 'no_microphone' | 'failed';
}
```

`standby` means the listener runs with the microphone closed (nobody present). `failed` means the
listener has exited at least twice in a row, each time within a minute of starting, and is not
running now. Settings changes are written to
`config.yaml` by `config/writer.ts`, which changes only those keys and keeps comments. Every
status change is broadcast as `{ type: 'voice', data: <status> }`.

## Turning it off and removing it

- **Off:** the switch in the phone app, or `./scripts/install-voice.sh --disable`. The listener
  stops and the microphone is released; the venv, models and key stay.
- **Forget the API key:** "Remove key" in the app, or `./scripts/install-voice.sh --remove-key`.
- **Remove it completely:** `./scripts/install-voice.sh --uninstall` deletes `packages/voice/venv`
  and `data/voice/` (models and key).

## Troubleshooting

Logs: `pm2 logs skyglass-backend --lines 100 | grep -i voice`. Backend lines start with
`[Voice]`; the listener's own log (stderr) is passed through with the same prefix. Neither logs
what was said by default: the backend logs `[Voice] Command (voice, 23 chars)` and
`[Voice] Ran airport_weather (reply 140 chars)`, the listener timings and lengths. To see the
text while debugging, start the backend with `SKYGLASS_VOICE_DEBUG=1`
(`[Voice] Heard (voice): "..."` and `[Voice] <action>: "..."`).

`./scripts/install-voice.sh --check` runs the self-check and lists the audio devices without
changing anything. `curl -s http://localhost:3001/api/voice/status` shows the state.

**Nothing happens when I say the wake phrase**

- `[Voice] Enabled, but the listener is not installed (no .../venv/bin/python)`: run the
  installer.
- `[Voice] listener.py --check failed (...); not starting the listener`: run
  `./scripts/install-voice.sh --check` to see why (missing models, a broken venv), then the
  installer again.
- `[Voice] Listener error no_microphone: ...`: no microphone, or it is busy. Plug in a USB
  microphone; the listener tries again every 5 s. If it is plugged in but not the default input,
  set `voice.input_device` (names from `--check`).
- `[Voice] Listener error model: ...`, `[Voice] Listener exited (code 2)` and
  `[Voice] Startup error; not restarting until the voice settings change`: the wake phrase or a
  model file is unusable. Status `problem: "failed"` until the settings or the install change.
- `[Voice] Listener exited (...)` repeating, status `problem: "failed"`: the lines before it say
  why.
- State `standby`: `require_presence` is on and the detector sees nobody.
- The wake phrase is misheard: try a longer one ("hey magic mirror"). To see what the listener
  hears, turn voice off (`--disable`, so the two do not fight over the microphone), then run
  `cd packages/voice && venv/bin/python listener.py --interactive --verbose`: the debug log shows
  each transcript.

**It wakes but does not understand**

- With `SKYGLASS_VOICE_DEBUG=1`, `[Voice] Heard (voice): "..."` shows what was transcribed.
  Without a key, anything outside the [command table](#commands) gets "Sorry, I can't do that
  yet."
- With a key: `The Anthropic API key in data/voice/api-key was rejected`,
  `Anthropic rate limit reached`, `Anthropic rejected the request: ...`,
  `Anthropic did not answer in time`, `Could not reach Anthropic`, `Claude declined the request`,
  `Claude chose ... with arguments that do not pass its schema`.
- "I can only do that when I can see you at the mirror": a personal command with nobody in front
  of the camera.

**It answers on the glass but says nothing**

- `speak_replies` is off, or there is no speaker: `[Voice] Listener error audio: ...`.
- The speaker is not the default output: set `voice.output_device`.
- `[Voice] The listener did not report the reply spoken; moving on`: playback hung.

**Other lines**

- `[Voice] No transcript after the wake word; going back to waiting`: nothing came back within
  20 s.
- `[Voice] Command took too long`: the action (or Claude) took over 15 s.
- `[Voice] Dropping an utterance that arrived during another exchange`: a spoken command came in
  while a typed one was being handled.
- `[Voice] Ending listener <pid> left over from an earlier backend`: normal after the backend was
  killed.
- `[Voice] Could not lower the music: ...` / `Could not restore the music volume: ...`: Soloist
  did not take the volume change; the next exchange tries the restore again, or set it in the
  Spotify app.

## Not yet tested on a device

Needs a Pi with SkyGlass installed, a USB microphone and, for the spoken parts, a speaker. None of
these have been done.

**Install and update**

- [ ] `./scripts/install-voice.sh` on a Pi 5 and a Pi 4 with 64-bit Bookworm and Trixie: the
      wheels install (cp313 aarch64 wheels are known to exist; Bookworm's Python 3.11 is
      unchecked), the models download,
      `--check` passes, voice turns on and the listener starts as a child of the backend.
- [ ] Running it again changes nothing; `--check`, `--disable`, `--remove-key`, `--config-only`
      and `--uninstall` do what they say.
- [ ] A missing package (`libportaudio2`, `pipewire-alsa`) gives one apt line and stops.
- [ ] An update whose release changes `requirements.txt` or `models.json`: `--refresh` runs from
      `update.sh`; with the network pulled during it, the update still succeeds and the old venv
      is put back.
- [ ] `sudo scripts/prepare-image.sh` on a reference Pi with voice installed: `packages/voice/venv`
      and `data/voice/` are gone from the image.

**Audio**

- [ ] `--list-devices` under PipeWire: which names appear (`pipewire`, `default`, `hw:`), and
      whether `default` reaches PipeWire's default source and sink.
- [ ] Picking a microphone and a speaker by PipeWire node name (`PIPEWIRE_NODE`, needs
      `pipewire-alsa`).
- [ ] A USB microphone that only does 44.1 or 48 kHz, a stereo-only one, and unplugging and
      replugging it (`no_microphone`, then recovery).
- [ ] A far-field USB microphone behind or beside the glass at 1, 2 and 3 m: wake rate with real
      voices, men's and women's, for "hey mirror" and "hey magic mirror".
- [ ] False wakes over an evening with a TV or music playing nearby.
- [ ] CPU use with continuous speech in the room (every segment is transcribed), next to the
      presence detector and Chromium; the kiosk and presence detection stay responsive.
- [ ] Memory next to Chromium and the detector on a 4 GB Pi.
- [ ] Wake-to-chime and command-to-reply latency on Pi 4 and Pi 5.
- [ ] Self-mute: is the 0.4 s tail enough with the speaker a few centimetres from the
      microphone (the mirror must not answer itself)?
- [ ] The listener and Soloist playing through the same PipeWire sink at once.

**Behaviour**

- [ ] `require_presence: true`: the microphone mark appears when someone arrives and the device is
      released when they leave (no capture stream for the listener in `wpctl status`).
- [ ] `require_presence: false`: a wake phrase with the display asleep turns it on, a personal
      command is refused, and the display sleeps again afterwards.
- [ ] The overlay states and a spotlight on real glass, readable from 2 m.
- [ ] A day of normal use: no repeating errors in `pm2 logs skyglass-backend`, and no files
      growing in `data/voice/`.

**Spotify by voice**

- [ ] "Play" with Soloist idle, paused, and not the active device; with and without
      `spotify.default_uri`.
- [ ] `activate` makes the mirror the active device.
- [ ] `set_volume` changes the volume and Soloist reports it back (`volume_changed`); "turn it
      up" steps from the right level.
- [ ] Ducking is audible on the wake phrase and the volume comes back after the reply, and after a
      timed-out exchange.
- [ ] Pause, next and previous.

**Phone and Claude**

- [ ] The Voice assistant screen on iOS and Android: install notice, switch, wake phrase errors,
      add, replace and remove a key.
- [ ] A real Anthropic key: one request the grammar does not know, the action chosen, latency and
      cost; a revoked key gives the "rejected" log line.
