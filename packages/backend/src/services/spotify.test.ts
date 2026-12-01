import { EventEmitter } from 'events';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BLANK_HOLD_MS,
  COMMAND_TIMEOUT_MS,
  PLAY_MAX_MS,
  PLAY_WAIT_MS,
  STALL_MS,
  SpotifyCommandError,
  SpotifyService,
  normalizeSpotifyUri,
  coverIdFrom,
  isSoloistCommand,
  mergeItem,
  normalizeSpotifySettings,
  parseBuildDate,
  parseWsPort,
  readApiKey,
  soloistArgs,
  type ProcessOps,
  type SoloistSocket,
  type SpawnFn,
  type SpotifyChild,
  type SpotifyServiceOptions,
  type SpotifyStatus,
} from './spotify.js';
import { THINK_TIMEOUT_MS } from './voice.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import { spawn } from 'child_process';

const KEY = 'sk_test_' + 'a1b2c3d4'.repeat(4);
const DAY = 24 * 60 * 60 * 1000;

/** Real Soloist events captured on the dev Pi (queue_changed dropped, volume trimmed). */
const TRACE = fs
  .readFileSync(fileURLToPath(new URL('./soloist-trace.fixture.jsonl', import.meta.url)), 'utf8')
  .trim()
  .split('\n')
  .map((line) => {
    const space = line.indexOf(' ');
    return { at: Number(line.slice(0, space)), message: JSON.parse(line.slice(space + 1)) };
  });

const OAK_COVER = 'ab67616d0000b27332400bf5518f14e26c3fc9dc';
const MIND_COVER = 'ab67616d0000b2739f273988beebd90ea27ef287';

/** The complete playback_state for "Beneath Oak Trees" (playing) from the trace. */
function oakState(over: Record<string, unknown> = {}): Record<string, unknown> {
  const m = TRACE.find(
    (t) =>
      t.message.type === 'playback_state' &&
      t.message.status === 'playing' &&
      t.message.item.decorations.identity?.name === 'Beneath Oak Trees'
  );
  return { ...structuredClone(m!.message), ...over };
}

let nextPid = 4000;

class FakeChild extends EventEmitter implements SpotifyChild {
  readonly pid = nextPid++;
  /** Plain emitters, so output arrives synchronously in tests. */
  readonly out = new EventEmitter();
  readonly err = new EventEmitter();
  get stdout(): NodeJS.ReadableStream {
    return this.out as unknown as NodeJS.ReadableStream;
  }
  get stderr(): NodeJS.ReadableStream {
    return this.err as unknown as NodeJS.ReadableStream;
  }
  killed: NodeJS.Signals[] = [];
  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.killed.push(signal);
    return true;
  }
}

class FakeSocket extends EventEmitter implements SoloistSocket {
  terminated = false;
  constructor(readonly url: string) {
    super();
  }
  terminate(): void {
    this.terminated = true;
  }
  send(message: unknown): void {
    this.emit('message', JSON.stringify(message));
  }
}

const tmpDirs: string[] = [];
afterAll(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

function tmpDir(prefix = 'skyglass-spotify-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

interface Harness {
  service: SpotifyService;
  spawns: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv; child: FakeChild }>;
  sockets: FakeSocket[];
  settings: { current: unknown };
  checkCode: { current: number | null; output: string; calls: number };
  updates: { calls: number; result: () => Promise<number> };
  changes: SpotifyStatus[];
  configChanged: () => void;
  dir: string;
  binary: string;
  keyFile: string;
  procs: {
    groups: Map<number, Array<{ pid: number; args: string }>>;
    killed: Array<[number, NodeJS.Signals]>;
  };
  exitHooks: Array<() => void>;
  /** Write ws.port for the running child and let the poll find it. */
  connect: (port?: number) => FakeSocket;
}

function harness(opts: Partial<SpotifyServiceOptions> & { key?: boolean } = {}): Harness {
  const dir = tmpDir();
  const binary = path.join(dir, 'bin', 'soloist');
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, '#!/bin/sh\n', { mode: 0o755 });
  const keyFile = path.join(dir, 'api-key');
  if (opts.key !== false) fs.writeFileSync(keyFile, `${KEY}\n`, { mode: 0o600 });

  const spawns: Harness['spawns'] = [];
  const sockets: FakeSocket[] = [];
  const settings = { current: { enabled: true, device_name: 'Hall mirror' } as unknown };
  const checkCode = { current: 0 as number | null, output: '', calls: 0 };
  const updates = { calls: 0, result: async () => 0 };
  const procs: Harness['procs'] = { groups: new Map(), killed: [] };
  const exitHooks: Array<() => void> = [];
  let onConfig: () => void = () => undefined;
  const spawn: SpawnFn = (command, args, options) => {
    const child = new FakeChild();
    spawns.push({ command, args, env: options.env, child });
    return child;
  };
  const processOps: ProcessOps = {
    groupMembers: (pgid) => procs.groups.get(pgid) ?? [],
    kill: (pid, signal) => {
      procs.killed.push([pid, signal]);
    },
  };
  const service = new SpotifyService({
    readSettings: () => settings.current,
    spawn,
    connect: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
    spotifyDir: dir,
    env: { PATH: '/usr/bin', HOME: '/home/pi' },
    checkBinary: () => {
      checkCode.calls++;
      return { code: checkCode.current, output: checkCode.output };
    },
    runUpdate: () => {
      updates.calls++;
      return updates.result();
    },
    processOps,
    onProcessExit: (fn) => exitHooks.push(fn),
    platform: 'linux',
    uid: 1000,
    watchConfig: (fn) => {
      onConfig = fn;
      return () => {
        onConfig = () => undefined;
      };
    },
    ...opts,
  });
  const changes: SpotifyStatus[] = [];
  service.on('change', (s: SpotifyStatus) => changes.push(s));
  return {
    service,
    spawns,
    sockets,
    settings,
    checkCode,
    updates,
    changes,
    configChanged: () => onConfig(),
    dir,
    binary,
    keyFile,
    procs,
    exitHooks,
    connect: (port = 41234) => {
      fs.writeFileSync(path.join(dir, 'soloist', 'ws.port'), `${port}\n`);
      const before = sockets.length;
      vi.advanceTimersByTime(200);
      expect(sockets.length).toBe(before + 1);
      const s = sockets[sockets.length - 1];
      s.emit('open');
      return s;
    },
  };
}

function quietConsole() {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
}

describe('normalizeSpotifySettings', () => {
  it('defaults everything missing or invalid', () => {
    expect(normalizeSpotifySettings(undefined)).toEqual({
      enabled: false,
      deviceName: 'SkyGlass',
      audioDevice: '',
      initialVolume: 50,
      idleScreen: true,
      defaultUri: '',
    });
    expect(
      normalizeSpotifySettings({
        enabled: 'yes',
        device_name: '   ',
        audio_device: 7,
        initial_volume: 'loud',
        idle_screen: 'no',
      })
    ).toEqual({
      enabled: false,
      deviceName: 'SkyGlass',
      audioDevice: '',
      initialVolume: 50,
      idleScreen: true,
      defaultUri: '',
    });
  });

  it('keeps valid values, clamps the volume, and never lets a value read as a flag', () => {
    expect(
      normalizeSpotifySettings({
        enabled: true,
        device_name: ' --Kitchen ',
        audio_device: ' alsa_output.usb-Device.analog-stereo ',
        initial_volume: 140,
        idle_screen: false,
      })
    ).toEqual({
      enabled: true,
      deviceName: 'Kitchen',
      audioDevice: 'alsa_output.usb-Device.analog-stereo',
      initialVolume: 100,
      idleScreen: false,
      defaultUri: '',
    });
    expect(normalizeSpotifySettings({ initial_volume: -3 }).initialVolume).toBe(0);
  });
});

describe('soloistArgs', () => {
  it('builds the command line from the contract', () => {
    const s = normalizeSpotifySettings({ enabled: true, device_name: 'My Mirror' });
    expect(
      soloistArgs(s, { apiKey: KEY, dataDir: '/r/data/spotify/soloist', cacheDir: '/r/c' })
    ).toEqual([
      '-n',
      'My Mirror',
      '-k',
      KEY,
      '-D',
      '/r/data/spotify/soloist',
      '-C',
      '/r/c',
      '-z',
      '0',
      '-w',
      '127.0.0.1:0',
      '-i',
      '50',
    ]);
  });

  it('passes -d only when an audio device is set', () => {
    const s = normalizeSpotifySettings({ enabled: true, audio_device: 'usb-sink' });
    const args = soloistArgs(s, { apiKey: KEY, dataDir: '/d', cacheDir: '/c' });
    expect(args.slice(-2)).toEqual(['-d', 'usb-sink']);
  });
});

describe('helpers', () => {
  it('parseBuildDate reads the (YYYYMMDD) of soloist -V', () => {
    expect(parseBuildDate('soloist 1.3.10.72 build 1794787309 (20261116) (linux/aarch64)\n')).toBe(
      Date.UTC(2026, 10, 16)
    );
    expect(parseBuildDate('soloist 1.3.10.72 (linux/aarch64)')).toBeNull();
    expect(parseBuildDate('(20261340)')).toBeNull();
    expect(parseBuildDate(null)).toBeNull();
  });

  it('parseWsPort reads a port and rejects junk', () => {
    expect(parseWsPort('9090\n')).toBe(9090);
    expect(parseWsPort('127.0.0.1:41000')).toBe(41000);
    expect(parseWsPort('')).toBeNull();
    expect(parseWsPort('0')).toBeNull();
    expect(parseWsPort('70000')).toBeNull();
    expect(parseWsPort('abc')).toBeNull();
    expect(parseWsPort(null)).toBeNull();
  });

  it('readApiKey reads the first line and refuses missing or odd files', () => {
    const dir = tmpDir();
    const f = path.join(dir, 'api-key');
    expect(readApiKey(f)).toBeNull();
    fs.writeFileSync(f, `  ${KEY}  \nsecond line\n`);
    expect(readApiKey(f)).toBe(KEY);
    for (const bad of ['', '\n', 'short', '-k-looks-like-a-flag', 'has space inside it']) {
      fs.writeFileSync(f, bad);
      expect(readApiKey(f), bad).toBeNull();
    }
  });

  it('isSoloistCommand matches soloist and its crashpad helper only', () => {
    expect(isSoloistCommand('/home/pi/skyglass/data/spotify/bin/soloist -n SkyGlass')).toBe(true);
    expect(isSoloistCommand('soloist --type=crashpad-handler --database=/x')).toBe(true);
    expect(isSoloistCommand('/usr/bin/node /tmp/x/bin/soloist -n A')).toBe(true);
    expect(isSoloistCommand('/usr/sbin/sshd -D')).toBe(false);
    expect(isSoloistCommand('/usr/bin/soloist-wrapper')).toBe(false);
    expect(isSoloistCommand('bash -c soloist')).toBe(false);
    expect(isSoloistCommand(null)).toBe(false);
  });

  it('coverIdFrom takes the largest i.scdn.co cover and ignores other hosts', () => {
    const cover = (id: string, size: string, host = 'https://i.scdn.co/image/') => ({
      url: `${host}${id}`,
      size,
    });
    const a = 'a'.repeat(40);
    const b = 'b'.repeat(40);
    expect(coverIdFrom([cover(a, 'small'), cover(b, 'large')])).toBe(b);
    expect(
      coverIdFrom([cover(b, 'xlarge', 'https://evil.example/image/'), cover(a, 'small')])
    ).toBe(a);
    expect(coverIdFrom([cover('../../etc', 'large')])).toBeNull();
    expect(coverIdFrom([{ url: `http://i.scdn.co/image/${a}`, size: 'large' }])).toBeNull();
    expect(coverIdFrom('nope')).toBeNull();
    expect(coverIdFrom([])).toBeNull();
  });

  it('mergeItem keeps known fields when a later event is partial, and takes a new duration', () => {
    const full = oakState().item;
    const first = mergeItem(full, null)!;
    expect(first).toEqual({
      uri: 'spotify:track:6xqmYE5XbgqOl4LO39g5v6',
      type: 'track',
      title: 'Beneath Oak Trees',
      artists: ['Dylan Gossett'],
      album: 'No Better Time',
      coverId: OAK_COVER,
      durationMs: 237600,
    });
    const partial = {
      uri: first.uri,
      entity_type: 'track',
      decorations: { playback: { duration_ms: 238000 } },
    };
    expect(mergeItem(partial, first)).toEqual({ ...first, durationMs: 238000 });
    // A different uri starts from nothing.
    expect(mergeItem({ ...partial, uri: 'spotify:track:other' }, first)).toMatchObject({
      title: '',
      artists: [],
      coverId: null,
    });
    expect(mergeItem({ uri: '', entity_type: '', decorations: {} }, first)).toBeNull();
  });

  it('mergeItem shows an episode with its show in place of the artists', () => {
    const episode = {
      uri: 'spotify:episode:ep1',
      entity_type: 'episode',
      decorations: {
        identity: { name: 'Episode 12' },
        visual_identity: {
          cover: [{ url: `https://i.scdn.co/image/${'e'.repeat(40)}`, size: 'large' }],
        },
        parent: {
          entity: {
            uri: 'spotify:show:s1',
            entity_type: 'show',
            decorations: { identity: { name: 'Flying Podcast' } },
          },
        },
        creators: [{ entity: { decorations: { identity: { name: 'Some Publisher' } } } }],
        playback: { duration_ms: 3_600_000 },
      },
    };
    expect(mergeItem(episode, null)).toMatchObject({
      title: 'Episode 12',
      artists: ['Flying Podcast'],
      album: '',
      durationMs: 3_600_000,
      coverId: 'e'.repeat(40),
    });
  });
});

describe('SpotifyService events from the real trace', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: TRACE[0].at });
    quietConsole();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** Feed the trace up to (and including) the line where `until` is true, in real time. */
  function replay(h: Harness, until: (m: Record<string, unknown>) => boolean = () => false) {
    for (const { at, message } of TRACE) {
      if (at > Date.now()) vi.advanceTimersByTime(at - Date.now());
      h.service.handleMessage(message);
      if (until(message)) return;
    }
  }

  it('maps the whole trace to the status model', () => {
    const h = harness();
    replay(h);
    expect(h.service.status()).toEqual({
      installed: true,
      enabled: true,
      deviceName: 'Hall mirror',
      state: 'playing',
      track: {
        title: 'You Would Have to Lose Your Mind',
        artists: expect.any(Array),
        album: expect.any(String),
        coverUrl: `/api/spotify/cover/${MIND_COVER}`,
        durationMs: 381640,
        positionMs: 4,
        positionAt: 1794797537817,
      },
      idleScreen: true,
      problem: null,
    });
    expect(h.service.currentCoverId()).toBe(MIND_COVER);
  });

  it('shows the first track complete, then pause and resume with their positions', () => {
    const h = harness();
    replay(h, (m) => m.type === 'position_sync' && (m as any).position.position_ms === 3465);
    expect(h.service.status()).toMatchObject({
      state: 'playing',
      track: {
        title: 'Beneath Oak Trees',
        artists: ['Dylan Gossett'],
        album: 'No Better Time',
        coverUrl: `/api/spotify/cover/${OAK_COVER}`,
        durationMs: 237600,
        positionMs: 3465,
        positionAt: 1794797488856,
      },
    });
    replay(h, (m) => m.type === 'position_sync' && (m as any).position.position_ms === 27981);
    expect(h.service.status()).toMatchObject({
      state: 'paused',
      track: { title: 'Beneath Oak Trees', positionMs: 27981, positionAt: 1794797513367 },
    });
  });

  it('never broadcasts the partial first event, the empty uri or the brief idle', () => {
    const h = harness();
    replay(h);
    const states = h.changes.map((c) => c.state).filter((s, i, a) => s !== a[i - 1]);
    expect(states).toEqual(['stopped', 'playing', 'paused', 'playing']);
    for (const c of h.changes) {
      if (c.state !== 'stopped') expect(c.track?.title).toBeTruthy();
    }
    const titles = h.changes
      .map((c) => c.track?.title)
      .filter((t, i, a) => i === 0 || t !== a[i - 1]);
    expect(titles).toEqual([undefined, 'Beneath Oak Trees', 'You Would Have to Lose Your Mind']);
  });

  it('keeps the shown track through a short blank, and blanks after BLANK_HOLD_MS', () => {
    const h = harness();
    h.service.handleMessage(oakState());
    expect(h.service.status().track?.title).toBe('Beneath Oak Trees');

    // Between contexts: idle with an empty item, then playing with an empty uri.
    h.service.handleMessage({ type: 'playback_changed', status: 'idle' });
    h.service.handleMessage({
      type: 'playback_state',
      status: 'idle',
      item: { uri: '', entity_type: '', decorations: {} },
    });
    vi.advanceTimersByTime(BLANK_HOLD_MS - 1);
    expect(h.service.status()).toMatchObject({
      state: 'playing',
      track: { title: 'Beneath Oak Trees' },
    });
    vi.advanceTimersByTime(1);
    expect(h.service.status()).toMatchObject({ state: 'stopped', track: null });
    expect(h.service.currentCoverId()).toBeNull();
  });

  it('keeps the old track while a new one is partial, then shows the new one', () => {
    const h = harness();
    h.service.handleMessage(oakState());
    h.service.handleMessage({
      type: 'track_changed',
      item: {
        uri: 'spotify:track:next',
        entity_type: 'track',
        decorations: { playback: { duration_ms: 1000 } },
      },
    });
    expect(h.service.status().track?.title).toBe('Beneath Oak Trees');
    const next = oakState().item as any;
    next.uri = 'spotify:track:next';
    next.decorations.identity.name = 'Next';
    h.service.handleMessage({ type: 'track_changed', item: next });
    expect(h.service.status().track).toMatchObject({
      title: 'Next',
      positionMs: 0,
      positionAt: Date.now(),
    });
  });

  it('a nameless item that stays is shown as playing without a track', () => {
    const h = harness();
    h.service.handleMessage({
      type: 'playback_state',
      status: 'playing',
      item: { uri: 'spotify:ad:1', entity_type: 'ad', decorations: {} },
    });
    expect(h.service.status().state).toBe('stopped');
    vi.advanceTimersByTime(BLANK_HOLD_MS);
    expect(h.service.status()).toMatchObject({ state: 'playing', track: null });
  });

  it('re-anchors the position on pause and resume', () => {
    const h = harness();
    const start = Date.now();
    h.service.handleMessage(
      oakState({ position: { position_ms: 10_000, timestamp_ms: start, speed: 1 } })
    );
    vi.advanceTimersByTime(7_000);
    h.service.handleMessage({ type: 'playback_changed', status: 'paused' });
    expect(h.service.status()).toMatchObject({
      state: 'paused',
      track: { positionMs: 17_000, positionAt: start + 7_000 },
    });
    // Paused: the position does not run.
    vi.advanceTimersByTime(60_000);
    h.service.handleMessage({ type: 'playback_changed', status: 'playing' });
    expect(h.service.status()).toMatchObject({
      state: 'playing',
      track: { positionMs: 17_000, positionAt: start + 67_000 },
    });
    // Buffering (speed 0) does not advance it either; playing again resumes from there.
    vi.advanceTimersByTime(3_000);
    h.service.handleMessage({ type: 'playback_changed', status: 'buffering' });
    expect(h.service.status().track).toMatchObject({ positionMs: 20_000 });
    vi.advanceTimersByTime(4_000);
    h.service.handleMessage({ type: 'playback_changed', status: 'playing' });
    expect(h.service.status().track).toMatchObject({
      positionMs: 20_000,
      positionAt: start + 74_000,
    });
    // Never past the duration.
    vi.advanceTimersByTime(DAY / 2);
    h.service.handleMessage({ type: 'playback_changed', status: 'paused' });
    expect(h.service.status().track?.positionMs).toBe(237_600);
  });

  it('keeps the display on only for a showable, moving track', () => {
    const h = harness();
    const flips: boolean[] = [];
    h.service.on('display', (on: boolean) => flips.push(on));
    h.service.handleMessage(oakState());
    expect(h.service.keepsDisplayOn()).toBe(true);
    h.service.handleMessage({ type: 'playback_changed', status: 'paused' });
    expect(h.service.keepsDisplayOn()).toBe(false);
    h.service.handleMessage({ type: 'playback_changed', status: 'playing' });

    // Stuck buffering with speed 0: bounded.
    h.service.handleMessage({ type: 'playback_changed', status: 'buffering' });
    h.service.handleMessage({
      type: 'position_sync',
      position: { position_ms: 5, timestamp_ms: Date.now(), speed: 0 },
    });
    vi.advanceTimersByTime(STALL_MS - 1);
    expect(h.service.keepsDisplayOn()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(h.service.keepsDisplayOn()).toBe(false);
    h.service.handleMessage({
      type: 'position_sync',
      position: { position_ms: 5, timestamp_ms: Date.now(), speed: 1 },
    });
    expect(h.service.keepsDisplayOn()).toBe(true);
    expect(flips).toEqual([true, false, true, false, true]);

    // Playing a nameless item (track null): not kept on.
    const n = harness();
    n.service.handleMessage({
      type: 'playback_state',
      status: 'playing',
      item: { uri: 'spotify:ad:1', entity_type: 'ad', decorations: {} },
      position: { position_ms: 0, timestamp_ms: Date.now(), speed: 1 },
    });
    vi.advanceTimersByTime(BLANK_HOLD_MS);
    expect(n.service.status()).toMatchObject({ state: 'playing', track: null });
    expect(n.service.keepsDisplayOn()).toBe(false);

    // idle_screen off: never.
    const off = harness();
    off.settings.current = { enabled: true, idle_screen: false };
    off.service.reconfigure();
    off.service.handleMessage(oakState());
    expect(off.service.keepsDisplayOn()).toBe(false);
  });

  it('a logout clears playback at once', () => {
    const h = harness();
    h.service.handleMessage(oakState());
    h.service.handleMessage({ type: 'auth_state', logged_in: false, is_active: false });
    expect(h.service.status()).toMatchObject({ state: 'stopped', track: null });
  });

  it('ignores unknown, malformed and irrelevant messages', () => {
    const h = harness();
    h.service.handleMessage(oakState());
    const before = JSON.stringify(h.service.status());
    for (const m of [
      null,
      'text',
      [],
      { type: 'volume_changed', volume: 3 },
      { type: 'device_changed', is_active: true },
      { type: 'queue_changed', previous: [], upcoming: [] },
      { type: 'playback_changed', status: 'exploded' },
      { type: 'position_sync', position: { position_ms: -5 } },
      { type: 'position_sync', position: { position_ms: 'abc' } },
      { type: 'track_changed', item: 'x' },
      { type: 'error', message: 'boom' },
    ]) {
      h.service.handleMessage(m);
    }
    expect(JSON.stringify(h.service.status())).toBe(before);
  });

  it('idleScreen follows the config, and is false while disabled', () => {
    const h = harness();
    h.settings.current = { enabled: true, idle_screen: false };
    h.service.reconfigure();
    expect(h.service.status().idleScreen).toBe(false);
    h.settings.current = { enabled: false, idle_screen: true };
    h.service.reconfigure();
    expect(h.service.status().idleScreen).toBe(false);
  });
});

describe('SpotifyService process', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    quietConsole();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('spawns soloist from data/spotify with the key, data/cache dirs and XDG_RUNTIME_DIR', () => {
    const h = harness();
    h.service.start();
    expect(h.spawns).toHaveLength(1);
    const { command, args, env } = h.spawns[0];
    expect(command).toBe(h.binary);
    expect(args).toEqual(
      soloistArgs(normalizeSpotifySettings(h.settings.current), {
        apiKey: KEY,
        dataDir: path.join(h.dir, 'soloist'),
        cacheDir: path.join(h.dir, 'cache'),
      })
    );
    expect(env).toEqual({ PATH: '/usr/bin', HOME: '/home/pi', XDG_RUNTIME_DIR: '/run/user/1000' });
    expect(fs.statSync(path.join(h.dir, 'cache')).isDirectory()).toBe(true);
    expect(h.service.status()).toMatchObject({ installed: true, problem: null, state: 'stopped' });
  });

  it('keeps an existing XDG_RUNTIME_DIR and sets none off Linux', () => {
    const a = harness({ env: { XDG_RUNTIME_DIR: '/custom' } });
    a.service.start();
    expect(a.spawns[0].env.XDG_RUNTIME_DIR).toBe('/custom');
    const b = harness({ platform: 'darwin' });
    b.service.start();
    expect(b.spawns[0].env.XDG_RUNTIME_DIR).toBeUndefined();
  });

  it('uses SKYGLASS_SOLOIST_BIN when set', () => {
    const other = path.join(tmpDir(), 'soloist');
    fs.writeFileSync(other, '#!/bin/sh\n', { mode: 0o755 });
    const h = harness({ env: { SKYGLASS_SOLOIST_BIN: other } });
    h.service.start();
    expect(h.spawns[0].command).toBe(other);
  });

  it('never logs the key or the command line', () => {
    const logs: string[] = [];
    for (const level of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation((...a: unknown[]) => {
        logs.push(a.map(String).join(' '));
      });
    }
    const h = harness();
    h.service.start();
    h.spawns[0].child.err.emit('data', Buffer.from(`error: bad key ${KEY}\n`));
    h.spawns[0].child.out.emit('data', 'ready, device_name=Hall mirror\n');
    h.spawns[0].child.emit('error', new Error(`spawn ${h.binary} -k ${KEY} EACCES`));
    const t = harness({
      spawn: () => {
        throw new Error(`spawn soloist -k ${KEY} ENOENT`);
      },
    });
    t.service.start();
    expect(logs.join('\n')).toContain('ready, device_name=Hall mirror');
    expect(logs.join('\n')).toContain('bad key ***');
    expect(logs.join('\n')).not.toContain(KEY);
  });

  it('reports the problems: no key, failed binary, missing binary, disabled', () => {
    const noKey = harness({ key: false });
    noKey.service.start();
    expect(noKey.spawns).toHaveLength(0);
    expect(noKey.service.status()).toMatchObject({ installed: true, problem: 'no_key' });

    // The key arrives (installer), then the backend is restarted or the config reloads.
    fs.writeFileSync(noKey.keyFile, KEY);
    noKey.configChanged();
    expect(noKey.spawns).toHaveLength(1);
    expect(noKey.service.status().problem).toBeNull();

    const broken = harness();
    broken.checkCode.current = 1; // e.g. glibc too old
    broken.service.start();
    broken.configChanged();
    expect(broken.spawns).toHaveLength(0);
    expect(broken.checkCode.calls).toBe(1);
    expect(broken.service.status()).toMatchObject({ installed: false, problem: 'failed' });

    const missing = harness();
    fs.rmSync(missing.binary);
    missing.service.start();
    expect(missing.spawns).toHaveLength(0);
    expect(missing.service.status()).toMatchObject({ installed: false, problem: null });

    const off = harness({ key: false });
    off.settings.current = { enabled: false };
    off.service.start();
    expect(off.spawns).toHaveLength(0);
    expect(off.service.status()).toMatchObject({
      enabled: false,
      problem: null,
      idleScreen: false,
    });
  });

  it('reads ws.port after spawning, follows the socket, and reports login_needed', () => {
    const h = harness();
    // A stale port from an earlier run is removed before spawning.
    fs.mkdirSync(path.join(h.dir, 'soloist'), { recursive: true });
    fs.writeFileSync(path.join(h.dir, 'soloist', 'ws.port'), '1111\n');
    h.service.start();
    vi.advanceTimersByTime(1000);
    expect(h.sockets).toHaveLength(0);

    const ws = h.connect(41234);
    expect(ws.url).toBe('ws://127.0.0.1:41234');
    ws.send({ type: 'auth_state', logged_in: false, is_active: false, device_name: 'Hall mirror' });
    expect(h.service.status().problem).toBe('login_needed');
    ws.send({ type: 'auth_state', logged_in: true, is_active: false, device_name: 'Hall mirror' });
    ws.send(oakState());
    expect(h.service.status()).toMatchObject({ problem: null, state: 'playing' });
    // queue_changed frames are skipped before parsing; junk frames are ignored.
    ws.emit('message', '{"type":"queue_changed","previous":[],"upcoming":[');
    ws.emit('message', 'not json');
    expect(h.service.status().state).toBe('playing');
  });

  it('reconnects when the socket drops while Soloist lives, without blanking a quick reconnect', () => {
    const h = harness();
    h.service.start();
    const ws = h.connect();
    ws.send(oakState());
    ws.emit('close');
    expect(h.service.status().state).toBe('playing'); // held
    vi.advanceTimersByTime(500);
    expect(h.sockets).toHaveLength(2);
    h.sockets[1].emit('open');
    h.sockets[1].send(oakState());
    vi.advanceTimersByTime(BLANK_HOLD_MS);
    expect(h.service.status().state).toBe('playing');

    // Down for good: blank after the hold, retries back off.
    h.sockets[1].emit('close');
    vi.advanceTimersByTime(BLANK_HOLD_MS);
    expect(h.service.status()).toMatchObject({ state: 'stopped', track: null });
    h.sockets[2].emit('close');
    vi.advanceTimersByTime(999);
    expect(h.sockets).toHaveLength(3);
    vi.advanceTimersByTime(1);
    expect(h.sockets).toHaveLength(4);

    // No reconnect once the process is gone.
    h.spawns[0].child.emit('exit', 1, null);
    expect(h.sockets[3].terminated).toBe(true);
    h.sockets[3].emit('close');
    vi.advanceTimersByTime(1000);
    expect(h.sockets).toHaveLength(4);
  });

  it('backs off polling for ws.port when Soloist never writes it', () => {
    const h = harness();
    const read = vi.spyOn(fs, 'readFileSync');
    h.service.start();
    vi.advanceTimersByTime(DAY);
    const polls = read.mock.calls.filter((c) => String(c[0]).endsWith('ws.port')).length;
    // 50 fast tries in the first 10 s, then doubling to one a minute.
    expect(polls).toBeGreaterThan(50);
    expect(polls).toBeLessThan(50 + 1500);
    expect(h.sockets).toHaveLength(0);
    // Still found when it finally appears.
    fs.writeFileSync(path.join(h.dir, 'soloist', 'ws.port'), '40000\n');
    vi.advanceTimersByTime(60_000);
    expect(h.sockets).toHaveLength(1);
  });

  it('restarts with backoff, reports failed while crash-looping, resets after a healthy run', () => {
    const h = harness();
    h.service.start();
    const ws = h.connect();
    ws.send(oakState());

    h.spawns[0].child.emit('exit', 1, null);
    // Playback is gone with the process, at once.
    expect(h.service.status()).toMatchObject({ state: 'stopped', track: null, problem: null });
    vi.advanceTimersByTime(1999);
    expect(h.spawns).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(h.spawns).toHaveLength(2);

    h.spawns[1].child.emit('exit', 1, null);
    expect(h.service.status().problem).toBe('failed');
    vi.advanceTimersByTime(3999);
    expect(h.spawns).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(h.spawns).toHaveLength(3);
    expect(h.service.status().problem).toBe('failed'); // until its socket is up

    // An 'error' and an 'exit' from the same child count once.
    h.spawns[2].child.emit('error', new Error('boom'));
    h.spawns[2].child.emit('exit', null, 'SIGKILL');
    vi.advanceTimersByTime(8000);
    expect(h.spawns).toHaveLength(4);
    h.connect();
    expect(h.service.status().problem).toBeNull();

    // Ran for a minute: the next failure waits the base delay again.
    vi.advanceTimersByTime(60_000);
    h.spawns[3].child.emit('exit', 0, null);
    vi.advanceTimersByTime(2000);
    expect(h.spawns).toHaveLength(5);
  });

  it('signals the whole process group and SIGKILLs what is left after an exit', () => {
    const h = harness();
    h.service.start();
    const { child } = h.spawns[0];
    h.service.stop();
    expect(h.procs.killed).toEqual([[-child.pid, 'SIGTERM']]);
    vi.advanceTimersByTime(3000);
    expect(h.procs.killed).toEqual([
      [-child.pid, 'SIGTERM'],
      [-child.pid, 'SIGKILL'],
    ]);
    child.emit('exit', null, 'SIGKILL');
    expect(h.procs.killed.at(-1)).toEqual([-child.pid, 'SIGKILL']);
    vi.advanceTimersByTime(120_000);
    expect(h.spawns).toHaveLength(1);
    h.configChanged();
    expect(h.spawns).toHaveLength(1);
  });

  it('falls back to child.kill when the group cannot be signalled', () => {
    const h = harness({
      processOps: {
        groupMembers: () => [],
        kill: () => {
          throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        },
      },
    });
    h.service.start();
    h.service.stop();
    expect(h.spawns[0].child.killed).toEqual(['SIGTERM']);
  });

  it('on a new command line, starts the new Soloist only after the old one exits', () => {
    const h = harness();
    h.service.start();
    h.configChanged(); // same command line: nothing
    expect(h.spawns).toHaveLength(1);

    h.settings.current = { enabled: true, device_name: 'Bedroom' };
    h.configChanged();
    expect(h.procs.killed).toEqual([[-h.spawns[0].child.pid, 'SIGTERM']]);
    expect(h.spawns).toHaveLength(1); // a second instance on the data dir would exit 1
    h.spawns[0].child.emit('exit', null, 'SIGTERM');
    expect(h.spawns).toHaveLength(2);
    expect(h.spawns[1].args[h.spawns[1].args.indexOf('-n') + 1]).toBe('Bedroom');
    vi.advanceTimersByTime(120_000);
    expect(h.spawns).toHaveLength(2);

    // idle_screen does not touch the command line, but is broadcast.
    h.changes.length = 0;
    h.settings.current = { enabled: true, device_name: 'Bedroom', idle_screen: false };
    h.configChanged();
    expect(h.spawns).toHaveLength(2);
    expect(h.changes.map((c) => c.idleScreen)).toEqual([false]);

    h.settings.current = { enabled: false };
    h.configChanged();
    expect(h.procs.killed.at(-1)).toEqual([-h.spawns[1].child.pid, 'SIGTERM']);
    expect(h.service.status().enabled).toBe(false);
  });

  it('keeps the backoff when the config is rewritten with the same command line', () => {
    const h = harness();
    h.service.start();
    h.spawns[0].child.emit('exit', 1, null); // restart pending in 2 s
    vi.advanceTimersByTime(2000);
    h.spawns[1].child.emit('exit', 1, null); // restart pending in 4 s
    vi.advanceTimersByTime(1000);
    h.configChanged();
    expect(h.spawns).toHaveLength(2);
    vi.advanceTimersByTime(2999);
    expect(h.spawns).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(h.spawns).toHaveLength(3);
  });

  it('retries when spawn itself throws, and stops retrying once uninstalled', () => {
    let calls = 0;
    const h = harness({
      spawn: () => {
        calls++;
        throw new Error('EACCES');
      },
    });
    h.service.start();
    expect(calls).toBe(1);
    vi.advanceTimersByTime(2000);
    expect(calls).toBe(2);
    fs.rmSync(h.binary);
    vi.advanceTimersByTime(120_000);
    expect(calls).toBe(2);
    expect(h.service.status().installed).toBe(false);
    expect(fs.existsSync(path.join(h.dir, 'soloist.pid'))).toBe(false);
  });

  it('shutdown() resolves when Soloist exits, or SIGKILLs the group after the grace period', async () => {
    const h = harness();
    h.service.start();
    const p = h.service.shutdown();
    h.spawns[0].child.emit('exit', 0, null);
    await p;
    expect(h.procs.killed[0]).toEqual([-h.spawns[0].child.pid, 'SIGTERM']);

    const k = harness();
    k.service.start();
    let done = false;
    const q = k.service.shutdown(1000).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await q;
    expect(k.procs.killed.at(-1)).toEqual([-k.spawns[0].child.pid, 'SIGKILL']);

    const none = harness();
    none.settings.current = { enabled: false };
    none.service.start();
    await none.service.shutdown();
    expect(none.spawns).toHaveLength(0);
  });
});

describe('leftover Soloist after a hard kill', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    quietConsole();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const leftover = (h: Harness, leader: boolean, args?: string) => {
    fs.writeFileSync(path.join(h.dir, 'soloist.pid'), '31337\n');
    const members = [{ pid: 31338, args: `${h.binary} --type=crashpad-handler` }];
    if (leader) {
      members.unshift({
        pid: 31337,
        args: args ?? `${h.binary} -n SkyGlass -k x -D ${path.join(h.dir, 'soloist')} -z 0`,
      });
    }
    h.procs.groups.set(31337, members);
  };

  it('writes the pid file on spawn and removes it when the child exits', () => {
    const h = harness();
    h.service.start();
    const pidFile = path.join(h.dir, 'soloist.pid');
    expect(fs.readFileSync(pidFile, 'utf8').trim()).toBe(String(h.spawns[0].child.pid));
    h.spawns[0].child.emit('exit', 1, null);
    expect(fs.existsSync(pidFile)).toBe(false);
  });

  it('kills the leftover group (Soloist and its crashpad helper) before spawning', () => {
    const h = harness();
    leftover(h, true);
    h.service.start();
    expect(h.procs.killed[0]).toEqual([-31337, 'SIGKILL']);
    expect(h.spawns).toHaveLength(1);
  });

  it.each([
    ['Spotify is disabled', { enabled: false }, true, 0],
    ['the key is missing', { enabled: true }, false, 0],
    ['the build is expired', { enabled: true }, true, 10],
  ])('reaps a leftover at start even when %s', (_label, settings, key, code) => {
    const h = harness({ key });
    h.settings.current = settings;
    h.checkCode.current = code;
    h.updates.result = () => new Promise(() => undefined);
    leftover(h, true);
    h.service.start();
    expect(h.spawns).toHaveLength(0);
    expect(h.procs.killed).toEqual([[-31337, 'SIGKILL']]);
    expect(fs.existsSync(path.join(h.dir, 'soloist.pid'))).toBe(false);
  });

  it('kills a crashpad helper whose Soloist is already gone', () => {
    const h = harness();
    leftover(h, false);
    h.service.start();
    expect(h.procs.killed[0]).toEqual([-31337, 'SIGKILL']);
  });

  it.each([
    ['a reused pid running something else', '/usr/sbin/sshd -D'],
    ['a Soloist on another data dir', '/opt/soloist -D /var/lib/other'],
  ])('never kills %s', (_label, args) => {
    const h = harness();
    fs.writeFileSync(path.join(h.dir, 'soloist.pid'), '31337\n');
    h.procs.groups.set(31337, [{ pid: 31337, args }]);
    h.service.start();
    expect(h.procs.killed).toEqual([]);
    expect(h.spawns).toHaveLength(1);
  });

  it('ignores a dead pid and a garbage pid file', () => {
    const h = harness();
    fs.writeFileSync(path.join(h.dir, 'soloist.pid'), '31337\n');
    h.service.start();
    expect(h.procs.killed).toEqual([]);
    const g = harness();
    fs.writeFileSync(path.join(g.dir, 'soloist.pid'), 'not a pid');
    g.service.start();
    expect(g.procs.killed).toEqual([]);
    expect(g.spawns).toHaveLength(1);
  });

  it('SIGKILLs the running and the stopping child from the process exit hook', () => {
    const h = harness();
    h.service.start();
    h.settings.current = { enabled: true, device_name: 'Renamed' };
    h.configChanged(); // first child: SIGTERM sent, not exited yet; second waits
    const first = h.spawns[0].child;
    h.exitHooks[0]();
    expect(h.procs.killed).toEqual([
      [-first.pid, 'SIGTERM'],
      [-first.pid, 'SIGKILL'],
    ]);
    first.emit('exit', null, 'SIGKILL');
    vi.advanceTimersByTime(120_000);
    expect(h.spawns).toHaveLength(1); // nothing starts after the hook
    h.service.start();
    expect(h.exitHooks).toHaveLength(1);
  });
});

describe('expired builds and binary updates', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    quietConsole();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const stampFile = (h: Harness) => path.join(h.dir, 'binary-update.json');
  const age = (file: string, ms: number) => {
    const t = (Date.now() - ms) / 1000;
    fs.utimesSync(file, t, t);
  };
  const replaceBinary = (h: Harness) => {
    const tmp = `${h.binary}.new`;
    fs.writeFileSync(tmp, '#!/bin/sh\n# new\n', { mode: 0o755 });
    fs.renameSync(tmp, h.binary);
  };

  it('exit 10: reports expired, does not restart, updates once and starts the new build', async () => {
    const h = harness();
    h.updates.result = async () => {
      replaceBinary(h);
      return 0;
    };
    h.service.start();
    h.spawns[0].child.emit('exit', 10, null);
    expect(h.service.status()).toMatchObject({ problem: 'expired', installed: true });
    expect(h.updates.calls).toBe(1);
    expect(JSON.parse(fs.readFileSync(stampFile(h), 'utf8')).lastAttempt).toBe(Date.now());
    await vi.advanceTimersByTimeAsync(0);
    expect(h.spawns).toHaveLength(2);
    expect(h.service.status().problem).toBeNull();
  });

  it('exit 10 with a failed update: stays expired, no restart loop, retries after 24 h', async () => {
    const h = harness();
    h.updates.result = async () => 1;
    h.service.start();
    h.spawns[0].child.emit('exit', 10, null);
    await vi.advanceTimersByTimeAsync(23 * 60 * 60 * 1000);
    expect(h.spawns).toHaveLength(1);
    expect(h.updates.calls).toBe(1);
    expect(h.service.status().problem).toBe('expired');
    h.configChanged();
    expect(h.spawns).toHaveLength(1);

    h.updates.result = async () => {
      replaceBinary(h);
      return 0;
    };
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000 + 1);
    expect(h.updates.calls).toBe(2);
    expect(h.spawns).toHaveLength(2);
    expect(h.service.status().problem).toBeNull();
  });

  it('exit 10 after the binary was already replaced restarts the new one without updating', () => {
    const h = harness();
    h.service.start();
    vi.advanceTimersByTime(5000);
    replaceBinary(h); // a new file, whatever its mtime
    h.spawns[0].child.emit('exit', 10, null);
    expect(h.updates.calls).toBe(0);
    vi.advanceTimersByTime(2000);
    expect(h.spawns).toHaveLength(2);
  });

  it('-V exiting 10 counts as expired: no spawn, update run', () => {
    const h = harness();
    h.checkCode.current = 10;
    h.updates.result = () => new Promise(() => undefined); // still running
    h.service.start();
    expect(h.spawns).toHaveLength(0);
    expect(h.service.status()).toMatchObject({ installed: true, problem: 'expired' });
    expect(h.updates.calls).toBe(1);
  });

  it('a binary over 60 days old is updated at start, at most once per 24 h across restarts', async () => {
    const h = harness();
    age(h.binary, 61 * DAY);
    h.updates.result = async () => {
      replaceBinary(h);
      return 0;
    };
    h.service.start();
    expect(h.spawns).toHaveLength(1); // the old build still runs meanwhile
    expect(h.updates.calls).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    // Not playing: restarted on the new build once the old one exits.
    expect(h.procs.killed.at(-1)).toEqual([-h.spawns[0].child.pid, 'SIGTERM']);
    h.spawns[0].child.emit('exit', 0, null);
    expect(h.spawns).toHaveLength(2);

    // A second backend on the same dir within 24 h does not try again.
    let ran = 0;
    const again = new SpotifyService({
      readSettings: () => ({ enabled: true }),
      spawn: () => new FakeChild(),
      connect: (url) => new FakeSocket(url),
      spotifyDir: h.dir,
      env: {},
      checkBinary: () => ({ code: 0, output: '' }),
      runUpdate: async () => {
        ran++;
        return 0;
      },
      processOps: { groupMembers: () => [], kill: () => undefined },
      onProcessExit: () => undefined,
      watchConfig: () => () => undefined,
    });
    age(h.binary, 61 * DAY);
    again.start();
    again.stop();
    expect(ran).toBe(0);
  });

  it('prefers the build date from -V over the file mtime', () => {
    const build = (daysAgo: number) => {
      const d = new Date(Date.now() - daysAgo * DAY);
      const ymd = d.toISOString().slice(0, 10).replace(/-/g, '');
      return `soloist 1.3.10.72 build 1794787309 (${ymd}) (linux/aarch64)\n`;
    };
    const fresh = harness();
    age(fresh.binary, 1 * DAY); // installed yesterday, but built 70 days ago
    fresh.checkCode.output = build(70);
    fresh.service.start();
    expect(fresh.updates.calls).toBe(1);

    const recent = harness();
    age(recent.binary, 100 * DAY); // old file, recent build
    recent.checkCode.output = build(10);
    recent.service.start();
    expect(recent.updates.calls).toBe(0);
  });

  it('a same-build update result is not retried within 24 h', async () => {
    const h = harness();
    age(h.binary, 61 * DAY);
    h.updates.result = async () => 0; // "already the current build": file untouched
    h.service.start();
    h.connect();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.updates.calls).toBe(1);
    expect(h.procs.killed).toEqual([]); // no restart for an unchanged binary
    await vi.advanceTimersByTimeAsync(23 * 60 * 60 * 1000);
    expect(h.updates.calls).toBe(1);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(h.updates.calls).toBe(2);
  });

  it('a young binary is never updated', () => {
    const h = harness();
    age(h.binary, 59 * DAY);
    h.service.start();
    vi.advanceTimersByTime(DAY / 2);
    expect(h.updates.calls).toBe(0);
  });

  it('never updates while playing; updates when playback pauses, restarts when it stops', async () => {
    const h = harness();
    age(h.binary, 61 * DAY);
    fs.writeFileSync(
      stampFile(h),
      JSON.stringify({ lastAttempt: Date.now() - 23 * 60 * 60 * 1000 })
    );
    let finish: (code: number) => void = () => undefined;
    h.updates.result = () => new Promise((r) => (finish = r));
    h.service.start();
    expect(h.updates.calls).toBe(0); // tried 23 h ago
    const ws = h.connect();
    ws.send(oakState());
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
    expect(h.updates.calls).toBe(0); // due, but playing

    ws.send({ type: 'playback_changed', status: 'paused' });
    expect(h.updates.calls).toBe(1);
    ws.send({ type: 'playback_changed', status: 'playing' });
    replaceBinary(h);
    finish(0);
    await vi.advanceTimersByTimeAsync(0);
    // Playing again when the update finished: no restart yet.
    expect(h.procs.killed).toEqual([]);
    ws.send({ type: 'playback_changed', status: 'paused' });
    expect(h.procs.killed).toEqual([[-h.spawns[0].child.pid, 'SIGTERM']]);
  });

  it('leaves SKYGLASS_SOLOIST_BIN alone', () => {
    const other = path.join(tmpDir(), 'soloist');
    fs.writeFileSync(other, '#!/bin/sh\n', { mode: 0o755 });
    const h = harness({ env: { SKYGLASS_SOLOIST_BIN: other } });
    age(other, 200 * DAY);
    h.service.start();
    h.spawns[0].child.emit('exit', 10, null);
    expect(h.updates.calls).toBe(0);
    expect(h.service.status().problem).toBe('expired');
  });
});

describe('with a fake soloist binary (real process, process group and WebSocket)', () => {
  beforeEach(() => quietConsole());
  afterEach(() => vi.restoreAllMocks());

  const wsModule = createRequire(import.meta.url).resolve('ws');

  /**
   * A node script standing in for soloist: `-V` prints a version; otherwise it
   * starts a crashpad-like helper in its process group (which ignores
   * SIGTERM), serves the WebSocket on 127.0.0.1:0, writes <-D>/ws.port and
   * sends auth_state plus one playback_state from the trace to each client.
   */
  function fakeSoloist(dir: string): string {
    const bin = path.join(dir, 'bin', 'soloist');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(path.join(dir, 'fake-state.json'), JSON.stringify(oakState()));
    fs.writeFileSync(
      bin,
      `#!${process.execPath}
const fs = require('fs');
const path = require('path');
const argv = process.argv.slice(2);
if (argv[0] === '-V') { console.log('soloist 1.3.10.72 build 1 (20261116) (test)'); process.exit(0); }
if (argv[0] === '--type=crashpad-handler') {
  process.on('SIGTERM', () => {});
  fs.writeFileSync(argv[1], String(process.pid));
  setInterval(() => {}, 1e9);
  return;
}
const dataDir = argv[argv.indexOf('-D') + 1];
require('child_process').spawn(process.execPath, [__filename, '--type=crashpad-handler', path.join(dataDir, 'crashpad.pid')], { stdio: 'ignore' });
const { WebSocketServer } = require(${JSON.stringify(wsModule)});
const state = fs.readFileSync(path.join(dataDir, '..', 'fake-state.json'), 'utf8');
const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
wss.on('listening', () => fs.writeFileSync(path.join(dataDir, 'ws.port'), String(wss.address().port) + '\\n'));
wss.on('connection', (ws) => {
  ws.send(JSON.stringify({ type: 'auth_state', logged_in: true, is_active: true, device_name: 'x' }));
  ws.send(state);
});
process.on('SIGTERM', () => process.exit(0));
`,
      { mode: 0o755 }
    );
    fs.writeFileSync(path.join(dir, 'api-key'), KEY);
    return bin;
  }

  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  async function waitFor(what: string, fn: () => boolean, ms = 10_000): Promise<void> {
    const end = Date.now() + ms;
    while (!fn()) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  const readPid = (file: string) => {
    try {
      return Number(fs.readFileSync(file, 'utf8')) || 0;
    } catch {
      return 0;
    }
  };

  function realService(dir: string): SpotifyService {
    return new SpotifyService({
      readSettings: () => ({ enabled: true, device_name: 'Fake' }),
      spotifyDir: dir,
      env: { ...process.env, SKYGLASS_SOLOIST_BIN: '' },
      runUpdate: async () => 1,
      onProcessExit: () => undefined,
      watchConfig: () => () => undefined,
    });
  }

  it('runs it, reads its WebSocket, and leaves nothing behind on shutdown', async () => {
    const dir = tmpDir();
    fakeSoloist(dir);
    const service = realService(dir);
    service.start();
    try {
      await waitFor('playing', () => service.status().state === 'playing');
      expect(service.status()).toMatchObject({
        installed: true,
        problem: null,
        track: { title: 'Beneath Oak Trees', artists: ['Dylan Gossett'] },
      });
      const leader = readPid(path.join(dir, 'soloist.pid'));
      const helper = readPid(path.join(dir, 'soloist', 'crashpad.pid'));
      await waitFor('helper pid', () => readPid(path.join(dir, 'soloist', 'crashpad.pid')) > 0);
      expect(leader).toBeGreaterThan(1);
      await service.shutdown();
      const h = helper || readPid(path.join(dir, 'soloist', 'crashpad.pid'));
      await waitFor('processes gone', () => !alive(leader) && !alive(h), 5_000);
      expect(fs.existsSync(path.join(dir, 'soloist.pid'))).toBe(false);
    } finally {
      service.killNow();
    }
  }, 20_000);

  it('reaps a Soloist and its helper left behind by a backend that was SIGKILLed', async () => {
    const dir = tmpDir();
    const bin = fakeSoloist(dir);
    const dataDir = path.join(dir, 'soloist');
    fs.mkdirSync(dataDir, { recursive: true });
    // What a hard-killed backend leaves: a detached soloist and the pid file.
    const orphan = spawn(bin, ['-n', 'Fake', '-k', KEY, '-D', dataDir, '-z', '0'], {
      detached: true,
      stdio: 'ignore',
    });
    orphan.unref();
    fs.writeFileSync(path.join(dir, 'soloist.pid'), `${orphan.pid}\n`);
    await waitFor('orphan helper', () => readPid(path.join(dataDir, 'crashpad.pid')) > 0);
    const oldHelper = readPid(path.join(dataDir, 'crashpad.pid'));
    fs.rmSync(path.join(dataDir, 'crashpad.pid'));

    const service = realService(dir);
    service.start();
    try {
      await waitFor('leftover gone', () => !alive(orphan.pid!) && !alive(oldHelper), 5_000);
      await waitFor('new one playing', () => service.status().state === 'playing');
      expect(readPid(path.join(dir, 'soloist.pid'))).not.toBe(orphan.pid);
    } finally {
      await service.shutdown();
      service.killNow();
      try {
        process.kill(-orphan.pid!, 'SIGKILL');
      } catch {
        // gone, as expected
      }
    }
  }, 20_000);
});

describe('playback commands (voice assistant)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    quietConsole();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** A connected Soloist; returns the socket and the commands the service sent on it. */
  function connected(loggedIn = true, settings: Record<string, unknown> = {}) {
    const h = harness();
    h.settings.current = { enabled: true, device_name: 'Hall mirror', ...settings };
    h.service.start();
    const ws = h.connect();
    const sent: Array<Record<string, unknown>> = [];
    const inject = ws.send.bind(ws);
    // Strings are the service's commands; objects are Soloist's events (the helper).
    ws.send = ((m: unknown) => {
      if (typeof m === 'string') sent.push(JSON.parse(m));
      else inject(m);
    }) as typeof ws.send;
    ws.send({
      type: 'auth_state',
      logged_in: loggedIn,
      is_active: false,
      device_name: 'Hall mirror',
    });
    return {
      h,
      ws,
      sent,
      accept: (command: string) => ws.send({ type: 'command_result', command }),
    };
  }

  it('sends {type:"command"} frames and resolves on command_result', async () => {
    const { h, sent, accept } = connected();
    const p = h.service.pause();
    expect(sent).toEqual([{ type: 'command', command: 'pause' }]);
    accept('pause');
    await expect(p).resolves.toBeUndefined();

    const v = h.service.setVolume(140);
    expect(sent.at(-1)).toEqual({ type: 'command', command: 'set_volume', volume: 100 });
    accept('set_volume');
    await v;
    expect(h.service.controlState().volume).toBe(100);

    const n = h.service.next();
    const b = h.service.previous();
    expect(sent.slice(-2).map((m) => m.command)).toEqual(['skip_next', 'skip_prev']);
    accept('skip_prev');
    accept('skip_next');
    await Promise.all([n, b]);
  });

  it('rejects on error (oldest pending), on timeout, when not logged in or not connected', async () => {
    const { h, ws } = connected();
    const p = h.service.next();
    ws.send({ type: 'error', message: 'no next track' });
    await expect(p).rejects.toMatchObject({ name: 'SpotifyCommandError', code: 'refused' });

    const t = h.service.pause();
    vi.advanceTimersByTime(COMMAND_TIMEOUT_MS);
    await expect(t).rejects.toMatchObject({ code: 'timeout' });

    const pending = h.service.pause();
    ws.emit('close');
    await expect(pending).rejects.toMatchObject({ code: 'not_running' });
    await expect(h.service.pause()).rejects.toMatchObject({ code: 'not_running' });

    const out = connected(false);
    await expect(out.h.service.pause()).rejects.toMatchObject({ code: 'not_logged_in' });
    expect(out.sent).toEqual([]);

    const stopped = harness();
    await expect(stopped.service.play()).rejects.toBeInstanceOf(SpotifyCommandError);
  });

  it('tracks volume, is_active and available_actions from events, outside SpotifyStatus', () => {
    const { h, ws } = connected();
    ws.send(oakState({ volume: 37, is_active: true }));
    expect(h.service.controlState()).toMatchObject({
      connected: true,
      loggedIn: true,
      isActive: true,
      volume: 37,
      state: 'playing',
    });
    expect(h.service.controlState().actions).toContain('pause');
    ws.send({ type: 'volume_changed', volume: 12 });
    ws.send({ type: 'device_changed', is_active: false, device_name: 'Hall mirror' });
    expect(h.service.controlState()).toMatchObject({ volume: 12, isActive: false });
    expect(Object.keys(h.service.status())).not.toContain('volume');
  });

  it('play: activates an inactive device, resumes, and waits for playback', async () => {
    const { h, ws, sent, accept } = connected();
    ws.send(oakState({ status: 'paused', is_active: false, available_actions: { play: {} } }));
    const p = h.service.play();
    expect(sent).toEqual([{ type: 'command', command: 'activate' }]);
    accept('activate');
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.at(-1)).toEqual({ type: 'command', command: 'play' });
    accept('play');
    await vi.advanceTimersByTimeAsync(0);
    ws.send({ type: 'playback_changed', status: 'playing' });
    await expect(p).resolves.toBe('playing');
  });

  it('play: nothing starts → default_uri when set, else needs_source', async () => {
    const uri = 'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M';
    const a = connected(true, {
      default_uri: `https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=abc`,
    });
    a.ws.send(oakState({ status: 'idle', is_active: true, available_actions: {} }));
    const p = a.h.service.play();
    // Idle with a default: straight to the URI.
    expect(a.sent).toEqual([{ type: 'command', command: 'play', uri }]);
    a.accept('play');
    // Sent and accepted: reply at once, without waiting for playback.
    await expect(p).resolves.toBe('starting_default');

    const b = connected();
    b.ws.send(oakState({ status: 'idle', is_active: true, available_actions: {} }));
    const q = b.h.service.play();
    expect(b.sent).toEqual([{ type: 'command', command: 'play' }]);
    b.accept('play');
    await vi.advanceTimersByTimeAsync(PLAY_WAIT_MS);
    await expect(q).resolves.toBe('needs_source');
  });
  it('play: the worst case (every command accepted at the last moment) ends well inside the voice think timeout', async () => {
    expect(PLAY_MAX_MS).toBeLessThan(THINK_TIMEOUT_MS - 2_000);
    const { h, ws, sent, accept } = connected(true, {
      default_uri: 'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M',
    });
    ws.send(oakState({ status: 'paused', is_active: false, available_actions: { play: {} } }));
    const start = Date.now();
    let result: string | null = null;
    void h.service.play().then((r) => (result = r));
    const lastMoment = async (command: string) => {
      await vi.advanceTimersByTimeAsync(COMMAND_TIMEOUT_MS - 10);
      expect(sent.at(-1)?.command).toBe(command);
      accept(command);
      await vi.advanceTimersByTimeAsync(0);
    };
    await lastMoment('activate');
    await lastMoment('play'); // resume: never starts
    await vi.advanceTimersByTimeAsync(PLAY_WAIT_MS);
    expect(sent.at(-1)).toMatchObject({
      command: 'play',
      uri: 'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M',
    });
    await lastMoment('play');
    expect(result).toBe('starting_default');
    expect(Date.now() - start).toBeLessThanOrEqual(PLAY_MAX_MS);
    expect(Date.now() - start).toBeLessThan(THINK_TIMEOUT_MS);
  });

  it('a bare error settles only the command it can be tied to', async () => {
    const { h, ws, accept } = connected();
    const volume = h.service.setVolume(20);
    const next = h.service.next();
    // Two pending, a message naming neither: nothing is failed by mistake.
    ws.send({ type: 'error', message: 'something unrelated went wrong' });
    accept('set_volume');
    await expect(volume).resolves.toBeUndefined();
    // One pending: the error is its.
    ws.send({ type: 'error', message: 'no next track' });
    await expect(next).rejects.toMatchObject({ code: 'refused' });
    // Several pending, the message names one.
    const pause = h.service.pause();
    const prev = h.service.previous();
    ws.send({ type: 'error', message: 'skip_prev is not available' });
    await expect(prev).rejects.toMatchObject({ code: 'refused' });
    accept('pause');
    await expect(pause).resolves.toBeUndefined();
  });
});

describe('normalizeSpotifyUri', () => {
  it.each([
    ['spotify:playlist:37i9dQZF1DXcBWIGoYBM5M', 'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M'],
    ['  spotify:album:4aawyAB9vmqN3uQ7FjRGTy ', 'spotify:album:4aawyAB9vmqN3uQ7FjRGTy'],
    [
      'https://open.spotify.com/track/6rqhFgbbKwnb9MLmUQDhG6',
      'spotify:track:6rqhFgbbKwnb9MLmUQDhG6',
    ],
    [
      'https://open.spotify.com/intl-de/playlist/37i9dQZF1DXcBWIGoYBM5M?si=1a2b',
      'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M',
    ],
    [
      'https://open.spotify.com/episode/512ojhOuo1ktJprKbVcKyQ',
      'spotify:episode:512ojhOuo1ktJprKbVcKyQ',
    ],
    ['spotify:artist:0OdUWJ0sBjDrqHygGUXeCF', ''],
    ['https://evil.example/playlist/37i9dQZF1DXcBWIGoYBM5M', ''],
    ['http://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M', ''],
    ['spotify:playlist:short', ''],
    ['--help', ''],
    [42, ''],
  ])('%j → %j', (raw, uri) => {
    expect(normalizeSpotifyUri(raw)).toBe(uri);
  });
});

describe('settings changes from the phone app (config reloads)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    quietConsole();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('idle_screen and default_uri apply without a restart; device_name and initial_volume restart Soloist', () => {
    const h = harness();
    h.service.start();
    const ws = h.connect();
    ws.send(oakState());
    expect(h.spawns).toHaveLength(1);

    h.settings.current = { enabled: true, device_name: 'Hall mirror', idle_screen: false };
    h.configChanged();
    h.settings.current = {
      enabled: true,
      device_name: 'Hall mirror',
      idle_screen: false,
      default_uri: 'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M',
    };
    h.configChanged();
    expect(h.spawns).toHaveLength(1);
    expect(h.spawns[0].child.killed).toEqual([]);
    expect(h.service.status()).toMatchObject({ idleScreen: false, state: 'playing' });
    expect(h.service.currentSettings().defaultUri).toBe('spotify:playlist:37i9dQZF1DXcBWIGoYBM5M');

    // The same values again (a no-op write) leave the playing track alone.
    h.configChanged();
    expect(h.spawns[0].child.killed).toEqual([]);

    h.settings.current = { enabled: true, device_name: 'Kitchen', idle_screen: false };
    h.configChanged();
    expect(h.procs.killed).toContainEqual([-h.spawns[0].child.pid, 'SIGTERM']);
    h.spawns[0].child.emit('exit', 0, null);
    expect(h.spawns).toHaveLength(2);
    expect(h.spawns[1].args).toContain('Kitchen');

    h.settings.current = {
      enabled: true,
      device_name: 'Kitchen',
      idle_screen: false,
      initial_volume: 30,
    };
    h.configChanged();
    h.spawns[1].child.emit('exit', 0, null);
    expect(h.spawns).toHaveLength(3);
    expect(h.spawns[2].args.join(' ')).toContain('-i 30');

    h.settings.current = { enabled: false };
    h.configChanged();
    expect(h.procs.killed).toContainEqual([-h.spawns[2].child.pid, 'SIGTERM']);
  });
});
