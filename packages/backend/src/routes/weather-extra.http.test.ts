/**
 * HTTP-level tests for /api/weather/hourly and /api/weather/alerts: the real
 * weather router (validation + error mapping) on an ephemeral port, with the
 * outbound fetch stubbed. No real network calls.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import weatherRoutes from './weather.js';
import { clearHourlyCache } from '../services/weather.js';
import { clearAlertsCache } from '../services/weather-alerts.js';

const realFetch = globalThis.fetch;
const upstream = vi.fn<(url: string) => Promise<Response>>();
let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use('/api/weather', weatherRoutes);
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(base)) return realFetch(input, init);
    return upstream(url);
  });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  upstream.mockReset();
  upstream.mockRejectedValue(new Error('unrouted'));
  clearHourlyCache();
  clearAlertsCache();
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function openMeteoHourly(hours: number) {
  const start = Math.floor(Date.now() / 3_600_000) * 3600;
  const time = Array.from({ length: hours }, (_, i) => start + i * 3600);
  return {
    timezone: 'America/New_York',
    hourly: {
      time,
      temperature_2m: time.map(() => 50),
      apparent_temperature: time.map(() => 45),
      precipitation_probability: time.map(() => 10),
      precipitation: time.map(() => 0),
      weather_code: time.map(() => 2),
      is_day: time.map(() => 1),
      wind_speed_10m: time.map(() => 8),
    },
    minutely_15: {
      time: Array.from({ length: 16 }, (_, i) => start + i * 900),
      precipitation: new Array(16).fill(0),
    },
  };
}

describe('GET /api/weather/hourly', () => {
  it('returns the hourly contract and serves different hours from one upstream call', async () => {
    upstream.mockResolvedValue(json(openMeteoHourly(49)));
    const res = await fetch(`${base}/api/weather/hourly?lat=40.71&lon=-74.01&units=metric&hours=6`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.hours).toHaveLength(6);
    expect(body.hours[0]).toMatchObject({
      temperature: 50,
      precipitationProbability: 10,
      weatherCode: 2,
      description: 'Partly cloudy',
      isDay: true,
      windSpeed: 8,
    });
    expect(new Date(body.hours[0].time).toISOString()).toBe(body.hours[0].time);
    expect(body.nextPrecipitation).toEqual({ startsInMinutes: null, endsInMinutes: null });
    expect(body.units).toBe('metric');
    expect(body.timezone).toBe('America/New_York');

    const url = upstream.mock.calls[0][0];
    expect(url).toContain('timeformat=unixtime');
    expect(url).toContain('minutely_15=precipitation');
    expect(url).toContain('forecast_hours=49');

    const again = await (
      await fetch(`${base}/api/weather/hourly?lat=40.71&lon=-74.01&units=metric`)
    ).json();
    expect(again.hours).toHaveLength(12);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it('validates hours and coordinates', async () => {
    for (const q of [
      'lat=40&lon=-74&hours=0',
      'lat=40&lon=-74&hours=49',
      'lat=91&lon=0',
      'lon=0',
    ]) {
      const res = await fetch(`${base}/api/weather/hourly?${q}`);
      expect(res.status, q).toBe(400);
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it('maps upstream failures to a safe 502', async () => {
    upstream.mockResolvedValue(new Response('boom <html>secret</html>', { status: 500 }));
    const res = await fetch(`${base}/api/weather/hourly?lat=40&lon=-74`);
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.error).toMatch(/^Failed to fetch hourly forecast/);
    expect(JSON.stringify(body)).not.toContain('secret');
  });
});

describe('GET /api/weather/alerts', () => {
  it('returns active alerts', async () => {
    upstream.mockResolvedValue(
      json({
        features: [
          {
            properties: {
              id: 'urn:1',
              status: 'Actual',
              messageType: 'Alert',
              event: 'Winter Storm Warning',
              severity: 'Severe',
              ends: new Date(Date.now() + 3_600_000).toISOString(),
            },
          },
        ],
      })
    );
    const res = await fetch(`${base}/api/weather/alerts?lat=40.71&lon=-74.01`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.supported).toBe(true);
    expect(body.alerts).toHaveLength(1);
    expect(body.alerts[0]).toMatchObject({ event: 'Winter Storm Warning', severity: 'severe' });
  });

  it('answers 200 supported: false outside NWS coverage', async () => {
    upstream.mockResolvedValue(json({ status: 400, detail: 'out of bounds' }, 400));
    const res = await fetch(`${base}/api/weather/alerts?lat=51.5&lon=-0.12`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ supported: false, alerts: [] });
  });

  it('maps other failures to a safe 502', async () => {
    upstream.mockResolvedValue(json({ detail: 'secret' }, 503));
    const res = await fetch(`${base}/api/weather/alerts?lat=40&lon=-74`);
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.error).toMatch(/^Failed to fetch weather alerts/);
    expect(JSON.stringify(body)).not.toContain('secret');
  });

  it('validates coordinates', async () => {
    const res = await fetch(`${base}/api/weather/alerts?lat=abc&lon=0`);
    expect(res.status).toBe(400);
  });
});
