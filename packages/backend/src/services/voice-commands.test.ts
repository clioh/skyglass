import { describe, it, expect, vi } from 'vitest';
import { createCommandRunner, FAILED_REPLY, NO_KEY_REPLY } from './voice-commands.js';
import {
  needsPresence,
  PERSONAL_WIDGETS,
  PRESENCE_REPLY,
  VOICE_ACTIONS,
  type VoiceDeps,
} from './voice-actions.js';

function deps(over: Partial<VoiceDeps> = {}): VoiceDeps {
  return {
    config: () => ({
      airport: 'KJFK',
      location: { latitude: 40, longitude: -73, timezone: 'America/New_York' },
    }),
    todoLists: () => [{ id: 'default', name: 'To-do', items: [] }],
    layouts: () => [{ id: 'L', name: 'Morning', active: true }],
    addTodo: vi.fn((_l: string, text: string) => ({
      id: 'n',
      text,
      done: false,
      createdAt: '',
      completedAt: null,
    })),
    ...over,
  } as unknown as VoiceDeps;
}

const NOW = Date.UTC(2026, 10, 15, 15, 10);

describe('createCommandRunner', () => {
  it('stage one: the grammar runs the action without the interpreter', async () => {
    const interpreter = vi.fn();
    const run = createCommandRunner({
      deps: deps(),
      user: () => null,
      present: () => true,
      wakeWord: () => 'hey mirror',
      hasApiKey: () => true,
      interpreter,
      now: () => NOW,
    });
    expect(await run('Hey mirror, what time is it?')).toEqual({
      reply: 'It is ten ten in the morning.',
      action: 'time_now',
      spotlight: undefined,
    });
    expect(interpreter).not.toHaveBeenCalled();
  });

  it('no grammar match and no key: unsupported plus a hint, no model call', async () => {
    const interpreter = vi.fn();
    const run = createCommandRunner({
      deps: deps(),
      user: () => null,
      present: () => true,
      wakeWord: () => 'hey mirror',
      hasApiKey: () => false,
      interpreter,
    });
    const out = await run('remember that I parked on level three');
    expect(out).toEqual({ reply: NO_KEY_REPLY, action: 'unsupported' });
    expect(out.reply).toMatch(/You can ask me things like/);
    expect(interpreter).not.toHaveBeenCalled();
  });

  it('stage two: the model only chooses; the action composes the reply', async () => {
    const d = deps();
    const interpreter = vi.fn(async () => ({
      action: 'todo_add',
      params: { text: 'parking level three', list: null },
    }));
    const run = createCommandRunner({
      deps: d,
      user: () => ({ userId: 'u1', userName: 'Clio' }),
      present: () => true,
      wakeWord: () => 'hey mirror',
      hasApiKey: () => true,
      interpreter,
      now: () => NOW,
    });
    const out = await run('remember that I parked on level three');
    expect(out).toEqual({
      reply: 'Added parking level three to your To-do list.',
      action: 'todo_add',
      spotlight: 'todo-list',
    });
    expect(interpreter).toHaveBeenCalledWith('remember that I parked on level three', {
      now: NOW,
      timeZone: 'America/New_York',
      listNames: ['To-do'],
      layoutNames: ['Morning'],
    });
  });

  it('a model choice that fails the schema, or none, runs unsupported', async () => {
    for (const choice of [
      null,
      { action: 'todo_add', params: { text: '' } },
      { action: 'wipe', params: {} },
    ]) {
      const run = createCommandRunner({
        deps: deps(),
        user: () => null,
        present: () => true,
        wakeWord: () => '',
        hasApiKey: () => true,
        interpreter: async () => choice,
      });
      expect((await run('do a backflip')).action).toBe('unsupported');
    }
  });

  it('an action that throws gives the failure reply', async () => {
    const run = createCommandRunner({
      deps: deps({
        getCurrentWeather: async () => {
          throw new Error('upstream down');
        },
      }),
      user: () => null,
      present: () => true,
      wakeWord: () => '',
      hasApiKey: () => false,
      interpreter: async () => null,
    });
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await run('what is the weather')).toEqual({
      reply: FAILED_REPLY,
      action: 'weather_now',
    });
    err.mockRestore();
  });

  it('personal actions are refused with nobody present, from the grammar and from Claude', async () => {
    const d = deps();
    let modelChoice = { action: 'todo_add', params: { text: 'secret', list: null } };
    const interpreter = vi.fn(async () => modelChoice);
    const run = createCommandRunner({
      deps: d,
      user: () => null,
      present: () => false,
      wakeWord: () => '',
      hasApiKey: () => true,
      interpreter,
      now: () => NOW,
    });
    expect(await run('add milk to my shopping list')).toEqual({
      reply: PRESENCE_REPLY,
      action: 'todo_add',
    });
    expect(await run('remember that I parked on level three')).toEqual({
      reply: PRESENCE_REPLY,
      action: 'todo_add',
    });
    expect(d.addTodo).not.toHaveBeenCalled();
    // No personal names go to Claude while nobody is there.
    expect(interpreter).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ listNames: [], layoutNames: [] })
    );
    // Non-personal actions still run.
    modelChoice = { action: 'time_now', params: {} } as never;
    expect((await run('what time is it')).action).toBe('time_now');
  });

  it('walks the registry: the gate applies exactly to needsPresence actions', async () => {
    for (const a of VOICE_ACTIONS) {
      const run = createCommandRunner({
        deps: deps(),
        user: () => null,
        present: () => false,
        wakeWord: () => '',
        hasApiKey: () => true,
        interpreter: async () => ({ action: a.id, params: sampleParams(a.id) }),
      });
      const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const out = await run('zzz unmatched request zzz');
      err.mockRestore();
      expect(out.action, a.id).toBe(a.id);
      if (needsPresence(a, sampleParams(a.id))) expect(out.reply, a.id).toBe(PRESENCE_REPLY);
      else expect(out.reply, a.id).not.toBe(PRESENCE_REPLY);
    }
  });

  it.each([...PERSONAL_WIDGETS])(
    'show_widget %s is refused with nobody present',
    async (widget) => {
      const run = createCommandRunner({
        deps: deps(),
        user: () => null,
        present: () => false,
        wakeWord: () => '',
        hasApiKey: () => true,
        interpreter: async () => ({ action: 'show_widget', params: { widget } }),
      });
      expect(await run('zzz')).toEqual({ reply: PRESENCE_REPLY, action: 'show_widget' });
      // And from the grammar.
      const spoken = createCommandRunner({
        deps: deps(),
        user: () => null,
        present: () => false,
        wakeWord: () => '',
        hasApiKey: () => false,
        interpreter: async () => null,
      });
      expect((await spoken(`show the ${widget.replace(/-/g, ' ')}`)).reply).not.toBe(
        'Here you go.'
      );
    }
  );

  it('non-personal widgets still show with nobody present', async () => {
    const run = createCommandRunner({
      deps: deps(),
      user: () => null,
      present: () => false,
      wakeWord: () => '',
      hasApiKey: () => false,
      interpreter: async () => null,
    });
    expect(await run('show the radar')).toEqual({
      reply: 'Here you go.',
      action: 'show_widget',
      spotlight: 'radar-map',
    });
    expect((await run('show my calendar')).reply).toBe(PRESENCE_REPLY);
  });
});

function sampleParams(id: string): unknown {
  const samples: Record<string, unknown> = {
    airport_weather: { airport: null },
    weather_forecast: { day: 'today' },
    sun_times: { event: 'both' },
    agenda: { day: 'today' },
    todo_read: { list: null },
    todo_add: { text: 'x', list: null },
    todo_done: { text: 'x', list: null },
    music_play: { request: null },
    music_volume: { change: 'up', level: null },
    show_widget: { widget: 'taf' },
    switch_layout: { name: 'x' },
  };
  return samples[id] ?? {};
}
