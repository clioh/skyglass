/**
 * Birthday manager for the birthdays widget. Birthdays live on the mirror
 * (/api/birthdays), not in the widget config, so every change here is sent
 * immediately and the mirror updates over its WebSocket. Birthdays from a
 * connected calendar are added by the mirror itself and are not listed here.
 */

import { useCallback, useEffect, useState } from 'react';
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import { Button, SectionLabel, Spinner, Switch, Text, TextInput } from '@/components/ui';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { api, type Birthday } from '@/lib/api';
import { colors, spacing, typography, fonts } from '@/lib/theme';
import { InlineError } from '../ErrorToast';
import { DateTimeField } from './DateTimeField';
import { fieldStyles, TOUCH } from './fieldStyles';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MIN_YEAR = 1900;
const MAX_NAME = 80;

const errorText = (e: unknown, fallback: string) =>
  e instanceof Error ? `${fallback}: ${e.message}` : fallback;

const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

/** Days until the next occurrence (0 = today) and the year it falls in. Feb 29 → Feb 28 off leap years. */
function nextOccurrence(b: Pick<Birthday, 'month' | 'day'>, today: Date) {
  const t = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  for (const year of [today.getFullYear(), today.getFullYear() + 1]) {
    const day = b.month === 2 && b.day === 29 && !isLeap(year) ? 28 : b.day;
    const d = Date.UTC(year, b.month - 1, day);
    if (d >= t) return { days: Math.round((d - t) / 86_400_000), year };
  }
  return { days: 366, year: today.getFullYear() + 1 };
}

/** "Mar 14 · turns 34" */
function occurrenceLabel(b: Birthday, today: Date): string {
  const { year } = nextOccurrence(b, today);
  const age = b.year !== null ? year - b.year : null;
  return [`${MONTHS[b.month - 1]} ${b.day}`, age !== null && age > 0 ? `turns ${age}` : null]
    .filter(Boolean)
    .join(' · ');
}

interface Draft {
  name: string;
  /** Local date from the picker; its year only counts when `hasYear` is set. */
  date: Date;
  hasYear: boolean;
}

/**
 * Year the picker starts on while the birth year is unknown: a leap year (so
 * Feb 29 can be picked) that is never in the future.
 */
const PLACEHOLDER_YEAR = 2000;
const MIN_DATE = new Date(MIN_YEAR, 0, 1);

function emptyDraft(): Draft {
  const now = new Date();
  return {
    name: '',
    date: new Date(PLACEHOLDER_YEAR, now.getMonth(), now.getDate()),
    hasYear: false,
  };
}

function startOfToday(): Date {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

/** Problem with the draft, or null when it can be saved. */
function draftProblem(d: Draft): string | null {
  if (!d.name.trim()) return 'Enter a name.';
  if (!d.hasYear) return null;
  if (d.date > startOfToday()) return 'A birth date can’t be in the future.';
  if (d.date.getFullYear() < MIN_YEAR) return `Birth year must be ${MIN_YEAR} or later.`;
  return null;
}

function draftDateText(d: Draft): string {
  return d.date.toLocaleDateString(
    undefined,
    d.hasYear
      ? { year: 'numeric', month: 'long', day: 'numeric' }
      : { month: 'long', day: 'numeric' }
  );
}

export function BirthdayManager() {
  const [items, setItems] = useState<Birthday[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [touched, setTouched] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setItems(await api.getBirthdays());
      setError(null);
    } catch (e) {
      setError(errorText(e, 'Couldn’t load birthdays'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const today = new Date();
  const sorted = [...items].sort(
    (a, b) =>
      nextOccurrence(a, today).days - nextOccurrence(b, today).days || a.name.localeCompare(b.name)
  );

  const problem = draftProblem(draft);

  const resetForm = () => {
    setDraft(emptyDraft());
    setEditingId(null);
    setTouched(false);
  };

  const startEdit = (b: Birthday) => {
    Haptics.selectionAsync();
    setEditingId(b.id);
    setDraft({
      name: b.name,
      date: new Date(b.year ?? PLACEHOLDER_YEAR, b.month - 1, b.day),
      hasYear: b.year !== null,
    });
    setTouched(false);
  };

  const save = async () => {
    setTouched(true);
    if (problem || saving) return;
    const input = {
      name: draft.name.trim(),
      month: draft.date.getMonth() + 1,
      day: draft.date.getDate(),
      year: draft.hasYear ? draft.date.getFullYear() : null,
    };
    setSaving(true);
    try {
      if (editingId) {
        const updated = await api.updateBirthday(editingId, input);
        setItems((prev) => prev.map((i) => (i.id === editingId ? updated : i)));
      } else {
        const item = await api.addBirthday(input);
        setItems((prev) => [...prev, item]);
      }
      resetForm();
      setError(null);
      Haptics.selectionAsync();
    } catch (e) {
      setError(errorText(e, editingId ? 'Couldn’t save birthday' : 'Couldn’t add birthday'));
    } finally {
      setSaving(false);
    }
  };

  // On failure, put back only this item so changes made meanwhile survive.
  const remove = async (item: Birthday) => {
    if (editingId === item.id) resetForm();
    setItems((prev) => prev.filter((i) => i.id !== item.id));
    try {
      await api.deleteBirthday(item.id);
    } catch (e) {
      setItems((prev) => (prev.some((i) => i.id === item.id) ? prev : [...prev, item]));
      setError(errorText(e, 'Couldn’t delete birthday'));
    }
  };

  return (
    <View>
      {error && (
        <View style={styles.errorWrap}>
          <InlineError message={error} onDismiss={() => setError(null)} onRetry={load} />
        </View>
      )}

      {loading ? (
        <Spinner style={styles.loader} />
      ) : (
        <>
          <View style={styles.header}>
            <SectionLabel style={styles.headerLabel}>Birthdays</SectionLabel>
            <Text style={styles.count}>
              {items.length === 0 ? 'None added yet.' : `${items.length}`}
            </Text>
          </View>
          <View style={sorted.length > 0 ? styles.rows : null}>
            {sorted.map((item) => (
              <View key={item.id} style={[styles.row, editingId === item.id && styles.rowSelected]}>
                <TouchableOpacity
                  style={styles.rowMain}
                  onPress={() => startEdit(item)}
                  accessibilityRole="button"
                  accessibilityLabel={`${item.name}, ${occurrenceLabel(item, today)}`}
                  accessibilityHint="Edit this birthday"
                >
                  <Text style={styles.name} numberOfLines={1}>
                    {item.name}
                  </Text>
                  <Text style={styles.when} numberOfLines={1}>
                    {occurrenceLabel(item, today)}
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={styles.smallButton}
                  onPress={() => remove(item)}
                  accessibilityRole="button"
                  accessibilityLabel={`Delete ${item.name}`}
                >
                  <Ionicons name="close" size={18} color={colors.textMuted} />
                </TouchableOpacity>
              </View>
            ))}
          </View>
        </>
      )}

      <Text style={styles.helper}>
        Birthdays from a connected calendar also appear when its Birthdays calendar is switched on
        under Calendars.
      </Text>

      <View style={styles.form}>
        <SectionLabel>{editingId ? 'Edit birthday' : 'Add a birthday'}</SectionLabel>
        <TextInput
          style={[fieldStyles.input, touched && !draft.name.trim() && fieldStyles.inputError]}
          value={draft.name}
          onChangeText={(name) => setDraft((d) => ({ ...d, name }))}
          placeholder="Name"
          placeholderTextColor={colors.textMuted}
          returnKeyType="done"
          maxLength={MAX_NAME}
          autoCapitalize="words"
          accessibilityLabel="Name"
        />

        <DateTimeField
          mode="date"
          label="Birthday"
          value={draft.date}
          valueText={draftDateText(draft)}
          minimumDate={MIN_DATE}
          maximumDate={draft.hasYear ? startOfToday() : undefined}
          invalid={touched && problem !== null && draft.name.trim() !== ''}
          onChange={(date) =>
            setDraft((d) => ({
              ...d,
              date,
              // Moving the year off the placeholder means they know it.
              hasYear: d.hasYear || date.getFullYear() !== d.date.getFullYear(),
            }))
          }
        />

        <View style={styles.switchRow}>
          <View style={styles.switchText}>
            <Text style={styles.switchLabel}>Include birth year</Text>
            <Text style={styles.hint}>
              {draft.hasYear
                ? 'The mirror shows the age they turn'
                : 'Only the day and month are saved'}
            </Text>
          </View>
          <Switch
            value={draft.hasYear}
            onValueChange={(hasYear) => setDraft((d) => ({ ...d, hasYear }))}
            accessibilityLabel="Include birth year"
          />
        </View>
        {touched && problem ? <Text style={fieldStyles.errorText}>{problem}</Text> : null}

        <View style={styles.actions}>
          {editingId ? (
            <Button
              label="Cancel"
              variant="secondary"
              size="small"
              onPress={resetForm}
              style={styles.actionButton}
            />
          ) : null}
          <Button
            label={editingId ? 'Save' : 'Add birthday'}
            size="small"
            onPress={save}
            loading={saving}
            disabled={saving || !draft.name.trim()}
            style={styles.actionButton}
          />
        </View>
      </View>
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
  row: {
    minHeight: 52,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    borderTopWidth: 1,
    borderTopColor: colors.hairline,
  },
  rowSelected: { backgroundColor: colors.primarySelected },
  rowMain: {
    flex: 1,
    minHeight: TOUCH,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.sm,
  },
  name: { fontSize: 14, lineHeight: 20, color: colors.text, flexShrink: 1 },
  when: {
    marginLeft: 'auto',
    fontFamily: fonts.mono,
    fontSize: 13,
    color: colors.textSecondary,
  },
  smallButton: { width: TOUCH, height: TOUCH, alignItems: 'center', justifyContent: 'center' },
  helper: { ...typography.caption, color: colors.textMuted, marginTop: spacing.sm },
  form: { marginTop: spacing.lg, gap: spacing.sm },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  switchText: { flex: 1, gap: 2 },
  switchLabel: { ...typography.body, color: colors.text },
  hint: { ...typography.caption, color: colors.textMuted },
  actions: { flexDirection: 'row', justifyContent: 'flex-end', gap: spacing.sm, marginTop: 6 },
  actionButton: { minWidth: 96 },
});
