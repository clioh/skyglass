/**
 * Tides & Surf API Route (NOAA CO-OPS + Open-Meteo Marine)
 * GET /api/tides?lat=&lon=&units=imperial|metric&station=<NOAA id>
 */

import { Router } from 'express';
import { validateQuery } from '../middleware/validate.js';
import { tidesQuerySchema } from '../validation/schemas.js';
import { getTides, type Units } from '../services/tides.js';
import { upstreamErrorResponse } from '../services/upstream.js';

const router = Router();

router.get('/', validateQuery(tidesQuerySchema), async (req, res) => {
  const { lat, lon, units, station } = req.query as unknown as {
    lat: number;
    lon: number;
    units: Units;
    station?: string;
  };
  try {
    res.json(await getTides(lat, lon, units, station));
  } catch (error) {
    console.error('Tides route error:', error instanceof Error ? error.message : error);
    const { status, body } = upstreamErrorResponse(error, 'Failed to fetch tides');
    res.status(status).json(body);
  }
});

export default router;
