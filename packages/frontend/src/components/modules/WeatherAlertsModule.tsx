/**
 * Weather Alerts — active NWS watches, warnings and advisories (US only).
 *
 * Event names are coloured by meaning: warnings red, watches amber,
 * advisories and statements neutral.
 *
 * small: the most severe alert + "+N more"
 * wide: up to 2 alerts (one with a line of detail when it is alone)
 * medium / tall / large: alerts with a few lines of what / instruction
 */

import { useMemo } from 'react';
import { ModuleProps, resolveLocation } from './index';
import { Age, ModuleEmpty, ModuleError, ModuleFrame, ModuleLoading } from './ModuleFrame';
import { useModuleData } from './useModuleData';
import { fetchErrorHint } from './aviationFormat';
import { pickTimeZone, useNow } from './time';
import './WeatherAlertsModule.css';

interface WeatherAlert {
  id: string;
  event: string;
  severity: 'extreme' | 'severe' | 'moderate' | 'minor' | 'unknown';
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

interface AlertsResponse {
  supported: boolean;
  alerts: WeatherAlert[];
  fetchedAt: string;
}

/** Alerts that fit without clipping, per size. */
const FIT: Record<string, number> = { small: 1, wide: 2, medium: 2, tall: 3, large: 3 };

function level(alert: WeatherAlert): 'warning' | 'watch' | 'advisory' {
  const e = alert.event.toLowerCase();
  if (/warning|emergency/.test(e) || alert.severity === 'extreme') return 'warning';
  if (/watch/.test(e)) return 'watch';
  return 'advisory';
}

/** The "* WHAT..." part of an NWS description, else the description itself. */
function detail(alert: WeatherAlert): string {
  const what = /\*\s*WHAT\.\.\.\s*(.*?)(?=\s*\*\s*[A-Z][A-Z ]+\.\.\.|$)/.exec(alert.description);
  return (what?.[1] || alert.description || alert.headline || '').trim();
}

export function WeatherAlertsModule({ config, size, latitude, longitude, timezone }: ModuleProps) {
  const location = resolveLocation(config, { latitude, longitude, timezone });
  const url = location
    ? `/api/weather/alerts?lat=${location.latitude.toFixed(3)}&lon=${location.longitude.toFixed(3)}`
    : null;
  const { data, loading, error, isStale, lastUpdated } = useModuleData<AlertsResponse>(url, {
    refreshMs: 5 * 60_000,
  });

  // Minute ticks drop alerts that end between refreshes.
  const now = useNow(60_000).getTime();
  const tz = pickTimeZone(location?.timezone);
  const formatters = useMemo(
    () => ({
      time: new Intl.DateTimeFormat(undefined, {
        timeZone: tz,
        hour: 'numeric',
        minute: '2-digit',
      }),
      dayTime: new Intl.DateTimeFormat(undefined, {
        timeZone: tz,
        weekday: 'short',
        hour: 'numeric',
        minute: '2-digit',
      }),
      day: new Intl.DateTimeFormat('en-CA', { timeZone: tz }),
    }),
    [tz]
  );

  const when = (iso: string): string => {
    const d = new Date(iso);
    const sameDay = formatters.day.format(d) === formatters.day.format(now);
    return (sameDay ? formatters.time : formatters.dayTime).format(d);
  };

  const timeWindow = (a: WeatherAlert): string => {
    const until = a.ends ?? a.expires;
    const onset = a.onset ? Date.parse(a.onset) : NaN;
    const parts: string[] = [];
    if (Number.isFinite(onset) && onset > now) parts.push(`from ${when(a.onset!)}`);
    if (until) parts.push(`until ${when(until)}`);
    return parts.join(' ');
  };

  const alerts = (data?.alerts ?? []).filter((a) => {
    const until = a.ends ?? a.expires;
    return !until || Date.parse(until) > now;
  });
  const fit = FIT[size] ?? 2;
  const shown = alerts.slice(0, fit);
  const hidden = alerts.length - shown.length;
  const showDetail =
    size === 'medium' ||
    size === 'tall' ||
    size === 'large' ||
    (size === 'wide' && shown.length === 1);

  const meta = data ? (
    <span className="wa-meta">
      {alerts.length > 1 && <span className="mf-pill outline">{alerts.length}</span>}
      <Age at={lastUpdated} stale={isStale} />
    </span>
  ) : undefined;

  return (
    <ModuleFrame
      title="Alerts"
      accent={location?.city}
      meta={meta}
      className={`wa wa-${size}`}
      footer={hidden > 0 ? <span className="wa-more">+{hidden} more</span> : undefined}
    >
      {!location ? (
        <ModuleEmpty title="No location set" hint="Set a location in the app" />
      ) : loading ? (
        <ModuleLoading />
      ) : !data ? (
        <ModuleError
          title="Alerts unavailable"
          hint={fetchErrorHint(error, 'No data for this location')}
        />
      ) : !data.supported ? (
        <ModuleEmpty title="Alerts unavailable here" hint="US locations only" />
      ) : alerts.length === 0 ? (
        <ModuleEmpty title="No active alerts" />
      ) : (
        <div className="mf-list wa-list">
          {shown.map((a) => {
            const text = showDetail ? detail(a) : '';
            return (
              <div key={a.id} className={`wa-row wa-${level(a)}`}>
                <span className="wa-event">{a.event}</span>
                <span className="wa-when mono">{timeWindow(a)}</span>
                {text && <span className="wa-detail">{text}</span>}
                {(size === 'tall' || size === 'large') && a.instruction && shown.length === 1 && (
                  <span className="wa-instruction">{a.instruction}</span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </ModuleFrame>
  );
}
