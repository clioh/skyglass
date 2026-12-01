/**
 * To-do — one of the named lists managed from the phone (groceries, packing,
 * ...). The `listId` setting picks the list; a missing or deleted id falls
 * back to the first list, and the title defaults to the list's name.
 * Refreshes the moment the backend broadcasts a change, with a slow poll as
 * a fallback.
 */

import { CheckGlyph } from './CheckGlyph';
import { ModuleProps } from './index';
import { ModuleEmpty, ModuleError, ModuleFrame, ModuleLoading } from './ModuleFrame';
import { useModuleData } from './useModuleData';
import { useWsEvent } from './useWsEvent';
import './TodoModule.css';

interface TodoItem {
  id: string;
  text: string;
  done: boolean;
  createdAt?: string;
  completedAt?: string | null;
}

interface TodoList {
  id: string;
  name: string;
  items: TodoItem[];
}

interface TodoListsResponse {
  lists: TodoList[];
}

const ROW_CAP: Record<string, number> = { small: 2, medium: 4, tall: 8, large: 8 };

export function TodoModule({ config, size }: ModuleProps) {
  const listId = typeof config.listId === 'string' ? config.listId : '';
  const showCompleted = config.showCompleted === true;
  const requested = Number(config.maxItems);
  const maxItems = Math.min(
    Number.isFinite(requested) && requested > 0 ? Math.round(requested) : 8,
    ROW_CAP[size] ?? 6
  );

  const { data, loading, error, refresh } = useModuleData<TodoListsResponse>('/api/todos/lists', {
    refreshMs: 60_000,
  });
  useWsEvent('todos', () => {
    void refresh();
  });

  const lists = Array.isArray(data?.lists) ? data.lists : [];
  const list = lists.find((l) => l?.id === listId) ?? lists[0] ?? null;

  const customTitle = typeof config.title === 'string' ? config.title.trim() : '';
  const title = customTitle || list?.name?.trim() || 'To-do';

  const all = Array.isArray(list?.items) ? list.items : [];
  const open = all.filter((i) => !i.done);
  // Open items first; completed ones sink to the bottom when shown at all.
  const pool = showCompleted ? [...open, ...all.filter((i) => i.done)] : open;
  const items = pool.slice(0, maxItems);
  const hidden = pool.length - items.length;

  let body;
  if (loading) {
    body = <ModuleLoading />;
  } else if (!data && error) {
    body = <ModuleError title="List unavailable" hint="Will retry shortly" />;
  } else if (items.length === 0) {
    body = <ModuleEmpty title="All clear" />;
  } else {
    body = (
      <ul className="todo-list">
        {items.map((item) => (
          <li key={item.id} className={`todo-item${item.done ? ' done' : ''}`}>
            <CheckGlyph done={item.done} />
            <span className="todo-text">{item.text}</span>
          </li>
        ))}
      </ul>
    );
  }

  const meta = open.length > 0 ? <span className="mf-meta">{open.length}</span> : null;

  return (
    <ModuleFrame
      title={title}
      meta={meta}
      className="todo"
      footer={hidden > 0 ? `+${hidden} more` : undefined}
    >
      {body}
    </ModuleFrame>
  );
}
