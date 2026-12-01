/**
 * HTTP-level tests for GET /api/tides over the REAL server.ts route stack.
 *
 * Booted the same way as widgets.http.test.ts: SKYGLASS_NO_LISTEN=1, listened
 * on 127.0.0.1:0 (loopback = local kiosk, so no pairing token and no rate
 * limiting), stores redirected to a temp dir, and global fetch stubbed so
 * no real network call is ever made.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';

const h = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skyglass-tides-http-'));
  process.env.SKYGLASS_NO_LISTEN = '1';
  process.env.SKYGLASS_PAIRED_DEVICES_FILE = path.join(tmp, 'paired-devices.json');
  process.env.SKYGLASS_SCHEDULE_FILE = path.join(tmp, 'flight-schedule.xlsx');
  process.env.SKYGLASS_UPDATE_CONFIG_FILE = path.join(tmp, 'update-config.json');
  process.env.SKYGLASS_INTERNAL_TOKEN_FILE = path.join(tmp, 'internal-token');
  return {
    tmp,
    todosFile: path.join(tmp, 'todos.json'),
    photosDir: path.join(tmp, 'photos'),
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
        location: { ...c.location, timezone: 'UTC' },
      };
    },
  };
});

vi.mock('../services/todos.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../services/todos.js')>();
  class TempTodoStore extends mod.TodoStore {
    constructor() {
      super(h.todosFile);
    }
  }
  return { ...mod, TodoStore: TempTodoStore };
});

vi.mock('../services/photos.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../services/photos.js')>();
  class TempPhotoStore extends mod.PhotoStore {
    constructor() {
      super(h.photosDir);
    }
  }
  return { ...mod, PhotoStore: TempPhotoStore };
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
import type { Server } from 'http';
import type { AddressInfo } from 'net';

const { app } = await import('../server.js');
const { clearTideCaches } = await import('../services/tides.js');

const realFetch = globalThis.fetch;

type Upstream = (url: string) => Promise<Response>;
const upstream = vi.fn<Upstream>();
const upstreamUrls: string[] = [];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function routeUpstream(
  routes: Array<[string, (url: string) => Response | Promise<Response>]>
): void {
  upstream.mockImplementation(async (url) => {
    for (const [prefix, handler] of routes) if (url.startsWith(prefix)) return handler(url);
    throw new TypeError(`fetch failed (unrouted in test: ${url})`);
  });
}

const STATIONS_URL = 'https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations.json';
const DATA_URL = 'https://api.tidesandcurrents.noaa.gov/api/prod/datagetter';
const MARINE_URL = 'https://marine-api.open-meteo.com/v1/marine';

const STATIONS = {
  count: 2,
  stations: [
    { id: '9410170', name: 'SAN DIEGO (Broadway)', lat: 32.7142, lng: -117.1736, type: 'R' },
    { id: '9414290', name: 'San Francisco', lat: 37.8063, lng: -122.4659, type: 'R' },
  ],
};

/** NOAA GMT stamp for now + `hours`. */
function noaaAt(hours: number): string {
  const d = new Date(Math.floor((Date.now() + hours * 3_600_000) / 60_000) * 60_000);
  return d.toISOString().slice(0, 16).replace('T', ' ');
}

const PREDICTIONS = () => ({
  predictions: [
    { t: noaaAt(-14), v: '0.458', type: 'L' },
    { t: noaaAt(-2), v: '5.202', type: 'H' },
    { t: noaaAt(4), v: '0.711', type: 'L' },
    { t: noaaAt(10.5), v: '4.774', type: 'H' },
    { t: noaaAt(47), v: '0.9', type: 'L' },
    { t: noaaAt(55), v: '4.4', type: 'H' },
  ],
});

const MARINE = {
  current: {
    time: '2026-11-15T19:00',
    wave_height: 3.12,
    wave_direction: 250,
    wave_period: 11.04,
    swell_wave_height: 2.71,
    swell_wave_direction: 265,
    swell_wave_period: 13.2,
    sea_surface_temperature: 63.46,
  },
};

const MARINE_INLAND = {
  current: {
    time: '2026-11-15T19:00',
    wave_height: null,
    wave_direction: null,
    wave_period: null,
    swell_wave_height: null,
    swell_wave_direction: null,
    swell_wave_period: null,
    sea_surface_temperature: null,
  },
};

let server: Server;
let base: string;
const api = (p: string) => realFetch(`${base}${p}`);

beforeAll(async () => {
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    upstreamUrls.push(url);
    return upstream(url);
  });
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  clearTideCaches();
  upstream.mockReset();
  routeUpstream([]);
  upstreamUrls.length = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await new Promise<void>((r) => server.close(() => r()));
  fs.rmSync(h.tmp, { recursive: true, force: true });
});

describe('GET /api/tides', () => {
  it('returns the nearest station, upcoming tides and surf', async () => {
    let dataUrl = '';
    let marineUrl = '';
    routeUpstream([
      [STATIONS_URL, () => json(STATIONS)],
      [DATA_URL, (u) => ((dataUrl = u), json(PREDICTIONS()))],
      [MARINE_URL, (u) => ((marineUrl = u), json(MARINE))],
    ]);
    const res = await api('/api/tides?lat=32.7&lon=-117.2');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(
      ['fetchedAt', 'station', 'surf', 'tides', 'unavailable', 'units'].sort()
    );
    expect(body.station).toMatchObject({
      id: '9410170',
      name: 'SAN DIEGO (Broadway)',
      latitude: 32.7142,
      longitude: -117.1736,
    });
    expect(body.station.distanceKm).toBeLessThan(5);
    // From the tide just before now through ~48 h: drops -14 h and +55 h.
    expect(body.tides.map((t: { type: string; height: number }) => [t.type, t.height])).toEqual([
      ['high', 5.2],
      ['low', 0.71],
      ['high', 4.77],
      ['low', 0.9],
    ]);
    expect(Date.parse(body.tides[0].time)).toBeLessThan(Date.now());
    expect(body.surf).toEqual({
      waveHeight: 3.1,
      wavePeriod: 11,
      waveDirection: 250,
      swellHeight: 2.7,
      swellPeriod: 13.2,
      swellDirection: 265,
      waterTemperature: 63.5,
    });
    expect(body.unavailable).toEqual([]);
    expect(body.units).toBe('imperial');
    expect(dataUrl).toContain('station=9410170');
    expect(dataUrl).toContain('interval=hilo');
    expect(dataUrl).toContain('units=english');
    expect(dataUrl).toContain('time_zone=gmt');
    expect(marineUrl).toContain('latitude=32.70&longitude=-117.20');
    expect(marineUrl).toContain('length_unit=imperial');
    expect(marineUrl).toContain('temperature_unit=fahrenheit');
  });

  it('caches the station list, predictions and marine data', async () => {
    routeUpstream([
      [STATIONS_URL, () => json(STATIONS)],
      [DATA_URL, () => json(PREDICTIONS())],
      [MARINE_URL, () => json(MARINE)],
    ]);
    expect((await api('/api/tides?lat=32.7&lon=-117.2')).status).toBe(200);
    expect((await api('/api/tides?lat=32.7&lon=-117.2')).status).toBe(200);
    expect(upstreamUrls).toHaveLength(3);
  });

  it('uses metric units upstream', async () => {
    const urls: string[] = [];
    routeUpstream([
      [STATIONS_URL, () => json(STATIONS)],
      [DATA_URL, (u) => (urls.push(u), json(PREDICTIONS()))],
      [MARINE_URL, (u) => (urls.push(u), json(MARINE))],
    ]);
    const res = await api('/api/tides?lat=32.7&lon=-117.2&units=metric');
    expect(res.status).toBe(200);
    expect((await res.json()).units).toBe('metric');
    expect(urls.find((u) => u.startsWith(DATA_URL))).toContain('units=metric');
    expect(urls.find((u) => u.startsWith(MARINE_URL))).not.toContain('imperial');
  });

  it('honours an explicit station id', async () => {
    let dataUrl = '';
    routeUpstream([
      [STATIONS_URL, () => json(STATIONS)],
      [DATA_URL, (u) => ((dataUrl = u), json(PREDICTIONS()))],
      [MARINE_URL, () => json(MARINE)],
    ]);
    const res = await api('/api/tides?lat=32.7&lon=-117.2&station=9414290');
    const body = await res.json();
    expect(body.station.id).toBe('9414290');
    expect(body.station.name).toBe('San Francisco');
    expect(body.station.distanceKm).toBeGreaterThan(700);
    expect(dataUrl).toContain('station=9414290');
  });

  it('inland: station null, tides [], surf null, still 200', async () => {
    routeUpstream([
      [STATIONS_URL, () => json(STATIONS)],
      [MARINE_URL, () => json(MARINE_INLAND)],
    ]);
    const res = await api('/api/tides?lat=39.74&lon=-104.99');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ station: null, tides: [], surf: null, unavailable: [] });
    expect(upstreamUrls.some((u) => u.startsWith(DATA_URL))).toBe(false);
  });

  it('serves surf when NOAA fails (including an error body with HTTP 200)', async () => {
    routeUpstream([
      [STATIONS_URL, () => json(STATIONS)],
      [DATA_URL, () => json({ error: { message: 'internal NOAA detail' } })],
      [MARINE_URL, () => json(MARINE)],
    ]);
    const res = await api('/api/tides?lat=32.7&lon=-117.2');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.station).toBeNull();
    expect(body.tides).toEqual([]);
    expect(body.surf.waveHeight).toBe(3.1);
    expect(body.unavailable).toEqual(['tides']);
    expect(JSON.stringify(body)).not.toContain('internal NOAA detail');
  });

  it('serves tides when the marine API fails', async () => {
    routeUpstream([
      [STATIONS_URL, () => json(STATIONS)],
      [DATA_URL, () => json(PREDICTIONS())],
      [MARINE_URL, () => new Response('boom', { status: 500 })],
    ]);
    const res = await api('/api/tides?lat=32.7&lon=-117.2');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.station.id).toBe('9410170');
    expect(body.tides.length).toBeGreaterThan(0);
    expect(body.surf).toBeNull();
    expect(body.unavailable).toEqual(['surf']);
  });

  it('returns the upstream error when both halves fail with nothing cached', async () => {
    routeUpstream([
      [STATIONS_URL, () => new Response('secret upstream text', { status: 503 })],
      [MARINE_URL, () => new Response('secret upstream text', { status: 500 })],
    ]);
    const res = await api('/api/tides?lat=32.7&lon=-117.2');
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'Failed to fetch tides: Upstream returned 503' });
  });

  it('rejects bad query parameters with 400 and no upstream call', async () => {
    for (const q of [
      '',
      'lat=91&lon=0',
      'lat=0&lon=181',
      'lat=0',
      'lat=0&lon=0&units=kelvin',
      'lat=0&lon=0&station=abc',
      'lat=0&lon=0&station=12345678901',
      'lat=0&lon=0&station=94101%2F70',
    ]) {
      const res = await api(`/api/tides?${q}`);
      expect(res.status, q).toBe(400);
      expect((await res.json()).error, q).toBe('Invalid query parameters');
    }
    expect(upstreamUrls).toEqual([]);
  });

  it('treats an empty station as "nearest"', async () => {
    routeUpstream([
      [STATIONS_URL, () => json(STATIONS)],
      [DATA_URL, () => json(PREDICTIONS())],
      [MARINE_URL, () => json(MARINE)],
    ]);
    const res = await api('/api/tides?lat=32.7&lon=-117.2&station=');
    expect(res.status).toBe(200);
    expect((await res.json()).station.id).toBe('9410170');
  });
});
