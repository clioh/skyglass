/**
 * Winds & Temperatures Aloft Service
 *
 * The FB text tables (AWC `windtemp`, FBUS31 etc.) were discontinued with the
 * NAM retirement in November 2026. This service builds the same table from
 * hourly NOAA GFS/HRRR model output served by Open-Meteo: winds and
 * temperatures on pressure levels at the requested point, interpolated to
 * fixed altitudes for the forecast hour nearest to now.
 *
 * Altitude convention matches the FB product: true altitude (MSL) below
 * 18,000 ft, pressure altitude (flight levels) from 18,000 ft up.
 */

import { TtlCache, UpstreamError, fetchJson } from './upstream.js';

export const WINDS_CACHE_TTL_MS = 30 * 60 * 1000;
const OPEN_METEO_GFS = 'https://api.open-meteo.com/v1/gfs';

/** Pressure levels requested (hPa); 100 hPa is about FL530. */
export const PRESSURE_LEVELS = [
  1000, 975, 950, 925, 900, 850, 800, 750, 700, 650, 600, 550, 500, 450, 400, 350, 300, 250, 200,
  150, 100,
];

/** Reported altitudes (ft): 3,000 ft steps to FL300, then the classic FB levels. */
export const ALTITUDES = [
  3000, 6000, 9000, 12000, 15000, 18000, 21000, 24000, 27000, 30000, 34000, 39000, 45000, 53000,
];

/** Levels closer than this to the terrain are omitted, as in the FB product. */
const TERRAIN_CLEARANCE_FT = 1500;
/** Below this speed the wind is reported light and variable. */
const LIGHT_AND_VARIABLE_KT = 5;
const FLIGHT_LEVEL_BASE_FT = 18000;
const FT_PER_M = 3.28084;

export interface WindLevel {
  altitude: number;
  /** Degrees true, rounded to 10; null when light and variable. */
  direction: number | null;
  speed: number;
  temperature: number | null;
}

/** One pressure level of a model sounding. */
export interface SoundingPoint {
  pressure: number;
  /** Geopotential height, ft MSL. */
  heightFt: number;
  /** Wind components in kt (u eastward, v northward). */
  u: number;
  v: number;
  temperature: number | null;
}

export interface Sounding {
  validAt: number;
  points: SoundingPoint[];
}

export interface ModelProfile {
  elevationFt: number | null;
  soundings: Sounding[];
}

interface OpenMeteoPressureBody {
  elevation?: unknown;
  hourly?: Record<string, unknown>;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** Standard-atmosphere pressure altitude (ft) for a pressure in hPa. */
export function pressureAltitudeFt(pressure: number): number {
  const TROPOPAUSE_HPA = 226.32;
  if (pressure >= TROPOPAUSE_HPA) {
    return 145366.45 * (1 - Math.pow(pressure / 1013.25, 0.190284));
  }
  return 36089.24 + 20805.8 * Math.log(TROPOPAUSE_HPA / pressure);
}

/** Turn an Open-Meteo pressure-level response into one sounding per hour. */
export function parseProfile(body: OpenMeteoPressureBody): ModelProfile {
  const hourly = body.hourly;
  const times = hourly?.time;
  if (!hourly || !Array.isArray(times) || times.length === 0) {
    throw new UpstreamError('Winds aloft data incomplete');
  }
  const column = (name: string, i: number): number | null => {
    const values = hourly[name];
    return Array.isArray(values) ? num(values[i]) : null;
  };

  const soundings: Sounding[] = [];
  times.forEach((t, i) => {
    const seconds = num(t);
    if (seconds === null) return;
    const points: SoundingPoint[] = [];
    for (const p of PRESSURE_LEVELS) {
      const height = column(`geopotential_height_${p}hPa`, i);
      const speed = column(`wind_speed_${p}hPa`, i);
      const direction = column(`wind_direction_${p}hPa`, i);
      if (height === null || speed === null || direction === null) continue;
      const rad = (direction * Math.PI) / 180;
      points.push({
        pressure: p,
        heightFt: height * FT_PER_M,
        u: -speed * Math.sin(rad),
        v: -speed * Math.cos(rad),
        temperature: column(`temperature_${p}hPa`, i),
      });
    }
    if (points.length >= 2) soundings.push({ validAt: seconds * 1000, points });
  });
  if (soundings.length === 0) throw new UpstreamError('Winds aloft data incomplete');

  const elevation = num(body.elevation);
  return { elevationFt: elevation === null ? null : elevation * FT_PER_M, soundings };
}

/** The sounding whose valid time is closest to `now`. */
export function nearestSounding(soundings: Sounding[], now = Date.now()): Sounding {
  return soundings.reduce((best, s) =>
    Math.abs(s.validAt - now) < Math.abs(best.validAt - now) ? s : best
  );
}

/**
 * Interpolate a sounding to the reported altitudes. Wind is interpolated by
 * component so a shift through north does not swing through south. Altitudes
 * within 1,500 ft of the terrain, or outside the sounding, are omitted.
 */
export function interpolateLevels(
  points: SoundingPoint[],
  elevationFt: number | null,
  maxAltitude: number
): WindLevel[] {
  // Pressure levels below the surface are extrapolated by the model; drop them.
  const aboveGround = points.filter((p) => elevationFt === null || p.heightFt >= elevationFt);
  const levels: WindLevel[] = [];

  for (const altitude of ALTITUDES) {
    if (altitude > maxAltitude) break;
    if (elevationFt !== null && altitude < elevationFt + TERRAIN_CLEARANCE_FT) continue;

    const flightLevel = altitude >= FLIGHT_LEVEL_BASE_FT;
    const column = aboveGround
      .map((p) => ({ ...p, h: flightLevel ? pressureAltitudeFt(p.pressure) : p.heightFt }))
      .sort((a, b) => a.h - b.h);
    const upperIdx = column.findIndex((p) => p.h >= altitude);
    if (upperIdx < 0) continue;
    const upper = column[upperIdx];
    const lower = upperIdx === 0 ? null : column[upperIdx - 1];
    if (!lower && upper.h !== altitude) continue;

    const f = lower ? (altitude - lower.h) / (upper.h - lower.h) : 1;
    const mix = (a: number, b: number) => a + (b - a) * f;
    const u = lower ? mix(lower.u, upper.u) : upper.u;
    const v = lower ? mix(lower.v, upper.v) : upper.v;
    const temperature = !lower
      ? upper.temperature
      : lower.temperature === null || upper.temperature === null
        ? null
        : mix(lower.temperature, upper.temperature);

    const speed = Math.round(Math.hypot(u, v));
    const roundedTemp = temperature === null ? null : Math.round(temperature);
    if (speed < LIGHT_AND_VARIABLE_KT) {
      levels.push({ altitude, direction: null, speed: 0, temperature: roundedTemp });
      continue;
    }
    const degrees = ((Math.atan2(-u, -v) * 180) / Math.PI + 360) % 360;
    const direction = Math.round(degrees / 10) * 10 || 360;
    levels.push({ altitude, direction, speed, temperature: roundedTemp });
  }
  return levels;
}

/** Cache key: coordinates rounded to 2 dp (~1 km). */
export function windsKey(lat: number, lon: number): string {
  return `${lat.toFixed(2)},${lon.toFixed(2)}`;
}

const profileCache = new TtlCache<ModelProfile>(WINDS_CACHE_TTL_MS);

function profileUrl(lat: number, lon: number): string {
  const variables = PRESSURE_LEVELS.flatMap((p) => [
    `wind_speed_${p}hPa`,
    `wind_direction_${p}hPa`,
    `temperature_${p}hPa`,
    `geopotential_height_${p}hPa`,
  ]).join(',');
  return (
    `${OPEN_METEO_GFS}?latitude=${lat.toFixed(2)}&longitude=${lon.toFixed(2)}` +
    `&hourly=${variables}&wind_speed_unit=kn&timeformat=unixtime&forecast_hours=3`
  );
}

export interface WindsAloftResult {
  latitude: number;
  longitude: number;
  /** Forecast hour the levels are valid for. */
  validAt: string;
  levels: WindLevel[];
  fetchedAt: string;
}

export async function getWindsAloft(
  lat: number,
  lon: number,
  maxAltitude: number
): Promise<WindsAloftResult> {
  const cached = await profileCache.get(windsKey(lat, lon), async () =>
    parseProfile(
      await fetchJson<OpenMeteoPressureBody>(profileUrl(lat, lon), {
        timeoutMs: 10_000,
        maxBytes: 512 * 1024,
      })
    )
  );
  const profile = cached.value;
  const sounding = nearestSounding(profile.soundings);

  return {
    latitude: Number(lat.toFixed(2)),
    longitude: Number(lon.toFixed(2)),
    validAt: new Date(sounding.validAt).toISOString(),
    levels: interpolateLevels(sounding.points, profile.elevationFt, maxAltitude),
    fetchedAt: new Date(cached.storedAt).toISOString(),
  };
}
