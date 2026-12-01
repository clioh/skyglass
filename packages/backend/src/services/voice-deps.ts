/**
 * The real services behind the voice actions (voice-actions.ts VoiceDeps).
 * Actions call these directly, never over HTTP. Changes broadcast the same
 * WS messages the matching REST routes send, so widgets and the phone app
 * update.
 */

import path from 'path';
import { fileURLToPath } from 'url';
import { loadConfig } from '../config/index.js';
import { aviationData } from './aviation.js';
import { getCurrentWeather, getWeatherForecast } from './weather.js';
import { calculateAstroData } from './astro.js';
import { calendarService } from '../calendar/instance.js';
import { getScheduleService, mergeScheduleEvents } from './schedule.js';
import { TodoStore } from './todos.js';
import { ChoreStore, choresForDay } from './chores.js';
import { ReminderStore, upcomingReminders } from './reminders.js';
import { todayIn } from '../calendar/time.js';
import { getAllUsers, getUserActiveLayout, getUserLayouts, setActiveLayout } from '../db/index.js';
import type { MusicControl, VoiceDeps } from './voice-actions.js';

/** <repo>/data (computed on use: this module sits in an import cycle with server.ts). */
function defaultDataDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../data');
}

export interface VoiceDepsOptions {
  broadcast: (type: string, data: unknown) => void;
  /** Turn the display off now and tell the mirror UI. */
  sleepDisplay: () => Promise<void>;
  music: MusicControl;
  dataDir?: string;
}

export function createVoiceDeps(opts: VoiceDepsOptions): VoiceDeps {
  const dataDir = opts.dataDir ?? defaultDataDir();
  const todos = new TodoStore(path.join(dataDir, 'todos.json'));
  const chores = new ChoreStore(path.join(dataDir, 'chores.json'));
  const reminders = new ReminderStore(path.join(dataDir, 'reminders.json'));
  const today = () => todayIn(calendarService.syncSettings().timezone);
  const notifyTodos = () => opts.broadcast('todos', { lists: todos.lists() });

  return {
    config() {
      const c = loadConfig();
      return { airport: c.airport, location: c.location };
    },
    getMetar: (icao) => aviationData.getMetar(icao),
    getCurrentWeather,
    getForecast: getWeatherForecast,
    astro(date) {
      const { latitude, longitude } = loadConfig().location;
      return calculateAstroData(latitude, longitude, date);
    },
    async getEvents(window) {
      const [calendar, flights] = await Promise.all([
        calendarService.getEvents(window, 3000),
        Promise.resolve(getScheduleService()?.getFlightsInWindow(window) ?? []),
      ]);
      return mergeScheduleEvents(calendar.events, flights);
    },
    todoLists: () => todos.lists(),
    addTodo(listId, text) {
      const item = todos.addItem(listId, text);
      notifyTodos();
      return item;
    },
    completeTodo(listId, itemId) {
      const item = todos.updateItem(listId, itemId, { done: true });
      notifyTodos();
      return item;
    },
    chores: () =>
      choresForDay(
        chores.list(),
        getAllUsers().map((u) => ({ id: u.id, name: u.name })),
        today()
      ),
    reminders: () => upcomingReminders(reminders.list(), today(), 1),
    layouts: (userId) =>
      getUserLayouts(userId).map((l) => ({ id: l.id, name: l.name, active: !!l.is_active })),
    activateLayout(userId, layoutId) {
      if (!setActiveLayout(userId, layoutId)) return false;
      const layout = getUserActiveLayout(userId);
      if (layout) {
        opts.broadcast('user-layout-update', { userId, modules: JSON.parse(layout.modules) });
      }
      return true;
    },
    sleepDisplay: opts.sleepDisplay,
    music: opts.music,
  };
}
