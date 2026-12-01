# Plan: household features and Spotify

**Status: streams A-D implemented, uncommitted in the working tree (2026-11-15).** Docs:
`WIDGETS.md`, `SPOTIFY.md`, `SECURITY.md`, `HARDWARE.md`. Stream D was built on librespot as
planned, then moved to Spotify Soloist (see "Outcome" under Stream D). Remaining: a
device pass of the phone screens (to-do list switcher, Chores screen, chore and meal plan
managers), and the Spotify items in the manual test in `SPOTIFY.md` (the backend running Soloist
on the Pi, the idle screen on real glass, a USB speaker, the 90-day expiry path, podcasts,
Bookworm). Post-launch scope; the open tests are listed under "Product follow-ups" in
`PRE_LAUNCH_CHECKLIST.md`, not as launch blockers. The rest of this file is the plan as written,
apart from the Stream D outcome.

Adds what a family wall calendar offers and the mirror lacks (several lists, a chore chart, a meal
plan), plus Spotify playback with a Now Playing widget. Written to be handed to four agents working
in parallel, with a supervisor before and after.

## Scope

| Stream | Result                                                                          | Size   |
| ------ | ------------------------------------------------------------------------------- | ------ |
| A      | To-do widget supports several named lists (groceries, packing, ...)             | Medium |
| B      | New `chores` widget: repeating chores per person, checked off from the phone    | Large  |
| C      | New `meal-plan` widget: what's for dinner this week                             | Small  |
| D      | Mirror is a Spotify Connect speaker (Soloist), new `now-playing` widget, opt-in | Medium |

Not in this plan:

- **Touch on the mirror.** Capacitive touch does not work through the glass, and an IR frame means
  a new frame design. The phone stays the only input.
- **Spotify Web API** (search, playback control, playlists). Its developer terms cap an app at a
  handful of allowlisted users, so it cannot ship to customers. People control playback from the
  Spotify app, which sees the mirror as a speaker.
- **Calendar changes.** The calendar already covers the shared-calendar case; add the second
  person's accounts from the phone.
- **Speakers in the bill of materials.** See open decisions.

## Open decisions (defaults are what the plan assumes)

1. **Spotify on kit mirrors.** Default: no. Installed only by `scripts/install-spotify.sh` on a
   mirror whose owner opts in, never by `setup-pi.sh` or the golden image. (The plan's reason was
   that librespot is unofficial; with Soloist the reason is that Spotify forbids redistributing
   the binary and each owner needs their own API key.)
2. **Where chores are checked off.** Default: a Chores screen in the phone app, opened from a row on
   the Mirror tab, because the layout editor's config sheet is too deep for a daily action.
3. **Old to-do API.** Default: clean break (the flat `/api/todos` item endpoints are replaced). No
   mirrors are in the field; an existing `data/todos.json` is still read as one list.
4. **Speakers.** Default: documented as bring-your-own (USB speaker or USB DAC) in `HARDWARE.md`,
   no BOM line. Outcome: the bill of materials now lists an optional USB speaker as part B2.

## Before starting

The working tree has 93 uncommitted paths, and the files these streams build on (`reminders.*`,
`ReminderManager.tsx`, `lib/reminders.ts`) are untracked. So:

- Commit the current tree first if you want a clean base to diff the agents' work against.
- Either way, agents work **in this checkout, not in git worktrees**. A worktree is cut from `HEAD`
  and would not contain the reminders feature.

## Rules for every agent

- Do not commit, stash, or switch branches. Do not start dev servers or anything that binds ports
  3001, 5000, 5173 or 8081; other agents share this machine. Verify with tests and type checks.
- You own the files listed for your stream. Create new files freely inside your stream's names.
- **Shared files** (listed below) may only receive small additive edits for your own stream, made
  with targeted edits. Re-read the file immediately before each edit, never rewrite or reformat the
  whole file, and run Prettier only on files you own.
- Follow the neighbouring feature exactly: `reminders` is the reference for a new widget end to end
  (`services/reminders.ts`, `routes/reminders.ts`, `routes/reminders.http.test.ts`,
  `RemindersModule.tsx` + `.css`, `ReminderManager.tsx`, `lib/reminders.ts`).
- Data files live in the repo-root `data/` directory, are rewritten atomically, and have hard limits
  on counts and string lengths. Ids pass `isSafeId`. Every write broadcasts a WebSocket event.
- Mirror widgets wrap `ModuleFrame`, size type with `--mf-*` tokens and container units (no fixed
  rem), use colour only for meaning, and get data with `useModuleData` + `useWsEvent`.
- Phone UI uses `components/ui/` primitives and `lib/theme.ts` tokens (no raw hex), sentence case.
- Report back: files changed, the exact shared-file edits you made, test output, and anything you
  could not verify.

Shared files and what each stream adds:

| File                                                | Addition                                               |
| --------------------------------------------------- | ------------------------------------------------------ |
| `packages/backend/src/server.ts`                    | One import and one `app.use('/api/...')` line          |
| `packages/backend/src/validation/schemas.ts`        | One delimited block of zod schemas                     |
| `packages/frontend/src/components/modules/index.ts` | One import and one registry entry                      |
| `packages/mobile/lib/modules.ts`                    | One catalog entry; one value in the `manages` union    |
| `packages/mobile/lib/templates.ts`                  | One entry in `PORTRAIT_MIN_COLS` (list widgets need 4) |
| `packages/mobile/lib/api.ts`                        | One block of types and one block of client methods     |
| `packages/mobile/components/editor/ConfigSheet.tsx` | One import and one `manages === ...` line              |

Checks each agent runs before reporting:

```bash
npm test --workspace=packages/backend
npx tsc --noEmit -p packages/backend
npx tsc --noEmit -p packages/frontend
npx tsc --noEmit -p packages/mobile
npm test --workspace=packages/mobile
```

## Stream A: several to-do lists

Owns: `services/todos.ts` (+ test), `routes/todos.ts`, the to-do block in `schemas.ts`,
`TodoModule.tsx` + `.css`, `TodoManager.tsx`, the `todo-list` catalog entry, the to-do block in
`api.ts`.

- **Store.** `data/todos.json` becomes `{ lists: [{ id, name, items: TodoItem[] }] }`. A file in the
  old shape (a bare item list) loads as one list named "To-do" and is rewritten on first change.
  Limits: 20 lists, 200 items per list, name ≤ 60 chars. There is always at least one list.
- **API** (replaces the flat endpoints):

  | Method | Path                                 | Body                        |
  | ------ | ------------------------------------ | --------------------------- |
  | GET    | `/api/todos/lists`                   |                             |
  | POST   | `/api/todos/lists`                   | `{ name }`                  |
  | PATCH  | `/api/todos/lists/:listId`           | `{ name }`                  |
  | DELETE | `/api/todos/lists/:listId`           | (refused for the last list) |
  | POST   | `/api/todos/lists/:listId/items`     | `{ text }`                  |
  | PUT    | `/api/todos/lists/:listId/items`     | `{ items }` (reorder)       |
  | PATCH  | `/api/todos/lists/:listId/items/:id` | `{ text?, done? }`          |
  | DELETE | `/api/todos/lists/:listId/items/:id` |                             |

  Every change broadcasts `{ type: 'todos', data: { lists } }`.

- **Mirror.** `TodoModule` reads a `listId` setting; missing or unknown falls back to the first
  list. The widget title defaults to the list's name.
- **Phone.** `TodoManager` gains a list switcher (add, rename, delete) and a "Show this list on the
  widget" action that writes `listId` into the widget's config. The catalog has no field type for
  server-backed choices; set `listId` from the manager instead of adding one.
- **Tests.** Store migration from the old shape, limits, last-list protection, HTTP tests for each
  route.

## Stream B: chores

Owns (all new): `services/chores.ts` (+ test), `routes/chores.ts` (+ `.http.test.ts`),
`ChoresModule.tsx` + `.css`, `components/config/ChoreManager.tsx`, `app/chores.tsx`,
`lib/chores.ts` (+ test). Also one row on `app/(tabs)/dashboard.tsx`.

- **Model.** `data/chores.json`:

  ```ts
  interface Chore {
    id: string;
    text: string; // ≤ 120 chars
    assigneeId: string | null; // a mirror user id (GET /api/users), null = anyone
    schedule: ReminderSchedule; // reuse the type, zod schema and nextOccurrence from reminders
    doneDates: string[]; // YYYY-MM-DD occurrences ticked off, pruned to the last 60 days
    createdAt: string;
  }
  ```

  Max 100 chores. Import the recurrence helpers from `services/reminders.ts`; do not copy them. A
  chore whose assignee has been deleted is treated as unassigned.

- **API.** CRUD at `/api/chores` like reminders, plus:
  - `GET /api/chores/today` → `{ today, people: [{ userId, name, chores: [{ id, text, done }] }] }`,
    with unassigned chores under `userId: null`. "Today" uses the same local date key as reminders.
  - `PUT /api/chores/:id/done` with `{ date, done }` to tick or untick one occurrence.
  - Broadcast `{ type: 'chores', data: { count } }` on every change; the widget refetches.
- **Mirror.** `chores` widget: today's chores grouped by person, done ones dimmed with a check, a
  quiet "all done" state. Settings: `title`, `showDone` (default true), `person` filter is out of
  scope. Sizes: small, medium, tall, wide.
- **Phone.** `ChoreManager` (in the config sheet) creates and edits chores, reusing the schedule
  controls from `ReminderManager` (extract a shared component only if it is a clean lift).
  `app/chores.tsx` is the daily screen: today's chores by person, tap to tick. It is linked from one
  row on the Mirror tab, shown only when the active layout contains a `chores` widget.
- **Tests.** Today grouping, tick and untick, pruning, deleted assignee, HTTP tests.

## Stream C: meal plan

Owns (all new): `services/meal-plan.ts` (+ test), `routes/meal-plan.ts` (+ `.http.test.ts`),
`MealPlanModule.tsx` + `.css`, `components/config/MealPlanManager.tsx`.

- **Model.** `data/meal-plan.json`: `{ days: { 'YYYY-MM-DD': { breakfast?, lunch?, dinner? } } }`,
  each text ≤ 80 chars. Days more than 7 days in the past are dropped on write; at most 60 days are
  kept.
- **API.** `GET /api/meals?from=YYYY-MM-DD&days=7` (`days` 1–14, `from` defaults to today) →
  `{ from, days: [{ date, breakfast, lunch, dinner }] }`. `PUT /api/meals/:date` with any subset of
  the three meals; an empty string clears one. Broadcast `{ type: 'meals', data: {} }`.
- **Mirror.** `meal-plan` widget: today emphasised, then the following days. Settings: `title`,
  `days` (1–7, default 5), `meals` (select: dinner only, default; or all three). Empty days show a
  dash, not a placeholder sentence. Sizes: small, medium, tall, wide.
- **Phone.** `MealPlanManager`: a 7-day list from today with a text field per shown meal, saved on
  blur.
- **Tests.** Pruning, validation, clearing a meal, HTTP tests.

## Stream D: Spotify Connect and Now Playing

**Outcome (2026-11-15).** Built on librespot as planned below, then replaced: on the owner's Pi
librespot connected but skipped every track, because Spotify's servers refused it audio keys
(`error audio key 0 1`, librespot issue #1649), on two different Premium accounts, with no
client-side fix. The mirror now runs Spotify Soloist, Spotify's official headless Connect client.
What changed against the plan:

- `scripts/spotify-event.sh` and `POST /api/spotify/event` are gone. The backend reads Soloist's
  WebSocket on `127.0.0.1` directly.
- `scripts/install-spotify.sh` downloads the binary from Spotify's CDN on the mirror into
  `data/spotify/bin/` (no checksum is published), asks for the owner's own Soloist API key
  (`data/spotify/api-key`, mode 600; or `--key-file`), and removes the old raspotify install. It
  also has `--update-binary` and `--config-only`. The binary is never in the repo, a release or
  the kit image.
- The backend refreshes the binary itself (builds expire 90 days after their build date).
- Config: `bitrate` is gone, `audio_device` is a PipeWire sink name, `idle_screen` (default on)
  keeps the display on and shows the track full screen while nobody is present.
- Status gained `idleScreen` and `problem`.
- Verified on a Pi 5 with 64-bit Trixie only; Bookworm is expected not to work (glibc).

Remaining: the unticked items of the manual test in `SPOTIFY.md`, and reading Spotify's
Soloist/developer terms for use in a product that is sold (`PRE_LAUNCH_CHECKLIST.md`).

The plan as written:

Owns (all new): `services/spotify.ts` (+ test), `routes/spotify.ts` (+ `.http.test.ts`),
`NowPlayingModule.tsx` + `.css`, `scripts/install-spotify.sh`, `scripts/spotify-event.sh`,
`docs/SPOTIFY.md`. Also a `spotify:` block in `config/default.yaml` and a short speaker note in
`docs/HARDWARE.md`.

- **First, confirm librespot's interface.** Install it on the dev Mac (`brew install librespot`) and
  check `librespot --help` and the player-event documentation for the installed version: the flag
  names, and which environment variables the `--onevent` program receives (event name, track id,
  title, artists, album, cover URLs, duration, position). Build against what that version does, and
  record the minimum version in `docs/SPOTIFY.md`. Do not rely on remembered flag names.
- **Config.**

  ```yaml
  spotify:
    enabled: false
    device_name: SkyGlass # name shown in the Spotify app's device list
    bitrate: 160 # 96 | 160 | 320
    audio_device: '' # ALSA device; empty = system default
    initial_volume: 50
  ```

- **Backend.** `services/spotify.ts` starts librespot as a child process when `spotify.enabled` is
  true and the binary is on the path, restarts it with backoff if it exits, and stops it on
  shutdown. It is not a PM2 app, so the feature needs no change to `config/pm2.config.cjs` and stays
  off when not installed. librespot calls `scripts/spotify-event.sh`, which posts the event to
  `POST /api/spotify/event` with the internal token (`services/internal-token.ts`); that route
  accepts the internal token only. The service keeps the current state in memory.
  - `GET /api/spotify/status` → `{ installed, enabled, deviceName, state: 'playing' | 'paused' |
'stopped', track: { title, artists, album, coverUrl, durationMs, positionMs, positionAt } | null }`.
  - Broadcast `{ type: 'spotify', data: <status> }` on every event.
- **Mirror.** `now-playing` widget: cover art, title, artists, a thin progress line advanced locally
  from `positionMs` and `positionAt`. When stopped, the tile is empty (no "nothing playing" text).
  Check the backend's Content-Security-Policy allows cover images from Spotify's image host; if not,
  proxy the image through the backend rather than widening the policy. Settings: `showCover`,
  `showProgress`. Sizes: small, medium, wide. Catalog category `media`; no `manages`.
- **Install script.** `scripts/install-spotify.sh` installs a librespot binary on Raspberry Pi OS
  (Bookworm and Trixie), makes sure no second copy runs as its own system service, sets
  `spotify.enabled: true` in `config/config.yaml`, and restarts `skyglass-backend`. It must pass
  `shellcheck` (CI runs it) and be safe to run twice.
- **Display sleep.** Music keeps playing when presence detection sleeps the display. HDMI audio
  stops with the HDMI output, so `docs/SPOTIFY.md` and `HARDWARE.md` tell people to use a USB
  speaker or USB DAC and set `audio_device`.
- **Docs.** `docs/SPOTIFY.md`: what it is (Spotify Connect, Premium required, unofficial client,
  opt-in), install, audio output, troubleshooting.
- **Tests.** Event parsing, state transitions, the event route rejecting callers without the
  internal token, status when not installed. Process spawning is behind an injectable function so
  tests never start librespot.
- **Cannot be verified by the agent:** real playback needs a Premium account. The agent reports the
  manual test steps; the owner runs them.

## Supervisor: after the four streams report

1. Read each stream's shared-file edits; check the catalog ids and the mirror registry ids match
   (`chores`, `meal-plan`, `now-playing` added, `todo-list` kept).
2. Run the full checks: `npm run lint`, `npm test`, `npm run build`, `npm run format:check`,
   `npm run test:update`, `shellcheck scripts/install-spotify.sh scripts/spotify-event.sh`.
3. `templates.ts`: rework the `home-hub` template (landscape, and its `portraitOf` version) around
   calendar, chores, a groceries list, meal plan and photos; `validateTemplate` must pass.
4. `scripts/prepare-image.sh`: add `chores.json` and `meal-plan.json` to the comment that lists
   what the `data/` wipe covers (the wipe itself already empties the directory).
5. Docs: `WIDGETS.md` (new endpoints, changed to-do API), `CLAUDE.md` (widget list in the
   `WIDGETS.md` line, `docs/SPOTIFY.md` pointer), `README.md` feature list, `SECURITY.md` (the
   internal-token-only event route), third-party notice for librespot if one is kept.
6. Run it for real: `npm run dev:mirror`, add each new widget through the API or `npm run dev:e2e`
   with the phone app, and look at every widget at each size in landscape and portrait.
7. One independent review pass over the whole diff (`/code-review`), then hand back for commit.

## Order

Streams A, B, C and D start together; none depends on another. B reads `services/reminders.ts` but
does not change it. The supervisor steps run once all four have reported.
