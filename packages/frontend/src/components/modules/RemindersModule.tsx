/**
 * Reminders — recurring household reminders managed from the phone (bin day,
 * medication, chores). The backend works out each reminder's next date in the
 * mirror's timezone; this widget only decides what is relevant now:
 *
 * 1. due today (primary text, labelled with its time or "Today"),
 * 2. inside its lead window ("Tomorrow", "Thu", "in 7 days"),
 * 3. with `showUpcoming`, the rest of the `daysAhead` window, dimmed.
 *
 * Refreshes on the `reminders` WebSocket event and every 5 minutes, which also
 * rolls the list over after midnight.
 */

import { useMemo } from 'react';
import { ModuleProps } from './index';
import { ModuleEmpty, ModuleError, ModuleFrame, ModuleLoading } from './ModuleFrame';
import { useModuleData } from './useModuleData';
import { useWsEvent } from './useWsEvent';
import './RemindersModule.css';

interface UpcomingReminder {
  id: string;
  text: string;
  date: string;
  time: string | null;
  daysUntil: number;
  leadDays: number;
}

interface UpcomingResponse {
  today: string;
  upcoming: UpcomingReminder[];
  fetchedAt?: string;
}

type Tier = 'today' | 'soon' | 'later';

/** Rows that fit without clipping, per size (wide shows two columns). */
const ROW_CAP: Record<string, number> = { small: 2, medium: 4, tall: 6, wide: 4 };

/** Longest lead window a reminder can have (backend MAX_LEAD_DAYS). */
const MAX_LEAD_DAYS = 7;

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** 'YYYY-MM-DD' → noon UTC, so a UTC formatter names the right day. */
function keyToUtcNoon(key: string): Date {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12));
}

/** 'HH:MM' → a Date whose UTC wall clock shows that time. */
function timeToUtc(time: string): Date {
  const [h, m] = time.split(':').map(Number);
  return new Date(Date.UTC(2000, 0, 1, h, m));
}

export function RemindersModule({ config, size }: ModuleProps) {
  const title =
    typeof config.title === 'string' && config.title.trim() ? config.title.trim() : 'Reminders';
  const daysAhead = clampNumber(config.daysAhead, 7, 1, 30);
  const showUpcoming = config.showUpcoming !== false;
  const maxItems = Math.min(clampNumber(config.maxItems, 6, 1, 12), ROW_CAP[size] ?? 4);

  // Always look far enough ahead to see every lead window, even with a short daysAhead.
  const fetchDays = Math.max(daysAhead, MAX_LEAD_DAYS + 1);
  const { data, loading, error, refresh } = useModuleData<UpcomingResponse>(
    `/api/reminders/upcoming?days=${fetchDays}`,
    { refreshMs: 5 * 60_000 }
  );
  useWsEvent('reminders', () => {
    void refresh();
  });

  const timeFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', hour: 'numeric', minute: '2-digit' }),
    []
  );
  const weekdayFormatter = useMemo(
    () => new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', weekday: 'short' }),
    []
  );

  const rows = useMemo(() => {
    const list = Array.isArray(data?.upcoming) ? data.upcoming : [];
    const out: Array<UpcomingReminder & { tier: Tier }> = [];
    for (const r of list) {
      if (!r || typeof r.daysUntil !== 'number') continue;
      const tier: Tier =
        r.daysUntil <= 0 ? 'today' : r.daysUntil <= (r.leadDays ?? 0) ? 'soon' : 'later';
      if (tier === 'later' && (!showUpcoming || r.daysUntil >= daysAhead)) continue;
      out.push({ ...r, tier });
    }
    // The backend sorts by date; keep that order within each tier.
    const rank: Record<Tier, number> = { today: 0, soon: 1, later: 2 };
    return out.sort((a, b) => rank[a.tier] - rank[b.tier]);
  }, [data, showUpcoming, daysAhead]);

  const shown = rows.slice(0, maxItems);
  const hidden = rows.length - shown.length;
  const dueToday = rows.filter((r) => r.tier === 'today').length;

  const label = (r: UpcomingReminder): string => {
    if (r.daysUntil <= 0) return r.time ? timeFormatter.format(timeToUtc(r.time)) : 'Today';
    if (r.daysUntil === 1) return 'Tomorrow';
    if (r.daysUntil < 7) return weekdayFormatter.format(keyToUtcNoon(r.date));
    return `in ${r.daysUntil} days`;
  };

  let body;
  if (loading) {
    body = <ModuleLoading />;
  } else if (!data && error) {
    body = <ModuleError title="Reminders unavailable" hint="Will retry shortly" />;
  } else if (shown.length === 0) {
    const none = !Array.isArray(data?.upcoming) || data.upcoming.length === 0;
    body = <ModuleEmpty title="Nothing due" hint={none ? 'Add reminders in the app' : undefined} />;
  } else {
    body = (
      <ul className={`rem-list${size === 'wide' ? ' rem-list-cols' : ''}`}>
        {shown.map((r) => (
          <li key={r.id} className={`rem-item ${r.tier}`}>
            <span className="rem-when">{label(r)}</span>
            <span className="rem-text">{r.text}</span>
          </li>
        ))}
      </ul>
    );
  }

  const meta = dueToday > 0 ? <span className="mf-meta">{dueToday}</span> : null;

  return (
    <ModuleFrame
      title={title}
      meta={meta}
      className="rem"
      footer={hidden > 0 ? `+${hidden} more` : undefined}
    >
      {body}
    </ModuleFrame>
  );
}
