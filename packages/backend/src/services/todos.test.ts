import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  TodoStore,
  TodoNotFoundError,
  TodoLimitError,
  LastTodoListError,
  MAX_TODOS,
  MAX_LISTS,
  DEFAULT_LIST_ID,
  DEFAULT_LIST_NAME,
} from './todos.js';

describe('TodoStore', () => {
  let dir: string;
  let file: string;
  let store: TodoStore;

  const writeRaw = (data: unknown) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
  };
  const readRaw = () => JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skyglass-todos-'));
    file = path.join(dir, 'nested', 'todos.json');
    store = new TodoStore(file);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('always has one list, even when the file is missing, corrupt or empty', () => {
    const empty = [{ id: DEFAULT_LIST_ID, name: DEFAULT_LIST_NAME, items: [] }];
    expect(store.lists()).toEqual(empty);
    writeRaw('{not json');
    expect(store.lists()).toEqual(empty);
    writeRaw({ lists: [] });
    expect(store.lists()).toEqual(empty);
    writeRaw({ lists: [{ id: '../bad', name: 'x', items: [] }, 'junk'] });
    expect(store.lists()).toEqual(empty);
    // The default list can be written to before it has been saved.
    store.addItem(DEFAULT_LIST_ID, 'First');
    expect(readRaw().lists).toEqual([
      { id: DEFAULT_LIST_ID, name: DEFAULT_LIST_NAME, items: [expect.any(Object)] },
    ]);
  });

  it('reads the old single-list shapes as one "To-do" list and rewrites on first change', () => {
    const old = [
      { id: 'a', text: 'Preflight', done: true, createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'b', text: 'Renew medical', done: false },
      { id: 'a', text: 'duplicate id dropped', done: false },
      { text: 'no id', done: false },
    ];
    for (const shape of [old, { items: old }]) {
      writeRaw(shape);
      const [list, ...rest] = store.lists();
      expect(rest).toEqual([]);
      expect(list.id).toBe(DEFAULT_LIST_ID);
      expect(list.name).toBe('To-do');
      expect(list.items.map((t) => t.id)).toEqual(['a', 'b']);
      expect(list.items[0]).toEqual({
        id: 'a',
        text: 'Preflight',
        done: true,
        createdAt: '2026-01-01T00:00:00.000Z',
        completedAt: null,
      });
      expect(list.items[1].createdAt).toBe(new Date(0).toISOString());
    }
    // Reading never rewrites; the first change saves the new shape.
    expect(Array.isArray(readRaw().items)).toBe(true);
    store.updateItem(DEFAULT_LIST_ID, 'b', { done: true });
    const saved = readRaw();
    expect(saved.items).toBeUndefined();
    expect(saved.lists).toEqual([
      { id: DEFAULT_LIST_ID, name: 'To-do', items: [expect.any(Object), expect.any(Object)] },
    ]);
  });

  it('creates, renames and deletes lists, refusing to delete the last one', () => {
    const groceries = store.createList('  Groceries  ');
    expect(groceries).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      name: 'Groceries',
      items: [],
    });
    expect(store.lists().map((l) => l.name)).toEqual(['To-do', 'Groceries']);

    expect(store.renameList(groceries.id, 'Shopping').name).toBe('Shopping');
    store.removeList(DEFAULT_LIST_ID);
    expect(store.lists().map((l) => l.id)).toEqual([groceries.id]);
    expect(() => store.removeList(groceries.id)).toThrow(LastTodoListError);
    expect(new TodoStore(file).lists()).toEqual([
      { id: groceries.id, name: 'Shopping', items: [] },
    ]);

    expect(() => store.renameList('nope', 'x')).toThrow(TodoNotFoundError);
    expect(() => store.removeList('nope')).toThrow(TodoNotFoundError);
  });

  it('creates, updates, completes and deletes items within one list', () => {
    const other = store.createList('Packing');
    const a = store.addItem(DEFAULT_LIST_ID, '  Preflight checklist  ');
    expect(a).toMatchObject({ text: 'Preflight checklist', done: false, completedAt: null });
    const b = store.addItem(DEFAULT_LIST_ID, 'File flight plan');
    const c = store.addItem(other.id, 'Headset');

    const done = store.updateItem(DEFAULT_LIST_ID, a.id, { done: true });
    expect(done.completedAt).not.toBeNull();
    expect(store.updateItem(DEFAULT_LIST_ID, a.id, { text: 'Preflight' }).completedAt).toBe(
      done.completedAt
    );
    expect(store.updateItem(DEFAULT_LIST_ID, a.id, { done: false }).completedAt).toBeNull();

    store.removeItem(DEFAULT_LIST_ID, b.id);
    const [todo, packing] = new TodoStore(file).lists();
    expect(todo.items.map((t) => t.text)).toEqual(['Preflight']);
    expect(packing.items.map((t) => t.id)).toEqual([c.id]);

    // Items are addressed through their own list.
    expect(() => store.updateItem(other.id, a.id, { done: true })).toThrow(TodoNotFoundError);
    expect(() => store.removeItem(other.id, a.id)).toThrow(TodoNotFoundError);
    expect(() => store.addItem('nope', 'x')).toThrow(TodoNotFoundError);
  });

  it('replaces/reorders one list while keeping timestamps', () => {
    const other = store.createList('Other');
    store.addItem(other.id, 'untouched');
    const a = store.addItem(DEFAULT_LIST_ID, 'A');
    const b = store.addItem(DEFAULT_LIST_ID, 'B');
    const completedAt = store.updateItem(DEFAULT_LIST_ID, b.id, { done: true }).completedAt;
    const items = store.replaceItems(DEFAULT_LIST_ID, [
      { id: b.id, text: 'B', done: true },
      { id: a.id, text: 'A2', done: false },
      { id: 'new-1', text: 'C', done: false },
      { id: a.id, text: 'dup ignored', done: true },
    ]);
    expect(items.map((t) => t.id)).toEqual([b.id, a.id, 'new-1']);
    expect(items[0].completedAt).toBe(completedAt);
    expect(items[1]).toMatchObject({ text: 'A2', createdAt: a.createdAt });
    expect(store.lists()[0].items).toEqual(items);
    expect(store.lists()[1].items.map((t) => t.text)).toEqual(['untouched']);
    expect(() => store.replaceItems('nope', [])).toThrow(TodoNotFoundError);
  });

  it('enforces 200 items per list and 20 lists', () => {
    const many = Array.from({ length: MAX_TODOS }, (_, i) => ({
      id: `t${i}`,
      text: `t${i}`,
      done: false,
    }));
    store.replaceItems(DEFAULT_LIST_ID, many);
    expect(() => store.addItem(DEFAULT_LIST_ID, 'one too many')).toThrow(TodoLimitError);
    expect(() =>
      store.replaceItems(DEFAULT_LIST_ID, [...many, { id: 'x', text: 'x', done: false }])
    ).toThrow(TodoLimitError);
    // The limit is per list.
    const second = store.createList('Second');
    expect(store.addItem(second.id, 'fine').text).toBe('fine');

    for (let i = store.lists().length; i < MAX_LISTS; i++) store.createList(`L${i}`);
    expect(store.lists()).toHaveLength(MAX_LISTS);
    expect(() => store.createList('one too many')).toThrow(TodoLimitError);
  });

  it('caps what it reads from a hand-edited file', () => {
    writeRaw({
      lists: Array.from({ length: MAX_LISTS + 5 }, (_, i) => ({
        id: `l${i}`,
        name: i === 0 ? '   ' : 'n'.repeat(100),
        items: [],
      })),
    });
    const lists = store.lists();
    expect(lists).toHaveLength(MAX_LISTS);
    expect(lists[0].name).toBe(DEFAULT_LIST_NAME);
    expect(lists[1].name).toHaveLength(60);
  });
});
