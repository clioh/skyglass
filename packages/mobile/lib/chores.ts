/**
 * Pure helpers for the chores widget's phone screens: the manager in the
 * layout editor (components/config/ChoreManager.tsx) and the daily tick list
 * (app/chores.tsx).
 *
 * The mirror decides what "today" is (its timezone, GET /api/chores/today),
 * so nothing here reads the phone's clock.
 */

import type { Chore, ChoresToday, MirrorPerson } from './api';
import { describeSchedule } from './reminders';

/** Same limits as the mirror (packages/backend/src/services/chores.ts). */
export const CHORE_TEXT_MAX = 120;
export const CHORE_LIMIT = 100;

export const ANYONE_LABEL = 'Anyone';

/** Text as it will be saved, or null when it can't be. */
export function cleanChoreText(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > CHORE_TEXT_MAX) return null;
  return trimmed;
}

/** Who a chore is for; an assignee who has left the mirror counts as anyone. */
export function assigneeName(assigneeId: string | null, people: MirrorPerson[]): string {
  if (!assigneeId) return ANYONE_LABEL;
  return people.find((p) => p.id === assigneeId)?.name ?? ANYONE_LABEL;
}

/** The assignee to show in the form: null when the stored person is gone. */
export function knownAssignee(assigneeId: string | null, people: MirrorPerson[]): string | null {
  return assigneeId && people.some((p) => p.id === assigneeId) ? assigneeId : null;
}

/** One-line summary for the manager's list, e.g. "Sam · Every Mon, Thu". */
export function describeChore(chore: Chore, people: MirrorPerson[]): string {
  return `${assigneeName(chore.assigneeId, people)} · ${describeSchedule(chore.schedule)}`;
}

/** Today's list with one chore ticked or unticked (for an optimistic update). */
export function withChoreDone(day: ChoresToday, id: string, done: boolean): ChoresToday {
  return {
    ...day,
    people: day.people.map((group) =>
      group.chores.some((c) => c.id === id)
        ? { ...group, chores: group.chores.map((c) => (c.id === id ? { ...c, done } : c)) }
        : group
    ),
  };
}

/** Whether the mirror refused a tick outright (not due that day, date out of range). */
export function isRejectedTick(status: number | undefined): boolean {
  return status !== undefined && status >= 400 && status < 500;
}

/**
 * Whether the mirror's day has moved on since the list was loaded: `sent` is
 * the list's `today`, `current` the date the mirror answered a tick with
 * (undefined from mirrors that don't report it).
 */
export function dayChanged(sent: string, current: string | undefined): boolean {
  return current !== undefined && current !== sent;
}

/** Whether a chore is ticked in today's list (undefined when it isn't in it). */
export function isChoreDone(day: ChoresToday, id: string): boolean | undefined {
  for (const group of day.people) {
    const chore = group.chores.find((c) => c.id === id);
    if (chore) return chore.done;
  }
  return undefined;
}

/** People with at least one chore today, in the mirror's order, anyone last. */
export function choreGroups(day: ChoresToday): ChoresToday['people'] {
  const groups = day.people.filter((g) => g.chores.length > 0);
  return [...groups.filter((g) => g.userId !== null), ...groups.filter((g) => g.userId === null)];
}

/** Heading for a group: the person's name, or "Anyone" for unassigned chores. */
export function groupTitle(group: ChoresToday['people'][number]): string {
  return group.userId === null ? ANYONE_LABEL : group.name || ANYONE_LABEL;
}

export function choreProgress(day: ChoresToday): { done: number; total: number } {
  let done = 0;
  let total = 0;
  for (const group of day.people) {
    for (const chore of group.chores) {
      total += 1;
      if (chore.done) done += 1;
    }
  }
  return { done, total };
}
