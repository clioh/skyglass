/**
 * HTTP-level tests for /api/todos (several named lists) over the REAL server.ts
 * route stack.
 *
 * - server.ts is imported with SKYGLASS_NO_LISTEN=1 and listened on 127.0.0.1:0;
 *   loopback requests count as the local kiosk (see widgets.http.test.ts).
 * - The to-do store is redirected to a temp dir, so the repo's data/ is never touched.
 * - Broadcasts are read off WsHub.prototype.broadcast.
 * - Global fetch is stubbed to reject: these routes make no network calls.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';

const h = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skyglass-todos-http-'));
  process.env.SKYGLASS_NO_LISTEN = '1';
  process.env.SKYGLASS_PAIRED_DEVICES_FILE = path.join(tmp, 'paired-devices.json');
  process.env.SKYGLASS_SCHEDULE_FILE = path.join(tmp, 'flight-schedule.xlsx');
  process.env.SKYGLASS_UPDATE_CONFIG_FILE = path.join(tmp, 'update-config.json');
  process.env.SKYGLASS_INTERNAL_TOKEN_FILE = path.join(tmp, 'internal-token');
  return {
    tmp,
    todosFile: path.join(tmp, 'todos.json'),
    calendarFile: path.join(tmp, 'calendar-accounts.json'),
  };
});

vi.mock('../db/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db/index.js')>()),
  getMirrorId: () => '00000000-0000-4000-8000-000000000000',
  getMirrorName: () => 'Test Mirror',
}));

vi.mock('../services/todos.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../services/todos.js')>();
  class TempTodoStore extends mod.TodoStore {
    constructor() {
      super(h.todosFile);
    }
  }
  return { ...mod, TodoStore: TempTodoStore };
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
import { WsHub } from '../pairing/ws.js';

const broadcastSpy = vi.spyOn(WsHub.prototype, 'broadcast');
const { app } = await import('../server.js');

const REPO_TODOS = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../data/todos.json'
);
function snapshot(p: string): string {
  try {
    const s = fs.statSync(p);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return 'missing';
  }
}
const repoBefore = snapshot(REPO_TODOS);

const realFetch = globalThis.fetch;
let server: Server;
let base: string;
const api = (p: string, init?: RequestInit) => realFetch(`${base}${p}`, init);
const sendJson = (method: string, p: string, body: unknown) =>
  api(p, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
function raw(method: string, rawPath: string): Promise<{ status: number; body: string }> {
  const { port } = server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: rawPath,
        headers: { 'Content-Type': 'application/json' },
      },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      }
    );
    req.on('error', reject);
    req.end(method === 'PATCH' ? JSON.stringify({ name: 'x', done: true }) : undefined);
  });
}

interface Todo {
  id: string;
  text: string;
  done: boolean;
  createdAt: string;
  completedAt: string | null;
}
interface TodoList {
  id: string;
  name: string;
  items: Todo[];
}
const readFile = () => JSON.parse(fs.readFileSync(h.todosFile, 'utf-8')) as { lists: TodoList[] };
const todoBroadcasts = () =>
  broadcastSpy.mock.calls.filter(([type]) => type === 'todos').map(([, data]) => data);
const getLists = async () =>
  ((await (await api('/api/todos/lists')).json()) as { lists: TodoList[] }).lists;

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
  fs.rmSync(h.todosFile, { force: true });
  broadcastSpy.mockClear();
});

afterAll(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await new Promise<void>((r) => server.close(() => r()));
  fs.rmSync(h.tmp, { recursive: true, force: true });
  expect(snapshot(REPO_TODOS)).toBe(repoBefore);
});

describe('/api/todos/lists', () => {
  it('GET returns one default list when nothing is stored', async () => {
    const res = await api('/api/todos/lists');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ lists: [{ id: 'default', name: 'To-do', items: [] }] });
    expect(fs.existsSync(h.todosFile)).toBe(false);
  });

  it('GET reads an old-shape file as one "To-do" list; the first change rewrites it', async () => {
    const old = [{ id: 'a1', text: 'Preflight', done: false, createdAt: '2026-01-01T00:00:00Z' }];
    fs.writeFileSync(h.todosFile, JSON.stringify({ items: old }));
    const lists = await getLists();
    expect(lists).toEqual([
      { id: 'default', name: 'To-do', items: [{ ...old[0], completedAt: null }] },
    ]);
    expect(Object.keys(JSON.parse(fs.readFileSync(h.todosFile, 'utf-8')))).toEqual(['items']);
    expect(
      (await sendJson('PATCH', '/api/todos/lists/default/items/a1', { done: true })).status
    ).toBe(200);
    const file = readFile();
    expect(Object.keys(file)).toEqual(['lists']);
    expect(file.lists[0]).toMatchObject({ id: 'default', name: 'To-do' });
    expect(file.lists[0].items[0]).toMatchObject({ id: 'a1', done: true });
  });

  it('POST creates, PATCH renames and DELETE removes a list, broadcasting { lists }', async () => {
    const created = await sendJson('POST', '/api/todos/lists', { name: '  Groceries  ' });
    expect(created.status).toBe(201);
    const { list } = (await created.json()) as { list: TodoList };
    expect(list).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      name: 'Groceries',
      items: [],
    });
    expect(readFile().lists.map((l) => l.name)).toEqual(['To-do', 'Groceries']);
    expect(todoBroadcasts()).toEqual([{ lists: readFile().lists }]);

    const renamed = await sendJson('PATCH', `/api/todos/lists/${list.id}`, { name: 'Shopping' });
    expect(renamed.status).toBe(200);
    expect(await renamed.json()).toEqual({ list: { ...list, name: 'Shopping' } });
    expect((await getLists()).map((l) => l.name)).toEqual(['To-do', 'Shopping']);

    const del = await api('/api/todos/lists/default', { method: 'DELETE' });
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ success: true });
    expect((await getLists()).map((l) => l.id)).toEqual([list.id]);
    expect(todoBroadcasts()).toHaveLength(3);
    expect(todoBroadcasts().at(-1)).toEqual({ lists: [{ ...list, name: 'Shopping' }] });

    expect((await api('/api/todos/lists/default', { method: 'DELETE' })).status).toBe(404);
    expect((await sendJson('PATCH', '/api/todos/lists/nope', { name: 'x' })).status).toBe(404);
  });

  it('DELETE refuses the last list with 409', async () => {
    const res = await api('/api/todos/lists/default', { method: 'DELETE' });
    expect(res.status).toBe(409);
    expect(typeof (await res.json()).error).toBe('string');
    expect(await getLists()).toHaveLength(1);
    expect(todoBroadcasts()).toEqual([]);
  });

  it('POST enforces the 20 list limit with 400', async () => {
    for (let i = 1; i < 20; i++) {
      expect((await sendJson('POST', '/api/todos/lists', { name: `L${i}` })).status).toBe(201);
    }
    const res = await sendJson('POST', '/api/todos/lists', { name: 'one too many' });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/20/);
    expect(readFile().lists).toHaveLength(20);
  });

  it('validates list bodies with 400 without writing', async () => {
    await sendJson('POST', '/api/todos/lists', { name: 'Keep' });
    const before = fs.readFileSync(h.todosFile, 'utf-8');
    const cases: Array<[string, string, unknown]> = [
      ['POST', '/api/todos/lists', {}],
      ['POST', '/api/todos/lists', { name: '   ' }],
      ['POST', '/api/todos/lists', { name: 'x'.repeat(61) }],
      ['POST', '/api/todos/lists', { name: 42 }],
      ['POST', '/api/todos/lists', { name: 'ok', extra: 1 }],
      ['PATCH', '/api/todos/lists/default', {}],
      ['PATCH', '/api/todos/lists/default', { name: '' }],
    ];
    for (const [method, p, body] of cases) {
      const res = await sendJson(method, p, body);
      expect(res.status, `${method} ${JSON.stringify(body)}`).toBe(400);
      expect((await res.json()).error).toBe('Validation failed');
    }
    expect(fs.readFileSync(h.todosFile, 'utf-8')).toBe(before);
  });
});

describe('/api/todos/lists/:listId/items', () => {
  it('POST adds, PATCH updates, PUT reorders and DELETE removes items in one list', async () => {
    const { list: packing } = (await (
      await sendJson('POST', '/api/todos/lists', { name: 'Packing' })
    ).json()) as { list: TodoList };

    const created = await sendJson('POST', '/api/todos/lists/default/items', {
      text: '  Preflight the 172  ',
    });
    expect(created.status).toBe(201);
    const { item: a } = (await created.json()) as { item: Todo };
    expect(a).toMatchObject({ text: 'Preflight the 172', done: false, completedAt: null });
    expect(a.id).toMatch(/^[0-9a-f-]{36}$/);
    const { item: b } = (await (
      await sendJson('POST', '/api/todos/lists/default/items', { text: 'Renew medical' })
    ).json()) as { item: Todo };
    const { item: c } = (await (
      await sendJson('POST', `/api/todos/lists/${packing.id}/items`, { text: 'Headset' })
    ).json()) as { item: Todo };
    expect(readFile().lists.map((l) => l.items.map((t) => t.id))).toEqual([[a.id, b.id], [c.id]]);

    const patched = await sendJson('PATCH', `/api/todos/lists/default/items/${a.id}`, {
      done: true,
    });
    expect(patched.status).toBe(200);
    const { item: doneA } = (await patched.json()) as { item: Todo };
    expect(doneA.done).toBe(true);
    expect(Number.isFinite(Date.parse(doneA.completedAt ?? ''))).toBe(true);
    const renamed = await (
      await sendJson('PATCH', `/api/todos/lists/default/items/${b.id}`, { text: 'Renew 3rd class' })
    ).json();
    expect(renamed.item.text).toBe('Renew 3rd class');

    const reordered = await sendJson('PUT', '/api/todos/lists/default/items', {
      items: [
        { id: b.id, text: 'Renew 3rd class', done: false },
        { id: a.id, text: 'Preflight the 172', done: true },
        { id: 'new-item-1', text: 'Check NOTAMs', done: false },
      ],
    });
    expect(reordered.status).toBe(200);
    const { items } = (await reordered.json()) as { items: Todo[] };
    expect(items.map((t) => t.id)).toEqual([b.id, a.id, 'new-item-1']);
    expect(items[1].createdAt).toBe(a.createdAt);
    expect(items[1].completedAt).toBe(doneA.completedAt);
    const lists = await getLists();
    expect(lists[0].items).toEqual(items);
    expect(lists[1].items.map((t) => t.id)).toEqual([c.id]);

    const del = await api(`/api/todos/lists/default/items/${a.id}`, { method: 'DELETE' });
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ success: true });
    expect(readFile().lists[0].items.map((t) => t.id)).toEqual([b.id, 'new-item-1']);

    // Every change broadcast the full set of lists.
    const events = todoBroadcasts();
    expect(events).toHaveLength(8);
    expect(events.at(-1)).toEqual({ lists: readFile().lists });

    // Items belong to their list; unknown lists and items are 404.
    for (const [method, p, body] of [
      ['DELETE', `/api/todos/lists/default/items/${a.id}`, undefined],
      ['PATCH', `/api/todos/lists/${packing.id}/items/${b.id}`, { done: true }],
      ['DELETE', `/api/todos/lists/${packing.id}/items/${b.id}`, undefined],
      ['POST', '/api/todos/lists/nope/items', { text: 'x' }],
      ['PUT', '/api/todos/lists/nope/items', { items: [] }],
      ['PATCH', `/api/todos/lists/nope/items/${b.id}`, { done: true }],
    ] as Array<[string, string, unknown]>) {
      const res = body === undefined ? await api(p, { method }) : await sendJson(method, p, body);
      expect(res.status, `${method} ${p}`).toBe(404);
    }
    expect(todoBroadcasts()).toHaveLength(8);
  });

  it('validates item bodies with 400 and the validation error shape', async () => {
    await sendJson('POST', '/api/todos/lists/default/items', { text: 'Keep' });
    const id = readFile().lists[0].items[0].id;
    const before = fs.readFileSync(h.todosFile, 'utf-8');
    const cases: Array<[string, string, unknown]> = [
      ['POST', '/api/todos/lists/default/items', {}],
      ['POST', '/api/todos/lists/default/items', { text: '   ' }],
      ['POST', '/api/todos/lists/default/items', { text: 'x'.repeat(501) }],
      ['POST', '/api/todos/lists/default/items', { text: 42 }],
      ['PATCH', `/api/todos/lists/default/items/${id}`, {}],
      ['PATCH', `/api/todos/lists/default/items/${id}`, { done: 'yes' }],
      [
        'PUT',
        '/api/todos/lists/default/items',
        { items: [{ id: '../x', text: 'a', done: false }] },
      ],
      ['PUT', '/api/todos/lists/default/items', { items: 'nope' }],
    ];
    for (const [method, p, body] of cases) {
      const res = await sendJson(method, p, body);
      expect(res.status, `${method} ${JSON.stringify(body)}`).toBe(400);
      const b = await res.json();
      expect(b.error).toBe('Validation failed');
      expect(Array.isArray(b.details)).toBe(true);
    }
    expect(fs.readFileSync(h.todosFile, 'utf-8')).toBe(before);
  });

  it('enforces 200 items per list with 400', async () => {
    const items = Array.from({ length: 200 }, (_, i) => ({
      id: `t${i}`,
      text: `i${i}`,
      done: false,
    }));
    expect((await sendJson('PUT', '/api/todos/lists/default/items', { items })).status).toBe(200);
    const res = await sendJson('POST', '/api/todos/lists/default/items', { text: 'one too many' });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/200/);
    expect(readFile().lists[0].items).toHaveLength(200);
    const more = [...items, { id: 't200', text: 'x', done: false }];
    expect((await sendJson('PUT', '/api/todos/lists/default/items', { items: more })).status).toBe(
      400
    );
    // Another list still has room.
    const { list } = (await (await sendJson('POST', '/api/todos/lists', { name: 'B' })).json()) as {
      list: TodoList;
    };
    expect(
      (await sendJson('POST', `/api/todos/lists/${list.id}/items`, { text: 'ok' })).status
    ).toBe(201);
  });
});

describe('/api/todos ids', () => {
  it('rejects unsafe list and item ids with 400 on every route', async () => {
    const bad = ['..%2F..%2Fetc%2Fpasswd', 'a.b', '%2e%2e%2fx', 'x'.repeat(65)];
    for (const id of bad) {
      const routes: Array<[string, string, unknown]> = [
        ['PATCH', `/api/todos/lists/${id}`, { name: 'x' }],
        ['DELETE', `/api/todos/lists/${id}`, undefined],
        ['POST', `/api/todos/lists/${id}/items`, { text: 'x' }],
        ['PUT', `/api/todos/lists/${id}/items`, { items: [] }],
        ['PATCH', `/api/todos/lists/${id}/items/a`, { done: true }],
        ['DELETE', `/api/todos/lists/${id}/items/a`, undefined],
        ['PATCH', `/api/todos/lists/default/items/${id}`, { done: true }],
        ['DELETE', `/api/todos/lists/default/items/${id}`, undefined],
      ];
      for (const [method, p, body] of routes) {
        const res = body === undefined ? await api(p, { method }) : await sendJson(method, p, body);
        expect(res.status, `${method} ${p}`).toBe(400);
        expect(await res.json()).toEqual({ error: 'Invalid id' });
      }
    }
    for (const id of ['..', '%2e%2e', '.%2e']) {
      const del = await raw('DELETE', `/api/todos/lists/default/items/${id}`);
      expect(del.status, `raw ${id}`).toBe(400);
      expect(JSON.parse(del.body)).toEqual({ error: 'Invalid id' });
    }
    expect(fs.existsSync(h.todosFile)).toBe(false);
  });

  it('the flat item endpoints are gone', async () => {
    expect((await api('/api/todos')).status).toBe(404);
    expect((await sendJson('POST', '/api/todos', { text: 'x' })).status).toBe(404);
  });
});
