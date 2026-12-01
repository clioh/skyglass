/**
 * Voice assistant, stage two: when the local grammar does not recognise a
 * transcript and the owner has put an Anthropic API key in
 * data/voice/api-key, Claude picks ONE action from the allowlist
 * (voice-actions.ts) and its arguments. Claude never writes the reply: the
 * action's own code does. There is no second model turn.
 *
 * Claude is sent only the transcript, the action list (as strict tools) and
 * minimal context: the current date and time, the to-do list names and the
 * recognized person's layout names. No other personal data.
 *
 * Request shape (claude-api skill, claude-opus-5-5):
 * - thinking cannot be disabled on Opus 5.5, so `thinking` is omitted and
 *   effort is set to low explicitly (its default is medium);
 * - forced tool_choice returns 400 there, so tool_choice is auto, tools are
 *   strict, and the system prompt asks for exactly one call;
 * - server-side refusal fallback (`fallbacks: 'default'`); on a model without
 *   fallbacks the request simply runs on that model alone;
 * - no temperature / top_p; one attempt with a 10 s timeout.
 */

import Anthropic from '@anthropic-ai/sdk';
import { toolSchema, validateParams, VOICE_ACTIONS } from './voice-actions.js';

export interface InterpretContext {
  /** Epoch ms. */
  now: number;
  timeZone: string;
  listNames: string[];
  layoutNames: string[];
}

export interface Interpretation {
  action: string;
  params: unknown;
}

/** Stage two: null when no action could be chosen (no key, refusal, timeout, bad arguments). */
export type ModelInterpreter = (
  transcript: string,
  ctx: InterpretContext
) => Promise<Interpretation | null>;

export const INTERPRET_TIMEOUT_MS = 10_000;
const MAX_TOKENS = 8_000;
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/** The part of the SDK client the interpreter uses (tests pass a fake). */
export interface MessagesClient {
  beta: {
    messages: {
      create(
        body: Anthropic.Beta.MessageCreateParamsNonStreaming
      ): PromiseLike<Anthropic.Beta.BetaMessage>;
    };
  };
}

export interface ClaudeInterpreterOptions {
  /** Current key, read on every call so a new or removed key applies at once. */
  readApiKey: () => string | null;
  /** Model id (config voice.model). */
  model: () => string;
  createClient?: (apiKey: string) => MessagesClient;
  timeoutMs?: number;
}

const SYSTEM_PROMPT = [
  'You route spoken commands for a smart mirror in a pilot’s home.',
  'The user text is a speech-to-text transcript and may contain recognition errors.',
  'Call exactly one of the provided tools: the one that best matches what the person asked for, with its arguments.',
  'Do not answer in text. If no tool fits, or the request is unclear or asks for something the tools cannot do, call `unsupported`.',
  'Never invent list or layout names: use one from the context, or null where the tool allows it.',
].join(' ');

/** Models where `output_config.effort` is rejected (before Opus 4.5). */
const NO_EFFORT =
  /^claude-(?:3|haiku-4-5|sonnet-4-5|opus-4-1|opus-4-0|sonnet-4-0|opus-4-2|sonnet-4-2)/;

/**
 * Documented structured-output limits per request (Structured outputs >
 * Schema complexity limits, platform.claude.com, checked 2026-11-15): at most
 * 20 tools with strict: true, 24 optional parameters and 16 parameters with
 * union types (anyOf / type arrays) across all strict schemas. Only tools
 * that take parameters are strict (a parameterless strict tool gains
 * nothing); all parameters are required, so none are optional.
 */
export const STRICT_LIMITS = { strictTools: 20, optionalParams: 24, unionParams: 16 } as const;

export function buildTools(): Anthropic.Beta.BetaTool[] {
  return VOICE_ACTIONS.map((a) => {
    const schema = toolSchema(a);
    const hasParams = Object.keys((schema.properties as object | undefined) ?? {}).length > 0;
    return {
      name: a.id,
      description: a.description,
      ...(hasParams ? { strict: true } : {}),
      input_schema: schema as Anthropic.Beta.BetaTool.InputSchema,
    };
  });
}

export function buildRequest(
  model: string,
  transcript: string,
  ctx: InterpretContext
): Anthropic.Beta.MessageCreateParamsNonStreaming {
  const when = new Intl.DateTimeFormat('en-US', {
    timeZone: ctx.timeZone,
    dateStyle: 'full',
    timeStyle: 'short',
  }).format(new Date(ctx.now));
  const context = [
    `Current date and time at the mirror: ${when}.`,
    `To-do lists: ${ctx.listNames.length ? ctx.listNames.join(', ') : 'none'}.`,
    `Layouts of the person at the mirror: ${ctx.layoutNames.length ? ctx.layoutNames.join(', ') : 'none'}.`,
  ].join('\n');
  return {
    model,
    max_tokens: MAX_TOKENS,
    betas: [FALLBACK_BETA],
    fallbacks: 'default',
    ...(NO_EFFORT.test(model) ? {} : { output_config: { effort: 'low' as const } }),
    system: SYSTEM_PROMPT,
    tools: buildTools(),
    tool_choice: { type: 'auto', disable_parallel_tool_use: true },
    messages: [
      {
        role: 'user',
        content: `${context}\n\nTranscript: ${JSON.stringify(transcript.slice(0, 300))}`,
      },
    ],
  };
}

/** The chosen action from a response, checked against the allowlist and its schema. */
export function readChoice(message: Anthropic.Beta.BetaMessage): Interpretation | null {
  if (message.stop_reason === 'refusal') {
    console.warn('[Voice] Claude declined the request');
    return null;
  }
  if (message.stop_reason === 'max_tokens') {
    console.warn('[Voice] Claude ran out of tokens before choosing an action');
    return null;
  }
  for (const block of message.content) {
    if (block.type !== 'tool_use') continue;
    const checked = validateParams(block.name, block.input);
    if (!checked) {
      console.warn(`[Voice] Claude chose ${block.name} with arguments that do not pass its schema`);
      return null;
    }
    return { action: checked.action.id, params: checked.params };
  }
  return null;
}

/** SDK client options: one attempt, a hard timeout (milliseconds in the TS SDK). */
export function clientOptions(apiKey: string, timeoutMs = INTERPRET_TIMEOUT_MS) {
  return { apiKey, timeout: timeoutMs, maxRetries: 0 };
}

export function createClaudeInterpreter(opts: ClaudeInterpreterOptions): ModelInterpreter {
  const timeoutMs = opts.timeoutMs ?? INTERPRET_TIMEOUT_MS;
  const createClient =
    opts.createClient ??
    ((apiKey: string): MessagesClient => new Anthropic(clientOptions(apiKey, timeoutMs)));
  let cached: { key: string; client: MessagesClient } | null = null;

  return async (transcript, ctx) => {
    const key = opts.readApiKey();
    if (!key) return null;
    if (cached?.key !== key) cached = { key, client: createClient(key) };
    try {
      const message = await cached.client.beta.messages.create(
        buildRequest(opts.model(), transcript, ctx)
      );
      return readChoice(message);
    } catch (error) {
      // Typed SDK errors only; messages never contain the key.
      if (error instanceof Anthropic.AuthenticationError) {
        console.warn('[Voice] The Anthropic API key in data/voice/api-key was rejected');
      } else if (error instanceof Anthropic.RateLimitError) {
        console.warn('[Voice] Anthropic rate limit reached');
      } else if (error instanceof Anthropic.BadRequestError) {
        console.warn(`[Voice] Anthropic rejected the request: ${error.message.slice(0, 300)}`);
      } else if (error instanceof Anthropic.APIConnectionTimeoutError) {
        console.warn('[Voice] Anthropic did not answer in time');
      } else if (error instanceof Anthropic.APIConnectionError) {
        console.warn('[Voice] Could not reach Anthropic');
      } else if (error instanceof Anthropic.APIError) {
        console.warn(`[Voice] Anthropic API error ${error.status ?? ''}`.trim());
      } else {
        console.warn('[Voice] Interpreter failed:', (error as Error).message);
      }
      return null;
    }
  };
}
