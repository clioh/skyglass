/**
 * To-do lists API Routes (data/todos.json)
 * Every change broadcasts WS { type: 'todos', data: { lists } }.
 */

import { Router, type Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import type { z } from 'zod';
import { validateBody } from '../middleware/validate.js';
import {
  createTodoListSchema,
  createTodoSchema,
  replaceTodosSchema,
  updateTodoListSchema,
  updateTodoSchema,
} from '../validation/schemas.js';
import {
  LastTodoListError,
  TodoLimitError,
  TodoNotFoundError,
  TodoStore,
} from '../services/todos.js';
import { isSafeId } from '../validation/safe-id.js';
import { broadcast } from '../server.js';

const router = Router();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '../../../../data');
const store = new TodoStore(path.join(DATA_DIR, 'todos.json'));

function notify(): void {
  broadcast('todos', { lists: store.lists() });
}

function handleError(error: unknown, res: Response): void {
  if (error instanceof TodoNotFoundError) {
    res.status(404).json({ error: error.message });
  } else if (error instanceof TodoLimitError) {
    res.status(400).json({ error: error.message });
  } else if (error instanceof LastTodoListError) {
    res.status(409).json({ error: error.message });
  } else {
    console.error('Todos route error:', error);
    res.status(500).json({ error: 'Failed to update todos' });
  }
}

/**
 * Runs `fn` with the route params when every one is a safe id; otherwise
 * answers 400. Store errors become their HTTP status.
 */
function withIds(ids: unknown[], res: Response, fn: (ids: string[]) => void): void {
  if (!ids.every(isSafeId)) {
    res.status(400).json({ error: 'Invalid id' });
    return;
  }
  try {
    fn(ids as string[]);
  } catch (error) {
    handleError(error, res);
  }
}

// ---------------------------------------------------------------- lists

router.get('/lists', (_req, res) => {
  res.json({ lists: store.lists() });
});

router.post('/lists', validateBody(createTodoListSchema), (req, res) => {
  const { name } = req.body as z.infer<typeof createTodoListSchema>;
  try {
    const list = store.createList(name);
    notify();
    res.status(201).json({ list });
  } catch (error) {
    handleError(error, res);
  }
});

router.patch('/lists/:listId', validateBody(updateTodoListSchema), (req, res) => {
  const { name } = req.body as z.infer<typeof updateTodoListSchema>;
  withIds([req.params.listId], res, ([listId]) => {
    const list = store.renameList(listId, name);
    notify();
    res.json({ list });
  });
});

router.delete('/lists/:listId', (req, res) => {
  withIds([req.params.listId], res, ([listId]) => {
    store.removeList(listId);
    notify();
    res.json({ success: true });
  });
});

// ---------------------------------------------------------------- items

router.post('/lists/:listId/items', validateBody(createTodoSchema), (req, res) => {
  const { text } = req.body as z.infer<typeof createTodoSchema>;
  withIds([req.params.listId], res, ([listId]) => {
    const item = store.addItem(listId, text);
    notify();
    res.status(201).json({ item });
  });
});

router.put('/lists/:listId/items', validateBody(replaceTodosSchema), (req, res) => {
  const { items: input } = req.body as z.infer<typeof replaceTodosSchema>;
  withIds([req.params.listId], res, ([listId]) => {
    const items = store.replaceItems(listId, input);
    notify();
    res.json({ items });
  });
});

router.patch('/lists/:listId/items/:id', validateBody(updateTodoSchema), (req, res) => {
  const patch = req.body as z.infer<typeof updateTodoSchema>;
  withIds([req.params.listId, req.params.id], res, ([listId, id]) => {
    const item = store.updateItem(listId, id, patch);
    notify();
    res.json({ item });
  });
});

router.delete('/lists/:listId/items/:id', (req, res) => {
  withIds([req.params.listId, req.params.id], res, ([listId, id]) => {
    store.removeItem(listId, id);
    notify();
    res.json({ success: true });
  });
});

export default router;
