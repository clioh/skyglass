/**
 * Spotify Connect speaker (Spotify Soloist), opt-in. See docs/SPOTIFY.md.
 *
 * When config `spotify.enabled` is true, the Soloist binary is present and
 * runs (`-V`), and the owner's API key is in data/spotify/api-key, the
 * backend runs Soloist as a child process (not a PM2 app), restarts it with
 * backoff when it exits and stops it on shutdown. People pick the mirror in
 * the Spotify app's device list. Playback is controlled from the Spotify app,
 * and by the voice assistant through Soloist's WebSocket commands (play,
 * pause, skip_next, skip_prev, set_volume, activate; see SpotifyService.play
 * and friends). There is no search and no Spotify Web API.
 *
 * Files (all under the repo's data/spotify/, the installer owns bin/ and api-key):
 *   bin/soloist      the binary (SKYGLASS_SOLOIST_BIN overrides; PATH is never searched)
 *   api-key          the owner's Spotify for Developers key, one line
 *   soloist/         Soloist's -D data dir (login session, ws.port)
 *   cache/           Soloist's -C dir; run with -z 0 so no audio is cached on the SD card
 *   soloist.pid      pid of the child we started, to reap it after a hard kill
 *   binary-update.json  time of the last `install-spotify.sh --update-binary` attempt
 *
 * Soloist only accepts the key as `-k` on its command line, so the command
 * line is never logged, and the key is masked in Soloist's own output.
 *
 * Soloist is started with `-w 127.0.0.1:0`; it picks a free port and writes it
 * to <data dir>/ws.port. The backend reads that WebSocket (JSON events:
 * auth_state, playback_state, track_changed, playback_changed, position_sync,
 * volume_changed, device_changed, ...), keeps the current state in memory
 * only, and sends control commands on it ({"type":"command","command":...};
 * accepted → command_result, refused → error, to this client only).
 *
 * Soloist runs as its own process group (it spawns a crashpad helper), and
 * the whole group is signalled, so nothing is left behind when it stops.
 *
 * Builds expire 90 days after their build date (Soloist exits with code 10).
 * On exit 10, and when the build is more than 60 days old (build date from
 * `soloist -V`, else the file's mtime), the backend
 * runs `scripts/install-spotify.sh --update-binary`, at most once per 24 h
 * (across restarts) and never while a track is playing.
 */

import { EventEmitter } from 'events';
import { spawn as nodeSpawn, spawnSync, execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import WebSocket from 'ws';
import { configEvents, loadConfig } from '../config/index.js';
import { USER_AGENT } from './upstream.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../../..');

// ---------------------------------------------------------------- config

export interface SpotifySettings {
  enabled: boolean;
  deviceName: string;
  /** PipeWire sink for Soloist's -d; '' = the default output. */
  audioDevice: string;
  initialVolume: number;
  /** Show the playing track full screen when nobody is at the mirror. */
  idleScreen: boolean;
  /**
   * What "play" starts when nothing is loaded (voice assistant): a
   * spotify:playlist|album|track|episode:<id> URI, or '' for none.
   */
  defaultUri: string;
}

const DEFAULT_DEVICE_NAME = 'SkyGlass';

/** A value that cannot be read as a command line flag. */
function argValue(value: string): string {
  return value.trim().replace(/^-+/, '').trim();
}

const URI_KINDS = 'playlist|album|track|episode';
const URI_RE = new RegExp(`^spotify:(${URI_KINDS}):([A-Za-z0-9]{22})$`);
const SHARE_RE = new RegExp(
  `^https://open\\.spotify\\.com/(?:intl-[a-z]{2}(?:-[a-z]{2})?/)?(${URI_KINDS})/([A-Za-z0-9]{22})(?:[?#].*)?$`,
  'i'
);

/**
 * A Spotify URI (spotify:playlist:<id>) or an open.spotify.com share link
 * for a playlist, album, track or episode, as a URI; '' for anything else.
 */
export function normalizeSpotifyUri(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const v = raw.trim();
  const uri = URI_RE.exec(v);
  if (uri) return `spotify:${uri[1]}:${uri[2]}`;
  const link = SHARE_RE.exec(v);
  return link ? `spotify:${link[1].toLowerCase()}:${link[2]}` : '';
}

/** The `spotify:` config block, with anything missing or invalid replaced by its default. */
export function normalizeSpotifySettings(raw: unknown): SpotifySettings {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const name = typeof r.device_name === 'string' ? argValue(r.device_name).slice(0, 64) : '';
  const volume = Number(r.initial_volume);
  return {
    enabled: r.enabled === true,
    deviceName: name || DEFAULT_DEVICE_NAME,
    audioDevice: typeof r.audio_device === 'string' ? argValue(r.audio_device) : '',
    initialVolume:
      r.initial_volume !== null && r.initial_volume !== '' && Number.isFinite(volume)
        ? Math.round(Math.min(100, Math.max(0, volume)))
        : 50,
    idleScreen: r.idle_screen !== false,
    defaultUri: normalizeSpotifyUri(r.default_uri),
  };
}

// ---------------------------------------------------------------- status

export type SpotifyPlayState = 'playing' | 'paused' | 'stopped';
export type SpotifyProblem = 'no_key' | 'expired' | 'login_needed' | 'failed';

export interface SpotifyTrack {
  title: string;
  artists: string[];
  album: string;
  /** Same-origin path of the cover proxy (GET /api/spotify/cover/:id), or null. */
  coverUrl: string | null;
  durationMs: number;
  positionMs: number;
  /** Epoch ms at which positionMs was true. */
  positionAt: number;
}

export interface SpotifyStatus {
  /** The binary is present and runs. */
  installed: boolean;
  enabled: boolean;
  deviceName: string;
  /** Buffering counts as playing, idle as stopped. */
  state: SpotifyPlayState;
  track: SpotifyTrack | null;
  /** spotify.idle_screen, and only while enabled. */
  idleScreen: boolean;
  problem: SpotifyProblem | null;
}

/** Spotify image file ids are 20 bytes, hex encoded. */
export const COVER_ID_RE = /^[0-9a-f]{40}$/;
const COVER_URL_RE = /^https:\/\/i\.scdn\.co\/image\/([0-9a-f]{40})$/;
export const COVER_HOST = 'https://i.scdn.co/image/';
const COVER_SIZES = ['xlarge', 'large', 'default', 'small'];

export function coverPath(id: string): string {
  return `/api/spotify/cover/${id}`;
}

// ---------------------------------------------------------------- Soloist entities

/** What the service keeps of a Soloist entity (track or episode). */
export interface SoloistItem {
  uri: string;
  type: string;
  title: string;
  artists: string[];
  album: string;
  coverId: string | null;
  durationMs: number;
}

function obj(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function entityName(entity: unknown): string {
  return str(obj(obj(obj(entity)?.decorations)?.identity)?.name);
}

/** The largest cover on Spotify's image host, as its file id. */
export function coverIdFrom(covers: unknown): string | null {
  if (!Array.isArray(covers)) return null;
  const ranked = covers
    .map((c) => obj(c))
    .filter((c): c is Record<string, unknown> => c !== null)
    .map((c) => ({ m: COVER_URL_RE.exec(str(c.url)), rank: COVER_SIZES.indexOf(str(c.size)) }))
    .filter((c) => c.m !== null)
    .sort((a, b) => (a.rank < 0 ? 99 : a.rank) - (b.rank < 0 ? 99 : b.rank));
  return ranked[0]?.m?.[1] ?? null;
}

/**
 * A Soloist entity merged over `previous` when it is the same item: the first
 * event for a new track can carry only `decorations.playback`, and the
 * duration changes between snapshots. Null for an empty uri.
 */
export function mergeItem(entity: unknown, previous: SoloistItem | null): SoloistItem | null {
  const e = obj(entity);
  const uri = str(e?.uri);
  if (!e || !uri) return null;
  const base: SoloistItem =
    previous?.uri === uri
      ? previous
      : { uri, type: '', title: '', artists: [], album: '', coverId: null, durationMs: 0 };
  const type = str(e.entity_type) || base.type;
  const d = obj(e.decorations) ?? {};
  const name = entityName(e);
  const parentName = obj(d.parent) ? entityName(obj(d.parent)?.entity) : null;
  const creators = Array.isArray(d.creators)
    ? d.creators.map((c) => entityName(obj(c)?.entity)).filter(Boolean)
    : null;
  const cover = obj(d.visual_identity) ? coverIdFrom(obj(d.visual_identity)?.cover) : undefined;
  const duration = Number(obj(d.playback)?.duration_ms);
  const episode = type === 'episode';
  let artists = base.artists;
  let album = base.album;
  if (episode) {
    // The show stands in for the artists, as podcasts always did on the widget.
    if (parentName !== null) artists = parentName ? [parentName] : [];
    album = '';
  } else {
    if (creators !== null) artists = creators;
    if (parentName !== null) album = parentName;
  }
  return {
    uri,
    type,
    title: name || base.title,
    artists,
    album,
    coverId: cover !== undefined && cover !== null ? cover : base.coverId,
    durationMs: Number.isFinite(duration) && duration >= 0 ? Math.round(duration) : base.durationMs,
  };
}

type SoloistStatus = 'idle' | 'playing' | 'paused' | 'buffering';

function playState(status: SoloistStatus | null): SpotifyPlayState {
  if (status === 'playing' || status === 'buffering') return 'playing';
  if (status === 'paused') return 'paused';
  return 'stopped';
}

interface Shown {
  state: SpotifyPlayState;
  item: SoloistItem | null;
  positionMs: number;
  positionAt: number;
}

const NOTHING: Shown = { state: 'stopped', item: null, positionMs: 0, positionAt: 0 };

/** Something worth showing: playing or paused, with a named item. */
function complete(s: Shown): boolean {
  return s.state !== 'stopped' && !!s.item?.title;
}

// ---------------------------------------------------------------- process

/** The part of ChildProcess the service uses (tests pass a fake). */
export interface SpotifyChild {
  readonly pid?: number;
  readonly stdout?: NodeJS.ReadableStream | null;
  readonly stderr?: NodeJS.ReadableStream | null;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: 'error', listener: (error: Error) => void): this;
}

export type SpawnFn = (
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv }
) => SpotifyChild;

// detached: its own process group, so the crashpad helper is signalled with it.
const defaultSpawn: SpawnFn = (command, args, options) =>
  nodeSpawn(command, args, { env: options.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });

/** The WebSocket operations the service uses (tests pass a fake). */
export interface SoloistSocket {
  on(event: 'open', listener: () => void): this;
  on(event: 'message', listener: (data: unknown) => void): this;
  on(event: 'close', listener: () => void): this;
  on(event: 'error', listener: (error: Error) => void): this;
  terminate(): void;
  /** Send a text frame to Soloist (commands). */
  send?(data: string): void;
}

const defaultConnect = (url: string): SoloistSocket =>
  new WebSocket(url, { handshakeTimeout: 5_000, perMessageDeflate: false }) as SoloistSocket;

/** OS process operations used to stop Soloist and to find one left over from an earlier backend. */
export interface ProcessOps {
  /** Members of process group `pgid` with their command lines (`ps`). */
  groupMembers(pgid: number): Array<{ pid: number; args: string }>;
  /** process.kill: a negative pid signals the group. */
  kill(pid: number, signal: NodeJS.Signals): void;
}

const defaultProcessOps: ProcessOps = {
  groupMembers(pgid) {
    try {
      // -ww: full command lines (macOS ps truncates them otherwise).
      const out = execFileSync('ps', ['-ww', '-A', '-o', 'pid=,pgid=,args='], {
        encoding: 'utf8',
        timeout: 3_000,
        maxBuffer: 4 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const members: Array<{ pid: number; args: string }> = [];
      for (const line of out.split('\n')) {
        const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
        if (m && Number(m[2]) === pgid) members.push({ pid: Number(m[1]), args: m[3] });
      }
      return members;
    } catch {
      return [];
    }
  },
  kill(pid, signal) {
    process.kill(pid, signal);
  },
};

/**
 * Whether a command line is a Soloist process: argv[0] is `soloist`, or
 * argv[1] for a script run by an interpreter (the tests' fake binary).
 */
export function isSoloistCommand(commandLine: string | null): boolean {
  if (!commandLine) return false;
  return commandLine
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .some((token) => path.basename(token) === 'soloist');
}

/** Soloist command line for these settings. Contains the key: never log it. */
export function soloistArgs(
  settings: SpotifySettings,
  opts: { apiKey: string; dataDir: string; cacheDir: string }
): string[] {
  const args = [
    '-n',
    settings.deviceName,
    '-k',
    opts.apiKey,
    '-D',
    opts.dataDir,
    '-C',
    opts.cacheDir,
    // No audio cache: it would wear the SD card.
    '-z',
    '0',
    // Loopback only: the WebSocket has no auth, TLS or Origin check.
    '-w',
    '127.0.0.1:0',
    '-i',
    String(settings.initialVolume),
  ];
  if (settings.audioDevice) args.push('-d', settings.audioDevice);
  return args;
}

/** Contents of <data dir>/ws.port → port, or null. */
export function parseWsPort(text: string | null): number | null {
  const m = /(?:^|:)\s*(\d{1,5})\s*$/.exec(text?.trim() ?? '');
  const port = m ? Number(m[1]) : NaN;
  return port >= 1 && port <= 65_535 ? port : null;
}

/** First line of the key file, or null when missing or not key-shaped. */
export function readApiKey(file: string): string | null {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const key = text.split('\n')[0]?.trim() ?? '';
  return /^[\x21-\x7e]{8,512}$/.test(key) && !key.startsWith('-') ? key : null;
}

/** Result of `<binary> -V`: exit code (null when it could not run or timed out) and stdout. */
export interface BinaryCheck {
  code: number | null;
  output: string;
}

const defaultCheckBinary = (binary: string): BinaryCheck => {
  const r = spawnSync(binary, ['-V'], {
    timeout: 5_000,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return { code: r.error ? null : r.status, output: typeof r.stdout === 'string' ? r.stdout : '' };
};

/**
 * Build date from `soloist -V` (e.g. `soloist 1.3.10.72 build 1794787309
 * (20261116) (linux/aarch64)`), as epoch ms at UTC midnight, or null.
 */
export function parseBuildDate(output: string | null): number | null {
  const m = /\((\d{4})(\d{2})(\d{2})\)/.exec(output ?? '');
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = Date.UTC(y, mo - 1, d);
  const back = new Date(t);
  return back.getUTCFullYear() === y && back.getUTCMonth() === mo - 1 && back.getUTCDate() === d
    ? t
    : null;
}

/** Runs `scripts/install-spotify.sh --update-binary`; resolves its exit code (-1: did not run). */
function defaultRunUpdate(script: string): Promise<number> {
  return new Promise((resolve) => {
    // Its own process group, so a timeout also ends its curl / tar children.
    const child = nodeSpawn('bash', [script, '--update-binary'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
      detached: true,
    });
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }, UPDATE_TIMEOUT_MS);
    const log = (chunk: Buffer | string) => {
      for (const line of String(chunk).split('\n')) {
        if (line.trim()) console.log(`[Spotify] update: ${line.trim().slice(0, 300)}`);
      }
    };
    child.stdout?.on('data', log);
    child.stderr?.on('data', log);
    child.on('error', () => {
      clearTimeout(timer);
      resolve(-1);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code ?? -1);
    });
  });
}

const BACKOFF_BASE_MS = 2_000;
const BACKOFF_MAX_MS = 60_000;
/** A child that ran this long counts as healthy: the next failure starts the backoff over. */
const HEALTHY_RUN_MS = 60_000;
/** Consecutive unhealthy exits before the status reports `failed`. */
const FAILED_AFTER = 2;
const KILL_GRACE_MS = 3_000;
/** Backend shutdown: under PM2's default kill_timeout (1600 ms), which then SIGKILLs us. */
const SHUTDOWN_GRACE_MS = 1_000;
/** ws.port polling after a spawn: fast at first, then slowly while the child lives. */
const PORT_POLL_FAST_MS = 200;
const PORT_POLL_FAST_TRIES = 50;
const PORT_POLL_SLOW_MS = 2_000;
/** After the fast tries the poll interval doubles up to this (Soloist never wrote ws.port). */
const PORT_POLL_MAX_MS = 60_000;
/** Playing with position speed 0 (buffering) longer than this no longer keeps the display on. */
export const STALL_MS = 3 * 60 * 1000;
const WS_RETRY_BASE_MS = 500;
const WS_RETRY_MAX_MS = 10_000;
/**
 * How long the widget keeps the last track while Soloist briefly reports
 * idle, an empty uri or a nameless item between tracks and contexts.
 */
export const BLANK_HOLD_MS = 1_500;
/** Soloist exit code for an expired build. */
export const EXIT_EXPIRED = 10;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Refresh the binary when the file is older than this (builds expire after 90 days). */
export const BINARY_MAX_AGE_MS = 60 * DAY_MS;
export const UPDATE_MIN_INTERVAL_MS = DAY_MS;
const UPDATE_CHECK_EVERY_MS = 60 * 60 * 1000;
const UPDATE_TIMEOUT_MS = 10 * 60 * 1000;

type BinaryState = 'missing' | 'ok' | 'expired' | 'broken';

/** Soloist control commands the backend sends (voice assistant). */
export type SoloistCommand =
  | 'play'
  | 'pause'
  | 'skip_next'
  | 'skip_prev'
  | 'set_volume'
  | 'activate';

/** A control command that did not go through. */
export class SpotifyCommandError extends Error {
  constructor(
    readonly code: 'not_running' | 'not_logged_in' | 'refused' | 'timeout',
    message: string = code
  ) {
    super(message);
    this.name = 'SpotifyCommandError';
  }
}

/** How long Soloist has to accept a command (command_result). */
export const COMMAND_TIMEOUT_MS = 3_000;
/** How long play() waits for playback to resume before trying the default URI. */
export const PLAY_WAIT_MS = 3_000;
/**
 * play()'s worst case: activate, play and play <default_uri> each accepted
 * just inside COMMAND_TIMEOUT_MS, plus one PLAY_WAIT_MS. It must stay well
 * inside the voice assistant's THINK_TIMEOUT_MS (15 s).
 */
export const PLAY_MAX_MS = 3 * COMMAND_TIMEOUT_MS + PLAY_WAIT_MS;

/** Playback control state for the voice assistant (not part of SpotifyStatus). */
export interface SpotifyControlState {
  /** Soloist runs and its WebSocket is open. */
  connected: boolean;
  loggedIn: boolean;
  /** Soloist is the active Spotify Connect device. */
  isActive: boolean;
  /** 0-100, null until Soloist reported it. */
  volume: number | null;
  /** Soloist's own status (buffering counts as playing). */
  state: SpotifyPlayState;
  /** Keys of available_actions from the last playback_state. */
  actions: string[];
}

export interface SpotifyServiceOptions {
  /** Current config `spotify:` block (raw YAML). Default: loadConfig().spotify. */
  readSettings?: () => unknown;
  spawn?: SpawnFn;
  /** Open the Soloist WebSocket (default: the `ws` package). */
  connect?: (url: string) => SoloistSocket;
  /** The data/spotify directory. Default: <repo>/data/spotify. */
  spotifyDir?: string;
  /** Environment that may hold SKYGLASS_SOLOIST_BIN (default: process.env). */
  env?: NodeJS.ProcessEnv;
  /** Exit code of `<binary> -V`, or null (default: runs it; cached per binary file). */
  checkBinary?: (binary: string) => BinaryCheck;
  /** Run the binary update; resolves its exit code (default: scripts/install-spotify.sh --update-binary). */
  runUpdate?: () => Promise<number>;
  now?: () => number;
  /** Subscribe to config reloads (default: configEvents 'changed'). Returns an unsubscribe. */
  watchConfig?: (onChange: () => void) => () => void;
  /** Stop Soloist's process group and find leftovers (default: the real OS). */
  processOps?: ProcessOps;
  /** Run `fn` synchronously when the backend process exits (default: process.once('exit')). */
  onProcessExit?: (fn: () => void) => void;
  platform?: NodeJS.Platform;
  uid?: number;
}

/**
 * Owns the Soloist child, its WebSocket and the playback state. Emits
 * 'change' with the new SpotifyStatus whenever the status changes.
 */
export class SpotifyService extends EventEmitter {
  private readonly readSettings: () => unknown;
  private readonly spawnFn: SpawnFn;
  private readonly connect: (url: string) => SoloistSocket;
  private readonly checkBinary: (binary: string) => BinaryCheck;
  private readonly runUpdate: () => Promise<number>;
  private readonly now: () => number;
  private readonly watchConfig: (onChange: () => void) => () => void;
  private readonly processOps: ProcessOps;
  private readonly onProcessExit: (fn: () => void) => void;
  private readonly platform: NodeJS.Platform;
  private readonly uid: number | undefined;
  private readonly baseEnv: NodeJS.ProcessEnv;

  readonly spotifyDir: string;
  readonly binaryPath: string;
  /** False with SKYGLASS_SOLOIST_BIN: the update script only manages bin/soloist. */
  private readonly manageBinary: boolean;
  private readonly keyFile: string;
  readonly dataDir: string;
  readonly cacheDir: string;
  readonly pidFile: string;
  private readonly updateStampFile: string;

  /** "<path>:<mtime>:<size>" → BinaryState, so `-V` runs once per binary file. */
  private readonly binaryChecked = new Map<
    string,
    { state: BinaryState; builtAt: number | null }
  >();
  private exitHooked = false;

  private settings: SpotifySettings = normalizeSpotifySettings(undefined);
  private binaryState: BinaryState = 'missing';
  private apiKey: string | null = null;
  private started = false;
  private loaded = false;
  private unwatch: (() => void) | null = null;
  private updateTimer: NodeJS.Timeout | null = null;

  private child: SpotifyChild | null = null;
  /** Children sent SIGTERM that have not exited yet. */
  private readonly dying = new Set<SpotifyChild>();
  /** Spawn once the dying children are gone (a second Soloist on the data dir exits 1). */
  private pendingSpawn = false;
  private childArgs: string | null = null;
  /** Command line of the last spawn attempt (running, or waiting for a backoff restart). */
  private attemptedArgs: string | null = null;
  private childStartedAt = 0;
  /** Identity of the binary file the running child was started from. */
  private childBinaryId: string | null = null;
  private failures = 0;
  private restartTimer: NodeJS.Timeout | null = null;

  /** Soloist build expired (exit 10) and not replaced yet. */
  private expired = false;
  private updating = false;
  /** A new binary arrived while playing: restart Soloist when playback stops. */
  private restartForUpdate = false;

  private socket: SoloistSocket | null = null;
  private socketOpen = false;
  private socketFailures = 0;
  private socketTimer: NodeJS.Timeout | null = null;
  private loggedIn: boolean | null = null;

  // Latest Soloist state, and what the status shows (see recompute()).
  private rawStatus: SoloistStatus | null = null;
  private rawItem: SoloistItem | null = null;
  private rawPositionMs = 0;
  private rawPositionAt = 0;
  /** Soloist's position speed: 1 while playing, 0 while paused or buffering. */
  private rawSpeed = 0;
  /** Since when the shown state is playing with speed 0 (null: not stalled). */
  private stallSince: number | null = null;
  private stallTimer: NodeJS.Timeout | null = null;
  private lastKeepsOn = false;
  private shown: Shown = NOTHING;
  private holdTimer: NodeJS.Timeout | null = null;
  private lastEmitted = '';
  private wasPlaying = false;

  // Control state (voice assistant), from playback_state / volume_changed / device_changed.
  private volume: number | null = null;
  private isActive = false;
  private actions = new Set<string>();
  /** Commands sent and not yet accepted or refused, oldest first (Soloist has no request ids). */
  private pendingCommands: Array<{
    command: SoloistCommand;
    resolve: () => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  constructor(opts: SpotifyServiceOptions = {}) {
    super();
    this.readSettings = opts.readSettings ?? (() => loadConfig().spotify);
    this.spawnFn = opts.spawn ?? defaultSpawn;
    this.connect = opts.connect ?? defaultConnect;
    this.checkBinary = opts.checkBinary ?? defaultCheckBinary;
    this.now = opts.now ?? Date.now;
    this.watchConfig =
      opts.watchConfig ??
      ((onChange) => {
        configEvents.on('changed', onChange);
        return () => configEvents.off('changed', onChange);
      });
    this.processOps = opts.processOps ?? defaultProcessOps;
    this.onProcessExit = opts.onProcessExit ?? ((fn) => process.once('exit', fn));
    this.platform = opts.platform ?? process.platform;
    this.uid = opts.uid ?? process.getuid?.();
    this.baseEnv = opts.env ?? process.env;

    this.spotifyDir = opts.spotifyDir ?? path.join(REPO_ROOT, 'data', 'spotify');
    const override = this.baseEnv.SKYGLASS_SOLOIST_BIN?.trim();
    this.binaryPath = override || path.join(this.spotifyDir, 'bin', 'soloist');
    this.manageBinary = !override;
    this.keyFile = path.join(this.spotifyDir, 'api-key');
    this.dataDir = path.join(this.spotifyDir, 'soloist');
    this.cacheDir = path.join(this.spotifyDir, 'cache');
    this.pidFile = path.join(this.spotifyDir, 'soloist.pid');
    this.updateStampFile = path.join(this.spotifyDir, 'binary-update.json');
    const script = path.join(REPO_ROOT, 'scripts', 'install-spotify.sh');
    this.runUpdate = opts.runUpdate ?? (() => defaultRunUpdate(script));
  }

  // ---------------------------------------------------------------- lifecycle

  /** Read settings and run Soloist if enabled, installed and keyed. */
  start(): void {
    this.started = true;
    this.unwatch ??= this.watchConfig(() => this.reconfigure());
    if (!this.exitHooked) {
      this.exitHooked = true;
      // process.exit() and uncaught exceptions: no time to wait, so SIGKILL now,
      // or PM2's restart would meet an orphaned Soloist on the same data dir.
      this.onProcessExit(() => this.killNow());
    }
    if (!this.updateTimer) {
      this.updateTimer = setInterval(() => this.maybeUpdateBinary(), UPDATE_CHECK_EVERY_MS);
      this.updateTimer.unref?.();
    }
    // A Soloist left by a SIGKILLed backend goes even if this one will not run
    // (disabled, no key, expired): no unmanaged second speaker.
    if (!this.child && this.dying.size === 0) this.reapLeftover();
    this.reconfigure();
    this.maybeUpdateBinary();
  }

  /** Re-read settings; start, restart or stop Soloist to match. */
  reconfigure(): void {
    this.loadSettings();
    if (!this.started) return;
    if (!this.canRun()) {
      if (this.settings.enabled) {
        console.warn(`[Spotify] Enabled, but not starting Soloist (${this.whyNot()})`);
      }
      this.stopChild();
      this.attemptedArgs = null;
      this.notify();
      return;
    }
    const args = JSON.stringify(this.args());
    // Same command line: leave a running child, or a pending backoff restart, alone.
    if (this.childArgs === args && this.child) return this.notify();
    if (this.attemptedArgs === args && this.restartTimer) return this.notify();
    this.stopChild();
    this.failures = 0; // a new command line deserves a fresh start
    this.requestSpawn();
    this.notify();
  }

  /** Stop Soloist and stop restarting it (SIGKILL after a grace period, unref'd). */
  stop(): void {
    this.started = false;
    this.unwatch?.();
    this.unwatch = null;
    if (this.updateTimer) clearInterval(this.updateTimer);
    this.updateTimer = null;
    this.pendingSpawn = false;
    this.stopChild();
  }

  /**
   * Backend shutdown (SIGINT / SIGTERM): SIGTERM, then wait up to `graceMs`
   * for Soloist to exit and SIGKILL its group if it has not. Resolves once it
   * is gone or killed, so the caller can process.exit() afterwards.
   */
  async shutdown(graceMs: number = SHUTDOWN_GRACE_MS): Promise<void> {
    const child = this.child;
    this.stop();
    if (!child) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.signal(child, 'SIGKILL');
        resolve();
      }, graceMs);
      child.on('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /** Synchronous last resort from the process 'exit' hook. */
  killNow(): void {
    this.started = false;
    this.pendingSpawn = false;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    if (this.updateTimer) clearInterval(this.updateTimer);
    this.updateTimer = null;
    const children = [this.child, ...this.dying].filter((c): c is SpotifyChild => c !== null);
    this.child = null;
    this.childArgs = null;
    this.dying.clear();
    this.closeSocket();
    for (const child of children) {
      this.signal(child, 'SIGKILL');
      this.removePidFile(child.pid);
    }
  }

  // ---------------------------------------------------------------- status

  status(): SpotifyStatus {
    if (!this.loaded) this.loadSettings();
    const s = this.shown;
    const item = s.state !== 'stopped' && s.item?.title ? s.item : null;
    const duration = item?.durationMs ?? 0;
    return {
      installed: this.binaryState === 'ok' || this.binaryState === 'expired',
      enabled: this.settings.enabled,
      deviceName: this.settings.deviceName,
      state: s.state,
      track: item
        ? {
            title: item.title,
            artists: item.artists,
            album: item.album,
            coverUrl: item.coverId ? coverPath(item.coverId) : null,
            durationMs: duration,
            positionMs: duration > 0 ? Math.min(s.positionMs, duration) : s.positionMs,
            positionAt: s.positionAt,
          }
        : null,
      idleScreen: this.settings.enabled && this.settings.idleScreen,
      problem: this.problem(),
    };
  }

  /** The normalized `spotify:` settings now in effect. */
  currentSettings(): SpotifySettings {
    if (!this.loaded) this.loadSettings();
    return this.settings;
  }

  /** Cover id of the shown track (the only one the cover proxy serves). */
  currentCoverId(): string | null {
    return this.status().track ? (this.shown.item?.coverId ?? null) : null;
  }

  private problem(): SpotifyProblem | null {
    if (!this.settings.enabled || this.binaryState === 'missing') return null;
    if (this.binaryState === 'broken') return 'failed';
    if (this.expired || this.binaryState === 'expired') return 'expired';
    if (!this.apiKey) return 'no_key';
    // Crash-looping: until a restarted Soloist has its WebSocket up.
    if (this.failures >= FAILED_AFTER && !(this.child && this.socketOpen)) return 'failed';
    if (this.child && this.socketOpen && this.loggedIn === false) return 'login_needed';
    return null;
  }

  // ---------------------------------------------------------------- Soloist events

  /** Apply one Soloist WebSocket message (parsed JSON). */
  handleMessage(message: unknown): void {
    const m = obj(message);
    if (!m) return;
    const now = this.now();
    switch (m.type) {
      case 'auth_state':
        if (typeof m.is_active === 'boolean') this.isActive = m.is_active;
        this.loggedIn = m.logged_in === true;
        if (!this.loggedIn) {
          this.clearPlayback();
          return;
        }
        break;
      case 'playback_state':
        this.applyControl(m);
        this.applyStatus(m.status, now);
        this.applyItem(m.item, now);
        this.applyPosition(m.position, now);
        break;
      case 'track_changed':
        this.applyItem(m.item, now);
        break;
      case 'playback_changed':
        this.applyStatus(m.status, now);
        break;
      case 'position_sync':
        this.applyPosition(m.position, now);
        break;
      case 'error': {
        const message = this.mask(str(m.message)).slice(0, 300);
        console.warn(`[Spotify] Soloist: ${message}`);
        // Errors go only to the client that sent the command: ours, oldest first.
        this.settleCommand(null, new SpotifyCommandError('refused', message));
        return;
      }
      case 'command_result':
        this.settleCommand(str(m.command), null);
        return;
      case 'volume_changed':
        this.applyControl({ volume: m.volume });
        return;
      case 'device_changed':
        this.applyControl({ is_active: m.is_active });
        return;
      default:
        // queue_changed, options_changed, context_changed, ...
        return;
    }
    this.recompute(false);
  }

  private applyControl(m: Record<string, unknown>): void {
    const volume = Number(m.volume);
    if (m.volume !== undefined && Number.isFinite(volume)) {
      this.volume = Math.round(Math.min(100, Math.max(0, volume)));
    }
    if (typeof m.is_active === 'boolean') this.isActive = m.is_active;
    const actions = obj(m.available_actions);
    if (actions) this.actions = new Set(Object.keys(actions));
  }

  // ---------------------------------------------------------------- control (voice assistant)

  controlState(): SpotifyControlState {
    return {
      connected: !!this.child && this.socketOpen,
      loggedIn: this.loggedIn === true,
      isActive: this.isActive,
      volume: this.volume,
      state: playState(this.rawStatus),
      actions: [...this.actions].sort(),
    };
  }

  /**
   * Send one control command. Resolves when Soloist accepts it
   * (command_result: dispatched, not necessarily done); rejects when Soloist
   * is not running or not logged in, refuses it, or does not answer in time.
   */
  sendCommand(command: SoloistCommand, fields: Record<string, unknown> = {}): Promise<void> {
    const socket = this.socket;
    if (!this.child || !socket || !this.socketOpen || !socket.send) {
      return Promise.reject(new SpotifyCommandError('not_running'));
    }
    if (this.loggedIn !== true) return Promise.reject(new SpotifyCommandError('not_logged_in'));
    return new Promise<void>((resolve, reject) => {
      const entry = {
        command,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.pendingCommands = this.pendingCommands.filter((p) => p !== entry);
          reject(new SpotifyCommandError('timeout'));
        }, COMMAND_TIMEOUT_MS),
      };
      entry.timer.unref?.();
      this.pendingCommands.push(entry);
      try {
        socket.send!(JSON.stringify({ type: 'command', command, ...fields }));
      } catch (error) {
        clearTimeout(entry.timer);
        this.pendingCommands = this.pendingCommands.filter((p) => p !== entry);
        reject(new SpotifyCommandError('not_running', (error as Error).message));
      }
    });
  }

  /**
   * command_result for `command` settles the oldest pending one of that name.
   * An error carries no command name: it settles the only pending command, or
   * the one its message names; with several pending and no name it settles
   * none (they time out) rather than fail the wrong one.
   */
  private settleCommand(command: string | null, error: Error | null): void {
    let i: number;
    if (command !== null) {
      i = this.pendingCommands.findIndex((p) => p.command === command);
    } else if (this.pendingCommands.length === 1) {
      i = 0;
    } else {
      const message = error?.message ?? '';
      i = this.pendingCommands.findIndex((p) => message.includes(p.command));
    }
    const entry = i >= 0 ? this.pendingCommands[i] : undefined;
    if (!entry) return;
    this.pendingCommands.splice(i, 1);
    clearTimeout(entry.timer);
    if (error) entry.reject(error);
    else entry.resolve();
  }

  private failPendingCommands(): void {
    const pending = this.pendingCommands;
    this.pendingCommands = [];
    for (const p of pending) {
      clearTimeout(p.timer);
      p.reject(new SpotifyCommandError('not_running'));
    }
  }

  /** Resolves true once Soloist reports playing, false after `ms`. */
  private waitForPlaying(ms: number): Promise<boolean> {
    if (playState(this.rawStatus) === 'playing') return Promise.resolve(true);
    return new Promise((resolve) => {
      const onChange = () => {
        if (playState(this.rawStatus) !== 'playing') return;
        clearTimeout(timer);
        this.off('change', onChange);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.off('change', onChange);
        resolve(playState(this.rawStatus) === 'playing');
      }, ms);
      timer.unref?.();
      this.on('change', onChange);
    });
  }

  /**
   * Start or resume playback. Not covered by Soloist's docs, so defensive:
   * make the mirror the active Connect device first, resume what is loaded,
   * and if nothing starts within PLAY_WAIT_MS play spotify.default_uri (when
   * set) without waiting again ('starting_default'). 'needs_source': nothing
   * to play; start something from the Spotify app once, or set a default URI.
   * Bounded by PLAY_MAX_MS.
   */
  async play(): Promise<'playing' | 'starting_default' | 'needs_source'> {
    if (playState(this.rawStatus) === 'playing') return 'playing';
    if (!this.isActive) {
      await this.sendCommand('activate').catch((error) => {
        if (error instanceof SpotifyCommandError && error.code !== 'refused') throw error;
      });
    }
    if (this.rawStatus === 'paused' || this.actions.has('play') || !this.settings.defaultUri) {
      try {
        await this.sendCommand('play');
        if (await this.waitForPlaying(PLAY_WAIT_MS)) return 'playing';
      } catch (error) {
        if (!(error instanceof SpotifyCommandError) || error.code !== 'refused') throw error;
      }
    }
    if (!this.settings.defaultUri) return 'needs_source';
    await this.sendCommand('play', { uri: this.settings.defaultUri });
    return 'starting_default';
  }

  pause(): Promise<void> {
    return this.sendCommand('pause');
  }

  next(): Promise<void> {
    return this.sendCommand('skip_next');
  }

  previous(): Promise<void> {
    return this.sendCommand('skip_prev');
  }

  setVolume(volume: number): Promise<void> {
    const v = Math.round(Math.min(100, Math.max(0, volume)));
    return this.sendCommand('set_volume', { volume: v }).then(() => {
      this.volume = v; // volume_changed confirms it
    });
  }

  /**
   * A status change re-anchors the position at `now`: where the track has got
   * to so far, running only while Soloist plays (speed 1). A position that
   * follows in the same snapshot replaces it.
   */
  private applyStatus(status: unknown, now: number): void {
    if (
      status !== 'idle' &&
      status !== 'playing' &&
      status !== 'paused' &&
      status !== 'buffering'
    ) {
      return;
    }
    if (status !== this.rawStatus) {
      this.rawPositionMs = this.projectedPosition(now);
      this.rawPositionAt = now;
      this.rawSpeed = status === 'playing' ? 1 : 0;
    }
    this.rawStatus = status;
  }

  /** Position at `now` from the last anchor, clamped to the duration. */
  private projectedPosition(now: number): number {
    let ms = this.rawPositionMs;
    if (this.rawSpeed > 0 && this.rawPositionAt > 0) {
      ms += Math.max(0, now - this.rawPositionAt) * this.rawSpeed;
    }
    const duration = this.rawItem?.durationMs ?? 0;
    return Math.round(duration > 0 ? Math.min(ms, duration) : ms);
  }

  private applyItem(entity: unknown, now: number): void {
    if (!obj(entity)) return;
    const previous = this.rawItem;
    this.rawItem = mergeItem(entity, previous);
    if (this.rawItem && this.rawItem.uri !== previous?.uri) {
      this.rawPositionMs = 0;
      this.rawPositionAt = now;
    }
  }

  private applyPosition(position: unknown, now: number): void {
    const p = obj(position);
    const ms = Number(p?.position_ms);
    if (!p || !Number.isFinite(ms) || ms < 0) return;
    const at = Number(p.timestamp_ms);
    this.rawPositionMs = Math.round(ms);
    // Soloist's timestamp is wall-clock ms; trust it unless the clocks disagree wildly.
    this.rawPositionAt = Number.isFinite(at) && Math.abs(at - now) < DAY_MS ? at : now;
    const speed = Number(p.speed);
    if (Number.isFinite(speed) && speed >= 0) this.rawSpeed = speed;
  }

  private rawShown(): Shown {
    return {
      state: playState(this.rawStatus),
      item: this.rawItem,
      positionMs: this.rawPositionMs,
      positionAt: this.rawPositionAt,
    };
  }

  /**
   * Show the latest state, except that a blank one (idle, an empty uri, an
   * item without a name yet) is held back for BLANK_HOLD_MS: between tracks
   * and contexts Soloist reports those for well under a second.
   */
  private recompute(immediate: boolean): void {
    const next = this.rawShown();
    const hold =
      !immediate && !complete(next) && (complete(this.shown) || next.state !== 'stopped');
    if (!hold) {
      this.clearHold();
      this.shown = next;
    } else if (!this.holdTimer) {
      this.holdTimer = setTimeout(() => {
        this.holdTimer = null;
        this.shown = this.rawShown();
        this.changed();
      }, BLANK_HOLD_MS);
      this.holdTimer.unref?.();
    }
    this.changed();
  }

  private clearHold(): void {
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.holdTimer = null;
  }

  private clearPlayback(): void {
    this.rawStatus = null;
    this.rawItem = null;
    this.rawPositionMs = 0;
    this.rawPositionAt = 0;
    this.rawSpeed = 0;
    this.recompute(true);
  }

  /** After the shown state changed: playback-stop hooks, then 'change'. */
  private changed(): void {
    const playing = this.shown.state === 'playing';
    if (this.wasPlaying && !playing) {
      this.wasPlaying = false;
      if (this.restartForUpdate && this.child) {
        this.restartForUpdate = false;
        console.log('[Spotify] Restarting Soloist on the updated binary');
        this.restartChild();
      }
      this.maybeUpdateBinary();
    }
    this.wasPlaying = playing;
    this.trackStall();
    this.notify();
  }

  /** Arm or clear the stall timer: playing, but the position does not move. */
  private trackStall(): void {
    const stalling = this.shown.state === 'playing' && this.rawSpeed === 0;
    if (!stalling) {
      this.stallSince = null;
      if (this.stallTimer) clearTimeout(this.stallTimer);
      this.stallTimer = null;
      return;
    }
    if (this.stallSince !== null) return;
    this.stallSince = this.now();
    this.stallTimer = setTimeout(() => {
      this.stallTimer = null;
      this.notify();
    }, STALL_MS);
    this.stallTimer.unref?.();
  }

  /**
   * Whether the idle Now Playing screen should keep the display on: enabled
   * with idle_screen, playing a track the screen can show, and not stalled
   * (speed 0) for STALL_MS or more.
   */
  keepsDisplayOn(): boolean {
    const s = this.status();
    const stalled = this.stallSince !== null && this.now() - this.stallSince >= STALL_MS;
    return s.idleScreen && s.state === 'playing' && s.track !== null && !stalled;
  }

  /** 'change' when the status changed; 'display' when keepsDisplayOn() flipped. */
  private notify(): void {
    const status = this.status();
    const json = JSON.stringify(status);
    if (json !== this.lastEmitted) {
      this.lastEmitted = json;
      this.emit('change', status);
    }
    const keepsOn = this.keepsDisplayOn();
    if (keepsOn !== this.lastKeepsOn) {
      this.lastKeepsOn = keepsOn;
      this.emit('display', keepsOn);
    }
  }

  // ---------------------------------------------------------------- settings / binary

  private loadSettings(): void {
    this.loaded = true;
    try {
      this.settings = normalizeSpotifySettings(this.readSettings());
    } catch (error) {
      console.error('[Spotify] Could not read settings:', (error as Error).message);
    }
    this.binaryState = this.resolveBinary();
    this.apiKey = readApiKey(this.keyFile);
  }

  private binaryId(st: fs.Stats | null = this.binaryStat()): string | null {
    return st ? `${st.mtimeMs}:${st.size}:${st.ino}` : null;
  }

  private binaryStat(): fs.Stats | null {
    try {
      const st = fs.statSync(this.binaryPath);
      if (!st.isFile()) return null;
      fs.accessSync(this.binaryPath, fs.constants.X_OK);
      return st;
    } catch {
      return null;
    }
  }

  /** Present, and `-V` exits 0 (once per binary file; a replaced file is checked again). */
  private resolveBinary(): BinaryState {
    const st = this.binaryStat();
    if (!st) return 'missing';
    const key = `${this.binaryPath}:${this.binaryId(st)}`;
    let state = this.binaryChecked.get(key)?.state;
    if (state === undefined) {
      const { code, output } = this.checkBinary(this.binaryPath);
      state = code === 0 ? 'ok' : code === EXIT_EXPIRED ? 'expired' : 'broken';
      this.binaryChecked.set(key, { state, builtAt: parseBuildDate(output) });
      if (state === 'expired') this.expired = true;
      if (state === 'broken') {
        console.error(
          `[Spotify] ${this.binaryPath} does not run (soloist -V: ${code ?? 'no exit code'}); ` +
            'it may need a newer OS (glibc 2.38+). Not starting it'
        );
      }
    }
    return state;
  }

  private canRun(): boolean {
    return this.settings.enabled && this.binaryState === 'ok' && !this.expired && !!this.apiKey;
  }

  private whyNot(): string {
    if (this.binaryState === 'missing') return `no binary at ${this.binaryPath}`;
    if (this.binaryState === 'broken') return 'the binary does not run';
    if (this.expired || this.binaryState === 'expired') return 'this Soloist build has expired';
    if (!this.apiKey) return `no API key in ${this.keyFile}`;
    return 'unknown';
  }

  private args(): string[] {
    return soloistArgs(this.settings, {
      apiKey: this.apiKey ?? '',
      dataDir: this.dataDir,
      cacheDir: this.cacheDir,
    });
  }

  private mask(text: string): string {
    return this.apiKey ? text.split(this.apiKey).join('***') : text;
  }

  // ---------------------------------------------------------------- binary updates

  private readUpdateStamp(): number {
    try {
      const v = Number(JSON.parse(fs.readFileSync(this.updateStampFile, 'utf8')).lastAttempt);
      return Number.isFinite(v) ? v : 0;
    } catch {
      return 0;
    }
  }

  private writeUpdateStamp(at: number): void {
    try {
      fs.mkdirSync(this.spotifyDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(this.updateStampFile, `${JSON.stringify({ lastAttempt: at })}\n`);
    } catch (error) {
      console.warn('[Spotify] Could not record the update attempt:', (error as Error).message);
    }
  }

  /**
   * Run the binary update when the build expired or the file is over 60 days
   * old: at most once per 24 h, never while playing, only while enabled and
   * when the binary is the installer's (not SKYGLASS_SOLOIST_BIN).
   */
  maybeUpdateBinary(): void {
    if (!this.started || this.updating || !this.manageBinary || !this.settings.enabled) return;
    const st = this.binaryStat();
    if (!st) return;
    const now = this.now();
    // Build date from `-V` when it parses (builds expire 90 days after it), else the file's mtime.
    const builtAt = this.binaryChecked.get(`${this.binaryPath}:${this.binaryId(st)}`)?.builtAt;
    const old = now - (builtAt ?? st.mtimeMs) > BINARY_MAX_AGE_MS;
    if (!this.expired && !old) return;
    if (this.shown.state === 'playing' || playState(this.rawStatus) === 'playing') return;
    if (now - this.readUpdateStamp() < UPDATE_MIN_INTERVAL_MS) return;
    this.writeUpdateStamp(now);
    this.updating = true;
    const before = this.binaryId(st);
    console.log(
      `[Spotify] ${this.expired ? 'Soloist build expired' : 'Soloist binary is over 60 days old'}; ` +
        'downloading the current build'
    );
    void this.runUpdate()
      .catch(() => -1)
      .then((code) => {
        this.updating = false;
        if (code !== 0) {
          console.warn(`[Spotify] Binary update failed (exit ${code}); next try in 24 h`);
          this.notify();
          return;
        }
        const after = this.binaryId();
        const replaced = after !== null && after !== before;
        console.log(`[Spotify] Binary update done${replaced ? '' : ' (no new build)'}`);
        if (!replaced && !this.expired) return;
        this.expired = false;
        this.failures = 0;
        if (!this.started) return;
        if (this.child) {
          if (this.shown.state === 'playing') this.restartForUpdate = true;
          else this.restartChild();
        } else {
          this.reconfigure();
        }
        this.notify();
      });
  }

  // ---------------------------------------------------------------- process internals

  /** Signal Soloist's whole process group (falls back to the child alone). */
  private signal(child: SpotifyChild, sig: NodeJS.Signals): void {
    if (typeof child.pid === 'number' && child.pid > 1) {
      try {
        this.processOps.kill(-child.pid, sig);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
      }
    }
    try {
      child.kill(sig);
    } catch {
      // already gone
    }
  }

  /**
   * End a Soloist left by an earlier backend that died without stopping it
   * (SIGKILL, power loss mid-shutdown), with its crashpad helper. The pid file
   * names the group leader we started; the group is killed only if its members
   * are Soloist processes and the leader, if still alive, uses our data dir.
   */
  private reapLeftover(): void {
    let pid: number;
    try {
      pid = Number(fs.readFileSync(this.pidFile, 'utf8').trim());
    } catch {
      return; // no pid file
    }
    const ours = new Set(this.ownPids());
    if (Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid && !ours.has(pid)) {
      try {
        const members = this.processOps.groupMembers(pid).filter((m) => isSoloistCommand(m.args));
        const leader = members.find((m) => m.pid === pid);
        if (members.length > 0 && (!leader || leader.args.includes(`-D ${this.dataDir}`))) {
          console.warn(`[Spotify] Ending Soloist ${pid} left over from an earlier backend`);
          this.processOps.kill(-pid, 'SIGKILL');
        }
      } catch (error) {
        console.warn(`[Spotify] Could not end leftover Soloist ${pid}:`, (error as Error).message);
      }
    }
    this.removePidFile(pid);
  }

  private ownPids(): number[] {
    return [this.child, ...this.dying]
      .map((c) => c?.pid)
      .filter((p): p is number => typeof p === 'number');
  }

  private writePidFile(pid: number | undefined): void {
    if (typeof pid !== 'number') return;
    try {
      fs.writeFileSync(this.pidFile, `${pid}\n`, { mode: 0o600 });
    } catch (error) {
      console.warn('[Spotify] Could not write the Soloist pid file:', (error as Error).message);
    }
  }

  /** Remove the pid file if it still names `pid`. */
  private removePidFile(pid: number | undefined): void {
    try {
      if (Number(fs.readFileSync(this.pidFile, 'utf8').trim()) === pid) fs.rmSync(this.pidFile);
    } catch {
      // gone already
    }
  }

  private childEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...this.baseEnv };
    // PipeWire is found through the runtime dir; PM2 does not always set it.
    if (this.platform === 'linux' && !env.XDG_RUNTIME_DIR && typeof this.uid === 'number') {
      env.XDG_RUNTIME_DIR = `/run/user/${this.uid}`;
    }
    return env;
  }

  /** Spawn now, or once children still shutting down have exited. */
  private requestSpawn(): void {
    if (this.dying.size > 0) {
      this.pendingSpawn = true;
      return;
    }
    this.pendingSpawn = false;
    this.spawnChild();
  }

  private restartChild(): void {
    this.stopChild();
    this.failures = 0;
    this.reconfigure();
  }

  private spawnChild(): void {
    if (!this.started || this.child || !this.canRun()) return;
    const args = this.args();
    this.attemptedArgs = JSON.stringify(args);
    for (const dir of [this.spotifyDir, this.dataDir, this.cacheDir]) {
      try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      } catch {
        // Soloist reports it
      }
    }
    // A stale port from an earlier run must not be mistaken for this one's.
    for (const name of ['ws.port', 'ws.addr']) {
      try {
        fs.rmSync(path.join(this.dataDir, name), { force: true });
      } catch {
        // Soloist rewrites it
      }
    }
    this.reapLeftover();
    let child: SpotifyChild;
    try {
      child = this.spawnFn(this.binaryPath, args, { env: this.childEnv() });
    } catch (error) {
      // Only the message: a spawn error can carry the arguments, and so the key.
      console.error('[Spotify] Could not start Soloist:', this.mask((error as Error).message));
      this.failures++;
      this.scheduleRestart();
      this.notify();
      return;
    }
    this.child = child;
    this.childArgs = this.attemptedArgs;
    this.childStartedAt = this.now();
    this.childBinaryId = this.binaryId();
    this.writePidFile(child.pid);
    console.log(`[Spotify] Soloist started as "${this.settings.deviceName}"`);

    let gone = false;
    const onGone = (code: number | null, reason: string) => {
      if (gone) return;
      gone = true;
      this.removePidFile(child.pid);
      // Whatever is left of its group (the crashpad helper) goes with it.
      this.signal(child, 'SIGKILL');
      this.dying.delete(child);
      if (this.dying.size === 0 && this.pendingSpawn) {
        this.pendingSpawn = false;
        this.spawnChild();
      }
      if (this.child !== child) return; // stopped on purpose
      this.child = null;
      this.childArgs = null;
      this.closeSocket();
      this.loggedIn = null;
      this.clearPlayback();
      console.warn(`[Spotify] Soloist ${reason}`);
      const healthy = this.now() - this.childStartedAt >= HEALTHY_RUN_MS;
      if (code === EXIT_EXPIRED) {
        const current = this.binaryId();
        if (!current || current === this.childBinaryId) {
          // Expired: no restart until a new build is in place.
          this.expired = true;
          this.notify();
          this.maybeUpdateBinary();
          return;
        }
        // The binary was replaced while this one ran: start the new one.
      }
      if (healthy) this.failures = 0;
      this.failures++;
      this.scheduleRestart();
      this.notify();
    };
    child.on('exit', (code, sig) => onGone(code, `exited (${sig ?? `code ${code}`})`));
    child.on('error', (error) => onGone(null, `failed: ${this.mask(error.message)}`));
    const log = (chunk: Buffer | string) => {
      for (const line of String(chunk).split('\n')) {
        if (line.trim()) console.log(`[Spotify] ${this.mask(line.trim()).slice(0, 500)}`);
      }
    };
    child.stdout?.on('data', log);
    child.stderr?.on('data', log);
    this.waitForPort(child, 0);
  }

  /** Backoff restart: 2 s after the first failure in a row, doubling up to a minute. */
  private scheduleRestart(): void {
    if (!this.started || this.restartTimer) return;
    const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, this.failures - 1));
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (!this.started || this.child) return;
      this.loadSettings();
      if (this.canRun()) this.requestSpawn();
      this.notify();
    }, delay);
    this.restartTimer.unref?.();
  }

  private stopChild(): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.pendingSpawn = false;
    const child = this.child;
    this.child = null;
    this.childArgs = null;
    this.closeSocket();
    this.loggedIn = null;
    if (child) {
      // Until it exits, killNow() (process 'exit' hook) can still SIGKILL it.
      this.dying.add(child);
      this.signal(child, 'SIGTERM');
      const force = setTimeout(() => this.signal(child, 'SIGKILL'), KILL_GRACE_MS);
      force.unref?.();
      child.on('exit', () => clearTimeout(force));
    }
    this.clearPlayback();
  }

  // ---------------------------------------------------------------- WebSocket

  private readPort(): number | null {
    try {
      return parseWsPort(fs.readFileSync(path.join(this.dataDir, 'ws.port'), 'utf8'));
    } catch {
      return null;
    }
  }

  /** Poll <data dir>/ws.port until Soloist has written it, then connect. */
  private waitForPort(child: SpotifyChild, tries: number): void {
    if (this.child !== child) return;
    const port = this.readPort();
    if (port) {
      this.openSocket(child, port);
      return;
    }
    const slow = tries - PORT_POLL_FAST_TRIES;
    if (slow === 0) {
      console.warn('[Spotify] Soloist has not written ws.port yet; still waiting');
    }
    const delay =
      slow < 0
        ? PORT_POLL_FAST_MS
        : Math.min(PORT_POLL_MAX_MS, PORT_POLL_SLOW_MS * 2 ** Math.min(slow, 10));
    this.socketTimer = setTimeout(() => this.waitForPort(child, tries + 1), delay);
    this.socketTimer.unref?.();
  }

  private openSocket(child: SpotifyChild, port: number): void {
    if (this.child !== child) return;
    let socket: SoloistSocket;
    try {
      socket = this.connect(`ws://127.0.0.1:${port}`);
    } catch (error) {
      console.warn('[Spotify] Could not open the Soloist WebSocket:', (error as Error).message);
      this.retrySocket(child, port);
      return;
    }
    this.socket = socket;
    socket.on('open', () => {
      if (this.socket !== socket) return;
      this.socketOpen = true;
      this.socketFailures = 0;
      this.notify();
    });
    socket.on('message', (data: unknown) => {
      if (this.socket !== socket) return;
      const text = typeof data === 'string' ? data : String(data);
      // The queue can be hundreds of kB and is not used.
      if (text.startsWith('{"type":"queue_changed"')) return;
      let message: unknown;
      try {
        message = JSON.parse(text);
      } catch {
        return;
      }
      this.handleMessage(message);
    });
    socket.on('error', (error: Error) => {
      if (this.socket === socket && this.socketFailures === 0) {
        console.warn('[Spotify] Soloist WebSocket:', error.message);
      }
    });
    socket.on('close', () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.socketOpen = false;
      this.failPendingCommands();
      this.loggedIn = null;
      // Blank, but held: a reconnect within BLANK_HOLD_MS gets a fresh snapshot.
      this.rawStatus = null;
      this.rawItem = null;
      this.recompute(false);
      this.retrySocket(child, port);
    });
  }

  private retrySocket(child: SpotifyChild, port: number): void {
    if (this.child !== child) return;
    const delay = Math.min(WS_RETRY_MAX_MS, WS_RETRY_BASE_MS * 2 ** this.socketFailures);
    this.socketFailures++;
    if (this.socketTimer) clearTimeout(this.socketTimer);
    this.socketTimer = setTimeout(() => {
      this.socketTimer = null;
      // Soloist keeps its port for its lifetime, but read it again in case.
      this.openSocket(child, this.readPort() ?? port);
    }, delay);
    this.socketTimer.unref?.();
  }

  private closeSocket(): void {
    this.failPendingCommands();
    if (this.socketTimer) clearTimeout(this.socketTimer);
    this.socketTimer = null;
    const socket = this.socket;
    this.socket = null;
    this.socketOpen = false;
    this.socketFailures = 0;
    if (socket) {
      try {
        socket.terminate();
      } catch {
        // already closed
      }
    }
  }
}

// ---------------------------------------------------------------- cover proxy

const COVER_MAX_BYTES = 2 * 1024 * 1024;

export interface CoverImage {
  body: Buffer;
  contentType: string;
}

/**
 * Fetch one cover from Spotify's image host. The URL is built from a
 * validated 40-hex file id, so nothing but https://i.scdn.co/image/ is ever
 * requested; redirects are refused.
 */
export async function fetchCover(id: string): Promise<CoverImage> {
  if (!COVER_ID_RE.test(id)) throw new Error('Invalid cover id');
  const res = await fetch(`${COVER_HOST}${id}`, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(8_000),
    redirect: 'error',
  });
  if (!res.ok) throw new Error(`Cover HTTP ${res.status}`);
  const contentType = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (!/^image\/(jpeg|png|webp|gif)$/.test(contentType)) throw new Error('Cover is not an image');
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > COVER_MAX_BYTES) throw new Error('Cover too large');
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = res.body?.getReader();
  for (;;) {
    if (!reader) break;
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > COVER_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error('Cover too large');
    }
    chunks.push(value);
  }
  return { body: Buffer.concat(chunks), contentType };
}

export const spotifyService = new SpotifyService();
