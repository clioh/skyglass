/**
 * Meal plan API Routes (data/meal-plan.json), mounted at /api/meals.
 * Every change broadcasts WS { type: 'meals', data: {} }.
 * "Today" is the date in the mirror's timezone (config location.timezone).
 */

import { Router } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import type { z } from 'zod';
import { validateBody, validateQuery } from '../middleware/validate.js';
import { mealPlanQuerySchema, updateMealDaySchema } from '../validation/schemas.js';
import { MealDateTooOldError, MealPlanFullError, MealPlanStore } from '../services/meal-plan.js';
import { isDateKey } from '../services/reminders.js';
import { todayIn } from '../calendar/time.js';
import { calendarService } from '../calendar/instance.js';
import { broadcast } from '../server.js';

const router = Router();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '../../../../data');
const store = new MealPlanStore(path.join(DATA_DIR, 'meal-plan.json'));

function today(): string {
  return todayIn(calendarService.syncSettings().timezone);
}

router.get('/', validateQuery(mealPlanQuerySchema), (req, res) => {
  const { from, days } = req.query as unknown as z.infer<typeof mealPlanQuerySchema>;
  const start = from ?? today();
  res.json({ from: start, days: store.range(start, days) });
});

router.put('/:date', validateBody(updateMealDaySchema), (req, res) => {
  if (!isDateKey(req.params.date)) return res.status(400).json({ error: 'Invalid date' });
  const body = req.body as z.infer<typeof updateMealDaySchema>;
  try {
    const day = store.setDay(req.params.date, body, today());
    broadcast('meals', {});
    res.json({ day });
  } catch (error) {
    if (error instanceof MealDateTooOldError || error instanceof MealPlanFullError) {
      return res.status(400).json({ error: error.message });
    }
    console.error('Meal plan route error:', error);
    res.status(500).json({ error: 'Failed to update the meal plan' });
  }
});

export default router;
