import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  isListenerCommand,
  LINGER_MS,
  LISTEN_TIMEOUT_MS,
  listenerArgs,
  MAX_LINE,
  normalizeVoiceSettings,
  normalizeWakeWord,
  speakTimeoutMs,
  THINK_TIMEOUT_MS,
  TIMEOUT_REPLY,
  VoiceService,
  VoiceUnavailableError,
  WAKE_CHECK_TIMEOUT_MS,
  type InstallCheck,
  type VoiceChild,
  type VoiceDucker,
} from './voice.js';
import { SPOTLIGHT_MS } from './voice-actions.js';
import type { CommandOutcome } from './voice-commands.js';

// ---------------------------------------------------------------- settings

describe('normalizeVoiceSettings', () => {
  it('fills in defaults', () => {
    expect(normalizeVoiceSettings(undefined)).toEqual({
      enabled: false,
      wakeWord: 'hey mirror',
      inputDevice: '',
      outputDevice: '',
      requirePresence: true,
      speakReplies: true,
      model: 'claude-opus-5-5',
    });
  });

  it('replaces invalid values with defaults', () => {
    const s = normalizeVoiceSettings({
      enabled: 'yes',
      wake_word: 'mirror',
      input_device: 42,
      require_presence: 'no',
      speak_replies: 0,
      model: 'Claude Opus; rm -rf',
    });
    expect(s).toMatchObject({
      enabled: false,
      wakeWord: 'hey mirror',
      inputDevice: '',
      requirePresence: true,
      speakReplies: true,
      model: 'claude-opus-5-5',
    });
  });

  it('keeps valid values; device names cannot be read as flags', () => {
    const s = normalizeVoiceSettings({
      enabled: true,
      wake_word: '  OK   Glass ',
      input_device: '--help',
      output_device: ' -USB Audio ',
      require_presence: false,
      speak_replies: false,
      model: 'claude-haiku-5-5',
    });
    expect(s).toEqual({
      enabled: true,
      wakeWord: 'ok glass',
      inputDevice: 'help',
      outputDevice: 'USB Audio',
      requirePresence: false,
      speakReplies: false,
      model: 'claude-haiku-5-5',
    });
  });

  it('wake word: 2-4 words of a-z, at least 6 letters, at most 40 characters', () => {
    expect(normalizeWakeWord('hey mirror')).toBe('hey mirror');
    expect(normalizeWakeWord('Hey  Magic Mirror')).toBe('hey magic mirror');
    expect(normalizeWakeWord("Hey O'Brien")).toBeNull();
    expect(normalizeWakeWord('héy mirror')).toBeNull();
    expect(normalizeWakeWord('ok go')).toBeNull();
    expect(normalizeWakeWord('one two three four')).toBe('one two three four');
    expect(normalizeWakeWord('mirror')).toBeNull();
    expect(normalizeWakeWord('one two three four five')).toBeNull();
    expect(normalizeWakeWord('hey mirror 2')).toBeNull();
    expect(normalizeWakeWord('--wake now')).toBeNull();
    expect(normalizeWakeWord(`hey ${'a'.repeat(40)}`)).toBeNull();
  });

  it('listener command line', () => {
    expect(listenerArgs(normalizeVoiceSettings({}), '/d/models')).toEqual([
      'listener.py',
      '--wake-word',
      'hey mirror',
      '--models-dir',
      '/d/models',
    ]);
    expect(
      listenerArgs(normalizeVoiceSettings({ input_device: 'Mic', output_device: 'Spk' }), '/m')
    ).toEqual([
      'listener.py',
      '--wake-word',
      'hey mirror',
      '--input-device',
      'Mic',
      '--output-device',
      'Spk',
      '--models-dir',
      '/m',
    ]);
    expect(isListenerCommand('/x/venv/bin/python listener.py --wake-word a b')).toBe(true);
    expect(isListenerCommand('/usr/bin/python other.py')).toBe(false);
  });

  it('speak timeout grows with the reply, capped', () => {
    expect(speakTimeoutMs('one two')).toBe(6_200);
    expect(speakTimeoutMs('word '.repeat(500))).toBe(60_000);
  });
});

// ---------------------------------------------------------------- service with a fake child

class FakeChild extends EventEmitter implements VoiceChild {
  static nextPid = 4000;
  readonly pid = FakeChild.nextPid++;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly sent: Array<Record<string, unknown>> = [];
  stdinEnded = false;
  constructor() {
    super();
    this.stdin.on('data', (chunk) => {
      for (const line of String(chunk).split('\n')) if (line) this.sent.push(JSON.parse(line));
    });
    this.stdin.on('finish', () => (this.stdinEnded = true));
  }
  kill(): boolean {
    return true;
  }
  emitLine(obj: unknown): void {
    this.stdout.write(`${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n`);
  }
  exit(code = 1): void {
    this.emit('exit', code, null);
  }
}

const flush = () => new Promise<void>((r) => setImmediate(r));

interface Harness {
  service: VoiceService;
  children: FakeChild[];
  spawnCalls: Array<{ command: string; args: string[]; cwd: string }>;
  kills: Array<[number, string]>;
  settings: Record<string, unknown>;
  present: { value: boolean };
  runner: ReturnType<typeof vi.fn>;
  check: ReturnType<typeof vi.fn>;
  dir: string;
  child(): FakeChild;
}

function makeHarness(
  opts: {
    install?: boolean;
    check?: InstallCheck;
    settings?: Record<string, unknown>;
    ducker?: VoiceDucker;
    env?: NodeJS.ProcessEnv;
  } = {}
): Harness {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skyglass-voice-'));
  const packageDir = path.join(dir, 'packages-voice');
  fs.mkdirSync(path.join(packageDir, 'venv', 'bin'), { recursive: true });
  if (opts.install !== false) {
    fs.writeFileSync(path.join(packageDir, 'venv', 'bin', 'python'), '#!/bin/sh\n', {
      mode: 0o755,
    });
    fs.writeFileSync(path.join(packageDir, 'listener.py'), '# fake\n');
  }
  const settings: Record<string, unknown> = { enabled: true, ...opts.settings };
  const present = { value: false };
  const children: FakeChild[] = [];
  const spawnCalls: Harness['spawnCalls'] = [];
  const kills: Array<[number, string]> = [];
  const runner = vi.fn(
    async (text: string): Promise<CommandOutcome> => ({
      reply: `You said ${text}.`,
      action: 'help',
    })
  );
  const check = vi.fn(async () => opts.check ?? { code: 0, output: '{"ok":true}' });
  const service = new VoiceService({
    readSettings: () => settings,
    packageDir,
    voiceDir: path.join(dir, 'data-voice'),
    env: opts.env ?? {},
    spawn: (command, args, o) => {
      spawnCalls.push({ command, args, cwd: o.cwd });
      const c = new FakeChild();
      children.push(c);
      return c;
    },
    checkInstall: check,
    watchConfig: () => () => undefined,
    onProcessExit: () => undefined,
    processOps: {
      groupMembers: () => [],
      kill: (pid, sig) => {
        kills.push([pid, sig]);
      },
    },
    isPresent: () => present.value,
    platform: 'darwin',
    ducker: opts.ducker,
  });
  service.setCommandRunner(runner);
  return {
    service,
    children,
    spawnCalls,
    kills,
    settings,
    present,
    runner,
    check,
    dir,
    child: () => children[children.length - 1],
  };
}

async function startReady(h: Harness): Promise<FakeChild> {
  h.service.start();
  await flush(); // install check
  const c = h.child();
  c.emitLine({ event: 'ready', wake_word: 'hey mirror', input: 'USB Mic' });
  await flush();
  return c;
}

describe('VoiceService', () => {
  let h: Harness;
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  });
  afterEach(() => {
    h?.service.stop();
    vi.useRealTimers();
    if (h) fs.rmSync(h.dir, { recursive: true, force: true });
    log.mockClear();
    warn.mockClear();
  });

  it('not installed: off, never spawns, never runs the check', async () => {
    h = makeHarness({ install: false });
    h.service.start();
    await flush();
    expect(h.spawnCalls).toEqual([]);
    expect(h.check).not.toHaveBeenCalled();
    expect(h.service.status()).toMatchObject({
      installed: false,
      enabled: true,
      state: 'off',
      problem: null,
    });
  });

  it('a failing --check means not installed', async () => {
    h = makeHarness({ check: { code: 1, output: '' } });
    h.service.start();
    await flush();
    expect(h.check).toHaveBeenCalledTimes(1);
    expect(h.spawnCalls).toEqual([]);
    expect(h.service.status().installed).toBe(false);
  });

  it('disabled: no check result needed, no spawn', async () => {
    h = makeHarness({ settings: { enabled: false } });
    h.service.start();
    await flush();
    expect(h.spawnCalls).toEqual([]);
    expect(h.service.status()).toMatchObject({ enabled: false, state: 'off' });
  });

  it('installed: spawns the venv python on listener.py in packages/voice, writes the pid file', async () => {
    h = makeHarness();
    h.service.start();
    expect(h.spawnCalls).toEqual([]); // waits for --check
    await flush();
    expect(h.spawnCalls).toHaveLength(1);
    const call = h.spawnCalls[0];
    expect(call.command).toBe(h.service.pythonPath);
    expect(call.command.endsWith(path.join('venv', 'bin', 'python'))).toBe(true);
    expect(call.cwd).toBe(h.service.packageDir);
    expect(call.args).toEqual([
      'listener.py',
      '--wake-word',
      'hey mirror',
      '--models-dir',
      h.service.modelsDir,
    ]);
    expect(fs.readFileSync(h.service.pidFile, 'utf8').trim()).toBe(String(h.child().pid));
    expect(h.service.status()).toMatchObject({ installed: true, state: 'off' });
  });

  it('presence gating: mic closed with nobody present, opened and closed as presence changes', async () => {
    h = makeHarness();
    const c = await startReady(h);
    expect(c.sent).toEqual([]); // starts closed and stays closed
    expect(h.service.status().state).toBe('standby');
    h.present.value = true;
    h.service.presenceChanged();
    await flush();
    expect(c.sent).toEqual([{ cmd: 'listen', on: true }]);
    expect(h.service.status().state).toBe('idle');
    h.service.presenceChanged(); // no change, nothing sent
    h.present.value = false;
    h.service.presenceChanged();
    await flush();
    expect(c.sent).toEqual([
      { cmd: 'listen', on: true },
      { cmd: 'listen', on: false },
    ]);
  });

  it('require_presence false: the mic opens on ready, whoever is there', async () => {
    h = makeHarness({ settings: { require_presence: false } });
    const c = await startReady(h);
    expect(c.sent).toEqual([{ cmd: 'listen', on: true }]);
    expect(h.service.status().state).toBe('idle');
  });

  it('a full exchange: wake → listening → thinking → speaking → idle, reply lingers then clears', async () => {
    h = makeHarness({ settings: { require_presence: false } });
    const c = await startReady(h);
    const display: boolean[] = [];
    h.service.on('display', (on) => display.push(on));
    const states: string[] = [];
    h.service.on('change', (s) => states.push(s.state));

    c.emitLine({ event: 'wake' });
    await flush();
    expect(h.service.status().state).toBe('listening');
    expect(h.service.keepsDisplayOn()).toBe(true);

    c.emitLine({ event: 'utterance', text: '  what time   is it ' });
    await flush();
    expect(h.runner).toHaveBeenCalledWith('what time is it');
    const say = c.sent.find((m) => m.cmd === 'say')!;
    expect(say).toEqual({ cmd: 'say', id: expect.any(Number), text: 'You said what time is it.' });
    expect(h.service.status()).toMatchObject({
      state: 'speaking',
      transcript: 'what time is it',
      reply: 'You said what time is it.',
    });

    c.emitLine({ event: 'spoke', id: 999 }); // not ours
    await flush();
    expect(h.service.status().state).toBe('speaking');
    c.emitLine({ event: 'spoke', id: say.id });
    await flush();
    expect(h.service.status()).toMatchObject({ state: 'idle', reply: 'You said what time is it.' });
    expect(states).toEqual(expect.arrayContaining(['listening', 'thinking', 'speaking', 'idle']));

    vi.advanceTimersByTime(LINGER_MS);
    expect(h.service.status()).toMatchObject({ state: 'idle', transcript: null, reply: null });
    expect(display).toEqual([true, false]);
  });

  it('an empty utterance resumes without a reply', async () => {
    h = makeHarness({ settings: { require_presence: false } });
    const c = await startReady(h);
    c.emitLine({ event: 'wake' });
    c.emitLine({ event: 'utterance', text: '' });
    await flush();
    expect(c.sent.at(-1)).toEqual({ cmd: 'resume' });
    expect(h.runner).not.toHaveBeenCalled();
    expect(h.service.status()).toMatchObject({ state: 'idle', transcript: null, reply: null });
    expect(h.service.keepsDisplayOn()).toBe(false);
  });

  it('speak_replies false: resume, and the reply stays visible', async () => {
    h = makeHarness({ settings: { require_presence: false, speak_replies: false } });
    const c = await startReady(h);
    c.emitLine({ event: 'wake' });
    c.emitLine({ event: 'utterance', text: 'help' });
    await flush();
    expect(c.sent.some((m) => m.cmd === 'say')).toBe(false);
    expect(c.sent.at(-1)).toEqual({ cmd: 'resume' });
    expect(h.service.status()).toMatchObject({ state: 'idle', reply: 'You said help.' });
  });

  describe('timeouts', () => {
    it('no utterance after the wake word', async () => {
      h = makeHarness({ settings: { require_presence: false } });
      const c = await startReady(h);
      c.emitLine({ event: 'wake' });
      await flush();
      vi.advanceTimersByTime(LISTEN_TIMEOUT_MS);
      expect(c.sent.at(-1)).toEqual({ cmd: 'resume' });
      expect(h.service.status().state).toBe('idle');
    });

    it('a command that never finishes', async () => {
      h = makeHarness({ settings: { require_presence: false } });
      h.runner.mockImplementation(() => new Promise(() => undefined));
      const c = await startReady(h);
      c.emitLine({ event: 'wake' });
      c.emitLine({ event: 'utterance', text: 'stuck' });
      await flush();
      expect(h.service.status().state).toBe('thinking');
      await vi.advanceTimersByTimeAsync(THINK_TIMEOUT_MS);
      expect(c.sent.at(-1)).toMatchObject({ cmd: 'say', text: TIMEOUT_REPLY });
      expect(h.service.status().state).toBe('speaking');
    });

    it('a listener that never reports spoke', async () => {
      h = makeHarness({ settings: { require_presence: false } });
      const c = await startReady(h);
      c.emitLine({ event: 'wake' });
      c.emitLine({ event: 'utterance', text: 'hi' });
      await flush();
      expect(h.service.status().state).toBe('speaking');
      vi.advanceTimersByTime(speakTimeoutMs('You said hi.'));
      expect(c.sent.at(-1)).toEqual({ cmd: 'resume' });
      expect(h.service.status().state).toBe('idle');
    });

    it('the listener dying mid-exchange ends it', async () => {
      h = makeHarness({ settings: { require_presence: false } });
      const c = await startReady(h);
      c.emitLine({ event: 'wake' });
      await flush();
      c.exit(1);
      expect(h.service.status()).toMatchObject({ state: 'off' });
      expect(h.service.keepsDisplayOn()).toBe(false);
    });
  });

  it('spotlight from an action: set for 30 s, null dismisses', async () => {
    h = makeHarness();
    const now = Date.now();
    h.runner.mockResolvedValueOnce({
      reply: 'Here you go.',
      action: 'show_widget',
      spotlight: 'radar-map',
    });
    await h.service.command('show the radar');
    expect(h.service.status().spotlight).toEqual({
      module: 'radar-map',
      until: expect.any(Number),
    });
    expect(h.service.status().spotlight!.until).toBeGreaterThanOrEqual(now + SPOTLIGHT_MS);
    vi.advanceTimersByTime(LINGER_MS);
    expect(h.service.keepsDisplayOn()).toBe(true); // the spotlight still holds it
    vi.advanceTimersByTime(SPOTLIGHT_MS);
    expect(h.service.status().spotlight).toBeNull();

    h.runner.mockResolvedValueOnce({ reply: 'x', action: 'show_widget', spotlight: 'taf' });
    await h.service.command('show the taf');
    h.runner.mockResolvedValueOnce({ reply: 'Okay.', action: 'dismiss', spotlight: null });
    await h.service.command('never mind');
    expect(h.service.status().spotlight).toBeNull();
  });

  it('protocol: unparseable lines, unknown events and over-long lines are ignored', async () => {
    h = makeHarness({ settings: { require_presence: false } });
    const c = await startReady(h);
    c.emitLine('not json');
    c.emitLine({ event: 'dance' });
    c.emitLine({ event: 'dance' });
    c.stdout.write('{"event":"wake","pad":"' + 'x'.repeat(MAX_LINE + 10));
    c.stdout.write('"}\n');
    await flush();
    expect(h.service.status().state).toBe('idle');
    expect(warn.mock.calls.filter((args) => String(args[0]).includes('"dance"'))).toHaveLength(1);
    c.emitLine({ event: 'wake' });
    await flush();
    expect(h.service.status().state).toBe('listening');
  });

  it('error no_microphone shows as the problem until the next ready', async () => {
    h = makeHarness();
    const c = await startReady(h);
    c.emitLine({ event: 'error', code: 'no_microphone', message: 'No input device' });
    await flush();
    expect(h.service.status().problem).toBe('no_microphone');
    c.emitLine({ event: 'ready', input: 'Mic' });
    await flush();
    expect(h.service.status().problem).toBeNull();
  });

  it('a microphone that turns up later clears the no_microphone problem', async () => {
    h = makeHarness();
    const c = await startReady(h);
    c.emitLine({ event: 'error', code: 'no_microphone', message: 'No input device' });
    await flush();
    expect(h.service.status().problem).toBe('no_microphone');
    c.emitLine({ event: 'microphone', input: 'USB Mic' });
    await flush();
    expect(h.service.status().problem).toBeNull();
  });

  it('restarts with backoff after an unexpected exit; repeated failures show failed', async () => {
    h = makeHarness();
    await startReady(h);
    h.child().exit(1);
    expect(h.spawnCalls).toHaveLength(1);
    vi.advanceTimersByTime(1_999);
    expect(h.spawnCalls).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(h.spawnCalls).toHaveLength(2);
    h.child().exit(1);
    expect(h.service.status().problem).toBe('failed');
    vi.advanceTimersByTime(4_000);
    expect(h.spawnCalls).toHaveLength(3);
    h.child().emitLine({ event: 'ready' });
    await flush();
    expect(h.service.status().problem).toBeNull();
  });

  it('config changes: disabling stops the group (stdin closed, SIGTERM); a new wake word restarts', async () => {
    h = makeHarness();
    const first = await startReady(h);
    h.settings.wake_word = 'ok glass';
    h.service.reconfigure();
    await flush();
    expect(first.stdinEnded).toBe(true);
    expect(h.kills).toContainEqual([-first.pid, 'SIGTERM']);
    expect(h.spawnCalls).toHaveLength(1); // waits for the old one to exit
    first.exit(0);
    expect(h.spawnCalls).toHaveLength(2);
    expect(h.spawnCalls[1].args).toContain('ok glass');

    // require_presence / speak_replies only: no restart.
    const second = h.child();
    second.emitLine({ event: 'ready' });
    await flush();
    h.settings.require_presence = false;
    h.service.reconfigure();
    expect(h.spawnCalls).toHaveLength(2);
    expect(second.sent).toEqual([{ cmd: 'listen', on: true }]);

    h.settings.enabled = false;
    h.service.reconfigure();
    await flush();
    expect(second.stdinEnded).toBe(true);
    expect(h.service.status()).toMatchObject({ enabled: false, state: 'off' });
  });

  it('text commands: refused when disabled or busy; work without a listener', async () => {
    h = makeHarness({ install: false });
    h.settings.enabled = false;
    await expect(h.service.command('hi')).rejects.toEqual(new VoiceUnavailableError('disabled'));
    h.settings.enabled = true;
    h.service.reconfigure();
    const out = await h.service.command('what time is it');
    expect(out).toEqual({ reply: 'You said what time is it.', action: 'help' });
    expect(h.service.status()).toMatchObject({ state: 'off', transcript: 'what time is it' });

    let release!: (v: CommandOutcome) => void;
    h.runner.mockImplementationOnce(() => new Promise((r) => (release = r)));
    const pending = h.service.command('slow');
    await expect(h.service.command('again')).rejects.toEqual(new VoiceUnavailableError('busy'));
    release({ reply: 'done', action: 'help' });
    await pending;
  });

  it('a text command is spoken by a running listener, which then waits for its wake word again', async () => {
    h = makeHarness({ settings: { require_presence: false } });
    const c = await startReady(h);
    await h.service.command('help');
    expect(c.sent.at(-1)).toMatchObject({ cmd: 'say', text: 'You said help.' });
    expect(c.sent.some((m) => m.cmd === 'resume')).toBe(false);
  });

  it('shutdown signals the group and waits for it', async () => {
    h = makeHarness();
    const c = await startReady(h);
    const done = h.service.shutdown(1000);
    c.exit(0);
    await done;
    expect(h.kills).toContainEqual([-c.pid, 'SIGTERM']);
    expect(fs.existsSync(h.service.pidFile)).toBe(false);
  });

  it('reaps a listener left by a hard-killed backend', async () => {
    h = makeHarness({ settings: { enabled: false } });
    fs.mkdirSync(h.service.voiceDir, { recursive: true });
    fs.writeFileSync(h.service.pidFile, '777\n');
    const service = new VoiceService({
      readSettings: () => ({ enabled: false }),
      packageDir: h.service.packageDir,
      voiceDir: h.service.voiceDir,
      env: {},
      spawn: () => {
        throw new Error('no');
      },
      watchConfig: () => () => undefined,
      onProcessExit: () => undefined,
      processOps: {
        groupMembers: (pgid) =>
          pgid === 777
            ? [
                {
                  pid: 777,
                  args: `python listener.py --wake-word a b --models-dir ${path.join(h.service.voiceDir, 'models')}`,
                },
              ]
            : [],
        kill: (pid, sig) => {
          h.kills.push([pid, sig]);
        },
      },
    });
    service.start();
    expect(h.kills).toContainEqual([-777, 'SIGKILL']);
    expect(fs.existsSync(h.service.pidFile)).toBe(false);
    service.stop();
  });

  it('API key presence is read from the file each time', () => {
    h = makeHarness();
    expect(h.service.hasApiKey()).toBe(false);
    fs.mkdirSync(h.service.voiceDir, { recursive: true });
    fs.writeFileSync(h.service.apiKeyFile, 'sk-ant-abcdefghijklmnop\n');
    expect(h.service.hasApiKey()).toBe(true);
    expect(h.service.readApiKey()).toBe('sk-ant-abcdefghijklmnop');
  });

  describe('review fixes', () => {
    const logged = () =>
      [...log.mock.calls, ...warn.mock.calls].map((args) => args.map(String).join(' ')).join('\n');

    it('logs neither transcripts nor replies by default', async () => {
      h = makeHarness({ settings: { require_presence: false, speak_replies: false } });
      h.runner.mockResolvedValue({
        reply: 'Your Shopping list has: secret pills.',
        action: 'todo_read',
      });
      const c = await startReady(h);
      c.emitLine({ event: 'wake' });
      c.emitLine({ event: 'utterance', text: 'read my secret shopping list' });
      c.emitLine('free text that is not json: my bank pin');
      await flush();
      await h.service.command('read my secret shopping list');
      const text = logged();
      expect(text).not.toMatch(/secret|pills|bank pin/);
      expect(text).toContain('Ran todo_read');
    });

    it('SKYGLASS_VOICE_DEBUG=1 logs them', async () => {
      h = makeHarness({ env: { SKYGLASS_VOICE_DEBUG: '1' } });
      await h.service.command('hello debug');
      expect(logged()).toContain('hello debug');
      expect(logged()).toContain('You said hello debug.');
    });

    it('an utterance during another exchange is dropped with a resume', async () => {
      h = makeHarness({ settings: { require_presence: false, speak_replies: false } });
      let release!: (v: CommandOutcome) => void;
      h.runner.mockImplementationOnce(() => new Promise((r) => (release = r)));
      const c = await startReady(h);
      const typed = h.service.command('slow typed command');
      await flush();
      c.sent.length = 0;
      c.emitLine({ event: 'wake' }); // ignored while thinking
      c.emitLine({ event: 'utterance', text: 'turn it up' });
      await flush();
      expect(c.sent).toEqual([{ cmd: 'resume' }]);
      expect(h.runner).toHaveBeenCalledTimes(1);
      release({ reply: 'done', action: 'help' });
      await typed;
    });

    it('exit status 2 is not restarted until the settings change', async () => {
      h = makeHarness();
      await startReady(h);
      h.child().exit(2);
      vi.advanceTimersByTime(120_000);
      expect(h.spawnCalls).toHaveLength(1);
      expect(h.service.status().problem).toBe('failed');
      h.service.reconfigure(); // same settings: still waiting
      expect(h.spawnCalls).toHaveLength(1);
      h.settings.wake_word = 'computer please';
      h.service.reconfigure();
      expect(h.spawnCalls).toHaveLength(2);
      expect(h.service.status().problem).toBeNull();
    });

    it('checkWakeWord runs listener.py --check --wake-word and returns its message', async () => {
      h = makeHarness();
      h.check.mockImplementation(async (_py: string, o: { args?: string[] }) =>
        o.args?.[1] === 'okay okay'
          ? { code: 1, output: '{"ok":false,"error":"Pick a phrase with two different words."}\n' }
          : { code: 0, output: '{"ok":true}\n' }
      );
      expect(await h.service.checkWakeWord('hey mirror')).toBeNull();
      expect(await h.service.checkWakeWord('okay okay')).toBe(
        'Pick a phrase with two different words.'
      );
      expect(h.check).toHaveBeenLastCalledWith(
        h.service.pythonPath,
        expect.objectContaining({
          args: ['--wake-word', 'okay okay'],
          timeoutMs: WAKE_CHECK_TIMEOUT_MS,
        })
      );
      h.check.mockResolvedValueOnce({ code: 3, output: 'Traceback <b>' });
      expect(await h.service.checkWakeWord('hey there')).toBe(
        'The mirror cannot use that wake phrase. Try another one.'
      );
      h.check.mockResolvedValueOnce({ code: null, output: '' });
      expect(await h.service.checkWakeWord('hey there')).toMatch(/could not check/);
    });
  });

  describe('ducking', () => {
    function ducker(previous: number | null = 60) {
      return {
        duck: vi.fn(async () => previous),
        restore: vi.fn(async (_p: number, _a: string | null) => undefined),
      };
    }
    const settle = async () => {
      await flush();
      await flush();
    };

    it('ducks on the wake word and restores when the reply has been spoken', async () => {
      const d = ducker();
      h = makeHarness({ settings: { require_presence: false }, ducker: d });
      const c = await startReady(h);
      c.emitLine({ event: 'wake' });
      await flush();
      expect(d.duck).toHaveBeenCalledTimes(1);
      c.emitLine({ event: 'utterance', text: 'what time is it' });
      await flush();
      expect(d.restore).not.toHaveBeenCalled(); // still speaking
      const say = c.sent.find((m) => m.cmd === 'say')!;
      c.emitLine({ event: 'spoke', id: say.id });
      await settle();
      expect(d.restore).toHaveBeenCalledWith(60, 'help');
    });

    it('restores after the listen timeout', async () => {
      const d = ducker();
      h = makeHarness({ settings: { require_presence: false }, ducker: d });
      const c = await startReady(h);
      c.emitLine({ event: 'wake' });
      await flush();
      vi.advanceTimersByTime(LISTEN_TIMEOUT_MS);
      await settle();
      expect(d.restore).toHaveBeenCalledWith(60, null);
    });

    it('restores after an empty utterance', async () => {
      const d = ducker();
      h = makeHarness({ settings: { require_presence: false }, ducker: d });
      const c = await startReady(h);
      c.emitLine({ event: 'wake' });
      c.emitLine({ event: 'utterance', text: '' });
      await settle();
      expect(d.restore).toHaveBeenCalledWith(60, null);
    });

    it('restores after the think and speak timeouts', async () => {
      const d = ducker();
      h = makeHarness({ settings: { require_presence: false }, ducker: d });
      h.runner.mockImplementation(() => new Promise(() => undefined));
      const c = await startReady(h);
      c.emitLine({ event: 'wake' });
      c.emitLine({ event: 'utterance', text: 'stuck' });
      await flush();
      await vi.advanceTimersByTimeAsync(THINK_TIMEOUT_MS);
      expect(d.restore).not.toHaveBeenCalled(); // the timeout reply is being spoken
      vi.advanceTimersByTime(speakTimeoutMs(TIMEOUT_REPLY));
      await settle();
      expect(d.restore).toHaveBeenCalledWith(60, 'unsupported');
    });

    it('restores when the listener exits mid-exchange, and on stop', async () => {
      const d = ducker();
      h = makeHarness({ settings: { require_presence: false }, ducker: d });
      const c = await startReady(h);
      c.emitLine({ event: 'wake' });
      await flush();
      c.exit(1);
      await settle();
      expect(d.restore).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(2_000); // backoff restart
      const c2 = h.child();
      c2.emitLine({ event: 'ready' });
      c2.emitLine({ event: 'wake' });
      await flush();
      h.service.stop();
      await settle();
      expect(d.restore).toHaveBeenCalledTimes(2);
    });

    it('passes the action on (the ducker keeps a volume the person set) and never restores what it did not lower', async () => {
      const d = ducker();
      h = makeHarness({ settings: { require_presence: false, speak_replies: false }, ducker: d });
      h.runner.mockResolvedValueOnce({ reply: 'Volume eighty.', action: 'music_volume' });
      const c = await startReady(h);
      c.emitLine({ event: 'wake' });
      c.emitLine({ event: 'utterance', text: 'volume eighty' });
      await settle();
      expect(d.restore).toHaveBeenCalledWith(60, 'music_volume');

      const none = ducker(null);
      h.service.setDucker(none);
      c.emitLine({ event: 'wake' });
      c.emitLine({ event: 'utterance', text: '' });
      await settle();
      expect(none.duck).toHaveBeenCalled();
      expect(none.restore).not.toHaveBeenCalled();
    });

    it('text commands do not duck', async () => {
      const d = ducker();
      h = makeHarness({ ducker: d });
      await h.service.command('help');
      expect(d.duck).not.toHaveBeenCalled();
    });
  });
});
