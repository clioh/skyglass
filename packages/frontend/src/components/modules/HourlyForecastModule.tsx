/**
 * Hourly — hour-by-hour temperature, conditions and chance of rain, plus a
 * one-line "rain soon" summary from the 15-minute precipitation data.
 *
 * medium: up to 5 hour columns
 * wide: up to 8 (6 on a portrait mirror)
 * large: up to 12 in two rows
 * full: up to 12 in one row
 */

import { useMemo } from 'react';
import { ModuleProps, resolveLocation } from './index';
import { Age, ModuleEmpty, ModuleError, ModuleFrame, ModuleLoading } from './ModuleFrame';
import { useModuleData } from './useModuleData';
import { fetchErrorHint } from './aviationFormat';
import { WeatherIcon } from './WeatherIcon';
import { pickTimeZone } from './time';
import './HourlyForecastModule.css';

interface HourlyPoint {
  time: string; // ISO instant, start of the hour
  temperature: number;
  apparentTemperature: number;
  precipitationProbability: number | null;
  precipitation: number;
  weatherCode: number;
  description: string;
  isDay: boolean;
  windSpeed: number;
}

interface HourlyResponse {
  hours: HourlyPoint[];
  nextPrecipitation: { startsInMinutes: number | null; endsInMinutes: number | null };
  units: 'imperial' | 'metric';
  timezone: string;
  fetchedAt: string;
}

const FIT: Record<string, number> = { medium: 5, wide: 8, large: 12, full: 12 };

function isSnow(code: number): boolean {
  return (code >= 71 && code <= 77) || code === 85 || code === 86;
}

function duration(minutes: number): string {
  if (minutes < 60) return `${Math.max(1, minutes)} min`;
  const h = Math.floor(minutes / 60);
  const m = Math.round((minutes % 60) / 5) * 5;
  return m ? `${h} hr ${m} min` : `${h} hr`;
}

/** "Rain starting in 25 min" / "Rain for the next 40 min" / null when dry. */
function precipSummary(data: HourlyResponse): string | null {
  const { startsInMinutes, endsInMinutes } = data.nextPrecipitation ?? {};
  if (startsInMinutes === null || startsInMinutes === undefined) return null;
  const kind = data.hours.slice(0, 3).some((h) => isSnow(h.weatherCode)) ? 'Snow' : 'Rain';
  if (startsInMinutes > 0) return `${kind} starting in ${duration(startsInMinutes)}`;
  if (endsInMinutes !== null && endsInMinutes !== undefined) {
    return `${kind} for the next ${duration(endsInMinutes)}`;
  }
  return kind === 'Snow' ? 'Snowing now' : 'Raining now';
}

export function HourlyForecastModule({ config, size, latitude, longitude, timezone }: ModuleProps) {
  const location = resolveLocation(config, { latitude, longitude, timezone });
  const units = config.units === 'metric' ? 'metric' : 'imperial';
  const hours = Math.min(12, Math.max(4, Number(config.hours) || 8));
  const url = location
    ? `/api/weather/hourly?lat=${location.latitude.toFixed(3)}&lon=${location.longitude.toFixed(3)}&units=${units}&hours=${hours}`
    : null;
  const { data, loading, error, isStale, lastUpdated } = useModuleData<HourlyResponse>(url, {
    refreshMs: 10 * 60_000,
  });

  const tz = pickTimeZone(data?.timezone, location?.timezone);
  const hourFormatter = useMemo(
    () => new Intl.DateTimeFormat(undefined, { timeZone: tz, hour: 'numeric' }),
    [tz]
  );

  const shown = (data?.hours ?? []).slice(0, Math.min(hours, FIT[size] ?? 8));
  const twoRows = size === 'large' && shown.length > 6;
  const summary = data ? precipSummary(data) : null;

  return (
    <ModuleFrame
      title="Hourly"
      accent={location?.city}
      meta={data ? <Age at={lastUpdated} stale={isStale} /> : undefined}
      className={`hf hf-${size}${twoRows ? ' hf-two-rows' : ''}`}
    >
      {!location ? (
        <ModuleEmpty title="No location set" hint="Set a location in the app" />
      ) : loading ? (
        <ModuleLoading />
      ) : !data ? (
        <ModuleError
          title="Forecast unavailable"
          hint={fetchErrorHint(error, 'No data for this location')}
        />
      ) : shown.length === 0 ? (
        <ModuleEmpty title="No forecast" />
      ) : (
        <>
          {summary && <div className="hf-summary">{summary}</div>}
          <div
            className="hf-grid"
            style={
              twoRows
                ? { gridTemplateColumns: `repeat(${Math.ceil(shown.length / 2)}, minmax(0, 1fr))` }
                : undefined
            }
          >
            {shown.map((h, i) => (
              <div key={h.time} className={`hf-hour${i === 0 ? ' now' : ''}`}>
                <span className="hf-name">
                  {i === 0 ? 'Now' : hourFormatter.format(new Date(h.time))}
                </span>
                <WeatherIcon
                  code={h.weatherCode}
                  isDay={h.isDay}
                  className="hf-icon"
                  title={h.description}
                />
                <span className="hf-temp mono">{Math.round(h.temperature)}°</span>
                <span className="hf-precip mono">
                  {h.precipitationProbability ? `${Math.round(h.precipitationProbability)}%` : ''}
                </span>
              </div>
            ))}
          </div>
        </>
      )}
    </ModuleFrame>
  );
}
