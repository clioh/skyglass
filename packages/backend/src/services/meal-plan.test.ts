import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  MealPlanStore,
  MealDateTooOldError,
  MealPlanFullError,
  MAX_DAYS,
  pruneDays,
} from './meal-plan.js';
import { addDays } from '../calendar/time.js';

const TODAY = '2026-11-15';

describe('MealPlanStore', () => {
  let dir: string;
  let file: string;
  let store: MealPlanStore;

  const readRaw = () =>
    JSON.parse(fs.readFileSync(file, 'utf-8')) as { days: Record<string, unknown> };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skyglass-meals-'));
    file = path.join(dir, 'nested', 'meal-plan.json');
    store = new MealPlanStore(file);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('starts empty when the file is missing or corrupt', () => {
    expect(store.all()).toEqual({});
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{not json');
    expect(store.all()).toEqual({});
    fs.writeFileSync(file, JSON.stringify({ days: [] }));
    expect(store.all()).toEqual({});
  });

  it('sets, merges and clears meals, returning the stored day', () => {
    expect(store.setDay(TODAY, { dinner: '  Tacos  ' }, TODAY)).toEqual({
      date: TODAY,
      breakfast: null,
      lunch: null,
      dinner: 'Tacos',
    });
    expect(store.setDay(TODAY, { breakfast: 'Oats', lunch: 'Soup' }, TODAY)).toEqual({
      date: TODAY,
      breakfast: 'Oats',
      lunch: 'Soup',
      dinner: 'Tacos',
    });
    expect(readRaw().days).toEqual({
      [TODAY]: { breakfast: 'Oats', lunch: 'Soup', dinner: 'Tacos' },
    });

    // An empty (or blank) string clears one meal, others stay.
    expect(store.setDay(TODAY, { lunch: '', dinner: '   ' }, TODAY)).toEqual({
      date: TODAY,
      breakfast: 'Oats',
      lunch: null,
      dinner: null,
    });
    // Clearing the last meal drops the day from the file.
    store.setDay(TODAY, { breakfast: '' }, TODAY);
    expect(readRaw().days).toEqual({});
  });

  it('returns a consecutive range with unset meals as null', () => {
    store.setDay(addDays(TODAY, 1), { dinner: 'Pasta' }, TODAY);
    expect(store.range(TODAY, 3)).toEqual([
      { date: TODAY, breakfast: null, lunch: null, dinner: null },
      { date: '2026-11-16', breakfast: null, lunch: null, dinner: 'Pasta' },
      { date: '2026-11-17', breakfast: null, lunch: null, dinner: null },
    ]);
  });

  it('drops days more than 7 days old on write and refuses to write them', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        days: {
          [addDays(TODAY, -8)]: { dinner: 'Old' },
          [addDays(TODAY, -7)]: { dinner: 'Week ago' },
          '2026-02-30': { dinner: 'Not a date' },
          [addDays(TODAY, 2)]: { dinner: 42, lunch: 'Kept' },
        },
      })
    );
    // Reading keeps what is there (pruning happens on write).
    expect(Object.keys(store.all()).sort()).toEqual([
      addDays(TODAY, -8),
      addDays(TODAY, -7),
      addDays(TODAY, 2),
    ]);
    store.setDay(TODAY, { dinner: 'Now' }, TODAY);
    expect(readRaw().days).toEqual({
      [addDays(TODAY, -7)]: { dinner: 'Week ago' },
      [TODAY]: { dinner: 'Now' },
      [addDays(TODAY, 2)]: { lunch: 'Kept' },
    });
    expect(() => store.setDay(addDays(TODAY, -8), { dinner: 'x' }, TODAY)).toThrow(
      MealDateTooOldError
    );
    expect(store.setDay(addDays(TODAY, -7), { lunch: 'ok' }, TODAY).lunch).toBe('ok');
  });

  it('keeps at most 60 days, the ones nearest today', () => {
    for (let i = 0; i < MAX_DAYS; i++) store.setDay(addDays(TODAY, i), { dinner: `D${i}` }, TODAY);
    expect(() => store.setDay(addDays(TODAY, MAX_DAYS), { dinner: 'late' }, TODAY)).toThrow(
      MealPlanFullError
    );
    const keys = Object.keys(readRaw().days).sort();
    expect(keys).toHaveLength(MAX_DAYS);
    expect(keys[0]).toBe(TODAY);
    expect(keys.at(-1)).toBe(addDays(TODAY, MAX_DAYS - 1));
  });

  it('pruneDays ignores invalid keys and empty days', () => {
    expect(
      pruneDays({ nope: { dinner: 'x' }, [TODAY]: {}, [addDays(TODAY, 1)]: { lunch: 'y' } }, TODAY)
    ).toEqual({ [addDays(TODAY, 1)]: { lunch: 'y' } });
  });
});
