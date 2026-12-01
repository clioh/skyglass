/**
 * Chore manager for the chores widget. Chores live on the mirror
 * (/api/chores), not in the widget config, so every change is sent
 * immediately and the mirror updates over its WebSocket.
 *
 * The list shows each chore with who it's for and its repeat rule; tap a row
 * to edit it in the form below, the trash button deletes it. The repeat
 * controls are the reminder manager's (ScheduleFields). Ticking chores off
 * happens on the daily Chores screen (app/chores.tsx), not here.
 */

import { useCallback, useEffect, useState } from 'react';
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import { Button, Chip, SectionLabel, Spinner, Text, TextInput } from '@/components/ui';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { api, type Chore, type ChoreInput, type MirrorPerson } from '@/lib/api';
import {
  ANYONE_LABEL,
  CHORE_LIMIT,
  CHORE_TEXT_MAX,
  cleanChoreText,
  describeChore,
  knownAssignee,
} from '@/lib/chores';
import { localDateKey } from '@/lib/reminders';
import { colors, spacing, borderRadius, typography, fonts } from '@/lib/theme';
import { InlineError } from '../ErrorToast';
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

/** Form state: the shared repeat-rule fields plus the chore's own. */
interface Draft extends ScheduleDraft {
  text: string;
  assigneeId: string | null;
}

function emptyDraft(today: string): Draft {
  return { ...emptyScheduleDraft(today), text: '', assigneeId: null };
}

function draftFrom(c: Chore, today: string, people: MirrorPerson[]): Draft {
  return {
    ...scheduleDraftFrom(c.schedule, today),
    text: c.text,
    assigneeId: knownAssignee(c.assigneeId, people),
  };
}

function toInput(d: Draft, today: string): ChoreInput {
  return {
    text: d.text.trim(),
    assigneeId: d.assigneeId,
    schedule: scheduleFromDraft(d, today),
  };
}

export function ChoreManager() {
  // Only seeds the weekly "this week / next week" anchor, as in ReminderManager.
  const today = localDateKey();
  const [items, setItems] = useState<Chore[]>([]);
  const [people, setPeople] = useState<MirrorPerson[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>(() => emptyDraft(today));
  const [editingId, setEditingId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      // The people come first: without them an assignee can't be shown or kept.
      const [chores, everyone] = await Promise.all([api.getChores(), api.getPeople()]);
      setItems(chores);
      setPeople(everyone);
      setError(null);
    } catch (e) {
      setError(errorText(e, 'Couldn’t load chores'));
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

  const edit = (item: Chore) => {
    Haptics.selectionAsync();
    setEditingId(item.id);
    setDraft(draftFrom(item, today, people));
  };

  const atLimit = !editingId && items.length >= CHORE_LIMIT;
  const canSave =
    cleanChoreText(draft.text) !== null &&
    !saving &&
    !loading &&
    !atLimit &&
    isScheduleDraftValid(draft);

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    const input = toInput(draft, today);
    try {
      if (editingId) {
        const updated = await api.updateChore(editingId, input);
        setItems((prev) => prev.map((i) => (i.id === editingId ? updated : i)));
      } else {
        const item = await api.addChore(input);
        setItems((prev) => [...prev, item]);
      }
      resetForm();
      setError(null);
      Haptics.selectionAsync();
    } catch (e) {
      setError(errorText(e, editingId ? 'Couldn’t save chore' : 'Couldn’t add chore'));
    } finally {
      setSaving(false);
    }
  };

  const remove = async (item: Chore) => {
    const index = items.findIndex((i) => i.id === item.id);
    setItems((prev) => prev.filter((i) => i.id !== item.id));
    if (editingId === item.id) resetForm();
    try {
      await api.deleteChore(item.id);
    } catch (e) {
      setItems((prev) =>
        prev.some((i) => i.id === item.id)
          ? prev
          : [...prev.slice(0, Math.max(0, index)), item, ...prev.slice(Math.max(0, index))]
      );
      setError(errorText(e, 'Couldn’t delete chore'));
    }
  };

  const pickAssignee = (assigneeId: string | null) => {
    if (assigneeId === draft.assigneeId) return;
    Haptics.selectionAsync();
    set({ assigneeId });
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
            <SectionLabel style={styles.headerLabel}>Chores</SectionLabel>
            <Text style={styles.count}>
              {items.length === 0 ? 'No chores yet.' : String(items.length)}
            </Text>
          </View>
          <View style={items.length > 0 ? styles.rows : null}>
            {items.map((item) => {
              const summary = describeChore(item, people);
              const selected = item.id === editingId;
              return (
                <View key={item.id} style={[styles.row, selected && styles.rowSelected]}>
                  <TouchableOpacity
                    style={styles.rowMain}
                    onPress={() => edit(item)}
                    accessibilityRole="button"
                    accessibilityLabel={`${item.text}, ${summary}`}
                    accessibilityHint="Edit this chore"
                    accessibilityState={{ selected }}
                  >
                    <Text style={styles.text} numberOfLines={2}>
                      {item.text}
                    </Text>
                    <Text style={styles.summary} numberOfLines={1}>
                      {summary}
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
          {editingId ? 'Edit chore' : 'New chore'}
        </SectionLabel>

        <TextInput
          style={[fieldStyles.input, styles.textInput]}
          value={draft.text}
          onChangeText={(text) => set({ text })}
          placeholder="Feed the cat, empty the dishwasher"
          placeholderTextColor={colors.textMuted}
          returnKeyType="done"
          maxLength={CHORE_TEXT_MAX}
          accessibilityLabel="Chore text"
        />

        <View style={styles.field}>
          <FieldLabel>Who</FieldLabel>
          <View style={styles.chipRow}>
            <Chip
              label={ANYONE_LABEL}
              selected={draft.assigneeId === null}
              onPress={() => pickAssignee(null)}
            />
            {people.map((p) => (
              <Chip
                key={p.id}
                label={p.name}
                selected={draft.assigneeId === p.id}
                onPress={() => pickAssignee(p.id)}
              />
            ))}
          </View>
          {!loading && people.length === 0 && (
            <Text style={styles.hint}>Add people to the mirror to give them chores</Text>
          )}
        </View>

        <ScheduleFields today={today} draft={draft} onChange={set} />

        {atLimit && (
          <Text style={styles.hint}>
            That’s the most chores a mirror can hold ({CHORE_LIMIT}). Delete one to add another.
          </Text>
        )}

        <View style={styles.actions}>
          <Button
            label={editingId ? 'Save changes' : 'Add chore'}
            onPress={save}
            disabled={!canSave}
            loading={saving}
            accessibilityLabel={editingId ? 'Save chore' : 'Add chore'}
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
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  actions: { gap: spacing.sm, marginTop: spacing.xs },
});
