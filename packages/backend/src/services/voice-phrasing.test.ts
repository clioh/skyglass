import { describe, it, expect } from 'vitest';
import {
  metarObservedAt,
  sayAge,
  sayAltimeter,
  sayCeiling,
  sayClockTime,
  sayDate,
  sayDigits,
  sayFlightRules,
  sayList,
  sayNumber,
  sayOrdinal,
  sayTempDew,
  sayVisibility,
  sayWind,
  speakable,
} from './voice-phrasing.js';

describe('numbers', () => {
  it.each([
    [0, 'zero'],
    [7, 'seven'],
    [15, 'fifteen'],
    [42, 'forty two'],
    [100, 'one hundred'],
    [120, 'one hundred twenty'],
    [3500, 'three thousand five hundred'],
    [10000, 'ten thousand'],
    [-4, 'minus four'],
    [2.6, 'three'],
  ])('sayNumber(%s) = %s', (n, words) => {
    expect(sayNumber(n)).toBe(words);
  });

  it('spells digits aviation style', () => {
    expect(sayDigits('270')).toBe('two seven zero');
    expect(sayDigits('29.92')).toBe('two niner niner two');
  });

  it.each([
    [1, 'first'],
    [2, 'second'],
    [3, 'third'],
    [12, 'twelfth'],
    [15, 'fifteenth'],
    [20, 'twentieth'],
    [22, 'twenty second'],
    [31, 'thirty first'],
  ])('sayOrdinal(%s) = %s', (n, words) => {
    expect(sayOrdinal(n)).toBe(words);
  });

  it('joins lists for the ear', () => {
    expect(sayList([])).toBe('');
    expect(sayList(['a'])).toBe('a');
    expect(sayList(['a', 'b'])).toBe('a and b');
    expect(sayList(['a', 'b', 'c'])).toBe('a, b and c');
  });
});

describe('aviation phrasing', () => {
  it('flight rules', () => {
    expect(sayFlightRules('VFR')).toBe('V F R');
    expect(sayFlightRules('MVFR')).toBe('marginal V F R');
    expect(sayFlightRules('IFR')).toBe('I F R');
    expect(sayFlightRules('LIFR')).toBe('low I F R');
  });

  it('wind', () => {
    expect(sayWind({ direction: 270, speed: 12, gust: null })).toBe(
      'wind two seven zero at one two knots'
    );
    expect(sayWind({ direction: 50, speed: 8, gust: 18 })).toBe(
      'wind zero five zero at eight knots, gusting one eight'
    );
    expect(sayWind({ direction: null, speed: 3, gust: null })).toBe('wind variable at three knots');
    expect(sayWind({ direction: 0, speed: 0, gust: null })).toBe('wind calm');
    expect(sayWind(null)).toBe('wind not reported');
  });

  it('visibility', () => {
    expect(sayVisibility(10)).toBe('visibility ten miles or more');
    expect(sayVisibility(3)).toBe('visibility three miles');
    expect(sayVisibility(1)).toBe('visibility one mile');
    expect(sayVisibility(0.5)).toBe('visibility one half of a mile');
    expect(sayVisibility(1.5)).toBe('visibility one and a half miles');
    expect(sayVisibility(null)).toBe('visibility not reported');
  });

  it('ceiling', () => {
    expect(
      sayCeiling(3500, [
        { coverage: 'FEW', altitude: 1200 },
        { coverage: 'BKN', altitude: 3500 },
      ])
    ).toBe('ceiling broken at three thousand five hundred feet');
    expect(sayCeiling(800, [{ coverage: 'OVC', altitude: 800 }])).toBe(
      'ceiling overcast at eight hundred feet'
    );
    expect(sayCeiling(null)).toBe('no ceiling');
  });

  it('altimeter and temperature', () => {
    expect(sayAltimeter(29.92)).toBe('altimeter two niner niner two');
    expect(sayAltimeter(30.1)).toBe('altimeter three zero one zero');
    expect(sayTempDew(17, -1)).toBe('temperature seventeen, dew point minus one degrees Celsius');
  });

  it('observation time and age', () => {
    const now = Date.UTC(2026, 10, 15, 20, 10);
    expect(metarObservedAt('151951Z', now)).toBe(Date.UTC(2026, 10, 15, 19, 51));
    // Yesterday's day-of-month late in the day.
    expect(metarObservedAt('142351Z', now)).toBe(Date.UTC(2026, 10, 14, 23, 51));
    // Month rollover: on the 1st, a METAR from the 30th is last month's.
    expect(metarObservedAt('302351Z', Date.UTC(2026, 11, 1, 0, 10))).toBe(
      Date.UTC(2026, 10, 30, 23, 51)
    );
    expect(metarObservedAt('garbage', now)).toBeNull();
    expect(sayAge(60_000)).toBe('observed just now');
    expect(sayAge(19 * 60_000)).toBe('observed nineteen minutes ago');
    expect(sayAge(3 * 3600_000)).toBe('observed three hours ago');
  });
});

describe('time and date', () => {
  const tz = 'America/New_York';
  it('clock time', () => {
    expect(sayClockTime(Date.UTC(2026, 10, 15, 12, 45), tz)).toBe(
      'seven forty five in the morning'
    );
    expect(sayClockTime(Date.UTC(2026, 10, 15, 17, 0), tz)).toBe('noon');
    expect(sayClockTime(Date.UTC(2026, 10, 15, 5, 0), tz)).toBe('midnight');
    expect(sayClockTime(Date.UTC(2026, 10, 15, 19, 5), tz)).toBe('two oh five in the afternoon');
    expect(sayClockTime(Date.UTC(2026, 10, 15, 23, 0), tz)).toBe("six o'clock in the evening");
  });

  it('date', () => {
    expect(sayDate(Date.UTC(2026, 10, 15, 15, 0), tz)).toBe('Sunday, November fifteenth');
  });
});

describe('speakable', () => {
  it('turns symbols into words and drops the rest', () => {
    expect(speakable('Milk & eggs')).toBe('Milk and eggs');
    expect(speakable('Call Bob @ 5')).toBe('Call Bob at 5');
    expect(speakable('Pay rent!!! 💸 <b>now</b>')).toBe('Pay rent!!! b now b');
    expect(speakable('a'.repeat(50) + ' ' + 'b'.repeat(100), 80)).toBe('a'.repeat(50));
  });
});
