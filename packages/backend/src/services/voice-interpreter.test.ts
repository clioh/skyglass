import { describe, it, expect, vi } from 'vitest';
import Anthropic from '@anthropic-ai/sdk';
import {
  buildRequest,
  buildTools,
  clientOptions,
  createClaudeInterpreter,
  STRICT_LIMITS,
  readChoice,
  type MessagesClient,
} from './voice-interpreter.js';
import { VOICE_ACTIONS } from './voice-actions.js';

const CTX = {
  now: Date.UTC(2026, 10, 15, 15, 10),
  timeZone: 'America/New_York',
  listNames: ['To-do', 'Shopping'],
  layoutNames: ['Morning'],
};

function message(
  content: Array<Record<string, unknown>>,
  stop_reason: string = 'tool_use'
): Anthropic.Beta.BetaMessage {
  return {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-5',
    content,
    stop_reason,
    stop_sequence: null,
    usage: {},
  } as unknown as Anthropic.Beta.BetaMessage;
}

const toolUse = (name: string, input: unknown) => ({ type: 'tool_use', id: 't1', name, input });

describe('request shape', () => {
  it('Opus 5.5: strict tools, auto tool_choice, low effort, refusal fallback, no sampling or thinking params', () => {
    const req = buildRequest('claude-opus-5-5', 'remember to buy milk', CTX);
    expect(req.model).toBe('claude-opus-5-5');
    expect(req.betas).toEqual(['server-side-fallback-2026-07-01']);
    expect(req.fallbacks).toBe('default');
    expect(req.output_config).toEqual({ effort: 'low' });
    expect(req.tool_choice).toEqual({ type: 'auto', disable_parallel_tool_use: true });
    expect(req.max_tokens).toBeGreaterThanOrEqual(4000);
    for (const key of ['thinking', 'temperature', 'top_p', 'top_k']) {
      expect(req).not.toHaveProperty(key);
    }
    expect(req.tools).toHaveLength(VOICE_ACTIONS.length);
    // Strict only where there are parameters; additionalProperties: false everywhere.
    for (const t of req.tools as Anthropic.Beta.BetaTool[]) {
      const props = Object.keys((t.input_schema.properties as object) ?? {});
      expect(t.strict, t.name).toBe(props.length > 0 ? true : undefined);
      expect((t.input_schema as Record<string, unknown>).additionalProperties, t.name).toBe(false);
    }
  });

  it('sends only the transcript and minimal context', () => {
    const req = buildRequest('claude-haiku-5-5', 'x'.repeat(500), CTX);
    const text = String(req.messages[0].content);
    expect(text).toContain('Shopping');
    expect(text).toContain('Morning');
    expect(text).toContain('Sunday, November 15, 2026');
    expect(text).toContain(JSON.stringify('x'.repeat(300)));
    expect(text).not.toContain('x'.repeat(301));
    expect(req.messages).toHaveLength(1);
  });

  it('leaves effort out for models that reject it', () => {
    expect(buildRequest('claude-haiku-4-5', 'hi', CTX).output_config).toBeUndefined();
    expect(buildRequest('claude-sonnet-5-5', 'hi', CTX).output_config).toEqual({ effort: 'low' });
  });

  it('stays inside the documented structured-output limits (Structured outputs > Schema complexity limits)', () => {
    const strict = buildTools().filter((t) => t.strict);
    const schemas = strict.map((t) => t.input_schema as Record<string, unknown>);
    let optional = 0;
    let unions = 0;
    for (const s of schemas) {
      const props = (s.properties ?? {}) as Record<string, Record<string, unknown>>;
      const required = new Set((s.required as string[]) ?? []);
      for (const [name, p] of Object.entries(props)) {
        if (!required.has(name)) optional++;
        if (p.anyOf || Array.isArray(p.type)) unions++;
      }
    }
    expect(strict.length).toBeLessThanOrEqual(STRICT_LIMITS.strictTools);
    expect(optional).toBeLessThanOrEqual(STRICT_LIMITS.optionalParams);
    expect(unions).toBeLessThanOrEqual(STRICT_LIMITS.unionParams);
    expect(STRICT_LIMITS).toEqual({ strictTools: 20, optionalParams: 24, unionParams: 16 });
  });

  it('tools come from the registry', () => {
    expect(buildTools().map((t) => t.name)).toEqual(VOICE_ACTIONS.map((a) => a.id));
  });
});

describe('readChoice', () => {
  it('returns the validated tool call', () => {
    expect(
      readChoice(
        message([
          { type: 'thinking', thinking: '' },
          toolUse('todo_add', { text: ' milk ', list: null }),
        ])
      )
    ).toEqual({ action: 'todo_add', params: { text: 'milk', list: null } });
  });

  it('null on refusal and max_tokens, before reading content', () => {
    const content = [toolUse('help', {})];
    expect(readChoice(message(content, 'refusal'))).toBeNull();
    expect(readChoice(message(content, 'max_tokens'))).toBeNull();
  });

  it('null for a tool outside the allowlist or arguments that fail the schema', () => {
    expect(readChoice(message([toolUse('reset_wifi', {})]))).toBeNull();
    expect(readChoice(message([toolUse('todo_add', { text: '', list: null })]))).toBeNull();
    expect(readChoice(message([toolUse('show_widget', { widget: 'qr-code' })]))).toBeNull();
    expect(readChoice(message([{ type: 'text', text: 'Sure!' }], 'end_turn'))).toBeNull();
  });
});

describe('createClaudeInterpreter', () => {
  function fake(result: () => Promise<Anthropic.Beta.BetaMessage>) {
    const create = vi.fn((_body: Anthropic.Beta.MessageCreateParamsNonStreaming) => result());
    const client: MessagesClient = { beta: { messages: { create } } };
    return { client, create };
  }

  it('no key: no client, no call', async () => {
    const createClient = vi.fn();
    const interpret = createClaudeInterpreter({
      readApiKey: () => null,
      model: () => 'claude-opus-5-5',
      createClient,
    });
    expect(await interpret('hello', CTX)).toBeNull();
    expect(createClient).not.toHaveBeenCalled();
  });

  it('reads the key on every call and rebuilds the client when it changes', async () => {
    let key = 'sk-ant-one';
    const { client, create } = fake(async () => message([toolUse('time_now', {})]));
    const createClient = vi.fn(() => client);
    const interpret = createClaudeInterpreter({
      readApiKey: () => key,
      model: () => 'claude-opus-5-5',
      createClient,
    });
    expect(await interpret('clock?', CTX)).toEqual({ action: 'time_now', params: {} });
    await interpret('clock?', CTX);
    key = 'sk-ant-two';
    await interpret('clock?', CTX);
    expect(createClient.mock.calls).toEqual([['sk-ant-one'], ['sk-ant-two']]);
    expect(create).toHaveBeenCalledTimes(3);
  });

  it('typed SDK errors become null without logging the key', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errors = [
      new Anthropic.AuthenticationError(401, undefined, 'bad key', new Headers()),
      new Anthropic.RateLimitError(429, undefined, 'slow down', new Headers()),
      new Anthropic.APIConnectionTimeoutError(),
      new Error('boom'),
    ];
    for (const err of errors) {
      const { client } = fake(async () => {
        throw err;
      });
      const interpret = createClaudeInterpreter({
        readApiKey: () => 'sk-ant-secret-value',
        model: () => 'claude-opus-5-5',
        createClient: () => client,
      });
      expect(await interpret('x', CTX)).toBeNull();
    }
    expect(JSON.stringify(warn.mock.calls)).not.toContain('sk-ant-secret-value');
    warn.mockRestore();
  });

  it('the default client has a 10 s timeout and no retries', () => {
    expect(clientOptions('sk-ant-xyz')).toEqual({
      apiKey: 'sk-ant-xyz',
      timeout: 10_000,
      maxRetries: 0,
    });
    const client = new Anthropic(clientOptions('sk-ant-xyz'));
    expect(client.timeout).toBe(10_000);
    expect(client.maxRetries).toBe(0);
  });
});
