/**
 * HTTP-level tests for /api/meals over the REAL server.ts route stack.
 *
 * - server.ts is imported with SKYGLASS_NO_LISTEN=1 and listened on 127.0.0.1:0;
 *   loopback requests count as the local kiosk (see widgets.http.test.ts).
 * - The meal plan store (and the calendar account store the timezone comes
 *   from) are redirected to a temp dir, so the repo's data/ is never touched.
 * - Broadcasts are read off WsHub.prototype.broadcast.
 * - Global fetch is stubbed to reject: these routes make no network calls.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';

const h = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skyglass-meals-http-'));
  process.env.SKYGLASS_NO_LISTEN = '1';
  process.env.SKYGLASS_PAIRED_DEVICES_FILE = path.join(tmp, 'paired-devices.json');
  process.env.SKYGLASS_SCHEDULE_FILE = path.join(tmp, 'flight-schedule.xlsx');
  process.env.SKYGLASS_UPDATE_CONFIG_FILE = path.join(tmp, 'update-config.json');
  process.env.SKYGLASS_INTERNAL_TOKEN_FILE = path.join(tmp, 'internal-token');
  return {
    tmp,
    mealsFile: path.join(tmp, 'meal-plan.json'),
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

vi.mock('../services/meal-plan.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../services/meal-plan.js')>();
  class TempMealPlanStore extends mod.MealPlanStore {
    constructor() {
      super(h.mealsFile);
    }
  }
  return { ...mod, MealPlanStore: TempMealPlanStore };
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
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { fileURLToPath } from 'url';
import { WsHub } from '../pairing/ws.js';

const broadcastSpy = vi.spyOn(WsHub.prototype, 'broadcast');
const { app } = await import('../server.js');
const { todayIn, addDays } = await import('../calendar/time.js');

const REPO_MEALS = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../data/meal-plan.json'
);
function snapshot(p: string): string {
  try {
    const s = fs.statSync(p);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return 'missing';
  }
}
const repoBefore = snapshot(REPO_MEALS);

const realFetch = globalThis.fetch;
let server: Server;
let base: string;
const api = (p: string, init?: RequestInit) => realFetch(`${base}${p}`, init);
const put = (date: string, body: unknown) =>
  api(`/api/meals/${date}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
const readFile = () =>
  JSON.parse(fs.readFileSync(h.mealsFile, 'utf-8')) as { days: Record<string, unknown> };
const mealBroadcasts = () => broadcastSpy.mock.calls.filter(([type]) => type === 'meals');
const empty = (date: string) => ({ date, breakfast: null, lunch: null, dinner: null });

let today: string;

beforeAll(async () => {
  vi.stubGlobal('fetch', async () => {
    throw new TypeError('fetch failed (no network in tests)');
  });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  fs.rmSync(h.mealsFile, { force: true });
  broadcastSpy.mockClear();
  today = todayIn('Pacific/Kiritimati');
});

afterAll(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await new Promise<void>((r) => server.close(() => r()));
  fs.rmSync(h.tmp, { recursive: true, force: true });
  expect(snapshot(REPO_MEALS)).toBe(repoBefore);
});

describe('GET /api/meals', () => {
  it('defaults to 7 days from today in the mirror timezone', async () => {
    const res = await api('/api/meals');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      from: today,
      days: Array.from({ length: 7 }, (_, i) => empty(addDays(today, i))),
    });
  });

  it('honours from and days, and validates them', async () => {
    const from = addDays(today, 30);
    expect((await put(addDays(from, 1), { dinner: 'Curry' })).status).toBe(200);
    const body = await (await api(`/api/meals?from=${from}&days=3`)).json();
    expect(body).toEqual({
      from,
      days: [empty(from), { ...empty(addDays(from, 1)), dinner: 'Curry' }, empty(addDays(from, 2))],
    });
    expect((await (await api('/api/meals?days=14')).json()).days).toHaveLength(14);
    expect((await (await api('/api/meals?days=1')).json()).days).toHaveLength(1);
    for (const q of [
      'days=0',
      'days=15',
      'days=abc',
      'days=2.5',
      'from=2026-02-30',
      'from=today',
    ]) {
      const res = await api(`/api/meals?${q}`);
      expect(res.status, q).toBe(400);
      expect((await res.json()).error).toBe('Invalid query parameters');
    }
  });
});

describe('PUT /api/meals/:date', () => {
  it('sets any subset of meals, an empty string clears one, and broadcasts', async () => {
    const tomorrow = addDays(today, 1);
    const res = await put(tomorrow, { dinner: '  Tacos  ', lunch: 'Soup' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      day: { date: tomorrow, breakfast: null, lunch: 'Soup', dinner: 'Tacos' },
    });
    expect(readFile().days).toEqual({ [tomorrow]: { lunch: 'Soup', dinner: 'Tacos' } });

    const merged = await (await put(tomorrow, { breakfast: 'Eggs' })).json();
    expect(merged.day).toEqual({
      date: tomorrow,
      breakfast: 'Eggs',
      lunch: 'Soup',
      dinner: 'Tacos',
    });

    const cleared = await (await put(tomorrow, { lunch: '' })).json();
    expect(cleared.day).toEqual({
      date: tomorrow,
      breakfast: 'Eggs',
      lunch: null,
      dinner: 'Tacos',
    });

    const list = await (await api('/api/meals?days=2')).json();
    expect(list.days[1]).toEqual(cleared.day);

    expect(mealBroadcasts()).toEqual([
      ['meals', {}],
      ['meals', {}],
      ['meals', {}],
    ]);
  });

  it('drops days more than a week old on write and refuses to write them', async () => {
    fs.writeFileSync(
      h.mealsFile,
      JSON.stringify({ days: { [addDays(today, -8)]: { dinner: 'Old' } } })
    );
    await put(addDays(today, -7), { dinner: 'Last week' });
    expect(Object.keys(readFile().days)).toEqual([addDays(today, -7)]);

    const old = await put(addDays(today, -8), { dinner: 'x' });
    expect(old.status).toBe(400);
    expect(typeof (await old.json()).error).toBe('string');
    expect(mealBroadcasts()).toHaveLength(1);
  });

  it('keeps at most 60 days and refuses a day beyond them', async () => {
    const days: Record<string, unknown> = {};
    for (let i = 0; i < 60; i++) days[addDays(today, i)] = { dinner: `D${i}` };
    fs.writeFileSync(h.mealsFile, JSON.stringify({ days }));
    const full = await put(addDays(today, 60), { dinner: 'D60' });
    expect(full.status).toBe(400);
    const keys = Object.keys(readFile().days).sort();
    expect(keys).toHaveLength(60);
    expect(keys[0]).toBe(today);
    expect(keys.at(-1)).toBe(addDays(today, 59));
  });

  it('rejects bad dates and bodies with 400 without writing', async () => {
    await put(today, { dinner: 'Keep' });
    const before = fs.readFileSync(h.mealsFile, 'utf-8');
    for (const date of ['2026-02-30', '2026-13-01', 'today', '..%2F..%2Fx', '20261115']) {
      const res = await put(date, { dinner: 'x' });
      expect(res.status, date).toBe(400);
    }
    const cases: unknown[] = [
      {},
      { dinner: 'x'.repeat(81) },
      { dinner: 42 },
      { dinner: null },
      { snack: 'Apple' },
      { dinner: 'ok', extra: true },
    ];
    for (const body of cases) {
      const res = await put(today, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await res.json()).error).toBe('Validation failed');
    }
    expect(fs.readFileSync(h.mealsFile, 'utf-8')).toBe(before);
    expect(mealBroadcasts()).toHaveLength(1);
  });
});
