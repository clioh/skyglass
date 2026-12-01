/**
 * Birthdays API Routes (/api/birthdays)
 *
 * GET    /           manual birthdays (data/birthdays.json), for the phone manager
 * POST   /           add one
 * PATCH  /:id        change any of name, month, day, year
 * DELETE /:id        remove one
 * GET    /upcoming   manual + calendar birthdays from today through today + days
 *
 * Every manual change broadcasts WS { type: 'birthdays', data: { count } }.
 */

import { Router } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { validateBody, validateQuery } from '../middleware/validate.js';
import {
  birthdaysUpcomingQuerySchema,
  createBirthdaySchema,
  updateBirthdaySchema,
} from '../validation/schemas.js';
import {
  BirthdayLimitError,
  BirthdayNotFoundError,
  BirthdayStore,
  BirthdayValidationError,
  calendarBirthdays,
  manualUpcoming,
  mergeBirthdays,
  type UpcomingBirthday,
} from '../services/birthdays.js';
import { isSafeId } from '../validation/safe-id.js';
import { calendarService } from '../calendar/instance.js';
import { addDays, dateToInstant, todayIn } from '../calendar/time.js';
import { broadcast } from '../server.js';

const router = Router();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '../../../../data');
const store = new BirthdayStore(path.join(DATA_DIR, 'birthdays.json'));

/**
 * Calendar events are only cached about a month ahead (CalendarService.syncWindow),
 * so calendar birthdays are looked up at most this many days out.
 */
const CALENDAR_MAX_DAYS = 30;

function notify(): void {
  broadcast('birthdays', { count: store.list().length });
}

function handleError(error: unknown, res: import('express').Response): void {
  if (error instanceof BirthdayNotFoundError) {
    res.status(404).json({ error: error.message });
  } else if (error instanceof BirthdayLimitError || error instanceof BirthdayValidationError) {
    res.status(400).json({ error: error.message });
  } else {
    console.error('Birthdays route error:', error);
    res.status(500).json({ error: 'Failed to update birthdays' });
  }
}

router.get('/', (_req, res) => {
  res.json({ items: store.list() });
});

router.get('/upcoming', validateQuery(birthdaysUpcomingQuerySchema), async (req, res) => {
  const { days } = req.query as unknown as { days: number };
  try {
    const tz = calendarService.syncSettings().timezone;
    const today = todayIn(tz);
    const manual = manualUpcoming(store.list(), today, days);

    let fromCalendar: UpcomingBirthday[] = [];
    try {
      const calDays = Math.min(days, CALENDAR_MAX_DAYS);
      const window = {
        start: dateToInstant(today, tz),
        end: dateToInstant(addDays(today, calDays + 1), tz),
      };
      const { events } = await calendarService.getEvents(window);
      fromCalendar = calendarBirthdays(events, today, calDays);
    } catch (error) {
      // Manual birthdays still show when calendars are unavailable.
      console.warn('[birthdays] calendar lookup failed:', error);
    }

    res.json({
      today,
      birthdays: mergeBirthdays(manual, fromCalendar),
      fetchedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('Birthdays upcoming error:', error);
    res.status(500).json({ error: 'Failed to fetch birthdays' });
  }
});

router.post('/', validateBody(createBirthdaySchema), (req, res) => {
  try {
    const item = store.add(req.body);
    notify();
    res.status(201).json({ item });
  } catch (error) {
    handleError(error, res);
  }
});

router.patch('/:id', validateBody(updateBirthdaySchema), (req, res) => {
  if (!isSafeId(req.params.id)) return res.status(400).json({ error: 'Invalid id' });
  try {
    const item = store.update(req.params.id, req.body);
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
