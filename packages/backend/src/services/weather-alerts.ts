/**
 * Weather Alerts Service (US National Weather Service, no API key)
 * Active watches, warnings and advisories for a point.
 *
 * NWS only covers the US and its territories: for points outside coverage it
 * answers 400/404, which is reported as `supported: false`, not an error.
 */

import { TtlCache, UpstreamError, fetchJson } from './upstream.js';

export const ALERTS_CACHE_TTL_MS = 5 * 60 * 1000;
/** How long an "outside NWS coverage" answer is kept. */
export const UNSUPPORTED_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_DESCRIPTION_CHARS = 600;
export const MAX_INSTRUCTION_CHARS = 400;
const NWS_ALERTS = 'https://api.weather.gov/alerts/active';

export type AlertSeverity = 'extreme' | 'severe' | 'moderate' | 'minor' | 'unknown';

export interface WeatherAlert {
  id: string;
  event: string;
  severity: AlertSeverity;
  urgency: string;
  certainty: string;
  headline: string | null;
  description: string;
  instruction: string | null;
  areaDesc: string;
  sender: string | null;
  onset: string | null;
  expires: string | null;
  ends: string | null;
}

export interface WeatherAlerts {
  supported: boolean;
  alerts: WeatherAlert[];
  fetchedAt: string;
}

interface NwsFeature {
  id?: unknown;
  properties?: Record<string, unknown>;
}

interface NwsCollection {
  features?: NwsFeature[];
}

const SEVERITY_RANK: Record<AlertSeverity, number> = {
  extreme: 0,
  severe: 1,
  moderate: 2,
  minor: 3,
  unknown: 4,
};

/** Cache key: coordinates rounded to 2 dp (~1 km). */
export function alertsKey(lat: number, lon: number): string {
  return `${lat.toFixed(2)},${lon.toFixed(2)}`;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

/** Collapse whitespace and cap at `max` characters (ellipsis on a word boundary). */
export function cleanText(v: unknown, max: number): string | null {
  const s = str(v)?.replace(/\s+/g, ' ');
  if (!s) return null;
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

function iso(v: unknown): string | null {
  const s = str(v);
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function severity(v: unknown): AlertSeverity {
  const s = typeof v === 'string' ? v.toLowerCase() : '';
  return s in SEVERITY_RANK ? (s as AlertSeverity) : 'unknown';
}

/** Map an NWS GeoJSON alert collection; drops tests, cancels and ended alerts. */
export function mapAlerts(body: NwsCollection, now: number, fetchedAt: string): WeatherAlerts {
  if (!Array.isArray(body?.features)) throw new UpstreamError('Alert data incomplete');
  const alerts: WeatherAlert[] = [];
  for (const f of body.features) {
    const p = f?.properties;
    if (!p) continue;
    if (p.status !== 'Actual' || p.messageType === 'Cancel') continue;
    const event = str(p.event);
    const id = str(p.id) ?? str(f.id);
    if (!event || !id) continue;
    const ends = iso(p.ends);
    const expires = iso(p.expires);
    const until = ends ?? expires;
    if (until && Date.parse(until) <= now) continue;
    alerts.push({
      id,
      event,
      severity: severity(p.severity),
      urgency: str(p.urgency) ?? 'Unknown',
      certainty: str(p.certainty) ?? 'Unknown',
      headline: cleanText(p.headline, 300),
      description: cleanText(p.description, MAX_DESCRIPTION_CHARS) ?? '',
      instruction: cleanText(p.instruction, MAX_INSTRUCTION_CHARS),
      areaDesc: cleanText(p.areaDesc, 300) ?? '',
      sender: str(p.senderName),
      onset: iso(p.onset) ?? iso(p.effective),
      expires,
      ends,
    });
  }
  alerts.sort((a, b) => {
    const bySeverity = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (bySeverity !== 0) return bySeverity;
    const ta = a.onset ? Date.parse(a.onset) : Number.POSITIVE_INFINITY;
    const tb = b.onset ? Date.parse(b.onset) : Number.POSITIVE_INFINITY;
    return ta - tb;
  });
  return { supported: true, alerts, fetchedAt };
}

/** NWS's answer for a point outside its coverage. */
function isOutsideCoverage(error: unknown): boolean {
  return (
    error instanceof UpstreamError && (error.upstreamStatus === 400 || error.upstreamStatus === 404)
  );
}

const alertsCache = new TtlCache<WeatherAlerts>(ALERTS_CACHE_TTL_MS);
/** Points NWS does not cover → when to ask again (epoch ms). */
const unsupportedUntil = new Map<string, number>();
const MAX_UNSUPPORTED_ENTRIES = 200;

function markUnsupported(key: string, now: number): void {
  unsupportedUntil.delete(key);
  unsupportedUntil.set(key, now + UNSUPPORTED_TTL_MS);
  while (unsupportedUntil.size > MAX_UNSUPPORTED_ENTRIES) {
    const oldest = unsupportedUntil.keys().next().value;
    if (oldest === undefined) break;
    unsupportedUntil.delete(oldest);
  }
}

export async function getWeatherAlerts(lat: number, lon: number): Promise<WeatherAlerts> {
  const key = alertsKey(lat, lon);
  const until = unsupportedUntil.get(key);
  if (until !== undefined) {
    if (Date.now() < until)
      return { supported: false, alerts: [], fetchedAt: new Date().toISOString() };
    unsupportedUntil.delete(key);
  }

  const result = await alertsCache.get(key, async () => {
    const url = `${NWS_ALERTS}?point=${lat.toFixed(4)},${lon.toFixed(4)}`;
    try {
      const body = await fetchJson<NwsCollection>(url, {
        timeoutMs: 8000,
        maxBytes: 1024 * 1024,
        headers: { Accept: 'application/geo+json' },
      });
      return mapAlerts(body, Date.now(), new Date().toISOString());
    } catch (error) {
      if (!isOutsideCoverage(error)) throw error;
      markUnsupported(key, Date.now());
      return { supported: false, alerts: [], fetchedAt: new Date().toISOString() };
    }
  });
  // Alerts that ended while the value sat in the cache (or was served stale).
  const now = Date.now();
  return {
    ...result.value,
    alerts: result.value.alerts.filter((a) => {
      const until = a.ends ?? a.expires;
      return !until || Date.parse(until) > now;
    }),
  };
}

/** Test hook: drop cached alerts. */
export function clearAlertsCache(): void {
  alertsCache.clear();
  unsupportedUntil.clear();
}
