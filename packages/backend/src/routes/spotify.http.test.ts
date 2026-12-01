/**
 * HTTP-level tests for /api/spotify over the REAL server.ts route stack.
 *
 * - server.ts is imported with SKYGLASS_NO_LISTEN=1 and listened on 127.0.0.1:0;
 *   loopback requests count as the local kiosk (see widgets.http.test.ts).
 * - The Spotify service singleton is replaced by one with an empty data dir
 *   (no Soloist binary) that never spawns anything; Soloist WebSocket
 *   messages are fed to it directly with handleMessage().
 * - Global fetch only answers https://i.scdn.co/image/<id> (the cover proxy);
 *   anything else rejects, so no test reaches the network.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';

const h = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skyglass-spotify-http-'));
  process.env.SKYGLASS_NO_LISTEN = '1';
  process.env.SKYGLASS_PAIRED_DEVICES_FILE = path.join(tmp, 'paired-devices.json');
  process.env.SKYGLASS_SCHEDULE_FILE = path.join(tmp, 'flight-schedule.xlsx');
  process.env.SKYGLASS_UPDATE_CONFIG_FILE = path.join(tmp, 'update-config.json');
  process.env.SKYGLASS_INTERNAL_TOKEN_FILE = path.join(tmp, 'internal-token');
  return { tmp, spawned: 0 };
});

vi.mock('../db/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db/index.js')>()),
  getMirrorId: () => '00000000-0000-4000-8000-000000000000',
  getMirrorName: () => 'Test Mirror',
}));

vi.mock('../services/spotify.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../services/spotify.js')>();
  const spotifyService = new mod.SpotifyService({
    readSettings: () => ({ enabled: true, device_name: 'Test Mirror' }),
    // An empty data/spotify: no binary, so nothing is ever spawned or updated.
    spotifyDir: h.tmp,
    env: {},
    watchConfig: () => () => undefined,
    onProcessExit: () => undefined,
    spawn: () => {
      h.spawned++;
      throw new Error('tests never start Soloist');
    },
    runUpdate: async () => {
      h.spawned++;
      return 1;
    },
  });
  return { ...mod, spotifyService };
});

import http, { type Server } from 'http';
import type { AddressInfo } from 'net';
import fs from 'fs';

const { app } = await import('../server.js');
const { pairingService } = await import('../pairing/index.js');
const { spotifyService } = await import('../services/spotify.js');

const COVER = 'ab67616d0000b273' + 'c'.repeat(24);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);

const realFetch = globalThis.fetch;
let server: Server;
let base: string;
let coverFetches: string[] = [];
let phoneToken: string;

const api = (p: string, init?: RequestInit) => realFetch(`${base}${p}`, init);

function playing(cover = COVER, uri = 'spotify:track:4uLU6hMCjMI75M1A2tKUQC') {
  spotifyService.handleMessage({
    type: 'playback_state',
    status: 'playing',
    item: {
      uri,
      entity_type: 'track',
      decorations: {
        identity: { name: 'Song' },
        visual_identity: { cover: [{ url: `https://i.scdn.co/image/${cover}`, size: 'large' }] },
        parent: { entity: { decorations: { identity: { name: 'Album' } } } },
        creators: [
          { entity: { decorations: { identity: { name: 'A' } } } },
          { entity: { decorations: { identity: { name: 'B' } } } },
        ],
        playback: { duration_ms: 200000 },
      },
    },
    position: { position_ms: 4200, timestamp_ms: Date.now(), speed: 1 },
  });
}
const loggedOut = () => spotifyService.handleMessage({ type: 'auth_state', logged_in: false });

/** Request with a LAN Host header, so the caller is not "local". */
function lanRequest(
  method: string,
  p: string,
  headers: Record<string, string>,
  body?: string
): Promise<number> {
  const { port } = server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: p, headers: { Host: 'skyglass.local', ...headers } },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

beforeAll(async () => {
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith('https://i.scdn.co/image/')) {
      coverFetches.push(url);
      return new Response(new Uint8Array(JPEG), {
        status: 200,
        headers: { 'Content-Type': 'image/jpeg' },
      });
    }
    throw new TypeError('fetch failed (no network in tests)');
  });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  phoneToken = pairingService.pairForUser('Test phone', 'user-1').token;
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await new Promise<void>((r) => server.close(() => r()));
  fs.rmSync(h.tmp, { recursive: true, force: true });
  expect(h.spawned).toBe(0);
});

beforeEach(() => {
  coverFetches = [];
  loggedOut(); // clears playback at once
});

describe('GET /api/spotify/status', () => {
  it('reports not installed, with the configured name, stopped, and the new fields', async () => {
    const res = await api('/api/spotify/status');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      installed: false,
      enabled: true,
      deviceName: 'Test Mirror',
      state: 'stopped',
      track: null,
      idleScreen: true,
      problem: null,
    });
  });

  it('shows what Soloist reports', async () => {
    const before = Date.now();
    playing();
    const status = await (await api('/api/spotify/status')).json();
    expect(status).toMatchObject({
      state: 'playing',
      track: {
        title: 'Song',
        artists: ['A', 'B'],
        album: 'Album',
        coverUrl: `/api/spotify/cover/${COVER}`,
        durationMs: 200000,
        positionMs: 4200,
      },
    });
    expect(status.track.positionAt).toBeGreaterThanOrEqual(before);
    expect(status.track.positionAt).toBeLessThanOrEqual(Date.now());
  });

  it('broadcasts status changes as spotify events', () => {
    const seen: unknown[] = [];
    const listener = (s: unknown) => seen.push(s);
    spotifyService.on('change', listener);
    try {
      playing();
      spotifyService.handleMessage({ type: 'playback_changed', status: 'paused' });
    } finally {
      spotifyService.off('change', listener);
    }
    expect(seen).toHaveLength(2);
    expect(seen[1]).toMatchObject({ state: 'paused', idleScreen: true, problem: null });
  });

  it('is reachable by a paired phone but not by an unpaired LAN caller', async () => {
    expect(await lanRequest('GET', '/api/spotify/status', {})).toBe(401);
    expect(
      await lanRequest('GET', '/api/spotify/status', { Authorization: `Bearer ${phoneToken}` })
    ).toBe(200);
  });
});

describe('POST /api/spotify/event', () => {
  it('is gone', async () => {
    const res = await api('/api/spotify/event', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ PLAYER_EVENT: 'playing' }),
    });
    expect(res.status).toBe(404);
  });
});

describe('GET /api/spotify/cover/:id', () => {
  it('serves only the current cover, from i.scdn.co, and caches it', async () => {
    // Nothing playing: refused without fetching.
    expect((await api(`/api/spotify/cover/${COVER}`)).status).toBe(404);
    expect(coverFetches).toEqual([]);

    playing();

    const res = await api(`/api/spotify/cover/${COVER}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/jpeg');
    expect(res.headers.get('cache-control')).toContain('max-age=86400');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(JPEG);
    expect(coverFetches).toEqual([`https://i.scdn.co/image/${COVER}`]);

    expect((await api(`/api/spotify/cover/${COVER}`)).status).toBe(200);
    expect(coverFetches).toHaveLength(1);

    // Another (valid-looking) id is not proxied.
    expect((await api(`/api/spotify/cover/${'d'.repeat(40)}`)).status).toBe(404);
    expect(coverFetches).toHaveLength(1);

    // After the track changes, the previous (cached) cover is no longer served.
    const next = 'e'.repeat(40);
    playing(next, 'spotify:track:next');
    expect((await api(`/api/spotify/cover/${COVER}`)).status).toBe(404);
    expect((await api(`/api/spotify/cover/${next}`)).status).toBe(200);
    expect(coverFetches).toEqual([
      `https://i.scdn.co/image/${COVER}`,
      `https://i.scdn.co/image/${next}`,
    ]);
    // And once playback stops, nothing is served.
    loggedOut();
    expect((await api(`/api/spotify/cover/${next}`)).status).toBe(404);
  });

  it('rejects malformed ids', async () => {
    for (const id of ['abc', 'G'.repeat(40), `${COVER}0`, '..%2F..%2Fetc%2Fpasswd']) {
      expect((await api(`/api/spotify/cover/${id}`)).status, id).toBe(400);
    }
  });

  it('needs a trusted caller', async () => {
    expect(await lanRequest('GET', `/api/spotify/cover/${COVER}`, {})).toBe(401);
  });
});
