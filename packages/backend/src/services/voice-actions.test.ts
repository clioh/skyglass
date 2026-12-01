import { describe, it, expect, vi } from 'vitest';
import {
  getAction,
  matchItems,
  resolveWidget,
  toolSchema,
  validateParams,
  VOICE_ACTIONS,
  WIDGET_IDS,
  needsPresence,
  PERSONAL_WIDGETS,
  type ActionContext,
  type MusicControl,
  type VoiceDeps,
} from './voice-actions.js';
import { createSpotifyControl, duckedVolume } from './voice-music.js';
import { parseMetar } from './metar-parser.js';
import { calculateFlightRules, type MetarResponse } from './aviation.js';
import type { TodoList } from './todos.js';
import type { ScheduleEvent } from '../calendar/types.js';

const TZ = 'America/New_York';
// Sunday 15 Nov 2026, 10:10 local (15:10 UTC).
const NOW = Date.UTC(2026, 10, 15, 15, 10);

function metar(raw: string): MetarResponse {
  const parsed = parseMetar(raw);
  return {
    raw,
    parsed,
    flightRules: calculateFlightRules(parsed.ceiling, parsed.visibility),
    fetchedAt: new Date(NOW),
  };
}

function event(title: string, startIso: string, extra: Partial<ScheduleEvent> = {}): ScheduleEvent {
  return {
    id: title,
    source: 'ics',
    accountId: null,
    calendarId: null,
    calendarName: null,
    color: null,
    title,
    location: null,
    startTime: startIso,
    endTime: new Date(Date.parse(startIso) + 3600_000).toISOString(),
    allDay: false,
    startDate: null,
    endDate: null,
    isFlightDuty: false,
    ...extra,
  };
}

function fakeMusic(over: Partial<ReturnType<MusicControl['state']>> = {}) {
  const st = {
    enabled: true,
    installed: true,
    connected: true,
    loggedIn: true,
    playing: true,
    volume: 40 as number | null,
    track: { title: 'Fly Me to the Moon', artists: ['Frank Sinatra'] } as {
      title: string;
      artists: string[];
    } | null,
    ...over,
  };
  return {
    st,
    state: () => ({ ...st }),
    play: vi.fn(async (): Promise<'playing' | 'needs_source'> => 'playing'),
    pause: vi.fn(async () => undefined),
    next: vi.fn(async () => undefined),
    previous: vi.fn(async () => undefined),
    setVolume: vi.fn(async (v: number) => {
      st.volume = v;
    }),
  };
}

function makeDeps(over: Partial<VoiceDeps> = {}): VoiceDeps & { lists: TodoList[] } {
  const lists: TodoList[] = [
    {
      id: 'default',
      name: 'To-do',
      items: [
        { id: 'a', text: 'Call mom', done: false, createdAt: '', completedAt: null },
        { id: 'b', text: 'Laundry', done: true, createdAt: '', completedAt: null },
      ],
    },
    {
      id: 'shop',
      name: 'Shopping',
      items: [
        { id: 'm1', text: 'Milk', done: false, createdAt: '', completedAt: null },
        { id: 'm2', text: 'Oat milk', done: false, createdAt: '', completedAt: null },
        { id: 'e', text: 'Eggs & bacon', done: false, createdAt: '', completedAt: null },
      ],
    },
  ];
  const deps: VoiceDeps & { lists: TodoList[] } = {
    lists,
    config: () => ({
      airport: 'KJFK',
      location: { latitude: 40.64, longitude: -73.78, timezone: TZ },
    }),
    getMetar: vi.fn(async () =>
      metar('KJFK 151451Z 27012G20KT 10SM FEW045 BKN035 17/M01 A2992 RMK AO2')
    ),
    getCurrentWeather: vi.fn(async () => ({
      temperature: 52.4,
      apparentTemperature: 49,
      humidity: 60,
      windSpeed: 9,
      windDirection: 270,
      windGust: null,
      weatherCode: 2,
      description: 'Partly cloudy',
      isDay: true,
      units: 'imperial' as const,
      fetchedAt: '',
    })),
    getForecast: vi.fn(async () => ({
      units: 'imperial' as const,
      fetchedAt: '',
      days: [
        {
          date: '2026-11-15',
          high: 58,
          low: 41,
          weatherCode: 2,
          description: 'Partly cloudy',
          precipitationProbability: 5,
        },
        {
          date: '2026-11-16',
          high: 50,
          low: 38,
          weatherCode: 61,
          description: 'Slight rain',
          precipitationProbability: 70,
        },
      ],
    })),
    astro: () =>
      ({
        sun: {
          sunrise: new Date(Date.UTC(2026, 10, 15, 11, 38)),
          sunset: new Date(Date.UTC(2026, 10, 15, 21, 36)),
        },
      }) as unknown as ReturnType<VoiceDeps['astro']>,
    getEvents: vi.fn(async () => [
      event('Dentist', '2026-11-15T19:30:00.000Z'),
      event('Sim check', '2026-11-16T13:00:00.000Z'),
    ]),
    todoLists: () => lists,
    addTodo: vi.fn((listId: string, text: string) => {
      const item = { id: 'n', text, done: false, createdAt: '', completedAt: null };
      lists.find((l) => l.id === listId)!.items.push(item);
      return item;
    }),
    completeTodo: vi.fn((listId: string, itemId: string) => {
      const item = lists.find((l) => l.id === listId)!.items.find((t) => t.id === itemId)!;
      item.done = true;
      return item;
    }),
    chores: () => ({
      today: '2026-11-15',
      people: [
        { userId: 'u1', name: 'Clio', chores: [{ id: 'c1', text: 'Dishes', done: false }] },
        { userId: null, name: null, chores: [{ id: 'c2', text: 'Trash', done: false }] },
      ],
    }),
    reminders: () => [
      { id: 'r', text: 'Renew medical', date: '2026-11-15', time: null, daysUntil: 0, leadDays: 0 },
    ],
    layouts: () => [
      { id: 'L1', name: 'Morning', active: true },
      { id: 'L2', name: 'Evening', active: false },
    ],
    activateLayout: vi.fn(() => true),
    sleepDisplay: vi.fn(async () => undefined),
    music: fakeMusic(),
    ...over,
  };
  return deps;
}

async function run(
  id: string,
  params: unknown,
  deps = makeDeps(),
  user: ActionContext['user'] = null
) {
  const checked = validateParams(id, params);
  expect(checked, `${id} params`).not.toBeNull();
  return checked!.action.run(checked!.params, { deps, now: NOW, user });
}

describe('allowlist', () => {
  it('has unique ids, and every tool schema is strict', () => {
    const ids = VOICE_ACTIONS.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const a of VOICE_ACTIONS) {
      const schema = toolSchema(a);
      expect(schema.type).toBe('object');
      expect(schema.additionalProperties).toBe(false);
      expect(Array.isArray(schema.required)).toBe(true);
      const props = Object.keys((schema.properties as object) ?? {});
      expect([...(schema.required as string[])].sort()).toEqual(props.sort());
      expect(JSON.stringify(schema)).not.toMatch(/\$schema|minLength|maxLength|pattern/);
    }
  });

  it('contains nothing that touches WiFi, license, pairing, users, updates, setup, calendar accounts or photos', () => {
    const forbidden =
      /wifi|network|license|pair|invite|user|face|enrol|update|upgrade|config|setup|account|photo|delete|remove|shell|exec|search|queue|shuffle|seek/i;
    for (const a of VOICE_ACTIONS) {
      expect(a.id, a.id).not.toMatch(forbidden);
    }
    expect(VOICE_ACTIONS.map((a) => a.id).sort()).toEqual(
      [
        'agenda',
        'airport_weather',
        'chores_today',
        'date_today',
        'dismiss',
        'display_sleep',
        'help',
        'music_next',
        'music_pause',
        'music_play',
        'music_previous',
        'music_volume',
        'next_event',
        'now_playing',
        'reminders_today',
        'show_widget',
        'sun_times',
        'switch_layout',
        'time_now',
        'todo_add',
        'todo_done',
        'todo_read',
        'unsupported',
        'weather_forecast',
        'weather_now',
      ].sort()
    );
  });

  it('rejects unknown actions and params that fail the schema', () => {
    expect(validateParams('delete_wifi', {})).toBeNull();
    expect(validateParams('todo_add', { text: '', list: null })).toBeNull();
    expect(validateParams('todo_add', { text: 'x', list: null, extra: 1 })).toBeNull();
    expect(validateParams('show_widget', { widget: 'qr-code' })).toBeNull();
    expect(validateParams('airport_weather', { airport: 'K J F K; rm' })).toBeNull();
    expect(getAction('help')?.id).toBe('help');
  });

  it('spotlight widgets are real catalog ids, resolved from spoken names', () => {
    expect(WIDGET_IDS).toContain('winds-aloft');
    expect(WIDGET_IDS).not.toContain('qr-code');
    expect(resolveWidget('the TAF')).toBe('taf');
    expect(resolveWidget('winds aloft')).toBe('winds-aloft');
    expect(resolveWidget('radar')).toBe('radar-map');
    expect(resolveWidget('my calendar')).toBe('calendar');
    expect(resolveWidget('the calendar widget')).toBe('calendar');
    expect(resolveWidget('a spaceship')).toBeNull();
  });
});

describe('read-backs', () => {
  it('airport weather, for the ear', async () => {
    const r = await run('airport_weather', { airport: null });
    expect(r.reply).toBe(
      'K J F K is V F R, wind two seven zero at one two knots, gusting two zero, ' +
        'visibility ten miles or more, ceiling broken at three thousand five hundred feet, ' +
        'temperature seventeen, dew point minus one degrees Celsius, altimeter two niner niner two, ' +
        'observed nineteen minutes ago.'
    );
    expect(r.reply).not.toMatch(/\d|KT|SM|@/);
  });

  it('airport weather for a named airport, and when unavailable', async () => {
    const deps = makeDeps({ getMetar: vi.fn(async () => null) });
    const r = await run('airport_weather', { airport: 'kbos' }, deps);
    expect(deps.getMetar).toHaveBeenCalledWith('KBOS');
    expect(r.reply).toBe('I could not get the weather report for K B O S right now.');
  });

  it('weather now and forecast', async () => {
    expect((await run('weather_now', {})).reply).toBe(
      'It is fifty two degrees and partly cloudy, feels like forty nine degrees, wind nine miles per hour.'
    );
    expect((await run('weather_forecast', { day: 'tomorrow' })).reply).toBe(
      'Tomorrow: slight rain, a high of fifty degrees and a low of thirty eight degrees, with a seventy percent chance of rain.'
    );
    expect((await run('weather_forecast', { day: 'today' })).reply).not.toMatch(/chance/);
  });

  it('time, date, sun', async () => {
    expect((await run('time_now', {})).reply).toBe('It is ten ten in the morning.');
    expect((await run('date_today', {})).reply).toBe('Today is Sunday, November fifteenth.');
    expect((await run('sun_times', { event: 'both' })).reply).toBe(
      'Today, sunrise was at six thirty eight in the morning, and sunset is at four thirty six in the afternoon.'
    );
  });

  it('calendar', async () => {
    expect((await run('next_event', {})).reply).toBe(
      'Next up: Dentist today at two thirty in the afternoon.'
    );
    const deps = makeDeps();
    expect((await run('agenda', { day: 'today' }, deps)).reply).toBe(
      'Today you have one event: Dentist at two thirty in the afternoon.'
    );
    expect((await run('agenda', { day: 'tomorrow' }, deps)).reply).toBe(
      "Tomorrow you have one event: Sim check at eight o'clock in the morning."
    );
    const empty = makeDeps({ getEvents: vi.fn(async () => []) });
    expect((await run('agenda', { day: 'today' }, empty)).reply).toBe(
      'You have nothing on your calendar today.'
    );
  });

  it('to-do lists', async () => {
    expect((await run('todo_read', { list: null })).reply).toBe(
      'Your To-do list has one item: Call mom.'
    );
    const r = await run('todo_read', { list: 'shopping' });
    expect(r.reply).toBe('Your Shopping list has three items: Milk, Oat milk and Eggs and bacon.');
    expect(r.spotlight).toBe('todo-list');
    expect((await run('todo_read', { list: 'hardware' })).reply).toBe(
      'I could not find a list called hardware.'
    );
  });

  it('chores, reminders, now playing', async () => {
    expect(
      (await run('chores_today', {}, makeDeps(), { userId: 'u1', userName: 'Clio' })).reply
    ).toBe('two chores left today: for you, Dishes; for anyone, Trash.');
    expect((await run('reminders_today', {})).reply).toBe("Today's reminders: Renew medical.");
    expect((await run('now_playing', {})).reply).toBe(
      'This is Fly Me to the Moon by Frank Sinatra.'
    );
  });
});

describe('changes', () => {
  it('adds to a named list or the default one', async () => {
    const deps = makeDeps();
    const r = await run('todo_add', { text: 'bread', list: 'the shopping list' }, deps);
    expect(deps.addTodo).toHaveBeenCalledWith('shop', 'bread');
    expect(r.reply).toBe('Added bread to your Shopping list.');
    await run('todo_add', { text: 'call dad', list: null }, deps);
    expect(deps.addTodo).toHaveBeenLastCalledWith('default', 'call dad');
    await run('todo_add', { text: 'x', list: 'nope' }, deps);
    expect(deps.addTodo).toHaveBeenCalledTimes(2);
  });

  it('marks one matching item done, and refuses when ambiguous', async () => {
    const deps = makeDeps();
    const amb = await run('todo_done', { text: 'milk', list: null }, deps);
    // "Milk" is an exact title, so it wins over "Oat milk".
    expect(amb.reply).toBe('Checked off Milk.');
    expect(deps.completeTodo).toHaveBeenCalledWith('shop', 'm1');

    const deps2 = makeDeps();
    deps2.lists[1].items[0].text = 'Whole milk';
    const two = await run('todo_done', { text: 'milk', list: null }, deps2);
    expect(two.reply).toMatch(/^More than one item matches: Whole milk and Oat milk/);
    expect(deps2.completeTodo).not.toHaveBeenCalled();

    expect((await run('todo_done', { text: 'eggs', list: 'shopping' }, makeDeps())).reply).toBe(
      'Checked off Eggs and bacon.'
    );
    expect((await run('todo_done', { text: 'laundry', list: null }, makeDeps())).reply).toBe(
      'I could not find laundry on your lists.'
    );
  });

  it('matchItems: exact, all words, substring', () => {
    const items = makeDeps().lists[1].items;
    expect(matchItems(items, 'oat milk').map((t) => t.id)).toEqual(['m2']);
    expect(matchItems(items, 'bacon').map((t) => t.id)).toEqual(['e']);
    expect(matchItems(items, '')).toEqual([]);
  });
});

describe('mirror', () => {
  it('spotlight and dismiss', async () => {
    expect(await run('show_widget', { widget: 'radar-map' })).toEqual({
      reply: 'Here you go.',
      spotlight: 'radar-map',
    });
    expect((await run('dismiss', {})).spotlight).toBeNull();
  });

  it('switches the recognized user layout by name', async () => {
    const deps = makeDeps();
    const user = { userId: 'u1', userName: 'Clio' };
    expect((await run('switch_layout', { name: 'evening' }, deps, user)).reply).toBe(
      'Switched to Evening.'
    );
    expect(deps.activateLayout).toHaveBeenCalledWith('u1', 'L2');
    expect((await run('switch_layout', { name: 'morning' }, deps, user)).reply).toBe(
      'You are already on Morning.'
    );
    expect((await run('switch_layout', { name: 'party' }, deps, user)).reply).toBe(
      'I could not find a layout called party. Your layouts are Morning and Evening.'
    );
    expect((await run('switch_layout', { name: 'evening' }, deps, null)).reply).toBe(
      'I need to recognize you before I can switch your layout.'
    );
  });

  it('sleeps the display', async () => {
    const deps = makeDeps();
    await run('display_sleep', {}, deps);
    expect(deps.sleepDisplay).toHaveBeenCalled();
  });
});

describe('presence', () => {
  it('every action declares needsPresence: personal ones need someone at the mirror', () => {
    const personal = VOICE_ACTIONS.filter((a) => a.needsPresence === true)
      .map((a) => a.id)
      .sort();
    expect(personal).toEqual(
      [
        'agenda',
        'chores_today',
        'next_event',
        'reminders_today',
        'switch_layout',
        'todo_add',
        'todo_done',
        'todo_read',
      ].sort()
    );
    const dynamic = VOICE_ACTIONS.filter((a) => typeof a.needsPresence === 'function').map(
      (a) => a.id
    );
    expect(dynamic).toEqual(['show_widget']);
    for (const a of VOICE_ACTIONS) {
      expect(['boolean', 'function'], a.id).toContain(typeof a.needsPresence);
    }
  });

  it('show_widget needs presence exactly for personal widgets', () => {
    const show = getAction('show_widget')!;
    expect([...PERSONAL_WIDGETS].sort()).toEqual(
      [
        'birthdays',
        'calendar',
        'chores',
        'countdown',
        'meal-plan',
        'next-event',
        'photo-frame',
        'reminders',
        'todo-list',
      ].sort()
    );
    for (const widget of WIDGET_IDS) {
      expect(needsPresence(show, { widget }), widget).toBe(PERSONAL_WIDGETS.has(widget));
    }
    for (const widget of [
      'metar',
      'taf',
      'radar-map',
      'current-weather',
      'news',
      'stocks',
      'now-playing',
      'digital-clock',
    ]) {
      expect(needsPresence(show, { widget }), widget).toBe(false);
    }
  });

  it('enum values are matched ignoring case (structured outputs do not guarantee it)', () => {
    expect(validateParams('weather_forecast', { day: 'Tomorrow' })?.params).toEqual({
      day: 'tomorrow',
    });
    expect(validateParams('show_widget', { widget: 'Radar-Map' })?.params).toEqual({
      widget: 'radar-map',
    });
    expect(validateParams('show_widget', { widget: 'Spaceship' })).toBeNull();
  });
});

describe('music', () => {
  type FM = ReturnType<typeof fakeMusic>;
  const withMusic = (m: FM) => makeDeps({ music: m as unknown as MusicControl });

  it('play / pause / next / previous, with very short replies', async () => {
    const m = fakeMusic({ playing: false });
    expect((await run('music_play', { request: null }, withMusic(m))).reply).toBe('Playing.');
    expect(m.play).toHaveBeenCalled();
    m.st.playing = true;
    const paused = await run('music_pause', {}, withMusic(m));
    expect(paused).toEqual({ reply: 'Paused.', spotlight: null });
    expect((await run('music_next', {}, withMusic(m))).reply).toBe('Skipping.');
    expect((await run('music_previous', {}, withMusic(m))).reply).toBe('Going back.');
    m.st.playing = false;
    expect((await run('music_pause', {}, withMusic(m))).reply).toBe('Nothing is playing.');
  });

  it('a named request cannot search; it resumes and says so', async () => {
    const m = fakeMusic({ playing: false });
    expect((await run('music_play', { request: 'some jazz' }, withMusic(m))).reply).toBe(
      "I can't search Spotify for some jazz, so here is what you were playing."
    );
    expect((await run('music_play', { request: 'music' }, withMusic(m))).reply).toBe('Playing.');
  });

  it('nothing to play', async () => {
    const m = fakeMusic({ playing: false });
    m.play.mockResolvedValueOnce('needs_source');
    expect((await run('music_play', { request: null }, withMusic(m))).reply).toMatch(
      /^There is nothing to resume\. Start something from the Spotify app once, or set a default playlist/
    );
  });

  it('volume: steps of ten, clamped, or a level', async () => {
    const m = fakeMusic({ volume: 95 });
    expect((await run('music_volume', { change: 'up', level: null }, withMusic(m))).reply).toBe(
      'Volume one hundred.'
    );
    expect(m.setVolume).toHaveBeenLastCalledWith(100);
    await run('music_volume', { change: 'down', level: null }, withMusic(m));
    expect(m.setVolume).toHaveBeenLastCalledWith(90);
    expect((await run('music_volume', { change: 'set', level: 35 }, withMusic(m))).reply).toBe(
      'Volume thirty five.'
    );
    expect(validateParams('music_volume', { change: 'set', level: 140 })).toBeNull();
  });

  it('says plainly when Spotify is not set up, not running or not signed in', async () => {
    const cases: Array<[Partial<FM['st']>, RegExp]> = [
      [{ installed: false }, /not set up/],
      [{ enabled: false }, /not set up/],
      [{ connected: false }, /not running/],
      [{ loggedIn: false }, /not signed in yet/],
    ];
    for (const [over, re] of cases) {
      const m = fakeMusic(over);
      for (const id of ['music_play', 'music_pause', 'music_next', 'music_volume']) {
        const params =
          id === 'music_play'
            ? { request: null }
            : id === 'music_volume'
              ? { change: 'up', level: null }
              : {};
        expect(
          (await run(id, params, withMusic(m))).reply,
          `${id} ${JSON.stringify(over)}`
        ).toMatch(re);
      }
      expect(m.play).not.toHaveBeenCalled();
      expect(m.setVolume).not.toHaveBeenCalled();
    }
  });

  it('a command Soloist refuses gets a plain reply', async () => {
    const m = fakeMusic();
    m.next.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'refused' }));
    expect((await run('music_next', {}, withMusic(m))).reply).toBe('Spotify did not take that.');
    m.next.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'not_logged_in' }));
    expect((await run('music_next', {}, withMusic(m))).reply).toMatch(/not signed in/);
  });

  it('now playing', async () => {
    expect((await run('now_playing', {})).reply).toBe(
      'This is Fly Me to the Moon by Frank Sinatra.'
    );
    const m = fakeMusic({ playing: false });
    expect((await run('now_playing', {}, withMusic(m))).reply).toBe(
      'Nothing is playing right now.'
    );
  });
});

describe('createSpotifyControl (ducking)', () => {
  function fakeSpotify(state: 'playing' | 'paused' = 'playing', volume: number | null = 60) {
    const c = {
      connected: true,
      loggedIn: true,
      isActive: true,
      volume,
      state,
      actions: [] as string[],
    };
    const spotify = {
      status: () => ({ enabled: true, installed: true, track: null }) as never,
      controlState: () => ({ ...c }),
      play: vi.fn(),
      pause: vi.fn(),
      next: vi.fn(),
      previous: vi.fn(),
      setVolume: vi.fn(async (v: number) => {
        c.volume = v;
      }),
    };
    return { c, spotify };
  }

  it('ducks to a quarter (min 5), reports the real volume meanwhile, restores', async () => {
    expect(duckedVolume(60)).toBe(15);
    expect(duckedVolume(12)).toBe(5);
    const { spotify } = fakeSpotify();
    const ctl = createSpotifyControl(spotify as never);
    expect(await ctl.duck()).toBe(60);
    expect(spotify.setVolume).toHaveBeenLastCalledWith(15);
    expect(ctl.state().volume).toBe(60);
    // A second duck while still ducked reuses the person's level, not the ducked one.
    expect(await ctl.duck()).toBe(60);
    expect(spotify.setVolume).toHaveBeenLastCalledWith(15);
    await ctl.restore(60, 'music_next');
    expect(spotify.setVolume).toHaveBeenLastCalledWith(60);
    expect(ctl.state().volume).toBe(60);
  });

  it('(a) restores even when lowering timed out or was refused although Soloist applied it', async () => {
    const { c, spotify } = fakeSpotify();
    spotify.setVolume.mockImplementationOnce(async (v: number) => {
      c.volume = v; // applied...
      throw Object.assign(new Error('timeout'), { code: 'timeout' }); // ...but never confirmed
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const ctl = createSpotifyControl(spotify as never);
    expect(await ctl.duck()).toBe(60);
    await Promise.resolve();
    await ctl.restore(60, null);
    expect(spotify.setVolume).toHaveBeenLastCalledWith(60);
    expect(c.volume).toBe(60);
    warn.mockRestore();
  });

  it('(b) a wake word during an unconfirmed restore keeps the original level', async () => {
    const { c, spotify } = fakeSpotify();
    const ctl = createSpotifyControl(spotify as never);
    await ctl.duck(); // 60 → 15
    let confirm!: () => void;
    spotify.setVolume.mockImplementationOnce(
      (v: number) =>
        new Promise<void>((r) => {
          confirm = () => {
            c.volume = v;
            r();
          };
        })
    );
    const restoring = ctl.restore(60, null); // in flight; Soloist still reports 15
    expect(c.volume).toBe(15);
    expect(await ctl.duck()).toBe(60); // not 15
    expect(spotify.setVolume).toHaveBeenLastCalledWith(15);
    confirm();
    await restoring;
    expect(ctl.state().volume).toBe(60); // still held: the new exchange owns it
    await ctl.restore(60, null);
    expect(spotify.setVolume).toHaveBeenLastCalledWith(60);
  });

  it('a failed restore is retried by the next exchange', async () => {
    const { spotify } = fakeSpotify();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const ctl = createSpotifyControl(spotify as never);
    await ctl.duck();
    spotify.setVolume.mockRejectedValueOnce(new Error('refused'));
    await ctl.restore(60, null);
    expect(ctl.state().volume).toBe(60);
    expect(await ctl.duck()).toBe(60);
    await ctl.restore(60, null);
    expect(spotify.setVolume).toHaveBeenLastCalledWith(60);
    warn.mockRestore();
  });

  it('does not duck when nothing plays or the volume is already low', async () => {
    expect(await createSpotifyControl(fakeSpotify('paused').spotify as never).duck()).toBeNull();
    expect(
      await createSpotifyControl(fakeSpotify('playing', 5).spotify as never).duck()
    ).toBeNull();
    expect(
      await createSpotifyControl(fakeSpotify('playing', null).spotify as never).duck()
    ).toBeNull();
  });

  it('keeps a volume the person set during the exchange', async () => {
    const { spotify } = fakeSpotify();
    const ctl = createSpotifyControl(spotify as never);
    await ctl.duck();
    await spotify.setVolume(80); // music_volume ran
    await ctl.restore(60, 'music_volume');
    expect(spotify.setVolume).toHaveBeenLastCalledWith(80);
  });
});
