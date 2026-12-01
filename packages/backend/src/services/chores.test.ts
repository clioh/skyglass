import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  ChoreDateError,
  ChoreLimitError,
  ChoreNotFoundError,
  ChoreStore,
  DONE_RETENTION_DAYS,
  MAX_CHORES,
  choresForDay,
  isDueOn,
  pruneDoneDates,
  resolveAssignee,
  type Chore,
} from './chores.js';
import { addDays } from '../calendar/time.js';

// 2026-11-16 is a Monday.
const MON = '2026-11-16';

function chore(over: Partial<Chore> & Pick<Chore, 'id'>): Chore {
  return {
    text: over.id,
    assigneeId: null,
    schedule: { type: 'daily' },
    doneDates: [],
    createdAt: new Date(0).toISOString(),
    ...over,
  };
}

describe('isDueOn', () => {
  it('uses the reminders recurrence', () => {
    const weekly = { schedule: { type: 'weekly', weekdays: [1], intervalWeeks: 1, anchor: MON } };
    expect(isDueOn(weekly as Chore, MON)).toBe(true);
    expect(isDueOn(weekly as Chore, addDays(MON, 1))).toBe(false);
    const biweekly = { schedule: { type: 'weekly', weekdays: [1], intervalWeeks: 2, anchor: MON } };
    expect(isDueOn(biweekly as Chore, addDays(MON, 7))).toBe(false);
    expect(isDueOn(biweekly as Chore, addDays(MON, 14))).toBe(true);
    expect(isDueOn({ schedule: { type: 'monthly', day: 16 } }, MON)).toBe(true);
  });
});

describe('choresForDay', () => {
  const users = [
    { id: 'u-alex', name: 'Alex' },
    { id: 'u-sam', name: 'Sam' },
  ];

  it('groups due chores by person in user order, unassigned last', () => {
    const items = [
      chore({ id: 'c1', text: 'Walk dog', assigneeId: 'u-sam' }),
      chore({ id: 'c2', text: 'Dishes', assigneeId: 'u-sam', doneDates: [MON] }),
      chore({ id: 'c3', text: 'Bins', assigneeId: null }),
      chore({ id: 'c4', text: 'Laundry', assigneeId: 'u-alex', doneDates: [addDays(MON, -1)] }),
      chore({
        id: 'c5',
        text: 'Not today',
        assigneeId: 'u-alex',
        schedule: { type: 'monthly', day: 1 },
      }),
    ];
    expect(choresForDay(items, users, MON)).toEqual({
      today: MON,
      people: [
        { userId: 'u-alex', name: 'Alex', chores: [{ id: 'c4', text: 'Laundry', done: false }] },
        {
          userId: 'u-sam',
          name: 'Sam',
          chores: [
            { id: 'c2', text: 'Dishes', done: true },
            { id: 'c1', text: 'Walk dog', done: false },
          ],
        },
        { userId: null, name: null, chores: [{ id: 'c3', text: 'Bins', done: false }] },
      ],
    });
  });

  it('treats a deleted assignee as unassigned and leaves out people with nothing due', () => {
    const items = [
      chore({ id: 'c1', text: 'Mow', assigneeId: 'u-gone' }),
      chore({ id: 'c2', text: 'Bins' }),
    ];
    expect(choresForDay(items, users, MON).people).toEqual([
      {
        userId: null,
        name: null,
        chores: [
          { id: 'c2', text: 'Bins', done: false },
          { id: 'c1', text: 'Mow', done: false },
        ],
      },
    ]);
    expect(choresForDay([], users, MON)).toEqual({ today: MON, people: [] });
  });

  it('resolveAssignee only clears unknown people', () => {
    const ids = new Set(['u-alex']);
    expect(resolveAssignee(chore({ id: 'a', assigneeId: 'u-alex' }), ids).assigneeId).toBe(
      'u-alex'
    );
    expect(resolveAssignee(chore({ id: 'a', assigneeId: 'u-gone' }), ids).assigneeId).toBeNull();
  });
});

describe('pruneDoneDates', () => {
  it(`keeps today and the ${DONE_RETENTION_DAYS - 1} days before it, deduplicated and sorted`, () => {
    const oldest = addDays(MON, -(DONE_RETENTION_DAYS - 1));
    const tooOld = addDays(MON, -DONE_RETENTION_DAYS);
    const future = addDays(MON, 1);
    expect(pruneDoneDates([MON, tooOld, oldest, MON, future], MON)).toEqual([oldest, MON]);
  });
});

describe('ChoreStore', () => {
  let dir: string;
  let file: string;
  let store: ChoreStore;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skyglass-chores-'));
    file = path.join(dir, 'nested', 'chores.json');
    store = new ChoreStore(file);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('starts empty and survives a missing or corrupt file', () => {
    expect(store.list()).toEqual([]);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{nope');
    expect(store.list()).toEqual([]);
  });

  it('adds, updates and removes, writing atomically', () => {
    const a = store.add({ text: '  Dishes ', schedule: { type: 'daily' } }, MON);
    expect(a).toMatchObject({ text: 'Dishes', assigneeId: null, doneDates: [] });
    expect(fs.readdirSync(path.dirname(file))).toEqual(['chores.json']);
    expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({ items: [a] });

    const b = store.update(a.id, { assigneeId: 'u-sam', text: 'Wash up' }, MON);
    expect(b).toMatchObject({ id: a.id, text: 'Wash up', assigneeId: 'u-sam' });
    expect(store.list()).toEqual([b]);

    store.remove(a.id, MON);
    expect(store.list()).toEqual([]);
    expect(() => store.remove(a.id, MON)).toThrow(ChoreNotFoundError);
    expect(() => store.update(a.id, { text: 'x' }, MON)).toThrow(ChoreNotFoundError);
  });

  it('ticks and unticks one occurrence, idempotently', () => {
    const a = store.add({ text: 'Dishes', schedule: { type: 'daily' } }, MON);
    const yesterday = addDays(MON, -1);
    store.setDone(a.id, MON, true, MON);
    store.setDone(a.id, MON, true, MON);
    expect(store.setDone(a.id, yesterday, true, MON).doneDates).toEqual([yesterday, MON]);
    expect(store.setDone(a.id, MON, false, MON).doneDates).toEqual([yesterday]);
    expect(store.setDone(a.id, MON, false, MON).doneDates).toEqual([yesterday]);
    expect(store.list()[0].doneDates).toEqual([yesterday]);
    expect(() => store.setDone('missing', MON, true, MON)).toThrow(ChoreNotFoundError);
  });

  it('refuses ticks for days the chore is not due, the future, or outside the window', () => {
    const a = store.add(
      {
        text: 'Bins',
        schedule: { type: 'weekly', weekdays: [1], intervalWeeks: 1, anchor: MON },
      },
      MON
    );
    expect(() => store.setDone(a.id, addDays(MON, -1), true, MON)).toThrow(ChoreDateError);
    expect(() => store.setDone(a.id, addDays(MON, 7), true, MON)).toThrow(ChoreDateError);
    expect(() => store.setDone(a.id, addDays(MON, -63), true, MON)).toThrow(ChoreDateError);
    expect(store.setDone(a.id, addDays(MON, -7), true, MON).doneDates).toEqual([addDays(MON, -7)]);
  });

  it('prunes old done dates on every write', () => {
    const old = addDays(MON, -DONE_RETENTION_DAYS);
    const kept = addDays(MON, -3);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        items: [chore({ id: 'c1', doneDates: [old, kept, 'not-a-date', '2026-02-30'] })],
      })
    );
    // Reading drops malformed dates but does not prune by age (no write yet).
    expect(store.list()[0].doneDates).toEqual([old, kept]);
    store.add({ text: 'Other', schedule: { type: 'daily' } }, MON);
    expect(store.list().find((c) => c.id === 'c1')?.doneDates).toEqual([kept]);
  });

  it('drops unusable stored entries', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        items: [
          chore({ id: 'ok' }),
          { id: 'no-schedule', text: 'x' },
          { id: 'blank', text: '  ', schedule: { type: 'daily' } },
          { ...chore({ id: 'bad-assignee' }), assigneeId: 42 },
        ],
      })
    );
    const list = store.list();
    expect(list.map((c) => c.id)).toEqual(['ok', 'bad-assignee']);
    expect(list[1].assigneeId).toBeNull();
  });

  it(`is limited to ${MAX_CHORES} chores`, () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const items = Array.from({ length: MAX_CHORES }, (_, i) => chore({ id: `c${i}` }));
    fs.writeFileSync(file, JSON.stringify({ items }));
    expect(() => store.add({ text: 'More', schedule: { type: 'daily' } }, MON)).toThrow(
      ChoreLimitError
    );
  });
});
