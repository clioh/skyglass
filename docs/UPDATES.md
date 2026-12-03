# Updates

Every install path (in-app updater, `npm run update`, `scripts/update.sh --apply`) ends in
`scripts/update.sh`. Its job is to make sure a failed, interrupted or corrupt update can never
leave a mirror that won't boot.

## Flow

| Step                 | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | If it fails                                                                |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| 1. Download          | The backend (`services/updater.ts`) or `--apply` fetches `skyglass-vX.Y.Z.tar.gz`, its `.sha256` and its `.sig`                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Nothing changed. `--apply` refuses to continue if no checksum is published |
| 2. Verify            | `--sha256 <hex>` is checked with `sha256sum` or `shasum -a 256`, then the signature ([Signed releases](#signed-releases)). The tarball's `VERSION` must be the version it was signed as                                                                                                                                                                                                                                                                                                                                                                                         | Refused; nothing touched                                                   |
| 3. Stage + preflight | Extract to `.update-stage/`. The tree must contain `package.json`, `packages/backend/dist/server.js`, `packages/frontend/dist/index.html` and `config/pm2.config.cjs`. Free space must be at least 2× the staged size + 200 MB                                                                                                                                                                                                                                                                                                                                                  | Refused; services never stopped                                            |
| 4. Backup            | Code is copied with rsync to `.backup/` (runtime state excluded). `.backup/.backup-complete` records the old version                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Refused                                                                    |
| 5. Snapshot          | Only when `package-lock.json` or `requirements.txt` changed: hardlink copies (`cp -al`, or `cp -a` where hardlinks don't work) of every `node_modules` and of the venv go into `.update-snapshot/`                                                                                                                                                                                                                                                                                                                                                                              | Refused                                                                    |
| 6. Apply             | `.update-state` is written, services stop, files are rsynced over the install, and `VERSION` is written atomically. Changed systemd units are installed ([below](#systemd-units)). `npm install` runs only if the lockfile changed (compared with `.release-package-lock.json`, the lockfile as the installed release shipped it: `npm install` on the mirror rewrites `package-lock.json`; the root package's own version, which every release bump changes, is ignored) (timeout `SKYGLASS_NPM_TIMEOUT`, default 30 min). `pip install` runs only if the requirements changed | Rollback                                                                   |
| 7. Stability check   | `pm2 startOrRestart`. `/api/health` must answer and `/` must serve HTML, on 6 consecutive checks 5 s apart (within 120 s of the first)                                                                                                                                                                                                                                                                                                                                                                                                                                          | Rollback (this also catches crash loops)                                   |
| 8. Done              | `.update-state` is removed, then the lock                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | —                                                                          |

**Rollback** stops the services and restores the code from `.backup/` (`rsync --delete`, which also
removes files the update added). It then moves the `node_modules` and venv snapshots back into
place by rename and puts back any systemd unit files the update replaced, so it needs no network. Finally it always restarts the services and logs
`Rolled back to vX` or `ROLLBACK FAILED: …` in `logs/update.log`. Rollback is idempotent: running it
again after a partial rollback ends in the same place. SIGTERM, SIGINT and SIGHUP during step 6 or
7 trigger a rollback too.

Runtime state is never copied, backed up, restored or deleted: `data/`, `logs/`,
`config/config.yaml`, `face_data/`, `node_modules/`, `venv/`, `.env*` and the updater's own files.
See `UPDATE_EXCLUDES` in `scripts/update.sh`.

The opt-in add-ons keep their state too: the voice assistant's venv (`packages/voice/venv`) and
`data/voice/` (models, API key), and the Spotify speaker's `data/spotify/` (binary, key, login).
When a release changes `packages/voice/requirements.txt` or `packages/voice/models.json` on a
mirror that has the voice venv, the venv is snapshotted with the others in step 5 and the new
`scripts/install-voice.sh --refresh` runs in step 6 (pip install, model download, self-check). A
failed refresh only logs a warning and puts the old venv back; the update carries on, and voice may
stay off until `scripts/install-voice.sh` is run again ([VOICE.md](VOICE.md)). `data/voice/models`
is not snapshotted: if the update is rolled back after the refresh fetched a release's new models,
the rollback runs the restored `install-voice.sh --refresh` to fetch the previous ones. That needs
the network; without it voice stays off until the installer is run again.

## Cutting a release

1. Bump the version: `npm version X.Y.Z --no-git-tag-version --workspaces=false`, then commit.
   `release.yml` refuses a tag that doesn't match `package.json`. Dev builds are versioned
   `<package.json version>-dev.<time>.<commit>`, and both updaters ignore the suffix (a mirror on
   `0.1.4-dev.…` takes `0.1.5`, not `0.1.4`). If
   `package.json` lagged behind, a dev mirror with auto-install would take the latest release back
   over its dev build.
2. `git tag -a vX.Y.Z -m "SkyGlass vX.Y.Z" && git push origin vX.Y.Z`. A tag with a hyphen
   (`v1.2.0-rc.1`) becomes a prerelease, which mirrors never install.
3. CI tests the commit, builds, signs and publishes the release. Mirrors pick it up at their next
   check (every `checkInterval` hours, and when the backend starts).

## Signed releases

The `.sha256` only catches a damaged download: it comes from the same place as the tarball. What
stops a release nobody signed (a compromised GitHub account or workflow, a swapped asset) is the
signature.

- `release.yml` signs every tarball with `scripts/release-signature.mjs sign`, using the GitHub
  Actions secret `RELEASE_SIGNING_KEY`. `skyglass-vX.Y.Z.tar.gz.sig` is one line of base64: an
  Ed25519 signature over `skyglass-release-v1\nversion=X.Y.Z\nsha256=<hex>\n`. It covers the
  version, so an old signed release can't be offered as a newer one. The workflow refuses to
  release without the secret or without `config/release-public-key.pem`, and checks the new
  signature against that file before publishing.
- The mirror checks the signature with `config/release-public-key.pem` **already installed**,
  never with a key from the download. The backend checks it before downloading the tarball and
  again before launching `update.sh`. `update.sh` then checks it a third time before extracting
  (`--signature FILE`, default `<tarball>.sig`). An unsigned release, a signature by another key,
  a signature for another version, or a tarball changed after signing is refused before anything
  changes.
- An install without `config/release-public-key.pem` (older than signed releases) logs a warning
  and installs. The first signed release brings the key, and every update after that is checked.
- `scripts/dev-deploy.sh` passes `--allow-unsigned`. That is only reachable over SSH, and a
  shell on the Pi can change anything anyway. The backend never passes it.

**The key.** The private key is in 1Password, vault **SkyGlass**, item "SkyGlass: release
signing key (production)", and is the `RELEASE_SIGNING_KEY` secret on `clioh/skyglass`. Its
public half is `config/release-public-key.pem`. Generate a keypair with
`node scripts/release-signature.mjs keygen config/release-public-key.pem`, which prints the
private key for the secret.

**Rotating it.** Mirrors trust the key they have, and each release brings the key for the next
one, so `release.yml` checks each new signature against the key in the previous tag. Ship one
release signed with the old key that contains the new `config/release-public-key.pem`, then switch
the secret to the new key for the release after it. A mirror that skips the rotation release still
has only the old key, so both updaters install the newest release they **can** verify (up to 10
newer releases are tried, newest first, using only the small `.sha256` and `.sig` files): the
rotation release first, then the newest at the next check. If none of them verifies,
`update.sh --check`/`--apply` says so and exits 1 without downloading anything. Keep the rotation release published
(don't delete it) for as long as old mirrors may come back online. If the old key leaked, mirrors still on releases signed with it can be
moved only by a release signed with that key: rotate soon after a suspected leak, and keep the
private key nowhere but 1Password and the GitHub secret.

## Handover to the release's update.sh

The installed `update.sh` checks the release's checksum and signature with the installed key,
stages it, and then hands the rest of the install to the release's own `scripts/update.sh` (copied
to a temp dir and run with `exec`, so it keeps the same pid and lock). The new script checks the
signature again and does the backup, apply, health check and any rollback. A fix to `update.sh`
therefore applies from the very next update, not the one after.

- It hands over only to a script containing `# skyglass-update-handoff-protocol: 1`, and passes
  only the standard `--apply-tarball FILE --signature FILE [--version V] [--sha256 HEX]
[--allow-unsigned] [--delay N]`. Keep accepting those. If the handover has to change, use a new
  marker: older mirrors then install with their own script, as before.
- If the release's scripts can't be copied to `$TMPDIR` (missing or full), it logs a warning and
  installs with its own script instead.
- `--recover` at boot always runs the **installed** script, which after a crash may be the old or
  the new one. Keep `.update-state` readable by both (key=value lines, unknown keys ignored).
- Mirrors on v0.1.3 or older don't hand over yet; their next install is the last one done by their
  own script.

## systemd units

`update.sh` installs code, and also keeps the three units `setup-pi.sh` installs current
(`skyglass-boot`, `skyglass-provision`, `skyglass-watchdog`; the list is in
`scripts/lib/systemd-units.sh`). After the files are copied it renders each unit from the new
`config/systemd/` the same way `setup-pi.sh` does (install directory, home and user swapped in for
`/home/pi` and `pi`). Only units whose rendered file differs from `/etc/systemd/system/` are
touched. It saves the old files to `.update-snapshot/units/`, installs the new ones with
`sudo -n`, runs `systemctl daemon-reload`, and enables any listed unit that is new. Any failure
rolls the update back, and a rollback (including `--recover` after a crash) puts the old unit files
back and reloads. After a successful update a changed watchdog unit is restarted
(`try-restart`). The boot and provisioning units take effect at the next boot.

This is skipped on installs without `skyglass-boot.service` (dev machines). Without passwordless
sudo it logs a warning and the update carries on; run `./scripts/setup-pi.sh` to install the units.
`skyglass-firstboot` is not managed: it exists only on kit cards and removes itself after the
first boot.

## Automatic updates

The backend checks GitHub Releases every `checkInterval` hours (default 24). It lists the last 20
releases (no drafts or prereleases) and offers the newest one newer than the install whose `.sig`
verifies with the installed key, checking only the `.sha256` and `.sig` first; if that is not the
newest, the status names the newest as `newerVersion` and the next check takes it. If none verifies,
the newest is offered and its download refused; if the listing fails, it uses `releases/latest`. The phone app's update
settings (`POST /api/update/config`) are saved to `data/update-config.json` and loaded at startup:

| Setting         | Default | Effect                                                                                           |
| --------------- | ------- | ------------------------------------------------------------------------------------------------ |
| `autoDownload`  | `true`  | Download and verify a new release in the background; installing still waits for the user         |
| `autoUpdate`    | `false` | "Auto-install updates": download (even with `autoDownload` off), verify, install via `update.sh` |
| `checkInterval` | `24`    | Hours between checks (1-168)                                                                     |

Auto-install takes the same path as the Install button (`applyUpdates()`): the download is
re-verified and `update.sh` gets the digest via `--sha256`.

Each install the backend launches is recorded in `data/update-attempt.json`. After the restart an
install brings, the backend compares the running version with it: if the release was rolled back
(or `update.sh` refused it), `status.error` says so with the reason from
`logs/update-output.log`, and that message stays until the release installs. A release that failed
is auto-installed again at most 3 times, at least 12 hours apart; installing it from the phone is
always allowed. While any `update.sh` holds `.update-lock` (including one started over SSH), the
backend reports `installing` and won't download or install.

A new install (`setup-pi.sh`) keeps `.release-package-lock.json`, the lockfile as it came, so its
first update also skips `npm install` when the dependencies are unchanged.

## Development mirrors: `npm run deploy:dev`

A mirror you can SSH into (set up with `scripts/reference-card.sh`, or Raspberry Pi Imager with SSH
on) takes the working tree straight from your computer, with no release and no new card:

```bash
npm run deploy:dev                       # skyglass@skyglass.local, key ~/.ssh/skyglass_ed25519
npm run deploy:dev -- --host 192.168.1.50 --skip-build
```

`scripts/dev-deploy.sh` builds the backend and mirror UI, packs the same tarball a release has
(`scripts/build-release-tarball.sh`, which `release.yml` uses too), copies it to the Pi and runs
`update.sh --apply-tarball` with its checksum. It is the customer update path, so runtime state is
kept and a build that doesn't come up healthy is rolled back. The version is
`X.Y.Z-dev.<time>.<commit>`, with `.dirty` when uncommitted changes went along. As with any update,
changed systemd units are installed as described above, but new apt packages still need
`scripts/setup-pi.sh` on the Pi. A dev build isn't signed, so `dev-deploy.sh` installs it with
`--allow-unsigned`. Kit cards have SSH disabled and update only from GitHub Releases.

## State and lock files

| File                | Meaning                                                                                                                                                                                                                                                                                                                 |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.update-lock/pid`  | The PID (bare decimal) of the running `update.sh`, held for a whole apply or a whole `--recover`. A second update is refused while that process is alive. A lock whose PID is dead, or isn't an `update.sh` process, is taken over                                                                                      |
| `.update-state`     | `key=value` (`phase`, `version`, `from`, `pid`, `started`, `attempts`, and `kind`/`node_from` for a Node.js upgrade). It exists from just before the services stop until the update has succeeded or been rolled back. If it exists and no `update.sh` holds the lock, the update was interrupted (power loss, SIGKILL) |
| `.backup/`          | The previous version's code. Kept after success, for manual rollback                                                                                                                                                                                                                                                    |
| `.update-snapshot/` | `node_modules` and venv snapshots. Removed on success or after a completed rollback                                                                                                                                                                                                                                     |

## Recovery: `update.sh --recover`

- If there is no `.update-state`, it exits 0 immediately.
- If another live `update.sh` holds the lock, it refuses (exit 1).
- Otherwise it takes the lock and rolls back as described above, offline. It exits 0 when the old version was restored.
- If the backup is missing, it says so and still starts the services. After 3 failed attempts (`attempts=` in the state file) it clears the state, so the services don't loop.

It runs automatically:

- **At boot.** `scripts/boot-mode.sh` (skyglass-boot.service, as root) runs it as the install user before it starts the PM2 apps or provisioning. PM2's resurrect unit may already have started the apps on the half-installed tree; `--recover` stops them first.
- **From the watchdog.** While `.update-lock/pid` names a live process, or `.update-state` exists, `watchdog_service.py` does not restart PM2 apps. If `.update-state` has had no live lock holder for more than 60 s, the watchdog runs `update.sh --recover` as the PM2 user.
- **On the next update.** If `.update-state` is found, that update recovers first and then exits so it can be retried.

## Node.js upgrades

The mirror runs the Node.js major in the root `package.json` `engines` (24; `.nvmrc` matches, and
`scripts/setup-pi.sh` installs it from NodeSource). Moving an installed mirror to a newer major is
an update of its own:

- `scripts/update.sh --upgrade-node [MAJOR]` (default: the `engines` minimum), or automatically when
  a release's `package.json` needs a newer major than the one installed: Node.js is upgraded first,
  health-checked on the current release, and then the release installs.
- It snapshots `node_modules`, records `.update-state` (`kind=node`, `node_from=<old major>`), stops
  the services, installs the major from NodeSource (`sudo -n`, apt), runs `npm rebuild` for native
  modules (`better-sqlite3`), refreshes the PM2 daemon (`pm2 update`) and requires the usual stable
  health check.
- On failure, a signal, or `--recover` after a crash, it reinstalls the previous major and puts the
  `node_modules` snapshot back. Reinstalling needs the network; if it fails, `.update-state` stays
  and the boot and watchdog `--recover` runs retry it later.

Upgrade Node.js in its own release (bump `engines`, nothing else), so a problem is clearly the
runtime and not the code.

## Tuning (env)

`SKYGLASS_HEALTH_URL`, `SKYGLASS_UI_URL` (default: `/` on the same host),
`SKYGLASS_HEALTH_TIMEOUT` (120), `SKYGLASS_HEALTH_INTERVAL` (5), `SKYGLASS_HEALTH_STABLE_CHECKS` (6),
`SKYGLASS_NPM_TIMEOUT` / `SKYGLASS_PIP_TIMEOUT` (1800), `SKYGLASS_UPDATE_DISK_MARGIN_MB` (200),
`SKYGLASS_MAX_RECOVER_ATTEMPTS` (3), `SKYGLASS_NODE_INSTALLER` (command that installs the Node.js
major given as its argument; tests only). Without `pm2` installed (a dev machine) the health check is
skipped with a warning.

## Failure tests

```bash
npm run test:update     # node --test scripts/tests/*.test.mjs (~15 s, also runs in CI)
```

Each test builds a fake install and release tarballs in a temp dir and puts stub `pm2`, `npm` and
`curl`, `node` and a Node.js installer first on `PATH` (`scripts/tests/lib/world.mjs`). The scenarios cover:

- the happy paths (lockfile unchanged or changed, and `--apply` with a checksum)
- corrupt, truncated and incomplete tarballs, a checksum mismatch, a missing checksum, and low disk space
- a network drop or hang during `npm install`, health that never comes up, a crash loop, the UI returning 500, and pm2 failing to start
- SIGTERM, SIGKILL followed by `--recover`, and lock contention
- interrupted rollbacks and a missing backup
- Node.js upgrades: success, already current, a failed rebuild, an unhealthy new runtime, an offline
  rollback finished later by `--recover`, SIGKILL right after the switch, and a release that needs a
  newer Node.js (upgraded first, or not installed when that upgrade fails)

- signed releases: a valid signature, no signature, another key, another version, a tarball changed
  after signing, `--allow-unsigned`, and `--apply` fetching the `.sig`
  (`update-signing.test.mjs`; the backend's checks are in `updater.test.ts`)
- picking and handing over a release (`update-releases.test.mjs`): the newest verifiable release
  after a skipped key rotation, no release verifying (refused without downloading), a dev build
  (`X.Y.Z-dev.…`) taking the next release, `--delay` passed on, and an unusable `$TMPDIR`
  (installed with the installed script)
- systemd units: only changed units installed and reloaded, untouched when nothing changed, put
  back by a failed health check, a failing `daemon-reload` rolling the update back, and
  `--recover` after a SIGKILL

The tests run on macOS (bash 3.2, openrsync, BSD tools) and on Linux.

## Testing on a Pi: `npm run test:update:pi`

`scripts/tests/hardware/update-failures.sh` runs the failures above on a real dev mirror over SSH
(the same `--host`, `--user` and `--key` as `deploy:dev`; it needs passwordless sudo). It builds
once, installs a baseline with a throwaway release key, then installs a series of test releases
with `update.sh` and checks the result of each:

| Scenario       | Release                                                               | Expected                                                                    |
| -------------- | --------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `signed`       | Signed; adds a line to the watchdog unit                              | Installs; the new unit is in `/etc/systemd/system`; the watchdog is running |
| `unsigned`     | No `.sig`                                                             | Refused; the backend PID is unchanged (services never stopped)              |
| `wrong-key`    | Signed by another key                                                 | Refused, as above                                                           |
| `tampered`     | A byte appended after signing                                         | Refused, as above                                                           |
| `relabelled`   | The `signed` tarball offered as a newer version                       | Refused, as above                                                           |
| `crash`        | Backend exits 8 s after starting; changes the watchdog unit           | Rolled back; the previous unit is back                                      |
| `network-drop` | Adds a dependency (lockfile changed); internet blackholed             | `npm install` fails; rolled back offline; `node_modules` restored           |
| `power-loss`   | Only with `--power-loss`: hard reset (sysrq `b`, no sync) mid-install | The next boot's `--recover` brings back the previous version                |

After each one the mirror must answer `/api/health` and serve the UI. At the end `config.yaml`,
paired phones and enrolled faces must be byte-identical to before. The network drop uses blackhole
routes for `0.0.0.0/1` and `128.0.0.0/1` (and IPv6), which leave the LAN and SSH working; a
`systemd-run` timer removes them after 10 minutes if the script dies. Finally the working tree is
deployed again with `dev-deploy.sh` and the throwaway key is replaced by the real one.
`--power-loss` resets the Pi without syncing its disks, as a power cut would: use a card you can
reflash.

## Limits

- Snapshots are hardlinks. They protect against npm and pip, which replace files rather than rewriting them in place, but not against a tool that edits an existing file in place.
- `--recover` runs the `scripts/update.sh` currently on disk, which may already be the new version's. Every version from this one on supports `--recover`.
- A failing SD card, or a filesystem corrupted by power loss, is outside what the script can repair.
