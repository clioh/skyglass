import { describe, it, expect } from 'vitest';
import {
  ALTITUDES,
  PRESSURE_LEVELS,
  interpolateLevels,
  nearestSounding,
  parseProfile,
  pressureAltitudeFt,
  windsKey,
  type SoundingPoint,
} from './winds-aloft.js';

const FT_PER_M = 3.28084;

/** Sounding point from a wind given as direction/speed. */
function point(
  pressure: number,
  heightFt: number,
  direction: number,
  speed: number,
  temperature: number | null = 0
): SoundingPoint {
  const rad = (direction * Math.PI) / 180;
  return {
    pressure,
    heightFt,
    u: -speed * Math.sin(rad),
    v: -speed * Math.cos(rad),
    temperature,
  };
}

/** Open-Meteo style body: every level reports the same wind per hour. */
function body(hours: Array<{ time: number; direction: number; speed: number }>, elevation = 5) {
  const hourly: Record<string, unknown> = { time: hours.map((h) => h.time) };
  for (const p of PRESSURE_LEVELS) {
    hourly[`geopotential_height_${p}hPa`] = hours.map(() => pressureAltitudeFt(p) / FT_PER_M);
    hourly[`wind_speed_${p}hPa`] = hours.map((h) => h.speed);
    hourly[`wind_direction_${p}hPa`] = hours.map((h) => h.direction);
    hourly[`temperature_${p}hPa`] = hours.map(() => -10);
  }
  return { elevation, hourly };
}

describe('pressureAltitudeFt', () => {
  it('matches the standard atmosphere', () => {
    expect(pressureAltitudeFt(1013.25)).toBeCloseTo(0, 0);
    expect(pressureAltitudeFt(500)).toBeCloseTo(18289, -2);
    expect(pressureAltitudeFt(300)).toBeCloseTo(30065, -2);
    expect(pressureAltitudeFt(200)).toBeCloseTo(38662, -2);
    expect(pressureAltitudeFt(100)).toBeCloseTo(53083, -2);
  });
});

describe('parseProfile', () => {
  it('builds one sounding per hour with wind components', () => {
    const profile = parseProfile(
      body([
        { time: 1000, direction: 270, speed: 20 },
        { time: 4600, direction: 180, speed: 10 },
      ])
    );
    expect(profile.elevationFt).toBeCloseTo(16.4, 1);
    expect(profile.soundings).toHaveLength(2);
    expect(profile.soundings[0].validAt).toBe(1_000_000);
    expect(profile.soundings[0].points).toHaveLength(PRESSURE_LEVELS.length);
    // West wind blows toward the east: u positive, v zero.
    expect(profile.soundings[0].points[0].u).toBeCloseTo(20, 5);
    expect(profile.soundings[0].points[0].v).toBeCloseTo(0, 5);
    expect(profile.soundings[1].points[0].v).toBeCloseTo(10, 5);
  });

  it('skips pressure levels with missing values', () => {
    const b = body([{ time: 1000, direction: 270, speed: 20 }]);
    (b.hourly['wind_speed_850hPa'] as unknown[])[0] = null;
    delete b.hourly['geopotential_height_700hPa'];
    const profile = parseProfile(b);
    const pressures = profile.soundings[0].points.map((p) => p.pressure);
    expect(pressures).not.toContain(850);
    expect(pressures).not.toContain(700);
    expect(pressures).toHaveLength(PRESSURE_LEVELS.length - 2);
  });

  it('rejects a response without hourly data', () => {
    expect(() => parseProfile({})).toThrow('Winds aloft data incomplete');
    expect(() => parseProfile({ hourly: { time: [] } })).toThrow('Winds aloft data incomplete');
    expect(() => parseProfile({ hourly: { time: [1000] } })).toThrow('Winds aloft data incomplete');
  });
});

describe('nearestSounding', () => {
  it('picks the hour closest to now', () => {
    const soundings = [0, 3_600_000, 7_200_000].map((validAt) => ({ validAt, points: [] }));
    expect(nearestSounding(soundings, 1_000_000).validAt).toBe(0);
    expect(nearestSounding(soundings, 2_000_000).validAt).toBe(3_600_000);
    expect(nearestSounding(soundings, 99_000_000).validAt).toBe(7_200_000);
  });
});

describe('interpolateLevels', () => {
  it('interpolates wind and temperature between pressure levels', () => {
    const levels = interpolateLevels(
      [point(925, 2000, 270, 10, 10), point(850, 4000, 270, 30, 6), point(700, 10000, 270, 30, 0)],
      0,
      6000
    );
    expect(levels).toEqual([
      { altitude: 3000, direction: 270, speed: 20, temperature: 8 },
      { altitude: 6000, direction: 270, speed: 30, temperature: 4 },
    ]);
  });

  it('interpolates through north by component', () => {
    const levels = interpolateLevels(
      [point(925, 2000, 350, 20), point(850, 4000, 10, 20)],
      0,
      3000
    );
    expect(levels[0].direction).toBe(360);
    expect(levels[0].speed).toBe(20);
  });

  it('reports light and variable below 5 kt', () => {
    const levels = interpolateLevels([point(925, 2000, 90, 3), point(850, 4000, 90, 4)], 0, 3000);
    expect(levels).toEqual([{ altitude: 3000, direction: null, speed: 0, temperature: 0 }]);
  });

  it('rounds direction to 10 degrees', () => {
    const levels = interpolateLevels(
      [point(925, 2000, 234, 15), point(850, 4000, 234, 15)],
      0,
      3000
    );
    expect(levels[0].direction).toBe(230);
  });

  it('omits levels within 1,500 ft of the terrain and ignores below-ground data', () => {
    // Denver-like: field at 5,400 ft. 1000-850 hPa are below ground.
    const levels = interpolateLevels(
      [
        point(1000, 300, 90, 99),
        point(850, 4800, 90, 99),
        point(800, 6500, 280, 20),
        point(700, 10200, 280, 30),
        point(600, 14200, 280, 40),
      ],
      5400,
      12000
    );
    expect(levels.map((l) => l.altitude)).toEqual([9000, 12000]);
    expect(levels[0].direction).toBe(280);
    expect(levels[0].speed).toBe(27);
  });

  it('uses pressure altitude for flight levels', () => {
    // Warm column: 500 hPa sits at 19,500 ft true, but is FL183.
    const levels = interpolateLevels(
      [point(550, 17000, 250, 40), point(500, 19500, 250, 50), point(450, 22300, 250, 60)],
      0,
      18000
    );
    const fl180 = levels.find((l) => l.altitude === 18000);
    // FL180 lies just below 500 hPa (FL183), not midway to it.
    expect(fl180?.speed).toBeGreaterThanOrEqual(49);
  });

  it('stops at maxAltitude and at the top of the sounding', () => {
    const points = PRESSURE_LEVELS.map((p) => point(p, pressureAltitudeFt(p), 270, 50));
    expect(interpolateLevels(points, 0, 53000).map((l) => l.altitude)).toEqual(ALTITUDES);
    expect(interpolateLevels(points, 0, 12000).map((l) => l.altitude)).toEqual([
      3000, 6000, 9000, 12000,
    ]);
    const low = points.filter((p) => p.pressure >= 500);
    expect(interpolateLevels(low, 0, 53000).at(-1)?.altitude).toBe(18000);
  });
});

describe('windsKey', () => {
  it('rounds coordinates to about 1 km', () => {
    expect(windsKey(32.7336, -117.1897)).toBe('32.73,-117.19');
  });
});
