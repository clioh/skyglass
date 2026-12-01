/**
 * Chores API Routes (data/chores.json)
 * Every change broadcasts WS { type: 'chores', data: { count } }.
 * "Today" is the date in the mirror's timezone (config location.timezone),
 * the same key reminders use. Assignees are mirror users (GET /api/users);
 * a chore whose person was deleted is reported as unassigned.
 */

import { Router, type Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import type { z } from 'zod';
import { validateBody } from '../middleware/validate.js';
import {
  choreDoneSchema,
  createChoreSchema,
  reminderScheduleSchema,
  updateChoreSchema,
} from '../validation/schemas.js';
import type { ReminderSchedule } from '../services/reminders.js';
import {
  ChoreDateError,
  ChoreLimitError,
  ChoreNotFoundError,
  ChoreStore,
  choresForDay,
  resolveAssignee,
  type Chore,
} from '../services/chores.js';
import { getAllUsers } from '../db/index.js';
import { todayIn } from '../calendar/time.js';
import { calendarService } from '../calendar/instance.js';
import { isSafeId } from '../validation/safe-id.js';
import { broadcast } from '../server.js';

const router = Router();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '../../../../data');
const store = new ChoreStore(path.join(DATA_DIR, 'chores.json'));

function today(): string {
  return todayIn(calendarService.syncSettings().timezone);
}

/** A weekly schedule sent without an anchor counts this week as "on". */
function withAnchor(s: z.infer<typeof reminderScheduleSchema>): ReminderSchedule {
  if (s.type !== 'weekly') return s;
  return { ...s, anchor: s.anchor ?? today() };
}

function users(): Array<{ id: string; name: string }> {
  return getAllUsers().map((u) => ({ id: u.id, name: u.name }));
}

function view(chore: Chore): Chore {
  return resolveAssignee(chore, new Set(users().map((u) => u.id)));
}

function notify(): void {
  broadcast('chores', { count: store.list().length });
}

/** 400 unless `assigneeId` is null/absent or a mirror user. */
function unknownAssignee(assigneeId: string | null | undefined, res: Response): boolean {
  if (assigneeId == null || users().some((u) => u.id === assigneeId)) return false;
  res.status(400).json({ error: 'Unknown person' });
  return true;
}

function handleError(error: unknown, res: Response): void {
  if (error instanceof ChoreNotFoundError) {
    res.status(404).json({ error: error.message });
  } else if (error instanceof ChoreLimitError || error instanceof ChoreDateError) {
    res.status(400).json({ error: error.message });
  } else {
    console.error('Chores route error:', error);
    res.status(500).json({ error: 'Failed to update chores' });
  }
}

router.get('/', (_req, res) => {
  const ids = new Set(users().map((u) => u.id));
  res.json({ items: store.list().map((c) => resolveAssignee(c, ids)) });
});

router.get('/today', (_req, res) => {
  res.json(choresForDay(store.list(), users(), today()));
});

router.post('/', validateBody(createChoreSchema), (req, res) => {
  const body = req.body as z.infer<typeof createChoreSchema>;
  if (unknownAssignee(body.assigneeId, res)) return;
  try {
    const item = store.add({ ...body, schedule: withAnchor(body.schedule) }, today());
    notify();
    res.status(201).json({ item });
  } catch (error) {
    handleError(error, res);
  }
});

router.patch('/:id', validateBody(updateChoreSchema), (req, res) => {
  if (!isSafeId(req.params.id)) return res.status(400).json({ error: 'Invalid id' });
  const body = req.body as z.infer<typeof updateChoreSchema>;
  if (unknownAssignee(body.assigneeId, res)) return;
  try {
    const item = store.update(
      req.params.id,
      { ...body, schedule: body.schedule ? withAnchor(body.schedule) : undefined },
      today()
    );
    notify();
    res.json({ item: view(item) });
  } catch (error) {
    handleError(error, res);
  }
});

router.put('/:id/done', validateBody(choreDoneSchema), (req, res) => {
  if (!isSafeId(req.params.id)) return res.status(400).json({ error: 'Invalid id' });
  const { date, done } = req.body as z.infer<typeof choreDoneSchema>;
  try {
    const todayKey = today();
    const item = store.setDone(req.params.id, date, done, todayKey);
    notify();
    // `today` lets the phone notice the mirror's date rolled over (same key as GET /today).
    res.json({ item: view(item), today: todayKey });
  } catch (error) {
    handleError(error, res);
  }
});

router.delete('/:id', (req, res) => {
  if (!isSafeId(req.params.id)) return res.status(400).json({ error: 'Invalid id' });
  try {
    store.remove(req.params.id, today());
    notify();
    res.json({ success: true });
  } catch (error) {
    handleError(error, res);
  }
});

export default router;
