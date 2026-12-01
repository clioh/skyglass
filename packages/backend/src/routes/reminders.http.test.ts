/**
 * HTTP-level tests for /api/reminders over the REAL server.ts route stack.
 *
 * - server.ts is imported with SKYGLASS_NO_LISTEN=1 and listened on 127.0.0.1:0;
 *   loopback requests count as the local kiosk (see widgets.http.test.ts).
 * - The reminder store (and the calendar account store the timezone comes
 *   from) are redirected to a temp dir, so the repo's data/ is never touched.
 * - Global fetch is stubbed to reject: these routes make no network calls.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

const h = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skyglass-reminders-http-'));
  process.env.SKYGLASS_NO_LISTEN = '1';
  process.env.SKYGLASS_PAIRED_DEVICES_FILE = path.join(tmp, 'paired-devices.json');
  process.env.SKYGLASS_SCHEDULE_FILE = path.join(tmp, 'flight-schedule.xlsx');
  process.env.SKYGLASS_UPDATE_CONFIG_FILE = path.join(tmp, 'update-config.json');
  process.env.SKYGLASS_INTERNAL_TOKEN_FILE = path.join(tmp, 'internal-token');
  return {
    tmp,
    remindersFile: path.join(tmp, 'reminders.json'),
    calendarFile: path.join(tmp, 'calendar-accounts.json'),
  };
});

vi.mock('../db/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db/index.js')>()),
  getMirrorId: () => '00000000-0000-4000-8000-000000000000',
  getMirrorName: () => 'Test Mirror',
}));

vi.mock('../config/index.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../config/index.js')>();
  return {
    ...mod,
    loadConfig: () => {
      const c = mod.loadConfig();
      return {
        ...c,
        skyglass_service: 'https://svc.skyglass.test',
        location: { ...c.location, timezone: 'Pacific/Kiritimati' },
      };
    },
  };
});

vi.mock('../services/reminders.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../services/reminders.js')>();
  class TempReminderStore extends mod.ReminderStore {
    constructor() {
      super(h.remindersFile);
    }
  }
  return { ...mod, ReminderStore: TempReminderStore };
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
import http, { type Server } from 'http';
import type { AddressInfo } from 'net';
import { fileURLToPath } from 'url';

const { app } = await import('../server.js');
const { todayIn, addDays } = await import('../calendar/time.js');
const { weekdayOf } = await import('../services/reminders.js');

const REPO_REMINDERS = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../data/reminders.json'
);
function snapshot(p: string): string {
  try {
    const s = fs.statSync(p);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return 'missing';
  }
}
const repoBefore = snapshot(REPO_REMINDERS);

const realFetch = globalThis.fetch;
let server: Server;
let base: string;
const api = (p: string, init?: RequestInit) => realFetch(`${base}${p}`, init);
const sendJson = (method: string, p: string, body: unknown) =>
  api(p, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
function raw(method: string, rawPath: string): Promise<number> {
  const { port } = server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: rawPath }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.end();
  });
}

interface Reminder {
  id: string;
  text: string;
  schedule: Record<string, unknown>;
  time: string | null;
  leadDays: number;
  createdAt: string;
}
const readFile = () =>
  JSON.parse(fs.readFileSync(h.remindersFile, 'utf-8')) as { items: Reminder[] };

beforeAll(async () => {
  vi.stubGlobal('fetch', async () => {
    throw new TypeError('fetch failed (no network in tests)');
  });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await new Promise<void>((r) => server.close(() => r()));
  fs.rmSync(h.tmp, { recursive: true, force: true });
  expect(snapshot(REPO_REMINDERS)).toBe(repoBefore);
});

describe('/api/reminders', () => {
  it('creates, lists, updates and deletes reminders', async () => {
    expect(await (await api('/api/reminders')).json()).toEqual({ items: [] });

    const created = await sendJson('POST', '/api/reminders', {
      text: '  Bins out  ',
      schedule: { type: 'weekly', weekdays: [4, 1] },
      leadDays: 1,
    });
    expect(created.status).toBe(201);
    const { item: a } = (await created.json()) as { item: Reminder };
    expect(a).toMatchObject({ text: 'Bins out', time: null, leadDays: 1 });
    // Defaults: interval 1, weekdays sorted, anchor = today in the mirror timezone.
    expect(a.schedule).toEqual({
      type: 'weekly',
      weekdays: [1, 4],
      intervalWeeks: 1,
      anchor: todayIn('Pacific/Kiritimati'),
    });
    expect(readFile().items).toEqual([a]);

    const { item: b } = (await (
      await sendJson('POST', '/api/reminders', {
        text: 'Meds',
        schedule: { type: 'daily' },
        time: '08:00',
      })
    ).json()) as { item: Reminder };

    const patched = await sendJson('PATCH', `/api/reminders/${b.id}`, {
      time: null,
      schedule: { type: 'yearly', month: 2, day: 29 },
    });
    expect(patched.status).toBe(200);
    const { item: b2 } = (await patched.json()) as { item: Reminder };
    expect(b2).toMatchObject({ id: b.id, text: 'Meds', time: null, createdAt: b.createdAt });
    expect(b2.schedule).toEqual({ type: 'yearly', month: 2, day: 29 });

    const list = (await (await api('/api/reminders')).json()) as { items: Reminder[] };
    expect(list.items.map((r) => r.id)).toEqual([a.id, b.id]);

    const del = await api(`/api/reminders/${a.id}`, { method: 'DELETE' });
    expect(await del.json()).toEqual({ success: true });
    expect(readFile().items.map((r) => r.id)).toEqual([b.id]);
    expect((await api(`/api/reminders/${a.id}`, { method: 'DELETE' })).status).toBe(404);
    expect((await sendJson('PATCH', `/api/reminders/${a.id}`, { text: 'x' })).status).toBe(404);

    await api(`/api/reminders/${b.id}`, { method: 'DELETE' });
  });

  it('rejects invalid bodies and ids without writing', async () => {
    await sendJson('POST', '/api/reminders', { text: 'Keep', schedule: { type: 'daily' } });
    const before = fs.readFileSync(h.remindersFile, 'utf-8');
    const id = readFile().items[0].id;
    const cases: Array<[string, string, unknown]> = [
      ['POST', '/api/reminders', {}],
      ['POST', '/api/reminders', { text: '  ', schedule: { type: 'daily' } }],
      ['POST', '/api/reminders', { text: 'x'.repeat(201), schedule: { type: 'daily' } }],
      ['POST', '/api/reminders', { text: 'a', schedule: { type: 'hourly' } }],
      ['POST', '/api/reminders', { text: 'a', schedule: { type: 'daily', day: 1 } }],
      ['POST', '/api/reminders', { text: 'a', schedule: { type: 'weekly', weekdays: [] } }],
      ['POST', '/api/reminders', { text: 'a', schedule: { type: 'weekly', weekdays: [7] } }],
      ['POST', '/api/reminders', { text: 'a', schedule: { type: 'weekly', weekdays: [1, 1] } }],
      [
        'POST',
        '/api/reminders',
        { text: 'a', schedule: { type: 'weekly', weekdays: [1], intervalWeeks: 9 } },
      ],
      [
        'POST',
        '/api/reminders',
        { text: 'a', schedule: { type: 'weekly', weekdays: [1], anchor: '2026-02-30' } },
      ],
      ['POST', '/api/reminders', { text: 'a', schedule: { type: 'monthly', day: 32 } }],
      ['POST', '/api/reminders', { text: 'a', schedule: { type: 'monthly', day: 1.5 } }],
      ['POST', '/api/reminders', { text: 'a', schedule: { type: 'yearly', month: 13, day: 1 } }],
      ['POST', '/api/reminders', { text: 'a', schedule: { type: 'yearly', month: 4, day: 31 } }],
      ['POST', '/api/reminders', { text: 'a', schedule: { type: 'daily' }, time: '24:00' }],
      ['POST', '/api/reminders', { text: 'a', schedule: { type: 'daily' }, time: '8:00' }],
      ['POST', '/api/reminders', { text: 'a', schedule: { type: 'daily' }, leadDays: 8 }],
      ['POST', '/api/reminders', { text: 'a', schedule: { type: 'daily' }, extra: true }],
      ['PATCH', `/api/reminders/${id}`, {}],
      ['PATCH', `/api/reminders/${id}`, { leadDays: -1 }],
    ];
    for (const [method, p, body] of cases) {
      const res = await sendJson(method, p, body);
      expect(res.status, `${method} ${JSON.stringify(body)}`).toBe(400);
    }
    for (const bad of ['..%2F..%2Fsecret', 'a%20b', 'x'.repeat(65)]) {
      expect(await raw('DELETE', `/api/reminders/${bad}`), bad).toBe(400);
      expect(await raw('PATCH', `/api/reminders/${bad}`), bad).toBe(400);
    }
    expect(fs.readFileSync(h.remindersFile, 'utf-8')).toBe(before);
    await api(`/api/reminders/${id}`, { method: 'DELETE' });
  });

  it('caps the list at 100', async () => {
    const items = Array.from({ length: 100 }, (_, i) => ({
      id: `r${i}`,
      text: `R${i}`,
      schedule: { type: 'daily' },
      time: null,
      leadDays: 0,
      createdAt: new Date(0).toISOString(),
    }));
    fs.writeFileSync(h.remindersFile, JSON.stringify({ items }));
    const res = await sendJson('POST', '/api/reminders', {
      text: 'More',
      schedule: { type: 'daily' },
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/100/);
    fs.writeFileSync(h.remindersFile, JSON.stringify({ items: [] }));
  });

  it('GET /upcoming returns the next occurrence per reminder in the mirror timezone', async () => {
    const today = todayIn('Pacific/Kiritimati');
    const [, , d] = today.split('-').map(Number);
    const inThree = addDays(today, 3);
    const post = (body: unknown) => sendJson('POST', '/api/reminders', body);
    await post({ text: 'Water plants', schedule: { type: 'daily' }, time: '18:00' });
    await post({ text: 'Vitamins', schedule: { type: 'daily' } });
    await post({
      text: 'Bins out',
      schedule: { type: 'weekly', weekdays: [weekdayOf(inThree)] },
      leadDays: 1,
    });
    await post({
      text: 'Far away',
      schedule: { type: 'monthly', day: d === 1 ? 31 : d - 1 }, // ~a month out
    });

    const res = await api('/api/reminders/upcoming?days=7');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(['fetchedAt', 'today', 'upcoming']);
    expect(body.today).toBe(today);
    expect(body.upcoming.map((u: { text: string }) => u.text)).toEqual([
      'Vitamins',
      'Water plants',
      'Bins out',
    ]);
    expect(body.upcoming[2]).toEqual({
      id: expect.any(String),
      text: 'Bins out',
      date: inThree,
      time: null,
      daysUntil: 3,
      leadDays: 1,
    });

    // Default window is 7 days; days=1 is today only.
    expect((await (await api('/api/reminders/upcoming')).json()).upcoming).toHaveLength(3);
    expect((await (await api('/api/reminders/upcoming?days=1')).json()).upcoming).toHaveLength(2);
    expect((await (await api('/api/reminders/upcoming?days=60')).json()).upcoming).toHaveLength(4);

    for (const q of ['days=0', 'days=61', 'days=abc', 'days=2.5']) {
      expect((await api(`/api/reminders/upcoming?${q}`)).status, q).toBe(400);
    }
  });
});
