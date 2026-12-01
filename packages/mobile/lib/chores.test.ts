import { describe, it, expect } from 'vitest';
import type { Chore, ChoresToday, MirrorPerson } from './api';
import {
  ANYONE_LABEL,
  CHORE_TEXT_MAX,
  assigneeName,
  choreGroups,
  choreProgress,
  cleanChoreText,
  dayChanged,
  describeChore,
  groupTitle,
  isChoreDone,
  isRejectedTick,
  knownAssignee,
  withChoreDone,
} from './chores';

const person = (id: string, name: string): MirrorPerson => ({
  id,
  name,
  createdAt: '2026-11-01T00:00:00.000Z',
  lastSeen: null,
  joined: true,
  inviteExpiresAt: null,
});

const PEOPLE = [person('u1', 'Sam'), person('u2', 'Alex')];

const DAY: ChoresToday = {
  today: '2026-11-15',
  people: [
    { userId: null, name: null, chores: [{ id: 'c3', text: 'Bins out', done: false }] },
    {
      userId: 'u1',
      name: 'Sam',
      chores: [
        { id: 'c1', text: 'Feed the cat', done: false },
        { id: 'c2', text: 'Dishes', done: true },
      ],
    },
    { userId: 'u2', name: 'Alex', chores: [] },
  ],
};

describe('chore helpers', () => {
  it('cleans and limits the text', () => {
    expect(cleanChoreText('  Dishes ')).toBe('Dishes');
    expect(cleanChoreText('   ')).toBeNull();
    expect(cleanChoreText('x'.repeat(CHORE_TEXT_MAX))).toHaveLength(CHORE_TEXT_MAX);
    expect(cleanChoreText('x'.repeat(CHORE_TEXT_MAX + 1))).toBeNull();
  });

  it('names the assignee, treating a removed person as anyone', () => {
    expect(assigneeName('u1', PEOPLE)).toBe('Sam');
    expect(assigneeName(null, PEOPLE)).toBe(ANYONE_LABEL);
    expect(assigneeName('gone', PEOPLE)).toBe(ANYONE_LABEL);
    expect(knownAssignee('u2', PEOPLE)).toBe('u2');
    expect(knownAssignee('gone', PEOPLE)).toBeNull();
    expect(knownAssignee(null, PEOPLE)).toBeNull();
  });

  it('summarises a chore', () => {
    const chore: Chore = {
      id: 'c1',
      text: 'Feed the cat',
      assigneeId: 'u1',
      schedule: { type: 'weekly', weekdays: [1, 4], intervalWeeks: 1, anchor: '2026-11-15' },
      doneDates: [],
      createdAt: '2026-11-01T00:00:00.000Z',
    };
    expect(describeChore(chore, PEOPLE)).toBe('Sam · Every Mon, Thu');
    expect(describeChore({ ...chore, assigneeId: null, schedule: { type: 'daily' } }, PEOPLE)).toBe(
      'Anyone · Daily'
    );
  });

  it('ticks and unticks one chore without touching the rest', () => {
    const ticked = withChoreDone(DAY, 'c1', true);
    expect(isChoreDone(ticked, 'c1')).toBe(true);
    expect(isChoreDone(ticked, 'c2')).toBe(true);
    expect(isChoreDone(ticked, 'c3')).toBe(false);
    expect(isChoreDone(DAY, 'c1')).toBe(false);
    expect(ticked.today).toBe(DAY.today);
    expect(ticked.people[0]).toBe(DAY.people[0]);

    const unticked = withChoreDone(ticked, 'c2', false);
    expect(isChoreDone(unticked, 'c2')).toBe(false);
    expect(isChoreDone(unticked, 'missing')).toBeUndefined();
  });

  it('groups by person, drops empty groups and puts anyone last', () => {
    const groups = choreGroups(DAY);
    expect(groups.map((g) => g.userId)).toEqual(['u1', null]);
    expect(groups.map(groupTitle)).toEqual(['Sam', ANYONE_LABEL]);
    expect(groupTitle({ userId: 'u9', name: '', chores: [] })).toBe(ANYONE_LABEL);
  });

  it('treats only a 4xx as a refused tick', () => {
    expect(isRejectedTick(400)).toBe(true);
    expect(isRejectedTick(404)).toBe(true);
    expect(isRejectedTick(500)).toBe(false);
    expect(isRejectedTick(undefined)).toBe(false);
  });

  it('notices when the mirror’s day has moved on', () => {
    expect(dayChanged('2026-11-15', '2026-11-16')).toBe(true);
    expect(dayChanged('2026-11-15', '2026-11-15')).toBe(false);
    // An older mirror doesn't send its date.
    expect(dayChanged('2026-11-15', undefined)).toBe(false);
  });

  it('counts progress', () => {
    expect(choreProgress(DAY)).toEqual({ done: 1, total: 3 });
    expect(choreProgress(withChoreDone(withChoreDone(DAY, 'c1', true), 'c3', true))).toEqual({
      done: 3,
      total: 3,
    });
    expect(choreProgress({ today: '2026-11-15', people: [] })).toEqual({ done: 0, total: 0 });
  });
});
