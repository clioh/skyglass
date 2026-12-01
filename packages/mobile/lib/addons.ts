/**
 * Pure helpers for the add-on screens (app/voice.tsx, app/spotify.tsx) and
 * their rows in Settings: input rules that match the mirror's validation,
 * and plain-language labels for the status the mirror reports.
 *
 * Kept free of React Native imports so lib/addons.test.ts runs under vitest.
 */

import type { SpotifyStatus, VoiceStatus } from './api';

export type AddonId = 'voice' | 'spotify';

/** Tone for a status line: problems are shown as warnings. */
export interface StatusLine {
  text: string;
  tone: 'default' | 'warning';
}

// ------------------------------------------------------------------ Settings rows

export type AddonRowValue = 'On' | 'Off' | 'Not installed';

/** Value for an add-on's row on the Widgets tab. */
export function addonRowValue(status: { installed: boolean; enabled: boolean }): AddonRowValue {
  if (!status.installed) return 'Not installed';
  return status.enabled ? 'On' : 'Off';
}

// ------------------------------------------------------------------ Wake phrase

export const WAKE_WORD_MAX = 40;
export const WAKE_WORD_MIN_WORDS = 2;
export const WAKE_WORD_MAX_WORDS = 4;
export const DEFAULT_WAKE_WORD = 'hey mirror';

/** What the mirror stores: trimmed, single spaces, lower case. */
export function normalizeWakeWord(input: string): string {
  return input.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Null when the phrase is acceptable, else a short message for under the field. */
export function wakeWordError(input: string): string | null {
  const phrase = normalizeWakeWord(input);
  if (!phrase) return 'Enter a wake phrase.';
  // Same rule as the mirror (packages/voice/wake.py): English letters only.
  if (!/^[a-z ]+$/.test(phrase)) return 'Use letters a to z and spaces only.';
  if (phrase.length > WAKE_WORD_MAX) return `Keep it to ${WAKE_WORD_MAX} characters or fewer.`;
  const words = phrase.split(' ');
  if (words.length < WAKE_WORD_MIN_WORDS) return 'Use at least two words, like “hey mirror”.';
  if (words.length > WAKE_WORD_MAX_WORDS) return 'Use four words or fewer.';
  if (phrase.replace(/ /g, '').length < 6) return 'Use at least six letters.';
  return null;
}

/** "hey mirror" → "Hey mirror", for examples. */
export function capitalizeFirst(text: string): string {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

/**
 * Example requests for the "Things to try" list, starting with the wake
 * phrase. `spotify`: the Spotify speaker is installed and on, so music
 * commands work too.
 */
export function thingsToTry(wakeWord: string, options: { spotify?: boolean } = {}): string[] {
  const wake = capitalizeFirst(normalizeWakeWord(wakeWord) || DEFAULT_WAKE_WORD);
  const examples = [
    `${wake}, what’s the weather?`,
    `${wake}, add milk to my shopping list`,
    `${wake}, show the winds aloft`,
  ];
  if (options.spotify) examples.push(`${wake}, play Spotify`);
  return examples;
}

// ------------------------------------------------------------------ API key

export const API_KEY_PREFIX = 'sk-ant-';

/** Null when the key looks like an Anthropic key, else a message for under the field. */
export function apiKeyError(input: string): string | null {
  const key = input.trim();
  if (!key) return 'Paste your Anthropic API key.';
  if (/\s/.test(key)) return 'The key can’t contain spaces or line breaks.';
  if (!key.startsWith(API_KEY_PREFIX)) {
    return `Anthropic API keys start with “${API_KEY_PREFIX}”.`;
  }
  // Same shape check as the mirror: printable ASCII, 16–500 characters after the prefix.
  if (!/^sk-ant-[\x21-\x7e]{16,500}$/.test(key)) {
    return 'That doesn’t look like a complete Anthropic API key. Copy it again.';
  }
  return null;
}

// ------------------------------------------------------------------ Voice status

export function voiceStatusLine(status: VoiceStatus): StatusLine {
  if (!status.installed) return { text: 'Not installed on this mirror', tone: 'default' };
  if (!status.enabled) return { text: 'Off', tone: 'default' };
  if (status.problem === 'no_microphone') return { text: 'No microphone found', tone: 'warning' };
  if (status.problem === 'failed') return { text: 'The listener stopped working', tone: 'warning' };
  const wake = normalizeWakeWord(status.wakeWord) || DEFAULT_WAKE_WORD;
  switch (status.state) {
    case 'standby':
      // Only with "Only listen when someone is at the mirror" on: the microphone is closed.
      return { text: 'Microphone off until someone is at the mirror', tone: 'default' };
    case 'idle':
      return { text: `Listening for “${wake}”`, tone: 'default' };
    case 'listening':
      return { text: 'Listening…', tone: 'default' };
    case 'thinking':
      return { text: 'Working on a request…', tone: 'default' };
    case 'speaking':
      return { text: 'Replying', tone: 'default' };
    case 'off':
    default:
      // Enabled but the listener isn't running: starting, or stuck without a problem code.
      return { text: 'Not listening yet', tone: 'default' };
  }
}

/** Longer explanation for a voice problem, or null. */
export function voiceProblemDetail(status: VoiceStatus): string | null {
  if (!status.enabled) return null;
  if (status.problem === 'no_microphone') {
    return 'The mirror can’t find a microphone. Plug a USB microphone into the mirror; it is picked up within a few seconds.';
  }
  if (status.problem === 'failed') {
    return 'The voice listener on the mirror keeps stopping. Turning the assistant off and on again, or restarting the mirror, usually fixes it.';
  }
  return null;
}

// ------------------------------------------------------------------ Spotify default playlist

const SPOTIFY_KINDS = 'playlist|album|track|episode';
const SPOTIFY_URI_RE = new RegExp(`^spotify:(${SPOTIFY_KINDS}):([A-Za-z0-9]{22})$`);
const SPOTIFY_SHARE_RE = new RegExp(
  `^https://open\\.spotify\\.com/(?:intl-[a-z]{2}(?:-[a-z]{2})?/)?(${SPOTIFY_KINDS})/([A-Za-z0-9]{22})(?:[?#].*)?$`,
  'i'
);

/**
 * A Spotify URI or open.spotify.com share link for a playlist, album, track
 * or episode, as a URI (spotify:playlist:<id>); '' for anything else. Same
 * rules as the mirror's normalizeSpotifyUri (packages/backend/src/services/spotify.ts).
 */
export function normalizeSpotifyUri(input: string): string {
  const v = input.trim();
  const uri = SPOTIFY_URI_RE.exec(v);
  if (uri) return `spotify:${uri[1]}:${uri[2]}`;
  const link = SPOTIFY_SHARE_RE.exec(v);
  return link ? `spotify:${link[1].toLowerCase()}:${link[2]}` : '';
}

/** Null when the link is usable (or empty, which clears it), else a message for under the field. */
export function spotifyLinkError(input: string): string | null {
  if (!input.trim()) return null;
  if (normalizeSpotifyUri(input)) return null;
  return 'Paste a Spotify link to a playlist, album, song or episode (Share → Copy link).';
}

const SPOTIFY_KIND_LABELS: Record<string, string> = {
  playlist: 'Playlist',
  album: 'Album',
  track: 'Song',
  episode: 'Episode',
};

/** "spotify:playlist:<id>" → "Playlist"; null when it isn't a Spotify URI. */
export function spotifyUriKind(uri: string): string | null {
  const m = SPOTIFY_URI_RE.exec(uri.trim());
  return m ? SPOTIFY_KIND_LABELS[m[1]] : null;
}

// ------------------------------------------------------------------ Spotify status

export const SPOTIFY_NAME_MAX = 64;
export const DEFAULT_SPOTIFY_NAME = 'SkyGlass';

/** Null when the speaker name is acceptable, else a message for under the field. */
export function spotifyNameError(input: string): string | null {
  const name = input.trim();
  if (!name) return 'Give the speaker a name.';
  if (name.length > SPOTIFY_NAME_MAX) return `Keep it to ${SPOTIFY_NAME_MAX} characters or fewer.`;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) return 'Use letters, numbers and punctuation only.';
  return null;
}

export function spotifyStatusLine(status: SpotifyStatus): StatusLine {
  if (!status.installed) return { text: 'Not installed on this mirror', tone: 'default' };
  if (!status.enabled) return { text: 'Off', tone: 'default' };
  switch (status.problem) {
    case 'no_key':
      return { text: 'No Spotify API key on the mirror', tone: 'warning' };
    case 'expired':
      return { text: 'Waiting for a new Spotify build', tone: 'warning' };
    case 'login_needed':
      return { text: 'Not signed in to Spotify yet', tone: 'warning' };
    case 'failed':
      return { text: 'The speaker isn’t running', tone: 'warning' };
  }
  const name = status.deviceName || DEFAULT_SPOTIFY_NAME;
  if (status.state === 'playing') return { text: 'Playing', tone: 'default' };
  if (status.state === 'paused') return { text: 'Paused', tone: 'default' };
  return { text: `Ready as “${name}”`, tone: 'default' };
}

/** Longer explanation for a Spotify problem, or null. */
export function spotifyProblemDetail(status: SpotifyStatus): string | null {
  if (!status.enabled) return null;
  const name = status.deviceName || DEFAULT_SPOTIFY_NAME;
  switch (status.problem) {
    case 'no_key':
      return 'The mirror has no Spotify API key. Run ./scripts/install-spotify.sh on the mirror again to add yours.';
    case 'expired':
      return 'Spotify’s speaker software on the mirror has expired. The mirror downloads a new build by itself, which can take up to a day.';
    case 'login_needed':
      return `Open Spotify on a phone on the same WiFi, tap the device icon and pick “${name}” once. The mirror remembers the sign-in.`;
    case 'failed':
      return 'The Spotify speaker keeps stopping on the mirror. Its log has the details: pm2 logs skyglass-backend.';
    default:
      return null;
  }
}

/** "Artist, Artist · Album" for a track's caption. */
export function trackCaption(track: { artists: string[]; album: string }): string {
  return [track.artists.filter(Boolean).join(', '), track.album].filter(Boolean).join(' · ');
}

// ------------------------------------------------------------------ Errors

/** The parts of an ApiError (lib/api.ts) these screens look at. */
interface ErrorLike {
  status?: number;
  code?: string;
  message?: string;
  /** Parsed error body, e.g. { error: 'Validation failed', details: [{ field, message }] }. */
  details?: Record<string, unknown>;
}

/** First readable field message from a validation error body. */
function validationMessage(err: ErrorLike): string | null {
  const list = err.details?.details;
  if (!Array.isArray(list)) return null;
  for (const item of list) {
    const message =
      item && typeof item === 'object' ? (item as { message?: unknown }).message : null;
    if (typeof message === 'string' && message.trim()) return message.trim().replace(/\.?$/, '.');
  }
  return null;
}

/** The error as an ApiError-like Error, or null for anything else. */
function asApiError(e: unknown): (Error & ErrorLike) | null {
  return e instanceof Error ? (e as Error & ErrorLike) : null;
}

/** The mirror answered 404: its software predates this screen. */
export function isOldMirror(e: unknown): boolean {
  return asApiError(e)?.status === 404;
}

/** The request never reached the mirror (network failure or timeout). */
export function isUnreachable(e: unknown): boolean {
  const err = asApiError(e);
  return err !== null && err.status === undefined;
}

const ADDON_NAMES: Record<AddonId, string> = {
  voice: 'voice assistant',
  spotify: 'Spotify speaker',
};

/** Plain-language message for a failed add-on request. */
export function addonErrorMessage(e: unknown, addon: AddonId, fallback: string): string {
  const err = asApiError(e);
  const name = ADDON_NAMES[addon];
  if (!err) return fallback;
  if (err.status === undefined) {
    return 'Couldn’t reach the mirror. Check that your phone is on the same WiFi, then try again.';
  }
  if (err.status === 404) {
    return `This mirror’s software doesn’t support ${name} settings yet. Install the latest update on the mirror, then try again.`;
  }
  if (err.status === 409 && err.code === 'not_installed') {
    return `The ${name} isn’t installed on this mirror.`;
  }
  if (err.status === 409 && err.code === 'not_configured') {
    return 'Finish setting up the mirror first, then try again.';
  }
  if (err.status === 400 && err.code === 'invalid_key') {
    return 'The mirror didn’t accept that key. Anthropic API keys start with “sk-ant-”; copy the whole key and try again.';
  }
  if (err.status === 400) {
    const field = validationMessage(err);
    if (field) return field;
    if (err.message && !/^HTTP \d+$/.test(err.message) && err.message !== 'Validation failed') {
      return err.message;
    }
  }
  return fallback;
}
