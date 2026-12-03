import { useState, useEffect, useCallback, useRef } from 'react';

/**
 * Update panel on the mirror (top right).
 *
 * The status is polled every minute, every second while a download runs and
 * every 3 s while an install restarts SkyGlass. An install can be started here,
 * from the phone or by auto-update; whichever it was, the panel follows it
 * across the restart (scripts/update.sh stops every service, often for
 * minutes): a new version reloads the page and says "Updated", the same
 * version after a restart means update.sh rolled back, and an error while the
 * backend never went away means update.sh refused before changing anything.
 * It never gives up waiting; the mirror is a kiosk and may have no input, so
 * result panels close on their own.
 */

interface DownloadProgress {
  phase: 'idle' | 'downloading' | 'extracting' | 'installing' | 'complete' | 'error';
  bytesDownloaded: number;
  totalBytes: number;
  percent: number;
  speed: number;
  eta: number;
  error?: string;
}

/** GET /api/update/status (packages/backend/src/services/updater.ts). */
export interface UpdateStatus {
  updateAvailable: boolean;
  currentVersion: string;
  /** The release that will be installed (not always the newest; see newerVersion). */
  latestVersion: string;
  /** Set when an even newer release follows after this one (e.g. after a signing-key change). */
  newerVersion?: string;
  releaseNotes: string;
  releaseName: string;
  publishedAt: string;
  downloadSize: number;
  /** Epoch ms; 0 until the first check after start. */
  lastChecked: number;
  downloadReady: boolean;
  downloadProgress: DownloadProgress;
  /** Why the last check, download or install failed. */
  error?: string;
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes < 0 || !Number.isFinite(bytes)) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

function formatSpeed(bytesPerSec: number): string {
  return formatBytes(bytesPerSec) + '/s';
}

function formatEta(seconds: number): string {
  if (!seconds || seconds <= 0) return '';
  if (seconds < 60) return `${Math.round(seconds)} s left`;
  if (seconds < 3600) return `about ${Math.round(seconds / 60)} min left`;
  return `about ${Math.round(seconds / 3600)} h left`;
}

function formatDate(dateString: string): string {
  if (!dateString) return '';
  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

/** Markdown inline syntax to plain text: links, images, emphasis, code, HTML. */
function plainInline(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<(https?:[^>]+)>/g, '$1')
    .replace(/<\/?[a-zA-Z][^>]*>/g, '')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s).,:;!?]|$)/g, '$1$2')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The first `max` release-note entries as plain text: bullets and paragraphs
 * of a GitHub release body, without headings, code blocks, tables, rules or the
 * "Full Changelog" link.
 */
export function releaseNoteLines(markdown: string | null | undefined, max = 5): string[] {
  const out: string[] = [];
  let inFence = false;
  for (const raw of (markdown ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (/^(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !line || line.startsWith('#') || line.startsWith('|')) continue;
    if (/^([-*_])(\s*\1){2,}$/.test(line)) continue;
    if (/^\*\*Full Changelog\*\*/i.test(line)) continue;
    const text = plainInline(
      line.replace(/^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '').replace(/^>\s?/, '')
    );
    if (text) out.push(text);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * The backend's messages are written for logs; the glass is read from across
 * the room by someone who can't open a log. Unknown messages are kept.
 */
export function friendlyUpdateError(message: string | null | undefined): string | null {
  if (!message) return null;
  // After a rollback: "Update to vX was not installed: <reason>; SkyGlass went back to vY"
  const back = message.match(/update to v(\S+) was not installed.*went back to v(\S+?)\.?$/i);
  if (back) return `v${back[1]} didn’t install; SkyGlass went back to v${back[2]}.`;
  // update.sh refused before changing anything
  const refused = message.match(/was not installed:\s*(.*)$/i);
  if (refused) {
    const reason = refused[1].trim();
    const useful = !!reason && !/see logs|stopped before changing anything/i.test(reason);
    const known = useful ? knownError(reason) : null;
    return `Not installed; SkyGlass is unchanged.${known ? ` ${known}` : useful ? ` ${reason}` : ''}`;
  }
  return knownError(message) ?? message;
}

function knownError(message: string): string | null {
  const m = message.toLowerCase();
  if (
    m.includes('already in progress') ||
    m.includes('another update is already running') ||
    m.includes('another update is being installed')
  )
    return 'Another update is already running.';
  if (
    m.includes('could not fetch release info') ||
    m.includes('could not reach the update server') ||
    m.includes('network') ||
    m.includes('timed out') ||
    m.includes('stalled')
  )
    return 'Couldn’t reach the update server. Check the WiFi connection.';
  if (m.includes('recovered the interrupted update'))
    return 'An earlier interrupted update was undone first. Try again.';
  if (
    m.includes('damaged') ||
    m.includes('checksum') ||
    m.includes('corrupt') ||
    m.includes('incomplete')
  )
    return 'The download was damaged. Download it again.';
  if (m.includes('signature') || m.includes('not signed') || m.includes('refusing to install'))
    return 'This update couldn’t be verified, so it wasn’t installed.';
  if (m.includes('disk space') || m.includes('no space left'))
    return 'Not enough free space on the mirror.';
  return null;
}

// ------------------------------------------------------------------
// Following an install across the restart
// ------------------------------------------------------------------

export interface TrackedInstall {
  from: string;
  to: string;
  startedAt: number;
  /** The backend stopped answering at some point. */
  wentDown: boolean;
}

export type InstallState =
  | ({ phase: 'waiting'; slow: boolean; stuck: boolean } & TrackedInstall)
  | { phase: 'updated'; version: string }
  | { phase: 'rolledBack'; version: string }
  | { phase: 'refused'; reason: string | null }
  /** Ended on the same version with no sign of a failure (e.g. we only saw the end of it). */
  | { phase: 'finished' };

/** npm install on a Pi over a slow line can take this long before anything is wrong. */
export const INSTALL_SLOW_MS = 15 * 60 * 1000;
/** Then a power cycle is the answer: update.sh finishes or undoes it on boot. */
export const INSTALL_STUCK_MS = 60 * 60 * 1000;

/**
 * Next install state from a status poll (`null`: the backend didn't answer).
 * A different version is success; the same version after a restart (or with a
 * fresh, non-installing status) is a rollback; an error while it never went
 * down is a refusal.
 */
export function followInstall(
  t: TrackedInstall,
  status: Pick<UpdateStatus, 'currentVersion' | 'downloadProgress' | 'error'> | null,
  now: number
): InstallState {
  const elapsed = now - t.startedAt;
  const waiting = (wentDown: boolean): InstallState => ({
    phase: 'waiting',
    ...t,
    wentDown,
    slow: elapsed >= INSTALL_SLOW_MS,
    stuck: elapsed >= INSTALL_STUCK_MS,
  });
  if (!status || !status.currentVersion) return waiting(true);
  if (status.currentVersion !== t.from) return { phase: 'updated', version: status.currentVersion };
  const phase = status.downloadProgress?.phase;
  if (phase === 'installing') return waiting(t.wentDown);
  if (!t.wentDown && phase === 'error') {
    return { phase: 'refused', reason: status.downloadProgress.error ?? null };
  }
  // A rollback restarts the backend (we saw it go down) and the backend says so in
  // `error`. Without either, this was the tail of an install we only saw finishing.
  if (!t.wentDown && !/was not installed/i.test(status.error ?? '')) return { phase: 'finished' };
  return { phase: 'rolledBack', version: status.currentVersion };
}

/** Status poll interval: fast while something runs, slow otherwise. */
export function pollDelay(
  status: UpdateStatus | null,
  installing: boolean,
  actionPending: boolean
): number {
  if (installing) return RESTART_POLL_MS;
  const phase = status?.downloadProgress?.phase;
  if (actionPending || phase === 'downloading' || phase === 'extracting') return BUSY_POLL_MS;
  if (phase === 'installing') return BUSY_POLL_MS;
  return IDLE_POLL_MS;
}

const IDLE_POLL_MS = 60 * 1000;
const BUSY_POLL_MS = 1000;
const RESTART_POLL_MS = 3000;
/** Result panels close on their own: the mirror may have no touch screen. */
const RESULT_SHOW_MS = 2 * 60 * 1000;
const UPDATED_SHOW_MS = 30 * 1000;
/** Survives the reload into the new version, to say "Updated to vX". */
const SAVED_INSTALL_KEY = 'skyglass:update-install';

async function fetchStatus(): Promise<UpdateStatus | null> {
  try {
    const response = await fetch('/api/update/status', { cache: 'no-store' });
    if (!response.ok) return null;
    const status = (await response.json()) as UpdateStatus;
    return status && typeof status === 'object' && status.currentVersion ? status : null;
  } catch {
    return null; // connection refused/reset while services restart
  }
}

// Circular progress component
function CircularProgress({
  percent,
  size = 60,
  strokeWidth = 4,
}: {
  percent: number;
  size?: number;
  strokeWidth?: number;
}) {
  const radius = (size - strokeWidth) / 2;
  const circumference = radius * 2 * Math.PI;
  const offset = circumference - (percent / 100) * circumference;

  return (
    <div style={{ position: 'relative', width: size, height: size }}>
      <svg width={size} height={size} style={{ transform: 'rotate(-90deg)' }}>
        {/* Background circle */}
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="var(--color-hairline)"
          strokeWidth={strokeWidth}
        />
        {/* Progress circle */}
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="var(--color-accent)"
          strokeWidth={strokeWidth}
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          strokeLinecap="round"
          style={{ transition: 'stroke-dashoffset 0.3s ease' }}
        />
      </svg>
      <div
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          width: size,
          height: size,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontFamily: 'var(--font-mono)',
          fontSize: '13px',
          fontWeight: 500,
        }}
      >
        {percent}%
      </div>
    </div>
  );
}

// Animated download icon
function DownloadIcon({ animating }: { animating: boolean }) {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
    >
      <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4" />
      <g
        style={{
          animation: animating ? 'downloadBounce 0.6s ease-in-out infinite' : 'none',
        }}
      >
        <polyline points="7,10 12,15 17,10" />
        <line x1="12" y1="15" x2="12" y2="3" />
      </g>
      <style>{`
        @keyframes downloadBounce {
          0%, 100% { transform: translateY(0); }
          50% { transform: translateY(3px); }
        }
      `}</style>
    </svg>
  );
}

// Phase indicator icons
function PhaseIcon({ phase }: { phase: DownloadProgress['phase'] }) {
  if (phase === 'downloading') {
    return <DownloadIcon animating={true} />;
  }
  if (phase === 'extracting') {
    return (
      <svg
        width="20"
        height="20"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        style={{ animation: 'spin 1s linear infinite' }}
      >
        <path d="M21 12a9 9 0 01-9 9m9-9a9 9 0 00-9-9m9 9H3m9 9a9 9 0 01-9-9m9 9c1.657 0 3-4.03 3-9s-1.343-9-3-9m0 18c-1.657 0-3-4.03-3-9s1.343-9 3-9" />
        <style>{`
          @keyframes spin {
            100% { transform: rotate(360deg); }
          }
        `}</style>
      </svg>
    );
  }
  if (phase === 'installing') {
    return (
      <svg
        width="20"
        height="20"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        style={{ animation: 'pulse 1s ease-in-out infinite' }}
      >
        <path d="M14.7 6.3a1 1 0 000 1.4l1.6 1.6a1 1 0 001.4 0l3.77-3.77a6 6 0 01-7.94 7.94l-6.91 6.91a2.12 2.12 0 01-3-3l6.91-6.91a6 6 0 017.94-7.94l-3.76 3.76z" />
        <style>{`
          @keyframes pulse {
            0%, 100% { opacity: 1; }
            50% { opacity: 0.5; }
          }
        `}</style>
      </svg>
    );
  }
  if (phase === 'complete') {
    return (
      <svg
        width="20"
        height="20"
        viewBox="0 0 24 24"
        fill="none"
        stroke="var(--color-accent)"
        strokeWidth="2"
      >
        <path d="M20 6L9 17l-5-5" />
      </svg>
    );
  }
  if (phase === 'error') {
    return (
      <svg
        width="20"
        height="20"
        viewBox="0 0 24 24"
        fill="none"
        stroke="var(--color-negative)"
        strokeWidth="2"
      >
        <circle cx="12" cy="12" r="10" />
        <line x1="15" y1="9" x2="9" y2="15" />
        <line x1="9" y1="9" x2="15" y2="15" />
      </svg>
    );
  }
  return null;
}

interface SavedInstall {
  from: string;
  to: string;
  startedAt: number;
  /** Set right before the page reloads into the new version. */
  reloaded?: boolean;
}

/** Kept in sessionStorage so the page reloaded into the new version can say "Updated". */
function readSavedInstall(): SavedInstall | null {
  try {
    const raw = window.sessionStorage.getItem(SAVED_INSTALL_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as SavedInstall;
    return v && typeof v.from === 'string' && typeof v.startedAt === 'number' ? v : null;
  } catch {
    return null;
  }
}

function writeSavedInstall(v: SavedInstall | null): void {
  try {
    if (v) window.sessionStorage.setItem(SAVED_INSTALL_KEY, JSON.stringify(v));
    else window.sessionStorage.removeItem(SAVED_INSTALL_KEY);
  } catch {
    // private mode or blocked storage: no "Updated" note after the reload
  }
}

export type Busy = 'download' | 'install' | null;

export interface UpdateNotificationViewProps {
  status: UpdateStatus | null;
  install: InstallState | null;
  /** Version just installed (shown for a short while after the reload). */
  justUpdated: string | null;
  dismissedVersion: string | null;
  showDetails: boolean;
  busy: Busy;
  actionError: string | null;
  onDismiss: () => void;
  onToggleDetails: () => void;
  onDownload: () => void;
  onInstall: () => void;
  onCloseResult: () => void;
}

/** The panel for a given state; no fetching, no timers. */
export function UpdateNotificationView({
  status,
  install,
  justUpdated,
  dismissedVersion,
  showDetails,
  busy,
  actionError,
  onDismiss,
  onToggleDetails,
  onDownload,
  onInstall,
  onCloseResult,
}: UpdateNotificationViewProps) {
  if (install) {
    const waiting = install.phase === 'waiting' || install.phase === 'updated';
    let title: string;
    let text: string;
    if (install.phase === 'updated') {
      title = `Updated to v${install.version}`;
      text = 'Reloading…';
    } else if (install.phase === 'waiting') {
      title = install.to ? `Installing v${install.to}` : 'Installing update';
      text = install.stuck
        ? 'SkyGlass hasn’t come back after an hour. Unplug the mirror for 10 seconds and plug it back in; it finishes or undoes the update when it starts.'
        : install.slow
          ? 'Taking longer than usual (slow internet?). Keep the mirror plugged in; it finishes or undoes the update on its own.'
          : install.wentDown
            ? 'SkyGlass is restarting. This usually takes a few minutes. Keep the mirror plugged in.'
            : 'The screen will go blank for a few minutes while SkyGlass restarts. Keep the mirror plugged in.';
    } else if (install.phase === 'rolledBack') {
      title = 'Update didn’t install';
      text = `SkyGlass went back to v${install.version} and is working normally. You can try again later from the phone app.`;
    } else {
      title = 'Update didn’t install';
      text =
        friendlyUpdateError(install.phase === 'refused' ? install.reason : null) ??
        'Not installed; SkyGlass is unchanged. You can try again later from the phone app.';
    }
    return (
      <div style={styles.container}>
        <div style={styles.notification} role="status" aria-live="polite">
          <div style={styles.header}>
            <span style={styles.icon}>
              <PhaseIcon phase={waiting ? 'installing' : 'error'} />
            </span>
            <span style={styles.title}>{title}</span>
            {!waiting && (
              <button
                style={styles.closeButton}
                onClick={onCloseResult}
                title="Close"
                aria-label="Close"
              >
                &times;
              </button>
            )}
          </div>
          <div style={{ ...styles.releaseName, marginBottom: 0 }}>{text}</div>
        </div>
      </div>
    );
  }

  if (justUpdated) {
    return (
      <div style={styles.container}>
        <div style={styles.notification} role="status">
          <div style={{ ...styles.header, marginBottom: 0 }}>
            <span style={styles.icon}>
              <PhaseIcon phase="complete" />
            </span>
            <span style={styles.title}>Updated to v{justUpdated}</span>
          </div>
        </div>
      </div>
    );
  }

  if (!status?.updateAvailable) return null;

  const { downloadProgress } = status;
  const isDownloading = downloadProgress.phase === 'downloading';
  const isProcessing = ['extracting', 'installing'].includes(downloadProgress.phase);
  const isActive = isDownloading || isProcessing;
  // Dismissed for this version only; a newer release, or a download someone
  // else started, brings it back.
  if (!isActive && dismissedVersion === status.latestVersion) return null;

  const errorMessage =
    actionError ??
    friendlyUpdateError(
      downloadProgress.phase === 'error'
        ? downloadProgress.error || status.error || 'Something went wrong'
        : status.error
    );
  const starting = busy === 'install';

  // Phase labels
  const phaseLabels: Record<DownloadProgress['phase'], string> = {
    idle: 'Ready to download',
    downloading: 'Downloading update…',
    extracting: 'Unpacking…',
    installing: 'Installing…',
    complete: 'Complete',
    error: 'Error',
  };

  const releaseLines = releaseNoteLines(status.releaseNotes);
  const total = downloadProgress.totalBytes || status.downloadSize;

  return (
    <div style={styles.container}>
      <div
        style={{
          ...styles.notification,
          maxWidth: showDetails ? '400px' : '350px',
        }}
        role="status"
      >
        {/* Header */}
        <div style={styles.header}>
          <span style={styles.icon}>
            <PhaseIcon
              phase={isActive ? downloadProgress.phase : starting ? 'installing' : 'idle'}
            />
          </span>
          <span style={styles.title}>
            {isActive
              ? phaseLabels[downloadProgress.phase]
              : starting
                ? 'Starting the update…'
                : 'Update available'}
          </span>
          {!isActive && !starting && (
            <button
              style={styles.closeButton}
              onClick={onDismiss}
              title="Dismiss"
              aria-label="Dismiss"
            >
              &times;
            </button>
          )}
        </div>

        {/* Progress while downloading; installing has no meaningful percentage */}
        {isDownloading && (
          <div style={styles.progressSection}>
            <div style={styles.progressRow}>
              <CircularProgress percent={downloadProgress.percent} />
              <div style={styles.progressInfo}>
                <div style={styles.progressText}>
                  {formatBytes(downloadProgress.bytesDownloaded)} / {formatBytes(total)}
                </div>
                <div style={styles.progressMeta}>
                  {downloadProgress.speed > 0 ? formatSpeed(downloadProgress.speed) : 'Starting…'}
                  {downloadProgress.eta > 0 && (
                    <span style={{ marginLeft: '8px' }}>{formatEta(downloadProgress.eta)}</span>
                  )}
                </div>
              </div>
            </div>

            {/* Progress bar */}
            <div style={styles.progressBarContainer}>
              <div
                style={{
                  ...styles.progressBar,
                  width: `${Math.max(0, Math.min(100, downloadProgress.percent || 0))}%`,
                }}
              />
            </div>
          </div>
        )}
        {isProcessing && (
          <div style={{ ...styles.releaseName, marginBottom: 0 }}>
            The screen will go blank for a few minutes while SkyGlass restarts.
          </div>
        )}

        {/* Error display */}
        {errorMessage && !isActive && !starting && (
          <div style={styles.errorBox} role="alert">
            <PhaseIcon phase="error" />
            <span>{errorMessage}</span>
          </div>
        )}

        {/* Version info when not downloading */}
        {!isActive && (
          <>
            <div style={styles.info}>
              <span style={styles.version}>
                v{status.currentVersion} → v{status.latestVersion}
              </span>
              <span style={styles.releaseInfo}>{formatBytes(status.downloadSize)}</span>
            </div>

            {status.releaseName && <div style={styles.releaseName}>{status.releaseName}</div>}

            {status.newerVersion && (
              <div style={styles.followsNote}>v{status.newerVersion} follows after this update</div>
            )}

            {/* Downloaded badge */}
            {status.downloadReady && !starting && (
              <div style={styles.readyBadge}>
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                >
                  <path d="M20 6L9 17l-5-5" />
                </svg>
                Downloaded, ready to install
              </div>
            )}
          </>
        )}

        {/* Release notes (expandable) */}
        {showDetails && !isActive && releaseLines.length > 0 && (
          <div style={styles.changes}>
            <div style={styles.changesTitle}>
              Release notes
              {formatDate(status.publishedAt) && (
                <span style={styles.releaseDate}>{formatDate(status.publishedAt)}</span>
              )}
            </div>
            <ul style={styles.changesList}>
              {releaseLines.map((line, i) => (
                <li key={i} style={styles.changeItem}>
                  {line}
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Actions */}
        {!isActive && !starting && (
          <div style={styles.actions}>
            {releaseLines.length > 0 && (
              <button
                style={styles.detailsButton}
                onClick={onToggleDetails}
                aria-expanded={showDetails}
              >
                {showDetails ? 'Hide' : 'Details'}
              </button>
            )}

            {status.downloadReady ? (
              <button style={styles.updateButton} onClick={onInstall} disabled={busy !== null}>
                Install now
              </button>
            ) : (
              <button
                style={{ ...styles.downloadButton, opacity: busy ? 0.6 : 1 }}
                onClick={onDownload}
                disabled={busy !== null}
              >
                <DownloadIcon animating={busy === 'download'} />
                <span>
                  {busy === 'download'
                    ? 'Starting…'
                    : downloadProgress.phase === 'error'
                      ? 'Try again'
                      : 'Download'}
                </span>
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function UpdateNotification() {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [showDetails, setShowDetails] = useState(false);
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(null);
  const [install, setInstall] = useState<InstallState | null>(null);
  const [justUpdated, setJustUpdated] = useState<string | null>(null);
  const [busy, setBusyState] = useState<Busy>(null);
  // Shown in the panel: the mirror is a kiosk, so a blocking alert() could
  // never be dismissed.
  const [actionError, setActionError] = useState<string | null>(null);

  const busyRef = useRef<Busy>(null);
  const statusRef = useRef<UpdateStatus | null>(null);
  const trackedRef = useRef<TrackedInstall | null>(null);
  /** The page was reloaded into the version an install just put in place. */
  const reloadedFromRef = useRef<string | null>(null);
  const kickRef = useRef<() => void>(() => {});
  const hideTimer = useRef<number | undefined>(undefined);

  const setBusy = (b: Busy) => {
    busyRef.current = b;
    setBusyState(b);
  };

  const showFor = useCallback((ms: number, clear: () => void) => {
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(clear, ms);
  }, []);

  const startTracking = useCallback((from: string, to: string) => {
    if (trackedRef.current) return;
    const t: TrackedInstall = { from, to, startedAt: Date.now(), wentDown: false };
    trackedRef.current = t;
    writeSavedInstall({ from, to, startedAt: t.startedAt });
    setInstall({ phase: 'waiting', ...t, slow: false, stuck: false });
  }, []);

  /** One poll: follows an install, or refreshes the status. */
  const poll = useCallback(async () => {
    const s = await fetchStatus();
    const t = trackedRef.current;
    if (t) {
      const next = followInstall(t, s, Date.now());
      if (s) {
        statusRef.current = s;
        setStatus(s);
      }
      if (next.phase === 'waiting') {
        trackedRef.current = {
          from: next.from,
          to: next.to,
          startedAt: next.startedAt,
          wentDown: next.wentDown,
        };
        setInstall(next);
      } else if (next.phase === 'updated') {
        writeSavedInstall({ from: t.from, to: t.to, startedAt: t.startedAt, reloaded: true });
        setInstall(next);
        window.location.reload();
      } else if (next.phase === 'finished') {
        trackedRef.current = null;
        writeSavedInstall(null);
        setInstall(null);
      } else {
        trackedRef.current = null;
        writeSavedInstall(null);
        setInstall(next);
        showFor(RESULT_SHOW_MS, () => setInstall(null));
      }
      return;
    }
    if (!s) return; // keep the last known status
    statusRef.current = s;
    setStatus(s);
    if (reloadedFromRef.current !== null) {
      if (s.currentVersion !== reloadedFromRef.current) {
        setJustUpdated(s.currentVersion);
        showFor(UPDATED_SHOW_MS, () => setJustUpdated(null));
      }
      reloadedFromRef.current = null;
    }
    // Started from the phone or by auto-update: follow it too.
    if (s.downloadProgress?.phase === 'installing')
      startTracking(s.currentVersion, s.latestVersion);
  }, [showFor, startTracking]);

  useEffect(() => {
    // Resume after a reload: into the new version ("Updated"), or mid-install.
    const saved = readSavedInstall();
    if (saved?.reloaded) {
      reloadedFromRef.current = saved.from;
      writeSavedInstall(null);
    } else if (saved) {
      trackedRef.current = {
        from: saved.from,
        to: saved.to,
        startedAt: saved.startedAt,
        wentDown: true,
      };
    }

    let cancelled = false;
    let running = false;
    let timer: number | undefined;
    const tick = async () => {
      if (running || cancelled) return;
      running = true;
      window.clearTimeout(timer);
      try {
        await poll();
      } finally {
        running = false;
        if (!cancelled) {
          timer = window.setTimeout(
            tick,
            pollDelay(statusRef.current, !!trackedRef.current, busyRef.current !== null)
          );
        }
      }
    };
    kickRef.current = () => void tick();
    void tick();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      window.clearTimeout(hideTimer.current);
    };
  }, [poll]);

  const downloadUpdate = async () => {
    if (busyRef.current) return;
    setBusy('download');
    setActionError(null);
    // The request resolves when the download has finished; poll for progress.
    window.setTimeout(() => kickRef.current(), BUSY_POLL_MS);
    try {
      const response = await fetch('/api/update/download', { method: 'POST' });
      const result = (await response.json().catch(() => ({}))) as {
        success?: boolean;
        message?: string;
      };
      if (!result.success && !/download already in progress/i.test(result.message ?? '')) {
        setActionError(
          friendlyUpdateError(result.message) ?? 'The download didn’t finish. Try again.'
        );
      }
    } catch {
      setActionError('Lost contact with SkyGlass during the download. Try again.');
    } finally {
      setBusy(null);
      kickRef.current();
    }
  };

  const applyUpdate = async () => {
    if (busyRef.current || !status) return;
    const from = status.currentVersion;
    const to = status.latestVersion;
    setBusy('install');
    setActionError(null);
    try {
      const response = await fetch('/api/update/apply', { method: 'POST' });
      const result = (await response.json().catch(() => ({}))) as {
        success?: boolean;
        message?: string;
      };
      if (result.success) {
        startTracking(from, to);
      } else {
        setActionError(
          friendlyUpdateError(result.message) ?? 'The update didn’t start. Try again.'
        );
      }
    } catch {
      // If it did start, the next poll sees 'installing' (or SkyGlass gone) and follows it.
      setActionError('Couldn\u2019t reach SkyGlass to start the update. Try again.');
    } finally {
      setBusy(null);
      kickRef.current();
    }
  };

  return (
    <UpdateNotificationView
      status={status}
      install={install}
      justUpdated={justUpdated}
      dismissedVersion={dismissedVersion}
      showDetails={showDetails}
      busy={busy}
      actionError={actionError}
      onDismiss={() => setDismissedVersion(status?.latestVersion ?? null)}
      onToggleDetails={() => setShowDetails((v) => !v)}
      onDownload={downloadUpdate}
      onInstall={applyUpdate}
      onCloseResult={() => {
        window.clearTimeout(hideTimer.current);
        setInstall(null);
      }}
    />
  );
}

// Glass Cockpit: black panel with a hairline edge (it floats over widgets, so
// it is opaque), sky blue for progress and the primary action, mono for data.
const styles: Record<string, React.CSSProperties> = {
  container: {
    position: 'fixed',
    top: '24px',
    right: '24px',
    zIndex: 9999,
    fontFamily: 'var(--font-primary)',
  },
  notification: {
    background: 'var(--color-background)',
    border: '1px solid var(--color-hairline)',
    borderRadius: '16px',
    padding: '20px',
    minWidth: '320px',
    color: 'var(--color-text)',
    transition: 'max-width 0.3s ease',
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    marginBottom: '14px',
  },
  icon: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    color: 'var(--color-accent)',
  },
  title: {
    fontSize: '17px',
    fontWeight: 500,
    flex: 1,
  },
  closeButton: {
    background: 'none',
    border: 'none',
    color: 'var(--color-text-dim)',
    fontSize: '24px',
    cursor: 'pointer',
    padding: '0 4px',
    lineHeight: 1,
    minWidth: '44px',
    minHeight: '44px',
    margin: '-12px -12px -12px 0',
  },
  progressSection: {
    marginBottom: '14px',
  },
  progressRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '16px',
    marginBottom: '14px',
  },
  progressInfo: {
    flex: 1,
  },
  progressText: {
    fontFamily: 'var(--font-mono)',
    fontSize: '14px',
    marginBottom: '4px',
  },
  progressMeta: {
    fontFamily: 'var(--font-mono)',
    fontSize: '13px',
    color: 'var(--color-text-dim)',
  },
  progressBarContainer: {
    height: '3px',
    background: 'var(--color-hairline)',
    borderRadius: '2px',
    overflow: 'hidden',
  },
  progressBar: {
    height: '100%',
    background: 'var(--color-accent)',
    borderRadius: '2px',
    transition: 'width 0.3s ease',
  },
  errorBox: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    padding: '12px 14px',
    border: '1px solid rgba(255, 82, 82, 0.4)',
    borderRadius: '12px',
    fontSize: '14px',
    color: 'var(--color-negative)',
    marginBottom: '14px',
  },
  info: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: '10px',
  },
  version: {
    fontFamily: 'var(--font-mono)',
    fontSize: '15px',
  },
  releaseInfo: {
    fontFamily: 'var(--font-mono)',
    fontSize: '13px',
    color: 'var(--color-text-dim)',
  },
  releaseName: {
    fontSize: '15px',
    lineHeight: 1.5,
    marginBottom: '14px',
    color: 'rgba(255, 255, 255, 0.68)',
  },
  followsNote: {
    fontSize: '13px',
    lineHeight: 1.5,
    marginTop: '-8px',
    marginBottom: '14px',
    color: 'rgba(255, 255, 255, 0.5)',
  },
  readyBadge: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    fontSize: '14px',
    color: 'var(--color-accent)',
    marginBottom: '14px',
  },
  changes: {
    borderTop: '1px solid var(--color-hairline)',
    paddingTop: '14px',
    marginBottom: '14px',
  },
  changesTitle: {
    fontSize: '11px',
    fontWeight: 500,
    marginBottom: '8px',
    textTransform: 'uppercase',
    letterSpacing: '0.14em',
    color: 'var(--color-text-dim)',
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  releaseDate: {
    fontFamily: 'var(--font-mono)',
    textTransform: 'none',
    letterSpacing: 0,
    fontSize: '12px',
  },
  changesList: {
    margin: 0,
    paddingLeft: '18px',
    fontSize: '14px',
    lineHeight: 1.6,
  },
  changeItem: {
    marginBottom: '4px',
    color: 'rgba(255, 255, 255, 0.68)',
  },
  actions: {
    display: 'flex',
    gap: '10px',
  },
  detailsButton: {
    flex: 1,
    height: '44px',
    padding: '0 18px',
    border: '1px solid rgba(255, 255, 255, 0.24)',
    borderRadius: '22px',
    background: 'transparent',
    color: 'var(--color-text)',
    fontFamily: 'inherit',
    fontSize: '15px',
    fontWeight: 500,
    cursor: 'pointer',
  },
  downloadButton: {
    flex: 1,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '6px',
    height: '44px',
    padding: '0 18px',
    border: 'none',
    borderRadius: '22px',
    background: 'var(--color-accent)',
    color: '#00141f',
    fontFamily: 'inherit',
    fontSize: '15px',
    fontWeight: 600,
    cursor: 'pointer',
  },
  updateButton: {
    flex: 1,
    height: '44px',
    padding: '0 18px',
    border: 'none',
    borderRadius: '22px',
    background: 'var(--color-accent)',
    color: '#00141f',
    fontFamily: 'inherit',
    fontSize: '15px',
    fontWeight: 600,
    cursor: 'pointer',
  },
};
