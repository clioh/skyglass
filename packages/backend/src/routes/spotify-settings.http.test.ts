/**
 * GET / PUT /api/spotify/settings over the REAL server.ts route stack.
 * The Spotify service reads its settings from a temp config.yaml, the one the
 * route writes (config/writer.ts is pointed at it). Nothing is ever spawned.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';

const h = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skyglass-spotify-settings-'));
  process.env.SKYGLASS_NO_LISTEN = '1';
  process.env.SKYGLASS_PAIRED_DEVICES_FILE = path.join(tmp, 'paired-devices.json');
  process.env.SKYGLASS_SCHEDULE_FILE = path.join(tmp, 'flight-schedule.xlsx');
  process.env.SKYGLASS_UPDATE_CONFIG_FILE = path.join(tmp, 'update-config.json');
  process.env.SKYGLASS_INTERNAL_TOKEN_FILE = path.join(tmp, 'internal-token');
  return {
    tmp,
    configFile: path.join(tmp, 'config.yaml'),
    spotifyDir: path.join(tmp, 'spotify'),
    spawned: 0,
  };
});

vi.mock('../db/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db/index.js')>()),
  getMirrorId: () => '00000000-0000-4000-8000-000000000000',
  getMirrorName: () => 'Test Mirror',
}));

vi.mock('../config/writer.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../config/writer.js')>();
  return {
    ...mod,
    createConfigBlockWriter: () => mod.createConfigBlockWriter(h.configFile, () => undefined),
  };
});

vi.mock('../services/spotify.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../services/spotify.js')>();
  const fs = await import('node:fs');
  const yaml = await import('yaml');
  const spotifyService = new mod.SpotifyService({
    readSettings: () => {
      try {
        return yaml.parse(fs.readFileSync(h.configFile, 'utf8'))?.spotify;
      } catch {
        return undefined;
      }
    },
    spotifyDir: h.spotifyDir,
    env: {},
    watchConfig: () => () => undefined,
    onProcessExit: () => undefined,
    checkBinary: () => ({ code: 0, output: '' }),
    spawn: () => {
      h.spawned++;
      throw new Error('tests never start Soloist');
    },
    runUpdate: async () => 1,
  });
  return { ...mod, spotifyService };
});

import http, { type Server } from 'http';
import type { AddressInfo } from 'net';
import fs from 'fs';
import path from 'path';

const { app } = await import('../server.js');
const { pairingService } = await import('../pairing/index.js');
const { spotifyService } = await import('../services/spotify.js');

const CONFIG = `# Mirror config (test)
airport: KSNA # home

spotify:
  enabled: false # not yet
  device_name: Hangar
`;

let server: Server;
let base: string;
let phoneToken: string;
const realFetch = globalThis.fetch;
const api = (p: string, init?: RequestInit) => realFetch(`${base}${p}`, init);
const put = (body: unknown) =>
  api('/api/spotify/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

function lanRequest(method: string, p: string, headers: Record<string, string>, body?: string) {
  const { port } = server.address() as AddressInfo;
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: p,
        headers: { Host: 'skyglass.local', 'Content-Type': 'application/json', ...headers },
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

function install(on: boolean) {
  const bin = path.join(h.spotifyDir, 'bin', 'soloist');
  if (on) {
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, '#!/bin/sh\n', { mode: 0o755 });
  } else {
    fs.rmSync(bin, { force: true });
  }
}

beforeAll(async () => {
  vi.stubGlobal('fetch', async () => {
    throw new TypeError('fetch failed (no network in tests)');
  });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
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
  fs.writeFileSync(h.configFile, CONFIG);
  install(false);
  spotifyService.reconfigure();
});

describe('/api/spotify/settings', () => {
  it('GET returns status and settings', async () => {
    const body = await (await api('/api/spotify/settings')).json();
    expect(body).toEqual({
      status: expect.objectContaining({ installed: false, enabled: false, deviceName: 'Hangar' }),
      settings: {
        enabled: false,
        deviceName: 'Hangar',
        initialVolume: 50,
        idleScreen: true,
        defaultUri: '',
      },
    });
  });

  it('PUT is partial, sanitises the name, keeps comments, writes only what changed', async () => {
    const res = await put({ deviceName: '  --Kitchen ', initialVolume: 30, idleScreen: true });
    expect(res.status).toBe(200);
    expect((await res.json()).settings).toEqual({
      enabled: false,
      deviceName: 'Kitchen',
      initialVolume: 30,
      idleScreen: true,
      defaultUri: '',
    });
    const text = fs.readFileSync(h.configFile, 'utf8');
    expect(text).toContain('# Mirror config (test)');
    expect(text).toContain('enabled: false # not yet');
    expect(text).toContain('device_name: Kitchen');
    expect(text).toContain('initial_volume: 30');
    expect(text).not.toContain('idle_screen'); // already the value in effect

    // A no-op write does not touch the file.
    const before = fs.statSync(h.configFile).mtimeMs;
    expect((await put({ deviceName: 'Kitchen' })).status).toBe(200);
    expect(fs.statSync(h.configFile).mtimeMs).toBe(before);
  });

  it('defaultUri: share links become URIs, junk is 400, empty clears', async () => {
    let res = await put({
      defaultUri: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=x',
    });
    expect((await res.json()).settings.defaultUri).toBe('spotify:playlist:37i9dQZF1DXcBWIGoYBM5M');
    expect(fs.readFileSync(h.configFile, 'utf8')).toContain(
      'default_uri: spotify:playlist:37i9dQZF1DXcBWIGoYBM5M'
    );
    for (const junk of [
      'jazz',
      'spotify:artist:0OdUWJ0sBjDrqHygGUXeCF',
      'https://evil.example/x',
    ]) {
      res = await put({ defaultUri: junk });
      expect(res.status, junk).toBe(400);
    }
    res = await put({ defaultUri: '' });
    expect((await res.json()).settings.defaultUri).toBe('');
  });

  it('validation: strict keys, name length, integer volume 0-100', async () => {
    for (const body of [
      { deviceName: '' },
      { deviceName: '---' },
      { deviceName: 'x'.repeat(65) },
      { initialVolume: 101 },
      { initialVolume: 4.5 },
      { idleScreen: 'yes' },
      { audioDevice: 'hdmi' },
    ]) {
      expect((await put(body)).status, JSON.stringify(body)).toBe(400);
    }
  });

  it('enabling while not installed is 409 not_installed; installed is fine', async () => {
    let res = await put({ enabled: true });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'not_installed' });
    install(true);
    spotifyService.reconfigure();
    res = await put({ enabled: true });
    expect(res.status).toBe(200);
    expect((await res.json()).settings.enabled).toBe(true);
  });

  it('409 not_configured before config.yaml exists', async () => {
    fs.rmSync(h.configFile);
    const res = await put({ idleScreen: false });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'not_configured' });
  });

  it('paired phones yes, unpaired LAN no', async () => {
    const body = JSON.stringify({ idleScreen: false });
    expect((await lanRequest('PUT', '/api/spotify/settings', {}, body)).status).toBe(401);
    expect((await lanRequest('GET', '/api/spotify/settings', {})).status).toBe(401);
    const phone = await lanRequest(
      'PUT',
      '/api/spotify/settings',
      { Authorization: `Bearer ${phoneToken}` },
      body
    );
    expect(phone.status).toBe(200);
    expect(JSON.parse(phone.body).settings.idleScreen).toBe(false);
  });
});
