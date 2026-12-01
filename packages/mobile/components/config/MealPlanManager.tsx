/**
 * Meal plan manager for the meal-plan widget. The plan lives on the mirror
 * (/api/meals), not in the widget config. Shows the seven days from the
 * mirror's today with a text field per meal the widget shows (its `meals`
 * setting: dinner only, or all three). Each field is saved when it loses
 * focus; an emptied field clears that meal.
 *
 * Dates come from the mirror, never from this phone's clock: the mirror and
 * its widget use the mirror's timezone, and a phone elsewhere would otherwise
 * write "today" into the mirror's yesterday or tomorrow.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, StyleSheet, View } from 'react-native';
import { SectionLabel, Spinner, Text, TextInput } from '@/components/ui';
import { api, MEAL_TEXT_MAX, type MealDay, type MealSlot } from '@/lib/api';
import { WEEKDAY_LONG, addDays, formatDateKey, weekdayOf } from '@/lib/reminders';
import { colors, spacing, typography, fonts } from '@/lib/theme';
import { InlineError } from '../ErrorToast';
import { fieldStyles } from './fieldStyles';

const DAYS = 7;

const SLOT_LABEL: Record<MealSlot, string> = {
  breakfast: 'Breakfast',
  lunch: 'Lunch',
  dinner: 'Dinner',
};

const errorText = (e: unknown, fallback: string) =>
  e instanceof Error ? `${fallback}: ${e.message}` : fallback;

type Plan = Record<string, Record<MealSlot, string>>;

const EMPTY_DAY: Record<MealSlot, string> = { breakfast: '', lunch: '', dinner: '' };

const SLOTS: MealSlot[] = ['breakfast', 'lunch', 'dinner'];

function toPlan(days: MealDay[]): Plan {
  const plan: Plan = {};
  for (const d of days) plan[d.date] = { breakfast: d.breakfast, lunch: d.lunch, dinner: d.dinner };
  return plan;
}

function dayTitle(date: string, today: string): string {
  if (date === today) return 'Today';
  if (date === addDays(today, 1)) return 'Tomorrow';
  return WEEKDAY_LONG[weekdayOf(date)];
}

interface MealPlanManagerProps {
  /** The widget's config; `meals` picks which fields are shown. */
  config: Record<string, unknown>;
}

export function MealPlanManager({ config }: MealPlanManagerProps) {
  const slots: MealSlot[] = config.meals === 'all' ? SLOTS : ['dinner'];

  // The mirror's today and the dates it returned, in order.
  const [today, setToday] = useState<string | null>(null);
  const [dates, setDates] = useState<string[]>([]);
  // `saved` is what the mirror has; `draft` is what the fields show.
  const [saved, setSaved] = useState<Plan>({});
  const [draft, setDraft] = useState<Plan>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);

  // Latest state for callbacks that outlive a render (refetch, unmount).
  const savedRef = useRef(saved);
  const draftRef = useRef(draft);
  savedRef.current = saved;
  draftRef.current = draft;
  /** The field being typed in, if any. */
  const focusedRef = useRef<{ date: string; slot: MealSlot } | null>(null);

  const valueOf = (plan: Plan, date: string, slot: MealSlot) => plan[date]?.[slot] ?? '';

  /**
   * Fetch from the mirror. A quiet refetch (app back in the foreground) keeps
   * any field whose text differs from what was saved, so typing is not lost.
   */
  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const res = await api.getMeals({ days: DAYS });
      const plan = toPlan(res.days);
      const prevSaved = savedRef.current;
      const prevDraft = draftRef.current;
      const focused = focusedRef.current;
      const nextDraft: Plan = {};
      for (const date of Object.keys(plan)) {
        nextDraft[date] = { ...plan[date] };
        for (const slot of SLOTS) {
          const edited =
            valueOf(prevDraft, date, slot) !== valueOf(prevSaved, date, slot) ||
            (focused?.date === date && focused.slot === slot);
          if (quiet && edited && prevDraft[date]) nextDraft[date][slot] = prevDraft[date][slot];
        }
      }
      setToday(res.from || res.days[0]?.date || null);
      setDates(res.days.map((d) => d.date));
      setSaved(plan);
      setDraft(nextDraft);
      setError(null);
    } catch (e) {
      if (!quiet) setError(errorText(e, 'Couldn’t load the meal plan'));
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    // Cheap refetch when the app comes back: the mirror's day may have turned.
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') load(true);
    });
    return () => sub.remove();
  }, [load]);

  // If the sheet closes while a field is focused and onEndEditing never fires,
  // send that field's pending text anyway (fire and forget: nothing is left
  // on screen to show an error). A duplicate of a save already sent is harmless.
  useEffect(
    () => () => {
      const focused = focusedRef.current;
      if (!focused) return;
      const text = valueOf(draftRef.current, focused.date, focused.slot).trim();
      if (text === valueOf(savedRef.current, focused.date, focused.slot)) return;
      api.setMeals(focused.date, { [focused.slot]: text }).catch(() => {});
    },
    []
  );

  const edit = (date: string, slot: MealSlot, text: string) =>
    setDraft((prev) => ({ ...prev, [date]: { ...(prev[date] ?? EMPTY_DAY), [slot]: text } }));

  const save = async (date: string, slot: MealSlot) => {
    if (focusedRef.current?.date === date && focusedRef.current.slot === slot) {
      focusedRef.current = null;
    }
    const text = valueOf(draftRef.current, date, slot).trim();
    const before = valueOf(savedRef.current, date, slot);
    if (text === before) {
      // Drop trailing spaces the user typed without saving anything.
      edit(date, slot, before);
      return;
    }
    edit(date, slot, text);
    const key = `${date}:${slot}`;
    setSaving(key);
    try {
      await api.setMeals(date, { [slot]: text });
      setSaved((prev) => ({ ...prev, [date]: { ...(prev[date] ?? EMPTY_DAY), [slot]: text } }));
      setError(null);
    } catch (e) {
      // Rejected (e.g. a 400 for a date the mirror no longer keeps) or offline:
      // put the field back to what the mirror has, unless it was edited again
      // meanwhile, and show the mirror's message.
      setDraft((prev) =>
        valueOf(prev, date, slot) === text
          ? { ...prev, [date]: { ...(prev[date] ?? EMPTY_DAY), [slot]: before } }
          : prev
      );
      setError(errorText(e, `Couldn’t save ${SLOT_LABEL[slot].toLowerCase()}`));
    } finally {
      setSaving((cur) => (cur === key ? null : cur));
    }
  };

  return (
    <View>
      {error && (
        <View style={styles.errorWrap}>
          <InlineError message={error} onDismiss={() => setError(null)} onRetry={() => load()} />
        </View>
      )}

      <View style={styles.header}>
        <SectionLabel style={styles.headerLabel}>This week</SectionLabel>
        <Text style={styles.count}>Saved as you go</Text>
      </View>

      {loading || !today ? (
        loading ? (
          <Spinner style={styles.loader} />
        ) : null
      ) : (
        <View style={styles.rows}>
          {dates.map((date) => {
            const title = dayTitle(date, today);
            const sub = formatDateKey(date).split(', ')[1];
            return (
              <View key={date} style={styles.day}>
                <View style={styles.dayHead}>
                  <Text style={[styles.dayTitle, date === today && styles.dayToday]}>{title}</Text>
                  <Text style={styles.dayDate}>{sub}</Text>
                </View>
                {slots.map((slot) => {
                  const label = `${SLOT_LABEL[slot]}, ${title}`;
                  return (
                    <View key={slot} style={styles.slot}>
                      {slots.length > 1 && <Text style={styles.slotLabel}>{SLOT_LABEL[slot]}</Text>}
                      <View style={styles.inputWrap}>
                        <TextInput
                          style={[fieldStyles.input, styles.input]}
                          value={valueOf(draft, date, slot)}
                          onChangeText={(t) => edit(date, slot, t)}
                          onFocus={() => {
                            focusedRef.current = { date, slot };
                          }}
                          onEndEditing={() => save(date, slot)}
                          placeholder="Not planned"
                          placeholderTextColor={colors.textMuted}
                          returnKeyType="done"
                          maxLength={MEAL_TEXT_MAX}
                          autoCapitalize="sentences"
                          accessibilityLabel={label}
                        />
                        {saving === `${date}:${slot}` && <Spinner style={styles.saving} />}
                      </View>
                    </View>
                  );
                })}
              </View>
            );
          })}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  errorWrap: { marginBottom: spacing.sm },
  loader: { paddingVertical: spacing.lg },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    borderTopWidth: 1,
    borderTopColor: colors.hairline,
    paddingTop: spacing.md,
    marginBottom: spacing.sm,
  },
  headerLabel: { marginBottom: 0 },
  count: { ...typography.caption, fontFamily: fonts.mono, color: colors.textMuted },
  rows: { borderBottomWidth: 1, borderBottomColor: colors.hairline },
  day: {
    borderTopWidth: 1,
    borderTopColor: colors.hairline,
    paddingVertical: spacing.md,
    gap: spacing.sm,
  },
  dayHead: { flexDirection: 'row', alignItems: 'baseline', gap: spacing.sm },
  dayTitle: { ...typography.body, color: colors.text },
  dayToday: { color: colors.primary },
  dayDate: { ...typography.caption, fontFamily: fonts.mono, color: colors.textMuted },
  slot: { gap: spacing.xs },
  slotLabel: { ...typography.caption, color: colors.textSecondary },
  inputWrap: { justifyContent: 'center' },
  input: { minHeight: 48, paddingRight: 44 },
  saving: { position: 'absolute', right: spacing.md },
});
