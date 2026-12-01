/**
 * The Widgets tab (app/(tabs)/widgets.tsx): content that lives on the mirror
 * rather than in a widget's settings (to-do lists, meal plan, photos...), so
 * it can be edited without opening the layout editor. Each kind matches a
 * widget catalog `manages` value (lib/modules.ts).
 *
 * Kept free of React Native imports so lib/widgetContent.test.ts runs under vitest.
 */

import { MODULES, type ModuleDefinition, type ModuleInstance } from './modules';

export type ContentKind = NonNullable<ModuleDefinition['manages']>;

export interface ContentEntry {
  kind: ContentKind;
  title: string;
  caption: string;
  /** Ionicons name. */
  icon: string;
}

/** In the order the Widgets tab lists them. */
export const CONTENT_ENTRIES: readonly ContentEntry[] = [
  {
    kind: 'todos',
    title: 'To-do lists',
    caption: 'Groceries, packing and other lists',
    icon: 'checkbox-outline',
  },
  {
    kind: 'reminders',
    title: 'Reminders',
    caption: 'One-off and repeating reminders',
    icon: 'alarm-outline',
  },
  { kind: 'chores', title: 'Chores', caption: 'Who does what, and when', icon: 'repeat-outline' },
  { kind: 'meals', title: 'Meal plan', caption: 'This week’s meals', icon: 'restaurant-outline' },
  {
    kind: 'birthdays',
    title: 'Birthdays',
    caption: 'Birthdays to count down to',
    icon: 'gift-outline',
  },
  {
    kind: 'photos',
    title: 'Photos',
    caption: 'Pictures for the photo frame',
    icon: 'images-outline',
  },
  {
    kind: 'calendars',
    title: 'Calendars',
    caption: 'Accounts and links shown on the mirror',
    icon: 'calendar-outline',
  },
];

export function isContentKind(value: unknown): value is ContentKind {
  return typeof value === 'string' && CONTENT_ENTRIES.some((e) => e.kind === value);
}

export function contentEntry(kind: ContentKind): ContentEntry {
  return CONTENT_ENTRIES.find((e) => e.kind === kind) ?? CONTENT_ENTRIES[0];
}

/** The content kinds the layout has a widget for. */
export function kindsOnLayout(
  modules: readonly Pick<ModuleInstance, 'moduleId'>[] | null,
  catalog: readonly Pick<ModuleDefinition, 'id' | 'manages'>[] = MODULES
): Set<ContentKind> {
  const kinds = new Set<ContentKind>();
  for (const m of modules ?? []) {
    const manages = catalog.find((d) => d.id === m.moduleId)?.manages;
    if (manages) kinds.add(manages);
  }
  return kinds;
}

/** The first widget of the layout that shows this kind, for its settings (meal-plan `meals`). */
export function widgetFor(
  kind: ContentKind,
  modules: readonly ModuleInstance[] | null,
  catalog: readonly Pick<ModuleDefinition, 'id' | 'manages'>[] = MODULES
): ModuleInstance | null {
  return (
    (modules ?? []).find((m) => catalog.find((d) => d.id === m.moduleId)?.manages === kind) ?? null
  );
}
