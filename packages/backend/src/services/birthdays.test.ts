import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { ScheduleEvent } from '../calendar/types.js';
import {
  ageOn,
  birthdayDateProblem,
  BirthdayLimitError,
  BirthdayNotFoundError,
  BirthdayStore,
  BirthdayValidationError,
  calendarBirthdays,
  daysBetweenDates,
  manualUpcoming,
  MAX_BIRTHDAYS,
  mergeBirthdays,
  nextOccurrence,
  normalizeName,
  parseBirthdayTitle,
  type Birthday,
} from './birthdays.js';

describe('nextOccurrence', () => {
  it('returns today when the birthday is today', () => {
    expect(nextOccurrence(3, 14, '2026-03-14')).toBe('2026-03-14');
  });

  it('stays in this year when still ahead, rolls over when passed', () => {
    expect(nextOccurrence(12, 25, '2026-11-15')).toBe('2026-12-25');
    expect(nextOccurrence(1, 2, '2026-11-15')).toBe('2027-01-02');
    expect(nextOccurrence(11, 14, '2026-11-15')).toBe('2027-11-14');
    expect(nextOccurrence(1, 1, '2026-12-31')).toBe('2027-01-01');
  });

  it('puts Feb 29 on Feb 28 in non-leap years', () => {
    expect(nextOccurrence(2, 29, '2026-02-01')).toBe('2026-02-28');
    expect(nextOccurrence(2, 29, '2026-02-28')).toBe('2026-02-28');
    expect(nextOccurrence(2, 29, '2027-03-01')).toBe('2028-02-29');
    expect(nextOccurrence(2, 29, '2028-02-29')).toBe('2028-02-29');
    expect(nextOccurrence(2, 29, '2028-03-01')).toBe('2029-02-28');
  });
});

describe('date helpers', () => {
  it('counts days across month and year ends', () => {
    expect(daysBetweenDates('2026-11-15', '2026-11-15')).toBe(0);
    expect(daysBetweenDates('2026-12-31', '2027-01-01')).toBe(1);
    expect(daysBetweenDates('2028-02-28', '2028-03-01')).toBe(2);
  });

  it('computes the age turned on a date', () => {
    expect(ageOn(1992, '2026-03-14')).toBe(34);
    expect(ageOn(null, '2026-03-14')).toBeNull();
    expect(ageOn(2027, '2026-03-14')).toBeNull();
  });

  it('validates month/day/year combinations', () => {
    expect(birthdayDateProblem(2, 29, null)).toBeNull();
    expect(birthdayDateProblem(2, 29, 2000)).toBeNull();
    expect(birthdayDateProblem(2, 29, 1999)).toMatch(/leap/);
    expect(birthdayDateProblem(2, 30, null)).toMatch(/day/);
    expect(birthdayDateProblem(4, 31, null)).toMatch(/day/);
    expect(birthdayDateProblem(13, 1, null)).toMatch(/Month/);
    expect(birthdayDateProblem(1, 1, 1899)).toMatch(/Year/);
    expect(birthdayDateProblem(1, 1, new Date().getUTCFullYear() + 1)).toMatch(/Year/);
  });
});

describe('parseBirthdayTitle', () => {
  const cases: Array<[string, string, number | null, boolean]> = [
    ["Sam Smith's birthday", 'Sam Smith', null, true],
    ['Sam Smith’s Birthday', 'Sam Smith', null, true],
    ['Sam Smith’s 30th Birthday', 'Sam Smith', 30, true],
    ["Ana's 1st birthday!", 'Ana', 1, true],
    ["James' birthday", 'James', null, true],
    ["Sam's Bday", 'Sam', null, true],
    ["Sam's b-day 🎂", 'Sam', null, true],
    ['Birthday: Sam', 'Sam', null, true],
    ['Bday - Sam Lee', 'Sam Lee', null, true],
    ['Birthday of Sam', 'Sam', null, true],
    ['Happy birthday, Sam!', 'Sam', null, true],
    ['Happy Birthday Sam', 'Sam', null, true],
    ['Sam Smith birthday', 'Sam Smith', null, true],
    ['Birthday', 'Birthday', null, true],
    ['Dentist', 'Dentist', null, false],
    ['Geburtstag von Sam', 'Geburtstag von Sam', null, false],
  ];
  it.each(cases)('%s', (title, name, age, isBirthday) => {
    expect(parseBirthdayTitle(title)).toEqual({ name, age, isBirthday });
  });
});

const TODAY = '2026-11-15';

function allDay(over: Partial<ScheduleEvent>): ScheduleEvent {
  return {
    id: 'acct:1',
    source: 'google',
    accountId: 'acct',
    calendarId: 'cal',
    calendarName: 'Personal',
    color: null,
    title: 'Event',
    location: null,
    startTime: '2026-11-20T00:00:00.000Z',
    endTime: '2026-11-21T00:00:00.000Z',
    allDay: true,
    startDate: '2026-11-20',
    endDate: '2026-11-21',
    isFlightDuty: false,
    ...over,
  };
}

describe('calendarBirthdays', () => {
  it('keeps birthday titles and anything in a birthday calendar', () => {
    const events = [
      allDay({ id: 'a', title: "Sam Smith's 30th Birthday" }),
      allDay({ id: 'b', title: 'Alex Kim', calendarName: 'Birthdays' }),
      allDay({ id: 'c', title: 'Holiday' }),
      allDay({ id: 'd', title: "Jo's birthday", allDay: false, startDate: null }),
    ];
    expect(calendarBirthdays(events, TODAY, 30)).toEqual([
      { id: 'a', name: 'Sam Smith', date: '2026-11-20', daysUntil: 5, age: 30, source: 'calendar' },
      {
        id: 'b',
        name: 'Alex Kim',
        date: '2026-11-20',
        daysUntil: 5,
        age: null,
        source: 'calendar',
      },
    ]);
  });

  it('drops past and out-of-window occurrences', () => {
    const events = [
      allDay({ id: 'past', title: "Sam's birthday", startDate: '2026-11-14' }),
      allDay({ id: 'today', title: "Sam's birthday", startDate: '2026-11-15' }),
      allDay({ id: 'far', title: "Sam's birthday", startDate: '2026-12-20' }),
    ];
    expect(calendarBirthdays(events, TODAY, 30).map((b) => b.id)).toEqual(['today']);
  });
});

describe('merge and de-duplication', () => {
  const manual: Birthday[] = [
    { id: 'm1', name: 'Sam Smith', month: 11, day: 20, year: 1990, createdAt: '' },
    { id: 'm2', name: 'Zoe', month: 11, day: 15, year: null, createdAt: '' },
    { id: 'm3', name: 'Far Away', month: 6, day: 1, year: null, createdAt: '' },
  ];

  it('normalises names', () => {
    expect(normalizeName('  José   O’Brien ')).toBe('jose o brien');
  });

  it('prefers manual entries and sorts by days then name', () => {
    const upcoming = manualUpcoming(manual, TODAY, 30);
    expect(upcoming.map((b) => b.id)).toEqual(['m1', 'm2']);
    const cal = calendarBirthdays(
      [
        allDay({ id: 'c1', title: 'sam smith’s birthday' }),
        allDay({ id: 'c2', title: "Ann's birthday" }),
        allDay({ id: 'c3', title: "Ann's birthday", calendarId: 'other' }),
        allDay({ id: 'c4', title: "Sam Smith's birthday", startDate: '2026-11-21' }),
      ],
      TODAY,
      30
    );
    const merged = mergeBirthdays(upcoming, cal);
    expect(merged.map((b) => [b.id, b.daysUntil])).toEqual([
      ['m2', 0],
      ['c2', 5],
      ['m1', 5],
      ['c4', 6],
    ]);
    expect(merged.find((b) => b.id === 'm1')).toMatchObject({ age: 36, source: 'manual' });
  });
});

describe('BirthdayStore', () => {
  let dir: string;
  let file: string;
  let store: BirthdayStore;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skyglass-birthdays-'));
    file = path.join(dir, 'nested', 'birthdays.json');
    store = new BirthdayStore(file);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('starts empty when the file is missing or corrupt, and skips bad rows', () => {
    expect(store.list()).toEqual([]);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{not json');
    expect(store.list()).toEqual([]);
    fs.writeFileSync(
      file,
      JSON.stringify({
        items: [
          { id: 'ok', name: 'Sam', month: 3, day: 14 },
          { id: 'bad', name: 'Bad', month: 2, day: 30 },
          { id: 'worse', name: 3 },
        ],
      })
    );
    expect(store.list()).toEqual([
      {
        id: 'ok',
        name: 'Sam',
        month: 3,
        day: 14,
        year: null,
        createdAt: new Date(0).toISOString(),
      },
    ]);
  });

  it('creates, updates and deletes', () => {
    const a = store.add({ name: '  Sam  ', month: 3, day: 14, year: 1992 });
    expect(a).toMatchObject({ name: 'Sam', month: 3, day: 14, year: 1992 });
    expect(a.id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    const b = store.add({ name: 'Leap', month: 2, day: 29 });
    expect(b.year).toBeNull();

    expect(store.update(a.id, { year: null }).year).toBeNull();
    expect(store.update(a.id, { name: 'Sam Lee', day: 15 })).toMatchObject({
      name: 'Sam Lee',
      day: 15,
    });
    expect(new BirthdayStore(file).list().map((x) => x.name)).toEqual(['Sam Lee', 'Leap']);

    store.remove(b.id);
    expect(store.list().map((x) => x.id)).toEqual([a.id]);
    expect(() => store.remove(b.id)).toThrow(BirthdayNotFoundError);
    expect(() => store.update('nope', { day: 1 })).toThrow(BirthdayNotFoundError);
  });

  it('validates the combined date on update', () => {
    const a = store.add({ name: 'Sam', month: 1, day: 31 });
    expect(() => store.update(a.id, { month: 2 })).toThrow(BirthdayValidationError);
    const leap = store.add({ name: 'Leap', month: 2, day: 29 });
    expect(() => store.update(leap.id, { year: 1999 })).toThrow(BirthdayValidationError);
    expect(() => store.add({ name: ' ', month: 1, day: 1 })).toThrow(BirthdayValidationError);
    expect(() => store.add({ name: 'x'.repeat(81), month: 1, day: 1 })).toThrow(
      BirthdayValidationError
    );
  });

  it(`stops at ${MAX_BIRTHDAYS}`, () => {
    const items = Array.from({ length: MAX_BIRTHDAYS }, (_, i) => ({
      id: `id-${i}`,
      name: `P${i}`,
      month: 1,
      day: 1,
      year: null,
      createdAt: '',
    }));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ items }));
    expect(() => store.add({ name: 'One more', month: 1, day: 1 })).toThrow(BirthdayLimitError);
  });
});
