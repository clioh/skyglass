import { describe, it, expect } from 'vitest';
import {
  describeLead,
  describeSchedule,
  formatDateKey,
  formatTime12,
  maxDayOfMonth,
  nextWeeklyDate,
  ordinal,
  weeklyAnchor,
} from './reminders';

describe('reminder helpers', () => {
  it('summarises each repeat rule', () => {
    expect(describeSchedule({ type: 'daily' }, '08:00')).toBe('Daily · 8:00 AM');
    expect(
      describeSchedule({ type: 'weekly', weekdays: [4], intervalWeeks: 1, anchor: '2026-11-15' })
    ).toBe('Every Thursday');
    expect(
      describeSchedule({ type: 'weekly', weekdays: [4, 1], intervalWeeks: 1, anchor: '2026-11-15' })
    ).toBe('Every Mon, Thu');
    expect(
      describeSchedule({
        type: 'weekly',
        weekdays: [0, 1, 2, 3, 4, 5, 6],
        intervalWeeks: 1,
        anchor: '2026-11-15',
      })
    ).toBe('Every day');
    expect(
      describeSchedule({ type: 'weekly', weekdays: [1], intervalWeeks: 2, anchor: '2026-11-16' })
    ).toBe('Every 2 weeks on Mon');
    expect(describeSchedule({ type: 'monthly', day: 1 })).toBe('Monthly on the 1st');
    expect(describeSchedule({ type: 'monthly', day: 22 }, '18:30')).toBe(
      'Monthly on the 22nd · 6:30 PM'
    );
    expect(describeSchedule({ type: 'yearly', month: 3, day: 14 })).toBe('Every Mar 14');
  });

  it('formats small pieces', () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 23, 31].map(ordinal)).toEqual([
      '1st',
      '2nd',
      '3rd',
      '4th',
      '11th',
      '12th',
      '13th',
      '21st',
      '23rd',
      '31st',
    ]);
    expect(formatTime12('00:05')).toBe('12:05 AM');
    expect(formatTime12('12:00')).toBe('12:00 PM');
    expect(describeLead(0)).toBe('On the day');
    expect(describeLead(1)).toBe('1 day before');
    expect(describeLead(3)).toBe('3 days before');
    expect(maxDayOfMonth(2)).toBe(29);
    expect(maxDayOfMonth(4)).toBe(30);
    expect(formatDateKey('2026-11-19')).toBe('Thu, Nov 19');
  });

  it('anchors every-N-weeks rules on the upcoming chosen weekday', () => {
    // Sunday 2026-11-15.
    expect(weeklyAnchor([1], '2026-11-15', 0)).toBe('2026-11-16');
    expect(weeklyAnchor([1], '2026-11-15', 1)).toBe('2026-11-23');
    expect(weeklyAnchor([0], '2026-11-15', 0)).toBe('2026-11-15'); // today counts
    expect(nextWeeklyDate([1], 2, weeklyAnchor([1], '2026-11-15', 1), '2026-11-15')).toBe(
      '2026-11-23'
    );
    expect(nextWeeklyDate([1, 4], 2, '2026-11-16', '2026-11-20')).toBe('2026-11-30');
    expect(nextWeeklyDate([], 2, '2026-11-16', '2026-11-20')).toBeNull();
  });
});
