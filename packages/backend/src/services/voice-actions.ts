/**
 * Voice assistant actions: the allowlist. A transcript (from the local
 * grammar or from Claude) can only ever run one of the actions registered
 * here, with parameters that pass the action's own zod schema. The same
 * registry generates Claude's tool list, so it is the single source of truth.
 *
 * Replies are composed here, in code, from each service's parsed data
 * (voice-phrasing.ts), never by a language model.
 *
 * Every action declares `needsPresence`: personal ones (calendar, to-dos,
 * chores, reminders, layouts) only run while someone is at the mirror; the
 * runner (voice-commands.ts) enforces it before `run`.
 *
 * Deliberately not exposed (see voice-actions.test.ts): WiFi, license,
 * pairing and invites, users and face enrollment, updates, config and setup,
 * calendar accounts, deleting photos. Spotify is limited to play / pause /
 * next / previous / volume / what's playing (no search, no Web API).
 */

import { z } from 'zod';
import type { MetarResponse } from './aviation.js';
import type { CurrentWeather, WeatherForecast, Units } from './weather.js';
import type { AstroData } from './astro.js';
import type { ScheduleEvent, TimeWindow } from '../calendar/types.js';
import type { TodoItem, TodoList } from './todos.js';
import type { ChoresToday } from './chores.js';
import type { UpcomingReminder } from './reminders.js';
import {
  metarObservedAt,
  sayAge,
  sayAltimeter,
  sayCeiling,
  sayClockTime,
  sayCount,
  sayDate,
  sayDegrees,
  sayFlightRules,
  sayList,
  sayNumber,
  saySpeed,
  sayTempDew,
  sayVisibility,
  sayWeekday,
  sayWind,
  speakable,
} from './voice-phrasing.js';

// ---------------------------------------------------------------- deps

/** Who the presence detector reports at the mirror. */
export interface VoiceUser {
  userId: string;
  userName: string | null;
}

/** Everything the actions touch, injected (tests pass stubs). */
export interface VoiceDeps {
  config(): {
    airport: string;
    location: { latitude: number; longitude: number; timezone: string };
  };
  getMetar(icao: string): Promise<MetarResponse | null>;
  getCurrentWeather(lat: number, lon: number, units: Units): Promise<CurrentWeather>;
  getForecast(lat: number, lon: number, units: Units, days: number): Promise<WeatherForecast>;
  astro(date: Date): AstroData;
  /** Calendar-account events and flight duties overlapping the window, sorted. */
  getEvents(window: TimeWindow): Promise<ScheduleEvent[]>;
  todoLists(): TodoList[];
  addTodo(listId: string, text: string): TodoItem;
  completeTodo(listId: string, itemId: string): TodoItem;
  chores(): ChoresToday;
  reminders(): UpcomingReminder[];
  /** The user's saved layouts. */
  layouts(userId: string): Array<{ id: string; name: string; active: boolean }>;
  activateLayout(userId: string, layoutId: string): boolean;
  sleepDisplay(): Promise<void>;
  music: MusicControl;
}

/** The Spotify speaker as the music actions see it (voice-deps.ts wraps SpotifyService). */
export interface MusicControl {
  state(): {
    /** spotify.enabled. */
    enabled: boolean;
    installed: boolean;
    /** Soloist runs and its WebSocket is open. */
    connected: boolean;
    loggedIn: boolean;
    playing: boolean;
    /** 0-100 as the person set it (not the ducked level during an exchange); null when unknown. */
    volume: number | null;
    track: { title: string; artists: string[] } | null;
  };
  /** 'starting_default': spotify.default_uri was sent; 'needs_source': nothing loaded and no default. */
  play(): Promise<'playing' | 'starting_default' | 'needs_source'>;
  pause(): Promise<void>;
  next(): Promise<void>;
  previous(): Promise<void>;
  setVolume(volume: number): Promise<void>;
}

export interface ActionContext {
  user: VoiceUser | null;
  now: number;
  deps: VoiceDeps;
}

export interface ActionResult {
  reply: string;
  /** Widget to show large (a module id), null to dismiss the current one, undefined to leave it. */
  spotlight?: string | null;
}

export interface VoiceAction<S extends z.ZodType = z.ZodType> {
  id: string;
  /** For Claude's tool list and the help text. */
  description: string;
  /**
   * Personal: only runs while someone is at the mirror. A function decides
   * from the (validated) params, e.g. show_widget for a calendar.
   */
  needsPresence: boolean | ((params: z.infer<S>) => boolean);
  params: S;
  run(params: z.infer<S>, ctx: ActionContext): Promise<ActionResult>;
}

function action<S extends z.ZodType>(a: VoiceAction<S>): VoiceAction {
  return a as unknown as VoiceAction;
}

// ---------------------------------------------------------------- widgets

/**
 * Widgets a voice command can show large, with the spoken names that pick
 * them. Ids are the widget catalog's (packages/mobile/lib/modules.ts, the
 * frontend registry). Structural widgets (qr-code, text-label, spacer) are left out.
 */
export const WIDGET_NAMES: Record<string, string[]> = {
  metar: ['metar', 'metars', 'airport weather', 'field conditions', 'conditions at the airport'],
  taf: ['taf', 'tafs', 'terminal forecast', 'terminal area forecast', 'airport forecast'],
  'flight-rules': ['flight rules', 'flight category', 'flight categories'],
  notams: ['notams', 'notam', 'notices to airmen', 'notices'],
  tfr: ['tfr', 'tfrs', 'temporary flight restrictions', 'flight restrictions', 'restrictions'],
  'winds-aloft': ['winds aloft', 'winds and temperatures aloft', 'upper winds', 'winds'],
  'current-weather': ['weather', 'current weather', 'conditions', 'temperature'],
  'weather-forecast': ['forecast', 'weather forecast', 'weekly forecast', 'the week'],
  'hourly-forecast': ['hourly', 'hourly forecast', 'hourly weather'],
  'weather-alerts': ['weather alerts', 'alerts', 'weather warnings', 'warnings'],
  'radar-map': ['radar', 'radar map', 'weather radar', 'weather map', 'map'],
  'sun-times': ['sun', 'sun times', 'sunrise', 'sunset', 'sunrise and sunset'],
  tides: ['tides', 'tide', 'surf', 'tide chart'],
  'digital-clock': ['clock', 'time', 'digital clock'],
  'analog-clock': ['analog clock'],
  'world-clocks': ['world clocks', 'world clock', 'time zones'],
  calendar: ['calendar', 'schedule', 'agenda', 'my calendar', 'my schedule'],
  countdown: ['countdown', 'countdowns'],
  'next-event': ['next event', 'next meeting', 'next appointment'],
  birthdays: ['birthdays', 'birthday'],
  news: ['news', 'headlines', 'the news'],
  stocks: ['stocks', 'stock', 'stock market', 'market', 'markets'],
  crypto: ['crypto', 'bitcoin', 'cryptocurrency', 'cryptocurrencies'],
  'todo-list': ['todo', 'todos', 'todo list', 'todo lists', 'tasks', 'list', 'lists'],
  reminders: ['reminders', 'reminder'],
  chores: ['chores', 'chore chart', 'chore list'],
  'meal-plan': ['meal plan', 'meals', 'menu', 'dinner', 'meal planner'],
  quotes: ['quote', 'quotes', 'quote of the day'],
  'photo-frame': ['photos', 'pictures', 'photo frame', 'slideshow', 'photo'],
  'now-playing': ['now playing', 'music', 'spotify', 'song', 'what is playing'],
};

export const WIDGET_IDS = Object.keys(WIDGET_NAMES) as [string, ...string[]];

/**
 * Widgets that show someone's own data (events, lists, people, photos), so
 * they are only shown large while someone is at the mirror. Aviation,
 * weather, clocks, news, markets, quotes and now-playing are not personal.
 */
export const PERSONAL_WIDGETS: ReadonlySet<string> = new Set([
  'calendar',
  'next-event',
  'countdown',
  'birthdays',
  'todo-list',
  'reminders',
  'chores',
  'meal-plan',
  'photo-frame',
]);

/** Spoken name → widget id, or null. Leading "the"/"my" and "widget" are ignored. */
export function resolveWidget(spoken: string): string | null {
  const s = spoken
    .toLowerCase()
    .replace(/\b(widget|module|panel|screen|page)\b/g, ' ')
    .replace(/^\s*(the|my|a|our)\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return null;
  if (WIDGET_NAMES[s]) return s; // an id itself, e.g. "winds-aloft"
  for (const [id, names] of Object.entries(WIDGET_NAMES)) {
    if (names.includes(s)) return id;
  }
  return null;
}

export const SPOTLIGHT_MS = 30_000;

// ---------------------------------------------------------------- helpers

/** Fold a phrase for matching: lower case, no punctuation, single spaces. */
export function fold(text: string): string {
  return text
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** "shopping list" / "the shopping" / "groceries" → the best list by name, or null. */
export function findList(lists: TodoList[], spoken: string | null): TodoList | null {
  if (!spoken) return null;
  const s = fold(spoken)
    .replace(/^(the|my|our)\s+/, '')
    .replace(/\s+(list|lists)$/, '')
    .trim();
  if (!s) return null;
  const named = lists.map((l) => ({ l, n: fold(l.name).replace(/\s+list$/, '') }));
  return (
    named.find((x) => x.n === s)?.l ??
    named.find((x) => x.n.startsWith(s) || s.startsWith(x.n))?.l ??
    named.find((x) => x.n.includes(s))?.l ??
    null
  );
}

/** Phrases meaning "the default list". */
const GENERIC_LIST = /^(the |my )?(todo|todos|todo list|to do|to do list|list|tasks|task list)$/;

function pickList(lists: TodoList[], spoken: string | null): TodoList | { missing: string } {
  if (!spoken || GENERIC_LIST.test(fold(spoken))) return lists[0];
  return findList(lists, spoken) ?? { missing: spoken };
}

/**
 * Open items matching `spoken`: an exact title wins, then titles containing
 * every spoken word, then titles sharing most words.
 */
export function matchItems(items: TodoItem[], spoken: string): TodoItem[] {
  const s = fold(spoken).replace(/^(the|my)\s+/, '');
  if (!s) return [];
  const exact = items.filter((t) => fold(t.text) === s);
  if (exact.length > 0) return exact;
  const words = s.split(' ').filter((w) => w.length > 1);
  const all = items.filter((t) => {
    const tw = new Set(fold(t.text).split(' '));
    return (
      words.length > 0 &&
      words.every((w) => tw.has(w) || tw.has(`${w}s`) || tw.has(w.replace(/s$/, '')))
    );
  });
  if (all.length > 0) return all;
  return items.filter((t) => fold(t.text).includes(s));
}

function units(deps: VoiceDeps): Units {
  // US (K…), Alaska/Hawaii/Pacific (P…) airports: imperial; anywhere else metric.
  return /^[KP]/i.test(deps.config().airport) ? 'imperial' : 'metric';
}

const DAY_MS = 24 * 60 * 60 * 1000;

function startOfDay(ts: number, timeZone: string): number {
  // Wall-clock midnight: step back by the elapsed time of day in that zone.
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(new Date(ts));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const elapsed = ((get('hour') % 24) * 3600 + get('minute') * 60 + get('second')) * 1000;
  return ts - elapsed - (ts % 1000);
}

function sayEvent(e: ScheduleEvent, timeZone: string, now: number, withDay: boolean): string {
  const title = speakable(e.title || 'an event');
  const start = Date.parse(e.startTime);
  const today = startOfDay(now, timeZone);
  let day = '';
  if (withDay) {
    const d = startOfDay(start, timeZone);
    day =
      d === today
        ? 'today'
        : d === today + DAY_MS || Math.abs(d - (today + DAY_MS)) < 2 * 3600_000
          ? 'tomorrow'
          : `on ${sayWeekday(start, timeZone)}`;
  }
  if (e.allDay) return `${title}, all day${day ? ` ${day}` : ''}`;
  const at = `at ${sayClockTime(start, timeZone)}`;
  return withDay ? `${title} ${day} ${at}` : `${title} ${at}`;
}

const nullableString = (max: number) => z.string().trim().max(max).nullable();

// ---------------------------------------------------------------- the actions

const airportWeather = action({
  id: 'airport_weather',
  needsPresence: false,
  description:
    'Read the current METAR at the home airport (or a named ICAO airport): flight category, wind, visibility, ceiling, temperature, altimeter and the observation age.',
  params: z.strictObject({
    airport: z
      .string()
      .regex(/^[A-Za-z0-9]{3,4}$/)
      .nullable()
      .describe('ICAO code such as KJFK, or null for the home airport'),
  }),
  async run({ airport }, { deps, now }) {
    const icao = (airport ?? deps.config().airport).toUpperCase();
    const spoken = icao.split('').join(' ');
    const metar = await deps.getMetar(icao);
    if (!metar) return { reply: `I could not get the weather report for ${spoken} right now.` };
    const p = metar.parsed;
    const observed = metarObservedAt(p.observationTime, now);
    const parts = [
      `${spoken} is ${sayFlightRules(metar.flightRules)}`,
      sayWind(p.wind),
      sayVisibility(p.visibility),
      sayCeiling(p.ceiling, p.clouds),
      sayTempDew(p.temperature, p.dewpoint),
      sayAltimeter(p.altimeter),
    ];
    if (observed !== null) parts.push(sayAge(now - observed));
    return { reply: `${parts.join(', ')}.` };
  },
});

const weatherNow = action({
  id: 'weather_now',
  needsPresence: false,
  description: 'Say the current general weather outside (temperature, sky, wind).',
  params: z.strictObject({}),
  async run(_p, { deps }) {
    const { location } = deps.config();
    const u = units(deps);
    const w = await deps.getCurrentWeather(location.latitude, location.longitude, u);
    const feels =
      Math.round(w.apparentTemperature) !== Math.round(w.temperature)
        ? `, feels like ${sayDegrees(w.apparentTemperature)}`
        : '';
    const wind = w.windSpeed > 0 ? `, wind ${saySpeed(w.windSpeed, u)}` : ', no wind';
    return {
      reply: `It is ${sayDegrees(w.temperature)} and ${w.description.toLowerCase()}${feels}${wind}.`,
    };
  },
});

const weatherForecast = action({
  id: 'weather_forecast',
  needsPresence: false,
  description: "Say today's or tomorrow's forecast: high, low, sky and chance of rain.",
  params: z.strictObject({ day: z.enum(['today', 'tomorrow']) }),
  async run({ day }, { deps }) {
    const { location } = deps.config();
    const f = await deps.getForecast(location.latitude, location.longitude, units(deps), 2);
    const d = f.days[day === 'today' ? 0 : 1];
    if (!d) return { reply: 'I do not have a forecast right now.' };
    const rain =
      d.precipitationProbability !== null && d.precipitationProbability >= 10
        ? `, with a ${sayNumber(d.precipitationProbability)} percent chance of rain`
        : '';
    return {
      reply: `${day === 'today' ? 'Today' : 'Tomorrow'}: ${d.description.toLowerCase()}, a high of ${sayDegrees(d.high)} and a low of ${sayDegrees(d.low)}${rain}.`,
    };
  },
});

const timeNow = action({
  id: 'time_now',
  needsPresence: false,
  description: 'Say the current time.',
  params: z.strictObject({}),
  async run(_p, { deps, now }) {
    return { reply: `It is ${sayClockTime(now, deps.config().location.timezone)}.` };
  },
});

const dateToday = action({
  id: 'date_today',
  needsPresence: false,
  description: "Say today's date and day of the week.",
  params: z.strictObject({}),
  async run(_p, { deps, now }) {
    return { reply: `Today is ${sayDate(now, deps.config().location.timezone)}.` };
  },
});

const sunTimes = action({
  id: 'sun_times',
  needsPresence: false,
  description: "Say today's sunrise and/or sunset time.",
  params: z.strictObject({ event: z.enum(['sunrise', 'sunset', 'both']) }),
  async run({ event }, { deps, now }) {
    const tz = deps.config().location.timezone;
    const { sun } = deps.astro(new Date(now));
    const rise = `sunrise ${sun.sunrise.getTime() < now ? 'was' : 'is'} at ${sayClockTime(sun.sunrise.getTime(), tz)}`;
    const set = `sunset ${sun.sunset.getTime() < now ? 'was' : 'is'} at ${sayClockTime(sun.sunset.getTime(), tz)}`;
    const text = event === 'sunrise' ? rise : event === 'sunset' ? set : `${rise}, and ${set}`;
    return { reply: `Today, ${text}.` };
  },
});

const nextEvent = action({
  id: 'next_event',
  needsPresence: true,
  description: 'Say the next upcoming calendar event or flight duty.',
  params: z.strictObject({}),
  async run(_p, { deps, now }) {
    const tz = deps.config().location.timezone;
    const events = await deps.getEvents({ start: now, end: now + 14 * DAY_MS });
    const next = events.find((e) => !e.allDay && Date.parse(e.startTime) >= now - 60_000);
    if (!next) return { reply: 'You have nothing on your calendar in the next two weeks.' };
    return { reply: `Next up: ${sayEvent(next, tz, now, true)}.` };
  },
});

const agenda = action({
  id: 'agenda',
  needsPresence: true,
  description: 'Say what is on the calendar today or tomorrow (events and flight duties).',
  params: z.strictObject({ day: z.enum(['today', 'tomorrow']) }),
  async run({ day }, { deps, now }) {
    const tz = deps.config().location.timezone;
    const today = startOfDay(now, tz);
    const start = day === 'today' ? today : startOfDay(today + DAY_MS + 3 * 3600_000, tz);
    const end = startOfDay(start + DAY_MS + 3 * 3600_000, tz);
    const events = (await deps.getEvents({ start, end })).filter((e) => {
      const s = Date.parse(e.startTime);
      return e.allDay ? Date.parse(e.endTime) > start : s >= start && s < end;
    });
    const label = day === 'today' ? 'today' : 'tomorrow';
    if (events.length === 0) return { reply: `You have nothing on your calendar ${label}.` };
    const said = events.slice(0, 5).map((e) => sayEvent(e, tz, now, false));
    const more = events.length > 5 ? `, and ${sayCount(events.length - 5, 'more event')}` : '';
    return {
      reply: `${label === 'today' ? 'Today' : 'Tomorrow'} you have ${sayCount(events.length, 'event')}: ${sayList(said)}${more}.`,
    };
  },
});

const todoRead = action({
  id: 'todo_read',
  needsPresence: true,
  description: 'Read the open items on a to-do list (a named list, or the first list when null).',
  params: z.strictObject({ list: nullableString(60).describe('list name, or null') }),
  async run({ list }, { deps }) {
    const picked = pickList(deps.todoLists(), list);
    if ('missing' in picked) {
      return { reply: `I could not find a list called ${speakable(picked.missing, 60)}.` };
    }
    const open = picked.items.filter((t) => !t.done);
    const name = speakable(picked.name, 60);
    if (open.length === 0) return { reply: `Your ${name} list is empty.` };
    const said = open.slice(0, 8).map((t) => speakable(t.text, 80));
    const more = open.length > 8 ? `, and ${sayCount(open.length - 8, 'more')}` : '';
    return {
      reply: `Your ${name} list has ${sayCount(open.length, 'item')}: ${sayList(said)}${more}.`,
      spotlight: 'todo-list',
    };
  },
});

const todoAdd = action({
  id: 'todo_add',
  needsPresence: true,
  description: 'Add an item to a to-do list (a named list, or the first list when null).',
  params: z.strictObject({
    text: z.string().trim().min(1).max(200).describe('the item to add'),
    list: nullableString(60).describe('list name, or null'),
  }),
  async run({ text, list }, { deps }) {
    const picked = pickList(deps.todoLists(), list);
    if ('missing' in picked) {
      return { reply: `I could not find a list called ${speakable(picked.missing, 60)}.` };
    }
    const item = deps.addTodo(picked.id, text);
    return {
      reply: `Added ${speakable(item.text, 80)} to your ${speakable(picked.name, 60)} list.`,
      spotlight: 'todo-list',
    };
  },
});

const todoDone = action({
  id: 'todo_done',
  needsPresence: true,
  description:
    'Mark one open to-do item as done, matched by its title. If several items match, nothing is changed.',
  params: z.strictObject({
    text: z.string().trim().min(1).max(200).describe('the title of the item, as spoken'),
    list: nullableString(60).describe('list name, or null to search every list'),
  }),
  async run({ text, list }, { deps }) {
    const lists = deps.todoLists();
    let scope = lists;
    if (list && !GENERIC_LIST.test(fold(list))) {
      const found = findList(lists, list);
      if (!found) return { reply: `I could not find a list called ${speakable(list, 60)}.` };
      scope = [found];
    }
    const hits = scope.flatMap((l) =>
      matchItems(
        l.items.filter((t) => !t.done),
        text
      ).map((item) => ({ l, item }))
    );
    if (hits.length === 0) {
      return { reply: `I could not find ${speakable(text, 80)} on your lists.` };
    }
    if (hits.length > 1) {
      const names = hits.slice(0, 3).map((h) => speakable(h.item.text, 60));
      return {
        reply: `More than one item matches: ${sayList(names)}. Say the full name and I will check it off.`,
      };
    }
    const { l, item } = hits[0];
    deps.completeTodo(l.id, item.id);
    return { reply: `Checked off ${speakable(item.text, 80)}.`, spotlight: 'todo-list' };
  },
});

const choresToday = action({
  id: 'chores_today',
  needsPresence: true,
  description: "Say today's chores that are not done yet, by person.",
  params: z.strictObject({}),
  async run(_p, { deps, user }) {
    const today = deps.chores();
    const lines: string[] = [];
    let total = 0;
    for (const person of today.people) {
      const open = person.chores.filter((c) => !c.done);
      if (open.length === 0) continue;
      total += open.length;
      const who =
        person.userId && person.userId === user?.userId
          ? 'you'
          : person.name
            ? speakable(person.name, 40)
            : 'anyone';
      lines.push(`for ${who}, ${sayList(open.slice(0, 5).map((c) => speakable(c.text, 60)))}`);
    }
    if (total === 0) return { reply: "All of today's chores are done." };
    return { reply: `${sayCount(total, 'chore')} left today: ${lines.join('; ')}.` };
  },
});

const remindersToday = action({
  id: 'reminders_today',
  needsPresence: true,
  description: 'Say the reminders due today.',
  params: z.strictObject({}),
  async run(_p, { deps }) {
    const due = deps.reminders().filter((r) => r.daysUntil === 0);
    if (due.length === 0) return { reply: 'You have no reminders today.' };
    return {
      reply: `Today's reminders: ${sayList(due.slice(0, 6).map((r) => speakable(r.text, 80)))}.`,
    };
  },
});

// ---- music (the Spotify speaker; services/spotify.ts)

/** Plain words for why a music command could not run, or null when it can. */
function musicUnavailable(deps: VoiceDeps): string | null {
  const m = deps.music.state();
  if (!m.installed || !m.enabled) return 'The Spotify speaker is not set up on this mirror.';
  if (!m.connected) return 'The Spotify speaker is not running right now.';
  if (!m.loggedIn) {
    return 'Spotify is not signed in yet. Pick SkyGlass as the speaker in the Spotify app once.';
  }
  return null;
}

function musicFailed(error: unknown): string {
  const code = (error as { code?: string } | null)?.code;
  if (code === 'not_logged_in') {
    return 'Spotify is not signed in yet. Pick SkyGlass as the speaker in the Spotify app once.';
  }
  if (code === 'not_running') return 'The Spotify speaker is not running right now.';
  return 'Spotify did not take that.';
}

/** Run a music command; the reply is kept very short so it does not talk over the music. */
async function music(deps: VoiceDeps, fn: () => Promise<string>): Promise<ActionResult> {
  const unavailable = musicUnavailable(deps);
  if (unavailable) return { reply: unavailable };
  try {
    return { reply: await fn() };
  } catch (error) {
    return { reply: musicFailed(error) };
  }
}

const GENERIC_MUSIC =
  /^(?:music|some music|the music|spotify|my music|something|anything|a song|songs|it|my playlist|the playlist)$/;

const musicPlay = action({
  id: 'music_play',
  needsPresence: false,
  description:
    'Start or resume music on the mirror speaker (Spotify). It cannot search: a named song, artist or genre only resumes what was playing.',
  params: z.strictObject({
    request: nullableString(120).describe(
      'what they asked to hear, or null for plain play / resume'
    ),
  }),
  async run({ request }, { deps }) {
    const named = request && !GENERIC_MUSIC.test(fold(request)) ? speakable(request, 60) : null;
    return music(deps, async () => {
      const result = await deps.music.play();
      if (result === 'starting_default') return 'Starting your default music.';
      if (result === 'needs_source') {
        return 'There is nothing to resume. Start something from the Spotify app once, or set a default playlist in the SkyGlass app.';
      }
      return named
        ? `I can't search Spotify for ${named}, so here is what you were playing.`
        : 'Playing.';
    });
  },
});

const musicPause = action({
  id: 'music_pause',
  needsPresence: false,
  description: 'Pause or stop the music on the mirror speaker.',
  params: z.strictObject({}),
  async run(_p, { deps }) {
    const unavailable = musicUnavailable(deps);
    if (unavailable) return { reply: unavailable, spotlight: null };
    if (!deps.music.state().playing) return { reply: 'Nothing is playing.', spotlight: null };
    const r = await music(deps, async () => {
      await deps.music.pause();
      return 'Paused.';
    });
    return { ...r, spotlight: null };
  },
});

const musicNext = action({
  id: 'music_next',
  needsPresence: false,
  description: 'Skip to the next song.',
  params: z.strictObject({}),
  async run(_p, { deps }) {
    return music(deps, async () => {
      await deps.music.next();
      return 'Skipping.';
    });
  },
});

const musicPrevious = action({
  id: 'music_previous',
  needsPresence: false,
  description: 'Go back to the previous song.',
  params: z.strictObject({}),
  async run(_p, { deps }) {
    return music(deps, async () => {
      await deps.music.previous();
      return 'Going back.';
    });
  },
});

export const VOLUME_STEP = 10;

const musicVolume = action({
  id: 'music_volume',
  needsPresence: false,
  description: 'Change the music volume: one step up or down, or set it to a level from 0 to 100.',
  params: z.strictObject({
    change: z.enum(['up', 'down', 'set']),
    level: z.number().int().min(0).max(100).nullable().describe('0-100 for set, else null'),
  }),
  async run({ change, level }, { deps }) {
    return music(deps, async () => {
      const current = deps.music.state().volume ?? 50;
      const target =
        change === 'set'
          ? (level ?? current)
          : Math.min(100, Math.max(0, current + (change === 'up' ? VOLUME_STEP : -VOLUME_STEP)));
      await deps.music.setVolume(target);
      return `Volume ${sayNumber(target)}.`;
    });
  },
});

const nowPlaying = action({
  id: 'now_playing',
  needsPresence: false,
  description: 'Say what is playing on the mirror speaker.',
  params: z.strictObject({}),
  async run(_p, { deps }) {
    const s = deps.music.state();
    if (!s.installed || !s.enabled)
      return { reply: 'The Spotify speaker is not set up on this mirror.' };
    if (!s.playing || !s.track) return { reply: 'Nothing is playing right now.' };
    const by =
      s.track.artists.length > 0
        ? ` by ${sayList(s.track.artists.map((a) => speakable(a, 40)))}`
        : '';
    return { reply: `This is ${speakable(s.track.title, 80)}${by}.` };
  },
});

const showWidget = action({
  id: 'show_widget',
  needsPresence: ({ widget }) => PERSONAL_WIDGETS.has(widget),
  description: 'Show one widget large on the mirror for thirty seconds.',
  params: z.strictObject({ widget: z.enum(WIDGET_IDS).describe('widget id') }),
  async run({ widget }) {
    return { reply: 'Here you go.', spotlight: widget };
  },
});

const dismiss = action({
  id: 'dismiss',
  needsPresence: false,
  description: 'Close the widget shown large, or cancel ("never mind", "go back").',
  params: z.strictObject({}),
  async run() {
    return { reply: 'Okay.', spotlight: null };
  },
});

const switchLayout = action({
  id: 'switch_layout',
  needsPresence: true,
  description:
    "Switch the recognized person's mirror layout to one of their saved layouts, by name.",
  params: z.strictObject({ name: z.string().trim().min(1).max(60).describe('layout name') }),
  async run({ name }, { deps, user }) {
    if (!user) return { reply: 'I need to recognize you before I can switch your layout.' };
    const layouts = deps.layouts(user.userId);
    const s = fold(name)
      .replace(/^(the|my)\s+/, '')
      .replace(/\s+layout$/, '');
    const pick =
      layouts.find((l) => fold(l.name).replace(/\s+layout$/, '') === s) ??
      layouts.find((l) => fold(l.name).includes(s));
    if (!pick) {
      const names = layouts.map((l) => speakable(l.name, 40));
      return {
        reply: names.length
          ? `I could not find a layout called ${speakable(name, 40)}. Your layouts are ${sayList(names)}.`
          : 'You have no saved layouts.',
      };
    }
    if (pick.active) return { reply: `You are already on ${speakable(pick.name, 40)}.` };
    if (!deps.activateLayout(user.userId, pick.id)) {
      return { reply: 'I could not switch your layout.' };
    }
    return { reply: `Switched to ${speakable(pick.name, 40)}.`, spotlight: null };
  },
});

const displaySleep = action({
  id: 'display_sleep',
  needsPresence: false,
  description: 'Turn the mirror display off now.',
  params: z.strictObject({}),
  async run(_p, { deps }) {
    await deps.sleepDisplay();
    return { reply: 'Good night.', spotlight: null };
  },
});

export const HELP_REPLY =
  'You can ask me things like: what are the conditions at the airport, what is the weather tomorrow, ' +
  'what is on my calendar today, add milk to my shopping list, play music, turn it down, ' +
  'show the radar, or go to sleep.';

const help = action({
  id: 'help',
  needsPresence: false,
  description: 'Say a few example commands.',
  params: z.strictObject({}),
  async run() {
    return { reply: HELP_REPLY };
  },
});

export const UNSUPPORTED_REPLY = "Sorry, I can't do that yet.";

const unsupported = action({
  id: 'unsupported',
  needsPresence: false,
  description: 'Use when no other tool fits the request, or the request is unclear.',
  params: z.strictObject({}),
  async run() {
    return { reply: UNSUPPORTED_REPLY };
  },
});

/** The allowlist. Order is the order Claude sees the tools in. */
export const VOICE_ACTIONS: readonly VoiceAction[] = [
  airportWeather,
  weatherNow,
  weatherForecast,
  timeNow,
  dateToday,
  sunTimes,
  nextEvent,
  agenda,
  todoRead,
  todoAdd,
  todoDone,
  choresToday,
  remindersToday,
  musicPlay,
  musicPause,
  musicNext,
  musicPrevious,
  musicVolume,
  nowPlaying,
  showWidget,
  dismiss,
  switchLayout,
  displaySleep,
  help,
  unsupported,
];

const BY_ID = new Map(VOICE_ACTIONS.map((a) => [a.id, a]));

export const PRESENCE_REPLY = 'I can only do that when I can see you at the mirror.';

export function getAction(id: string): VoiceAction | null {
  return BY_ID.get(id) ?? null;
}

/** Whether `action` with these (validated) params needs someone at the mirror. */
export function needsPresence(action: VoiceAction, params: unknown): boolean {
  const rule = action.needsPresence;
  return typeof rule === 'function' ? rule(params as never) : rule;
}

/**
 * Enum-valued string params matched to the schema's value ignoring case:
 * structured outputs do not guarantee the casing of enum values.
 */
function canonicalEnums(a: VoiceAction, params: unknown): unknown {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return params;
  const props = (toolSchema(a).properties ?? {}) as Record<string, { enum?: unknown[] }>;
  const out: Record<string, unknown> = { ...(params as Record<string, unknown>) };
  for (const [key, value] of Object.entries(out)) {
    const values = props[key]?.enum;
    if (typeof value !== 'string' || !Array.isArray(values)) continue;
    const hit = values.find(
      (v) => typeof v === 'string' && v.toLowerCase() === value.toLowerCase()
    );
    if (hit !== undefined) out[key] = hit;
  }
  return out;
}

/** Params checked against the action's schema; null when the action is unknown or they do not pass. */
export function validateParams(
  id: string,
  params: unknown
): { action: VoiceAction; params: unknown } | null {
  const a = getAction(id);
  if (!a) return null;
  const parsed = a.params.safeParse(canonicalEnums(a, params ?? {}));
  return parsed.success ? { action: a, params: parsed.data } : null;
}

/**
 * JSON schema of an action's params for a strict tool: zod's schema without
 * the keywords strict mode does not take (length and range limits stay in
 * the zod check that runs on the result).
 */
export function toolSchema(a: VoiceAction): Record<string, unknown> {
  const strip = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(strip);
    if (!v || typeof v !== 'object') return v;
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) {
      if (['$schema', 'minLength', 'maxLength', 'pattern', 'minimum', 'maximum'].includes(k))
        continue;
      out[k] = strip(val);
    }
    return out;
  };
  const schema = strip(z.toJSONSchema(a.params)) as Record<string, unknown>;
  schema.required ??= [];
  schema.additionalProperties = false;
  return schema;
}
