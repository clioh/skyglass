/**
 * Birthdays — upcoming birthdays added in the phone app plus birthday events
 * from connected calendars (/api/birthdays/upcoming). A birthday today is
 * the hero; the rest are rows. Refreshes every 10 minutes so the list rolls
 * over at midnight, and at once when the list or a calendar changes.
 */

import { useMemo } from 'react';
import { ModuleProps } from './index';
import { Age, ModuleEmpty, ModuleError, ModuleFrame, ModuleLoading } from './ModuleFrame';
import { useModuleData } from './useModuleData';
import { useWsEvent } from './useWsEvent';
import { keyToUtcNoon } from './scheduleDays';
import './BirthdaysModule.css';

interface UpcomingBirthday {
  id: string;
  name: string;
  date: string;
  daysUntil: number;
  age: number | null;
  source: 'manual' | 'calendar';
}

interface UpcomingResponse {
  today?: string;
  birthdays?: UpcomingBirthday[];
}

/** Rows that fit under a hero / without one, per size. */
const ROWS_WITH_HERO: Record<string, number> = { small: 0, medium: 2, tall: 4, wide: 3 };
const ROWS_ALONE: Record<string, number> = { small: 0, medium: 4, tall: 7, wide: 6 };

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function BirthdaysModule({ config, size }: ModuleProps) {
  const daysAhead = clampNumber(config.daysAhead, 30, 7, 90);
  const maxItems = clampNumber(config.maxItems, 5, 1, 10);
  const showAge = config.showAge !== false;

  const { data, loading, error, isStale, lastUpdated, refresh } = useModuleData<UpcomingResponse>(
    `/api/birthdays/upcoming?days=${daysAhead}`,
    { refreshMs: 10 * 60_000 }
  );
  useWsEvent('birthdays', () => {
    void refresh();
  });
  useWsEvent('calendar', () => {
    void refresh();
  });

  // Dates are floating calendar days: label them in UTC from noon UTC.
  const weekdayFormatter = useMemo(
    () => new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', weekday: 'short' }),
    []
  );
  const shortDateFormatter = useMemo(
    () => new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', month: 'short', day: 'numeric' }),
    []
  );

  const all = useMemo(
    () =>
      (Array.isArray(data?.birthdays) ? data.birthdays : []).filter(
        (b) => b && typeof b.name === 'string' && Number.isFinite(b.daysUntil)
      ),
    [data]
  );

  const whenLabel = (b: UpcomingBirthday): string => {
    if (b.daysUntil <= 0) return 'Today';
    if (b.daysUntil === 1) return 'Tomorrow';
    const date = keyToUtcNoon(b.date);
    return b.daysUntil < 7 ? weekdayFormatter.format(date) : shortDateFormatter.format(date);
  };
  const ageText = (b: UpcomingBirthday) =>
    showAge && typeof b.age === 'number' && b.age > 0 ? `turns ${b.age}` : null;

  const meta = <Age at={lastUpdated} stale={isStale} />;

  let body;
  if (loading) {
    body = <ModuleLoading />;
  } else if (!data && error) {
    body = <ModuleError title="Birthdays unavailable" hint="Will retry shortly" />;
  } else if (all.length === 0) {
    body = <ModuleEmpty title="No birthdays soon" hint="Add birthdays in the app" />;
  } else {
    const pool = all.slice(0, maxItems);
    const hero = pool[0].daysUntil <= 0 ? pool[0] : null;
    const rest = hero ? pool.slice(1) : pool;
    const cap = (hero ? ROWS_WITH_HERO : ROWS_ALONE)[size] ?? 4;

    if (size === 'small') {
      // One person only: today's, else the next one.
      const b = pool[0];
      const age = ageText(b);
      const sub =
        b.daysUntil <= 0
          ? ['Today', age].filter(Boolean).join(' · ')
          : [whenLabel(b), b.daysUntil >= 2 ? `in ${b.daysUntil} days` : null, age]
              .filter(Boolean)
              .join(' · ');
      body = (
        <div className={`bd-hero${b.daysUntil <= 0 ? ' today' : ''}`}>
          <div className="bd-hero-name">{b.name}</div>
          <div className="bd-hero-sub">{sub}</div>
        </div>
      );
    } else {
      const rows = rest.slice(0, cap);
      const heroAge = hero ? ageText(hero) : null;
      body = (
        <div className={`bd-main${hero ? ' has-hero' : ''}`}>
          {hero && (
            <div className="bd-hero today">
              <div className="bd-hero-name">{hero.name}</div>
              <div className="bd-hero-sub">{['Today', heroAge].filter(Boolean).join(' · ')}</div>
            </div>
          )}
          {rows.length > 0 && (
            <ul className={`bd-list${!hero && size === 'wide' ? ' bd-list-cols' : ''}`}>
              {rows.map((b) => {
                const age = ageText(b);
                return (
                  <li key={`${b.id}-${b.date}`} className="bd-row">
                    <span className="bd-name">{b.name}</span>
                    <span className={`bd-when${b.daysUntil <= 0 ? ' today' : ''}`}>
                      {whenLabel(b)}
                    </span>
                    <span className="bd-in">
                      {b.daysUntil >= 2 ? `in ${b.daysUntil} days` : ''}
                    </span>
                    <span className="bd-age">{age ?? ''}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      );
    }
  }

  return (
    <ModuleFrame title="Birthdays" meta={meta} className={`bd bd-${size}`}>
      {body}
    </ModuleFrame>
  );
}
