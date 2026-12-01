/**
 * Chores (opened from the Mirror tab when the layout has a chores widget)
 *
 * Today's chores from the mirror (GET /api/chores/today), grouped by person,
 * with unassigned ones under "Anyone". Tap a chore to tick or untick it: the
 * list changes at once and the change is sent with the mirror's own date for
 * today, so the phone's clock and timezone never decide which day is ticked.
 * A failed tick is rolled back; a refused one (4xx) also reloads the list.
 *
 * A list left open past the mirror's midnight still holds yesterday's date,
 * and the mirror accepts a tick for yesterday. So every tick's answer carries
 * the mirror's current date: when it differs from the list's, the list is
 * reloaded and the person told the tick went on the day before. The list is
 * also reloaded on focus and whenever the app comes back to the foreground.
 *
 * Chores are added and edited on the Widgets tab or in the layout editor (ChoreManager).
 */

import { useCallback, useRef, useState } from 'react';
import { AppState, Pressable, RefreshControl, ScrollView, StyleSheet, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { Button, SectionLabel, Spinner, Text } from '@/components/ui';
import { ErrorToast, ScreenHeader, type ToastType } from '@/components';
import { api, ApiError, type ChoresToday } from '@/lib/api';
import {
  choreGroups,
  choreProgress,
  dayChanged,
  groupTitle,
  isChoreDone,
  isRejectedTick,
  withChoreDone,
} from '@/lib/chores';
import { colors, fonts, sizes, spacing, typography } from '@/lib/theme';

const errorText = (e: unknown, fallback: string) =>
  e instanceof Error && e.message ? `${fallback}: ${e.message}` : fallback;

function ChoreRow({ text, done, onPress }: { text: string; done: boolean; onPress: () => void }) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="checkbox"
      accessibilityState={{ checked: done }}
      accessibilityLabel={text}
      accessibilityHint={done ? 'Mark as not done' : 'Mark as done'}
      style={({ pressed }) => [styles.row, pressed && styles.pressed]}
    >
      <Ionicons
        name={done ? 'checkmark-circle' : 'ellipse-outline'}
        size={24}
        color={done ? colors.primary : colors.textMuted}
      />
      <Text style={[styles.rowText, done && styles.rowTextDone]} numberOfLines={3}>
        {text}
      </Text>
    </Pressable>
  );
}

export default function ChoresScreen() {
  const [day, setDay] = useState<ChoresToday | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [toast, setToast] = useState<{ message: string; type: ToastType } | null>(null);
  /** Chores with a tick on its way to the mirror; further taps wait for it. */
  const pending = useRef(new Set<string>());
  const loadedOnce = useRef(false);

  const load = useCallback(async () => {
    try {
      const next = await api.getChoresToday();
      setDay(next);
      setLoadError(null);
      loadedOnce.current = true;
    } catch (e) {
      if (!loadedOnce.current) setLoadError(errorText(e, 'Couldn’t reach the mirror'));
      else setToast({ message: errorText(e, 'Couldn’t refresh chores'), type: 'error' });
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  // Reload on focus, and on coming back to the app while this screen is shown
  // (the mirror's day may have changed while the phone was locked).
  useFocusEffect(
    useCallback(() => {
      load();
      const sub = AppState.addEventListener('change', (state) => {
        if (state === 'active') load();
      });
      return () => sub.remove();
    }, [load])
  );

  const toggle = async (id: string) => {
    if (!day || pending.current.has(id)) return;
    const done = !isChoreDone(day, id);
    const date = day.today;
    pending.current.add(id);
    Haptics.selectionAsync();
    setDay((d) => (d ? withChoreDone(d, id, done) : d));
    try {
      const { today } = await api.setChoreDone(id, date, done);
      if (dayChanged(date, today)) {
        // The tick landed on the list's day, which has ended on the mirror.
        setToast({
          message: done
            ? 'It’s a new day on the mirror, so that went on yesterday’s list. Here’s today’s.'
            : 'It’s a new day on the mirror, so that came off yesterday’s list. Here’s today’s.',
          type: 'info',
        });
        load();
      }
    } catch (e) {
      setDay((d) => (d ? withChoreDone(d, id, !done) : d));
      const status = e instanceof ApiError ? e.status : undefined;
      setToast({
        message: errorText(e, done ? 'Couldn’t tick that off' : 'Couldn’t untick that'),
        type: 'error',
      });
      if (isRejectedTick(status)) load();
    } finally {
      pending.current.delete(id);
    }
  };

  const onRefresh = () => {
    setRefreshing(true);
    load();
  };

  let body;
  if (loading) {
    body = (
      <View style={styles.centered}>
        <Spinner size="large" />
      </View>
    );
  } else if (loadError || !day) {
    body = (
      <View style={styles.centered}>
        <Ionicons name="cloud-offline-outline" size={40} color={colors.textMuted} />
        <Text style={styles.emptyTitle}>Couldn’t load chores</Text>
        {loadError ? <Text style={styles.emptyText}>{loadError}</Text> : null}
        <Button
          label="Try again"
          variant="secondary"
          onPress={() => {
            setLoading(true);
            load();
          }}
          style={styles.emptyButton}
        />
      </View>
    );
  } else {
    const groups = choreGroups(day);
    const { done, total } = choreProgress(day);
    const allDone = total > 0 && done === total;
    body = (
      <ScrollView
        contentContainerStyle={[styles.content, total === 0 && styles.contentEmpty]}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            tintColor={colors.primary}
          />
        }
      >
        {total === 0 ? (
          <View style={styles.centered}>
            <Ionicons name="checkmark-done" size={40} color={colors.textMuted} />
            <Text style={styles.emptyTitle}>All done</Text>
            <Text style={styles.emptyText}>
              Nothing is due today. Add chores from Widgets › Chores.
            </Text>
          </View>
        ) : (
          <>
            <View style={styles.summary}>
              <Text style={styles.summaryTitle}>{allDone ? 'All done' : 'Today'}</Text>
              <Text style={styles.summaryCount}>
                {done} of {total} done
              </Text>
            </View>
            {groups.map((group) => (
              <View key={group.userId ?? 'anyone'}>
                <SectionLabel>{groupTitle(group)}</SectionLabel>
                <View style={styles.group}>
                  {group.chores.map((chore) => (
                    <ChoreRow
                      key={chore.id}
                      text={chore.text}
                      done={chore.done}
                      onPress={() => toggle(chore.id)}
                    />
                  ))}
                </View>
              </View>
            ))}
          </>
        )}
      </ScrollView>
    );
  }

  return (
    <View style={styles.container}>
      <ScreenHeader title="Chores" fallbackHref="/dashboard" />
      {body}
      <ErrorToast
        visible={toast !== null}
        message={toast?.message ?? ''}
        type={toast?.type ?? 'info'}
        onDismiss={() => setToast(null)}
        dismissAfter={3000}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  centered: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.lg,
    gap: spacing.sm,
  },
  content: {
    paddingHorizontal: spacing.lg,
    paddingTop: 12,
    paddingBottom: spacing.xl,
    gap: spacing.lg,
  },
  contentEmpty: { flexGrow: 1 },
  emptyTitle: { ...typography.h3, color: colors.text, textAlign: 'center' },
  emptyText: { ...typography.caption, color: colors.textMuted, textAlign: 'center' },
  emptyButton: { marginTop: spacing.sm, alignSelf: 'stretch' },
  summary: { gap: 2 },
  summaryTitle: { ...typography.h1, color: colors.text },
  summaryCount: { ...typography.caption, fontFamily: fonts.mono, color: colors.textMuted },
  group: { borderBottomWidth: 1, borderBottomColor: colors.hairline },
  row: {
    minHeight: sizes.row,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    paddingVertical: spacing.sm,
    borderTopWidth: 1,
    borderTopColor: colors.hairline,
  },
  pressed: { backgroundColor: colors.surfaceHighlight },
  rowText: { flex: 1, fontSize: 15, lineHeight: 20, color: colors.text },
  rowTextDone: { color: colors.textMuted, textDecorationLine: 'line-through' },
});
