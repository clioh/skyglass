/**
 * HTTP-level tests for /api/voice over the REAL server.ts route stack.
 *
 * - server.ts is imported with SKYGLASS_NO_LISTEN=1 and listened on 127.0.0.1:0;
 *   loopback requests count as the local kiosk.
 * - The voice service singleton is replaced by one whose settings come from a
 *   temp config.yaml (the same file the settings routes write), with a temp
 *   data/voice and a fake packages/voice; it never spawns anything.
 * - config/writer.ts is pointed at that temp config.yaml.
 * - Global fetch rejects, so no test reaches the network.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';

const h = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skyglass-voice-http-'));
  process.env.SKYGLASS_NO_LISTEN = '1';
  process.env.SKYGLASS_PAIRED_DEVICES_FILE = path.join(tmp, 'paired-devices.json');
  process.env.SKYGLASS_SCHEDULE_FILE = path.join(tmp, 'flight-schedule.xlsx');
  process.env.SKYGLASS_UPDATE_CONFIG_FILE = path.join(tmp, 'update-config.json');
  process.env.SKYGLASS_INTERNAL_TOKEN_FILE = path.join(tmp, 'internal-token');
  return {
    tmp,
    configFile: path.join(tmp, 'config.yaml'),
    voiceDir: path.join(tmp, 'data-voice'),
    packageDir: path.join(tmp, 'packages-voice'),
    spawned: 0,
    installed: false,
    wakeChecks: [] as string[],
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

vi.mock('../services/voice.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../services/voice.js')>();
  const fs = await import('node:fs');
  const yaml = await import('yaml');
  const voiceService = new mod.VoiceService({
    readSettings: () => {
      try {
        return yaml.parse(fs.readFileSync(h.configFile, 'utf8'))?.voice;
      } catch {
        return undefined;
      }
    },
    packageDir: h.packageDir,
    voiceDir: h.voiceDir,
    env: {},
    watchConfig: () => () => undefined,
    onProcessExit: () => undefined,
    checkInstall: async (_python: string, o: { args?: string[] }) => {
      if (!h.installed) return { code: 1, output: '' };
      const phrase = o.args?.[0] === '--wake-word' ? o.args[1] : null;
      h.wakeChecks.push(phrase ?? '<install>');
      return phrase === 'okay okay'
        ? { code: 1, output: '{"ok":false,"error":"Use two different words."}\n' }
        : { code: 0, output: '{"ok":true}\n' };
    },
    spawn: () => {
      h.spawned++;
      throw new Error('tests never start the listener');
    },
  });
  return { ...mod, voiceService };
});

import http, { type Server } from 'http';
import type { AddressInfo } from 'net';
import fs from 'fs';
import path from 'path';

const { app } = await import('../server.js');
const { pairingService } = await import('../pairing/index.js');
const { voiceService } = await import('../services/voice.js');
const { internalHeaders } = await import('../services/internal-token.js');
const { writeApiKey } = await import('./voice.js');

const CONFIG = `# Mirror config (test)
airport: KSNA # home

# Voice
voice:
  enabled: true # on
  wake_word: hey mirror
`;
const KEY = 'sk-ant-api03-' + 'Q'.repeat(40);

let server: Server;
let base: string;
let phoneToken: string;
const logs: string[] = [];

const api = (p: string, init?: RequestInit) => fetchReal(`${base}${p}`, init);
const json = (method: string, body: unknown) => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});
const realFetch = globalThis.fetch;
const fetchReal = (url: string, init?: RequestInit) => realFetch(url, init);

/** Request with a LAN Host header, so the caller is not "local". */
function lanRequest(
  method: string,
  p: string,
  headers: Record<string, string>,
  body?: string
): Promise<{ status: number; body: string }> {
  const { port } = server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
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

function setInstalled(on: boolean) {
  h.installed = on;
  fs.mkdirSync(path.join(h.packageDir, 'venv', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(h.packageDir, 'venv', 'bin', 'python'), '#!/bin/sh\n', {
    mode: 0o755,
  });
  fs.writeFileSync(path.join(h.packageDir, 'listener.py'), '# fake\n');
}

beforeAll(async () => {
  vi.stubGlobal('fetch', async () => {
    throw new TypeError('fetch failed (no network in tests)');
  });
  const capture = (...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  };
  vi.spyOn(console, 'warn').mockImplementation(capture);
  vi.spyOn(console, 'log').mockImplementation(capture);
  vi.spyOn(console, 'error').mockImplementation(capture);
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
  fs.rmSync(h.voiceDir, { recursive: true, force: true });
  fs.rmSync(h.packageDir, { recursive: true, force: true });
  h.installed = false;
  voiceService.reconfigure();
});

describe('GET /api/voice/status', () => {
  it('reports the status shape', async () => {
    const res = await api('/api/voice/status');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      installed: false,
      enabled: true,
      state: 'off',
      wakeWord: 'hey mirror',
      transcript: null,
      reply: null,
      spotlight: null,
      problem: null,
    });
  });

  it('paired phone yes, unpaired LAN no', async () => {
    expect((await lanRequest('GET', '/api/voice/status', {})).status).toBe(401);
    expect(
      (await lanRequest('GET', '/api/voice/status', { Authorization: `Bearer ${phoneToken}` }))
        .status
    ).toBe(200);
  });
});

describe('POST /api/voice/command', () => {
  it('runs a typed command without the listener and broadcasts the exchange', async () => {
    const seen: Array<{ state: string; transcript: string | null; spotlight: unknown }> = [];
    const listener = (s: (typeof seen)[number]) => seen.push(s);
    voiceService.on('change', listener);
    try {
      const res = await api('/api/voice/command', json('POST', { text: 'show the radar' }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ reply: 'Here you go.', action: 'show_widget' });
    } finally {
      voiceService.off('change', listener);
    }
    expect(seen[0]).toMatchObject({ state: 'thinking', transcript: 'show the radar' });
    expect(seen.at(-1)).toMatchObject({ spotlight: { module: 'radar-map' } });

    const out = await (
      await api('/api/voice/command', json('POST', { text: 'never mind' }))
    ).json();
    expect(out).toEqual({ reply: 'Okay.', action: 'dismiss' });
    expect(voiceService.status().spotlight).toBeNull();

    const time = await (
      await api('/api/voice/command', json('POST', { text: 'what time is it' }))
    ).json();
    expect(time.action).toBe('time_now');
    expect(time.reply).toMatch(/^It is .+\.$/);
  });

  it('without an API key, unknown commands get the unsupported reply and a hint', async () => {
    const out = await (
      await api('/api/voice/command', json('POST', { text: 'order a pizza' }))
    ).json();
    expect(out.action).toBe('unsupported');
    expect(out.reply).toMatch(/^Sorry, I can't do that yet\. You can ask me things like/);
  });

  it('personal commands are refused while nobody is at the mirror (no presence report yet)', async () => {
    for (const text of [
      'what is on my shopping list',
      'add milk to my list',
      'what is on my calendar today',
    ]) {
      const out = await (await api('/api/voice/command', json('POST', { text }))).json();
      expect(out.reply, text).toBe('I can only do that when I can see you at the mirror.');
    }
    // Music works without anyone in view (here: Spotify is not set up).
    const music = await (
      await api('/api/voice/command', json('POST', { text: 'play spotify' }))
    ).json();
    expect(music).toEqual({
      action: 'music_play',
      reply: expect.stringMatching(/Spotify speaker/),
    });
  });

  it('internal token callers may use it', async () => {
    const res = await lanRequest(
      'POST',
      '/api/voice/command',
      internalHeaders(),
      JSON.stringify({ text: 'help' })
    );
    expect(res.status).toBe(200);
  });

  it('paired phones and LAN callers may not', async () => {
    const body = JSON.stringify({ text: 'go to sleep' });
    const phone = await lanRequest(
      'POST',
      '/api/voice/command',
      { Authorization: `Bearer ${phoneToken}` },
      body
    );
    expect(phone.status).toBe(403);
    expect((await lanRequest('POST', '/api/voice/command', {}, body)).status).toBe(401);
    // A loopback peer whose Host is a LAN name is not local either.
    expect(
      (await lanRequest('POST', '/api/voice/command', { 'X-Forwarded-For': '192.168.1.9' }, body))
        .status
    ).toBe(401);
  });

  it('validates the text', async () => {
    for (const body of [
      {},
      { text: '' },
      { text: '   ' },
      { text: 'x'.repeat(301) },
      { text: 'hi', extra: 1 },
      { text: 5 },
    ]) {
      expect(
        (await api('/api/voice/command', json('POST', body))).status,
        JSON.stringify(body)
      ).toBe(400);
    }
  });

  it('409 when voice is disabled', async () => {
    fs.writeFileSync(h.configFile, CONFIG.replace('enabled: true # on', 'enabled: false'));
    voiceService.reconfigure();
    const res = await api('/api/voice/command', json('POST', { text: 'help' }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'voice_disabled' });
  });
});

describe('/api/voice/settings', () => {
  it('GET returns status and settings', async () => {
    const res = await api('/api/voice/settings');
    expect(await res.json()).toEqual({
      status: expect.objectContaining({ enabled: true, installed: false }),
      settings: {
        enabled: true,
        wakeWord: 'hey mirror',
        requirePresence: true,
        speakReplies: true,
        hasApiKey: false,
      },
    });
  });

  it('PUT is partial, keeps other keys and comments, and answers like GET', async () => {
    const res = await api(
      '/api/voice/settings',
      json('PUT', { wakeWord: '  OK  Glass ', speakReplies: false })
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.settings).toEqual({
      enabled: true,
      wakeWord: 'ok glass',
      requirePresence: true,
      speakReplies: false,
      hasApiKey: false,
    });
    expect(body.status.wakeWord).toBe('ok glass');
    const text = fs.readFileSync(h.configFile, 'utf8');
    expect(text).toContain('# Mirror config (test)');
    expect(text).toContain('airport: KSNA # home');
    expect(text).toContain('enabled: true # on');
    expect(text).toContain('wake_word: ok glass');
    expect(text).toContain('speak_replies: false');
    expect(text).not.toContain('require_presence'); // unchanged fields are not written
  });

  it('creates the voice block when config.yaml has none', async () => {
    fs.writeFileSync(h.configFile, 'airport: KSNA # home\n');
    voiceService.reconfigure();
    const res = await api('/api/voice/settings', json('PUT', { requirePresence: false }));
    expect(res.status).toBe(200);
    expect(fs.readFileSync(h.configFile, 'utf8')).toBe(
      'airport: KSNA # home\nvoice:\n  require_presence: false\n'
    );
  });

  it('enabling: 409 not_installed unless the listener checks out', async () => {
    fs.writeFileSync(h.configFile, CONFIG.replace('enabled: true # on', 'enabled: false'));
    voiceService.reconfigure();
    let res = await api('/api/voice/settings', json('PUT', { enabled: true }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'not_installed' });
    expect(fs.readFileSync(h.configFile, 'utf8')).toContain('enabled: false');

    // Other fields may change while not installed.
    res = await api('/api/voice/settings', json('PUT', { requirePresence: false }));
    expect(res.status).toBe(200);

    setInstalled(true);
    res = await api('/api/voice/settings', json('PUT', { enabled: true }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.settings.enabled).toBe(true);
    expect(body.status.installed).toBe(true);
  });

  it('409 not_configured before setup wrote config.yaml', async () => {
    fs.rmSync(h.configFile);
    const res = await api('/api/voice/settings', json('PUT', { speakReplies: false }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'not_configured' });
    expect(fs.existsSync(h.configFile)).toBe(false);
  });

  it('validates: strict keys, wake word 2-4 words of letters, booleans', async () => {
    for (const body of [
      { wakeWord: 'mirror' },
      { wakeWord: 'hey mirror 2' },
      { wakeWord: 'one two three four five' },
      { wakeWord: `hey ${'a'.repeat(40)}` },
      { enabled: 'yes' },
      { model: 'claude-haiku-5-5' },
      { inputDevice: 'mic' },
    ]) {
      expect(
        (await api('/api/voice/settings', json('PUT', body))).status,
        JSON.stringify(body)
      ).toBe(400);
    }
  });

  it('paired phones may use it; unpaired LAN callers may not', async () => {
    const body = JSON.stringify({ speakReplies: false });
    expect((await lanRequest('PUT', '/api/voice/settings', {}, body)).status).toBe(401);
    const phone = await lanRequest(
      'PUT',
      '/api/voice/settings',
      { Authorization: `Bearer ${phoneToken}` },
      body
    );
    expect(phone.status).toBe(200);
    expect(JSON.parse(phone.body).settings.speakReplies).toBe(false);
  });
});

describe('wake phrase: the listener has the last word', () => {
  it('installed: a phrase the listener refuses is 400 with its message, and nothing is saved', async () => {
    setInstalled(true);
    await voiceService.checkInstalledNow();
    h.wakeChecks.length = 0;
    const res = await api('/api/voice/settings', json('PUT', { wakeWord: 'okay okay' }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'Validation failed',
      details: [{ field: 'wakeWord', message: 'Use two different words.' }],
    });
    expect(h.wakeChecks).toEqual(['okay okay']);
    expect(fs.readFileSync(h.configFile, 'utf8')).toContain('wake_word: hey mirror');

    const ok = await api('/api/voice/settings', json('PUT', { wakeWord: 'hello glass' }));
    expect(ok.status).toBe(200);
    expect(fs.readFileSync(h.configFile, 'utf8')).toContain('wake_word: hello glass');
  });

  it('unchanged or not installed: the pattern alone, no listener call', async () => {
    h.wakeChecks.length = 0;
    expect((await api('/api/voice/settings', json('PUT', { wakeWord: 'okay okay' }))).status).toBe(
      200
    );
    setInstalled(true);
    await voiceService.checkInstalledNow();
    h.wakeChecks.length = 0;
    // Unchanged (already saved above): no listener call, even one it would refuse.
    expect((await api('/api/voice/settings', json('PUT', { wakeWord: 'okay okay' }))).status).toBe(
      200
    );
    expect(h.wakeChecks).toEqual([]);
  });
});

describe('/api/voice/api-key', () => {
  it('a failed rename leaves no temp copy of the key; stale temps go on the next write', () => {
    fs.mkdirSync(h.voiceDir, { recursive: true });
    const file = path.join(h.voiceDir, 'api-key');
    expect(() =>
      writeApiKey(file, KEY, () => {
        throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
      })
    ).toThrow('EXDEV');
    expect(fs.readdirSync(h.voiceDir)).toEqual([]);

    fs.writeFileSync(`${file}.12345.tmp`, 'sk-ant-left-behind\n');
    writeApiKey(file, KEY);
    expect(fs.readdirSync(h.voiceDir)).toEqual(['api-key']);
  });

  it('DELETE also clears stale temp copies', async () => {
    fs.mkdirSync(h.voiceDir, { recursive: true });
    fs.writeFileSync(path.join(h.voiceDir, 'api-key.999.tmp'), 'sk-ant-left-behind\n');
    await api('/api/voice/api-key', { method: 'DELETE' });
    expect(fs.readdirSync(h.voiceDir)).toEqual([]);
  });

  it('stores the key mode 600 in a 700 dir, never returns or logs it, and DELETE removes it', async () => {
    logs.length = 0;
    const res = await lanRequest(
      'PUT',
      '/api/voice/api-key',
      { Authorization: `Bearer ${phoneToken}` },
      JSON.stringify({ key: KEY })
    );
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ hasApiKey: true });
    const file = path.join(h.voiceDir, 'api-key');
    expect(fs.readFileSync(file, 'utf8')).toBe(`${KEY}\n`);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(h.voiceDir).mode & 0o777).toBe(0o700);
    expect(voiceService.hasApiKey()).toBe(true);

    const settings = await (await api('/api/voice/settings')).text();
    expect(settings).toContain('"hasApiKey":true');
    expect(settings).not.toContain(KEY);

    const del = await api('/api/voice/api-key', { method: 'DELETE' });
    expect(await del.json()).toEqual({ hasApiKey: false });
    expect(fs.existsSync(file)).toBe(false);
    expect(voiceService.hasApiKey()).toBe(false);
    expect(logs.join('\n')).not.toContain('QQQQQQQQ');
  });

  it('rejects bad keys without echoing them', async () => {
    logs.length = 0;
    const bad = [
      { key: 'sk-proj-' + 'Z'.repeat(40) },
      { key: 'sk-ant-short' },
      { key: 'sk-ant-' + 'Z'.repeat(30) + ' with space' },
      { key: 'sk-ant-' + 'Z'.repeat(600) },
      { key: 'sk-ant-' + 'Z'.repeat(30), extra: 'ZZZZ' },
    ];
    for (const body of bad) {
      const res = await api('/api/voice/api-key', json('PUT', body));
      expect(res.status).toBe(400);
      const text = await res.text();
      expect(text).not.toContain('ZZZZ');
      expect(JSON.parse(text).error).toBe('invalid_key');
    }
    expect(fs.existsSync(path.join(h.voiceDir, 'api-key'))).toBe(false);
    expect(logs.join('\n')).not.toContain('ZZZZ');
  });

  it('a malformed JSON body is refused without quoting it', async () => {
    logs.length = 0;
    const res = await api('/api/voice/api-key', json('PUT', `{"key": "sk-ant-${'Y'.repeat(30)}`));
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: 'invalid_json' });
    expect(text).not.toContain('YYYY');
    expect(logs.join('\n')).not.toContain('YYYY');
  });

  it('unpaired LAN callers are refused', async () => {
    const res = await lanRequest('PUT', '/api/voice/api-key', {}, JSON.stringify({ key: KEY }));
    expect(res.status).toBe(401);
    expect(fs.existsSync(path.join(h.voiceDir, 'api-key'))).toBe(false);
    expect((await lanRequest('DELETE', '/api/voice/api-key', {})).status).toBe(401);
  });
});
