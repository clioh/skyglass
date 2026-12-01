/**
 * To-do manager for the to-do widget. Lists and their items live on the
 * mirror (/api/todos/lists), not in the widget config, so every change here
 * is sent immediately and the mirror updates over its WebSocket. Item changes
 * are applied optimistically and rolled back if the mirror rejects them.
 *
 * The mirror can hold several named lists (groceries, packing, ...). The
 * switcher picks the list being edited; "Show this list on the widget" writes
 * its id into the widget's config as `listId`. A widget without a `listId`,
 * or with one the mirror no longer has, shows the first list.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import { Button, Chip, SectionLabel, Spinner, Text, TextInput } from '@/components/ui';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { api, TODO_LIMITS, type TodoItem, type TodoList } from '@/lib/api';
import { colors, spacing, borderRadius, typography, fonts } from '@/lib/theme';
import { InlineError } from '../ErrorToast';
import { fieldStyles, TOUCH } from './fieldStyles';

const CONFIRM_TIMEOUT_MS = 3500;

const errorText = (e: unknown, fallback: string) =>
  e instanceof Error ? `${fallback}: ${e.message}` : fallback;

interface TodoManagerProps {
  /** The widget's config; `listId` picks the list it shows. */
  config: Record<string, unknown>;
  /**
   * Writes the widget's config. Left out on the Widgets tab, where no widget
   * is being edited: the lists are managed, but which one a widget shows is
   * chosen in the layout editor.
   */
  onChangeConfig?: (config: Record<string, unknown>) => void;
}

/** Text field with an Add button, used for new lists and new items. */
function AddRow({
  value,
  onChangeText,
  onSubmit,
  placeholder,
  maxLength,
  busy,
  disabled,
  inputLabel,
  buttonLabel,
  submitText = 'Add',
  autoFocus,
}: {
  value: string;
  onChangeText: (text: string) => void;
  onSubmit: () => void;
  placeholder: string;
  maxLength: number;
  busy: boolean;
  disabled?: boolean;
  inputLabel: string;
  buttonLabel: string;
  submitText?: string;
  autoFocus?: boolean;
}) {
  const off = !value.trim() || busy || !!disabled;
  return (
    <View style={styles.addRow}>
      <TextInput
        style={[fieldStyles.input, styles.addInput]}
        value={value}
        onChangeText={onChangeText}
        onSubmitEditing={onSubmit}
        placeholder={placeholder}
        placeholderTextColor={colors.textMuted}
        returnKeyType="done"
        submitBehavior="submit"
        maxLength={maxLength}
        editable={!disabled}
        autoFocus={autoFocus}
        accessibilityLabel={inputLabel}
      />
      <TouchableOpacity
        style={[styles.addButton, off && !busy && styles.addButtonDisabled]}
        onPress={onSubmit}
        disabled={off}
        accessibilityRole="button"
        accessibilityLabel={buttonLabel}
      >
        {busy ? (
          <Spinner />
        ) : (
          <Text style={[styles.addButtonText, off && styles.addButtonTextDisabled]}>
            {submitText}
          </Text>
        )}
      </TouchableOpacity>
    </View>
  );
}

export function TodoManager({ config, onChangeConfig }: TodoManagerProps) {
  const [lists, setLists] = useState<TodoList[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [adding, setAdding] = useState(false);
  // List editing: null = closed, otherwise the text being typed.
  const [newListName, setNewListName] = useState<string | null>(null);
  const [renameText, setRenameText] = useState<string | null>(null);
  const [listBusy, setListBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const configListId = typeof config.listId === 'string' ? config.listId : null;
  // What the mirror shows: the configured list, else the first one.
  const widgetListId = lists.some((l) => l.id === configListId)
    ? configListId
    : (lists[0]?.id ?? null);
  const selected = lists.find((l) => l.id === selectedId) ?? lists[0] ?? null;
  const items = selected?.items ?? [];

  const initialListId = useRef(configListId);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const next = await api.getTodoLists();
      setLists(next);
      setSelectedId((cur) => {
        if (cur && next.some((l) => l.id === cur)) return cur;
        // First load: open on the list the widget shows.
        const fromConfig = next.find((l) => l.id === initialListId.current);
        return fromConfig?.id ?? next[0]?.id ?? null;
      });
      setError(null);
    } catch (e) {
      setError(errorText(e, 'Couldn’t load to-do lists'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // An unanswered "Tap again to delete" goes away, as in the config sheet.
  useEffect(() => {
    if (!confirmDelete) return;
    const t = setTimeout(() => setConfirmDelete(false), CONFIRM_TIMEOUT_MS);
    return () => clearTimeout(t);
  }, [confirmDelete]);

  const closeListEditing = () => {
    setNewListName(null);
    setRenameText(null);
    setConfirmDelete(false);
  };

  const select = (list: TodoList) => {
    if (list.id === selected?.id) return;
    Haptics.selectionAsync();
    setSelectedId(list.id);
    closeListEditing();
  };

  /** Apply `fn` to one list's items. */
  const setItemsOf = (listId: string, fn: (prev: TodoItem[]) => TodoItem[]) =>
    setLists((prev) => prev.map((l) => (l.id === listId ? { ...l, items: fn(l.items) } : l)));

  // ---------------------------------------------------------------- Lists

  const addList = async () => {
    const name = newListName?.trim();
    if (!name || listBusy) return;
    setListBusy(true);
    try {
      const list = await api.addTodoList(name);
      setLists((prev) => [...prev, list]);
      setSelectedId(list.id);
      setNewListName(null);
      setError(null);
      Haptics.selectionAsync();
    } catch (e) {
      setError(errorText(e, 'Couldn’t add list'));
    } finally {
      setListBusy(false);
    }
  };

  const rename = async () => {
    const name = renameText?.trim();
    if (!selected || !name || listBusy) return;
    if (name === selected.name) {
      setRenameText(null);
      return;
    }
    setListBusy(true);
    try {
      const updated = await api.renameTodoList(selected.id, name);
      setLists((prev) =>
        prev.map((l) => (l.id === selected.id ? { ...l, name: updated.name ?? name } : l))
      );
      setRenameText(null);
      setError(null);
      Haptics.selectionAsync();
    } catch (e) {
      setError(errorText(e, 'Couldn’t rename list'));
    } finally {
      setListBusy(false);
    }
  };

  const removeList = async () => {
    if (!selected || lists.length <= 1 || listBusy) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    const target = selected;
    setConfirmDelete(false);
    setListBusy(true);
    try {
      await api.deleteTodoList(target.id);
      const index = lists.findIndex((l) => l.id === target.id);
      const rest = lists.filter((l) => l.id !== target.id);
      setLists(rest);
      setSelectedId(rest[Math.min(index, rest.length - 1)]?.id ?? null);
      // The widget would fall back to the first list anyway; drop the stale id.
      if (onChangeConfig && configListId === target.id) {
        const next = { ...config };
        delete next.listId;
        onChangeConfig(next);
      }
      setError(null);
      Haptics.selectionAsync();
    } catch (e) {
      setError(errorText(e, 'Couldn’t delete list'));
    } finally {
      setListBusy(false);
    }
  };

  const showOnWidget = () => {
    if (!selected || !onChangeConfig) return;
    Haptics.selectionAsync();
    onChangeConfig({ ...config, listId: selected.id });
  };

  // ---------------------------------------------------------------- Items

  const add = async () => {
    const text = draft.trim();
    if (!selected || !text || adding) return;
    const listId = selected.id;
    setAdding(true);
    try {
      const item = await api.addTodo(listId, text);
      setItemsOf(listId, (prev) => [...prev, item]);
      setDraft('');
      setError(null);
      Haptics.selectionAsync();
    } catch (e) {
      setError(errorText(e, 'Couldn’t add item'));
    } finally {
      setAdding(false);
    }
  };

  // On failure, undo only this item: restoring a snapshot of the whole list
  // would also throw away other changes made while this request was in flight.
  const toggle = async (listId: string, item: TodoItem) => {
    Haptics.selectionAsync();
    setItemsOf(listId, (prev) =>
      prev.map((i) => (i.id === item.id ? { ...i, done: !item.done } : i))
    );
    try {
      const updated = await api.updateTodo(listId, item.id, { done: !item.done });
      setItemsOf(listId, (prev) => prev.map((i) => (i.id === item.id ? updated : i)));
    } catch (e) {
      setItemsOf(listId, (prev) => prev.map((i) => (i.id === item.id ? item : i)));
      setError(errorText(e, 'Couldn’t update item'));
    }
  };

  const remove = async (listId: string, item: TodoItem) => {
    const index = items.findIndex((i) => i.id === item.id);
    setItemsOf(listId, (prev) => prev.filter((i) => i.id !== item.id));
    try {
      await api.deleteTodo(listId, item.id);
    } catch (e) {
      setItemsOf(listId, (prev) =>
        prev.some((i) => i.id === item.id)
          ? prev
          : [...prev.slice(0, Math.max(0, index)), item, ...prev.slice(Math.max(0, index))]
      );
      setError(errorText(e, 'Couldn’t delete item'));
    }
  };

  const move = async (listId: string, index: number, dir: -1 | 1) => {
    const target = index + dir;
    if (target < 0 || target >= items.length) return;
    const before = items;
    const next = [...items];
    [next[index], next[target]] = [next[target], next[index]];
    Haptics.selectionAsync();
    setItemsOf(listId, () => next);
    try {
      const saved = await api.replaceTodos(listId, next);
      setItemsOf(listId, () => saved);
    } catch (e) {
      setItemsOf(listId, () => before);
      setError(errorText(e, 'Couldn’t reorder'));
    }
  };

  const openCount = items.filter((i) => !i.done).length;
  const atListLimit = lists.length >= TODO_LIMITS.lists;
  const atItemLimit = items.length >= TODO_LIMITS.itemsPerList;
  const onlyList = lists.length <= 1;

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
          {/* ---------------------------------------------------- List switcher */}
          <View style={styles.header}>
            <SectionLabel style={styles.headerLabel}>Lists</SectionLabel>
            <Text style={styles.count}>
              {lists.length} of {TODO_LIMITS.lists}
            </Text>
          </View>
          <View style={styles.chipRow}>
            {lists.map((list) => (
              <Chip
                key={list.id}
                label={list.name}
                selected={list.id === selected?.id}
                onPress={() => select(list)}
                trailing={
                  list.id === widgetListId ? (
                    <Ionicons
                      name="tv-outline"
                      size={13}
                      color={list.id === selected?.id ? colors.background : colors.textMuted}
                    />
                  ) : undefined
                }
                accessibilityLabel={
                  list.id === widgetListId ? `${list.name}, shown on the widget` : list.name
                }
              />
            ))}
            {newListName === null && (
              <Chip
                label="New list"
                onPress={() => {
                  Haptics.selectionAsync();
                  setRenameText(null);
                  setConfirmDelete(false);
                  setNewListName('');
                }}
                disabled={atListLimit}
                trailing={<Ionicons name="add" size={14} color={colors.chipText} />}
                accessibilityLabel="Add a list"
              />
            )}
          </View>
          {atListLimit && newListName === null && (
            <Text style={styles.hint}>A mirror holds up to {TODO_LIMITS.lists} lists.</Text>
          )}

          {newListName !== null && (
            <View style={styles.listEditor}>
              <AddRow
                value={newListName}
                onChangeText={setNewListName}
                onSubmit={addList}
                placeholder="Groceries, packing, house"
                maxLength={TODO_LIMITS.nameLength}
                busy={listBusy}
                inputLabel="New list name"
                buttonLabel="Add list"
                autoFocus
              />
              <Button
                label="Cancel"
                variant="secondary"
                size="small"
                onPress={() => setNewListName(null)}
                accessibilityLabel="Cancel new list"
                style={styles.cancel}
              />
            </View>
          )}

          {selected && (
            <View style={styles.listActions}>
              {!onChangeConfig ? null : selected.id === widgetListId ? (
                <View style={styles.shownRow}>
                  <Ionicons name="checkmark-circle" size={16} color={colors.primary} />
                  <Text style={styles.shownText}>Shown on the widget</Text>
                </View>
              ) : (
                <Button
                  label="Show this list on the widget"
                  icon="tv-outline"
                  variant="secondary"
                  size="small"
                  onPress={showOnWidget}
                  accessibilityHint={`The widget shows ${selected.name}`}
                />
              )}
              {renameText === null && (
                <View style={styles.listButtons}>
                  <Button
                    label="Rename"
                    variant="secondary"
                    size="small"
                    icon="create-outline"
                    onPress={() => {
                      Haptics.selectionAsync();
                      setNewListName(null);
                      setConfirmDelete(false);
                      setRenameText(selected.name);
                    }}
                    accessibilityLabel={`Rename ${selected.name}`}
                  />
                  <Button
                    label={confirmDelete ? 'Tap again to delete' : 'Delete list'}
                    variant="danger"
                    size="small"
                    icon="trash-outline"
                    onPress={removeList}
                    disabled={onlyList}
                    loading={listBusy && renameText === null && newListName === null}
                    accessibilityLabel={
                      confirmDelete ? `Confirm delete ${selected.name}` : `Delete ${selected.name}`
                    }
                  />
                </View>
              )}
              {onlyList && renameText === null && (
                <Text style={styles.hint}>The mirror always keeps at least one list.</Text>
              )}
              {renameText !== null && (
                <View style={styles.listEditor}>
                  <AddRow
                    value={renameText}
                    onChangeText={setRenameText}
                    onSubmit={rename}
                    placeholder="List name"
                    maxLength={TODO_LIMITS.nameLength}
                    busy={listBusy}
                    inputLabel="List name"
                    buttonLabel="Save list name"
                    submitText="Save"
                    autoFocus
                  />
                  <Button
                    label="Cancel"
                    variant="secondary"
                    size="small"
                    onPress={() => setRenameText(null)}
                    accessibilityLabel="Cancel rename"
                    style={styles.cancel}
                  />
                </View>
              )}
            </View>
          )}

          {/* ------------------------------------------------------------ Items */}
          {selected && (
            <>
              <View style={styles.header}>
                <SectionLabel style={styles.headerLabel}>Items</SectionLabel>
                <Text style={styles.count}>
                  {items.length === 0
                    ? 'Nothing on the list.'
                    : `${openCount} open · ${items.length - openCount} done`}
                </Text>
              </View>
              <View style={items.length > 0 ? styles.rows : null}>
                {items.map((item, index) => (
                  <View key={item.id} style={styles.row}>
                    <TouchableOpacity
                      style={styles.check}
                      onPress={() => toggle(selected.id, item)}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked: item.done }}
                      accessibilityLabel={item.text}
                    >
                      <View style={[styles.box, item.done && styles.boxDone]}>
                        {item.done ? (
                          <Ionicons name="checkmark" size={14} color={colors.onPrimary} />
                        ) : null}
                      </View>
                    </TouchableOpacity>
                    <Text style={[styles.text, item.done && styles.textDone]} numberOfLines={3}>
                      {item.text}
                    </Text>
                    <TouchableOpacity
                      style={styles.smallButton}
                      onPress={() => move(selected.id, index, -1)}
                      disabled={index === 0}
                      accessibilityRole="button"
                      accessibilityLabel={`Move ${item.text} up`}
                    >
                      <Ionicons
                        name="chevron-up"
                        size={18}
                        color={index === 0 ? colors.textDisabled : colors.textSecondary}
                      />
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={styles.smallButton}
                      onPress={() => move(selected.id, index, 1)}
                      disabled={index === items.length - 1}
                      accessibilityRole="button"
                      accessibilityLabel={`Move ${item.text} down`}
                    >
                      <Ionicons
                        name="chevron-down"
                        size={18}
                        color={
                          index === items.length - 1 ? colors.textDisabled : colors.textSecondary
                        }
                      />
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={styles.smallButton}
                      onPress={() => remove(selected.id, item)}
                      accessibilityRole="button"
                      accessibilityLabel={`Delete ${item.text}`}
                    >
                      <Ionicons name="close" size={18} color={colors.textMuted} />
                    </TouchableOpacity>
                  </View>
                ))}
              </View>

              <AddRow
                value={draft}
                onChangeText={setDraft}
                onSubmit={add}
                placeholder={`Add to ${selected.name}`}
                maxLength={200}
                busy={adding}
                disabled={atItemLimit}
                inputLabel="New to-do item"
                buttonLabel="Add to-do item"
              />
              {atItemLimit && (
                <Text style={styles.hint}>
                  This list is full ({TODO_LIMITS.itemsPerList} items).
                </Text>
              )}
            </>
          )}
        </>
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
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  hint: { ...typography.caption, color: colors.textMuted, marginTop: spacing.sm },
  listEditor: { gap: spacing.sm },
  cancel: { alignSelf: 'flex-start' },
  listActions: { marginTop: 14, marginBottom: spacing.lg, gap: spacing.sm },
  listButtons: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  shownRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: TOUCH },
  shownText: { ...typography.bodySmall, color: colors.textSecondary },
  rows: { borderBottomWidth: 1, borderBottomColor: colors.hairline },
  row: {
    minHeight: 52,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    borderTopWidth: 1,
    borderTopColor: colors.hairline,
  },
  check: {
    width: TOUCH,
    height: TOUCH,
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: -12,
  },
  box: {
    width: 20,
    height: 20,
    borderRadius: 6,
    borderWidth: 1.5,
    borderColor: colors.switchOffBorder,
    alignItems: 'center',
    justifyContent: 'center',
  },
  boxDone: { backgroundColor: colors.primary, borderColor: colors.primary },
  text: { fontSize: 14, lineHeight: 20, color: colors.text, flex: 1, paddingVertical: spacing.sm },
  textDone: { color: colors.textMuted, textDecorationLine: 'line-through' },
  smallButton: { width: TOUCH, height: TOUCH, alignItems: 'center', justifyContent: 'center' },
  addRow: { flexDirection: 'row', gap: spacing.sm, marginTop: 14 },
  addInput: { flex: 1, minHeight: 48 },
  addButton: {
    minWidth: 64,
    height: 48,
    borderRadius: borderRadius.input,
    backgroundColor: colors.primary,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
  },
  addButtonDisabled: { backgroundColor: colors.disabledFill },
  addButtonText: { fontSize: 14, fontWeight: '600', color: colors.onPrimary },
  addButtonTextDisabled: { color: colors.textDisabled },
});
