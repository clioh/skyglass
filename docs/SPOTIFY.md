# Spotify Connect

The mirror can act as a Spotify Connect speaker: it shows up in the Spotify app's device list,
plays what you send it, and the **Now Playing** widget shows the cover, title, artists and a
progress line. While a track plays and nobody is at the mirror, the display can stay on and show
the track full screen ([Idle screen](#idle-screen)).

**Status:** built and unit tested. On a Pi 5 with 64-bit Trixie on 2026-11-15, a manual Soloist
run played a real playlist with correct metadata, and the installer's install, re-run,
`--update-binary`, `--config-only` and raspotify cleanup worked. The backend running Soloist on
the Pi, the idle screen on real glass, a USB speaker, the 90-day expiry path, podcasts, voice
control and the phone app's Spotify screen have not been tested yet. Finish the
[manual test](#manual-test) before relying on it.

## What it is

- The speaker is **Spotify Soloist**, Spotify's official headless Spotify Connect client.
- Why not librespot: SkyGlass first used [librespot](https://github.com/librespot-org/librespot),
  an unofficial open-source client. On the owner's Pi it connected but skipped every track,
  because Spotify's servers refused it audio keys (`error audio key 0 1`, librespot issue #1649).
  This happened on two different Premium accounts, and there is no client-side fix, so it was
  replaced with Soloist.
- **Spotify Premium is required.** Free accounts cannot play on Connect speakers.
- **Each owner needs their own Soloist API key** from Spotify for Developers
  (developer.spotify.com). The key is tied to that person's Spotify account. SkyGlass does not
  ship one.
- **The binary is never shipped.** Spotify's terms forbid redistributing the Soloist archives or
  binaries, so it is not in the repo, a release tarball or the kit image. Each mirror downloads it
  from Spotify's CDN itself.
- **Opt-in.** Nothing is installed unless the owner runs `scripts/install-spotify.sh`. It is not
  part of `scripts/setup-pi.sh` or the kit card image, and `spotify.enabled` is `false` by
  default.
- **Playback is controlled from the Spotify app** (phone, desktop, web), and, with the opt-in
  [voice assistant](VOICE.md), by voice: play/resume, pause, next, previous, volume and "what's
  playing" ([Voice control](#voice-control)). There is no search, and SkyGlass does not use the
  Spotify Web API. The SkyGlass phone app has a settings screen for the speaker
  ([Phone app](#phone-app)), not playback controls.
- Soloist runs as a **child process of the backend** (`skyglass-backend`,
  `packages/backend/src/services/spotify.ts`), not as a PM2 app or a system service. The backend
  starts it when `spotify.enabled` is true, the binary is present and runs (`soloist -V`), and an
  API key is in `data/spotify/api-key`. It restarts Soloist with backoff (2 s doubling to 60 s) if
  it exits, and stops it, with its crashpad helper process, on shutdown.
- The backend reads Soloist's state from Soloist's local WebSocket (bound to `127.0.0.1` on a
  free port, which Soloist writes to `data/spotify/soloist/ws.port`), and sends playback commands
  on the same socket only for the voice assistant (`play`, `pause`, `skip_next`, `skip_prev`,
  `set_volume`, `activate`).
- The backend records Soloist's pid in `data/spotify/soloist.pid`. If the backend was killed
  without a chance to stop Soloist, the next start ends that leftover process group before
  starting a new one, so the mirror does not appear twice. A second Soloist on the same data
  directory exits at once.
- **Builds expire** 90 days after their build date (Soloist then exits with code 10). The backend
  refreshes the binary itself: see [Binary updates](#binary-updates).
- **Platform:** verified only on a Pi 5 with 64-bit Raspberry Pi OS Trixie. Bookworm is expected
  not to work (Soloist appears to need glibc 2.38 or newer; Bookworm has 2.36), but this has not
  been tried. Soloist plays through PipeWire or PulseAudio.
- Like any Spotify Connect speaker, anyone with Spotify on the same network can pick the mirror
  and play on it.

## Install

You need a Soloist API key from Spotify for Developers first. Then, on the mirror, as the user
that runs SkyGlass (not root, not with `sudo`; the script calls `sudo` itself only to remove
leftovers of the old librespot installer):

```bash
cd ~/SkyGlass
./scripts/install-spotify.sh                    # asks for the key (typing is hidden)
./scripts/install-spotify.sh --key-file <path>  # or: read the key from the first line of a file
```

The key is never passed as an argument to the script. The script is safe to run again: each step
checks first and only changes what is missing. It:

1. Checks the OS release: Trixie is fine, Bookworm gets a warning (the `-V` check in step 5
   decides), anything else gets a warning and continues.
2. Checks that PipeWire or PulseAudio is running for the user. It stops if neither is installed
   (`sudo apt install pipewire pipewire-pulse wireplumber`) and warns if one is installed but not
   running.
3. Takes a lock in `data/spotify/` so the owner and the backend never run it at the same time
   (the lock, the time limits and the `config.yaml` edit in step 7 are shared with
   `install-voice.sh` in `scripts/lib/addon.sh`).
4. Removes what the old librespot installer left: librespot's files in `data/spotify/`
   (`credentials.json`, `volume`, `files`, `librespot.pid`), the `raspotify` package if it is the
   exact version that installer added (another version only gets a warning), and the masks on
   `raspotify.service`, `raspotify-crash-report-generator.service` and `librespot.service` when no
   unit file is hidden behind them.
5. If no working binary is installed, downloads `soloist_release_arm64.tar.gz` from
   `https://soloist-builds.spotifycdn.com` (the arm32, x86_64 and Apple silicon builds are picked
   on those machines), checks the archive holds only plain files with simple names, unpacks it,
   checks the binary runs with `-V` and moves it to `data/spotify/bin/soloist` with the archive's
   `CHANGELOG.md` and `THIRD_PARTY_LICENSES.txt`. Spotify publishes no checksum, so nothing is
   pinned. If the binary does not run because the C library is too old, it says so (Trixie or
   newer is needed).
6. Stores the key in `data/spotify/api-key` (mode 600, directory mode 700), unless that file
   already holds a valid key.
7. Sets `spotify.enabled: true` in `config/config.yaml`, changing only that line, and checks the
   result with the backend's YAML parser.
8. Warns about any other Spotify Connect client that would show up as a second speaker: a
   `soloist` the backend did not start, `librespot`, `spotifyd` or `raspotify` processes,
   `spotifyd.service`, and user units that run one of them.
9. Restarts `skyglass-backend` (skipped when nothing changed and Soloist is already running) and
   waits up to 30 s for Soloist to appear.

Then open Spotify on a phone on the same network, tap the device icon and pick the mirror
(default name `SkyGlass`). The first time logs Soloist in to that account; the session is stored
in `data/spotify/soloist/` and reused after restarts.

Other modes:

```bash
./scripts/install-spotify.sh --update-binary   # only download the current build (see below)
./scripts/install-spotify.sh --config-only     # only set spotify.enabled: true; installs nothing
```

### Dev machine (macOS)

The installer picks Spotify's Apple silicon build on a Mac (Intel Macs are not supported), skips
the Linux-only checks and warns that the backend is not under PM2. Then restart the backend
(`npm run dev:mirror`). To use a Soloist binary somewhere else, set `SKYGLASS_SOLOIST_BIN` to its
path for the backend; the backend never searches `PATH`. This has not been tried on a Mac.

## Configuration

`config/config.yaml` (defaults in `config/default.yaml`):

```yaml
spotify:
  enabled: false
  device_name: SkyGlass # name shown in the Spotify app's device list
  audio_device: '' # PipeWire sink name; empty = default output
  initial_volume: 50
  idle_screen: true # show the playing track full screen when nobody is at the mirror
  default_uri: '' # what "play" by voice starts when nothing is loaded
```

| Key              | Meaning                                                                                                                                                                                                                |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`        | Run Soloist. Only `true` turns it on.                                                                                                                                                                                  |
| `device_name`    | Name in the device list (`-n`); trimmed, leading dashes removed, at most 64 characters, empty means `SkyGlass`.                                                                                                        |
| `audio_device`   | Passed to Soloist as `-d` (trimmed, leading dashes removed); empty leaves `-d` out, so Soloist uses the default output.                                                                                                |
| `initial_volume` | 0-100 (clamped), Soloist's `-i`. Change the volume while playing from the Spotify app or by voice.                                                                                                                     |
| `idle_screen`    | Keep the display on and show the playing track when nobody is present. Anything but `false` means on.                                                                                                                  |
| `default_uri`    | What "play" by voice starts when there is nothing to resume: a `spotify:playlist:`, `album:`, `track:` or `episode:` URI (22-character id) or an `open.spotify.com` share link for one. Anything else counts as empty. |

Soloist is started with `-D data/spotify/soloist -C data/spotify/cache -z 0` (no audio cache, so
music is not written to the SD card) and `-w 127.0.0.1:0` (WebSocket on loopback only, free
port). The API key is passed as `-k`, because Soloist accepts it no other way; the backend never
logs the command line and masks the key in Soloist's output. The backend reads these settings at
start, so after editing `config.yaml` by hand restart it (`pm2 restart skyglass-backend`).
Changes made from the phone app apply at once; only a new `device_name` or `initial_volume`
(Soloist's command line) restarts Soloist, which interrupts a playing track.

### Files

All under the repo's `data/spotify/` (git-ignored, kept by updates, emptied by the kit image
scrub):

| Path                 | Written by | Contents                                                       |
| -------------------- | ---------- | -------------------------------------------------------------- |
| `bin/soloist`        | installer  | The binary, with `CHANGELOG.md` and `THIRD_PARTY_LICENSES.txt` |
| `api-key`            | installer  | The owner's key, one line, mode 600                            |
| `soloist/`           | backend    | Soloist's data directory: login session, pid, `ws.port`        |
| `cache/`             | backend    | Soloist's cache directory (audio cache off)                    |
| `soloist.pid`        | backend    | Pid of the Soloist the backend started                         |
| `binary-update.json` | backend    | Time of the last automatic binary update attempt               |

### Binary updates

The backend runs `scripts/install-spotify.sh --update-binary` itself when Soloist exits with code
10 (expired), or when the build is more than 60 days old (build date from `soloist -V`, else the
file's modification time). It checks at start, every hour and whenever playback stops. It never
runs while a track is playing, at most once per 24 h (the last attempt is kept in
`data/spotify/binary-update.json`, so restarts do not reset it), only while `spotify.enabled` is
true, and never for a binary set with `SKYGLASS_SOLOIST_BIN`.

`--update-binary` needs no sudo and asks nothing. It downloads the current build, checks it runs,
and replaces the binary by an atomic rename only if it differs. If a new binary arrives while a
track plays, Soloist is restarted on it when playback stops. An expired build is not restarted
until a new one is in place; if the download fails, the next try is 24 h later. This path has not
been tested on a real expiry.

### Idle screen

With `idle_screen` on and a track playing, losing presence does not turn the display off.
Instead, once the normal sleep fade has finished, the mirror shows the track full screen: cover,
title, artists, album, progress and the time (`packages/frontend/src/components/IdleNowPlaying.tsx`,
rules in `idleScreenRules.ts`). Nothing from a personal layout is shown on it. The content moves a
little on every track change and every few minutes against burn-in.

- **Paused:** the screen stays up, then the display sleeps `display.presence_timeout` seconds
  after the pause (or after the person left, whichever is later).
- **Stopped:** the presence timeout starts from that moment, as usual.
- **Playback starts with nobody there and the display off:** the display turns on.
- Someone arriving gets their layout back at once.

Backend side: `server.ts` registers a `spotify` stay-on reason with `displayManager.setStayOn`
and calls `stayOnChanged()` when it flips (`services/display.ts`). Set `idle_screen: false` to let
the display sleep as usual while music plays.

## Audio output

Soloist plays through PipeWire (or PulseAudio) of the user that runs SkyGlass. The backend sets
`XDG_RUNTIME_DIR=/run/user/<uid>` for Soloist when PM2 has not, so it finds PipeWire. On the Pi
the default output is HDMI.

HDMI audio stops when the display sleeps. With the idle screen on, the display stays on while a
track plays, so a monitor's built-in speakers keep working; with `idle_screen: false` they go
silent whenever the mirror sleeps. A USB speaker or USB DAC avoids that; see
[HARDWARE.md](HARDWARE.md#optional-speaker) (part B2 in the bill of materials).

To pick an output other than the default, list PipeWire's sinks and set `audio_device` to the
sink's name:

```bash
wpctl status                  # Audio > Sinks, with ids
wpctl inspect <id> | grep node.name
```

```yaml
spotify:
  audio_device: 'alsa_output.usb-...' # node.name of the sink
```

Then `pm2 restart skyglass-backend`. The value is passed to Soloist as `-d`. This has
not been tested with a real USB speaker, and it is not confirmed which form of the name Soloist
accepts. If it does not work, leave `audio_device` empty and make the speaker PipeWire's default
output instead (`wpctl set-default <id>`).

## Voice control

With the [voice assistant](VOICE.md) installed and on, "hey mirror, play", "pause", "next song",
"previous", "turn it down", "set the volume to 30" and "what's playing" control this speaker
([command table](VOICE.md#commands)). The backend sends Soloist's own WebSocket commands
(`SpotifyService.play/pause/next/previous/setVolume` in `services/spotify.ts`, wrapped by
`services/voice-music.ts`); each must be accepted (`command_result`) within 3 s.

- **Play** first makes the mirror the active Connect device if it is not (`activate`), then
  resumes what is loaded. If nothing plays within 3 s and `default_uri` is set, it asks Soloist
  to play that ("Starting your default music.").
  With nothing loaded and no `default_uri`, the reply asks to start something from the Spotify
  app once.
- **No search:** "play some jazz" resumes what was playing and says it cannot search.
- **Ducking:** while someone talks to the mirror, the music drops to a quarter of its volume (at
  least 5) and comes back after the reply, unless the command set the volume itself.
- Music commands work with nobody in front of the mirror (they do not need presence).

None of this has run against a real Soloist yet: a bare `play` when Soloist is idle or not the
active device, `activate`, `set_volume` and its `volume_changed` events, and whether ducking is
audible. Soloist's documentation does not cover these cases, so `play` is written defensively.

## Phone app

**Widgets, Add-ons, Spotify speaker** (`packages/mobile/app/spotify.tsx`). Before the speaker is
installed it lists what is needed and the command to run over SSH. Once installed: an on/off
switch with the live status and the current track, the speaker name, the starting volume, the
default playlist (paste a share link; stored as a URI) and the idle screen. A new name or
starting volume restarts Soloist, which interrupts a playing track. `audio_device` is set only in
`config.yaml`. There are no playback controls; a "Voice control" row opens the voice assistant
screen.

The screen uses these routes (behind the port 3001 gate, like every other route):

| Method | Path                    | Notes                                                                                                                                                                                                                                                                  |
| ------ | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/spotify/settings` | `{ status, settings: { enabled, deviceName, initialVolume, idleScreen, defaultUri } }`                                                                                                                                                                                 |
| PUT    | `/api/spotify/settings` | Partial, same fields; answers like GET. Only changed keys are written to `config.yaml` (`config/writer.ts` keeps comments). 400 for a `defaultUri` that is not a Spotify link, 409 `not_configured` before setup, 409 `not_installed` when enabling without the binary |

## Turning it off and removing it

- **Off:** the switch in the phone app, or set `spotify.enabled: false` in `config/config.yaml`
  and `pm2 restart skyglass-backend`. Soloist stops and the mirror leaves the device list.
- **Forget the Spotify login:** with the setting off, delete `data/spotify/soloist/`.
- **Remove it completely:** with the setting off, delete `data/spotify/` (binary, key, login).
  Nothing was installed outside the SkyGlass directory.

## Troubleshooting

Logs: `pm2 logs skyglass-backend --lines 100 | grep -i spotify`. Backend lines start with
`[Spotify]`; Soloist's own output is passed through with that prefix, with the key masked.

`GET /api/spotify/status` on the mirror (`curl -s http://localhost:3001/api/spotify/status`)
shows `installed`, `enabled` and `problem`:

| `problem`      | Meaning and fix                                                                                                                                            |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `no_key`       | No valid key in `data/spotify/api-key`. Run the installer again.                                                                                           |
| `expired`      | The build expired. The backend downloads a new one (at most once per 24 h); or run `./scripts/install-spotify.sh --update-binary` and restart the backend. |
| `login_needed` | Soloist runs but nobody has picked it yet. Pick the mirror in the Spotify app once.                                                                        |
| `failed`       | The binary does not run, or Soloist keeps exiting soon after it starts. See the log.                                                                       |

**The mirror is not in Spotify's device list**

- `enabled` must be true and `installed` true.
- `[Spotify] Enabled, but not starting Soloist (...)`: the reason follows (no binary, the binary
  does not run, the build has expired, no API key). Run the installer again.
- `[Spotify] ... does not run (soloist -V: ...); it may need a newer OS (glibc 2.38+)`: the OS is
  too old for Soloist (Bookworm). Use 64-bit Raspberry Pi OS Trixie.
- `config.yaml` was edited by hand but the backend was not restarted.
- The phone must be on the same network as the mirror; guest networks and "client isolation"
  block discovery.
- `[Spotify] Soloist exited (...)` repeating: Soloist keeps crashing; the lines before it say
  why.

**Two speakers with the mirror's name (or a "raspotify" speaker)**

Something else runs a Spotify Connect client. Run `./scripts/install-spotify.sh` again: it removes
the old raspotify package it installed itself and warns about other `soloist`, librespot,
spotifyd and raspotify processes and units, with the command to stop each.

**Spotify says it is playing but there is no sound**

- PipeWire is not running for the SkyGlass user: the installer warns about this. Check
  `wpctl status` as that user.
- The sound goes to HDMI and the display is asleep (`idle_screen: false`), or the monitor has no
  speakers: use a USB speaker ([Audio output](#audio-output)).
- `audio_device` names a sink that does not exist: empty it, then restart the backend.
- The volume is at 0 in the Spotify app, or on the speaker itself.

**Music plays but Now Playing stays empty**

- Check the widget is in the active layout; it is an empty tile whenever playback is stopped.
- `[Spotify] Soloist WebSocket: ...`: the backend cannot reach Soloist's local WebSocket. It keeps
  retrying; restart the backend if it does not recover.

**The build expired and no new one came**

`[Spotify] Binary update failed (exit ...); next try in 24 h`: the download or the `-V` check
failed (the `[Spotify] update:` lines before it say why). Run
`./scripts/install-spotify.sh --update-binary` by hand, then `pm2 restart skyglass-backend`.
`This Soloist build has expired and Spotify has not published a newer one yet` means waiting.

## Manual test

Needs a Pi with SkyGlass installed, a USB speaker or DAC, a Spotify Premium account and a Soloist
API key. The ticked items were checked on a Pi 5 with 64-bit Trixie on 2026-11-15.

- [x] A manual Soloist run (outside SkyGlass) plays a real playlist; its events carry correct
      title, artists, album and cover.
- [x] `./scripts/install-spotify.sh` finishes on 64-bit Trixie.
- [x] Running it a second time succeeds.
- [x] On a Pi with the old librespot install, it removes raspotify and its leftovers.
- [x] `--update-binary` downloads and checks the current build without prompts.
- [x] `--config-only` only sets `spotify.enabled: true`.
- [ ] The same installer on 64-bit Bookworm: expected to stop at the glibc check.
- [x] The backend starts Soloist: `pgrep -ax soloist` shows one main process whose parent is the
      backend, and the log says `Soloist started as "SkyGlass"`.
- [ ] The mirror shows up in the Spotify app on a phone on the same network; only one entry.
      Picking it logs it in; `problem` goes from `login_needed` to null.
- [ ] Playing a track through the default output: sound, and Now Playing shows cover, title,
      artists and a moving progress line.
- [ ] Pause, resume, seek and skip in the Spotify app: the widget follows within a second or
      two; pause keeps the track on screen.
- [ ] Stop playback or disconnect from the app: the widget becomes an empty tile.
- [ ] Idle screen on real glass: walk away while a track plays; the layout fades and the track
      shows full screen, the display stays on. Pause: the display sleeps after
      `display.presence_timeout`. Start playback with the display asleep: it wakes. Walk back:
      the layout returns.
- [ ] A USB speaker: sound from it with `audio_device` empty, and with `audio_device` set to its
      sink name.
- [ ] A podcast episode shows the show name in place of the artists.
- [ ] `pm2 restart skyglass-backend`: one Soloist again, a child of the new backend, and it plays
      without logging in again.
- [x] `kill` the Soloist process: the backend logs `Soloist exited` and starts it again; no
      crashpad helper is left behind.
- [x] `kill -9` the backend: PM2 restarts it, the log says
      `Ending Soloist <pid> left over from an earlier backend`, and one Soloist is running.
- [ ] Expiry: with an expired build (exit code 10), the backend runs `--update-binary` by itself
      and starts the new build; status shows `expired` until then.
- [ ] `spotify.enabled: false` and a backend restart: Soloist stops and the mirror leaves the
      device list.
- [ ] A day of normal use: no repeating errors in `pm2 logs skyglass-backend`, and no growth in
      `data/spotify/`.
- [ ] The phone app's Spotify screen on iOS and Android: switch, rename (Soloist restarts once
      and reappears under the new name), starting volume, default playlist link, idle screen.
- [ ] Voice control, with the voice assistant installed: the Spotify items in
      [VOICE.md](VOICE.md#not-yet-tested-on-a-device).
