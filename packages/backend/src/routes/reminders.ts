/**
 * Reminders API Routes (data/reminders.json)
 * Every change broadcasts WS { type: 'reminders', data: { count } }.
 * "Today" is the date in the mirror's timezone (config location.timezone).
 */

import { Router } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import type { z } from 'zod';
import { validateBody, validateQuery } from '../middleware/validate.js';
import {
  createReminderSchema,
  reminderScheduleSchema,
  updateReminderSchema,
  upcomingRemindersQuerySchema,
} from '../validation/schemas.js';
import {
  ReminderLimitError,
  ReminderNotFoundError,
  ReminderStore,
  upcomingReminders,
  type ReminderSchedule,
} from '../services/reminders.js';
import { todayIn } from '../calendar/time.js';
import { calendarService } from '../calendar/instance.js';
import { isSafeId } from '../validation/safe-id.js';
import { broadcast } from '../server.js';

const router = Router();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '../../../../data');
const store = new ReminderStore(path.join(DATA_DIR, 'reminders.json'));

function today(): string {
  return todayIn(calendarService.syncSettings().timezone);
}

/** A weekly schedule sent without an anchor counts this week as "on". */
function withAnchor(s: z.infer<typeof reminderScheduleSchema>): ReminderSchedule {
  if (s.type !== 'weekly') return s;
  return { ...s, anchor: s.anchor ?? today() };
}

function notify(): void {
  broadcast('reminders', { count: store.list().length });
}

function handleError(error: unknown, res: import('express').Response): void {
  if (error instanceof ReminderNotFoundError) {
    res.status(404).json({ error: error.message });
  } else if (error instanceof ReminderLimitError) {
    res.status(400).json({ error: error.message });
  } else {
    console.error('Reminders route error:', error);
    res.status(500).json({ error: 'Failed to update reminders' });
  }
}

router.get('/', (_req, res) => {
  res.json({ items: store.list() });
});

router.get('/upcoming', validateQuery(upcomingRemindersQuerySchema), (req, res) => {
  const { days } = req.query as unknown as z.infer<typeof upcomingRemindersQuerySchema>;
  const todayKey = today();
  res.json({
    today: todayKey,
    upcoming: upcomingReminders(store.list(), todayKey, days),
    fetchedAt: new Date().toISOString(),
  });
});

router.post('/', validateBody(createReminderSchema), (req, res) => {
  const body = req.body as z.infer<typeof createReminderSchema>;
  try {
    const item = store.add({ ...body, schedule: withAnchor(body.schedule) });
    notify();
    res.status(201).json({ item });
  } catch (error) {
    handleError(error, res);
  }
});

router.patch('/:id', validateBody(updateReminderSchema), (req, res) => {
  if (!isSafeId(req.params.id)) return res.status(400).json({ error: 'Invalid id' });
  const body = req.body as z.infer<typeof updateReminderSchema>;
  try {
    const item = store.update(req.params.id, {
      ...body,
      schedule: body.schedule ? withAnchor(body.schedule) : undefined,
    });
    notify();
    res.json({ item });
  } catch (error) {
    handleError(error, res);
  }
});

router.delete('/:id', (req, res) => {
  if (!isSafeId(req.params.id)) return res.status(400).json({ error: 'Invalid id' });
  try {
    store.remove(req.params.id);
    notify();
    res.json({ success: true });
  } catch (error) {
    handleError(error, res);
  }
});

export default router;
