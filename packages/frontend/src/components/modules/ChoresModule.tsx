/**
 * Chores — today's repeating chores grouped by person, ticked off from the
 * phone. The backend works out which chores fall on today (mirror timezone)
 * and whether each is done; this widget only lays them out:
 *
 * - open chores first within each person, done ones dimmed with a check
 *   (hidden with `showDone: false`),
 * - unassigned chores (userId null) under "Anyone",
 * - a quiet "All done" once nothing is left.
 *
 * Refetches on the `chores` WebSocket event, every 5 minutes, and when the
 * local day changes so the list rolls over at midnight.
 */

import { useEffect, useRef } from 'react';
import { CheckGlyph } from './CheckGlyph';
import { ModuleProps } from './index';
import { ModuleEmpty, ModuleError, ModuleFrame, ModuleLoading } from './ModuleFrame';
import { dayKey, pickTimeZone, useNow } from './time';
import { useModuleData } from './useModuleData';
import { useWsEvent } from './useWsEvent';
import './ChoresModule.css';

interface TodayChore {
  id: string;
  text: string;
  done: boolean;
}

interface ChorePerson {
  userId: string | null;
  name: string;
  chores: TodayChore[];
}

interface ChoresTodayResponse {
  today: string;
  people: ChorePerson[];
}

/** Lines (person headings + chores) that fit without clipping, per size. Wide is two columns. */
const LINE_CAP: Record<string, number> = { small: 3, medium: 5, tall: 9, wide: 6, large: 9 };

interface Group {
  key: string;
  name: string;
  chores: TodayChore[];
}

export function ChoresModule({ config, size, timezone }: ModuleProps) {
  const title =
    typeof config.title === 'string' && config.title.trim() ? config.title.trim() : 'Chores';
  const showDone = config.showDone !== false;
  const lineCap = LINE_CAP[size] ?? 5;

  const { data, loading, error, refresh } = useModuleData<ChoresTodayResponse>(
    '/api/chores/today',
    { refreshMs: 5 * 60_000 }
  );
  useWsEvent('chores', () => {
    void refresh();
  });

  // Roll over at midnight without waiting for the next poll.
  const today = dayKey(useNow(60_000), pickTimeZone(timezone));
  const dayRef = useRef(today);
  useEffect(() => {
    if (dayRef.current === today) return;
    dayRef.current = today;
    void refresh();
  }, [today, refresh]);

  const people = Array.isArray(data?.people) ? data.people : [];
  let total = 0;
  let openCount = 0;
  const groups: Group[] = [];
  for (const p of people) {
    const chores = (Array.isArray(p?.chores) ? p.chores : []).filter(
      (c) => c && typeof c.text === 'string'
    );
    total += chores.length;
    const open = chores.filter((c) => !c.done);
    openCount += open.length;
    const visible = showDone ? [...open, ...chores.filter((c) => c.done)] : open;
    if (visible.length === 0) continue;
    const name =
      p.userId === null ? 'Anyone' : typeof p.name === 'string' && p.name.trim() ? p.name : '?';
    groups.push({ key: p.userId ?? '__anyone', name, chores: visible });
  }

  // Fill the line budget: a heading costs one line and is only placed with at least one chore.
  const shown: Group[] = [];
  let budget = lineCap;
  let visibleTotal = 0;
  for (const g of groups) {
    visibleTotal += g.chores.length;
    if (budget < 2) continue;
    const take = g.chores.slice(0, budget - 1);
    shown.push({ ...g, chores: take });
    budget -= take.length + 1;
  }
  const shownCount = shown.reduce((n, g) => n + g.chores.length, 0);
  const hidden = visibleTotal - shownCount;

  let body;
  if (loading) {
    body = <ModuleLoading />;
  } else if (!data && error) {
    body = <ModuleError title="Chores unavailable" hint="Will retry shortly" />;
  } else if (total === 0) {
    body = <ModuleEmpty title="No chores today" />;
  } else if (openCount === 0) {
    body = <ModuleEmpty title="All done" />;
  } else {
    body = (
      <ul className={`chores-groups${size === 'wide' ? ' chores-cols' : ''}`}>
        {shown.map((g) => (
          <li key={g.key} className="chores-group">
            <span className="chores-person">{g.name}</span>
            <ul className="chores-list">
              {g.chores.map((c) => (
                <li key={c.id} className={`chores-item${c.done ? ' done' : ''}`}>
                  <CheckGlyph done={c.done} />
                  <span className="chores-text">{c.text}</span>
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    );
  }

  const meta = openCount > 0 ? <span className="mf-meta">{openCount}</span> : null;

  return (
    <ModuleFrame
      title={title}
      meta={meta}
      className="chores"
      footer={hidden > 0 ? `+${hidden} more` : undefined}
    >
      {body}
    </ModuleFrame>
  );
}
