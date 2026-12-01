/**
 * Meal plan — what's for dinner (or every meal) over the next few days,
 * planned from the phone. Today is emphasised; the following days are quiet.
 * A day or meal with nothing planned shows a dash.
 *
 * The first day is the mirror's local date, so the request URL changes at
 * midnight and the widget refetches then. Also refreshes on the `meals`
 * WebSocket event and every 5 minutes.
 */

import { useMemo } from 'react';
import { ModuleProps } from './index';
import { ModuleError, ModuleFrame, ModuleLoading } from './ModuleFrame';
import { dayKey, pickTimeZone, useNow } from './time';
import { useModuleData } from './useModuleData';
import { useWsEvent } from './useWsEvent';
import './MealPlanModule.css';

type Meal = 'breakfast' | 'lunch' | 'dinner';

interface MealDay {
  date: string;
  breakfast?: string | null;
  lunch?: string | null;
  dinner?: string | null;
}

interface MealsResponse {
  from: string;
  days: MealDay[];
}

const MEALS: Meal[] = ['breakfast', 'lunch', 'dinner'];
const MEAL_LABEL: Record<Meal, string> = {
  breakfast: 'Breakfast',
  lunch: 'Lunch',
  dinner: 'Dinner',
};
const DASH = '–';

/** Days that fit without clipping, per size and mode. Wide lays days out as columns. */
const DAY_CAP: Record<'dinner' | 'all', Record<string, number>> = {
  dinner: { small: 3, medium: 5, tall: 7, wide: 5, large: 7 },
  all: { small: 1, medium: 2, tall: 3, wide: 4, large: 3 },
};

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

/** Day key `offset` days after `key`. */
function addDays(key: string, offset: number): string {
  return new Date(keyToUtcNoon(key).getTime() + offset * 86_400_000).toISOString().slice(0, 10);
}

function mealText(day: MealDay | undefined, meal: Meal): string | null {
  const v = day?.[meal];
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

export function MealPlanModule({ config, size, timezone }: ModuleProps) {
  const title =
    typeof config.title === 'string' && config.title.trim() ? config.title.trim() : 'Meal plan';
  const mode: 'dinner' | 'all' = config.meals === 'all' ? 'all' : 'dinner';
  const wanted = clampNumber(config.days, 5, 1, 7);
  const dayCount = Math.min(wanted, DAY_CAP[mode][size] ?? 3);
  const wide = size === 'wide';

  const today = dayKey(useNow(60_000), pickTimeZone(timezone));
  const { data, loading, error, refresh } = useModuleData<MealsResponse>(
    `/api/meals?from=${today}&days=${dayCount}`,
    { refreshMs: 5 * 60_000 }
  );
  useWsEvent('meals', () => {
    void refresh();
  });

  const weekdayFormatter = useMemo(
    () => new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', weekday: 'short' }),
    []
  );

  // Build the dates locally so a missing day in the response still shows a dash.
  const byDate = new Map<string, MealDay>();
  for (const d of Array.isArray(data?.days) ? data.days : []) {
    if (d && typeof d.date === 'string') byDate.set(d.date, d);
  }
  const dates = Array.from({ length: dayCount }, (_, i) => addDays(today, i));
  const label = (key: string, i: number) =>
    i === 0 ? 'Today' : weekdayFormatter.format(keyToUtcNoon(key));

  let body;
  if (loading) {
    body = <ModuleLoading />;
  } else if (!data && error) {
    body = <ModuleError title="Meal plan unavailable" hint="Will retry shortly" />;
  } else if (mode === 'dinner') {
    body = (
      <ul className={`meals-list${wide ? ' meals-cols' : ''}`}>
        {dates.map((key, i) => {
          const text = mealText(byDate.get(key), 'dinner');
          return (
            <li key={key} className={`meals-day${i === 0 ? ' today' : ''}`}>
              <span className="meals-when">{label(key, i)}</span>
              <span className={`meals-text${text ? '' : ' none'}`}>{text ?? DASH}</span>
            </li>
          );
        })}
      </ul>
    );
  } else {
    body = (
      <ul className={`meals-list meals-all${wide ? ' meals-cols' : ''}`}>
        {dates.map((key, i) => {
          const day = byDate.get(key);
          const planned = MEALS.filter((m) => mealText(day, m));
          return (
            <li key={key} className={`meals-block${i === 0 ? ' today' : ''}`}>
              <span className="meals-when">{label(key, i)}</span>
              {planned.length === 0 ? (
                <span className="meals-text none">{DASH}</span>
              ) : (
                <dl className="meals-rows">
                  {MEALS.map((m) => {
                    const text = mealText(day, m);
                    return (
                      <div key={m} className="meals-row">
                        <dt className="meals-meal">{MEAL_LABEL[m]}</dt>
                        <dd className={`meals-text${text ? '' : ' none'}`}>{text ?? DASH}</dd>
                      </div>
                    );
                  })}
                </dl>
              )}
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <ModuleFrame title={title} className="meals">
      {body}
    </ModuleFrame>
  );
}
