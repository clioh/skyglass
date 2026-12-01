/**
 * HTTP-level tests for /api/chores over the REAL server.ts route stack.
 *
 * - server.ts is imported with SKYGLASS_NO_LISTEN=1 and listened on 127.0.0.1:0;
 *   loopback requests count as the local kiosk (see widgets.http.test.ts).
 * - The chore store (and the calendar account store the timezone comes from)
 *   are redirected to a temp dir, so the repo's data/ is never touched.
 * - Mirror users come from a stubbed getAllUsers, so the database is not used
 *   for people.
 * - Global fetch is stubbed to reject: these routes make no network calls.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';

const h = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skyglass-chores-http-'));
  process.env.SKYGLASS_NO_LISTEN = '1';
  process.env.SKYGLASS_PAIRED_DEVICES_FILE = path.join(tmp, 'paired-devices.json');
  process.env.SKYGLASS_SCHEDULE_FILE = path.join(tmp, 'flight-schedule.xlsx');
  process.env.SKYGLASS_UPDATE_CONFIG_FILE = path.join(tmp, 'update-config.json');
  process.env.SKYGLASS_INTERNAL_TOKEN_FILE = path.join(tmp, 'internal-token');
  return {
    tmp,
    choresFile: path.join(tmp, 'chores.json'),
    calendarFile: path.join(tmp, 'calendar-accounts.json'),
    users: [] as Array<{ id: string; name: string }>,
    broadcasts: [] as Array<{ type: string; data: unknown }>,
  };
});

vi.mock('../db/index.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../db/index.js')>();
  return {
    ...mod,
    getMirrorId: () => '00000000-0000-4000-8000-000000000000',
    getMirrorName: () => 'Test Mirror',
    getAllUsers: () =>
      h.users.map((u) => ({
        ...u,
        preferences: '{}',
        created_at: '',
        updated_at: '',
        last_seen: null,
        claimed_at: null,
      })),
  };
});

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

vi.mock('../services/chores.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../services/chores.js')>();
  class TempChoreStore extends mod.ChoreStore {
    constructor() {
      super(h.choresFile);
    }
  }
  return { ...mod, ChoreStore: TempChoreStore };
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

const { WsHub } = await import('../pairing/ws.js');
const { app } = await import('../server.js');
const { todayIn, addDays } = await import('../calendar/time.js');
const { weekdayOf } = await import('../services/reminders.js');

const TZ = 'Pacific/Kiritimati';
const REPO_CHORES = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../data/chores.json'
);
function snapshot(p: string): string {
  try {
    const s = fs.statSync(p);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return 'missing';
  }
}
const repoBefore = snapshot(REPO_CHORES);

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

interface Chore {
  id: string;
  text: string;
  assigneeId: string | null;
  schedule: Record<string, unknown>;
  doneDates: string[];
  createdAt: string;
}
const readFile = () => JSON.parse(fs.readFileSync(h.choresFile, 'utf-8')) as { items: Chore[] };
const post = async (body: unknown) =>
  ((await (await sendJson('POST', '/api/chores', body)).json()) as { item: Chore }).item;

beforeAll(async () => {
  vi.stubGlobal('fetch', async () => {
    throw new TypeError('fetch failed (no network in tests)');
  });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(WsHub.prototype, 'broadcast').mockImplementation((type: string, data: unknown) => {
    h.broadcasts.push({ type, data });
  });
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  fs.writeFileSync(h.choresFile, JSON.stringify({ items: [] }));
  h.users.splice(0, h.users.length, { id: 'u-alex', name: 'Alex' }, { id: 'u-sam', name: 'Sam' });
  h.broadcasts.length = 0;
});

afterAll(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await new Promise<void>((r) => server.close(() => r()));
  fs.rmSync(h.tmp, { recursive: true, force: true });
  expect(snapshot(REPO_CHORES)).toBe(repoBefore);
});

describe('/api/chores', () => {
  it('creates, lists, updates and deletes chores, broadcasting each change', async () => {
    expect(await (await api('/api/chores')).json()).toEqual({ items: [] });

    const created = await sendJson('POST', '/api/chores', {
      text: '  Bins out  ',
      assigneeId: 'u-sam',
      schedule: { type: 'weekly', weekdays: [4, 1] },
    });
    expect(created.status).toBe(201);
    const { item: a } = (await created.json()) as { item: Chore };
    expect(a).toMatchObject({ text: 'Bins out', assigneeId: 'u-sam', doneDates: [] });
    expect(a.schedule).toEqual({
      type: 'weekly',
      weekdays: [1, 4],
      intervalWeeks: 1,
      anchor: todayIn(TZ),
    });
    expect(readFile().items).toEqual([a]);
    expect(h.broadcasts).toEqual([{ type: 'chores', data: { count: 1 } }]);

    const b = await post({ text: 'Dishes', schedule: { type: 'daily' } });
    expect(b.assigneeId).toBeNull();

    const patched = await sendJson('PATCH', `/api/chores/${b.id}`, {
      assigneeId: 'u-alex',
      schedule: { type: 'monthly', day: 1 },
    });
    expect(patched.status).toBe(200);
    const { item: b2 } = (await patched.json()) as { item: Chore };
    expect(b2).toMatchObject({ id: b.id, text: 'Dishes', assigneeId: 'u-alex' });
    expect(b2.schedule).toEqual({ type: 'monthly', day: 1 });

    const unassign = await sendJson('PATCH', `/api/chores/${b.id}`, { assigneeId: null });
    expect(((await unassign.json()) as { item: Chore }).item.assigneeId).toBeNull();

    const list = (await (await api('/api/chores')).json()) as { items: Chore[] };
    expect(list.items.map((c) => c.id)).toEqual([a.id, b.id]);

    const del = await api(`/api/chores/${a.id}`, { method: 'DELETE' });
    expect(await del.json()).toEqual({ success: true });
    expect(readFile().items.map((c) => c.id)).toEqual([b.id]);
    expect(h.broadcasts.at(-1)).toEqual({ type: 'chores', data: { count: 1 } });
    expect(h.broadcasts).toHaveLength(5);
    expect((await api(`/api/chores/${a.id}`, { method: 'DELETE' })).status).toBe(404);
    expect((await sendJson('PATCH', `/api/chores/${a.id}`, { text: 'x' })).status).toBe(404);
    expect(
      (await sendJson('PUT', `/api/chores/${a.id}/done`, { date: todayIn(TZ), done: true })).status
    ).toBe(404);
  });

  it('rejects invalid bodies, unknown people and bad ids without writing', async () => {
    const keep = await post({ text: 'Keep', schedule: { type: 'daily' } });
    const before = fs.readFileSync(h.choresFile, 'utf-8');
    const today = todayIn(TZ);
    const cases: Array<[string, string, unknown]> = [
      ['POST', '/api/chores', {}],
      ['POST', '/api/chores', { text: '  ', schedule: { type: 'daily' } }],
      ['POST', '/api/chores', { text: 'x'.repeat(121), schedule: { type: 'daily' } }],
      ['POST', '/api/chores', { text: 'a', schedule: { type: 'hourly' } }],
      ['POST', '/api/chores', { text: 'a', schedule: { type: 'weekly', weekdays: [] } }],
      ['POST', '/api/chores', { text: 'a', schedule: { type: 'daily' }, extra: true }],
      ['POST', '/api/chores', { text: 'a', schedule: { type: 'daily' }, assigneeId: '' }],
      ['POST', '/api/chores', { text: 'a', schedule: { type: 'daily' }, assigneeId: 'u-nobody' }],
      ['PATCH', `/api/chores/${keep.id}`, {}],
      ['PATCH', `/api/chores/${keep.id}`, { assigneeId: 'u-nobody' }],
      ['PATCH', `/api/chores/${keep.id}`, { doneDates: [today] }],
      ['PUT', `/api/chores/${keep.id}/done`, {}],
      ['PUT', `/api/chores/${keep.id}/done`, { date: today }],
      ['PUT', `/api/chores/${keep.id}/done`, { date: '2026-02-30', done: true }],
      ['PUT', `/api/chores/${keep.id}/done`, { date: today, done: 'yes' }],
      ['PUT', `/api/chores/${keep.id}/done`, { date: addDays(today, 1), done: true }],
      ['PUT', `/api/chores/${keep.id}/done`, { date: addDays(today, -60), done: true }],
    ];
    for (const [method, p, body] of cases) {
      const res = await sendJson(method, p, body);
      expect(res.status, `${method} ${p} ${JSON.stringify(body)}`).toBe(400);
    }
    for (const bad of ['..%2F..%2Fsecret', 'a%20b', 'x'.repeat(65)]) {
      expect(await raw('DELETE', `/api/chores/${bad}`), bad).toBe(400);
      expect(await raw('PATCH', `/api/chores/${bad}`), bad).toBe(400);
      expect(await raw('PUT', `/api/chores/${bad}/done`), bad).toBe(400);
    }
    expect(fs.readFileSync(h.choresFile, 'utf-8')).toBe(before);
    expect(h.broadcasts).toHaveLength(1); // the setup POST only
  });

  it('caps the list at 100', async () => {
    const items = Array.from({ length: 100 }, (_, i) => ({
      id: `c${i}`,
      text: `C${i}`,
      assigneeId: null,
      schedule: { type: 'daily' },
      doneDates: [],
      createdAt: new Date(0).toISOString(),
    }));
    fs.writeFileSync(h.choresFile, JSON.stringify({ items }));
    const res = await sendJson('POST', '/api/chores', {
      text: 'More',
      schedule: { type: 'daily' },
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/100/);
  });

  it('GET /today groups chores by person; PUT /:id/done ticks and unticks', async () => {
    const today = todayIn(TZ);
    const dishes = await post({ text: 'Dishes', assigneeId: 'u-sam', schedule: { type: 'daily' } });
    const dog = await post({ text: 'Walk dog', assigneeId: 'u-sam', schedule: { type: 'daily' } });
    const bins = await post({ text: 'Bins', schedule: { type: 'daily' } });
    await post({
      text: 'Tomorrow only',
      assigneeId: 'u-alex',
      schedule: { type: 'weekly', weekdays: [weekdayOf(addDays(today, 1))] },
    });

    const tick = await sendJson('PUT', `/api/chores/${dishes.id}/done`, {
      date: today,
      done: true,
    });
    expect(tick.status).toBe(200);
    const ticked = (await tick.json()) as { item: Chore; today: string };
    expect(ticked.item.doneDates).toEqual([today]);
    // The mirror's date key, same as GET /today.
    expect(ticked.today).toBe(today);
    expect(h.broadcasts.at(-1)).toEqual({ type: 'chores', data: { count: 4 } });

    const res = await api('/api/chores/today');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      today,
      people: [
        {
          userId: 'u-sam',
          name: 'Sam',
          chores: [
            { id: dishes.id, text: 'Dishes', done: true },
            { id: dog.id, text: 'Walk dog', done: false },
          ],
        },
        { userId: null, name: null, chores: [{ id: bins.id, text: 'Bins', done: false }] },
      ],
    });

    // Yesterday can be ticked too and does not count for today.
    await sendJson('PUT', `/api/chores/${dog.id}/done`, { date: addDays(today, -1), done: true });
    const untick = await sendJson('PUT', `/api/chores/${dishes.id}/done`, {
      date: today,
      done: false,
    });
    expect(await untick.json()).toMatchObject({ item: { doneDates: [] }, today });
    const after = (await (await api('/api/chores/today')).json()) as {
      people: Array<{ chores: Array<{ done: boolean }> }>;
    };
    expect(after.people.flatMap((p) => p.chores.map((c) => c.done))).toEqual([false, false, false]);
  });

  it('treats chores of a deleted person as unassigned', async () => {
    const mow = await post({ text: 'Mow', assigneeId: 'u-alex', schedule: { type: 'daily' } });
    h.users.splice(0, h.users.length, { id: 'u-sam', name: 'Sam' });

    const today = (await (await api('/api/chores/today')).json()) as {
      people: Array<{ userId: string | null }>;
    };
    expect(today.people).toEqual([
      { userId: null, name: null, chores: [{ id: mow.id, text: 'Mow', done: false }] },
    ]);
    const list = (await (await api('/api/chores')).json()) as { items: Chore[] };
    expect(list.items[0].assigneeId).toBeNull();
    // The stored id is left as is; only the views resolve it.
    expect(readFile().items[0].assigneeId).toBe('u-alex');
  });
});
