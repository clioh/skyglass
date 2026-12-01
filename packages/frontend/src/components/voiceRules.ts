/**
 * Rules for the voice assistant overlay (VoiceOverlay.tsx): what it shows
 * for a status, and when a spotlighted widget may cover the layout. Pure
 * functions, so they can be tested without a DOM.
 *
 * Precedence with the rest of the mirror:
 *
 * - Setup, license, provisioning, registration, "not on the mirror" and the
 *   loading screens: App returns early for those, and VoiceOverlay is only
 *   mounted on the mirror screen, so voice never shows over them.
 * - Pairing code (z-index 10000) and orientation check (9000) are mounted
 *   beside App and sit above the overlay (z-index 200), so they win.
 * - Recognition greeting (100) and idle Now Playing (80) sit below it: a
 *   wake word answered while either is up is acknowledged at once.
 * - Phone layout preview: the mic indicator and the conversation still show
 *   (someone spoke to the mirror), but no spotlight covers the layout being
 *   edited.
 * - Asleep (nobody present): nothing, unless an exchange is in progress
 *   (listening, thinking, speaking, or a reply still up). The backend wakes
 *   the display on a wake word.
 */

import type { VoiceSpotlight, VoiceStatus } from './modules/useVoiceStatus';

export type VoiceView = 'none' | 'idle' | 'listening' | 'thinking' | 'reply';

/** The wake-word hint stays this long after the microphone opens. */
export const HINT_MS = 6000;
/** A spotlight further out than this is treated as bogus and ignored. */
export const MAX_SPOTLIGHT_MS = 10 * 60_000;

function usable(status: VoiceStatus | null): status is VoiceStatus {
  return status !== null && status.installed && status.enabled;
}

/** Listening, thinking, speaking, or a reply still on the glass. */
export function exchangeInProgress(status: VoiceStatus | null): boolean {
  if (!usable(status)) return false;
  return (
    status.state === 'listening' ||
    status.state === 'thinking' ||
    status.state === 'speaking' ||
    status.reply !== null
  );
}

/** What the overlay shows. `awake`: someone is present (App's isPresent). */
export function voiceView(status: VoiceStatus | null, awake: boolean): VoiceView {
  if (!usable(status)) return 'none';
  if (!awake && !exchangeInProgress(status)) return 'none';
  switch (status.state) {
    case 'listening':
      return 'listening';
    case 'thinking':
      return 'thinking';
    case 'speaking':
      return 'reply';
  }
  if (status.reply !== null) return 'reply';
  return status.state === 'idle' ? 'idle' : 'none';
}

/** The microphone is open (or recording): the privacy indicator shows. */
export function micOpen(status: VoiceStatus | null): boolean {
  return (
    usable(status) &&
    status.problem !== 'no_microphone' &&
    (status.state === 'idle' ||
      status.state === 'listening' ||
      status.state === 'thinking' ||
      status.state === 'speaking')
  );
}

/** Small persistent "no microphone" note: enabled, awake and no mic found. */
export function showNoMicrophone(status: VoiceStatus | null, awake: boolean): boolean {
  return awake && usable(status) && status.problem === 'no_microphone';
}

/**
 * The spotlight to show now, or null: set, in the future (and not absurdly
 * far), for a widget this mirror knows, and not during a layout preview.
 */
export function activeSpotlight(
  status: VoiceStatus | null,
  input: { now: number; awake: boolean; preview: boolean; known: (id: string) => boolean }
): VoiceSpotlight | null {
  if (!usable(status) || !status.spotlight || input.preview) return null;
  // No awake check: the backend keeps the display on for the whole spotlight,
  // and refuses personal widgets while nobody is at the mirror.
  const { module, until } = status.spotlight;
  if (until <= input.now || until - input.now > MAX_SPOTLIGHT_MS) return null;
  return input.known(module) ? status.spotlight : null;
}

/** Type size step for a reply, so long answers still fit on the glass. */
export function replySize(reply: string): 'short' | 'medium' | 'long' | 'xlong' {
  if (reply.length <= 60) return 'short';
  if (reply.length <= 160) return 'medium';
  if (reply.length <= 360) return 'long';
  return 'xlong';
}
