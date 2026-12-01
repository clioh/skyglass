/**
 * To-do lists (data/todos.json): `{ lists: [{ id, name, items }] }`.
 * Small JSON file, rewritten atomically on every change.
 *
 * There is always at least one list. A missing, empty or unreadable file reads
 * as one empty list named "To-do"; a file in the old single-list shape (a bare
 * item array or `{ items }`) reads as that list holding its items. Both use the
 * fixed id `default`, so the list keeps its id until the first write saves it.
 */

import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { isSafeId } from '../validation/safe-id.js';

export const MAX_LISTS = 20;
export const MAX_TODOS = 200; // per list
export const MAX_TODO_TEXT = 500;
export const MAX_LIST_NAME = 60;
export const DEFAULT_LIST_ID = 'default';
export const DEFAULT_LIST_NAME = 'To-do';

export interface TodoItem {
  id: string;
  text: string;
  done: boolean;
  createdAt: string;
  completedAt: string | null;
}

export interface TodoList {
  id: string;
  name: string;
  items: TodoItem[];
}

export class TodoNotFoundError extends Error {
  constructor(what: 'List' | 'Todo' = 'Todo') {
    super(`${what} not found`);
    this.name = 'TodoNotFoundError';
  }
}

export class TodoLimitError extends Error {
  constructor(message = `A list is limited to ${MAX_TODOS} items`) {
    super(message);
    this.name = 'TodoLimitError';
  }
}

export class LastTodoListError extends Error {
  constructor() {
    super('The last list cannot be deleted');
    this.name = 'LastTodoListError';
  }
}

// ---------------------------------------------------------------- reading the file

function normalizeItems(raw: unknown): TodoItem[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const items: TodoItem[] = [];
  for (const v of raw) {
    if (!v || typeof v !== 'object') continue;
    const t = v as Record<string, unknown>;
    if (!isSafeId(t.id) || seen.has(t.id)) continue;
    if (typeof t.text !== 'string' || typeof t.done !== 'boolean') continue;
    seen.add(t.id);
    items.push({
      id: t.id,
      text: t.text.slice(0, MAX_TODO_TEXT),
      done: t.done,
      createdAt: typeof t.createdAt === 'string' ? t.createdAt : new Date(0).toISOString(),
      completedAt: t.done && typeof t.completedAt === 'string' ? t.completedAt : null,
    });
    if (items.length >= MAX_TODOS) break;
  }
  return items;
}

function normalizeLists(raw: unknown): TodoList[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const lists: TodoList[] = [];
  for (const v of raw) {
    if (!v || typeof v !== 'object') continue;
    const l = v as Record<string, unknown>;
    if (!isSafeId(l.id) || seen.has(l.id)) continue;
    const name = typeof l.name === 'string' ? l.name.trim().slice(0, MAX_LIST_NAME) : '';
    seen.add(l.id);
    lists.push({ id: l.id, name: name || DEFAULT_LIST_NAME, items: normalizeItems(l.items) });
    if (lists.length >= MAX_LISTS) break;
  }
  return lists;
}

const defaultList = (items: TodoItem[] = []): TodoList => ({
  id: DEFAULT_LIST_ID,
  name: DEFAULT_LIST_NAME,
  items,
});

// ---------------------------------------------------------------- store

export class TodoStore {
  constructor(private readonly filePath: string) {}

  /** Every list, in order. Never empty. */
  lists(): TodoList[] {
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(this.filePath, 'utf-8')) as unknown;
    } catch {
      return [defaultList()];
    }
    // Old single-list shapes: a bare item array, or { items }.
    if (Array.isArray(raw)) return [defaultList(normalizeItems(raw))];
    const obj = (raw ?? {}) as { lists?: unknown; items?: unknown };
    if (!Array.isArray(obj.lists)) return [defaultList(normalizeItems(obj.items))];
    const lists = normalizeLists(obj.lists);
    return lists.length > 0 ? lists : [defaultList()];
  }

  private save(lists: TodoList[]): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ lists }, null, 2));
    fs.renameSync(tmp, this.filePath);
  }

  private find(lists: TodoList[], listId: string): TodoList {
    const list = lists.find((l) => l.id === listId);
    if (!list) throw new TodoNotFoundError('List');
    return list;
  }

  /** Lists and the one addressed by `listId`; throws when it does not exist. */
  private load(listId: string): { lists: TodoList[]; list: TodoList } {
    const lists = this.lists();
    return { lists, list: this.find(lists, listId) };
  }

  // -------------------------------------------------------------- lists

  createList(name: string): TodoList {
    const lists = this.lists();
    if (lists.length >= MAX_LISTS) {
      throw new TodoLimitError(`Lists are limited to ${MAX_LISTS}`);
    }
    const list: TodoList = { id: randomUUID(), name: name.trim(), items: [] };
    lists.push(list);
    this.save(lists);
    return list;
  }

  renameList(listId: string, name: string): TodoList {
    const { lists, list } = this.load(listId);
    list.name = name.trim();
    this.save(lists);
    return list;
  }

  removeList(listId: string): void {
    const { lists } = this.load(listId);
    if (lists.length <= 1) throw new LastTodoListError();
    this.save(lists.filter((l) => l.id !== listId));
  }

  // -------------------------------------------------------------- items

  addItem(listId: string, text: string): TodoItem {
    const { lists, list } = this.load(listId);
    if (list.items.length >= MAX_TODOS) throw new TodoLimitError();
    const item: TodoItem = {
      id: randomUUID(),
      text: text.trim(),
      done: false,
      createdAt: new Date().toISOString(),
      completedAt: null,
    };
    list.items.push(item);
    this.save(lists);
    return item;
  }

  updateItem(listId: string, id: string, patch: { text?: string; done?: boolean }): TodoItem {
    const { lists, list } = this.load(listId);
    const item = list.items.find((t) => t.id === id);
    if (!item) throw new TodoNotFoundError();
    if (patch.text !== undefined) item.text = patch.text.trim();
    if (patch.done !== undefined && patch.done !== item.done) {
      item.done = patch.done;
      item.completedAt = patch.done ? new Date().toISOString() : null;
    }
    this.save(lists);
    return item;
  }

  removeItem(listId: string, id: string): void {
    const { lists, list } = this.load(listId);
    const next = list.items.filter((t) => t.id !== id);
    if (next.length === list.items.length) throw new TodoNotFoundError();
    list.items = next;
    this.save(lists);
  }

  /**
   * Replace one list's items (reorder / bulk edit). Existing ids keep their
   * createdAt/completedAt; unknown ids are created; repeated ids are dropped.
   */
  replaceItems(
    listId: string,
    input: Array<{ id: string; text: string; done: boolean }>
  ): TodoItem[] {
    if (input.length > MAX_TODOS) throw new TodoLimitError();
    const { lists, list } = this.load(listId);
    const existing = new Map(list.items.map((t) => [t.id, t]));
    const now = new Date().toISOString();
    const seen = new Set<string>();
    const items: TodoItem[] = [];
    for (const t of input) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      const prev = existing.get(t.id);
      items.push({
        id: t.id,
        text: t.text.trim(),
        done: t.done,
        createdAt: prev?.createdAt ?? now,
        completedAt: t.done ? ((prev?.done ? prev.completedAt : null) ?? now) : null,
      });
    }
    list.items = items;
    this.save(lists);
    return items;
  }
}
