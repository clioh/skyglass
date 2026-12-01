/**
 * Tides & Surf — next high/low tides (NOAA), a tide curve, and current
 * wave/swell conditions with water temperature (Open-Meteo Marine).
 *
 * small: next tide headline and the one after
 * medium: headline, following tides, then the curve (or the surf line when shown)
 * wide: curve beside the headline and list
 * large: curve across the top, list and surf side by side underneath
 */

import type { ReactNode } from 'react';
import { ModuleProps, resolveLocation } from './index';
import { Age, ModuleEmpty, ModuleError, ModuleFrame, ModuleLoading } from './ModuleFrame';
import { useModuleData } from './useModuleData';
import { compassPoint, fetchErrorHint, formatDuration, formatLocalTime } from './aviationFormat';
import { dayKey, pickTimeZone, useNow } from './time';
import './TidesModule.css';

interface TideEvent {
  time: string;
  type: 'high' | 'low';
  height: number;
}

interface Surf {
  waveHeight: number | null;
  wavePeriod: number | null;
  waveDirection: number | null;
  swellHeight: number | null;
  swellPeriod: number | null;
  swellDirection: number | null;
  waterTemperature: number | null;
}

interface TidesResponse {
  station: {
    id: string;
    name: string;
    latitude: number;
    longitude: number;
    distanceKm: number;
  } | null;
  tides: TideEvent[];
  surf: Surf | null;
  unavailable?: ('tides' | 'surf')[];
  units: 'imperial' | 'metric';
  fetchedAt: string;
}

const HOUR = 3_600_000;
const CURVE_BEFORE = 3 * HOUR;
const CURVE_AFTER = 21 * HOUR;

/** "SAN DIEGO (Broadway)" → "San Diego"; long names are cut to fit the header. */
export function shortStationName(name: string, max = 18): string {
  let s =
    name
      .replace(/\s*\(.*?\)\s*/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || name.trim();
  if (s === s.toUpperCase()) {
    s = s.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());
  }
  // "La Jolla, Scripps Pier" → "La Jolla" when too long.
  if (s.length > max && s.includes(',')) s = s.split(',')[0].trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

/**
 * Height at `t` by cosine interpolation between the surrounding high/low
 * points (the standard "rule of twelfths" shape). Null outside the data.
 */
export function tideHeightAt(events: TideEvent[], t: number): number | null {
  for (let i = 0; i < events.length - 1; i++) {
    const a = Date.parse(events[i].time);
    const b = Date.parse(events[i + 1].time);
    if (t >= a && t <= b && b > a) {
      const ha = events[i].height;
      const hb = events[i + 1].height;
      return (ha + hb) / 2 + ((ha - hb) / 2) * Math.cos((Math.PI * (t - a)) / (b - a));
    }
  }
  return null;
}

function weekdayIn(date: Date, timeZone?: string): string {
  try {
    return date.toLocaleDateString('en-US', { weekday: 'short', timeZone });
  } catch {
    return date.toLocaleDateString('en-US', { weekday: 'short' });
  }
}

function fmtNum(v: number, dp = 1): string {
  return v.toFixed(dp).replace(/\.0$/, '');
}

export function TidesModule({ config, size, latitude, longitude, timezone }: ModuleProps) {
  const location = resolveLocation(config, { latitude, longitude, timezone });
  const tz = pickTimeZone(location?.timezone, timezone);
  const units = config.units === 'metric' ? 'metric' : 'imperial';
  const showSurf = config.showSurf !== false;
  const stationId =
    typeof config.station === 'string' && /^[0-9A-Za-z]{5,10}$/.test(config.station.trim())
      ? config.station.trim()
      : '';
  const url = location
    ? `/api/tides?lat=${location.latitude.toFixed(3)}&lon=${location.longitude.toFixed(3)}&units=${units}` +
      (stationId ? `&station=${encodeURIComponent(stationId)}` : '')
    : null;
  const { data, loading, error, isStale, lastUpdated } = useModuleData<TidesResponse>(url, {
    refreshMs: 30 * 60_000,
  });
  const now = useNow(60_000).getTime();

  const hUnit = units === 'metric' ? 'm' : 'ft';
  const accent = data?.station ? shortStationName(data.station.name) : location?.city;
  const frame = (body: ReactNode) => (
    <ModuleFrame
      title="Tides"
      accent={accent}
      meta={data ? <Age at={lastUpdated} stale={isStale} /> : undefined}
      className={`tides tides-${size}`}
    >
      {body}
    </ModuleFrame>
  );

  if (!location)
    return frame(<ModuleEmpty title="No location set" hint="Set a location in the app" />);
  if (loading) return frame(<ModuleLoading />);
  if (!data) {
    return frame(
      <ModuleError
        title="Tides unavailable"
        hint={fetchErrorHint(error, 'No data for this location')}
      />
    );
  }

  const surf = showSurf ? data.surf : null;
  const tidesDown = data.unavailable?.includes('tides') ?? false;
  const events = data.tides
    .filter((e) => Number.isFinite(Date.parse(e.time)) && Number.isFinite(e.height))
    .sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
  const upcoming = events.filter((e) => Date.parse(e.time) > now);
  const next = upcoming[0] ?? null;

  if (!next) {
    if (surf) {
      return frame(
        <div className="tides-body tides-surf-only">
          <SurfBlock surf={surf} hUnit={hUnit} />
          <p className="tides-note">
            {tidesDown
              ? 'Tide predictions unavailable'
              : data.station
                ? 'No upcoming tide predictions'
                : 'No NOAA tide station nearby'}
          </p>
        </div>
      );
    }
    if (tidesDown)
      return frame(<ModuleError title="Tides unavailable" hint="Retrying automatically" />);
    if (data.station)
      return frame(<ModuleEmpty title="No tide predictions" hint="Retrying automatically" />);
    return frame(
      <ModuleEmpty title="No tide data here" hint="Set a coastal location in the app" />
    );
  }

  const today = dayKey(new Date(now), tz);
  const when = (e: TideEvent) => {
    const d = new Date(e.time);
    const time = formatLocalTime(d, tz);
    return dayKey(d, tz) === today ? time : `${weekdayIn(d, tz)} ${time}`;
  };
  const rising = next.type === 'high';
  const minutesToNext = (Date.parse(next.time) - now) / 60_000;

  const headline = (
    <div className="tides-next">
      <div className="tides-next-main">
        <span className="tides-trend-glyph" role="img" aria-label={rising ? 'Rising' : 'Falling'}>
          {rising ? '↑' : '↓'}
        </span>
        <span className="tides-kind">{next.type === 'high' ? 'High' : 'Low'}</span>
        <span className="tides-next-height mono">
          {fmtNum(next.height)}
          <span className="tides-unit"> {hUnit}</span>
        </span>
      </div>
      <div className="tides-next-sub">
        <span className="mono">{when(next)}</span>
        <span className="tides-sep">·</span>
        <span>
          in <span className="mono">{formatDuration(minutesToNext)}</span>
        </span>
      </div>
      <div className="tides-trend">{rising ? 'Rising' : 'Falling'}</div>
    </div>
  );

  const listCount = size === 'small' ? 1 : size === 'large' ? 4 : 2;
  const list = (
    <ul className="tides-list">
      {upcoming.slice(1, 1 + listCount).map((e) => (
        <li key={e.time} className="tides-row">
          <span className="tides-row-kind">{e.type === 'high' ? 'High' : 'Low'}</span>
          <span className="tides-row-time mono">{when(e)}</span>
          <span className="tides-row-height mono">
            {fmtNum(e.height)}
            <span className="tides-unit"> {hUnit}</span>
          </span>
        </li>
      ))}
    </ul>
  );

  const curve = <TideCurve events={events} now={now} />;

  if (size === 'small') {
    return frame(
      <div className="tides-body">
        {headline}
        {list}
      </div>
    );
  }

  if (size === 'medium') {
    return frame(
      <div className="tides-body">
        {headline}
        {list}
        {surf ? <SurfBlock surf={surf} hUnit={hUnit} compact /> : curve}
      </div>
    );
  }

  if (size === 'wide') {
    return frame(
      <div className="tides-split">
        <div className="tides-curve-col">{curve}</div>
        <div className="tides-side">
          {headline}
          {list}
        </div>
      </div>
    );
  }

  // large (and any taller size)
  return frame(
    <div className="tides-body">
      <div className="tides-curve-col tides-curve-top">{curve}</div>
      <div className="tides-split">
        <div className="tides-side">
          {headline}
          {list}
        </div>
        {surf && <SurfBlock surf={surf} hUnit={hUnit} />}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------- Surf */

function SurfBlock({ surf, hUnit, compact }: { surf: Surf; hUnit: string; compact?: boolean }) {
  const line = (h: number | null, p: number | null, d: number | null) =>
    [
      h !== null ? `${fmtNum(h)} ${hUnit}` : null,
      p !== null ? `${Math.round(p)} s` : null,
      d !== null ? compassPoint(d) : null,
    ]
      .filter(Boolean)
      .join(' · ');
  const waves = line(surf.waveHeight, surf.wavePeriod, surf.waveDirection);
  const swell = line(surf.swellHeight, surf.swellPeriod, surf.swellDirection);
  // Show swell only when it tells something the combined sea state doesn't.
  const swellDistinct =
    swell !== '' &&
    (surf.waveHeight === null ||
      surf.swellHeight === null ||
      Math.abs(surf.waveHeight - surf.swellHeight) >= 0.3 ||
      compassPoint(surf.waveDirection) !== compassPoint(surf.swellDirection) ||
      (surf.wavePeriod !== null &&
        surf.swellPeriod !== null &&
        Math.abs(surf.wavePeriod - surf.swellPeriod) >= 2));
  const water = surf.waterTemperature !== null ? `${Math.round(surf.waterTemperature)}°` : null;

  return (
    <div className={`tides-surf${compact ? ' compact' : ''}`}>
      {waves && (
        <div className="tides-surf-row">
          <span className="tides-surf-label">Surf</span>
          <span className="tides-surf-value mono">{waves}</span>
        </div>
      )}
      {swellDistinct && !compact && (
        <div className="tides-surf-row">
          <span className="tides-surf-label">Swell</span>
          <span className="tides-surf-value mono">{swell}</span>
        </div>
      )}
      {water && (
        <div className="tides-surf-row">
          <span className="tides-surf-label">Water</span>
          <span className="tides-surf-value mono">{water}</span>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------- Curve */

const W = 200;
const H = 60;
const INSET = 4;

/**
 * Tide curve from now−3 h to now+21 h. The SVG stretches to its box, so the
 * stroke is non-scaling and the round "now" dot is an HTML element placed
 * over it by percentage (an SVG circle would turn into an ellipse).
 */
function TideCurve({ events, now }: { events: TideEvent[]; now: number }) {
  const t0 = now - CURVE_BEFORE;
  const t1 = now + CURVE_AFTER;
  const steps = 96;
  const samples: { t: number; h: number }[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = t0 + ((t1 - t0) * i) / steps;
    const h = tideHeightAt(events, t);
    if (h !== null) samples.push({ t, h });
  }
  if (samples.length < 2) return null;

  // Scale on the extremes that bound the window so the curve keeps its shape.
  const bounding = events.filter((e, i) => {
    const t = Date.parse(e.time);
    const nextT = i + 1 < events.length ? Date.parse(events[i + 1].time) : Infinity;
    const prevT = i > 0 ? Date.parse(events[i - 1].time) : -Infinity;
    return nextT >= t0 && prevT <= t1 && Number.isFinite(t);
  });
  const heights = bounding.map((e) => e.height);
  const min = Math.min(...heights);
  const max = Math.max(...heights);
  const span = max - min || 1;
  const x = (t: number) => ((t - t0) / (t1 - t0)) * W;
  const y = (h: number) => INSET + (1 - (h - min) / span) * (H - INSET * 2);

  const line = `M${samples.map((s) => `${x(s.t).toFixed(2)},${y(s.h).toFixed(2)}`).join(' L')}`;
  const first = samples[0];
  const last = samples[samples.length - 1];
  const area = `${line} L${x(last.t).toFixed(2)},${H} L${x(first.t).toFixed(2)},${H} Z`;

  const nowH = tideHeightAt(events, now);
  const nowX = (x(now) / W) * 100;
  const extremes = events.filter((e) => {
    const t = Date.parse(e.time);
    return t > t0 && t < t1;
  });

  return (
    <div className="tides-curve">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
        <path className="tides-curve-area" d={area} />
        <path className="tides-curve-line" d={line} />
        <line className="tides-curve-now" x1={x(now)} y1={0} x2={x(now)} y2={H} />
      </svg>
      {extremes.map((e) => (
        <span
          key={e.time}
          className={`tides-curve-node ${e.type}`}
          style={{
            left: `${(x(Date.parse(e.time)) / W) * 100}%`,
            top: `${(y(e.height) / H) * 100}%`,
          }}
        />
      ))}
      {nowH !== null && (
        <span
          className="tides-curve-dot"
          style={{ left: `${nowX}%`, top: `${(y(nowH) / H) * 100}%` }}
        />
      )}
    </div>
  );
}
