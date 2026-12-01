/**
 * HTTP-level tests for /api/birthdays over the REAL server.ts route stack.
 *
 * - server.ts is imported with SKYGLASS_NO_LISTEN=1 and listened on 127.0.0.1:0;
 *   loopback requests count as the local kiosk, so the pairing gate lets them in.
 * - The birthday store (and the calendar account store) are redirected to a
 *   temp dir; the real data/ directory is never touched.
 * - Calendar events come from a spy on calendarService.getEvents; no network.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';

const h = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skyglass-birthdays-http-'));
  process.env.SKYGLASS_NO_LISTEN = '1';
  process.env.SKYGLASS_PAIRED_DEVICES_FILE = path.join(tmp, 'paired-devices.json');
  process.env.SKYGLASS_SCHEDULE_FILE = path.join(tmp, 'flight-schedule.xlsx');
  process.env.SKYGLASS_UPDATE_CONFIG_FILE = path.join(tmp, 'update-config.json');
  process.env.SKYGLASS_INTERNAL_TOKEN_FILE = path.join(tmp, 'internal-token');
  return {
    tmp,
    birthdaysFile: path.join(tmp, 'birthdays.json'),
    calendarFile: path.join(tmp, 'calendar-accounts.json'),
  };
});

vi.mock('../db/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db/index.js')>()),
  getMirrorId: () => '00000000-0000-4000-8000-000000000000',
  getMirrorName: () => 'Test Mirror',
}));

// Mirror timezone fixed to UTC regardless of the developer's config/config.yaml.
vi.mock('../config/index.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../config/index.js')>();
  return {
    ...mod,
    loadConfig: () => {
      const c = mod.loadConfig();
      return {
        ...c,
        skyglass_service: 'https://svc.skyglass.test',
        location: { ...c.location, timezone: 'UTC' },
      };
    },
  };
});

vi.mock('../services/birthdays.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../services/birthdays.js')>();
  class TempBirthdayStore extends mod.BirthdayStore {
    constructor() {
      super(h.birthdaysFile);
    }
  }
  return { ...mod, BirthdayStore: TempBirthdayStore };
});

vi.mock('../calendar/accounts-store.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../calendar/accounts-store.js')>();
  class TempAccountStore extends mod.CalendarAccountStore {
    constructor() {
      super(h.calendarFile);
    }
  }
  return { ...mod, CalendarAccountStore: TempAccountStore };
});

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import type { ScheduleEvent } from '../calendar/types.js';

const { app } = await import('../server.js');
const { calendarService } = await import('../calendar/instance.js');

const REPO_BIRTHDAYS = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../data/birthdays.json'
);
const repoBefore = fs.existsSync(REPO_BIRTHDAYS) ? fs.statSync(REPO_BIRTHDAYS).mtimeMs : null;

let server: Server;
let base: string;
const api = (p: string, init?: RequestInit) => fetch(`${base}${p}`, init);
const sendJson = (method: string, p: string, body: unknown) =>
  api(p, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

interface Birthday {
  id: string;
  name: string;
  month: number;
  day: number;
  year: number | null;
  createdAt: string;
}

function calendarEvent(over: Partial<ScheduleEvent>): ScheduleEvent {
  return {
    id: 'acct:x',
    source: 'google',
    accountId: 'acct',
    calendarId: 'cal',
    calendarName: 'Personal',
    color: null,
    title: 'Event',
    location: null,
    startTime: '2026-11-20T00:00:00.000Z',
    endTime: '2026-11-21T00:00:00.000Z',
    allDay: true,
    startDate: '2026-11-20',
    endDate: '2026-11-21',
    isFlightDuty: false,
    ...over,
  };
}

beforeAll(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  fs.rmSync(h.tmp, { recursive: true, force: true });
  const after = fs.existsSync(REPO_BIRTHDAYS) ? fs.statSync(REPO_BIRTHDAYS).mtimeMs : null;
  expect(after).toBe(repoBefore);
});

describe('/api/birthdays CRUD', () => {
  beforeAll(() => fs.rmSync(h.birthdaysFile, { force: true }));

  it('adds, lists, patches and deletes', async () => {
    expect(await (await api('/api/birthdays')).json()).toEqual({ items: [] });

    const created = await sendJson('POST', '/api/birthdays', {
      name: '  Sam Smith ',
      month: 3,
      day: 14,
      year: 1992,
    });
    expect(created.status).toBe(201);
    const { item } = (await created.json()) as { item: Birthday };
    expect(item).toMatchObject({ name: 'Sam Smith', month: 3, day: 14, year: 1992 });

    const list = (await (await api('/api/birthdays')).json()) as { items: Birthday[] };
    expect(list.items).toEqual([item]);
    expect(JSON.parse(fs.readFileSync(h.birthdaysFile, 'utf-8')).items).toEqual([item]);

    const patched = await sendJson('PATCH', `/api/birthdays/${item.id}`, { year: null, day: 15 });
    expect(patched.status).toBe(200);
    expect(((await patched.json()) as { item: Birthday }).item).toMatchObject({
      day: 15,
      year: null,
    });

    const del = await api(`/api/birthdays/${item.id}`, { method: 'DELETE' });
    expect(await del.json()).toEqual({ success: true });
    expect((await api(`/api/birthdays/${item.id}`, { method: 'DELETE' })).status).toBe(404);
  });

  it('rejects invalid input', async () => {
    const bad = [
      { name: '', month: 1, day: 1 },
      { name: 'x'.repeat(81), month: 1, day: 1 },
      { name: 'Sam', month: 13, day: 1 },
      { name: 'Sam', month: 2, day: 30 },
      { name: 'Sam', month: 4, day: 31 },
      { name: 'Sam', month: 2, day: 29, year: 1999 },
      { name: 'Sam', month: 1, day: 1, year: 1899 },
      { name: 'Sam', month: 1, day: 1, year: new Date().getUTCFullYear() + 1 },
      { name: 'Sam', month: '1', day: 1 },
    ];
    for (const body of bad) {
      expect((await sendJson('POST', '/api/birthdays', body)).status, JSON.stringify(body)).toBe(
        400
      );
    }
    const ok = await sendJson('POST', '/api/birthdays', { name: 'Leap', month: 2, day: 29 });
    expect(ok.status).toBe(201);
    const { item } = (await ok.json()) as { item: Birthday };
    expect((await sendJson('PATCH', `/api/birthdays/${item.id}`, {})).status).toBe(400);
    expect((await sendJson('PATCH', `/api/birthdays/${item.id}`, { day: 30 })).status).toBe(400);
    expect((await sendJson('PATCH', '/api/birthdays/..%2Fx', { day: 1 })).status).toBe(400);
    expect((await sendJson('PATCH', '/api/birthdays/missing', { day: 1 })).status).toBe(404);
  });
});

describe('GET /api/birthdays/upcoming', () => {
  beforeEach(() => {
    fs.writeFileSync(
      h.birthdaysFile,
      JSON.stringify({
        items: [
          { id: 'm1', name: 'Sam Smith', month: 11, day: 20, year: 1990, createdAt: '' },
          { id: 'm2', name: 'Zoe', month: 11, day: 15, year: null, createdAt: '' },
          { id: 'm3', name: 'Later', month: 2, day: 1, year: 2000, createdAt: '' },
        ],
      })
    );
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-15T12:00:00Z'));
  });

  it('merges manual and calendar birthdays, de-duplicated and sorted', async () => {
    const getEvents = vi.spyOn(calendarService, 'getEvents').mockResolvedValue({
      events: [
        calendarEvent({ id: 'c1', title: "Sam Smith's birthday" }),
        calendarEvent({ id: 'c2', title: 'Ann’s 40th Birthday', startDate: '2026-11-17' }),
        calendarEvent({ id: 'c3', title: 'Dentist', startDate: '2026-11-16' }),
      ],
      accounts: [],
      updatedAt: '',
    });
    const res = await api('/api/birthdays/upcoming?days=30');
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      today: string;
      birthdays: Array<Record<string, unknown>>;
      fetchedAt: string;
    };
    expect(body.today).toBe('2026-11-15');
    expect(body.birthdays).toEqual([
      { id: 'm2', name: 'Zoe', date: '2026-11-15', daysUntil: 0, age: null, source: 'manual' },
      { id: 'c2', name: 'Ann', date: '2026-11-17', daysUntil: 2, age: 40, source: 'calendar' },
      { id: 'm1', name: 'Sam Smith', date: '2026-11-20', daysUntil: 5, age: 36, source: 'manual' },
    ]);
    const window = getEvents.mock.calls[0][0];
    expect(window.start).toBe(Date.parse('2026-11-15T00:00:00Z'));
    expect(window.end).toBe(Date.parse('2026-12-16T00:00:00Z'));
  });

  it('looks further ahead for manual birthdays only, and survives calendar failures', async () => {
    const getEvents = vi
      .spyOn(calendarService, 'getEvents')
      .mockRejectedValue(new Error('calendar down'));
    const res = await api('/api/birthdays/upcoming?days=90');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { birthdays: Array<{ id: string; age: number | null }> };
    expect(body.birthdays.map((b) => b.id)).toEqual(['m2', 'm1', 'm3']);
    expect(body.birthdays[2].age).toBe(27);
    expect(getEvents.mock.calls[0][0].end).toBe(Date.parse('2026-12-16T00:00:00Z'));
  });

  it('validates days', async () => {
    vi.spyOn(calendarService, 'getEvents').mockResolvedValue({
      events: [],
      accounts: [],
      updatedAt: '',
    });
    expect((await api('/api/birthdays/upcoming?days=0')).status).toBe(400);
    expect((await api('/api/birthdays/upcoming?days=367')).status).toBe(400);
    expect((await api('/api/birthdays/upcoming?days=abc')).status).toBe(400);
    const def = (await (await api('/api/birthdays/upcoming')).json()) as {
      birthdays: Array<{ id: string }>;
    };
    expect(def.birthdays.map((b) => b.id)).toEqual(['m2', 'm1']);
  });
});
