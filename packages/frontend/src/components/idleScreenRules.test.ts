import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PRESENCE_TIMEOUT_S,
  ENTER_DELAY_EXTRA_MS,
  formatDuration,
  idlePhase,
  nextIdleChange,
  pauseTimeoutMs,
  shiftOffset,
  type IdleInput,
} from './idleScreenRules';
import type { SpotifyStatus } from './modules/useSpotifyStatus';

const FADE = 1000;
const TIMEOUT = 120_000;
const ENTER = FADE + ENTER_DELAY_EXTRA_MS;
const T0 = 1_700_000_000_000;

function status(over: Partial<SpotifyStatus> = {}): SpotifyStatus {
  return {
    installed: true,
    enabled: true,
    deviceName: 'SkyGlass',
    state: 'playing',
    idleScreen: true,
    problem: null,
    track: {
      title: 'Clair de Lune',
      artists: ['Claude Debussy'],
      album: 'Suite bergamasque',
      coverUrl: 'https://i.scdn.co/image/abc',
      durationMs: 300_000,
      positionMs: 10_000,
      positionAt: T0,
    },
    ...over,
  };
}

/** Absent since T0, playing, well past the enter delay. */
function input(over: Partial<IdleInput> = {}): IdleInput {
  return {
    absent: true,
    absentSince: T0,
    status: status(),
    pausedSince: null,
    now: T0 + ENTER + 5000,
    fadeMs: FADE,
    pauseTimeoutMs: TIMEOUT,
    ...over,
  };
}

describe('idlePhase', () => {
  it('shows while nobody is present and a track is playing', () => {
    expect(idlePhase(input())).toBe('playing');
  });

  it('hides as soon as someone is present', () => {
    expect(idlePhase(input({ absent: false }))).toBe('off');
    expect(nextIdleChange(input({ absent: false }))).toBeNull();
  });

  it('hides on presence even while paused', () => {
    const paused = { status: status({ state: 'paused' }), pausedSince: T0 + 2000 };
    expect(idlePhase(input({ ...paused, absent: false }))).toBe('off');
  });

  it('needs the owner setting; a missing setting counts as off', () => {
    expect(idlePhase(input({ status: status({ idleScreen: false }) }))).toBe('off');
    const legacy = status();
    delete legacy.idleScreen;
    delete legacy.problem;
    expect(idlePhase(input({ status: legacy }))).toBe('off');
  });

  it('is black when stopped, with no track, or with no status', () => {
    expect(idlePhase(input({ status: status({ state: 'stopped' }) }))).toBe('off');
    expect(idlePhase(input({ status: status({ track: null }) }))).toBe('off');
    expect(idlePhase(input({ status: null }))).toBe('off');
  });

  it('is black when Spotify is not installed or disabled', () => {
    expect(idlePhase(input({ status: status({ installed: false }) }))).toBe('off');
    expect(idlePhase(input({ status: status({ enabled: false }) }))).toBe('off');
  });

  it('waits for the sleep fade before coming up', () => {
    expect(idlePhase(input({ now: T0 }))).toBe('off');
    expect(idlePhase(input({ now: T0 + FADE }))).toBe('off');
    expect(nextIdleChange(input({ now: T0 }))).toBe(T0 + ENTER);
    expect(idlePhase(input({ now: T0 + ENTER }))).toBe('playing');
  });

  it('stays off until the absence time is known', () => {
    expect(idlePhase(input({ absentSince: null }))).toBe('off');
  });

  it('stays up while paused, then goes dark after presence_timeout', () => {
    const pausedAt = T0 + 60_000;
    const paused = { status: status({ state: 'paused' }), pausedSince: pausedAt };
    expect(idlePhase(input({ ...paused, now: pausedAt + 1000 }))).toBe('paused');
    expect(nextIdleChange(input({ ...paused, now: pausedAt + 1000 }))).toBe(pausedAt + TIMEOUT);
    expect(idlePhase(input({ ...paused, now: pausedAt + TIMEOUT - 1 }))).toBe('paused');
    expect(idlePhase(input({ ...paused, now: pausedAt + TIMEOUT }))).toBe('off');
    expect(nextIdleChange(input({ ...paused, now: pausedAt + TIMEOUT }))).toBeNull();
  });

  it('counts a pause that began while someone was present from when they left', () => {
    const paused = { status: status({ state: 'paused' }), pausedSince: T0 - 600_000 };
    expect(idlePhase(input({ ...paused, now: T0 + ENTER }))).toBe('paused');
    expect(idlePhase(input({ ...paused, now: T0 + TIMEOUT - 1 }))).toBe('paused');
    expect(idlePhase(input({ ...paused, now: T0 + TIMEOUT }))).toBe('off');
  });

  it('comes back when playback resumes after a pause timed out', () => {
    const now = T0 + 10 * TIMEOUT;
    expect(idlePhase(input({ status: status({ state: 'paused' }), pausedSince: T0, now }))).toBe(
      'off'
    );
    expect(idlePhase(input({ pausedSince: null, now }))).toBe('playing');
  });

  it('has nothing pending while playing', () => {
    expect(nextIdleChange(input())).toBeNull();
  });
});

describe('pauseTimeoutMs', () => {
  it('converts presence_timeout seconds and falls back to the default', () => {
    expect(pauseTimeoutMs(30)).toBe(30_000);
    expect(pauseTimeoutMs(undefined)).toBe(DEFAULT_PRESENCE_TIMEOUT_S * 1000);
    expect(pauseTimeoutMs(0)).toBe(DEFAULT_PRESENCE_TIMEOUT_S * 1000);
    expect(pauseTimeoutMs('60')).toBe(DEFAULT_PRESENCE_TIMEOUT_S * 1000);
  });
});

describe('shiftOffset', () => {
  it('stays within [-1, 1] and moves on every step', () => {
    let previous = shiftOffset(0);
    for (let step = 1; step < 500; step++) {
      const next = shiftOffset(step);
      expect(Math.abs(next.x)).toBeLessThanOrEqual(1);
      expect(Math.abs(next.y)).toBeLessThanOrEqual(1);
      expect(Math.hypot(next.x - previous.x, next.y - previous.y)).toBeGreaterThan(0.1);
      previous = next;
    }
  });
});

describe('formatDuration', () => {
  it('formats minutes and hours', () => {
    expect(formatDuration(0)).toBe('0:00');
    expect(formatDuration(187_400)).toBe('3:07');
    expect(formatDuration(3_765_000)).toBe('1:02:45');
    expect(formatDuration(-5)).toBe('0:00');
  });
});
