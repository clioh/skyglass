/**
 * Voice assistant API Routes. See services/voice.ts.
 *
 * GET    /api/voice/status    VoiceStatus
 * POST   /api/voice/command   { text } → { reply, action }. The mirror itself only
 *                             (trust kind local or internal; not paired phones):
 *                             runs a typed command through the same path as a
 *                             spoken one. Needs voice.enabled, not the listener.
 * GET    /api/voice/settings  { status, settings } (phone app)
 * PUT    /api/voice/settings  partial { enabled, wakeWord, requirePresence, speakReplies }
 *                             → same shape as GET; saved to config.yaml `voice:`
 * PUT    /api/voice/api-key   { key } → { hasApiKey: true } (data/voice/api-key, mode 600)
 * DELETE /api/voice/api-key   → { hasApiKey: false }
 *
 * Every status change broadcasts WS { type: 'voice', data: VoiceStatus }.
 */

import { Router, type Response } from 'express';
import fs from 'fs';
import path from 'path';
import { validateBody } from '../middleware/validate.js';
import { configWriteLimiter } from '../middleware/rateLimiter.js';
import { requireKind } from '../pairing/middleware.js';
import {
  voiceApiKeySchema,
  voiceCommandSchema,
  voiceSettingsUpdateSchema,
} from '../validation/schemas.js';
import { voiceService, VoiceUnavailableError, type VoiceService } from '../services/voice.js';
import {
  ConfigNotFoundError,
  createConfigBlockWriter,
  type ConfigBlockWriter,
} from '../config/writer.js';
import { broadcast } from '../server.js';

export interface VoiceRouterDeps {
  service: VoiceService;
  config: ConfigBlockWriter;
}

/** The settings the phone app edits, as GET / PUT /api/voice/settings return them. */
export interface VoiceSettingsView {
  enabled: boolean;
  wakeWord: string;
  requirePresence: boolean;
  speakReplies: boolean;
  hasApiKey: boolean;
}

const YAML_KEYS = {
  enabled: 'enabled',
  wakeWord: 'wake_word',
  requirePresence: 'require_presence',
  speakReplies: 'speak_replies',
} as const;

/** Remove `api-key.*.tmp` files a crashed or failed write left behind (they hold a key). */
export function removeStaleKeyTemps(file: string): void {
  const dir = path.dirname(file);
  const prefix = `${path.basename(file)}.`;
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name.startsWith(prefix) && name.endsWith('.tmp')) {
      try {
        fs.rmSync(path.join(dir, name), { force: true });
      } catch {
        // best effort
      }
    }
  }
}

/** Write the key file atomically: dir 700, file 600. A temp file never outlives the call. */
export function writeApiKey(file: string, key: string, rename = fs.renameSync): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  removeStaleKeyTemps(file);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, `${key}\n`, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    rename(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true }); // gone already after a successful rename
  }
}

export function createVoiceRouter(deps: VoiceRouterDeps): Router {
  const router = Router();
  const { service } = deps;

  const view = () => {
    const s = service.currentSettings();
    const settings: VoiceSettingsView = {
      enabled: s.enabled,
      wakeWord: s.wakeWord,
      requirePresence: s.requirePresence,
      speakReplies: s.speakReplies,
      hasApiKey: service.hasApiKey(),
    };
    return { status: service.status(), settings };
  };

  const failed = (res: Response, error: unknown, what: string) => {
    if (error instanceof ConfigNotFoundError) {
      return res.status(409).json({ error: 'not_configured' });
    }
    console.error(`[Voice] Could not ${what}:`, (error as Error).message);
    return res.status(500).json({ error: `Could not ${what}` });
  };

  router.get('/status', (_req, res) => {
    res.json(service.status());
  });

  router.post(
    '/command',
    requireKind('local', 'internal'),
    validateBody(voiceCommandSchema),
    async (req, res) => {
      const { text } = req.body as { text: string };
      try {
        const { reply, action } = await service.command(text);
        res.json({ reply, action });
      } catch (error) {
        if (error instanceof VoiceUnavailableError) {
          return res
            .status(409)
            .json({ error: error.reason === 'disabled' ? 'voice_disabled' : 'busy' });
        }
        console.error('[Voice] Command failed:', (error as Error).message);
        res.status(500).json({ error: 'Command failed' });
      }
    }
  );

  router.get('/settings', (_req, res) => {
    try {
      res.json(view());
    } catch (error) {
      failed(res, error, 'read the voice settings');
    }
  });

  router.put(
    '/settings',
    configWriteLimiter,
    validateBody(voiceSettingsUpdateSchema),
    async (req, res) => {
      const body = req.body as Partial<Record<keyof typeof YAML_KEYS, string | boolean>>;
      try {
        deps.config.read('voice'); // 409 not_configured before anything else
        if (body.enabled === true && !(await service.checkInstalledNow())) {
          return res.status(409).json({ error: 'not_installed' });
        }
        const current = service.currentSettings();
        // The listener has the last word on a wake phrase (it may canonicalise
        // or refuse one the pattern allows); not installed: the pattern alone.
        if (
          typeof body.wakeWord === 'string' &&
          body.wakeWord !== current.wakeWord &&
          service.installedNow()
        ) {
          const problem = await service.checkWakeWord(body.wakeWord);
          if (problem) {
            return res.status(400).json({
              error: 'Validation failed',
              details: [{ field: 'wakeWord', message: problem }],
            });
          }
        }
        const values: Record<string, unknown> = {};
        for (const [field, yamlKey] of Object.entries(YAML_KEYS) as Array<
          [keyof typeof YAML_KEYS, string]
        >) {
          if (body[field] !== undefined && body[field] !== current[field]) {
            values[yamlKey] = body[field];
          }
        }
        if (Object.keys(values).length > 0) {
          deps.config.update('voice', values);
          // configEvents also triggers this; calling it here keeps the answer current.
          service.reconfigure();
        }
        res.json(view());
      } catch (error) {
        failed(res, error, 'save the voice settings');
      }
    }
  );

  router.put('/api-key', configWriteLimiter, (req, res) => {
    // Not validateBody: its issues could describe the value. Nothing about the
    // key is ever logged or sent back.
    const parsed = voiceApiKeySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'invalid_key',
        message: 'That does not look like an Anthropic API key (it starts with sk-ant-).',
      });
    }
    try {
      writeApiKey(service.apiKeyFile, parsed.data.key);
      console.log('[Voice] Anthropic API key saved');
      res.json({ hasApiKey: true });
    } catch (error) {
      console.error('[Voice] Could not save the API key:', (error as NodeJS.ErrnoException).code);
      res.status(500).json({ error: 'Could not save the API key' });
    }
  });

  router.delete('/api-key', configWriteLimiter, (_req, res) => {
    try {
      fs.rmSync(service.apiKeyFile, { force: true });
      removeStaleKeyTemps(service.apiKeyFile);
      console.log('[Voice] Anthropic API key removed');
      res.json({ hasApiKey: false });
    } catch (error) {
      console.error('[Voice] Could not remove the API key:', (error as NodeJS.ErrnoException).code);
      res.status(500).json({ error: 'Could not remove the API key' });
    }
  });

  return router;
}

voiceService.on('change', (status) => broadcast('voice', status));
// A write that crashed mid-way (power loss) may have left a temp copy of the key.
removeStaleKeyTemps(voiceService.apiKeyFile);

export default createVoiceRouter({ service: voiceService, config: createConfigBlockWriter() });
