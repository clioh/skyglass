/**
 * Voice assistant, opt-in (like the Spotify speaker).
 *
 * When config `voice.enabled` is true and the listener is installed, the
 * backend runs the Python listener (packages/voice/listener.py) as a child
 * process (not a PM2 app), restarts it with backoff when it exits and stops
 * it on shutdown. The listener does microphone capture, wake word,
 * speech-to-text and text-to-speech on the device. The backend owns
 * everything else: the state, what a transcript means (voice-commands.ts),
 * running the action and composing the reply.
 *
 * Files:
 *   packages/voice/listener.py      the listener (cwd packages/voice)
 *   packages/voice/venv/bin/python  its interpreter (SKYGLASS_VOICE_PYTHON
 *                                   overrides; PATH is never searched)
 *   data/voice/                     (SKYGLASS_VOICE_DIR overrides)
 *     models/        the listener's models (--models-dir)
 *     api-key        optional Anthropic API key, one line, mode 600
 *     listener.pid   pid of the child we started, to reap it after a hard kill
 *
 * "Installed" = the interpreter exists and `python listener.py --check`
 * exits 0. The result is cached per interpreter / listener file and checked
 * again on every config change.
 *
 * Stdio protocol, JSON Lines (the listener's stderr is its log):
 *   listener → backend (stdout)
 *     {"event":"ready","wake_word":"hey mirror","input":"<device>"}
 *     {"event":"wake"}                       wake word heard, recording the command
 *     {"event":"utterance","text":"..."}     transcription done ("" = nothing heard);
 *                                            audio is ignored until say / resume
 *     {"event":"spoke","id":3}               finished speaking say id 3
 *     {"event":"error","code":"no_microphone"|"audio"|"model","message":"..."}
 *     {"event":"microphone","input":"<device name>"}  a missing microphone is back
 *   backend → listener (stdin)
 *     {"cmd":"listen","on":true|false}       open / close the microphone (starts closed)
 *     {"cmd":"say","id":3,"text":"..."}      speak, emit spoke, wait for the wake word again
 *     {"cmd":"resume"}                       wait for the wake word again without speaking
 *   The listener exits when its stdin closes.
 *
 * The listener runs as its own process group, and the whole group is signalled.
 * Exit status 2 is a startup error (bad wake phrase, model): it is not
 * restarted until the settings or the install change.
 *
 * Privacy: transcripts and replies (to-do items, calendar titles) are not
 * logged; only the action and lengths. SKYGLASS_VOICE_DEBUG=1 logs the text.
 */

import { EventEmitter } from 'events';
import { spawn as nodeSpawn, execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { configEvents, loadConfig } from '../config/index.js';
import { SPOTLIGHT_MS } from './voice-actions.js';
import type { CommandOutcome, CommandRunner } from './voice-commands.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../../..');

// ---------------------------------------------------------------- config

export interface VoiceSettings {
  enabled: boolean;
  wakeWord: string;
  /** Microphone name; '' = the default input. */
  inputDevice: string;
  /** Speaker name; '' = the default output. */
  outputDevice: string;
  /** The microphone is only open while someone is at the mirror. */
  requirePresence: boolean;
  /** false = replies are shown on the glass only. */
  speakReplies: boolean;
  /** Claude model for stage two (only used when data/voice/api-key exists). */
  model: string;
}

export const DEFAULT_WAKE_WORD = 'hey mirror';
export const DEFAULT_MODEL = 'claude-opus-5-5';

/** A value that cannot be read as a command line flag. */
function argValue(value: string): string {
  return value.trim().replace(/^-+/, '').trim();
}

/**
 * Wake word as the settings API accepts it: 2-4 words of letters and
 * apostrophes, at most 40 characters, lower case. Null when it is not one.
 */
export function normalizeWakeWord(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const w = value.trim().toLowerCase().replace(/\s+/g, ' ');
  if (w.length === 0 || w.length > 40) return null;
  // Same rule as packages/voice/wake.py (the speech model is English only):
  // letters a-z, at least 6 of them; two to four words here.
  if (!/^[a-z]+(?: [a-z]+){1,3}$/.test(w)) return null;
  if (w.replace(/ /g, '').length < 6) return null;
  return w;
}

/** The `voice:` config block, with anything missing or invalid replaced by its default. */
export function normalizeVoiceSettings(raw: unknown): VoiceSettings {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const device = (v: unknown) => (typeof v === 'string' ? argValue(v).slice(0, 128) : '');
  const model = typeof r.model === 'string' ? r.model.trim() : '';
  return {
    enabled: r.enabled === true,
    wakeWord: normalizeWakeWord(r.wake_word) ?? DEFAULT_WAKE_WORD,
    inputDevice: device(r.input_device),
    outputDevice: device(r.output_device),
    requirePresence: r.require_presence !== false,
    speakReplies: r.speak_replies !== false,
    model: /^[a-z0-9][a-z0-9._-]{0,63}$/.test(model) ? model : DEFAULT_MODEL,
  };
}

// ---------------------------------------------------------------- status

export type VoiceState = 'off' | 'standby' | 'idle' | 'listening' | 'thinking' | 'speaking';
export type VoiceProblem = 'no_microphone' | 'failed';

export interface VoiceStatus {
  /** The listener's interpreter exists and `listener.py --check` exits 0. */
  installed: boolean;
  enabled: boolean;
  state: VoiceState;
  /** For the on-glass hint. */
  wakeWord: string;
  /** What was heard in the current or last exchange (kept ~8 s after it ends). */
  transcript: string | null;
  /** What is being said or shown. */
  reply: string | null;
  /** Widget to show large on the mirror, until epoch ms. */
  spotlight: { module: string; until: number } | null;
  problem: VoiceProblem | null;
}

// ---------------------------------------------------------------- process

/** The part of ChildProcess the service uses (tests pass a fake). */
export interface VoiceChild {
  readonly pid?: number;
  readonly stdin?: NodeJS.WritableStream | null;
  readonly stdout?: NodeJS.ReadableStream | null;
  readonly stderr?: NodeJS.ReadableStream | null;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: 'error', listener: (error: Error) => void): this;
}

export type VoiceSpawnFn = (
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; cwd: string }
) => VoiceChild;

const defaultSpawn: VoiceSpawnFn = (command, args, options) =>
  nodeSpawn(command, args, {
    env: options.env,
    cwd: options.cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true,
  });

/** Result of `python listener.py --check`: exit code (null: did not run / timed out) and stdout. */
export interface InstallCheck {
  code: number | null;
  output: string;
}

export type InstallCheckFn = (
  python: string,
  options: { cwd: string; env: NodeJS.ProcessEnv; args?: string[]; timeoutMs?: number }
) => Promise<InstallCheck>;

const CHECK_TIMEOUT_MS = 30_000;
/** `listener.py --check --wake-word <phrase>` from PUT /api/voice/settings. */
export const WAKE_CHECK_TIMEOUT_MS = 15_000;
/** Listener exit status for a startup error it will repeat (bad phrase, model). */
export const EXIT_STARTUP = 2;

const defaultCheckInstall: InstallCheckFn = (python, options) =>
  new Promise((resolve) => {
    let out = '';
    let done = false;
    const finish = (r: InstallCheck) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    let child: ReturnType<typeof nodeSpawn>;
    try {
      child = nodeSpawn(python, ['listener.py', '--check', ...(options.args ?? [])], {
        cwd: options.cwd,
        env: options.env,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      resolve({ code: null, output: '' });
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ code: null, output: out });
    }, options.timeoutMs ?? CHECK_TIMEOUT_MS);
    child.stdout?.on('data', (chunk) => {
      if (out.length < 8192) out += String(chunk);
    });
    child.on('error', () => finish({ code: null, output: out }));
    child.on('close', (code) => finish({ code, output: out }));
  });

/** OS process operations used to stop the listener and to find one left by an earlier backend. */
export interface ProcessOps {
  groupMembers(pgid: number): Array<{ pid: number; args: string }>;
  kill(pid: number, signal: NodeJS.Signals): void;
}

const defaultProcessOps: ProcessOps = {
  groupMembers(pgid) {
    try {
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

/** A command line running listener.py (argv[1] of the interpreter). */
export function isListenerCommand(commandLine: string | null): boolean {
  if (!commandLine) return false;
  return commandLine
    .trim()
    .split(/\s+/)
    .slice(0, 3)
    .some((token) => path.basename(token) === 'listener.py');
}

/** Listener command line for these settings. */
export function listenerArgs(settings: VoiceSettings, modelsDir: string): string[] {
  const args = ['listener.py', '--wake-word', settings.wakeWord];
  if (settings.inputDevice) args.push('--input-device', settings.inputDevice);
  if (settings.outputDevice) args.push('--output-device', settings.outputDevice);
  args.push('--models-dir', modelsDir);
  return args;
}

/** First line of the key file, or null when missing or not key-shaped. Never logged. */
export function readKeyFile(file: string): string | null {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const key = text.split('\n')[0]?.trim() ?? '';
  return /^[\x21-\x7e]{8,512}$/.test(key) && !key.startsWith('-') ? key : null;
}

/** One parsed listener event, or null for an unparseable line. */
export function parseListenerLine(line: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(line) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const BACKOFF_BASE_MS = 2_000;
const BACKOFF_MAX_MS = 60_000;
const HEALTHY_RUN_MS = 60_000;
const FAILED_AFTER = 2;
const KILL_GRACE_MS = 3_000;
const SHUTDOWN_GRACE_MS = 1_000;
/** Longest stdout line read from the listener; longer ones are dropped. */
export const MAX_LINE = 16 * 1024;
const MAX_TRANSCRIPT = 300;
/** Recording a command after the wake word (the listener should be far quicker). */
export const LISTEN_TIMEOUT_MS = 20_000;
/** Interpreting and running an action. */
export const THINK_TIMEOUT_MS = 15_000;
/** How long transcript and reply stay on the glass after an exchange. */
export const LINGER_MS = 8_000;

/** Upper bound for speaking `text`: 5 s plus about 0.6 s a word, at most a minute. */
export function speakTimeoutMs(text: string): number {
  const words = text.split(/\s+/).filter(Boolean).length;
  return Math.min(60_000, 5_000 + words * 600);
}

/** The command may still complete (it cannot be cancelled), so this does not say it failed. */
export const TIMEOUT_REPLY = 'That is taking longer than usual. It may still go through.';
export const FAILED_REPLY = 'Sorry, something went wrong.';

/** POST /api/voice/command refused: voice is off, or an exchange is in progress. */
export class VoiceUnavailableError extends Error {
  constructor(readonly reason: 'disabled' | 'busy') {
    super(reason === 'disabled' ? 'Voice assistant is disabled' : 'Voice assistant is busy');
    this.name = 'VoiceUnavailableError';
  }
}

/**
 * Lowers the music while someone talks to the mirror (voice-deps.ts,
 * createSpotifyControl). duck() resolves the volume to restore, or null when
 * nothing was lowered; restore() gets the action that ran (null if none).
 */
export interface VoiceDucker {
  duck(): Promise<number | null>;
  restore(previous: number, action: string | null): Promise<void>;
}

export interface VoiceServiceOptions {
  /** Current config `voice:` block (raw YAML). Default: loadConfig().voice. */
  readSettings?: () => unknown;
  spawn?: VoiceSpawnFn;
  /** Environment that may hold SKYGLASS_VOICE_PYTHON / SKYGLASS_VOICE_DIR (default: process.env). */
  env?: NodeJS.ProcessEnv;
  /** packages/voice. */
  packageDir?: string;
  /** data/voice (default: SKYGLASS_VOICE_DIR, else <repo>/data/voice). */
  voiceDir?: string;
  checkInstall?: InstallCheckFn;
  now?: () => number;
  watchConfig?: (onChange: () => void) => () => void;
  processOps?: ProcessOps;
  onProcessExit?: (fn: () => void) => void;
  /** Whether someone is at the mirror (default: nobody until wired by server.ts). */
  isPresent?: () => boolean;
  ducker?: VoiceDucker;
  platform?: NodeJS.Platform;
  uid?: number;
}

type Phase = 'listening' | 'thinking' | 'speaking';

/**
 * Owns the listener child and the exchange state machine. Emits 'change'
 * with the new VoiceStatus whenever the status changes, and 'display' when
 * keepsDisplayOn() flips.
 */
export class VoiceService extends EventEmitter {
  private readonly readSettings: () => unknown;
  private readonly spawnFn: VoiceSpawnFn;
  private readonly checkInstall: InstallCheckFn;
  private readonly now: () => number;
  private readonly watchConfig: (onChange: () => void) => () => void;
  private readonly processOps: ProcessOps;
  private readonly onProcessExit: (fn: () => void) => void;
  private readonly platform: NodeJS.Platform;
  private readonly uid: number | undefined;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private isPresent: () => boolean;
  private runner: CommandRunner | null = null;
  private ducker: VoiceDucker | null;
  /** The duck of the current spoken exchange, and the action it ran. */
  private duckPromise: Promise<number | null> | null = null;
  private duckAction: string | null = null;

  readonly packageDir: string;
  readonly pythonPath: string;
  readonly voiceDir: string;
  readonly modelsDir: string;
  readonly apiKeyFile: string;
  readonly pidFile: string;

  private settings: VoiceSettings = normalizeVoiceSettings(undefined);
  private loaded = false;
  private started = false;
  private exitHooked = false;
  private unwatch: (() => void) | null = null;

  /** Install check: result for `checkedKey`, a check in flight, and whether to check again. */
  private installed = false;
  private checkedKey: string | null = null;
  private checking: string | null = null;
  private recheck = false;

  private child: VoiceChild | null = null;
  private readonly dying = new Set<VoiceChild>();
  private pendingSpawn = false;
  private childArgs: string | null = null;
  private attemptedArgs: string | null = null;
  private childStartedAt = 0;
  private failures = 0;
  private restartTimer: NodeJS.Timeout | null = null;

  /** The listener sent `ready` (since its last start). */
  private ready = false;
  /** What we last told the listener about the microphone. */
  private micOpen = false;
  private problemCode: 'no_microphone' | null = null;
  /** Command line + install the listener exited 2 on: not retried until either changes. */
  private fatal: string | null = null;
  /** SKYGLASS_VOICE_DEBUG=1: log transcripts and replies. */
  private readonly debug: boolean;
  private readonly unknownLogged = new Set<string>();

  private phase: Phase | null = null;
  private transcript: string | null = null;
  private reply: string | null = null;
  /** Id of the current exchange (also the `say` id). */
  private exchangeId = 0;
  private phaseTimer: NodeJS.Timeout | null = null;
  private lingerTimer: NodeJS.Timeout | null = null;
  private spotlight: { module: string; until: number } | null = null;
  private spotlightTimer: NodeJS.Timeout | null = null;

  private lastEmitted = '';
  private lastKeepsOn = false;

  constructor(opts: VoiceServiceOptions = {}) {
    super();
    this.readSettings = opts.readSettings ?? (() => loadConfig().voice);
    this.spawnFn = opts.spawn ?? defaultSpawn;
    this.checkInstall = opts.checkInstall ?? defaultCheckInstall;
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
    this.isPresent = opts.isPresent ?? (() => false);
    this.ducker = opts.ducker ?? null;
    this.debug = this.baseEnv.SKYGLASS_VOICE_DEBUG === '1';

    this.packageDir = opts.packageDir ?? path.join(REPO_ROOT, 'packages', 'voice');
    this.pythonPath =
      this.baseEnv.SKYGLASS_VOICE_PYTHON?.trim() ||
      path.join(this.packageDir, 'venv', 'bin', 'python');
    this.voiceDir =
      opts.voiceDir ??
      (this.baseEnv.SKYGLASS_VOICE_DIR?.trim() || path.join(REPO_ROOT, 'data', 'voice'));
    this.modelsDir = path.join(this.voiceDir, 'models');
    this.apiKeyFile = path.join(this.voiceDir, 'api-key');
    this.pidFile = path.join(this.voiceDir, 'listener.pid');
  }

  // ---------------------------------------------------------------- wiring

  /** How a transcript becomes a reply (voice-commands.ts). */
  setCommandRunner(runner: CommandRunner): void {
    this.runner = runner;
  }

  setPresence(isPresent: () => boolean): void {
    this.isPresent = isPresent;
  }

  setDucker(ducker: VoiceDucker | null): void {
    this.ducker = ducker;
  }

  /** Someone arrived or left: open or close the microphone (voice.require_presence). */
  presenceChanged(): void {
    this.syncMic();
    this.notify();
  }

  currentSettings(): VoiceSettings {
    if (!this.loaded) this.loadSettings();
    return this.settings;
  }

  hasApiKey(): boolean {
    return readKeyFile(this.apiKeyFile) !== null;
  }

  readApiKey(): string | null {
    return readKeyFile(this.apiKeyFile);
  }

  // ---------------------------------------------------------------- lifecycle

  start(): void {
    this.started = true;
    this.unwatch ??= this.watchConfig(() => {
      this.recheck = true;
      this.reconfigure();
    });
    if (!this.exitHooked) {
      this.exitHooked = true;
      this.onProcessExit(() => this.killNow());
    }
    if (!this.child && this.dying.size === 0) this.reapLeftover();
    this.reconfigure();
  }

  /** Re-read settings; start, restart or stop the listener to match. */
  reconfigure(): void {
    this.loadSettings();
    if (!this.started) return this.notify();
    if (!this.settings.enabled) {
      this.stopChild();
      this.attemptedArgs = null;
      return this.notify();
    }
    const key = this.installKey();
    if (key === null) {
      this.installed = false;
      this.checkedKey = null;
      console.warn(`[Voice] Enabled, but the listener is not installed (no ${this.pythonPath})`);
      this.stopChild();
      return this.notify();
    }
    if (this.checkedKey !== key || this.recheck) {
      this.recheck = false;
      this.runInstallCheck(key);
      // A running listener keeps running until the check says otherwise, and
      // follows a require_presence change at once.
      this.syncMic();
      return this.notify();
    }
    if (!this.installed) {
      this.stopChild();
      return this.notify();
    }
    const args = JSON.stringify(listenerArgs(this.settings, this.modelsDir));
    if (this.fatal === `${key}|${args}`) {
      // Exited 2 on these settings: wait for a change instead of looping.
      this.stopChild();
      return this.notify();
    }
    this.fatal = null;
    if (this.childArgs === args && this.child) {
      this.syncMic();
      return this.notify();
    }
    if (this.attemptedArgs === args && this.restartTimer) return this.notify();
    this.stopChild();
    this.failures = 0;
    this.requestSpawn();
    this.notify();
  }

  /** Run `listener.py --check` now, ignoring the cache. Resolves `installed`. */
  async checkInstalledNow(): Promise<boolean> {
    this.loadSettings();
    const key = this.installKey();
    if (key === null) {
      this.installed = false;
      this.checkedKey = null;
      this.notify();
      return false;
    }
    await this.check(key);
    return this.installed;
  }

  /**
   * Installed, judged now: the last --check passed for the interpreter and
   * listener files that are there now (no new --check is run).
   */
  installedNow(): boolean {
    const key = this.installKey();
    return key !== null && this.installed && this.checkedKey === key;
  }

  /**
   * Ask the installed listener whether it can use `phrase`
   * (`listener.py --check --wake-word <phrase>`). Null when it can; otherwise
   * a message for the person (the listener's own, cleaned up).
   */
  async checkWakeWord(phrase: string): Promise<string | null> {
    let result: InstallCheck;
    try {
      result = await this.checkInstall(this.pythonPath, {
        cwd: this.packageDir,
        env: this.childEnv(),
        args: ['--wake-word', phrase],
        timeoutMs: WAKE_CHECK_TIMEOUT_MS,
      });
    } catch {
      result = { code: null, output: '' };
    }
    if (result.code === 0) return null;
    if (result.code === null) return 'The mirror could not check that wake phrase. Try again.';
    const first = parseListenerLine(result.output.split('\n').find((l) => l.trim()) ?? '');
    const error = typeof first?.error === 'string' ? first.error : '';
    const clean = error
      .replace(/[^\p{L}\p{N}\s'",.:;!?()-]/gu, '')
      .trim()
      .slice(0, 200);
    return clean || 'The mirror cannot use that wake phrase. Try another one.';
  }

  private runInstallCheck(key: string): void {
    if (this.checking === key) return;
    void this.check(key).then(() => {
      if (this.started) this.reconfigure();
    });
  }

  private async check(key: string): Promise<void> {
    this.checking = key;
    let result: InstallCheck;
    try {
      result = await this.checkInstall(this.pythonPath, {
        cwd: this.packageDir,
        env: this.childEnv(),
      });
    } catch {
      result = { code: null, output: '' };
    }
    if (this.checking === key) this.checking = null;
    const ok = result.code === 0;
    if (!ok && (this.installed || this.checkedKey !== key)) {
      console.warn(
        `[Voice] listener.py --check failed (${result.code ?? 'did not finish'}); not starting the listener`
      );
    }
    this.installed = ok;
    this.checkedKey = key;
    this.notify();
  }

  /** Identity of the interpreter and listener files, or null when either is missing. */
  private installKey(): string | null {
    try {
      const py = fs.statSync(this.pythonPath);
      if (!py.isFile()) return null;
      fs.accessSync(this.pythonPath, fs.constants.X_OK);
      const listener = fs.statSync(path.join(this.packageDir, 'listener.py'));
      if (!listener.isFile()) return null;
      return `${this.pythonPath}:${py.mtimeMs}:${py.size}:${listener.mtimeMs}:${listener.size}`;
    } catch {
      return null;
    }
  }

  stop(): void {
    this.started = false;
    this.unwatch?.();
    this.unwatch = null;
    this.pendingSpawn = false;
    this.stopChild();
    this.abortExchange();
  }

  /** Backend shutdown: close stdin, SIGTERM, then SIGKILL the group after `graceMs`. */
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
    const children = [this.child, ...this.dying].filter((c): c is VoiceChild => c !== null);
    this.child = null;
    this.childArgs = null;
    this.dying.clear();
    for (const child of children) {
      this.signal(child, 'SIGKILL');
      this.removePidFile(child.pid);
    }
  }

  // ---------------------------------------------------------------- status

  status(): VoiceStatus {
    if (!this.loaded) this.loadSettings();
    return {
      installed: this.installed,
      enabled: this.settings.enabled,
      state: this.state(),
      wakeWord: this.settings.wakeWord,
      transcript: this.transcript,
      reply: this.reply,
      spotlight: this.spotlight,
      problem: this.problem(),
    };
  }

  private state(): VoiceState {
    if (this.phase) return this.phase;
    if (!this.child || !this.ready) return 'off';
    return this.micOpen ? 'idle' : 'standby';
  }

  private problem(): VoiceProblem | null {
    if (!this.settings.enabled) return null;
    if (this.problemCode === 'no_microphone' && this.child) return 'no_microphone';
    if (this.fatal) return 'failed';
    if (this.failures >= FAILED_AFTER && !(this.child && this.ready)) return 'failed';
    return null;
  }

  /** An exchange, its lingering reply or a spotlight keeps the display on. */
  keepsDisplayOn(): boolean {
    return this.phase !== null || this.lingerTimer !== null || this.spotlight !== null;
  }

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

  private loadSettings(): void {
    this.loaded = true;
    try {
      this.settings = normalizeVoiceSettings(this.readSettings());
    } catch (error) {
      console.error('[Voice] Could not read settings:', (error as Error).message);
    }
  }

  // ---------------------------------------------------------------- listener events

  /** One line of the listener's stdout. */
  handleLine(child: VoiceChild | null, line: string): void {
    if (child !== null && child !== this.child) return;
    const text = line.trim();
    if (!text) return;
    const event = parseListenerLine(text);
    if (!event) {
      if (!this.unknownLogged.has('<unparseable>')) {
        this.unknownLogged.add('<unparseable>');
        console.warn(
          `[Voice] Ignoring a line from the listener that is not JSON (${text.length} chars)`
        );
      }
      return;
    }
    this.handleEvent(event);
  }

  /** One parsed listener event. */
  handleEvent(event: Record<string, unknown>): void {
    switch (event.event) {
      case 'ready': {
        this.ready = true;
        this.problemCode = null;
        this.micOpen = false; // the listener starts with the microphone closed
        const input = typeof event.input === 'string' ? event.input.slice(0, 120) : 'default input';
        console.log(`[Voice] Listener ready: "${this.settings.wakeWord}" on ${input}`);
        this.syncMic();
        break;
      }
      case 'wake':
        this.onWake();
        break;
      case 'utterance':
        this.onUtterance(typeof event.text === 'string' ? event.text : '');
        break;
      case 'spoke':
        if (this.phase === 'speaking' && event.id === this.exchangeId) this.endExchange(true);
        break;
      case 'microphone':
        // A microphone that was missing has been opened (plugged in later).
        if (this.problemCode === 'no_microphone') {
          this.problemCode = null;
          console.log('[Voice] Microphone found');
        }
        break;
      case 'error': {
        const code = typeof event.code === 'string' ? event.code : 'unknown';
        const message = typeof event.message === 'string' ? event.message.slice(0, 300) : '';
        console.warn(`[Voice] Listener error ${code}${message ? `: ${message}` : ''}`);
        if (code === 'no_microphone') this.problemCode = 'no_microphone';
        break;
      }
      default: {
        const name = String(event.event).slice(0, 40);
        if (!this.unknownLogged.has(name)) {
          this.unknownLogged.add(name);
          console.warn(`[Voice] Ignoring unknown listener event "${name}"`);
        }
        return;
      }
    }
    this.notify();
  }

  private onWake(): void {
    if (this.phase === 'thinking' || this.phase === 'speaking') return;
    this.clearLinger();
    this.phase = 'listening';
    this.transcript = null;
    this.reply = null;
    const id = ++this.exchangeId;
    // Music playing: lower it while they talk; endExchange / abortExchange restore it.
    if (this.ducker && !this.duckPromise) {
      this.duckAction = null;
      this.duckPromise = this.ducker.duck().catch(() => null);
    }
    this.armPhase(LISTEN_TIMEOUT_MS, () => {
      if (this.phase !== 'listening' || this.exchangeId !== id) return;
      console.warn('[Voice] No transcript after the wake word; going back to waiting');
      this.send({ cmd: 'resume' });
      this.endExchange(false);
    });
  }

  private onUtterance(raw: string): void {
    if (this.phase === 'thinking' || this.phase === 'speaking') {
      // Busy with another exchange (a typed command): the listener would stay
      // deaf until say / resume, so let it go back to waiting.
      console.warn('[Voice] Dropping an utterance that arrived during another exchange');
      this.send({ cmd: 'resume' });
      return;
    }
    const text = raw.replace(/\s+/g, ' ').trim().slice(0, MAX_TRANSCRIPT);
    if (!text) {
      this.send({ cmd: 'resume' });
      if (this.phase === 'listening') this.endExchange(false);
      return;
    }
    void this.process(text, 'voice');
  }

  /**
   * A text command (POST /api/voice/command): the same path as a spoken one,
   * spoken aloud too when the listener runs and voice.speak_replies is on.
   */
  async command(text: string): Promise<CommandOutcome> {
    if (!this.loaded) this.loadSettings();
    if (!this.settings.enabled) throw new VoiceUnavailableError('disabled');
    if (this.phase !== null) throw new VoiceUnavailableError('busy');
    return this.process(text.replace(/\s+/g, ' ').trim().slice(0, MAX_TRANSCRIPT), 'text');
  }

  private async process(text: string, source: 'voice' | 'text'): Promise<CommandOutcome> {
    // A spoken command continues the exchange its wake word opened.
    const id =
      source === 'voice' && this.phase === 'listening' ? this.exchangeId : ++this.exchangeId;
    this.clearPhaseTimer();
    this.clearLinger();
    this.phase = 'thinking';
    this.transcript = text;
    this.reply = null;
    console.log(
      this.debug
        ? `[Voice] Heard (${source}): "${text}"`
        : `[Voice] Command (${source}, ${text.length} chars)`
    );
    this.notify();

    let outcome: CommandOutcome;
    try {
      outcome = await this.withTimeout(
        this.runner
          ? this.runner(text)
          : Promise.resolve({ reply: FAILED_REPLY, action: 'unsupported' }),
        THINK_TIMEOUT_MS
      );
    } catch (error) {
      console.error('[Voice] Command failed:', (error as Error).message);
      outcome = { reply: FAILED_REPLY, action: 'unsupported' };
    }
    if (this.exchangeId !== id || this.phase !== 'thinking') return outcome; // stopped meanwhile
    console.log(
      this.debug
        ? `[Voice] ${outcome.action}: "${outcome.reply.slice(0, 200)}"`
        : `[Voice] Ran ${outcome.action} (reply ${outcome.reply.length} chars)`
    );
    this.duckAction = outcome.action;
    this.applySpotlight(outcome.spotlight);
    this.reply = outcome.reply;

    if (this.child && this.ready && this.settings.speakReplies) {
      this.phase = 'speaking';
      this.send({ cmd: 'say', id, text: outcome.reply });
      this.armPhase(speakTimeoutMs(outcome.reply), () => {
        if (this.phase !== 'speaking' || this.exchangeId !== id) return;
        console.warn('[Voice] The listener did not report the reply spoken; moving on');
        this.send({ cmd: 'resume' });
        this.endExchange(true);
      });
      this.notify();
    } else {
      // The listener ignores audio after an utterance until say / resume.
      if (source === 'voice') this.send({ cmd: 'resume' });
      this.endExchange(true);
    }
    return outcome;
  }

  private withTimeout<T extends CommandOutcome>(
    p: Promise<T>,
    ms: number
  ): Promise<CommandOutcome> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        console.warn('[Voice] Command took too long');
        resolve({ reply: TIMEOUT_REPLY, action: 'unsupported' });
      }, ms);
      timer.unref?.();
      p.then(
        (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        (e) => {
          clearTimeout(timer);
          reject(e);
        }
      );
    });
  }

  /** Put the music back to where it was before the wake word (every way an exchange ends). */
  private releaseDuck(): void {
    const pending = this.duckPromise;
    if (!pending) return;
    const action = this.duckAction;
    this.duckPromise = null;
    this.duckAction = null;
    const ducker = this.ducker;
    void pending
      .then((previous) =>
        previous !== null && ducker ? ducker.restore(previous, action) : undefined
      )
      .catch((error) =>
        console.warn('[Voice] Could not restore the music:', (error as Error).message)
      );
  }

  private endExchange(linger: boolean): void {
    this.clearPhaseTimer();
    this.releaseDuck();
    this.phase = null;
    this.clearLinger();
    if (linger && (this.transcript || this.reply)) {
      this.lingerTimer = setTimeout(() => {
        this.lingerTimer = null;
        this.transcript = null;
        this.reply = null;
        this.notify();
      }, LINGER_MS);
      this.lingerTimer.unref?.();
    } else {
      this.transcript = null;
      this.reply = null;
    }
    this.notify();
  }

  /** Stopped or disabled: drop the exchange and the spotlight. */
  private abortExchange(): void {
    this.releaseDuck();
    this.exchangeId++;
    this.clearPhaseTimer();
    this.clearLinger();
    this.phase = null;
    this.transcript = null;
    this.reply = null;
    this.applySpotlight(null);
    this.notify();
  }

  private armPhase(ms: number, fn: () => void): void {
    this.clearPhaseTimer();
    this.phaseTimer = setTimeout(() => {
      this.phaseTimer = null;
      fn();
    }, ms);
    this.phaseTimer.unref?.();
  }

  private clearPhaseTimer(): void {
    if (this.phaseTimer) clearTimeout(this.phaseTimer);
    this.phaseTimer = null;
  }

  private clearLinger(): void {
    if (this.lingerTimer) clearTimeout(this.lingerTimer);
    this.lingerTimer = null;
  }

  private applySpotlight(module: string | null | undefined): void {
    if (module === undefined) return;
    if (this.spotlightTimer) clearTimeout(this.spotlightTimer);
    this.spotlightTimer = null;
    if (module === null) {
      this.spotlight = null;
      return;
    }
    this.spotlight = { module, until: this.now() + SPOTLIGHT_MS };
    this.spotlightTimer = setTimeout(() => {
      this.spotlightTimer = null;
      this.spotlight = null;
      this.notify();
    }, SPOTLIGHT_MS);
    this.spotlightTimer.unref?.();
  }

  // ---------------------------------------------------------------- microphone

  private wantMic(): boolean {
    if (!this.child || !this.ready || !this.settings.enabled) return false;
    return !this.settings.requirePresence || this.isPresent();
  }

  private syncMic(): void {
    const want = this.wantMic();
    if (want === this.micOpen) return;
    if (!this.child || !this.ready) {
      this.micOpen = false;
      return;
    }
    this.micOpen = want;
    this.send({ cmd: 'listen', on: want });
  }

  private send(message: Record<string, unknown>): void {
    const stdin = this.child?.stdin;
    if (!stdin) return;
    try {
      stdin.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      console.warn('[Voice] Could not write to the listener:', (error as Error).message);
    }
  }

  // ---------------------------------------------------------------- process internals

  private signal(child: VoiceChild, sig: NodeJS.Signals): void {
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

  /** End a listener left by an earlier backend that died without stopping it. */
  private reapLeftover(): void {
    let pid: number;
    try {
      pid = Number(fs.readFileSync(this.pidFile, 'utf8').trim());
    } catch {
      return;
    }
    const ours = new Set(
      [this.child, ...this.dying]
        .map((c) => c?.pid)
        .filter((p): p is number => typeof p === 'number')
    );
    if (Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid && !ours.has(pid)) {
      try {
        const members = this.processOps.groupMembers(pid).filter((m) => isListenerCommand(m.args));
        const leader = members.find((m) => m.pid === pid);
        if (
          members.length > 0 &&
          (!leader || leader.args.includes(`--models-dir ${this.modelsDir}`))
        ) {
          console.warn(`[Voice] Ending listener ${pid} left over from an earlier backend`);
          this.processOps.kill(-pid, 'SIGKILL');
        }
      } catch (error) {
        console.warn(`[Voice] Could not end leftover listener ${pid}:`, (error as Error).message);
      }
    }
    this.removePidFile(pid);
  }

  private writePidFile(pid: number | undefined): void {
    if (typeof pid !== 'number') return;
    try {
      fs.writeFileSync(this.pidFile, `${pid}\n`, { mode: 0o600 });
    } catch (error) {
      console.warn('[Voice] Could not write the listener pid file:', (error as Error).message);
    }
  }

  private removePidFile(pid: number | undefined): void {
    try {
      if (Number(fs.readFileSync(this.pidFile, 'utf8').trim()) === pid) fs.rmSync(this.pidFile);
    } catch {
      // gone already
    }
  }

  private childEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...this.baseEnv, PYTHONUNBUFFERED: '1' };
    // PipeWire / PulseAudio are found through the runtime dir; PM2 does not always set it.
    if (this.platform === 'linux' && !env.XDG_RUNTIME_DIR && typeof this.uid === 'number') {
      env.XDG_RUNTIME_DIR = `/run/user/${this.uid}`;
    }
    return env;
  }

  private requestSpawn(): void {
    // A second listener would fight the first for the microphone.
    if (this.dying.size > 0) {
      this.pendingSpawn = true;
      return;
    }
    this.pendingSpawn = false;
    this.spawnChild();
  }

  private canRun(): boolean {
    return this.settings.enabled && this.installed;
  }

  private spawnChild(): void {
    if (!this.started || this.child || !this.canRun()) return;
    const args = listenerArgs(this.settings, this.modelsDir);
    this.attemptedArgs = JSON.stringify(args);
    for (const dir of [this.voiceDir, this.modelsDir]) {
      try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      } catch {
        // the listener reports it
      }
    }
    this.reapLeftover();
    let child: VoiceChild;
    try {
      child = this.spawnFn(this.pythonPath, args, { env: this.childEnv(), cwd: this.packageDir });
    } catch (error) {
      console.error('[Voice] Could not start the listener:', (error as Error).message);
      this.failures++;
      this.scheduleRestart();
      this.notify();
      return;
    }
    this.child = child;
    this.childArgs = this.attemptedArgs;
    this.childStartedAt = this.now();
    this.ready = false;
    this.micOpen = false;
    this.problemCode = null;
    this.writePidFile(child.pid);
    console.log(`[Voice] Listener started (wake word "${this.settings.wakeWord}")`);

    let gone = false;
    const onGone = (reason: string, code: number | null = null) => {
      if (gone) return;
      gone = true;
      this.removePidFile(child.pid);
      this.signal(child, 'SIGKILL');
      this.dying.delete(child);
      if (this.dying.size === 0 && this.pendingSpawn) {
        this.pendingSpawn = false;
        this.spawnChild();
      }
      if (this.child !== child) return; // stopped on purpose
      this.child = null;
      this.childArgs = null;
      this.ready = false;
      this.micOpen = false;
      this.dropListenerPhase();
      console.warn(`[Voice] Listener ${reason}`);
      if (code === EXIT_STARTUP) {
        // It will fail the same way on every start: wait for new settings.
        console.warn('[Voice] Startup error; not restarting until the voice settings change');
        this.fatal = `${this.installKey()}|${this.attemptedArgs}`;
        this.notify();
        return;
      }
      if (this.now() - this.childStartedAt >= HEALTHY_RUN_MS) this.failures = 0;
      this.failures++;
      this.scheduleRestart();
      this.notify();
    };
    child.on('exit', (code, sig) => onGone(`exited (${sig ?? `code ${code}`})`, code));
    child.on('error', (error) => onGone(`failed: ${error.message}`));
    (
      child.stdin as (NodeJS.WritableStream & { on?: (e: string, f: () => void) => void }) | null
    )?.on?.(
      'error',
      () => undefined // EPIPE when it exits first; the exit handler deals with it
    );

    let buffer = '';
    let skipping = false;
    child.stdout?.on('data', (chunk: Buffer | string) => {
      buffer += String(chunk);
      let nl: number;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (skipping) {
          skipping = false;
          continue;
        }
        this.handleLine(child, line);
      }
      if (buffer.length > MAX_LINE) {
        buffer = '';
        skipping = true;
        console.warn('[Voice] Dropping an over-long line from the listener');
      }
    });
    let errBuffer = '';
    child.stderr?.on('data', (chunk: Buffer | string) => {
      errBuffer += String(chunk);
      const lines = errBuffer.split('\n');
      errBuffer = (lines.pop() ?? '').slice(-MAX_LINE);
      for (const line of lines) {
        if (line.trim()) console.log(`[Voice] ${line.trim().slice(0, 500)}`);
      }
    });
  }

  /** The listener is gone: a phase that waited on it ends. */
  private dropListenerPhase(): void {
    if (this.phase === 'listening') this.endExchange(false);
    else if (this.phase === 'speaking') this.endExchange(true);
  }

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
    this.ready = false;
    this.micOpen = false;
    if (child) {
      this.dying.add(child);
      try {
        child.stdin?.end(); // the listener exits when stdin closes
      } catch {
        // already closed
      }
      this.signal(child, 'SIGTERM');
      const force = setTimeout(() => this.signal(child, 'SIGKILL'), KILL_GRACE_MS);
      force.unref?.();
      child.on('exit', () => clearTimeout(force));
      this.dropListenerPhase();
    }
  }
}

export const voiceService = new VoiceService();
