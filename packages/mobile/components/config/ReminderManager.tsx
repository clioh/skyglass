/**
 * Reminder manager for the reminders widget. Reminders live on the mirror
 * (/api/reminders), not in the widget config, so every change is sent
 * immediately and the mirror updates over its WebSocket.
 *
 * The list shows each reminder with a plain summary of its repeat rule; tap a
 * row to edit it in the form below, the trash button deletes it. The time
 * of day uses the native picker (DateTimeField).
 */

import { useCallback, useEffect, useState } from 'react';
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import { Button, SectionLabel, Spinner, Switch, Text, TextInput } from '@/components/ui';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { api, type Reminder, type ReminderInput } from '@/lib/api';
import { describeLead, describeSchedule, formatTime12, localDateKey } from '@/lib/reminders';
import { colors, spacing, borderRadius, typography, fonts } from '@/lib/theme';
import { InlineError } from '../ErrorToast';
import { NumberStepper } from './controls';
import { DateTimeField } from './DateTimeField';
import { fieldStyles, TOUCH } from './fieldStyles';
import {
  FieldLabel,
  ScheduleFields,
  emptyScheduleDraft,
  isScheduleDraftValid,
  scheduleDraftFrom,
  scheduleFromDraft,
  type ScheduleDraft,
} from './ScheduleFields';

const errorText = (e: unknown, fallback: string) =>
  e instanceof Error ? `${fallback}: ${e.message}` : fallback;

/** Form state: the shared repeat-rule fields plus the reminder's own. */
interface Draft extends ScheduleDraft {
  text: string;
  hasTime: boolean;
  hour: number;
  minute: number;
  leadDays: number;
}

function emptyDraft(today: string): Draft {
  return {
    ...emptyScheduleDraft(today),
    text: '',
    hasTime: false,
    hour: 8,
    minute: 0,
    leadDays: 0,
  };
}

function draftFrom(r: Reminder, today: string): Draft {
  const base = emptyDraft(today);
  const [hour, minute] = r.time ? r.time.split(':').map(Number) : [base.hour, base.minute];
  return {
    ...base,
    ...scheduleDraftFrom(r.schedule, today),
    text: r.text,
    hasTime: r.time !== null,
    hour,
    minute,
    leadDays: r.leadDays,
  };
}

function toInput(d: Draft, today: string): ReminderInput {
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    text: d.text.trim(),
    schedule: scheduleFromDraft(d, today),
    time: d.hasTime ? `${pad(d.hour)}:${pad(d.minute)}` : null,
    leadDays: d.leadDays,
  };
}

export function ReminderManager() {
  const today = localDateKey();
  const [items, setItems] = useState<Reminder[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>(() => emptyDraft(today));
  const [editingId, setEditingId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setItems(await api.getReminders());
      setError(null);
    } catch (e) {
      setError(errorText(e, 'Couldn’t load reminders'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));

  const resetForm = () => {
    setEditingId(null);
    setDraft(emptyDraft(today));
  };

  const edit = (item: Reminder) => {
    Haptics.selectionAsync();
    setEditingId(item.id);
    setDraft(draftFrom(item, today));
  };

  const canSave = !!draft.text.trim() && !saving && isScheduleDraftValid(draft);

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    const input = toInput(draft, today);
    try {
      if (editingId) {
        const updated = await api.updateReminder(editingId, input);
        setItems((prev) => prev.map((i) => (i.id === editingId ? updated : i)));
      } else {
        const item = await api.addReminder(input);
        setItems((prev) => [...prev, item]);
      }
      resetForm();
      setError(null);
      Haptics.selectionAsync();
    } catch (e) {
      setError(errorText(e, editingId ? 'Couldn’t save reminder' : 'Couldn’t add reminder'));
    } finally {
      setSaving(false);
    }
  };

  const remove = async (item: Reminder) => {
    const index = items.findIndex((i) => i.id === item.id);
    setItems((prev) => prev.filter((i) => i.id !== item.id));
    if (editingId === item.id) resetForm();
    try {
      await api.deleteReminder(item.id);
    } catch (e) {
      setItems((prev) =>
        prev.some((i) => i.id === item.id)
          ? prev
          : [...prev.slice(0, Math.max(0, index)), item, ...prev.slice(Math.max(0, index))]
      );
      setError(errorText(e, 'Couldn’t delete reminder'));
    }
  };

  const timeText = formatTime12(
    `${String(draft.hour).padStart(2, '0')}:${String(draft.minute).padStart(2, '0')}`
  );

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
            <SectionLabel style={styles.headerLabel}>Reminders</SectionLabel>
            <Text style={styles.count}>
              {items.length === 0 ? 'No reminders yet.' : String(items.length)}
            </Text>
          </View>
          <View style={items.length > 0 ? styles.rows : null}>
            {items.map((item) => {
              const summary = describeSchedule(item.schedule, item.time);
              const lead = item.leadDays > 0 ? ` · ${describeLead(item.leadDays)}` : '';
              const selected = item.id === editingId;
              return (
                <View key={item.id} style={[styles.row, selected && styles.rowSelected]}>
                  <TouchableOpacity
                    style={styles.rowMain}
                    onPress={() => edit(item)}
                    accessibilityRole="button"
                    accessibilityLabel={`${item.text}, ${summary}${lead}`}
                    accessibilityHint="Edit this reminder"
                    accessibilityState={{ selected }}
                  >
                    <Text style={styles.text} numberOfLines={2}>
                      {item.text}
                    </Text>
                    <Text style={styles.summary} numberOfLines={1}>
                      {summary}
                      {lead}
                    </Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={styles.smallButton}
                    onPress={() => remove(item)}
                    accessibilityRole="button"
                    accessibilityLabel={`Delete ${item.text}`}
                  >
                    <Ionicons name="trash-outline" size={18} color={colors.textMuted} />
                  </TouchableOpacity>
                </View>
              );
            })}
          </View>
        </>
      )}

      <View style={styles.form}>
        <SectionLabel style={styles.headerLabel}>
          {editingId ? 'Edit reminder' : 'New reminder'}
        </SectionLabel>

        <TextInput
          style={[fieldStyles.input, styles.textInput]}
          value={draft.text}
          onChangeText={(text) => set({ text })}
          placeholder="Bins out, vitamins, water the plants"
          placeholderTextColor={colors.textMuted}
          returnKeyType="done"
          maxLength={200}
          accessibilityLabel="Reminder text"
        />

        <ScheduleFields today={today} draft={draft} onChange={set} />

        <View style={[styles.field, styles.switchRow]}>
          <View style={styles.switchText}>
            <Text style={styles.switchLabel}>At a set time</Text>
            <Text style={styles.hint}>
              {draft.hasTime ? timeText : 'Shown all day on the mirror'}
            </Text>
          </View>
          <Switch
            value={draft.hasTime}
            onValueChange={(hasTime) => set({ hasTime })}
            accessibilityLabel="At a set time"
          />
        </View>
        {draft.hasTime && (
          <DateTimeField
            mode="time"
            label="Time"
            value={new Date(2000, 0, 1, draft.hour, draft.minute)}
            valueText={timeText}
            onChange={(date) => set({ hour: date.getHours(), minute: date.getMinutes() })}
          />
        )}

        <View style={styles.field}>
          <FieldLabel>Remind me before</FieldLabel>
          <NumberStepper
            label="Days before to start showing"
            value={draft.leadDays}
            min={0}
            max={7}
            unit={draft.leadDays === 1 ? 'day' : 'days'}
            onChange={(leadDays) => set({ leadDays })}
          />
          <Text style={styles.hint}>
            {draft.leadDays === 0
              ? 'Shows on the day it’s due'
              : `Shows from ${describeLead(draft.leadDays)}, e.g. “Tomorrow”`}
          </Text>
        </View>

        <View style={styles.actions}>
          <Button
            label={editingId ? 'Save changes' : 'Add reminder'}
            onPress={save}
            disabled={!canSave}
            loading={saving}
            accessibilityLabel={editingId ? 'Save reminder' : 'Add reminder'}
          />
          {editingId && (
            <Button
              label="Cancel"
              variant="secondary"
              onPress={resetForm}
              accessibilityLabel="Cancel editing"
            />
          )}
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
  rowSelected: {
    backgroundColor: colors.primaryMuted,
    borderRadius: borderRadius.md,
    marginHorizontal: -12,
    paddingLeft: 12,
  },
  rowMain: { flex: 1, minHeight: TOUCH, paddingVertical: spacing.sm, justifyContent: 'center' },
  text: { fontSize: 14, lineHeight: 20, color: colors.text },
  summary: { ...typography.caption, color: colors.textMuted, marginTop: 2 },
  smallButton: { width: TOUCH, height: TOUCH, alignItems: 'center', justifyContent: 'center' },
  form: {
    marginTop: spacing.lg,
    borderTopWidth: 1,
    borderTopColor: colors.hairline,
    paddingTop: spacing.md,
    gap: spacing.md,
  },
  textInput: { minHeight: 48 },
  field: { gap: spacing.sm },
  hint: { ...typography.caption, color: colors.textMuted },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  switchText: { flex: 1, gap: 2 },
  switchLabel: { ...typography.body, color: colors.text },
  actions: { gap: spacing.sm, marginTop: spacing.xs },
});
