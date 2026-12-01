/**
 * Tides & Surf (NOAA CO-OPS + Open-Meteo Marine, no API keys)
 *
 * - Tides: high/low predictions from the nearest NOAA tide-prediction station
 *   (US coasts and territories only) within MAX_STATION_KM of the point.
 * - Surf: current wave, swell and sea-surface temperature from the
 *   Open-Meteo Marine model (null inland, where the model has no data).
 *
 * Either half may be missing; the caller only fails when both upstreams fail
 * with nothing cached.
 */

import { TtlCache, UpstreamError, fetchJson } from './upstream.js';

export type Units = 'imperial' | 'metric';

export const MAX_STATION_KM = 150;
export const STATIONS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const PREDICTIONS_TTL_MS = 6 * 60 * 60 * 1000;
export const MARINE_TTL_MS = 30 * 60 * 1000;
/** How far ahead of now the response lists tides. */
export const TIDE_WINDOW_MS = 48 * 60 * 60 * 1000;

const NOAA_STATIONS =
  'https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations.json?type=tidepredictions';
const NOAA_DATA = 'https://api.tidesandcurrents.noaa.gov/api/prod/datagetter';
const MARINE = 'https://marine-api.open-meteo.com/v1/marine';
const MARINE_FIELDS =
  'wave_height,wave_direction,wave_period,swell_wave_height,swell_wave_direction,swell_wave_period,sea_surface_temperature';

export const STATION_ID_PATTERN = /^[0-9A-Za-z]{5,10}$/;

export interface TideStation {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
}

export interface TideStationResult extends TideStation {
  distanceKm: number;
}

export interface TideEvent {
  time: string;
  type: 'high' | 'low';
  height: number;
}

export interface SurfConditions {
  waveHeight: number | null;
  wavePeriod: number | null;
  waveDirection: number | null;
  swellHeight: number | null;
  swellPeriod: number | null;
  swellDirection: number | null;
  waterTemperature: number | null;
}

export interface TidesResponse {
  station: TideStationResult | null;
  tides: TideEvent[];
  surf: SurfConditions | null;
  /** Halves whose upstream failed with nothing cached (empty when all is well). */
  unavailable: ('tides' | 'surf')[];
  units: Units;
  fetchedAt: string;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

const round = (v: number, dp: number) => Math.round(v * 10 ** dp) / 10 ** dp;

/* ------------------------------------------------------------ Stations */

/** Keep only id, name and position from the NOAA metadata list. */
export function parseStations(body: unknown): TideStation[] {
  const list = (body as { stations?: unknown })?.stations;
  if (!Array.isArray(list)) throw new UpstreamError('Tide station list incomplete');
  const out: TideStation[] = [];
  for (const s of list as Record<string, unknown>[]) {
    const id = typeof s?.id === 'string' ? s.id.trim() : '';
    const lat = num(s?.lat);
    const lng = num(s?.lng);
    if (!STATION_ID_PATTERN.test(id) || lat === null || lng === null) continue;
    const name = typeof s.name === 'string' && s.name.trim() ? s.name.trim() : id;
    out.push({ id, name, latitude: lat, longitude: lng });
  }
  if (out.length === 0) throw new UpstreamError('Tide station list incomplete');
  return out;
}

/** Great-circle distance in km (haversine). */
export function distanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371.0088 * Math.asin(Math.min(1, Math.sqrt(a)));
}

function withDistance(s: TideStation, lat: number, lon: number): TideStationResult {
  return { ...s, distanceKm: round(distanceKm(lat, lon, s.latitude, s.longitude), 1) };
}

/** Nearest station within `maxKm`, or null. */
export function nearestStation(
  stations: TideStation[],
  lat: number,
  lon: number,
  maxKm = MAX_STATION_KM
): TideStationResult | null {
  let best: TideStation | null = null;
  let bestKm = Infinity;
  for (const s of stations) {
    const d = distanceKm(lat, lon, s.latitude, s.longitude);
    if (d < bestKm) {
      best = s;
      bestKm = d;
    }
  }
  return best && bestKm <= maxKm ? withDistance(best, lat, lon) : null;
}

/** An explicit station id, looked up for its name and position (case-insensitive). */
export function findStation(
  stations: TideStation[],
  id: string,
  lat: number,
  lon: number
): TideStationResult | null {
  const wanted = id.toUpperCase();
  const s = stations.find((x) => x.id.toUpperCase() === wanted);
  return s ? withDistance(s, lat, lon) : null;
}

/* --------------------------------------------------------- Predictions */

/** NOAA "YYYY-MM-DD HH:MM" (GMT) → ISO instant; null if malformed. */
export function parseNoaaTime(t: unknown): string | null {
  if (typeof t !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(t.trim());
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
  const ms = Date.UTC(y, mo - 1, d, h, mi);
  const date = new Date(ms);
  if (date.getUTCDate() !== d) return null; // e.g. Feb 31
  return date.toISOString();
}

/** NOAA datagetter hilo body → events sorted by time. `{ error }` bodies throw. */
export function parsePredictions(body: unknown): TideEvent[] {
  const b = body as { error?: unknown; predictions?: unknown };
  if (b?.error) throw new UpstreamError('Tide predictions unavailable');
  if (!Array.isArray(b?.predictions)) throw new UpstreamError('Tide predictions incomplete');
  const out: TideEvent[] = [];
  for (const p of b.predictions as Record<string, unknown>[]) {
    const time = parseNoaaTime(p?.t);
    const height = typeof p?.v === 'string' ? Number.parseFloat(p.v) : num(p?.v);
    const kind = typeof p?.type === 'string' ? p.type.trim().toUpperCase()[0] : '';
    if (!time || height === null || !Number.isFinite(height) || (kind !== 'H' && kind !== 'L'))
      continue;
    out.push({ time, type: kind === 'H' ? 'high' : 'low', height: round(height, 2) });
  }
  out.sort((a, b2) => Date.parse(a.time) - Date.parse(b2.time));
  return out;
}

/** From the last tide before `now` through `now + windowMs`. */
export function selectTides(events: TideEvent[], now: number, windowMs = TIDE_WINDOW_MS) {
  let start = 0;
  for (let i = 0; i < events.length; i++) {
    if (Date.parse(events[i].time) <= now) start = i;
    else break;
  }
  return events.slice(start).filter((e) => Date.parse(e.time) <= now + windowMs);
}

/** YYYYMMDD of the UTC day before `now`. */
export function noaaBeginDate(now: number): string {
  const d = new Date(now - 24 * 60 * 60 * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`;
}

/* ---------------------------------------------------------------- Surf */

interface MarineBody {
  current?: Record<string, unknown>;
}

/** Open-Meteo Marine `current` → conditions; null when the model has no data (inland). */
export function mapMarine(body: MarineBody): SurfConditions | null {
  const c = body?.current;
  if (!c || typeof c !== 'object') throw new UpstreamError('Marine data incomplete');
  const r1 = (v: unknown) => (num(v) === null ? null : round(num(v)!, 1));
  const deg = (v: unknown) => (num(v) === null ? null : Math.round(num(v)!) % 360);
  const surf: SurfConditions = {
    waveHeight: r1(c.wave_height),
    wavePeriod: r1(c.wave_period),
    waveDirection: deg(c.wave_direction),
    swellHeight: r1(c.swell_wave_height),
    swellPeriod: r1(c.swell_wave_period),
    swellDirection: deg(c.swell_wave_direction),
    waterTemperature: r1(c.sea_surface_temperature),
  };
  return Object.values(surf).every((v) => v === null) ? null : surf;
}

export function marineKey(lat: number, lon: number, units: Units): string {
  return `${lat.toFixed(2)},${lon.toFixed(2)}|${units}`;
}

/* --------------------------------------------------------------- Fetch */

const stationsCache = new TtlCache<TideStation[]>(STATIONS_TTL_MS, 30 * 24 * 60 * 60 * 1000, 1);
const predictionsCache = new TtlCache<TideEvent[]>(PREDICTIONS_TTL_MS);
const marineCache = new TtlCache<SurfConditions | null>(MARINE_TTL_MS);

/** For tests. */
export function clearTideCaches(): void {
  stationsCache.clear();
  predictionsCache.clear();
  marineCache.clear();
}

async function getStations(): Promise<TideStation[]> {
  const result = await stationsCache.get('all', async () =>
    parseStations(
      await fetchJson<unknown>(NOAA_STATIONS, { timeoutMs: 15_000, maxBytes: 12 * 1024 * 1024 })
    )
  );
  return result.value;
}

async function getPredictions(stationId: string, units: Units): Promise<TideEvent[]> {
  const result = await predictionsCache.get(`${stationId}|${units}`, async () => {
    const url =
      `${NOAA_DATA}?product=predictions&interval=hilo&datum=MLLW` +
      `&station=${encodeURIComponent(stationId)}&begin_date=${noaaBeginDate(Date.now())}` +
      `&range=72&time_zone=gmt&units=${units === 'imperial' ? 'english' : 'metric'}` +
      '&format=json&application=SkyGlass';
    return parsePredictions(
      await fetchJson<unknown>(url, { timeoutMs: 10_000, maxBytes: 256 * 1024 })
    );
  });
  return result.value;
}

async function getSurf(lat: number, lon: number, units: Units): Promise<SurfConditions | null> {
  const result = await marineCache.get(marineKey(lat, lon, units), async () => {
    const url =
      `${MARINE}?latitude=${lat.toFixed(2)}&longitude=${lon.toFixed(2)}&current=${MARINE_FIELDS}` +
      (units === 'imperial' ? '&length_unit=imperial&temperature_unit=fahrenheit' : '');
    return mapMarine(await fetchJson<MarineBody>(url, { timeoutMs: 8000, maxBytes: 64 * 1024 }));
  });
  return result.value;
}

async function getTideHalf(
  lat: number,
  lon: number,
  units: Units,
  stationId?: string
): Promise<{ station: TideStationResult | null; tides: TideEvent[] }> {
  const stations = await getStations();
  const station = stationId
    ? findStation(stations, stationId, lat, lon)
    : nearestStation(stations, lat, lon);
  if (!station) return { station: null, tides: [] };
  const events = await getPredictions(station.id, units);
  return { station, tides: selectTides(events, Date.now()) };
}

export async function getTides(
  lat: number,
  lon: number,
  units: Units,
  stationId?: string
): Promise<TidesResponse> {
  const [tide, surf] = await Promise.allSettled([
    getTideHalf(lat, lon, units, stationId),
    getSurf(lat, lon, units),
  ]);
  if (tide.status === 'rejected' && surf.status === 'rejected') {
    throw tide.reason instanceof UpstreamError
      ? tide.reason
      : new UpstreamError('Upstream request failed');
  }
  const unavailable: TidesResponse['unavailable'] = [];
  if (tide.status === 'rejected') {
    console.warn(
      '[tides] tide predictions failed:',
      (tide.reason as Error)?.message ?? tide.reason
    );
    unavailable.push('tides');
  }
  if (surf.status === 'rejected') {
    console.warn('[tides] marine data failed:', (surf.reason as Error)?.message ?? surf.reason);
    unavailable.push('surf');
  }
  return {
    station: tide.status === 'fulfilled' ? tide.value.station : null,
    tides: tide.status === 'fulfilled' ? tide.value.tides : [],
    surf: surf.status === 'fulfilled' ? surf.value : null,
    unavailable,
    units,
    fetchedAt: new Date().toISOString(),
  };
}
