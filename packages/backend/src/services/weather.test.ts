import { describe, it, expect } from 'vitest';
import {
  describeWeatherCode,
  mapCurrent,
  mapForecast,
  mapHourly,
  nextPrecipitation,
  sliceHourly,
  weatherKey,
  WEATHER_CODES,
} from './weather.js';

describe('weatherCode mapping', () => {
  it('maps WMO codes to descriptions', () => {
    expect(describeWeatherCode(0)).toBe('Clear sky');
    expect(describeWeatherCode(3)).toBe('Overcast');
    expect(describeWeatherCode(45)).toBe('Fog');
    expect(describeWeatherCode(65)).toBe('Heavy rain');
    expect(describeWeatherCode(75)).toBe('Heavy snow');
    expect(describeWeatherCode(95)).toBe('Thunderstorm');
    expect(describeWeatherCode(99)).toBe('Thunderstorm with heavy hail');
  });

  it('returns Unknown for unmapped or missing codes', () => {
    expect(describeWeatherCode(42)).toBe('Unknown');
    expect(describeWeatherCode(null)).toBe('Unknown');
    expect(describeWeatherCode(Number.NaN)).toBe('Unknown');
  });

  it('covers every documented WMO code', () => {
    const documented = [
      0, 1, 2, 3, 45, 48, 51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 71, 73, 75, 77, 80, 81, 82, 85,
      86, 95, 96, 99,
    ];
    expect(
      Object.keys(WEATHER_CODES)
        .map(Number)
        .sort((a, b) => a - b)
    ).toEqual(documented);
  });
});

describe('Open-Meteo mapping', () => {
  it('maps current conditions', () => {
    const out = mapCurrent(
      {
        current: {
          temperature_2m: 57.34,
          apparent_temperature: 55.01,
          relative_humidity_2m: 81,
          wind_speed_10m: 9.6,
          wind_direction_10m: 214,
          wind_gusts_10m: null,
          weather_code: 2,
          is_day: 0,
        },
      },
      'imperial',
      '2026-10-15T09:00:00.000Z'
    );
    expect(out).toEqual({
      temperature: 57.3,
      apparentTemperature: 55,
      humidity: 81,
      windSpeed: 10,
      windDirection: 214,
      windGust: null,
      weatherCode: 2,
      description: 'Partly cloudy',
      isDay: false,
      units: 'imperial',
      fetchedAt: '2026-10-15T09:00:00.000Z',
    });
  });

  it('throws when current data is missing', () => {
    expect(() => mapCurrent({}, 'metric', 'x')).toThrow();
  });

  it('maps daily forecast and limits days', () => {
    const out = mapForecast(
      {
        daily: {
          time: ['2026-10-15', '2026-10-16', '2026-10-17'],
          weather_code: [61, 3, 0],
          temperature_2m_max: [18.4, 16.6, 20],
          temperature_2m_min: [10.1, 9.5, 11],
          precipitation_probability_max: [80, null, 5],
        },
      },
      'metric',
      2,
      'now'
    );
    expect(out.days).toEqual([
      {
        date: '2026-10-15',
        high: 18,
        low: 10,
        weatherCode: 61,
        description: 'Slight rain',
        precipitationProbability: 80,
      },
      {
        date: '2026-10-16',
        high: 17,
        low: 10,
        weatherCode: 3,
        description: 'Overcast',
        precipitationProbability: null,
      },
    ]);
  });

  it('keys the cache on 2dp coordinates and units', () => {
    expect(weatherKey(40.64131, -73.77812, 'imperial')).toBe('40.64,-73.78|imperial');
    expect(weatherKey(40.641, -73.778, 'metric')).not.toBe(weatherKey(40.641, -73.778, 'imperial'));
  });
});

// 2026-11-15T19:00:00Z, the start of an hour.
const T0 = 1794769200;
const MIN = 60;

function hourlyBody(minutely?: number[]) {
  return {
    timezone: 'America/New_York',
    hourly: {
      time: [T0, T0 + 3600, T0 + 7200, T0 + 10800],
      temperature_2m: [49.84, 49.2, null, 47.1],
      apparent_temperature: [41.3, null, 39, 38.4],
      precipitation_probability: [0, 20, 30, null],
      precipitation: [0, 0.4, 0, 0],
      weather_code: [1, 61, 3, 0],
      is_day: [1, 1, 0, 0],
      wind_speed_10m: [17.1, 19.6, 18, 17.4],
    },
    ...(minutely
      ? {
          minutely_15: {
            time: minutely.map((_, i) => T0 + i * 15 * MIN),
            precipitation: minutely,
          },
        }
      : {}),
  };
}

describe('Open-Meteo hourly mapping', () => {
  it('maps unixtime hours to ISO instants and skips incomplete hours', () => {
    const data = mapHourly(hourlyBody(), 'imperial', 'f');
    expect(data.timezone).toBe('America/New_York');
    expect(data.hours.map((h) => h.point.time)).toEqual([
      '2026-11-15T19:00:00.000Z',
      '2026-11-15T20:00:00.000Z',
      '2026-11-15T22:00:00.000Z',
    ]);
    expect(data.hours[0].point).toEqual({
      time: '2026-11-15T19:00:00.000Z',
      temperature: 49.8,
      apparentTemperature: 41.3,
      precipitationProbability: 0,
      precipitation: 0,
      weatherCode: 1,
      description: 'Mainly clear',
      isDay: true,
      windSpeed: 17,
    });
    // Missing apparent temperature falls back to the air temperature.
    expect(data.hours[1].point.apparentTemperature).toBe(49.2);
    expect(data.hours[2].point.precipitationProbability).toBeNull();
  });

  it('throws when hourly data is missing', () => {
    expect(() => mapHourly({}, 'metric', 'x')).toThrow();
  });

  it('defaults the timezone to UTC', () => {
    expect(mapHourly({ hourly: { time: [] } }, 'metric', 'x').timezone).toBe('UTC');
  });

  it('starts at the current hour and slices to the requested count', () => {
    const data = mapHourly(hourlyBody(), 'imperial', 'f');
    const now = (T0 + 3600 + 20 * MIN) * 1000; // 20:20Z
    const out = sliceHourly(data, 1, now);
    expect(out.hours.map((h) => h.time)).toEqual(['2026-11-15T20:00:00.000Z']);
    expect(sliceHourly(data, 12, now).hours).toHaveLength(2);
    expect(out.units).toBe('imperial');
    expect(out.timezone).toBe('America/New_York');
  });
});

describe('nextPrecipitation', () => {
  // Slot i covers [T0 + (i-1)*15 min, T0 + i*15 min).
  const now = (T0 + 7 * MIN) * 1000; // 19:07Z, inside slot 1

  it('is all null when dry for the next 2 hours', () => {
    const data = mapHourly(hourlyBody(new Array(16).fill(0)), 'metric', 'f');
    expect(nextPrecipitation(data.precip, now)).toEqual({
      startsInMinutes: null,
      endsInMinutes: null,
    });
  });

  it('reports when rain starts', () => {
    // Slot 3 covers 19:30–19:45 → starts in 23 min.
    const data = mapHourly(hourlyBody([0, 0, 0, 0.2, 0.3, 0, 0, 0]), 'metric', 'f');
    expect(nextPrecipitation(data.precip, now)).toEqual({
      startsInMinutes: 23,
      endsInMinutes: null,
    });
  });

  it('reports when rain that is falling now stops', () => {
    // Wet through slot 3 (until 19:45) → ends in 38 min.
    const data = mapHourly(hourlyBody([0, 0.1, 0.2, 0.1, 0, 0, 0, 0]), 'metric', 'f');
    expect(nextPrecipitation(data.precip, now)).toEqual({ startsInMinutes: 0, endsInMinutes: 38 });
  });

  it('leaves endsInMinutes null when rain lasts past the window', () => {
    const data = mapHourly(hourlyBody(new Array(16).fill(0.5)), 'metric', 'f');
    expect(nextPrecipitation(data.precip, now)).toEqual({
      startsInMinutes: 0,
      endsInMinutes: null,
    });
  });

  it('ignores rain beyond 2 hours', () => {
    const slots = new Array(16).fill(0);
    slots[11] = 1; // 21:30–21:45, more than 2 h after 19:07
    const data = mapHourly(hourlyBody(slots), 'metric', 'f');
    expect(nextPrecipitation(data.precip, now).startsInMinutes).toBeNull();
  });

  it('falls back to hourly precipitation when there is no 15-minute data', () => {
    // Hourly value at 20:00Z (0.4) covers 19:00–20:00 → raining now, dry from 20:00.
    const data = mapHourly(hourlyBody(), 'metric', 'f');
    expect(nextPrecipitation(data.precip, now)).toEqual({ startsInMinutes: 0, endsInMinutes: 53 });
  });
});
