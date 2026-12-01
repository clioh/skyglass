/**
 * Shared pieces of the add-on screens (app/voice.tsx, app/spotify.tsx): the
 * full-screen load error (unreachable / old mirror software / other) and the
 * "installed on the mirror" notice with the install command.
 */

import type { ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';
import { router } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { Notice, Text } from '@/components/ui';
import { SecondaryButton } from '@/components/calendar/ui';
import { addonErrorMessage, isOldMirror, isUnreachable, type AddonId } from '@/lib/addons';
import { colors, fonts, spacing, typography } from '@/lib/theme';

export function AddonLoadError({
  error,
  addon,
  onRetry,
}: {
  error: unknown;
  addon: AddonId;
  onRetry: () => void;
}) {
  const old = isOldMirror(error);
  const title = old
    ? 'Update the mirror first'
    : isUnreachable(error)
      ? 'Couldn’t reach the mirror'
      : 'Couldn’t load these settings';
  return (
    <View style={styles.centered}>
      <Ionicons
        name={old ? 'cloud-download-outline' : 'cloud-offline-outline'}
        size={40}
        color={colors.textMuted}
      />
      <Text style={styles.emptyTitle} accessibilityRole="header">
        {title}
      </Text>
      <Text style={styles.emptyText}>
        {addonErrorMessage(error, addon, 'Something went wrong on the mirror. Try again.')}
      </Text>
      {old ? (
        <SecondaryButton
          label="Software updates"
          icon="arrow-up-circle-outline"
          onPress={() => router.push('/updates')}
          style={styles.emptyButton}
        />
      ) : null}
      <SecondaryButton label="Try again" onPress={onRetry} style={styles.emptyButton} />
    </View>
  );
}

/** "Installed on the mirror" notice: what to run over SSH, then come back. */
export function InstallNotice({ command, children }: { command: string; children?: ReactNode }) {
  return (
    <Notice
      tone="info"
      icon="terminal-outline"
      title="Installed on the mirror, not from the app"
      message={
        <>
          Over SSH on the mirror, in the SkyGlass folder, run{' '}
          <Text style={styles.mono}>{command}</Text>. Then come back here to turn it on.
        </>
      }
    >
      {children}
    </Notice>
  );
}

export const addonStyles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  centeredLoading: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  content: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    paddingBottom: spacing.xl,
    gap: 26,
  },
  intro: { ...typography.body, color: colors.textSecondary },
  sectionNote: {
    ...typography.caption,
    color: colors.textMuted,
    marginTop: spacing.sm,
    paddingHorizontal: spacing.xs,
  },
  warningText: { color: colors.warning },
  fieldGap: { marginTop: spacing.sm },
  fieldGapBottom: { marginBottom: spacing.md },
  saveRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: spacing.sm,
    marginTop: spacing.sm,
  },
  saveButton: { minWidth: 88 },
  sheetButton: { marginTop: spacing.xs },
  mono: { fontFamily: fonts.mono },
});

const styles = StyleSheet.create({
  centered: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.xl,
    gap: spacing.sm,
  },
  emptyTitle: { ...typography.h3, color: colors.text, textAlign: 'center', marginTop: spacing.sm },
  emptyText: {
    ...typography.bodySmall,
    color: colors.textMuted,
    textAlign: 'center',
    maxWidth: 320,
  },
  emptyButton: { marginTop: spacing.md, alignSelf: 'stretch' },
  mono: { fontFamily: fonts.mono },
});
