/**
 * Software Updates Screen
 * Manage mirror software updates from the mobile app.
 *
 * Installing restarts the mirror (scripts/update.sh stops every service, so it
 * doesn't answer for minutes); the screen follows the install across that gap
 * and says how it ended: updated, rolled back, or refused before anything was
 * changed. Logic in lib/updateFlow.ts.
 */

import { useState, useEffect, useCallback, useRef, type ReactNode } from 'react';
import { View, StyleSheet, ScrollView, RefreshControl } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import Svg, { Circle } from 'react-native-svg';
import { api, ApiError, UpdateStatus } from '@/lib/api';
import {
  followInstall,
  formatBytes,
  formatEta,
  friendlyUpdateError,
  isBusyPhase,
  isInstallFailure,
  parseReleaseNotes,
  type InstallOutcome,
  type TrackedInstall,
} from '@/lib/updateFlow';
import { Button, Footer, Notice, SectionLabel, Spinner, Text, TextButton } from '@/components/ui';
import { colors, fonts, spacing, typography } from '@/lib/theme';

function formatDate(dateString: string): string {
  if (!dateString) return '';
  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString(undefined, {
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });
}

/** A failed request: the phone losing the mirror, or the mirror's own reason. */
function errorText(err: unknown, fallback: string): string {
  if (err instanceof ApiError && err.status === undefined) {
    return `Your phone lost contact with the mirror. ${fallback}`;
  }
  return friendlyUpdateError(err instanceof Error ? err.message : null) ?? fallback;
}

/** How the last install ended, shown until the next action. */
type InstallResult =
  | { kind: 'updated'; version: string }
  | { kind: 'rolledBack'; version: string }
  | { kind: 'refused'; reason: string | null };

/**
 * The install being followed, kept across visits to this screen (leaving and
 * coming back mid-install must not lose it). Per mirror.
 */
let savedInstall: { mirror: string; tracked: TrackedInstall } | null = null;

const mirrorKey = () => api.getMirrorId() ?? api.getBaseUrl();

/** Fast polls while something runs; slower while the mirror restarts. */
const BUSY_POLL_MS = 1000;
const RESTART_POLL_MS = 3000;

// Circular progress component
function CircularProgress({ percent, size = 200 }: { percent: number; size?: number }) {
  const strokeWidth = 4;
  const radius = (size - strokeWidth) / 2;
  const circumference = radius * 2 * Math.PI;
  const clamped = Math.max(0, Math.min(100, Math.round(percent || 0)));
  const offset = circumference - (clamped / 100) * circumference;

  return (
    <View
      style={{ width: size, height: size, alignItems: 'center', justifyContent: 'center' }}
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel="Download progress"
      accessibilityValue={{ min: 0, max: 100, now: clamped, text: `${clamped} percent` }}
    >
      <Svg width={size} height={size} style={{ transform: [{ rotate: '-90deg' }] }}>
        {/* Background circle */}
        <Circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke={colors.ringTrack}
          strokeWidth={strokeWidth}
        />
        {/* Progress circle */}
        <Circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke={colors.primary}
          strokeWidth={strokeWidth}
          strokeDasharray={`${circumference} ${circumference}`}
          strokeDashoffset={offset}
          strokeLinecap="round"
        />
      </Svg>
      <View style={StyleSheet.absoluteFill}>
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
          <Text style={styles.progressPercent}>{clamped}%</Text>
        </View>
      </View>
    </View>
  );
}

function ReleaseNotes({ markdown }: { markdown: string }) {
  const { lines, more } = parseReleaseNotes(markdown);
  if (lines.length === 0) return null;
  return (
    <View style={styles.releaseNotes}>
      <SectionLabel>What's New</SectionLabel>
      <View style={styles.notesList}>
        {lines.map((line, i) =>
          line.kind === 'heading' ? (
            <Text key={i} style={styles.notesHeading} accessibilityRole="header">
              {line.text}
            </Text>
          ) : line.kind === 'bullet' ? (
            <View key={i} style={styles.notesBulletRow}>
              <Text style={styles.releaseNotesText} importantForAccessibility="no">
                {'•'}
              </Text>
              <Text style={[styles.releaseNotesText, styles.notesBulletText]}>{line.text}</Text>
            </View>
          ) : (
            <Text key={i} style={styles.releaseNotesText}>
              {line.text}
            </Text>
          )
        )}
        {more ? <Text style={styles.caption}>And more.</Text> : null}
      </View>
    </View>
  );
}

export default function UpdatesScreen() {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  /** The mirror didn't answer the last status request. */
  const [unreachable, setUnreachable] = useState<string | null>(null);
  /** A tapped action (check, download, install) failed. */
  const [actionError, setActionError] = useState<string | null>(null);
  // A pull shows the RefreshControl spinner; the button shows its own when
  // tapped. Never both.
  const [pulled, setPulled] = useState(false);
  /** A download or install request is on its way; blocks a second tap. */
  const [busy, setBusy] = useState<'download' | 'install' | null>(null);
  const busyRef = useRef<'download' | 'install' | null>(null);

  const restored = savedInstall?.mirror === mirrorKey() ? savedInstall.tracked : null;
  const [tracked, setTrackedState] = useState<TrackedInstall | null>(restored);
  const trackedRef = useRef<TrackedInstall | null>(restored);
  const [waiting, setWaiting] = useState<Extract<InstallOutcome, { kind: 'waiting' }> | null>(null);
  const [result, setResult] = useState<InstallResult | null>(null);

  const setTracked = useCallback((t: TrackedInstall | null) => {
    trackedRef.current = t;
    savedInstall = t ? { mirror: mirrorKey(), tracked: t } : null;
    setTrackedState(t);
  }, []);

  /** Starts following an install, whoever started it (this phone, the mirror, auto-update). */
  const startTracking = useCallback(
    (s: UpdateStatus) => {
      if (trackedRef.current) return;
      setResult(null);
      setTracked({
        from: s.currentVersion,
        to: s.latestVersion,
        startedAt: Date.now(),
        wentDown: false,
      });
    },
    [setTracked]
  );

  const finishInstall = useCallback(
    (outcome: Exclude<InstallOutcome, { kind: 'waiting' }>) => {
      setTracked(null);
      setWaiting(null);
      if (outcome.kind === 'finished') return;
      setResult(outcome);
      Haptics.notificationAsync(
        outcome.kind === 'updated'
          ? Haptics.NotificationFeedbackType.Success
          : Haptics.NotificationFeedbackType.Error
      );
    },
    [setTracked]
  );

  /** One status poll. While an install is followed, a failed request is expected. */
  const loadStatus = useCallback(async () => {
    const following = trackedRef.current;
    if (following) {
      let s: UpdateStatus | null = null;
      try {
        s = await api.getUpdateStatus({ quiet: true });
      } catch {
        s = null; // restarting
      }
      // Finished or dropped while the request was out
      if (trackedRef.current !== following) return;
      const next = followInstall(following, s, Date.now());
      if (s) {
        setStatus(s);
        setUnreachable(null);
      }
      if (next.outcome.kind === 'waiting') {
        if (next.tracked !== following) setTracked(next.tracked);
        setWaiting(next.outcome);
      } else {
        finishInstall(next.outcome);
      }
      setLoading(false);
      return;
    }

    try {
      const s = await api.getUpdateStatus();
      setStatus(s);
      setUnreachable(null);
      if (s.downloadProgress?.phase === 'installing') startTracking(s);
    } catch (err) {
      setUnreachable(err instanceof Error ? err.message : 'Could not reach your mirror');
    } finally {
      setLoading(false);
    }
  }, [finishInstall, setTracked, startTracking]);

  useEffect(() => {
    loadStatus();
  }, [loadStatus]);

  // Poll while something runs. One request at a time: the next poll is
  // scheduled when the previous one has answered (or timed out).
  const phase = status?.downloadProgress?.phase;
  const polling = !!tracked || busy !== null || isBusyPhase(phase);
  useEffect(() => {
    if (!polling) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      await loadStatus();
      if (!cancelled) {
        timer = setTimeout(tick, trackedRef.current ? RESTART_POLL_MS : BUSY_POLL_MS);
      }
    };
    timer = setTimeout(tick, BUSY_POLL_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [polling, loadStatus]);

  const checkForUpdates = async () => {
    if (checking) return;
    setChecking(true);
    setActionError(null);
    setResult(null);
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);

    try {
      const updateStatus = await api.checkForUpdates();
      setStatus(updateStatus);
      setUnreachable(null);

      if (updateStatus.error && !updateStatus.updateAvailable) {
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      } else if (!updateStatus.updateAvailable) {
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      }
    } catch (err) {
      setActionError(errorText(err, 'Couldn’t check for updates. Try again.'));
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    } finally {
      setChecking(false);
    }
  };

  const downloadUpdate = async () => {
    if (busyRef.current) return;
    busyRef.current = 'download';
    setBusy('download');
    setActionError(null);
    setResult(null);
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);

    try {
      // Resolves when the download has finished; progress comes from polling.
      await api.downloadUpdate();
    } catch (err) {
      // "Already in progress" is not a failure: polling shows that download.
      const raw = err instanceof Error ? err.message : '';
      if (!/download already in progress/i.test(raw)) {
        setActionError(
          errorText(err, 'The download may still be running on the mirror; check back in a minute.')
        );
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      }
    } finally {
      busyRef.current = null;
      setBusy(null);
      loadStatus();
    }
  };

  const installUpdate = async () => {
    if (busyRef.current || !status) return;
    busyRef.current = 'install';
    setBusy('install');
    setActionError(null);
    setResult(null);
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy);
    const from = status.currentVersion;
    const to = status.latestVersion;

    try {
      await api.applyUpdate();
      if (!trackedRef.current) {
        setTracked({ from, to, startedAt: Date.now(), wentDown: false });
      }
    } catch (err) {
      setActionError(errorText(err, 'The update didn’t start. Try again.'));
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      loadStatus();
    } finally {
      busyRef.current = null;
      setBusy(null);
    }
  };

  const refresh = async () => {
    setPulled(true);
    try {
      if (trackedRef.current) await loadStatus();
      else await checkForUpdates();
    } finally {
      setPulled(false);
    }
  };

  if (loading) {
    return (
      <View style={styles.centerContainer}>
        <Spinner size="large" />
      </View>
    );
  }

  // Never reached the mirror: don't pretend it is up to date.
  if (!status && !tracked) {
    return (
      <View style={styles.container}>
        <ScrollView contentContainerStyle={styles.content}>
          <Notice
            tone="error"
            title="Can't reach your mirror"
            message="Make sure your phone and the mirror are on the same WiFi network. If the mirror is installing an update, it will be back in a few minutes."
          />
        </ScrollView>
        <Footer>
          <Button
            label="Try again"
            variant="secondary"
            icon="refresh"
            onPress={() => {
              setLoading(true);
              loadStatus();
            }}
          />
        </Footer>
      </View>
    );
  }

  const downloadProgress = status?.downloadProgress ?? {
    phase: 'idle' as const,
    percent: 0,
    speed: 0,
    eta: 0,
  };
  const downloading = !tracked && downloadProgress.phase === 'downloading';
  const updateAvailable = !!status?.updateAvailable;

  // What went wrong last, in words a pilot can act on. A failed download or a
  // refused install puts its reason in downloadProgress.error; a failed check
  // in status.error.
  const mirrorError =
    !tracked && !downloading
      ? friendlyUpdateError(
          downloadProgress.phase === 'error'
            ? downloadProgress.error || status?.error
            : status?.error
        )
      : null;
  // A rollback or refusal result already says why.
  const shownMirrorError = result && result.kind !== 'updated' ? null : mirrorError;
  const neverChecked = !status?.lastChecked;
  const checkFailed = !updateAvailable && !!status?.error && !isInstallFailure(status.error);

  const lastChecked = status?.lastChecked ? (
    <Text style={styles.lastChecked}>
      Last checked: {new Date(status.lastChecked).toLocaleString()}
    </Text>
  ) : null;
  const currentVersionRow = (
    <View style={styles.rows}>
      <View style={styles.dataRow}>
        <Text style={styles.dataLabel}>Current version</Text>
        <Text style={styles.dataValue}>
          {status?.currentVersion ? `v${status.currentVersion}` : '—'}
        </Text>
      </View>
    </View>
  );

  const resultNotice = result ? (
    result.kind === 'updated' ? (
      <Notice
        tone="info"
        icon="checkmark-circle-outline"
        title={`Updated to v${result.version}`}
        message="Your mirror restarted and is running the new version."
      />
    ) : result.kind === 'rolledBack' ? (
      <Notice
        tone="warning"
        title="The update didn't install"
        message={`Your mirror went back to v${result.version} and is working normally. Nothing was lost. You can try again later; if it keeps failing, contact SkyGlass support.`}
      />
    ) : (
      <Notice
        tone="warning"
        title="The update didn't install"
        message={
          friendlyUpdateError(result.reason) ??
          'The update was not installed and your mirror is unchanged. Try again later.'
        }
      />
    )
  ) : null;

  let body: ReactNode;
  if (tracked) {
    /* Installing: the mirror stops answering while it restarts. */
    const w = waiting;
    body = (
      <View style={styles.progressContainer}>
        <Spinner size="large" />
        <View style={styles.progressText} accessibilityLiveRegion="polite">
          <Text style={styles.phaseText} accessibilityRole="header">
            {tracked.to ? `Installing v${tracked.to}` : 'Installing update'}
          </Text>
          <Text style={[styles.body, styles.centered]}>
            {w?.stuck
              ? 'Your mirror hasn’t come back after an hour. Unplug it for 10 seconds and plug it back in; it will finish or undo the update by itself when it starts.'
              : w?.slow
                ? 'This is taking longer than usual, which can happen on a slow internet connection. Keep the mirror plugged in; it will finish or undo the update by itself.'
                : tracked.wentDown
                  ? 'Your mirror is restarting. This usually takes a few minutes. Keep it plugged in; this screen updates when it is back.'
                  : 'Getting ready. Your mirror will go blank and restart in a moment.'}
          </Text>
        </View>
        <View style={styles.spacer} />
        {currentVersionRow}
      </View>
    );
  } else if (downloading && status) {
    /* Download progress */
    const total = downloadProgress.totalBytes || status.downloadSize;
    const eta = formatEta(downloadProgress.eta);
    body = (
      <View style={styles.progressContainer}>
        <CircularProgress percent={downloadProgress.percent} />

        <View style={styles.progressText}>
          <Text style={styles.phaseText}>Downloading v{status.latestVersion}</Text>
          <Text style={styles.monoCaption}>
            {formatBytes(downloadProgress.bytesDownloaded)} / {formatBytes(total)}
          </Text>
          <Text style={styles.monoCaption}>
            {downloadProgress.speed ? `${formatBytes(downloadProgress.speed)}/s` : 'Starting…'}
            {eta ? ` • ${eta}` : ''}
          </Text>
          <Text style={[styles.caption, styles.centered]}>
            You can leave this screen; the mirror keeps downloading.
          </Text>
        </View>

        <View style={styles.spacer} />
        {currentVersionRow}
      </View>
    );
  } else if (updateAvailable && status) {
    body = (
      <>
        {/* Update available header */}
        <View style={styles.statusLabel}>
          <Ionicons name="arrow-up-circle-outline" size={18} color={colors.primary} />
          <Text style={styles.statusLabelText}>Update available</Text>
        </View>

        {/* Version comparison */}
        <View
          style={styles.versionCompare}
          accessible
          accessibilityLabel={`Current version ${status.currentVersion}, new version ${status.latestVersion}`}
        >
          <View style={styles.versionBox}>
            <Text style={styles.caption}>Current</Text>
            <Text style={[styles.versionValue, styles.versionValueOld]}>
              v{status.currentVersion}
            </Text>
          </View>
          <Ionicons name="arrow-forward" size={20} color={colors.progressLabel} />
          <View style={styles.versionBox}>
            <Text style={styles.caption}>New</Text>
            <Text style={styles.versionValue}>v{status.latestVersion}</Text>
          </View>
        </View>

        {/* Release info */}
        <View style={styles.releaseInfo}>
          {status.releaseName ? <Text style={styles.releaseName}>{status.releaseName}</Text> : null}
          <Text style={styles.caption}>
            {status.publishedAt && formatDate(status.publishedAt)
              ? `Released ${formatDate(status.publishedAt)} · `
              : ''}
            <Text style={styles.mono}>{formatBytes(status.downloadSize)}</Text>
          </Text>
          {status.newerVersion ? (
            <Text style={styles.caption}>
              v{status.newerVersion} follows after this update. Install this one first.
            </Text>
          ) : null}
        </View>

        {/* Downloaded badge */}
        {status.downloadReady ? (
          <View style={styles.statusLabel}>
            <Ionicons name="checkmark" size={18} color={colors.success} />
            <Text style={styles.readyText}>Downloaded, ready to install</Text>
          </View>
        ) : null}

        {/* Release notes */}
        {status.releaseNotes ? <ReleaseNotes markdown={status.releaseNotes} /> : null}

        <View style={styles.spacer} />
        {lastChecked}
      </>
    );
  } else {
    body = (
      <>
        <View style={styles.upToDate}>
          <View style={styles.upToDateIcon}>
            <Ionicons
              name={checkFailed ? 'cloud-offline-outline' : neverChecked ? 'refresh' : 'checkmark'}
              size={32}
              color={colors.primary}
            />
          </View>
          <View style={styles.upToDateText}>
            <Text style={styles.upToDateTitle} accessibilityRole="header">
              {checkFailed
                ? 'Couldn’t check for updates'
                : neverChecked
                  ? 'Not checked yet'
                  : 'You’re up to date'}
            </Text>
            <Text style={styles.body}>
              {checkFailed
                ? 'Your mirror couldn’t find out whether a new version is available.'
                : neverChecked
                  ? 'Your mirror checks on its own shortly after it starts, or tap Check for updates.'
                  : 'Your SkyGlass is running the latest version.'}
            </Text>
          </View>
        </View>
        {currentVersionRow}
        <View style={styles.spacer} />
        {lastChecked}
      </>
    );
  }

  const installCaption =
    updateAvailable && status?.downloadReady && !tracked && !downloading ? (
      <Text style={[styles.caption, styles.centered]}>
        The mirror goes blank and restarts while it installs, usually for a few minutes.
      </Text>
    ) : null;

  return (
    <View style={styles.container}>
      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl refreshing={pulled} onRefresh={refresh} tintColor={colors.primary} />
        }
      >
        {resultNotice}
        {body}

        {/* Errors */}
        {shownMirrorError && !actionError ? (
          <Notice tone="error" message={shownMirrorError} />
        ) : null}
        {actionError ? (
          <Notice tone="error" message={actionError} onDismiss={() => setActionError(null)} />
        ) : null}
        {unreachable && status && !tracked ? (
          <Notice
            tone="warning"
            message="Lost contact with your mirror. Showing the last known status."
            onRetry={loadStatus}
          />
        ) : null}
      </ScrollView>

      <Footer>
        {tracked || downloading ? null : updateAvailable && status ? (
          <>
            {installCaption}
            {status.downloadReady ? (
              <Button
                label="Install now"
                icon="rocket-outline"
                onPress={installUpdate}
                loading={busy === 'install'}
                disabled={busy !== null}
                accessibilityHint="Your mirror restarts and is unavailable for a few minutes"
              />
            ) : (
              <Button
                label={
                  downloadProgress.phase === 'error' ? 'Try download again' : 'Download update'
                }
                icon="cloud-download-outline"
                onPress={downloadUpdate}
                loading={busy === 'download'}
                disabled={busy !== null}
              />
            )}
            <TextButton
              label="Check for updates"
              onPress={checkForUpdates}
              disabled={checking || busy !== null}
            />
          </>
        ) : (
          <Button
            label="Check for updates"
            variant="secondary"
            icon="refresh"
            onPress={checkForUpdates}
            disabled={checking}
            loading={checking && !pulled}
          />
        )}
      </Footer>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.background,
  },
  centerContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.background,
  },
  content: {
    flexGrow: 1,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    paddingBottom: spacing.lg,
    gap: spacing.lg,
  },
  spacer: {
    flex: 1,
  },
  caption: {
    ...typography.caption,
    color: colors.textMuted,
  },
  mono: {
    fontFamily: fonts.mono,
  },
  monoCaption: {
    ...typography.caption,
    fontFamily: fonts.mono,
    color: colors.textMuted,
  },
  body: {
    ...typography.body,
    color: colors.textSecondary,
  },
  progressContainer: {
    flexGrow: 1,
    alignItems: 'center',
    gap: 28,
    paddingTop: 40,
  },
  progressPercent: {
    ...typography.hero,
    fontSize: 52,
    color: colors.text,
  },
  progressText: {
    alignItems: 'center',
    gap: spacing.sm,
  },
  phaseText: {
    ...typography.h3,
    color: colors.text,
    textAlign: 'center',
  },
  rows: {
    alignSelf: 'stretch',
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: colors.hairline,
  },
  dataRow: {
    minHeight: 52,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
  },
  dataLabel: {
    flex: 1,
    fontSize: 15,
    color: colors.textSecondary,
  },
  dataValue: {
    fontFamily: fonts.mono,
    fontSize: 15,
    color: colors.text,
  },
  statusLabel: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  statusLabelText: {
    ...typography.label,
    color: colors.primary,
  },
  readyText: {
    ...typography.bodySmall,
    color: colors.text,
  },
  versionCompare: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: spacing.md,
  },
  versionBox: {
    gap: 2,
  },
  versionValue: {
    fontFamily: fonts.mono,
    fontSize: 22,
    color: colors.text,
  },
  versionValueOld: {
    color: colors.textSecondary,
  },
  releaseInfo: {
    gap: spacing.xs,
  },
  releaseName: {
    ...typography.h3,
    color: colors.text,
  },
  releaseNotes: {
    borderTopWidth: 1,
    borderTopColor: colors.hairline,
    paddingTop: spacing.md,
  },
  notesList: {
    gap: spacing.sm,
    marginTop: spacing.sm,
  },
  notesHeading: {
    ...typography.bodySmall,
    color: colors.text,
    marginTop: spacing.xs,
  },
  notesBulletRow: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  notesBulletText: {
    flex: 1,
  },
  centered: {
    textAlign: 'center',
  },
  releaseNotesText: {
    ...typography.bodySmall,
    lineHeight: 21,
    color: colors.textSecondary,
  },
  upToDate: {
    gap: spacing.lg,
    paddingTop: spacing.xl,
  },
  upToDateIcon: {
    width: 56,
    height: 56,
    borderRadius: 28,
    borderWidth: 1,
    borderColor: colors.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  upToDateText: {
    gap: 10,
  },
  upToDateTitle: {
    ...typography.h1,
    color: colors.text,
  },
  lastChecked: {
    ...typography.caption,
    fontFamily: fonts.mono,
    color: colors.textMuted,
    textAlign: 'center',
  },
});
