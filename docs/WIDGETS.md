# Widget data endpoints

Backend endpoints that feed the mirror widgets (`packages/backend`). All return JSON;
errors are `{ "error": string }` (validation errors also carry `details`). Every route sits
behind the standard `/api` rate limiter; photo uploads also use `uploadLimiter`
(10 uploads/hour/IP).

Third-party calls share `services/upstream.ts`: each has an `AbortSignal` timeout, an
in-memory TTL cache per key, in-flight de-duplication, and serves the last good value
(up to 24 h old) if the upstream fails. Raw upstream errors are never returned.

| Endpoint                                | Provider                                    | Cache                                        |
| --------------------------------------- | ------------------------------------------- | -------------------------------------------- |
| `GET /api/news`                         | RSS / Atom feeds                            | 10 min per feed URL                          |
| `GET /api/finance/stocks`               | SkyGlass service (Finnhub) or Yahoo         | 5 min per symbol (Finnhub names 24 h)        |
| `GET /api/finance/crypto`               | CoinGecko `simple/price`                    | 2 min per coin set + currency                |
| `GET /api/weather/current`, `/forecast` | Open-Meteo                                  | 10 min per (lat, lon rounded to 2 dp, units) |
| `GET /api/weather/hourly`               | Open-Meteo (hourly + 15-minute)             | 10 min per (lat, lon rounded to 2 dp, units) |
| `GET /api/weather/alerts`               | NWS `api.weather.gov/alerts/active`         | 5 min per point (2 dp); non-US points 24 h   |
| `GET /api/tides`                        | NOAA CO-OPS + Open-Meteo Marine             | stations 7 d; tides 6 h/station; surf 30 min |
| `GET /api/aviation/winds-aloft`         | AWC `api/data/windtemp` (FB)                | 30 min per region/level product              |
| `GET /api/aviation/tfrs`                | FAA `tfrapi/getTfrList` + TFR GeoServer WFS | 15 min                                       |

## News

`GET /api/news?source=world|us|business|technology|sports|aviation|custom&url=<encoded>&limit=10`

```json
{ "source": "aviation", "items": [{ "id", "title", "link", "publisher", "publishedAt": "ISO|null", "summary?" }], "fetchedAt": "ISO" }
```

Presets (`services/news.ts`, `NEWS_PRESETS`):

| source     | feed                                                                   |
| ---------- | ---------------------------------------------------------------------- |
| world      | BBC News World — `https://feeds.bbci.co.uk/news/world/rss.xml`         |
| us         | NPR National — `https://feeds.npr.org/1003/rss.xml`                    |
| business   | CNBC Business — `https://www.cnbc.com/id/10001147/device/rss/rss.html` |
| technology | Ars Technica — `https://feeds.arstechnica.com/arstechnica/index`       |
| sports     | ESPN — `https://www.espn.com/espn/rss/news`                            |
| aviation   | AVweb — `https://avweb.com/feed/`                                      |

- RSS 2.0, RSS 1.0 (RDF) and Atom are supported. Titles and summaries have HTML stripped
  and entities decoded; summaries are capped at 200 characters. `id` is the first 16 hex
  characters of SHA-1(link). Items are sorted newest first; `limit` is 1–30.
- `custom` requires `url`. SSRF guard (`services/ssrf.ts`): http/https only; the host must
  resolve only to public addresses (loopback, link-local, RFC1918, CGNAT, ULA, multicast and
  reserved ranges are rejected, including IPv4-mapped IPv6); every redirect hop is
  re-checked, and the address checked is the one connected to (no DNS-rebinding window); 5 s
  timeout; 2 MB response cap. A rejected URL returns 400.

## Finance

`GET /api/finance/stocks?symbols=AAPL,MSFT` (1–12 symbols)

```json
{ "quotes": [{ "symbol", "name": "string|null", "price", "change", "changePercent", "currency": "USD", "history": [/* ≤30 daily closes, oldest→newest */], "asOf": "ISO|null" }], "fetchedAt" }
```

Two providers (`services/finance.ts`). The mirror holds no stock API key.

- **SkyGlass service** (default; base URL `skyglass_service` in `config/config.yaml`,
  default `https://skyglass.dev`). The mirror calls
  `GET {skyglass_service}/api/data/stocks?symbols=X` (one symbol per request so the CDN
  cache is shared across mirrors) and `GET {skyglass_service}/api/data/stock-profiles?symbols=X`
  for the company name (cached 24 h on the mirror, omitted if it fails). The service holds
  the Finnhub key and caches quotes ~60 s on the CDN; see [CLOUD_SERVICE.md](CLOUD_SERVICE.md).
  An `unknown_symbol` item gives null fields. The sparkline `history` comes from the Yahoo
  chart below when Yahoo is not cooling down, otherwise `[]`.
  If the service answers `503 not_configured`, Yahoo is used for 10 minutes before the
  service is asked again; if it is unreachable, rate limited or answers nonsense, for
  2 minutes. A per-symbol `error` item falls back to Yahoo for that symbol only.
- **Yahoo** (keyless fallback, called directly from the mirror): `GET https://query1.finance.yahoo.com/v8/finance/chart/{SYMBOL}?range=1mo&interval=1d`
  with a browser User-Agent and `Accept: application/json`. `price` = `regularMarketPrice`;
  change against `previousClose`, else `chartPreviousClose`; `history` = daily closes with
  nulls dropped; `asOf` = `regularMarketTime`; `chart.error` (unknown symbol) → null fields.
  Yahoo throttles bursts per IP: a 429 is never retried and starts a 10 minute cooldown
  during which Yahoo is not called at all and cached (or stale) quotes are served.

Symbols are fetched one at a time; Yahoo calls keep a 300 ms gap (shared across requests).
A symbol whose fetch fails gets its stale cached quote, or null fields; 502 only when every
symbol fails with nothing cached. `currency` is always `USD` per the contract.

`GET /api/finance/crypto?coins=BTC,ETH&currency=USD` (1–10 coins; USD, EUR, GBP, CAD, AUD, JPY, CHF)

```json
{ "quotes": [{ "symbol", "name", "price": "number|null", "change24hPercent": "number|null", "currency" }], "fetchedAt" }
```

Symbols map to CoinGecko ids through the bundled `COIN_IDS` table (~40 coins); unknown
symbols come back with null price.

## Weather (Open-Meteo)

`GET /api/weather/current?lat=&lon=&units=imperial|metric` (default imperial: °F, mph)

```json
{ "temperature", "apparentTemperature", "humidity", "windSpeed", "windDirection", "windGust": "number|null", "weatherCode", "description", "isDay", "units", "fetchedAt" }
```

`GET /api/weather/forecast?lat=&lon=&units=&days=5` (1–16 days)

```json
{ "days": [{ "date": "YYYY-MM-DD", "high", "low", "weatherCode", "description", "precipitationProbability": "number|null" }], "units", "fetchedAt" }
```

`description` comes from the WMO code table in `services/weather.ts` (`WEATHER_CODES`).

### Hourly

`GET /api/weather/hourly?lat=&lon=&units=&hours=12` (1–48 hours)

```json
{ "hours": [{ "time": "ISO instant", "temperature", "apparentTemperature", "precipitationProbability": "number|null", "precipitation", "weatherCode", "description", "isDay", "windSpeed" }],
  "nextPrecipitation": { "startsInMinutes": "number|null", "endsInMinutes": "number|null" },
  "units", "timezone": "IANA zone of the point", "fetchedAt" }
```

- Requested with `timeformat=unixtime`, so `time` is an unambiguous UTC instant (start of the
  hour); the widget labels hours in `timezone`. The list starts at the current hour.
- 49 hours are fetched once per cache entry and sliced per request, so every `hours` value
  (and the passing of the first hour while cached) is served from one upstream call.
- `nextPrecipitation` looks 2 hours ahead using `minutely_15=precipitation` (Open-Meteo sums
  each value over the 15 minutes _before_ its timestamp). `startsInMinutes`: 0 = falling now,
  null = none within 2 h. `endsInMinutes`: only when falling now and it stops within 2 h.
  Without 15-minute data it is derived from the hourly totals. Computed relative to the time
  of the request, not of the fetch.
- `precipitation` is mm (metric) or inches (imperial); `windSpeed` km/h or mph.

### Weather alerts (NWS)

`GET /api/weather/alerts?lat=&lon=`

```json
{ "supported": true,
  "alerts": [{ "id", "event": "Winter Storm Warning", "severity": "extreme|severe|moderate|minor|unknown", "urgency", "certainty", "headline": "string|null", "description", "instruction": "string|null", "areaDesc", "sender": "string|null", "onset": "ISO|null", "expires": "ISO|null", "ends": "ISO|null" }],
  "fetchedAt" }
```

- `GET https://api.weather.gov/alerts/active?point={lat},{lon}` (4 dp) with
  `Accept: application/geo+json` and the shared SkyGlass User-Agent (NWS requires one).
- NWS answers 400/404 for points outside US coverage: that is `supported: false` with an
  empty list (HTTP 200), remembered for 24 h per point. Other failures are a 502 (or the
  last good list, stale-on-error).
- Dropped: `status` other than `Actual`, `messageType: Cancel`, and alerts whose `ends`
  (else `expires`) has passed, rechecked on every request. Sorted most severe first, then
  soonest onset (`onset`, else `effective`). Text is whitespace-collapsed; `description` is
  capped at 600 characters, `instruction` at 400; `sender` is the NWS office name.
- The widget colours event names by type: Warning (and Extreme severity) red, Watch amber,
  Advisory/Statement neutral, and shows the "WHAT..." part of the description on larger sizes.

## Tides and surf

`GET /api/tides?lat=&lon=&units=imperial|metric&station=<NOAA id>` (default imperial: ft, °F)

```json
{ "station": { "id", "name", "latitude", "longitude", "distanceKm" } | null,
  "tides": [{ "time": "ISO", "type": "high|low", "height" }],
  "surf": { "waveHeight", "wavePeriod", "waveDirection", "swellHeight", "swellPeriod", "swellDirection", "waterTemperature" } | null,
  "unavailable": ["tides" | "surf"], "units", "fetchedAt" }
```

`services/tides.ts`. Two independent halves; the route answers 200 if either works and the
usual upstream error only when both fail with nothing cached. `unavailable` names a half
whose upstream failed (so the widget can tell "no station here" from "NOAA is down").

- **Tides: NOAA CO-OPS** (keyless, public domain; **US coasts and territories only**).
  The station list (`mdapi/.../stations.json?type=tidepredictions`, ~3,500 stations, ~2 MB,
  12 MB cap) is cached in memory for 7 days (stale up to 30 days), id/name/position only.
  The nearest station by great-circle distance within 150 km is used; elsewhere `station`
  is `null` and `tides` is `[]`. An explicit `station` (`^[0-9A-Za-z]{5,10}$`; empty means
  nearest) skips the search but is still looked up in the list for its name and position
  (an id not in the list gives `station: null`). Predictions come from `datagetter`
  (`product=predictions&interval=hilo&datum=MLLW&range=72&time_zone=gmt`, from yesterday
  UTC), cached 6 hours per station + units. NOAA reports problems as
  `{ "error": { "message" } }` with HTTP 200; that counts as an upstream failure. Times
  (`YYYY-MM-DD HH:MM` GMT) become ISO instants; heights are MLLW, 2 dp. The response lists
  tides from the last one before now through 48 hours ahead.
- **Surf: Open-Meteo Marine** (`marine-api.open-meteo.com/v1/marine`, `current=` wave, swell,
  sea-surface temperature; `length_unit=imperial&temperature_unit=fahrenheit` for imperial),
  cached 30 minutes per (lat, lon rounded to 2 dp, units). Heights and water temperature
  1 dp, periods in s, directions in degrees (where the waves come from). Inland points
  return all-null values, mapped to `surf: null`. Like the other Open-Meteo calls, the free
  API is for non-commercial use only.
- The mirror widget (`TidesModule.tsx`) draws the tide curve by cosine interpolation
  between consecutive high/low points (now −3 h to +21 h) and refreshes every 30 minutes.

## Winds aloft

`GET /api/aviation/winds-aloft?lat=&lon=&maxAltitude=12000` (3000–53000 ft)

```json
{ "latitude", "longitude", "validAt": "ISO", "levels": [{ "altitude", "direction": "number|null", "speed", "temperature": "number|null" }], "fetchedAt" }
```

- The FB text tables (AWC `windtemp`, `FBUS31` etc.) were discontinued with the NAM
  retirement in November 2026. The data is now hourly NOAA GFS/HRRR model output from
  Open-Meteo (`/v1/gfs`, pressure-level wind, temperature and geopotential height at the
  point, rounded to 2 dp), cached 30 minutes per location. Works anywhere, not only near
  an FB station.
- `validAt` is the forecast hour nearest to now; the widget refetches every 30 minutes.
- Levels: every 3000 ft from 3000 to 30000, then 34000, 39000, 45000, 53000. Values are
  interpolated between pressure levels (wind by u/v component). Below 18000 ft the
  altitude is true altitude (geopotential height); from 18000 ft it is pressure altitude,
  as in the FB product.
- Levels within 1500 ft of the model terrain are omitted. Under 5 kt is light and variable
  → `direction: null`, `speed: 0`. Direction is rounded to 10° (north is 360).
- This is model guidance, not an official FAA/NWS winds aloft forecast.

## TFRs and NOTAMs (changes)

`GET /api/aviation/tfrs?lat=&lon=&radiusNm=` — each TFR now has `latitude`/`longitude`
(bounding-box centre of its shape from the FAA TFR GeoServer `TFR:V_TFR_LOC` layer, or null
when no shape is published, e.g. nationwide TFRs). With `lat`+`lon`, each item gets
`distanceNm` (to the nearest edge, 0 inside, null when unlocated) and items are sorted
nearest first; `radiusNm` drops located TFRs farther than the radius.

`GET /api/aviation/notams/:icao?categories=runway,obstacle` — each NOTAM carries a derived
`category` (runway, taxiway, obstacle, airspace, navaid, approach, other) classified from
keywords in its text; `categories` filters on that (FAA codes like `FDC` still work).
The mirror holds no FAA key: NOTAMs come from `GET {skyglass_service}/api/data/notams?icao=X`
(see [CLOUD_SERVICE.md](CLOUD_SERVICE.md)), cached 30 minutes on the mirror. If the service
is unreachable or has no FAA credentials (`503 not_configured`), the last good list is
served for up to 6 hours, otherwise the response has `count: 0`; the reason is logged and
the fetch is retried after 5 minutes. Classification and filtering run on the mirror.

## Todos

Several named lists (groceries, packing, ...). Stored in `data/todos.json` (repo root `data/`)
as `{ lists: [{ id, name, items }] }`, rewritten atomically; max 20 lists, 200 items per list,
list name ≤ 60 chars, item text ≤ 500 chars. There is always at least one list. A missing file,
or one in the old single-list shape (a bare item array or `{ items }`), reads as one list with id
`default` named "To-do" and is saved in the new shape on the first change.

| Method | Path                                 | Body                              | Response                                                                         |
| ------ | ------------------------------------ | --------------------------------- | -------------------------------------------------------------------------------- |
| GET    | `/api/todos/lists`                   | —                                 | `{ lists: [{ id, name, items: [{ id, text, done, createdAt, completedAt }] }] }` |
| POST   | `/api/todos/lists`                   | `{ name }`                        | `201 { list }`                                                                   |
| PATCH  | `/api/todos/lists/:listId`           | `{ name }`                        | `{ list }`                                                                       |
| DELETE | `/api/todos/lists/:listId`           | —                                 | `{ success: true }`; 409 for the last list                                       |
| POST   | `/api/todos/lists/:listId/items`     | `{ text }`                        | `201 { item }`                                                                   |
| PUT    | `/api/todos/lists/:listId/items`     | `{ items: [{ id, text, done }] }` | `{ items }` (reorder/bulk replace)                                               |
| PATCH  | `/api/todos/lists/:listId/items/:id` | `{ text?, done? }`                | `{ item }`                                                                       |
| DELETE | `/api/todos/lists/:listId/items/:id` | —                                 | `{ success: true }`                                                              |

An unknown list or item is a 404, a limit a 400. The old flat `/api/todos` item endpoints are
gone. Every change broadcasts `{ type: 'todos', data: { lists } }` over the WebSocket.

The mirror widget (`TodoModule.tsx`) shows the list named by its `listId` setting; a missing
or deleted id falls back to the first list, and the title defaults to the list's name. The
phone manages lists and items from the To-do widget's config sheet in the layout editor
(`packages/mobile/components/config/TodoManager.tsx`): a list switcher (add, rename, delete)
and "Show this list on the widget", which writes `listId` into the widget's config.

## Reminders

Recurring household reminders (bin day, medication, chores). Stored in `data/reminders.json`,
rewritten atomically; max 100 reminders, text ≤ 200 chars.

```ts
interface Reminder {
  id: string;
  text: string;
  schedule:
    | { type: 'daily' }
    | { type: 'weekly'; weekdays: number[]; intervalWeeks: number; anchor: string } // 0=Sun..6=Sat, 1-8 weeks
    | { type: 'monthly'; day: number } // 1-31, clamps to the month's last day
    | { type: 'yearly'; month: number; day: number }; // Feb 29 falls on Feb 28 in non-leap years
  time: string | null; // 'HH:MM' 24 h
  leadDays: number; // 0-7: shown this many days before it is due
  createdAt: string;
}
```

| Method | Path                             | Body                                   | Response                                                                          |
| ------ | -------------------------------- | -------------------------------------- | --------------------------------------------------------------------------------- |
| GET    | `/api/reminders`                 | —                                      | `{ items: Reminder[] }`                                                           |
| POST   | `/api/reminders`                 | `{ text, schedule, time?, leadDays? }` | `201 { item }`                                                                    |
| PATCH  | `/api/reminders/:id`             | any subset of the POST body            | `{ item }`                                                                        |
| DELETE | `/api/reminders/:id`             | —                                      | `{ success: true }`                                                               |
| GET    | `/api/reminders/upcoming?days=7` | — (`days` 1–60)                        | `{ today, upcoming: [{ id, text, date, time, daysUntil, leadDays }], fetchedAt }` |

- Validation is strict (unknown keys rejected). Weekly `intervalWeeks` defaults to 1 and
  `anchor` (a `YYYY-MM-DD` in a week that counts as "on", Sunday-to-Saturday weeks) defaults to
  today; it only matters when `intervalWeeks > 1`. Yearly rejects days the month never has
  (Apr 31) but allows Feb 29.
- `today` is the date in the mirror's timezone (`location.timezone`, the same zone the calendar
  uses). `upcoming` has one entry per reminder, its next occurrence on or after today if that is
  within `days` (today counts as day 1), sorted by date, then time (untimed first), then text.
  A reminder due today stays listed all day; there is no "done" state.
- Recurrence is pure date-key arithmetic in `services/reminders.ts` (`nextOccurrence`,
  `upcomingReminders`).

Every change broadcasts `{ type: 'reminders', data: { count } }` over the WebSocket.

The mirror widget (`RemindersModule.tsx`) asks for at least 8 days so every lead window is
visible, then shows what is due today, then reminders inside their lead window, then (with
"Show later reminders") the rest of its `daysAhead` window, dimmed. The phone manages the list
from the Reminders widget's config sheet (`packages/mobile/components/config/ReminderManager.tsx`;
pure helpers in `packages/mobile/lib/reminders.ts`).

## Chores

Repeating chores per person, ticked off one day at a time. Stored in `data/chores.json` as
`{ items: Chore[] }`, rewritten atomically; max 100 chores, text ≤ 120 chars.

```ts
interface Chore {
  id: string;
  text: string;
  assigneeId: string | null; // a mirror user id (GET /api/users); null = anyone
  schedule: ReminderSchedule; // same type and validation as reminders
  doneDates: string[]; // 'YYYY-MM-DD' occurrences ticked off, sorted, last 60 days only
  createdAt: string;
}
```

| Method | Path                   | Body                              | Response                                                              |
| ------ | ---------------------- | --------------------------------- | --------------------------------------------------------------------- |
| GET    | `/api/chores`          | —                                 | `{ items: Chore[] }`                                                  |
| POST   | `/api/chores`          | `{ text, schedule, assigneeId? }` | `201 { item }`                                                        |
| PATCH  | `/api/chores/:id`      | any subset of the POST body       | `{ item }`                                                            |
| DELETE | `/api/chores/:id`      | —                                 | `{ success: true }`                                                   |
| GET    | `/api/chores/today`    | —                                 | `{ today, people: [{ userId, name, chores: [{ id, text, done }] }] }` |
| PUT    | `/api/chores/:id/done` | `{ date: 'YYYY-MM-DD', done }`    | `{ item, today }`                                                     |

- Validation is strict. `assigneeId` must be a mirror user or null (400 `Unknown person`
  otherwise). A chore whose person has been deleted is returned as unassigned. Recurrence is
  `nextOccurrence` from `services/reminders.ts`; a weekly schedule without `anchor` gets today.
- `today` is the date in the mirror's timezone (`location.timezone`), as for reminders.
  `/today` lists the chores due today grouped by person in user order (people with nothing
  due are left out), unassigned last (`userId: null`, `name: null`), each group sorted by text.
- `PUT /:id/done` ticks or unticks one occurrence and is idempotent. `date` must be today or
  one of the 59 days before it, and a tick needs the chore to be due that day; otherwise 400.
  Every write prunes `doneDates` to that 60-day window. The response's `today` is the mirror's
  current date, so a phone screen left open past midnight can tell its list is stale.

Every change broadcasts `{ type: 'chores', data: { count } }`; the widget refetches on it, every
5 minutes and when the day changes. The mirror widget (`ChoresModule.tsx`) shows today's chores
by person, done ones dimmed with a check (hidden with `showDone: false`), and "All done" once
nothing is left. On the phone, chores are added and edited from the widget's config sheet
(`packages/mobile/components/config/ChoreManager.tsx`) and ticked on the Chores screen
(`packages/mobile/app/chores.tsx`), reached from a row on the Mirror tab shown when the active
layout has a chores widget. The screen sends the mirror's `today`, not the phone's date.

## Meal plan

Stored in `data/meal-plan.json` as `{ days: { 'YYYY-MM-DD': { breakfast?, lunch?, dinner? } } }`,
rewritten atomically; each meal ≤ 80 chars. Every write drops days more than 7 days before
today and days with no meals left, then keeps at most 60 days (the earliest).

| Method | Path               | Body                                         | Response                                               |
| ------ | ------------------ | -------------------------------------------- | ------------------------------------------------------ |
| GET    | `/api/meals`       | — (`from=YYYY-MM-DD`, `days` 1–14)           | `{ from, days: [{ date, breakfast, lunch, dinner }] }` |
| PUT    | `/api/meals/:date` | any subset of `{ breakfast, lunch, dinner }` | `{ day: { date, breakfast, lunch, dinner } }`          |

- `from` defaults to today in the mirror's timezone, `days` to 7; unset meals are `null`.
- `PUT` is strict and needs at least one meal; an empty string clears that meal. 400 for a
  malformed date, a date more than 7 days back, or a date that would not be kept because 60
  earlier days already have meals.

Every change broadcasts `{ type: 'meals', data: {} }`. The mirror widget (`MealPlanModule.tsx`,
settings `days` 1–7 and `meals`: dinner only or all three) asks for its days from the mirror's
date, so it rolls over at midnight, and also refreshes every 5 minutes; an empty day or meal
shows a dash. The phone edits the next 7 days from the widget's config sheet
(`packages/mobile/components/config/MealPlanManager.tsx`), saving each field on blur.

## Birthdays

Birthdays added in the app are stored in `data/birthdays.json`, rewritten atomically; max 200,
name ≤ 80 chars. `month` is 1–12, `day` must exist in that month (Feb 29 is allowed), `year`
(birth year, optional) is 1900–this year and must be a leap year for Feb 29.

| Method | Path                              | Body                             | Response                                                                        |
| ------ | --------------------------------- | -------------------------------- | ------------------------------------------------------------------------------- |
| GET    | `/api/birthdays`                  | —                                | `{ items: [{ id, name, month, day, year, createdAt }] }`                        |
| POST   | `/api/birthdays`                  | `{ name, month, day, year? }`    | `201 { item }`                                                                  |
| PATCH  | `/api/birthdays/:id`              | any subset (`year: null` clears) | `{ item }`                                                                      |
| DELETE | `/api/birthdays/:id`              | —                                | `{ success: true }`                                                             |
| GET    | `/api/birthdays/upcoming?days=30` | — (`days` 1–366)                 | `{ today, birthdays: [{ id, name, date, daysUntil, age, source }], fetchedAt }` |

`/upcoming` lists occurrences from today through today + `days`, in the mirror timezone
(`location.timezone`). `date` is the next occurrence (`YYYY-MM-DD`; a Feb 29 birthday falls on
Feb 28 in non-leap years), `age` the age turned on that date (null without a birth year),
`source` is `manual` or `calendar`. Sorted by `daysUntil`, then name.

- Calendar birthdays: all-day events from enabled calendars (`calendarService.getEvents`) whose
  calendar name contains "birthday" or whose title reads as one ("Sam Smith's birthday",
  "Sam’s 30th Birthday" → age 30, "Birthday: Sam", "Sam's Bday"; English only, otherwise the
  whole title is the name). Events are cached about a month ahead, so these are looked up at
  most 30 days out even when `days` is larger. System birthday calendars (Google "Birthdays",
  iCloud) are discovered switched off, so they count only once switched on under Calendars.
- A calendar birthday with the same name (case, accents and punctuation ignored) on the same
  date as a manual one is dropped in favour of the manual one.
- If the calendar lookup fails, manual birthdays are returned alone.

Every manual change broadcasts `{ type: 'birthdays', data: { count } }`; the widget also
refetches on `calendar` and every 10 minutes (so it rolls over at midnight). The phone manages
the list from the Birthdays widget's config sheet (`packages/mobile/components/config/BirthdayManager.tsx`).

The **Next Event** widget (`NextEventModule.tsx`) has no endpoint of its own: it reads
`GET /api/schedule?days=N` (or `/api/schedule/flights` in flights mode) like the Schedule widget,
see [CALENDAR.md](CALENDAR.md).

## Photos

Stored in `data/photos/` as `<uuid>.jpg|png|webp`; metadata comes from the filesystem.

| Method | Path                   | Notes                                                                                                                           |
| ------ | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/photos`          | `{ photos: [{ id, url: '/api/photos/<id>/file', uploadedAt, size }] }`                                                          |
| POST   | `/api/photos`          | multipart field `photo`; ≤ 10 MB (413 above); type checked by magic bytes, not the client MIME (415 otherwise); `201 { photo }` |
| DELETE | `/api/photos/:id`      | `{ success: true }`                                                                                                             |
| GET    | `/api/photos/:id/file` | image bytes, `Cache-Control: public, max-age=86400`                                                                             |

Ids must match the safe-id pattern (`validation/safe-id.ts`), so path tricks get a 400.
Every change broadcasts `{ type: 'photos', data: { count } }`.

Photos are uploaded and deleted from the photo frame widget's config sheet in the phone's
layout editor (`packages/mobile/components/config/PhotoManager.tsx`).

## Now playing (Spotify Connect)

What the mirror's Spotify Connect speaker (Spotify Soloist, opt-in) is playing. Setup, config and
troubleshooting: [SPOTIFY.md](SPOTIFY.md). The state is kept in memory only, read from Soloist's
local WebSocket. `data/spotify/` (0700) holds the Soloist binary (`bin/`), the owner's API key
(`api-key`, 0600), Soloist's login session (`soloist/`), its cache directory (`cache/`, audio cache
off), `soloist.pid` and `binary-update.json` (last automatic binary update attempt).

| Method | Path                     | Notes                                                                                                    |
| ------ | ------------------------ | -------------------------------------------------------------------------------------------------------- |
| GET    | `/api/spotify/status`    | the status below                                                                                         |
| GET    | `/api/spotify/cover/:id` | the current track's cover (40 hex id), fetched from `https://i.scdn.co/image/<id>`; 404 for any other id |

```ts
{
  installed: boolean; // the binary is present and runs (soloist -V)
  enabled: boolean; // spotify.enabled
  deviceName: string;
  state: 'playing' | 'paused' | 'stopped'; // buffering counts as playing, idle as stopped
  track: { title, artists: string[], album, coverUrl, durationMs, positionMs, positionAt } | null;
  idleScreen: boolean; // spotify.idle_screen, true only while enabled
  problem: null | 'no_key' | 'expired' | 'login_needed' | 'failed';
}
```

- `track` is null when stopped or while a track has no name yet. `coverUrl` is the same-origin
  cover path (or null), because the mirror's CSP does not allow Spotify's image host.
  `positionAt` is the epoch ms at which `positionMs` was true; the widget advances the progress
  line locally from it.
- Between tracks and contexts Soloist briefly reports idle, an empty item or an item without a
  name; the status keeps the last track for up to 1.5 s instead of blinking empty.
- For a podcast episode, `artists` is the show name and `album` is empty (not tested with a real
  episode yet).
- `problem` is null while things work or Spotify is off; the values are explained in
  [SPOTIFY.md](SPOTIFY.md#troubleshooting).
- The cover proxy caches one image, sends `Cache-Control: private, max-age=86400, immutable`,
  refuses redirects, accepts only JPEG/PNG/WebP/GIF up to 2 MB, and answers 502 when Spotify
  fails.

Every status change broadcasts `{ type: 'spotify', data: <status> }`. The mirror widget
(`NowPlayingModule.tsx`, settings `showCover` and `showProgress`) is an empty tile when playback is
stopped or Spotify is not set up (a paused track stays on screen). With `idleScreen` true, the
mirror also shows the track full screen while nobody is present
(`components/IdleNowPlaying.tsx`, see [SPOTIFY.md](SPOTIFY.md#idle-screen)). The widget itself
has nothing to manage from the phone: playback is controlled from the Spotify app or by voice
([VOICE.md](VOICE.md#spotify-by-voice)), and the speaker's settings are on the phone's Spotify
screen (`GET/PUT /api/spotify/settings`, [SPOTIFY.md](SPOTIFY.md#phone-app)).

## Config

`GET /api/config` (and the `config` WebSocket broadcast after a config reload) returns
`{ airport, location, display: { orientation, fade_duration, presence_timeout } }`.
`display.orientation` (`landscape` | `portrait-cw` | `portrait-ccw`, default `landscape`; the
legacy value `portrait` reads as `portrait-cw`) is set in `config/config.yaml`. The legacy `widgets` section has been removed; layouts live in
`data/layouts/`.
