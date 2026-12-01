/**
 * Meal plan (data/meal-plan.json):
 * `{ days: { 'YYYY-MM-DD': { breakfast?, lunch?, dinner? } } }`.
 * Small JSON file, rewritten atomically on every change.
 *
 * Every write drops days more than KEEP_PAST_DAYS before today and days with
 * no meals left, then keeps at most MAX_DAYS: the ones nearest today (a write
 * for a day beyond them is refused with MealPlanFullError). The caller
 * decides what "today" is (the mirror's timezone, see routes/meal-plan.ts).
 */

import fs from 'fs';
import path from 'path';
import { addDays } from '../calendar/time.js';
import { isDateKey } from './reminders.js';

export const MAX_MEAL_TEXT = 80;
export const MAX_DAYS = 60;
export const KEEP_PAST_DAYS = 7;
export const MEALS = ['breakfast', 'lunch', 'dinner'] as const;

export type Meal = (typeof MEALS)[number];
export type DayMeals = Partial<Record<Meal, string>>;

/** One day as the API returns it: unset meals are null. */
export interface MealDay {
  date: string;
  breakfast: string | null;
  lunch: string | null;
  dinner: string | null;
}

export class MealDateTooOldError extends Error {
  constructor() {
    super(`Days more than ${KEEP_PAST_DAYS} days in the past are not kept`);
    this.name = 'MealDateTooOldError';
  }
}

export class MealPlanFullError extends Error {
  constructor() {
    super(`The meal plan holds ${MAX_DAYS} days; that date is too far ahead`);
    this.name = 'MealPlanFullError';
  }
}

function normalizeDay(v: unknown): DayMeals {
  const out: DayMeals = {};
  if (!v || typeof v !== 'object') return out;
  const d = v as Record<string, unknown>;
  for (const meal of MEALS) {
    const text = d[meal];
    if (typeof text === 'string' && text.trim()) out[meal] = text.trim().slice(0, MAX_MEAL_TEXT);
  }
  return out;
}

const isEmpty = (d: DayMeals) => MEALS.every((m) => d[m] === undefined);

/** Drop old and empty days, then keep the MAX_DAYS nearest today (far-future days go first). */
export function pruneDays(
  days: Record<string, DayMeals>,
  todayKey: string
): Record<string, DayMeals> {
  const cutoff = addDays(todayKey, -KEEP_PAST_DAYS);
  const keys = Object.keys(days)
    .filter((k) => isDateKey(k) && k >= cutoff && !isEmpty(days[k]))
    .sort()
    .slice(0, MAX_DAYS);
  return Object.fromEntries(keys.map((k) => [k, days[k]]));
}

export class MealPlanStore {
  constructor(private readonly filePath: string) {}

  /** Every stored day, keyed by date. */
  all(): Record<string, DayMeals> {
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf-8')) as { days?: unknown };
      const days = raw?.days;
      if (!days || typeof days !== 'object' || Array.isArray(days)) return {};
      const out: Record<string, DayMeals> = {};
      for (const [k, v] of Object.entries(days)) {
        if (!isDateKey(k)) continue;
        const day = normalizeDay(v);
        if (!isEmpty(day)) out[k] = day;
      }
      return out;
    } catch {
      return {};
    }
  }

  /** `count` consecutive days starting at `from`, unset meals as null. */
  range(from: string, count: number): MealDay[] {
    const days = this.all();
    return Array.from({ length: count }, (_, i) => toMealDay(addDays(from, i), days));
  }

  private save(days: Record<string, DayMeals>): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ days }, null, 2));
    fs.renameSync(tmp, this.filePath);
  }

  /**
   * Set any subset of one day's meals; an empty string clears that meal.
   * Returns the day as stored.
   */
  setDay(date: string, patch: DayMeals, todayKey: string): MealDay {
    if (date < addDays(todayKey, -KEEP_PAST_DAYS)) throw new MealDateTooOldError();
    const days = this.all();
    const day: DayMeals = { ...days[date] };
    for (const meal of MEALS) {
      const text = patch[meal];
      if (text === undefined) continue;
      const clean = text.trim().slice(0, MAX_MEAL_TEXT);
      if (clean) day[meal] = clean;
      else delete day[meal];
    }
    days[date] = day;
    const pruned = pruneDays(days, todayKey);
    // Never accept a write only to prune it: the nearest MAX_DAYS win.
    if (Object.keys(day).length > 0 && !(date in pruned)) throw new MealPlanFullError();
    this.save(pruned);
    return toMealDay(date, pruned);
  }
}

function toMealDay(date: string, days: Record<string, DayMeals>): MealDay {
  const d = days[date] ?? {};
  return {
    date,
    breakfast: d.breakfast ?? null,
    lunch: d.lunch ?? null,
    dinner: d.dinner ?? null,
  };
}
