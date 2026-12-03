/**
 * Pure logic for the Software Updates screen (app/updates.tsx): release notes,
 * friendly error text and following an install across the mirror's restart.
 *
 * The backend contract (packages/backend/src/services/updater.ts):
 * - POST /api/update/apply answers once scripts/update.sh is launched; the status
 *   phase is then 'installing' and the mirror stops all its services a few
 *   seconds later (npm install can keep it down for many minutes on a Pi).
 * - Success: it comes back on a different currentVersion.
 * - Rollback: it comes back on the same version, with a fresh status (phase
 *   'idle', updateAvailable false until its first check 30 s after start).
 * - Refused (bad signature, low disk, lock held): update.sh exits without
 *   stopping anything; the backend stays up and reports phase 'error' with the
 *   reason in downloadProgress.error.
 */

import type { UpdateStatus } from './api';

export type UpdatePhase = UpdateStatus['downloadProgress']['phase'];

/** status.error describes a failed install (not a failed check). */
export function isInstallFailure(message: string | null | undefined): boolean {
  return !!message && /was not installed/i.test(message);
}

/** Phases during which the mirror is busy and the status should be polled quickly. */
export function isBusyPhase(phase: UpdatePhase | undefined): boolean {
  return phase === 'downloading' || phase === 'extracting' || phase === 'installing';
}

// ------------------------------------------------------------------
// Release notes (GitHub release bodies are Markdown)
// ------------------------------------------------------------------

export interface ReleaseNoteLine {
  kind: 'heading' | 'bullet' | 'text';
  text: string;
}

/** Markdown inline syntax to plain text: links, images, emphasis, code, HTML. */
export function plainInline(text: string): string {
  return (
    text
      // images ![alt](url) -> alt, links [text](url) -> text
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      // <https://…> autolinks and HTML tags
      .replace(/<(https?:[^>]+)>/g, '$1')
      .replace(/<\/?[a-zA-Z][^>]*>/g, '')
      // **bold**, __bold__, *em*, _em_, ~~strike~~, `code`
      .replace(/(\*\*|__)(.+?)\1/g, '$2')
      .replace(/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s).,:;!?]|$)/g, '$1$2')
      .replace(/~~(.+?)~~/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

/**
 * Release notes as display lines: headings, bullets and paragraphs, with the
 * Markdown syntax removed. Code fences, tables, rules and the "Full Changelog"
 * compare link GitHub appends are dropped. At most `maxLines` lines; `more` is
 * true when some were left out.
 */
export function parseReleaseNotes(
  markdown: string | null | undefined,
  maxLines = 12
): { lines: ReleaseNoteLine[]; more: boolean } {
  const lines: ReleaseNoteLine[] = [];
  let inFence = false;
  for (const raw of (markdown ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (/^(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !line) continue;
    if (/^([-*_])(\s*\1){2,}$/.test(line)) continue; // horizontal rule
    if (/^\|/.test(line)) continue; // table row
    if (/^\*\*Full Changelog\*\*/i.test(line)) continue;

    let entry: ReleaseNoteLine;
    const heading = line.match(/^#{1,6}\s+(.*)$/);
    const bullet = line.match(/^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/);
    if (heading) entry = { kind: 'heading', text: plainInline(heading[1].replace(/#+$/, '')) };
    else if (bullet) entry = { kind: 'bullet', text: plainInline(bullet[1]) };
    else entry = { kind: 'text', text: plainInline(line.replace(/^>\s?/, '')) };
    if (entry.text) lines.push(entry);
  }
  // A trailing heading with nothing under it reads oddly once cut.
  const kept = lines.slice(0, maxLines);
  while (kept.length && kept[kept.length - 1].kind === 'heading') kept.pop();
  return { lines: kept, more: lines.length > maxLines };
}

// ------------------------------------------------------------------
// Errors
// ------------------------------------------------------------------

/**
 * The mirror's update messages are written for logs; say what happened and what
 * to do in words a pilot reading a phone can act on. Unknown messages are kept.
 */
export function friendlyUpdateError(message: string | null | undefined): string | null {
  if (!message) return null;
  // After a rollback (kept in status.error until a later install works):
  // "Update to vX was not installed: <reason>; SkyGlass went back to vY"
  const back = message.match(/update to v(\S+) was not installed.*went back to v(\S+?)\.?$/i);
  if (back) {
    return `The update to v${back[1]} didn’t install, so your mirror went back to v${back[2]}. It is working normally; you can try again later.`;
  }
  // update.sh refused before changing anything: "Update to vX was not installed: <reason>"
  const refused = message.match(/was not installed:\s*(.*)$/i);
  if (refused) {
    const reason = refused[1].trim();
    const useful = !!reason && !/see logs|stopped before changing anything/i.test(reason);
    const known = useful ? knownUpdateError(reason) : null;
    return `The update was not installed and your mirror is unchanged.${
      known ? ` ${known}` : useful ? ` Reason: ${reason}` : ''
    }`;
  }
  if (message.toLowerCase().includes('download already in progress')) return null;
  return knownUpdateError(message) ?? message;
}

function knownUpdateError(message: string): string | null {
  const m = message.toLowerCase();
  if (m.includes('update already in progress') || m.includes('another update is being installed'))
    return 'An update is already being installed on your mirror. Try again in a few minutes.';
  if (m.includes('not configured'))
    return 'This mirror isn’t set up to receive updates. Contact SkyGlass support.';
  if (
    m.includes('could not fetch release info') ||
    m.includes('could not reach the update server') ||
    m.includes('network') ||
    m.includes('timed out') ||
    m.includes('econn') ||
    m.includes('enotfound') ||
    m.includes('stalled')
  )
    return 'Your mirror couldn’t reach the update server. Check that it is connected to WiFi and try again.';
  if (m.includes('another update is already running'))
    return 'Another update is already running on your mirror. Wait a few minutes, then try again.';
  if (m.includes('recovered the interrupted update'))
    return 'Your mirror first had to undo an earlier interrupted update. Tap Install again.';
  if (
    m.includes('damaged') ||
    m.includes('checksum') ||
    m.includes('corrupt') ||
    m.includes('incomplete')
  )
    return 'The download was damaged. Download the update again.';
  if (m.includes('signature') || m.includes('not signed') || m.includes('refusing to install'))
    return 'This update could not be verified as coming from SkyGlass, so it was not installed. Your mirror is unchanged. Try again later.';
  if (m.includes('disk space') || m.includes('no space left'))
    return 'Your mirror doesn’t have enough free space to install this update.';
  if (m.includes('no updates available')) return 'There is no update to install right now.';
  return null;
}

// ------------------------------------------------------------------
// Following an install across the restart
// ------------------------------------------------------------------

export interface TrackedInstall {
  /** Version the mirror ran when the install started. */
  from: string;
  /** Version being installed. */
  to: string;
  startedAt: number;
  /** The mirror stopped answering at some point since startedAt. */
  wentDown: boolean;
}

export type InstallOutcome =
  | { kind: 'waiting'; slow: boolean; stuck: boolean; down: boolean }
  | { kind: 'updated'; version: string }
  | { kind: 'rolledBack'; version: string }
  | { kind: 'refused'; reason: string | null }
  /** Ended on the same version with no sign of a failure (we only saw the end of it). */
  | { kind: 'finished' };

/** After this long a normal install is overdue (npm install on a slow line). */
export const INSTALL_SLOW_MS = 15 * 60 * 1000;
/** After this long something is wrong; suggest a power cycle (update.sh resumes its rollback). */
export const INSTALL_STUCK_MS = 60 * 60 * 1000;

/**
 * Where an install stands, given the latest status poll (`null`: the mirror did
 * not answer). Also returns the tracked install updated with `wentDown`.
 */
export function followInstall(
  tracked: TrackedInstall,
  status: Pick<UpdateStatus, 'currentVersion' | 'downloadProgress' | 'error'> | null,
  now: number
): { tracked: TrackedInstall; outcome: InstallOutcome } {
  const elapsed = now - tracked.startedAt;
  const waiting = (t: TrackedInstall, down: boolean) => ({
    tracked: t,
    outcome: {
      kind: 'waiting' as const,
      slow: elapsed >= INSTALL_SLOW_MS,
      stuck: elapsed >= INSTALL_STUCK_MS,
      down,
    },
  });

  if (!status || !status.currentVersion) {
    return waiting(tracked.wentDown ? tracked : { ...tracked, wentDown: true }, true);
  }
  if (status.currentVersion !== tracked.from) {
    return { tracked, outcome: { kind: 'updated', version: status.currentVersion } };
  }
  const phase = status.downloadProgress?.phase;
  if (phase === 'installing') return waiting(tracked, false);
  if (!tracked.wentDown && phase === 'error') {
    return {
      tracked,
      outcome: { kind: 'refused', reason: status.downloadProgress.error ?? null },
    };
  }
  // A rollback restarts the mirror (perhaps between two polls) and the backend then
  // says so in `error`. Without either sign, this was only the end of an install.
  if (!tracked.wentDown && !/was not installed/i.test(status.error ?? '')) {
    return { tracked, outcome: { kind: 'finished' } };
  }
  return { tracked, outcome: { kind: 'rolledBack', version: status.currentVersion } };
}

// ------------------------------------------------------------------
// Formatting
// ------------------------------------------------------------------

export function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes < 0 || !Number.isFinite(bytes)) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

export function formatEta(seconds: number | null | undefined): string {
  if (!seconds || seconds <= 0) return '';
  if (seconds < 60) return `${Math.round(seconds)} s left`;
  if (seconds < 3600) return `about ${Math.round(seconds / 60)} min left`;
  return `about ${Math.round(seconds / 3600)} h left`;
}
