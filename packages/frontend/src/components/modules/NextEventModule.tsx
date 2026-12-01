/**
 * Next Event — one big tile for the next thing on the calendar (or the one
 * under way), readable from across the room. Same data as the Schedule
 * widget (/api/schedule, or /api/schedule/flights in flights mode).
 */

import { useMemo } from 'react';
import { ModuleProps } from './index';
import { Age, ModuleEmpty, ModuleError, ModuleFrame, ModuleLoading } from './ModuleFrame';
import { useModuleData } from './useModuleData';
import { useWsEvent } from './useWsEvent';
import { dayKey, daysBetween, pickTimeZone, useNow } from './time';
import {
  addDays,
  calendarColor,
  keyToUtcNoon,
  placeEvents,
  PlacedEvent,
  reauthNotice,
  ScheduleAccount,
  ScheduleEvent,
} from './scheduleDays';
import './NextEventModule.css';

interface ScheduleResponse {
  events?: ScheduleEvent[];
  flights?: ScheduleEvent[];
  accounts?: ScheduleAccount[];
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/**
 * The event to show and the one after it. A timed event under way wins (the
 * most recently started if several overlap); otherwise the next in Schedule
 * order. All-day events take part only when `includeAllDay` is set.
 */
function pickNext(
  events: ScheduleEvent[],
  now: Date,
  tz: string | undefined,
  includeAllDay: boolean
): { current: PlacedEvent | null; then: PlacedEvent | null; inProgress: boolean } {
  const nowMs = now.getTime();
  const placed = placeEvents(events, now, tz).filter((p) => includeAllDay || p.lastDay === null);
  const running = placed.filter((p) => p.lastDay === null && p.startMs <= nowMs);
  const upcoming = placed.filter((p) => !(p.lastDay === null && p.startMs <= nowMs));
  if (running.length > 0) {
    const current = running.reduce((a, b) => (b.startMs > a.startMs ? b : a));
    return { current, then: upcoming[0] ?? null, inProgress: true };
  }
  return { current: upcoming[0] ?? null, then: upcoming[1] ?? null, inProgress: false };
}

function isFlight(event: ScheduleEvent): boolean {
  return Boolean(event.isFlightDuty && (event.flightNumber || event.departure));
}

function plainTitle(event: ScheduleEvent): string {
  if (isFlight(event)) {
    const route = event.departure && event.arrival ? `${event.departure} → ${event.arrival}` : '';
    return [event.flightNumber, route].filter(Boolean).join(' ') || event.title || 'Flight';
  }
  return event.title?.trim() || 'Busy';
}

/** "in 25 min" / "in 2 h 10 min". */
function inDuration(minutes: number): string {
  if (minutes < 60) return `in ${Math.max(1, minutes)} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `in ${h} h ${m} min` : `in ${h} h`;
}

export function NextEventModule({ config, size, timezone }: ModuleProps) {
  const flightsOnly = config.mode === 'flights';
  const includeAllDay = config.includeAllDay === true;
  const daysAhead = clampNumber(config.daysAhead, 7, 1, 30);
  const tz = pickTimeZone(timezone);

  const url = flightsOnly
    ? `/api/schedule/flights?days=${daysAhead}`
    : `/api/schedule?days=${daysAhead}`;
  const { data, loading, error, isStale, lastUpdated, refresh } = useModuleData<ScheduleResponse>(
    url,
    { refreshMs: 5 * 60_000 }
  );

  useWsEvent('calendar', () => {
    void refresh();
  });

  // Minute ticks keep "in 25 min" current and move on when an event ends.
  const now = useNow(60_000);

  const timeFormatter = useMemo(
    () => new Intl.DateTimeFormat(undefined, { timeZone: tz, hour: 'numeric', minute: '2-digit' }),
    [tz]
  );
  const weekdayFormatter = useMemo(
    () => new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', weekday: 'short' }),
    []
  );
  const shortDateFormatter = useMemo(
    () => new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', month: 'short', day: 'numeric' }),
    []
  );

  const todayKey = dayKey(now, tz);
  const allEvents = useMemo(() => {
    const list = data?.events ?? data?.flights;
    return Array.isArray(list) ? list : [];
  }, [data]);

  const { current, then, inProgress } = useMemo(
    () => pickNext(allEvents, now, tz, includeAllDay),
    [allEvents, now, tz, includeAllDay]
  );

  const formatTime = (ms: number) => timeFormatter.format(ms);
  const parse = (iso: string | null | undefined) => {
    const t = iso ? Date.parse(iso) : NaN;
    return Number.isFinite(t) ? t : null;
  };

  /** "Today" / "Tomorrow" / "Thu" / "Mar 14" for a day key. */
  const dayLabel = (key: string) => {
    const offset = daysBetween(todayKey, key);
    if (offset <= 0) return 'Today';
    if (offset === 1) return 'Tomorrow';
    const date = keyToUtcNoon(key);
    return offset < 7 ? weekdayFormatter.format(date) : shortDateFormatter.format(date);
  };

  /** Day prefix for an instant that is not today ("Tomorrow ", "Thu "), else "". */
  const dayPrefix = (ms: number) => {
    const key = dayKey(new Date(ms), tz);
    return key === todayKey ? '' : `${dayLabel(key)} `;
  };

  const relativeLine = (row: PlacedEvent): string => {
    if (row.lastDay !== null) return dayLabel(row.day);
    const end = parse(row.event.endTime);
    if (inProgress && row === current) {
      return end && end > row.startMs ? `Now · until ${dayPrefix(end)}${formatTime(end)}` : 'Now';
    }
    const minutes = Math.ceil((row.startMs - now.getTime()) / 60_000);
    const startKey = dayKey(new Date(row.startMs), tz);
    if (minutes < 60 || startKey === todayKey) return inDuration(minutes);
    return `${dayLabel(startKey)} ${formatTime(row.startMs)}`;
  };

  const timeLine = (row: PlacedEvent): string => {
    if (row.lastDay !== null) {
      if (row.lastDay <= row.day) return 'All day';
      const offset = daysBetween(todayKey, row.lastDay);
      return `All day · through ${offset === 1 ? 'tomorrow' : dayLabel(row.lastDay)}`;
    }
    const end = parse(row.event.endTime);
    const start = formatTime(row.startMs);
    if (!end || end <= row.startMs) return start;
    const sameDay = dayKey(new Date(end), tz) === dayKey(new Date(row.startMs), tz);
    return `${start} – ${sameDay ? '' : dayPrefix(end)}${formatTime(end)}`;
  };

  const thenLine = (row: PlacedEvent): string => {
    const when =
      row.lastDay !== null
        ? dayLabel(row.day)
        : `${dayPrefix(row.startMs)}${formatTime(row.startMs)}`;
    return `${plainTitle(row.event)} · ${when}`;
  };

  const accounts = flightsOnly ? undefined : data?.accounts;
  const notConnected =
    Array.isArray(accounts) && accounts.length === 0 && !allEvents.some((e) => e?.isFlightDuty);
  const reauth = reauthNotice(accounts);

  const title = flightsOnly ? 'Next Flight' : 'Next';
  const meta = <Age at={lastUpdated} stale={isStale} />;
  const showThen = size === 'wide' || size === 'medium';

  let body;
  if (loading) {
    body = <ModuleLoading />;
  } else if (!data && error) {
    body = <ModuleError title="Schedule unavailable" hint="Will retry shortly" />;
  } else if (notConnected) {
    body = (
      <ModuleEmpty
        title="No calendars connected"
        hint="Add one in the SkyGlass app under Calendars"
      />
    );
  } else if (!current) {
    const through = addDays(todayKey, daysAhead - 1);
    body = (
      <ModuleEmpty
        title={flightsOnly ? 'No flights coming up' : 'Nothing coming up'}
        hint={`through ${shortDateFormatter.format(keyToUtcNoon(through))}`}
      />
    );
  } else {
    const event = current.event;
    const flight = isFlight(event);
    const color = flight ? null : calendarColor(event.color);
    const report = flight ? parse(event.reportTime) : null;
    const location =
      !flight && size !== 'small' && typeof event.location === 'string'
        ? event.location.trim()
        : '';
    body = (
      <div className="ne-main">
        <div className="ne-event">
          <span
            className={`ne-mark${color ? ' colored' : ''}`}
            style={color ? { backgroundColor: color } : undefined}
            title={event.calendarName ?? undefined}
            aria-hidden="true"
          />
          <div className="ne-text">
            {flight ? (
              <div className="ne-title ne-title-flight">
                {event.flightNumber && <span className="ne-flight">{event.flightNumber}</span>}
                {event.departure && event.arrival && (
                  <span className="ne-route">
                    {event.departure} → {event.arrival}
                  </span>
                )}
              </div>
            ) : (
              <div className="ne-title">{plainTitle(event)}</div>
            )}
            <div className={`ne-when${inProgress ? ' now' : ''}`}>{relativeLine(current)}</div>
            {size !== 'small' && (
              <div className="ne-details">
                <span className="ne-time">{timeLine(current)}</span>
                {report !== null && <span className="ne-report">Report {formatTime(report)}</span>}
                {location && <span className="ne-location">{location}</span>}
              </div>
            )}
          </div>
        </div>
        {showThen && then && <div className="ne-then">Then: {thenLine(then)}</div>}
      </div>
    );
  }

  const footer = reauth && !loading ? <span className="ne-notice">{reauth}</span> : undefined;

  return (
    <ModuleFrame title={title} meta={meta} className={`ne ne-${size}`} footer={footer}>
      {body}
    </ModuleFrame>
  );
}
