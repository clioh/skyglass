/**
 * Spotify Connect (Soloist) API Routes. See services/spotify.ts, docs/SPOTIFY.md.
 *
 * GET  /api/spotify/status     SpotifyStatus (now-playing widget and idle screen)
 * GET  /api/spotify/cover/:id  current track's cover, fetched from
 *                              https://i.scdn.co/image/<id> (the CSP's img-src
 *                              does not allow Spotify's host, and is not widened)
 * GET  /api/spotify/settings   { status, settings } (phone app)
 * PUT  /api/spotify/settings   partial { enabled, deviceName, initialVolume, idleScreen, defaultUri }
 *                              → same shape as GET; saved to config.yaml `spotify:`.
 *                              Only changed fields are written; Soloist restarts only
 *                              when its command line changes (device name, volume).
 *                              defaultUri: a spotify:playlist|album|track|episode URI or
 *                              open.spotify.com link (stored as a URI), '' to clear.
 *
 * Every status change broadcasts WS { type: 'spotify', data: SpotifyStatus }.
 */

import { Router, type Request, type Response } from 'express';
import { spotifyCoverIdSchema, spotifySettingsUpdateSchema } from '../validation/schemas.js';
import { validateBody } from '../middleware/validate.js';
import { configWriteLimiter } from '../middleware/rateLimiter.js';
import {
  fetchCover,
  normalizeSpotifyUri,
  spotifyService,
  type CoverImage,
  type SpotifyService,
} from '../services/spotify.js';
import {
  ConfigNotFoundError,
  createConfigBlockWriter,
  type ConfigBlockWriter,
} from '../config/writer.js';
import { broadcast } from '../server.js';

export interface SpotifyRouterDeps {
  service: SpotifyService;
  fetchCover: (id: string) => Promise<CoverImage>;
  /** config.yaml `spotify:` block (PUT /settings). */
  config?: ConfigBlockWriter;
}

const YAML_KEYS = {
  enabled: 'enabled',
  deviceName: 'device_name',
  initialVolume: 'initial_volume',
  idleScreen: 'idle_screen',
  defaultUri: 'default_uri',
} as const;

export function createSpotifyRouter(deps: SpotifyRouterDeps): Router {
  const router = Router();
  const { service } = deps;
  const config = deps.config ?? createConfigBlockWriter();
  // One entry, the current track's cover (served only while it is current).
  let cached: { id: string; image: CoverImage } | null = null;
  let pending: { id: string; promise: Promise<CoverImage> } | null = null;

  const view = () => {
    const s = service.currentSettings();
    return {
      status: service.status(),
      settings: {
        enabled: s.enabled,
        deviceName: s.deviceName,
        initialVolume: s.initialVolume,
        idleScreen: s.idleScreen,
        defaultUri: s.defaultUri,
      },
    };
  };

  router.get('/status', (_req, res) => {
    res.json(service.status());
  });

  router.get('/settings', (_req, res) => {
    res.json(view());
  });

  router.put(
    '/settings',
    configWriteLimiter,
    validateBody(spotifySettingsUpdateSchema),
    (req: Request, res: Response) => {
      const body = req.body as Partial<Record<keyof typeof YAML_KEYS, string | number | boolean>>;
      if (typeof body.defaultUri === 'string' && body.defaultUri.trim() !== '') {
        const uri = normalizeSpotifyUri(body.defaultUri);
        if (!uri) {
          return res.status(400).json({
            error: 'Validation failed',
            details: [
              {
                field: 'defaultUri',
                message: 'Use a Spotify playlist, album, track or episode link',
              },
            ],
          });
        }
        body.defaultUri = uri;
      } else if (typeof body.defaultUri === 'string') {
        body.defaultUri = '';
      }
      try {
        config.read('spotify'); // 409 not_configured before anything else
        if (body.enabled === true && !service.status().installed) {
          return res.status(409).json({ error: 'not_installed' });
        }
        const current = service.currentSettings();
        const values: Record<string, unknown> = {};
        for (const [field, yamlKey] of Object.entries(YAML_KEYS) as Array<
          [keyof typeof YAML_KEYS, string]
        >) {
          if (body[field] !== undefined && body[field] !== current[field]) {
            values[yamlKey] = body[field];
          }
        }
        if (Object.keys(values).length > 0) {
          config.update('spotify', values);
          // configEvents also triggers this; a same command line leaves Soloist alone.
          service.reconfigure();
        }
        res.json(view());
      } catch (error) {
        if (error instanceof ConfigNotFoundError) {
          return res.status(409).json({ error: 'not_configured' });
        }
        console.error('[Spotify] Could not save the settings:', (error as Error).message);
        res.status(500).json({ error: 'Could not save the Spotify settings' });
      }
    }
  );

  router.get('/cover/:id', async (req: Request, res: Response) => {
    const parsed = spotifyCoverIdSchema.safeParse(req.params.id);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid cover id' });
    const id = parsed.data;
    // Only the current track's cover: this is not a general image proxy. The
    // widget's previous cover stays in the browser cache (max-age below), so a
    // crossfade never needs the old id from here.
    if (id !== service.currentCoverId()) {
      return res.status(404).json({ error: 'Not the current cover' });
    }
    try {
      let image: CoverImage;
      if (cached?.id === id) {
        image = cached.image;
      } else {
        if (pending?.id !== id) pending = { id, promise: deps.fetchCover(id) };
        const mine = pending;
        try {
          image = await mine.promise;
        } finally {
          if (pending === mine) pending = null;
        }
        cached = { id, image };
      }
      res.setHeader('Content-Type', image.contentType);
      // File ids are content-addressed: the same id is always the same image.
      res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
      res.send(image.body);
    } catch (error) {
      console.warn(`[Spotify] Cover ${id} unavailable:`, (error as Error).message);
      res.status(502).json({ error: 'Cover unavailable' });
    }
  });

  return router;
}

spotifyService.on('change', (status) => broadcast('spotify', status));

export default createSpotifyRouter({ service: spotifyService, fetchCover });
