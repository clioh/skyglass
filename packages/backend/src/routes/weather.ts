/**
 * General Weather API Routes (Open-Meteo)
 * GET /api/weather/current?lat=&lon=&units=imperial|metric
 * GET /api/weather/forecast?lat=&lon=&units=&days=5
 * GET /api/weather/hourly?lat=&lon=&units=&hours=12
 * GET /api/weather/alerts?lat=&lon=   (US National Weather Service)
 */

import { Router } from 'express';
import { validateQuery } from '../middleware/validate.js';
import {
  weatherAlertsQuerySchema,
  weatherCurrentQuerySchema,
  weatherForecastQuerySchema,
  weatherHourlyQuerySchema,
} from '../validation/schemas.js';
import {
  getCurrentWeather,
  getHourlyForecast,
  getWeatherForecast,
  type Units,
} from '../services/weather.js';
import { getWeatherAlerts } from '../services/weather-alerts.js';
import { upstreamErrorResponse } from '../services/upstream.js';

const router = Router();

router.get('/current', validateQuery(weatherCurrentQuerySchema), async (req, res) => {
  const { lat, lon, units } = req.query as unknown as { lat: number; lon: number; units: Units };
  try {
    res.json(await getCurrentWeather(lat, lon, units));
  } catch (error) {
    console.error('Weather route error:', error instanceof Error ? error.message : error);
    const { status, body } = upstreamErrorResponse(error, 'Failed to fetch weather');
    res.status(status).json(body);
  }
});

router.get('/forecast', validateQuery(weatherForecastQuerySchema), async (req, res) => {
  const { lat, lon, units, days } = req.query as unknown as {
    lat: number;
    lon: number;
    units: Units;
    days: number;
  };
  try {
    res.json(await getWeatherForecast(lat, lon, units, days));
  } catch (error) {
    console.error('Forecast route error:', error instanceof Error ? error.message : error);
    const { status, body } = upstreamErrorResponse(error, 'Failed to fetch forecast');
    res.status(status).json(body);
  }
});

router.get('/hourly', validateQuery(weatherHourlyQuerySchema), async (req, res) => {
  const { lat, lon, units, hours } = req.query as unknown as {
    lat: number;
    lon: number;
    units: Units;
    hours: number;
  };
  try {
    res.json(await getHourlyForecast(lat, lon, units, hours));
  } catch (error) {
    console.error('Hourly route error:', error instanceof Error ? error.message : error);
    const { status, body } = upstreamErrorResponse(error, 'Failed to fetch hourly forecast');
    res.status(status).json(body);
  }
});

router.get('/alerts', validateQuery(weatherAlertsQuerySchema), async (req, res) => {
  const { lat, lon } = req.query as unknown as { lat: number; lon: number };
  try {
    res.json(await getWeatherAlerts(lat, lon));
  } catch (error) {
    console.error('Alerts route error:', error instanceof Error ? error.message : error);
    const { status, body } = upstreamErrorResponse(error, 'Failed to fetch weather alerts');
    res.status(status).json(body);
  }
});

export default router;
