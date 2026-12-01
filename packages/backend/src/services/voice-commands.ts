/**
 * Voice assistant: one transcript (spoken, or typed through POST
 * /api/voice/command) → one action from the allowlist → its reply.
 *
 *   1. local grammar (voice-grammar.ts);
 *   2. if nothing matched and an API key is installed, Claude picks an action
 *      (voice-interpreter.ts); without a key, the `unsupported` reply plus a
 *      hint of what works;
 *   3. the action's params are checked against its schema;
 *   4. an action that needs presence (needsPresence) is refused while nobody
 *      is at the mirror. This is the only place that gate is applied, for
 *      grammar, Claude and typed commands alike;
 *   5. it runs.
 */

import {
  getAction,
  HELP_REPLY,
  needsPresence,
  PRESENCE_REPLY,
  validateParams,
  type VoiceDeps,
  type VoiceUser,
} from './voice-actions.js';
import { matchGrammar } from './voice-grammar.js';
import type { ModelInterpreter } from './voice-interpreter.js';

export interface CommandOutcome {
  reply: string;
  /** Id of the action that ran. */
  action: string;
  /** Module id to show large, null to dismiss, undefined to leave as is. */
  spotlight?: string | null;
}

export interface CommandRunnerOptions {
  deps: VoiceDeps;
  /** Who is at the mirror now (recognized), null when nobody or not recognized. */
  user: () => VoiceUser | null;
  /** Whether anyone is at the mirror (the presence detector). */
  present: () => boolean;
  wakeWord: () => string;
  /** Whether data/voice/api-key holds a key (stage two available). */
  hasApiKey: () => boolean;
  interpreter: ModelInterpreter;
  now?: () => number;
}

export type CommandRunner = (text: string) => Promise<CommandOutcome>;

export const NO_KEY_REPLY = `Sorry, I can't do that yet. ${HELP_REPLY}`;
export const FAILED_REPLY = 'Sorry, something went wrong with that.';

export function createCommandRunner(opts: CommandRunnerOptions): CommandRunner {
  const now = opts.now ?? Date.now;
  return async (text) => {
    const at = now();
    const user = opts.user();
    let choice: { action: string; params: unknown } | null = matchGrammar(text, {
      wakeWord: opts.wakeWord(),
    });
    if (!choice) {
      if (!opts.hasApiKey()) return { reply: NO_KEY_REPLY, action: 'unsupported' };
      let layoutNames: string[] = [];
      let listNames: string[] = [];
      try {
        // Personal names only go out while someone is here to use them.
        if (opts.present()) {
          listNames = opts.deps.todoLists().map((l) => l.name);
          layoutNames = user ? opts.deps.layouts(user.userId).map((l) => l.name) : [];
        }
      } catch {
        // context is optional
      }
      choice = await opts.interpreter(text, {
        now: at,
        timeZone: opts.deps.config().location.timezone,
        listNames,
        layoutNames,
      });
      choice ??= { action: 'unsupported', params: {} };
    }
    const checked = validateParams(choice.action, choice.params);
    const action = checked?.action ?? getAction('unsupported')!;
    if (needsPresence(action, checked?.params ?? {}) && !opts.present()) {
      return { reply: PRESENCE_REPLY, action: action.id };
    }
    try {
      const result = await action.run(checked ? checked.params : {}, {
        user,
        now: at,
        deps: opts.deps,
      });
      return { reply: result.reply, action: action.id, spotlight: result.spotlight };
    } catch (error) {
      console.error(`[Voice] Action ${action.id} failed:`, (error as Error).message);
      return { reply: FAILED_REPLY, action: action.id };
    }
  };
}
