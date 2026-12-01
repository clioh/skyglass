import { describe, expect, it } from 'vitest';
import { MODULES, type ModuleInstance } from './modules';
import {
  CONTENT_ENTRIES,
  contentEntry,
  isContentKind,
  kindsOnLayout,
  widgetFor,
} from './widgetContent';

const instance = (moduleId: string, config: Record<string, unknown> = {}): ModuleInstance => ({
  instanceId: `${moduleId}-1`,
  moduleId,
  position: { x: 0, y: 0 },
  size: 'small',
  config,
});

describe('CONTENT_ENTRIES', () => {
  it('has one entry for every kind of content the catalog manages', () => {
    const managed = new Set(MODULES.flatMap((m) => (m.manages ? [m.manages] : [])));
    expect(new Set(CONTENT_ENTRIES.map((e) => e.kind))).toEqual(managed);
    expect(CONTENT_ENTRIES).toHaveLength(managed.size);
  });

  it('looks entries up by kind', () => {
    expect(contentEntry('meals').title).toBe('Meal plan');
    expect(isContentKind('todos')).toBe(true);
    expect(isContentKind('weather')).toBe(false);
    expect(isContentKind(undefined)).toBe(false);
  });
});

describe('kindsOnLayout', () => {
  it('collects the kinds the layout has widgets for', () => {
    const kinds = kindsOnLayout([instance('todo-list'), instance('metar'), instance('next-event')]);
    expect([...kinds].sort()).toEqual(['calendars', 'todos']);
  });

  it('is empty for no layout or unknown widgets', () => {
    expect(kindsOnLayout(null).size).toBe(0);
    expect(kindsOnLayout([instance('gone-widget')]).size).toBe(0);
  });
});

describe('widgetFor', () => {
  it('finds the first widget showing a kind', () => {
    const meals = instance('meal-plan', { meals: 'all' });
    expect(widgetFor('meals', [instance('metar'), meals])).toBe(meals);
    expect(widgetFor('photos', [meals])).toBeNull();
    expect(widgetFor('meals', null)).toBeNull();
  });
});
