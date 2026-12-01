/**
 * Birthdays widget: birthdays added in the phone app (data/birthdays.json,
 * rewritten atomically) plus birthday events from connected calendars.
 *
 * All date maths runs on calendar-date strings ('YYYY-MM-DD') in the mirror's
 * timezone, never on local-zone Date objects. A Feb 29 birthday falls on
 * Feb 28 in non-leap years.
 */

import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import type { ScheduleEvent } from '../calendar/types.js';

export const MAX_BIRTHDAYS = 200;
export const MAX_BIRTHDAY_NAME = 80;
export const MIN_BIRTH_YEAR = 1900;

export interface Birthday {
  id: string;
  name: string;
  month: number; // 1-12
  day: number; // 1-31, valid for the month (Feb 29 allowed)
  year: number | null; // birth year, optional
  createdAt: string;
}

export interface UpcomingBirthday {
  id: string;
  name: string;
  /** Next occurrence, 'YYYY-MM-DD'. */
  date: string;
  daysUntil: number;
  /** Age they turn on `date`, when known. */
  age: number | null;
  source: 'manual' | 'calendar';
}

export class BirthdayNotFoundError extends Error {
  constructor() {
    super('Birthday not found');
    this.name = 'BirthdayNotFoundError';
  }
}

export class BirthdayLimitError extends Error {
  constructor() {
    super(`Birthdays are limited to ${MAX_BIRTHDAYS}`);
    this.name = 'BirthdayLimitError';
  }
}

export class BirthdayValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BirthdayValidationError';
  }
}

// ---------------------------------------------------------------- date maths

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** Days in `month` (1-12); February has 29 unless a non-leap `year` is given. */
export function daysInMonth(month: number, year?: number): number {
  if (month === 2 && year !== undefined && !isLeapYear(year)) return 28;
  return MONTH_DAYS[month - 1] ?? 0;
}

/** Why a month/day/year combination is invalid, or null when it is fine. */
export function birthdayDateProblem(
  month: number,
  day: number,
  year: number | null
): string | null {
  if (!Number.isInteger(month) || month < 1 || month > 12) return 'Month must be 1-12';
  if (!Number.isInteger(day) || day < 1 || day > daysInMonth(month)) {
    return 'That day does not exist in that month';
  }
  if (year !== null) {
    const thisYear = new Date().getUTCFullYear();
    if (!Number.isInteger(year) || year < MIN_BIRTH_YEAR || year > thisYear) {
      return `Year must be ${MIN_BIRTH_YEAR}-${thisYear}`;
    }
    if (month === 2 && day === 29 && !isLeapYear(year)) {
      return `${year} was not a leap year`;
    }
  }
  return null;
}

function pad(n: number, width = 2): string {
  return String(n).padStart(width, '0');
}

function parseDate(date: string): { y: number; m: number; d: number } {
  const [y, m, d] = date.split('-').map(Number);
  return { y, m, d };
}

/** The birthday's date in `year` (Feb 29 → Feb 28 in non-leap years). */
export function occurrenceIn(month: number, day: number, year: number): string {
  const d = Math.min(day, daysInMonth(month, year));
  return `${pad(year, 4)}-${pad(month)}-${pad(d)}`;
}

/** Next occurrence on or after `today` ('YYYY-MM-DD'). */
export function nextOccurrence(month: number, day: number, today: string): string {
  const { y } = parseDate(today);
  const thisYear = occurrenceIn(month, day, y);
  return thisYear >= today ? thisYear : occurrenceIn(month, day, y + 1);
}

/** Whole days from date `a` to date `b` (b − a). */
export function daysBetweenDates(a: string, b: string): number {
  const toUtc = (s: string) => {
    const { y, m, d } = parseDate(s);
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((toUtc(b) - toUtc(a)) / 86_400_000);
}

/** Age turned on `date` by someone born in `birthYear`; null when unknown. */
export function ageOn(birthYear: number | null, date: string): number | null {
  if (birthYear === null) return null;
  const age = parseDate(date).y - birthYear;
  return age >= 0 ? age : null;
}

// ---------------------------------------------------------------- calendar titles

const APOSTROPHE = `['’‘\`´]`;
const BDAY = String.raw`(?:birthday|b-?day)`;
const ORDINAL = String.raw`(\d{1,3})\s*(?:st|nd|rd|th)?`;

/** "Sam Smith's 30th Birthday", "James' birthday", "Sam’s Bday". */
const POSSESSIVE_RE = new RegExp(
  String.raw`^(.+?)\s*${APOSTROPHE}\s*s?\s+(?:${ORDINAL}\s+)?${BDAY}\b`,
  'i'
);
/** "Birthday: Sam", "Bday - Sam", "Birthday of Sam", "Happy birthday, Sam". */
const PREFIX_RE = new RegExp(
  String.raw`^(?:happy\s+${BDAY}\s*[,:\-–—]?\s+|${BDAY}\s*(?:[:\-–—,]\s*|\s+(?:of|for)\s+))(.+)$`,
  'i'
);
/** "Sam Smith birthday", "Sam 30th birthday". */
const SUFFIX_RE = new RegExp(String.raw`^(.+?)\s+(?:${ORDINAL}\s+)?${BDAY}\b`, 'i');
const MENTIONS_BIRTHDAY_RE = new RegExp(String.raw`\b${BDAY}\b`, 'i');

function cleanName(raw: string): string {
  return (
    raw
      // Trailing punctuation, emoji and the like; leading separators.
      .replace(/[^\p{L}\p{N})\]]+$/u, '')
      .replace(/^[^\p{L}\p{N}(]+/u, '')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

function toAge(raw: string | undefined): number | null {
  if (!raw) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n < 150 ? n : null;
}

/**
 * Person's name (and age when the title gives one) from a birthday event
 * title. `isBirthday` is false when the title does not look like a birthday;
 * `name` then falls back to the whole title.
 */
export function parseBirthdayTitle(title: string): {
  name: string;
  age: number | null;
  isBirthday: boolean;
} {
  const text = title.replace(/\s+/g, ' ').trim();
  let m = POSSESSIVE_RE.exec(text);
  if (m && cleanName(m[1])) return { name: cleanName(m[1]), age: toAge(m[2]), isBirthday: true };
  m = PREFIX_RE.exec(text);
  if (m && cleanName(m[1])) return { name: cleanName(m[1]), age: null, isBirthday: true };
  m = SUFFIX_RE.exec(text);
  if (m && cleanName(m[1]) && !/^happy$/i.test(cleanName(m[1]))) {
    return { name: cleanName(m[1]), age: toAge(m[2]), isBirthday: true };
  }
  return { name: text, age: null, isBirthday: MENTIONS_BIRTHDAY_RE.test(text) };
}

/** Lowercased, accent- and punctuation-free, single-spaced: for de-duplication. */
export function normalizeName(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Birthday entries among calendar events: all-day events in a calendar named
 * like "Birthdays", or whose title reads as a birthday. Only occurrences from
 * `today` through `today + days` are kept.
 */
export function calendarBirthdays(
  events: ScheduleEvent[],
  today: string,
  days: number
): UpcomingBirthday[] {
  const out: UpcomingBirthday[] = [];
  for (const e of events) {
    if (!e || !e.allDay || typeof e.startDate !== 'string' || !DATE_RE.test(e.startDate)) continue;
    const title = typeof e.title === 'string' ? e.title.trim() : '';
    if (!title) continue;
    const parsed = parseBirthdayTitle(title);
    const birthdayCalendar = /birthday/i.test(e.calendarName ?? '');
    if (!birthdayCalendar && !parsed.isBirthday) continue;
    const daysUntil = daysBetweenDates(today, e.startDate);
    if (daysUntil < 0 || daysUntil > days) continue;
    out.push({
      id: e.id,
      name: parsed.name.slice(0, MAX_BIRTHDAY_NAME),
      date: e.startDate,
      daysUntil,
      age: parsed.age,
      source: 'calendar',
    });
  }
  return out;
}

/** Next occurrence of each manual birthday within `days` of `today`. */
export function manualUpcoming(items: Birthday[], today: string, days: number): UpcomingBirthday[] {
  const out: UpcomingBirthday[] = [];
  for (const b of items) {
    const date = nextOccurrence(b.month, b.day, today);
    const daysUntil = daysBetweenDates(today, date);
    if (daysUntil > days) continue;
    out.push({
      id: b.id,
      name: b.name,
      date,
      daysUntil,
      age: ageOn(b.year, date),
      source: 'manual',
    });
  }
  return out;
}

/**
 * Manual and calendar birthdays merged: a calendar entry with the same
 * normalised name on the same date as a manual one (or an earlier calendar
 * one) is dropped. Sorted by daysUntil, then name.
 */
export function mergeBirthdays(
  manual: UpcomingBirthday[],
  calendar: UpcomingBirthday[]
): UpcomingBirthday[] {
  const seen = new Set(manual.map((b) => `${normalizeName(b.name)}|${b.date}`));
  const merged = [...manual];
  for (const b of calendar) {
    const key = `${normalizeName(b.name)}|${b.date}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(b);
  }
  return merged.sort((a, b) => a.daysUntil - b.daysUntil || a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------- store

function isBirthday(v: unknown): v is Birthday {
  if (!v || typeof v !== 'object') return false;
  const b = v as Record<string, unknown>;
  return (
    typeof b.id === 'string' &&
    typeof b.name === 'string' &&
    typeof b.month === 'number' &&
    typeof b.day === 'number' &&
    (b.year === null || b.year === undefined || typeof b.year === 'number') &&
    birthdayDateProblem(b.month, b.day, null) === null
  );
}

export interface BirthdayInput {
  name: string;
  month: number;
  day: number;
  year?: number | null;
}

export class BirthdayStore {
  constructor(private readonly filePath: string) {}

  list(): Birthday[] {
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf-8')) as unknown;
      const items = Array.isArray(raw) ? raw : (raw as { items?: unknown })?.items;
      if (!Array.isArray(items)) return [];
      return items.filter(isBirthday).map((b) => ({
        id: b.id,
        name: b.name,
        month: b.month,
        day: b.day,
        year: typeof b.year === 'number' ? b.year : null,
        createdAt: typeof b.createdAt === 'string' ? b.createdAt : new Date(0).toISOString(),
      }));
    } catch {
      return [];
    }
  }

  private save(items: Birthday[]): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ items }, null, 2));
    fs.renameSync(tmp, this.filePath);
  }

  private static check(name: string, month: number, day: number, year: number | null): void {
    if (!name) throw new BirthdayValidationError('Name is required');
    if (name.length > MAX_BIRTHDAY_NAME) {
      throw new BirthdayValidationError(`Name must be ${MAX_BIRTHDAY_NAME} characters or fewer`);
    }
    const problem = birthdayDateProblem(month, day, year);
    if (problem) throw new BirthdayValidationError(problem);
  }

  add(input: BirthdayInput): Birthday {
    const items = this.list();
    if (items.length >= MAX_BIRTHDAYS) throw new BirthdayLimitError();
    const name = input.name.trim();
    const year = input.year ?? null;
    BirthdayStore.check(name, input.month, input.day, year);
    const item: Birthday = {
      id: randomUUID(),
      name,
      month: input.month,
      day: input.day,
      year,
      createdAt: new Date().toISOString(),
    };
    items.push(item);
    this.save(items);
    return item;
  }

  update(id: string, patch: Partial<BirthdayInput>): Birthday {
    const items = this.list();
    const item = items.find((b) => b.id === id);
    if (!item) throw new BirthdayNotFoundError();
    const next: Birthday = {
      ...item,
      name: patch.name !== undefined ? patch.name.trim() : item.name,
      month: patch.month ?? item.month,
      day: patch.day ?? item.day,
      year: patch.year !== undefined ? patch.year : item.year,
    };
    BirthdayStore.check(next.name, next.month, next.day, next.year);
    Object.assign(item, next);
    this.save(items);
    return item;
  }

  remove(id: string): void {
    const items = this.list();
    const next = items.filter((b) => b.id !== id);
    if (next.length === items.length) throw new BirthdayNotFoundError();
    this.save(next);
  }
}
