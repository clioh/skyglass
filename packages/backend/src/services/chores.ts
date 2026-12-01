/**
 * Household chores (data/chores.json): repeating chores per person, ticked
 * off one occurrence at a time from the phone. Small JSON file, rewritten
 * atomically on every change.
 *
 * Recurrence comes from services/reminders.ts (same schedule type and
 * `nextOccurrence`). Dates are 'YYYY-MM-DD' keys; the caller decides what
 * "today" is (the mirror's timezone, see routes/chores.ts).
 */

import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import {
  daysBetween,
  isDateKey,
  nextOccurrence,
  normalizeSchedule,
  type ReminderSchedule,
} from './reminders.js';

export const MAX_CHORES = 100;
export const MAX_CHORE_TEXT = 120;
/** Ticked occurrences are kept this many days, today included. */
export const DONE_RETENTION_DAYS = 60;

export interface Chore {
  id: string;
  text: string;
  /** A mirror user id (GET /api/users); null = anyone. */
  assigneeId: string | null;
  schedule: ReminderSchedule;
  /** Occurrences ticked off, sorted, pruned to the last DONE_RETENTION_DAYS days. */
  doneDates: string[];
  createdAt: string;
}

export interface ChoreInput {
  text: string;
  assigneeId?: string | null;
  schedule: ReminderSchedule;
}

export interface ChorePerson {
  /** null groups the unassigned chores (and those whose person was deleted). */
  userId: string | null;
  /** The person's name; null for the unassigned group. */
  name: string | null;
  chores: Array<{ id: string; text: string; done: boolean }>;
}

export interface ChoresToday {
  today: string;
  people: ChorePerson[];
}

// ---------------------------------------------------------------- pure helpers

/** True when the chore has an occurrence on `dateKey`. */
export function isDueOn(chore: Pick<Chore, 'schedule'>, dateKey: string): boolean {
  return nextOccurrence(chore, dateKey) === dateKey;
}

/** True when `dateKey` is inside the kept window ending at `todayKey`. */
export function isWithinRetention(dateKey: string, todayKey: string): boolean {
  const age = daysBetween(dateKey, todayKey);
  return age >= 0 && age < DONE_RETENTION_DAYS;
}

/** Done dates inside the kept window, deduplicated and sorted. */
export function pruneDoneDates(dates: string[], todayKey: string): string[] {
  return [...new Set(dates)].filter((d) => isWithinRetention(d, todayKey)).sort();
}

/** The chore with an assignee who is no longer a mirror user turned into "anyone". */
export function resolveAssignee(chore: Chore, userIds: ReadonlySet<string>): Chore {
  if (chore.assigneeId === null || userIds.has(chore.assigneeId)) return chore;
  return { ...chore, assigneeId: null };
}

/**
 * Chores due on `todayKey`, grouped by person in `users` order (people with
 * nothing due are left out), unassigned last. Within a group, by text.
 */
export function choresForDay(
  chores: Chore[],
  users: Array<{ id: string; name: string }>,
  todayKey: string
): ChoresToday {
  const ids = new Set(users.map((u) => u.id));
  const groups = new Map<string | null, ChorePerson['chores']>();
  for (const raw of chores) {
    if (!isDueOn(raw, todayKey)) continue;
    const chore = resolveAssignee(raw, ids);
    const list = groups.get(chore.assigneeId) ?? [];
    list.push({ id: chore.id, text: chore.text, done: chore.doneDates.includes(todayKey) });
    groups.set(chore.assigneeId, list);
  }
  const sorted = (list: ChorePerson['chores']) =>
    list.sort((a, b) => a.text.localeCompare(b.text) || a.id.localeCompare(b.id));
  const people: ChorePerson[] = [];
  for (const u of users) {
    const list = groups.get(u.id);
    if (list) people.push({ userId: u.id, name: u.name, chores: sorted(list) });
  }
  const anyone = groups.get(null);
  if (anyone) people.push({ userId: null, name: null, chores: sorted(anyone) });
  return { today: todayKey, people };
}

// ---------------------------------------------------------------- reading the file

function normalizeChore(v: unknown): Chore | null {
  if (!v || typeof v !== 'object') return null;
  const c = v as Record<string, unknown>;
  if (typeof c.id !== 'string' || typeof c.text !== 'string' || !c.text.trim()) return null;
  const schedule = normalizeSchedule(c.schedule);
  if (!schedule) return null;
  return {
    id: c.id,
    text: c.text,
    assigneeId: typeof c.assigneeId === 'string' && c.assigneeId ? c.assigneeId : null,
    schedule,
    doneDates: Array.isArray(c.doneDates) ? [...new Set(c.doneDates.filter(isDateKey))].sort() : [],
    createdAt: typeof c.createdAt === 'string' ? c.createdAt : new Date(0).toISOString(),
  };
}

// ---------------------------------------------------------------- store

export class ChoreNotFoundError extends Error {
  constructor() {
    super('Chore not found');
    this.name = 'ChoreNotFoundError';
  }
}

export class ChoreLimitError extends Error {
  constructor() {
    super(`Chores are limited to ${MAX_CHORES}`);
    this.name = 'ChoreLimitError';
  }
}

/** A tick for a date the chore is not due on, or outside the kept window. */
export class ChoreDateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChoreDateError';
  }
}

export class ChoreStore {
  constructor(private readonly filePath: string) {}

  list(): Chore[] {
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf-8')) as unknown;
      const items = Array.isArray(raw) ? raw : (raw as { items?: unknown })?.items;
      if (!Array.isArray(items)) return [];
      return items.map(normalizeChore).filter((c): c is Chore => c !== null);
    } catch {
      return [];
    }
  }

  /** Writes the file, pruning every chore's done dates against `todayKey`. */
  private save(items: Chore[], todayKey: string): void {
    for (const c of items) c.doneDates = pruneDoneDates(c.doneDates, todayKey);
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ items }, null, 2));
    fs.renameSync(tmp, this.filePath);
  }

  add(input: ChoreInput, todayKey: string): Chore {
    const items = this.list();
    if (items.length >= MAX_CHORES) throw new ChoreLimitError();
    const item: Chore = {
      id: randomUUID(),
      text: input.text.trim(),
      assigneeId: input.assigneeId ?? null,
      schedule: input.schedule,
      doneDates: [],
      createdAt: new Date().toISOString(),
    };
    items.push(item);
    this.save(items, todayKey);
    return item;
  }

  update(id: string, patch: Partial<ChoreInput>, todayKey: string): Chore {
    const items = this.list();
    const item = items.find((c) => c.id === id);
    if (!item) throw new ChoreNotFoundError();
    if (patch.text !== undefined) item.text = patch.text.trim();
    if (patch.assigneeId !== undefined) item.assigneeId = patch.assigneeId;
    if (patch.schedule !== undefined) item.schedule = patch.schedule;
    this.save(items, todayKey);
    return item;
  }

  /** Ticks (done) or unticks one occurrence. Idempotent. */
  setDone(id: string, date: string, done: boolean, todayKey: string): Chore {
    const items = this.list();
    const item = items.find((c) => c.id === id);
    if (!item) throw new ChoreNotFoundError();
    if (!isWithinRetention(date, todayKey)) {
      throw new ChoreDateError(
        `Only today and the last ${DONE_RETENTION_DAYS - 1} days can be ticked`
      );
    }
    if (done && !isDueOn(item, date)) throw new ChoreDateError('That chore is not due on that day');
    const rest = item.doneDates.filter((d) => d !== date);
    item.doneDates = done ? [...rest, date] : rest;
    this.save(items, todayKey);
    return item;
  }

  remove(id: string, todayKey: string): void {
    const items = this.list();
    const next = items.filter((c) => c.id !== id);
    if (next.length === items.length) throw new ChoreNotFoundError();
    this.save(next, todayKey);
  }
}
