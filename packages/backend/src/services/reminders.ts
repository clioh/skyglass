/**
 * Recurring household reminders (data/reminders.json): bin day, medication,
 * chores. Small JSON file, rewritten atomically on every change.
 *
 * Recurrence is computed over calendar-date keys ('YYYY-MM-DD') with UTC
 * arithmetic only, so there are no local-zone or DST surprises. The caller
 * decides what "today" is (the mirror's timezone, see routes/reminders.ts).
 */

import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { addDays, formatDate } from '../calendar/time.js';

export const MAX_REMINDERS = 100;
export const MAX_REMINDER_TEXT = 200;
export const MAX_LEAD_DAYS = 7;
export const MAX_INTERVAL_WEEKS = 8;

export type ReminderSchedule =
  | { type: 'daily' }
  | {
      type: 'weekly';
      /** 0 = Sunday .. 6 = Saturday; 1-7 distinct entries, sorted. */
      weekdays: number[];
      /** 1-8: every N weeks. */
      intervalWeeks: number;
      /** A date in a week that counts as "on"; only matters when intervalWeeks > 1. */
      anchor: string;
    }
  | { type: 'monthly'; /** 1-31, clamps to the month's last day. */ day: number }
  | {
      type: 'yearly';
      month: number;
      /** 1-31; Feb 29 falls on Feb 28 in non-leap years. */
      day: number;
    };

export interface Reminder {
  id: string;
  text: string;
  schedule: ReminderSchedule;
  /** 'HH:MM' (24 h) or null. */
  time: string | null;
  /** 0-7: shown this many days before it is due. */
  leadDays: number;
  createdAt: string;
}

export interface ReminderInput {
  text: string;
  schedule: ReminderSchedule;
  time?: string | null;
  leadDays?: number;
}

export interface UpcomingReminder {
  id: string;
  text: string;
  date: string;
  time: string | null;
  daysUntil: number;
  leadDays: number;
}

// ---------------------------------------------------------------- dates

const DAY_MS = 86_400_000;
const DATE_KEY = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function parseKey(key: string): [number, number, number] {
  const [y, m, d] = key.split('-').map(Number);
  return [y, m, d];
}

/** True for a real calendar date written as 'YYYY-MM-DD'. */
export function isDateKey(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const m = DATE_KEY.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return mo >= 1 && mo <= 12 && d >= 1 && d <= daysInMonth(y, mo);
}

export function isTimeOfDay(value: unknown): value is string {
  return typeof value === 'string' && TIME_RE.test(value);
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Days since 1970-01-01 for a date key. */
function epochDay(key: string): number {
  const [y, m, d] = parseKey(key);
  return Math.round(Date.UTC(y, m - 1, d) / DAY_MS);
}

/** 0 = Sunday .. 6 = Saturday. */
export function weekdayOf(key: string): number {
  return (((epochDay(key) + 4) % 7) + 7) % 7; // 1970-01-01 was a Thursday
}

/** Whole days from `from` to `to` (negative when `to` is earlier). */
export function daysBetween(from: string, to: string): number {
  return epochDay(to) - epochDay(from);
}

/** Index of the Sunday-to-Saturday week containing `key`. */
function weekIndex(key: string): number {
  return Math.floor((epochDay(key) - weekdayOf(key)) / 7);
}

function clampedDate(year: number, month: number, day: number): string {
  return formatDate(year, month, Math.min(day, daysInMonth(year, month)));
}

// ---------------------------------------------------------------- recurrence

/** The reminder's first occurrence on or after `fromKey` ('YYYY-MM-DD'). */
export function nextOccurrence(reminder: Pick<Reminder, 'schedule'>, fromKey: string): string {
  const s = reminder.schedule;
  const [y, m] = parseKey(fromKey);
  switch (s.type) {
    case 'daily':
      return fromKey;
    case 'weekly': {
      const n = Math.max(1, Math.round(s.intervalWeeks) || 1);
      const days = new Set(s.weekdays);
      const anchorWeek = isDateKey(s.anchor) ? weekIndex(s.anchor) : weekIndex(fromKey);
      // n consecutive weeks always contain one "on" week, and weekdays is non-empty.
      for (let i = 0; i < 7 * n + 7; i++) {
        const d = addDays(fromKey, i);
        if (!days.has(weekdayOf(d))) continue;
        const offset = (((weekIndex(d) - anchorWeek) % n) + n) % n;
        if (offset === 0) return d;
      }
      return fromKey; // unreachable with a valid schedule (empty weekdays)
    }
    case 'monthly': {
      const here = clampedDate(y, m, s.day);
      if (here >= fromKey) return here;
      return m === 12 ? clampedDate(y + 1, 1, s.day) : clampedDate(y, m + 1, s.day);
    }
    case 'yearly': {
      const here = clampedDate(y, s.month, s.day);
      if (here >= fromKey) return here;
      return clampedDate(y + 1, s.month, s.day);
    }
  }
}

/**
 * One entry per reminder: its next occurrence on or after `todayKey`, if that
 * falls within `days` days (today counts as day one). Sorted by date, then
 * time (untimed first), then text.
 */
export function upcomingReminders(
  items: Reminder[],
  todayKey: string,
  days: number
): UpcomingReminder[] {
  const out: UpcomingReminder[] = [];
  for (const r of items) {
    const date = nextOccurrence(r, todayKey);
    const daysUntil = daysBetween(todayKey, date);
    if (daysUntil < 0 || daysUntil >= days) continue;
    out.push({ id: r.id, text: r.text, date, time: r.time, daysUntil, leadDays: r.leadDays });
  }
  return out.sort(
    (a, b) =>
      a.date.localeCompare(b.date) ||
      (a.time === b.time
        ? 0
        : a.time === null
          ? -1
          : b.time === null
            ? 1
            : a.time < b.time
              ? -1
              : 1) ||
      a.text.localeCompare(b.text) ||
      a.id.localeCompare(b.id)
  );
}

// ---------------------------------------------------------------- reading the file

const isInt = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

/** A clean copy of a stored schedule, or null when it is not usable. */
export function normalizeSchedule(v: unknown): ReminderSchedule | null {
  if (!v || typeof v !== 'object') return null;
  const s = v as Record<string, unknown>;
  switch (s.type) {
    case 'daily':
      return { type: 'daily' };
    case 'weekly': {
      if (!Array.isArray(s.weekdays)) return null;
      const weekdays = [...new Set(s.weekdays)].filter((d) => isInt(d, 0, 6)) as number[];
      if (weekdays.length === 0 || weekdays.length !== s.weekdays.length) return null;
      const intervalWeeks = s.intervalWeeks === undefined ? 1 : s.intervalWeeks;
      if (!isInt(intervalWeeks, 1, MAX_INTERVAL_WEEKS)) return null;
      if (!isDateKey(s.anchor)) return null;
      return {
        type: 'weekly',
        weekdays: weekdays.sort((a, b) => a - b),
        intervalWeeks,
        anchor: s.anchor,
      };
    }
    case 'monthly':
      return isInt(s.day, 1, 31) ? { type: 'monthly', day: s.day } : null;
    case 'yearly':
      return isInt(s.month, 1, 12) && isInt(s.day, 1, 31)
        ? { type: 'yearly', month: s.month, day: s.day }
        : null;
    default:
      return null;
  }
}

function normalizeReminder(v: unknown): Reminder | null {
  if (!v || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  if (typeof r.id !== 'string' || typeof r.text !== 'string' || !r.text.trim()) return null;
  const schedule = normalizeSchedule(r.schedule);
  if (!schedule) return null;
  return {
    id: r.id,
    text: r.text,
    schedule,
    time: isTimeOfDay(r.time) ? r.time : null,
    leadDays: isInt(r.leadDays, 0, MAX_LEAD_DAYS) ? r.leadDays : 0,
    createdAt: typeof r.createdAt === 'string' ? r.createdAt : new Date(0).toISOString(),
  };
}

// ---------------------------------------------------------------- store

export class ReminderNotFoundError extends Error {
  constructor() {
    super('Reminder not found');
    this.name = 'ReminderNotFoundError';
  }
}

export class ReminderLimitError extends Error {
  constructor() {
    super(`Reminders are limited to ${MAX_REMINDERS}`);
    this.name = 'ReminderLimitError';
  }
}

export class ReminderStore {
  constructor(private readonly filePath: string) {}

  list(): Reminder[] {
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf-8')) as unknown;
      const items = Array.isArray(raw) ? raw : (raw as { items?: unknown })?.items;
      if (!Array.isArray(items)) return [];
      return items.map(normalizeReminder).filter((r): r is Reminder => r !== null);
    } catch {
      return [];
    }
  }

  private save(items: Reminder[]): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ items }, null, 2));
    fs.renameSync(tmp, this.filePath);
  }

  add(input: ReminderInput): Reminder {
    const items = this.list();
    if (items.length >= MAX_REMINDERS) throw new ReminderLimitError();
    const item: Reminder = {
      id: randomUUID(),
      text: input.text.trim(),
      schedule: input.schedule,
      time: input.time ?? null,
      leadDays: input.leadDays ?? 0,
      createdAt: new Date().toISOString(),
    };
    items.push(item);
    this.save(items);
    return item;
  }

  update(id: string, patch: Partial<ReminderInput>): Reminder {
    const items = this.list();
    const item = items.find((r) => r.id === id);
    if (!item) throw new ReminderNotFoundError();
    if (patch.text !== undefined) item.text = patch.text.trim();
    if (patch.schedule !== undefined) item.schedule = patch.schedule;
    if (patch.time !== undefined) item.time = patch.time;
    if (patch.leadDays !== undefined) item.leadDays = patch.leadDays;
    this.save(items);
    return item;
  }

  remove(id: string): void {
    const items = this.list();
    const next = items.filter((r) => r.id !== id);
    if (next.length === items.length) throw new ReminderNotFoundError();
    this.save(next);
  }
}
