/**
 * Pure helpers for the reminders widget's phone manager
 * (components/config/ReminderManager.tsx): human summaries of a repeat rule
 * and the weekly "starting this week / next week" anchor.
 *
 * Dates are 'YYYY-MM-DD' keys handled with UTC arithmetic, matching the
 * mirror's recurrence code (packages/backend/src/services/reminders.ts):
 * weeks run Sunday to Saturday.
 */

import type { ReminderSchedule } from './api';

export const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const WEEKDAY_LONG = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];
export const MONTH_SHORT = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

const DAY_MS = 86_400_000;
const pad = (n: number) => String(n).padStart(2, '0');

/** Today's date key on this phone. */
export function localDateKey(d: Date = new Date()): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function epochDay(key: string): number {
  const [y, m, d] = key.split('-').map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / DAY_MS);
}

export function addDays(key: string, days: number): string {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

export function weekdayOf(key: string): number {
  return (((epochDay(key) + 4) % 7) + 7) % 7;
}

function weekIndex(key: string): number {
  return Math.floor((epochDay(key) - weekdayOf(key)) / 7);
}

/** Days in a month, using a leap year so Feb 29 can be chosen for yearly reminders. */
export function maxDayOfMonth(month: number): number {
  return new Date(Date.UTC(2024, month, 0)).getUTCDate();
}

export function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
}

/** '08:00' → '8:00 AM', '18:30' → '6:30 PM'. */
export function formatTime12(time: string): string {
  const [h, m] = time.split(':').map(Number);
  const suffix = h < 12 ? 'AM' : 'PM';
  return `${h % 12 === 0 ? 12 : h % 12}:${pad(m)} ${suffix}`;
}

function dayList(weekdays: number[], long: boolean): string {
  const sorted = [...weekdays].sort((a, b) => a - b);
  if (sorted.length === 1) return (long ? WEEKDAY_LONG : WEEKDAY_SHORT)[sorted[0]];
  return sorted.map((d) => WEEKDAY_SHORT[d]).join(', ');
}

/** "Every Thursday", "Every 2 weeks on Mon", "Monthly on the 1st", "Every Mar 14". */
export function describeSchedule(schedule: ReminderSchedule, time?: string | null): string {
  let text: string;
  switch (schedule.type) {
    case 'daily':
      text = 'Daily';
      break;
    case 'weekly': {
      const n = schedule.intervalWeeks;
      if (n > 1) text = `Every ${n} weeks on ${dayList(schedule.weekdays, false)}`;
      else if (schedule.weekdays.length === 7) text = 'Every day';
      else text = `Every ${dayList(schedule.weekdays, true)}`;
      break;
    }
    case 'monthly':
      text = `Monthly on the ${ordinal(schedule.day)}`;
      break;
    case 'yearly':
      text = `Every ${MONTH_SHORT[schedule.month - 1]} ${schedule.day}`;
      break;
  }
  return time ? `${text} · ${formatTime12(time)}` : text;
}

/** "On the day", "1 day before", "3 days before". */
export function describeLead(leadDays: number): string {
  if (leadDays <= 0) return 'On the day';
  return leadDays === 1 ? '1 day before' : `${leadDays} days before`;
}

/**
 * Anchor for an every-N-weeks rule: the first chosen weekday on or after
 * `todayKey`, pushed `weeksLater` weeks out ("next week" = 1).
 */
export function weeklyAnchor(weekdays: number[], todayKey: string, weeksLater: number): string {
  const days = new Set(weekdays);
  for (let i = 0; i < 7; i++) {
    const d = addDays(todayKey, i);
    if (days.has(weekdayOf(d))) return addDays(d, 7 * weeksLater);
  }
  return addDays(todayKey, 7 * weeksLater);
}

/** First date on or after `fromKey` of a weekly rule (same maths as the mirror). */
export function nextWeeklyDate(
  weekdays: number[],
  intervalWeeks: number,
  anchor: string,
  fromKey: string
): string | null {
  if (weekdays.length === 0) return null;
  const n = Math.max(1, intervalWeeks);
  const days = new Set(weekdays);
  const anchorWeek = weekIndex(anchor);
  for (let i = 0; i < 7 * n + 7; i++) {
    const d = addDays(fromKey, i);
    if (!days.has(weekdayOf(d))) continue;
    if ((((weekIndex(d) - anchorWeek) % n) + n) % n === 0) return d;
  }
  return null;
}

/** 'YYYY-MM-DD' → "Thu, Nov 19". */
export function formatDateKey(key: string): string {
  const [, m, d] = key.split('-').map(Number);
  return `${WEEKDAY_SHORT[weekdayOf(key)]}, ${MONTH_SHORT[m - 1]} ${d}`;
}
