/**
 * useVoiceStatus — the opt-in voice assistant's status (VoiceOverlay).
 *
 * GET /api/voice/status is read on mount and once a minute, and the backend
 * pushes the full status on every change as a `voice` WebSocket message; the
 * newer of the two wins (as in useSpotifyStatus). A backend without voice
 * answers 404: the status stays null, which every caller treats as off.
 *
 * Both sources are untrusted input to a screen everyone in the room can
 * read, so parseVoiceStatus checks every field and caps the text lengths.
 */

import { useMemo, useState } from 'react';
import { useModuleData } from './useModuleData';
import { useWsEvent } from './useWsEvent';

export type VoiceState = 'off' | 'standby' | 'idle' | 'listening' | 'thinking' | 'speaking';
export type VoiceProblem = 'no_microphone' | 'failed';

export interface VoiceSpotlight {
  /** Widget id from the module registry (index.ts). */
  module: string;
  /** Epoch ms: show the widget large until then. */
  until: number;
}

export interface VoiceStatus {
  installed: boolean;
  enabled: boolean;
  state: VoiceState;
  wakeWord: string;
  transcript: string | null;
  reply: string | null;
  spotlight: VoiceSpotlight | null;
  problem: VoiceProblem | null;
}

const STATES: readonly VoiceState[] = [
  'off',
  'standby',
  'idle',
  'listening',
  'thinking',
  'speaking',
];
const PROBLEMS: readonly VoiceProblem[] = ['no_microphone', 'failed'];

export const DEFAULT_WAKE_WORD = 'hey mirror';
/** Longest transcript / reply shown; anything longer is cut with an ellipsis. */
export const MAX_TEXT = 1200;
const MAX_WAKE_WORD = 40;
/** Widget ids are short kebab-case words. */
const MODULE_ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]+/g;

function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  // Collapse whitespace and drop control characters: one flowing paragraph.
  const clean = value.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

function spotlight(value: unknown): VoiceSpotlight | null {
  if (typeof value !== 'object' || value === null) return null;
  const { module, until } = value as { module?: unknown; until?: unknown };
  if (typeof module !== 'string' || !MODULE_ID.test(module)) return null;
  if (typeof until !== 'number' || !Number.isFinite(until)) return null;
  return { module, until };
}

/** A checked VoiceStatus, or null when the payload is not one. */
export function parseVoiceStatus(value: unknown): VoiceStatus | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const state = STATES.find((s) => s === raw.state);
  if (!state) return null;
  return {
    installed: raw.installed === true,
    enabled: raw.enabled === true,
    state,
    wakeWord: text(raw.wakeWord, MAX_WAKE_WORD) ?? DEFAULT_WAKE_WORD,
    transcript: text(raw.transcript, MAX_TEXT),
    reply: text(raw.reply, MAX_TEXT),
    spotlight: spotlight(raw.spotlight),
    problem: PROBLEMS.find((p) => p === raw.problem) ?? null,
  };
}

/** Latest voice status, or null before the first answer / without voice. */
export function useVoiceStatus(): VoiceStatus | null {
  const { data, lastUpdated } = useModuleData<unknown>('/api/voice/status', {
    refreshMs: 60_000,
    maxRetries: 1,
  });

  const [pushed, setPushed] = useState<{ status: VoiceStatus; at: number } | null>(null);
  useWsEvent('voice', (payload) => {
    const status = parseVoiceStatus(payload);
    if (status) setPushed({ status, at: Date.now() });
  });

  const fetched = useMemo(() => parseVoiceStatus(data), [data]);
  if (pushed && (lastUpdated === null || pushed.at >= lastUpdated)) return pushed.status;
  return fetched;
}
