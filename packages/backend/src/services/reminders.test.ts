import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  MAX_REMINDERS,
  ReminderLimitError,
  ReminderNotFoundError,
  ReminderStore,
  daysBetween,
  isDateKey,
  nextOccurrence,
  normalizeSchedule,
  upcomingReminders,
  weekdayOf,
  type Reminder,
  type ReminderSchedule,
} from './reminders.js';

const next = (schedule: ReminderSchedule, from: string) => nextOccurrence({ schedule }, from);

function reminder(over: Partial<Reminder> & { schedule: ReminderSchedule }): Reminder {
  return {
    id: over.id ?? over.text ?? 'r',
    text: over.text ?? 'Reminder',
    time: null,
    leadDays: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

describe('date helpers', () => {
  it('knows weekdays and real dates', () => {
    expect(weekdayOf('1970-01-01')).toBe(4); // Thursday
    expect(weekdayOf('2026-11-15')).toBe(0); // Sunday
    expect(weekdayOf('2026-11-19')).toBe(4);
    expect(isDateKey('2028-02-29')).toBe(true);
    expect(isDateKey('2026-02-29')).toBe(false);
    expect(isDateKey('2026-04-31')).toBe(false);
    expect(isDateKey('2026-1-01')).toBe(false);
    expect(daysBetween('2026-12-30', '2027-01-02')).toBe(3);
  });
});

describe('nextOccurrence', () => {
  it('daily is always today', () => {
    expect(next({ type: 'daily' }, '2026-11-15')).toBe('2026-11-15');
  });

  it('weekly finds the next chosen weekday, today included', () => {
    const thu: ReminderSchedule = {
      type: 'weekly',
      weekdays: [4],
      intervalWeeks: 1,
      anchor: '2020-01-01',
    };
    expect(next(thu, '2026-11-15')).toBe('2026-11-19'); // Sun → Thu
    expect(next(thu, '2026-11-19')).toBe('2026-11-19'); // Thu stays today
    expect(next(thu, '2026-11-20')).toBe('2026-11-26');
    const monFri: ReminderSchedule = { ...thu, weekdays: [1, 5] };
    expect(next(monFri, '2026-11-17')).toBe('2026-11-20'); // Tue → Fri
    expect(next(monFri, '2026-11-21')).toBe('2026-11-23'); // Sat → Mon
  });

  it('every N weeks counts from the anchor week (Sunday-start weeks)', () => {
    // Anchor Wed 2026-11-18 → weeks of Nov 15, Nov 29, Dec 13 ... are "on".
    const fortnightlyMon: ReminderSchedule = {
      type: 'weekly',
      weekdays: [1],
      intervalWeeks: 2,
      anchor: '2026-11-18',
    };
    expect(next(fortnightlyMon, '2026-11-15')).toBe('2026-11-16');
    expect(next(fortnightlyMon, '2026-11-17')).toBe('2026-11-30');
    expect(next(fortnightlyMon, '2026-11-23')).toBe('2026-11-30');
    // Anchor in the future works the same way (weeks before it count too).
    expect(next({ ...fortnightlyMon, anchor: '2026-11-30' }, '2026-11-15')).toBe('2026-11-16');
    expect(next({ ...fortnightlyMon, anchor: '2026-11-23' }, '2026-11-15')).toBe('2026-11-23');

    const everyThirdSat: ReminderSchedule = {
      type: 'weekly',
      weekdays: [6],
      intervalWeeks: 3,
      anchor: '2026-11-21',
    };
    expect(next(everyThirdSat, '2026-11-22')).toBe('2026-12-12');
    expect(next(everyThirdSat, '2026-12-12')).toBe('2026-12-12');
    // Across the year boundary.
    expect(next(everyThirdSat, '2026-12-13')).toBe('2027-01-02');
  });

  it('monthly clamps to the end of short months', () => {
    const on31: ReminderSchedule = { type: 'monthly', day: 31 };
    expect(next(on31, '2026-11-15')).toBe('2026-11-30'); // 30-day month
    expect(next(on31, '2026-12-01')).toBe('2026-12-31');
    expect(next(on31, '2027-02-01')).toBe('2027-02-28');
    expect(next(on31, '2028-02-01')).toBe('2028-02-29');
    expect(next({ type: 'monthly', day: 30 }, '2027-02-15')).toBe('2027-02-28');
    expect(next({ type: 'monthly', day: 1 }, '2026-11-01')).toBe('2026-11-01');
    expect(next({ type: 'monthly', day: 1 }, '2026-11-02')).toBe('2026-12-01');
    // December → January of next year.
    expect(next({ type: 'monthly', day: 5 }, '2026-12-06')).toBe('2027-01-05');
  });

  it('yearly rolls over and puts Feb 29 on Feb 28 outside leap years', () => {
    const piDay: ReminderSchedule = { type: 'yearly', month: 3, day: 14 };
    expect(next(piDay, '2026-11-15')).toBe('2027-03-14');
    expect(next(piDay, '2027-03-14')).toBe('2027-03-14');
    expect(next(piDay, '2026-01-01')).toBe('2026-03-14');
    const leap: ReminderSchedule = { type: 'yearly', month: 2, day: 29 };
    expect(next(leap, '2026-11-15')).toBe('2027-02-28');
    expect(next(leap, '2027-03-01')).toBe('2028-02-29');
    expect(next(leap, '2028-02-29')).toBe('2028-02-29');
    expect(next({ type: 'yearly', month: 1, day: 1 }, '2026-12-31')).toBe('2027-01-01');
  });
});

describe('upcomingReminders', () => {
  it('keeps one entry per reminder within the window, sorted by date, time, text', () => {
    const items = [
      reminder({ id: 'a', text: 'Water plants', schedule: { type: 'daily' }, time: '18:00' }),
      reminder({ id: 'b', text: 'Vitamins', schedule: { type: 'daily' }, time: '08:00' }),
      reminder({ id: 'c', text: 'Bins out', schedule: { type: 'daily' } }),
      reminder({ id: 'd', text: 'Air filter', schedule: { type: 'daily' } }),
      reminder({
        id: 'e',
        text: 'Recycling',
        schedule: { type: 'weekly', weekdays: [4], intervalWeeks: 1, anchor: '2026-11-15' },
        leadDays: 1,
      }),
      reminder({ id: 'f', text: 'Rent', schedule: { type: 'monthly', day: 1 } }),
    ];
    const out = upcomingReminders(items, '2026-11-15', 7);
    expect(out.map((u) => u.id)).toEqual(['d', 'c', 'b', 'a', 'e']);
    expect(out[4]).toEqual({
      id: 'e',
      text: 'Recycling',
      date: '2026-11-19',
      time: null,
      daysUntil: 4,
      leadDays: 1,
    });
    // Rent on Dec 1 is 16 days out.
    expect(upcomingReminders(items, '2026-11-15', 17).at(-1)).toMatchObject({
      id: 'f',
      date: '2026-12-01',
      daysUntil: 16,
    });
    expect(upcomingReminders(items, '2026-11-15', 16).some((u) => u.id === 'f')).toBe(false);
  });

  it('days=1 is just today; window spans the year boundary', () => {
    const items = [
      reminder({ id: 'ny', text: 'New year', schedule: { type: 'yearly', month: 1, day: 1 } }),
      reminder({ id: 'd', text: 'Daily', schedule: { type: 'daily' } }),
    ];
    expect(upcomingReminders(items, '2026-12-30', 1).map((u) => u.id)).toEqual(['d']);
    expect(upcomingReminders(items, '2026-12-30', 3)).toEqual([
      expect.objectContaining({ id: 'd', date: '2026-12-30', daysUntil: 0 }),
      expect.objectContaining({ id: 'ny', date: '2027-01-01', daysUntil: 2 }),
    ]);
  });
});

describe('normalizeSchedule', () => {
  it('accepts valid and rejects broken stored schedules', () => {
    expect(normalizeSchedule({ type: 'daily', extra: 1 })).toEqual({ type: 'daily' });
    expect(
      normalizeSchedule({
        type: 'weekly',
        weekdays: [5, 1],
        intervalWeeks: 2,
        anchor: '2026-11-16',
      })
    ).toEqual({ type: 'weekly', weekdays: [1, 5], intervalWeeks: 2, anchor: '2026-11-16' });
    for (const bad of [
      null,
      'daily',
      { type: 'hourly' },
      { type: 'weekly', weekdays: [], intervalWeeks: 1, anchor: '2026-11-16' },
      { type: 'weekly', weekdays: [7], intervalWeeks: 1, anchor: '2026-11-16' },
      { type: 'weekly', weekdays: [1], intervalWeeks: 9, anchor: '2026-11-16' },
      { type: 'weekly', weekdays: [1], intervalWeeks: 1, anchor: 'soon' },
      { type: 'monthly', day: 0 },
      { type: 'monthly', day: 32 },
      { type: 'yearly', month: 13, day: 1 },
      { type: 'yearly', month: 1, day: 1.5 },
    ]) {
      expect(normalizeSchedule(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe('ReminderStore', () => {
  let dir: string;
  let file: string;
  let store: ReminderStore;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skyglass-reminders-'));
    file = path.join(dir, 'nested', 'reminders.json');
    store = new ReminderStore(file);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('starts empty and does CRUD with an atomic rewrite', () => {
    expect(store.list()).toEqual([]);
    const a = store.add({ text: '  Bins out ', schedule: { type: 'daily' } });
    expect(a).toMatchObject({ text: 'Bins out', time: null, leadDays: 0 });
    expect(a.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(Number.isFinite(Date.parse(a.createdAt))).toBe(true);
    const b = store.add({
      text: 'Meds',
      schedule: { type: 'monthly', day: 3 },
      time: '08:30',
      leadDays: 2,
    });
    expect(store.list().map((r) => r.id)).toEqual([a.id, b.id]);
    expect(JSON.parse(fs.readFileSync(file, 'utf-8')).items).toHaveLength(2);
    expect(fs.readdirSync(path.dirname(file))).toEqual(['reminders.json']); // no tmp left behind

    const updated = store.update(b.id, {
      time: null,
      schedule: { type: 'yearly', month: 6, day: 1 },
    });
    expect(updated).toMatchObject({
      text: 'Meds',
      time: null,
      leadDays: 2,
      createdAt: b.createdAt,
    });
    expect(updated.schedule).toEqual({ type: 'yearly', month: 6, day: 1 });
    expect(store.list()[1]).toEqual(updated);

    store.remove(a.id);
    expect(store.list().map((r) => r.id)).toEqual([b.id]);
    expect(() => store.remove(a.id)).toThrow(ReminderNotFoundError);
    expect(() => store.update('nope', { text: 'x' })).toThrow(ReminderNotFoundError);
  });

  it(`is limited to ${MAX_REMINDERS} reminders`, () => {
    const items = Array.from({ length: MAX_REMINDERS }, (_, i) =>
      reminder({ id: `r${i}`, text: `R${i}`, schedule: { type: 'daily' } })
    );
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ items }));
    expect(store.list()).toHaveLength(MAX_REMINDERS);
    expect(() => store.add({ text: 'One more', schedule: { type: 'daily' } })).toThrow(
      ReminderLimitError
    );
  });

  it('treats a corrupt or odd file as empty and drops invalid entries', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{not json');
    expect(store.list()).toEqual([]);
    fs.writeFileSync(file, JSON.stringify({ items: 'nope' }));
    expect(store.list()).toEqual([]);
    fs.writeFileSync(
      file,
      JSON.stringify([
        { id: 'ok', text: 'Fine', schedule: { type: 'daily' }, time: '7:00', leadDays: 99 },
        { id: 'bad', text: 'Broken', schedule: { type: 'monthly', day: 40 } },
        { id: 'blank', text: '  ', schedule: { type: 'daily' } },
        42,
      ])
    );
    expect(store.list()).toEqual([
      {
        id: 'ok',
        text: 'Fine',
        schedule: { type: 'daily' },
        time: null,
        leadDays: 0,
        createdAt: new Date(0).toISOString(),
      },
    ]);
    // A write after a corrupt read starts a fresh, valid file.
    fs.writeFileSync(file, '{not json');
    store.add({ text: 'New', schedule: { type: 'daily' } });
    expect(store.list().map((r) => r.text)).toEqual(['New']);
  });
});
