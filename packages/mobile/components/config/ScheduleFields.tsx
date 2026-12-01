/**
 * Repeat-rule controls shared by the reminder and chore managers: daily,
 * weekly (days, every N weeks, starting this or next week), monthly and
 * yearly. The form state keeps every repeat type's fields so switching back
 * loses nothing; scheduleFromDraft turns it into a ReminderSchedule.
 *
 * ScheduleFields renders a fragment, so its fields are spaced by the parent
 * form's gap like the fields around them.
 */

import { useMemo } from 'react';
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import { Chip, Text } from '@/components/ui';
import * as Haptics from 'expo-haptics';
import type { ReminderSchedule } from '@/lib/api';
import {
  MONTH_SHORT,
  WEEKDAY_LONG,
  WEEKDAY_SHORT,
  formatDateKey,
  maxDayOfMonth,
  nextWeeklyDate,
  ordinal,
  weekdayOf,
  weeklyAnchor,
} from '@/lib/reminders';
import { colors, spacing, borderRadius, typography } from '@/lib/theme';
import { NumberStepper, SelectChips } from './controls';
import { fieldStyles, TOUCH } from './fieldStyles';

type RepeatType = ReminderSchedule['type'];

const REPEAT_OPTIONS: { label: string; value: RepeatType }[] = [
  { label: 'Daily', value: 'daily' },
  { label: 'Weekly', value: 'weekly' },
  { label: 'Monthly', value: 'monthly' },
  { label: 'Yearly', value: 'yearly' },
];

const MONTH_OPTIONS = MONTH_SHORT.map((label, i) => ({ label, value: String(i + 1) }));

/** Repeat-rule form state; every repeat type keeps its own fields. */
export interface ScheduleDraft {
  type: RepeatType;
  weekdays: number[];
  intervalWeeks: number;
  /** null = keep `anchor`; 0 = this week; 1 = next week. */
  start: 0 | 1 | null;
  anchor: string | null;
  monthDay: number;
  month: number;
  yearDay: number;
}

export function emptyScheduleDraft(today: string): ScheduleDraft {
  const [, m, d] = today.split('-').map(Number);
  return {
    type: 'weekly',
    weekdays: [weekdayOf(today)],
    intervalWeeks: 1,
    start: 0,
    anchor: null,
    monthDay: d,
    month: m,
    yearDay: d,
  };
}

export function scheduleDraftFrom(s: ReminderSchedule, today: string): ScheduleDraft {
  const base = emptyScheduleDraft(today);
  return {
    type: s.type,
    weekdays: s.type === 'weekly' ? s.weekdays : base.weekdays,
    intervalWeeks: s.type === 'weekly' ? s.intervalWeeks : 1,
    start: s.type === 'weekly' ? null : 0,
    anchor: s.type === 'weekly' ? s.anchor : null,
    monthDay: s.type === 'monthly' ? s.day : base.monthDay,
    month: s.type === 'yearly' ? s.month : base.month,
    yearDay: s.type === 'yearly' ? s.day : base.yearDay,
  };
}

function anchorOf(d: ScheduleDraft, today: string): string {
  if (d.start === null && d.anchor) return d.anchor;
  return weeklyAnchor(d.weekdays, today, d.start ?? 0);
}

/** A weekly rule needs at least one day. */
export function isScheduleDraftValid(d: ScheduleDraft): boolean {
  return d.type !== 'weekly' || d.weekdays.length > 0;
}

export function scheduleFromDraft(d: ScheduleDraft, today: string): ReminderSchedule {
  switch (d.type) {
    case 'daily':
      return { type: 'daily' };
    case 'weekly':
      return {
        type: 'weekly',
        weekdays: [...d.weekdays].sort((a, b) => a - b),
        intervalWeeks: d.intervalWeeks,
        anchor: d.intervalWeeks > 1 ? anchorOf(d, today) : (d.anchor ?? today),
      };
    case 'monthly':
      return { type: 'monthly', day: d.monthDay };
    case 'yearly':
      return {
        type: 'yearly',
        month: d.month,
        day: Math.min(d.yearDay, maxDayOfMonth(d.month)),
      };
  }
}

/** Four-way segmented bar (SelectChips only goes segmented up to three options). */
function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T | null;
  options: { label: string; value: T }[];
  onChange: (value: T) => void;
}) {
  return (
    <View style={styles.segmented} accessibilityRole="radiogroup" accessibilityLabel={label}>
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <TouchableOpacity
            key={opt.value}
            onPress={() => {
              if (active) return;
              Haptics.selectionAsync();
              onChange(opt.value);
            }}
            style={[styles.segment, active && styles.segmentActive]}
            accessibilityRole="radio"
            accessibilityState={{ checked: active }}
            accessibilityLabel={opt.label}
          >
            <Text
              style={[fieldStyles.chipText, active && fieldStyles.chipTextActive]}
              numberOfLines={1}
            >
              {opt.label}
            </Text>
          </TouchableOpacity>
        );
      })}
    </View>
  );
}

export function FieldLabel({ children }: { children: string }) {
  return <Text style={styles.fieldLabel}>{children}</Text>;
}

export function ScheduleFields({
  draft,
  today,
  onChange,
}: {
  draft: ScheduleDraft;
  today: string;
  onChange: (patch: Partial<ScheduleDraft>) => void;
}) {
  const toggleWeekday = (day: number) => {
    Haptics.selectionAsync();
    const has = draft.weekdays.includes(day);
    // Keep at least one day picked.
    if (has && draft.weekdays.length === 1) return;
    onChange({
      weekdays: has ? draft.weekdays.filter((x) => x !== day) : [...draft.weekdays, day],
    });
  };

  const firstWeekly = useMemo(() => {
    if (draft.type !== 'weekly' || draft.intervalWeeks <= 1) return null;
    return nextWeeklyDate(draft.weekdays, draft.intervalWeeks, anchorOf(draft, today), today);
  }, [draft, today]);

  const yearMax = maxDayOfMonth(draft.month);

  return (
    <>
      <View style={styles.field}>
        <FieldLabel>Repeat</FieldLabel>
        <Segmented
          label="Repeat"
          value={draft.type}
          options={REPEAT_OPTIONS}
          onChange={(type) => onChange({ type })}
        />
      </View>

      {draft.type === 'weekly' && (
        <>
          <View style={styles.field}>
            <FieldLabel>On</FieldLabel>
            <View style={styles.chipRow}>
              {WEEKDAY_SHORT.map((label, day) => (
                <Chip
                  key={label}
                  label={label}
                  selected={draft.weekdays.includes(day)}
                  onPress={() => toggleWeekday(day)}
                  accessibilityLabel={WEEKDAY_LONG[day]}
                />
              ))}
            </View>
          </View>
          <View style={styles.field}>
            <FieldLabel>Every</FieldLabel>
            <NumberStepper
              label="Repeat every so many weeks"
              value={draft.intervalWeeks}
              min={1}
              max={8}
              unit={draft.intervalWeeks === 1 ? 'week' : 'weeks'}
              onChange={(intervalWeeks) => onChange({ intervalWeeks })}
            />
          </View>
          {draft.intervalWeeks > 1 && (
            <View style={styles.field}>
              <FieldLabel>Starting</FieldLabel>
              <SelectChips
                label="Starting"
                value={draft.start === null ? undefined : String(draft.start)}
                options={[
                  { label: 'This week', value: '0' },
                  { label: 'Next week', value: '1' },
                ]}
                onChange={(v) => onChange({ start: v === '1' ? 1 : 0 })}
              />
              {firstWeekly && (
                <Text style={styles.hint}>
                  {draft.start === null ? 'Next' : 'First'}: {formatDateKey(firstWeekly)}
                </Text>
              )}
            </View>
          )}
        </>
      )}

      {draft.type === 'monthly' && (
        <View style={styles.field}>
          <FieldLabel>Day of the month</FieldLabel>
          <NumberStepper
            label="Day of the month"
            value={draft.monthDay}
            min={1}
            max={31}
            onChange={(monthDay) => onChange({ monthDay })}
          />
          <Text style={styles.hint}>
            {draft.monthDay > 28
              ? `The ${ordinal(draft.monthDay)}, or the last day in shorter months`
              : `The ${ordinal(draft.monthDay)} of every month`}
          </Text>
        </View>
      )}

      {draft.type === 'yearly' && (
        <>
          <View style={styles.field}>
            <FieldLabel>Month</FieldLabel>
            <SelectChips
              label="Month"
              value={String(draft.month)}
              options={MONTH_OPTIONS}
              onChange={(v) => {
                const month = Number(v);
                onChange({ month, yearDay: Math.min(draft.yearDay, maxDayOfMonth(month)) });
              }}
            />
          </View>
          <View style={styles.field}>
            <FieldLabel>Day</FieldLabel>
            <NumberStepper
              label="Day"
              value={Math.min(draft.yearDay, yearMax)}
              min={1}
              max={yearMax}
              onChange={(yearDay) => onChange({ yearDay })}
            />
            {draft.month === 2 && draft.yearDay === 29 && (
              <Text style={styles.hint}>Feb 28 in years without a Feb 29</Text>
            )}
          </View>
        </>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  field: { gap: spacing.sm },
  fieldLabel: { ...typography.caption, color: colors.textSecondary },
  hint: { ...typography.caption, color: colors.textMuted },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  // Same as controls.tsx SelectChips' segmented bar.
  segmented: {
    flexDirection: 'row',
    borderRadius: borderRadius.input,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    padding: 3,
    gap: 3,
  },
  segment: {
    flex: 1,
    minHeight: TOUCH - 6,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.xs,
  },
  segmentActive: { backgroundColor: colors.text },
});
