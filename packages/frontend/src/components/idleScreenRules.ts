/**
 * Rules for the idle Now Playing screen (IdleNowPlaying.tsx): when it shows,
 * when it goes, and where its content sits. Pure functions, so they can be
 * tested without a DOM.
 *
 * It shows only while the mirror is dark for want of a person (App's
 * `isPresent` is false), the owner turned the setting on (`idleScreen`) and a
 * track is playing or paused. A pause takes it down after presence_timeout,
 * the same delay after which the backend switches the display off, so a panel
 * that cannot be switched off still goes dark.
 */

import { playableTrack, type SpotifyStatus } from './modules/useSpotifyStatus';

export type IdlePhase = 'off' | 'playing' | 'paused';

/** config.yaml display.presence_timeout default (seconds). */
export const DEFAULT_PRESENCE_TIMEOUT_S = 120;

/**
 * Extra wait after the sleep fade before the idle screen fades in. App swaps
 * a personal layout for the shared one at fadeMs + 200 ms; the idle screen
 * comes up after that, over a layout that is already fully transparent.
 */
export const ENTER_DELAY_EXTRA_MS = 250;

/** The content block moves to a new spot this often (and on every track change). */
export const SHIFT_EVERY_MS = 4 * 60_000;

/** presence_timeout (seconds, from config) in ms; the default when missing or invalid. */
export function pauseTimeoutMs(presenceTimeoutS: unknown): number {
  const s =
    typeof presenceTimeoutS === 'number' &&
    Number.isFinite(presenceTimeoutS) &&
    presenceTimeoutS > 0
      ? presenceTimeoutS
      : DEFAULT_PRESENCE_TIMEOUT_S;
  return s * 1000;
}

export interface IdleInput {
  /** Nobody present: App's black layer is up (or fading in). */
  absent: boolean;
  /** Epoch ms when `absent` last became true; null when not known yet. */
  absentSince: number | null;
  status: SpotifyStatus | null;
  /** Epoch ms when playback last became paused; null when not paused. */
  pausedSince: number | null;
  now: number;
  /** Sleep/wake fade (config display.fade_duration), ms. */
  fadeMs: number;
  /** presence_timeout in ms. */
  pauseTimeoutMs: number;
}

/** Earliest time the idle screen may fade in after the mirror went dark. */
function enterAt(input: IdleInput): number | null {
  if (input.absentSince === null) return null;
  return input.absentSince + input.fadeMs + ENTER_DELAY_EXTRA_MS;
}

/**
 * When a pause takes the screen down: presence_timeout after the pause began
 * or after the mirror went dark, whichever is later (paused while someone was
 * there counts from when they left, as the backend does).
 */
function pauseEndsAt(input: IdleInput): number | null {
  if (input.pausedSince === null || input.absentSince === null) return null;
  return Math.max(input.pausedSince, input.absentSince) + input.pauseTimeoutMs;
}

export function idlePhase(input: IdleInput): IdlePhase {
  const { absent, status, now } = input;
  if (!absent || !status || status.idleScreen !== true) return 'off';
  if (!playableTrack(status)) return 'off';
  const start = enterAt(input);
  if (start === null || now < start) return 'off';
  if (status.state === 'playing') return 'playing';
  if (status.state !== 'paused') return 'off';
  const end = pauseEndsAt(input);
  return end !== null && now >= end ? 'off' : 'paused';
}

/**
 * The next moment idlePhase can change on its own (without new presence or
 * status), or null when nothing is pending. The hook re-renders then.
 */
export function nextIdleChange(input: IdleInput): number | null {
  const { absent, status, now } = input;
  if (!absent || !status || status.idleScreen !== true || !playableTrack(status)) return null;
  const start = enterAt(input);
  if (start === null) return null;
  if (now < start) return start;
  if (status.state !== 'paused') return null;
  const end = pauseEndsAt(input);
  return end !== null && now < end ? end : null;
}

/** Golden-ratio steps: every position differs from the last few, none repeats. */
const STEP_X = 0.6180339887;
const STEP_Y = 0.4142135624;

/**
 * Burn-in shift for the n-th placement: x and y in [-1, 1], scaled by the
 * caller to a small distance. Consecutive placements are spread apart.
 */
export function shiftOffset(step: number): { x: number; y: number } {
  const frac = (v: number) => v - Math.floor(v);
  return {
    x: frac(step * STEP_X) * 2 - 1,
    y: frac(step * STEP_Y + 0.5) * 2 - 1,
  };
}

/** "3:07" or "1:02:45". */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}
