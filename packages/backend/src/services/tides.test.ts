import { describe, it, expect } from 'vitest';
import {
  distanceKm,
  findStation,
  mapMarine,
  marineKey,
  nearestStation,
  noaaBeginDate,
  parseNoaaTime,
  parsePredictions,
  parseStations,
  selectTides,
  type TideStation,
} from './tides.js';
import { UpstreamError } from './upstream.js';

const STATIONS: TideStation[] = [
  { id: '9410170', name: 'SAN DIEGO (Broadway)', latitude: 32.7142, longitude: -117.1736 },
  { id: '9410230', name: 'La Jolla', latitude: 32.8669, longitude: -117.2571 },
  { id: '9414290', name: 'San Francisco', latitude: 37.8063, longitude: -122.4659 },
];

describe('parseStations', () => {
  it('keeps id, name and position and drops malformed rows', () => {
    const out = parseStations({
      count: 4,
      stations: [
        { id: '9410170', name: ' San Diego ', lat: 32.71, lng: -117.17, type: 'R', extra: 1 },
        { id: '8443970', name: '', lat: 42.35, lng: -71.05 },
        { id: 'bad id!', name: 'x', lat: 1, lng: 1 },
        { id: '1234567', name: 'No position', lat: null, lng: 2 },
      ],
    });
    expect(out).toEqual([
      { id: '9410170', name: 'San Diego', latitude: 32.71, longitude: -117.17 },
      { id: '8443970', name: '8443970', latitude: 42.35, longitude: -71.05 },
    ]);
  });

  it('throws an UpstreamError on an unusable body', () => {
    expect(() => parseStations({})).toThrow(UpstreamError);
    expect(() => parseStations({ stations: [] })).toThrow(UpstreamError);
  });
});

describe('nearest station', () => {
  it('computes great-circle distance', () => {
    // San Diego → San Francisco is ~740 km.
    const d = distanceKm(32.7142, -117.1736, 37.8063, -122.4659);
    expect(d).toBeGreaterThan(720);
    expect(d).toBeLessThan(760);
    expect(distanceKm(10, 10, 10, 10)).toBe(0);
  });

  it('picks the closest station', () => {
    const near = nearestStation(STATIONS, 32.85, -117.27);
    expect(near?.id).toBe('9410230');
    expect(near?.distanceKm).toBeGreaterThan(0);
    expect(near?.distanceKm).toBeLessThan(5);
    expect(nearestStation(STATIONS, 32.71, -117.17)?.id).toBe('9410170');
  });

  it('returns null beyond 150 km (inland or abroad)', () => {
    expect(nearestStation(STATIONS, 39.74, -104.99)).toBeNull(); // Denver
    expect(nearestStation(STATIONS, 51.5, -0.12)).toBeNull(); // London
    expect(nearestStation([], 32.7, -117.1)).toBeNull();
    // ~120 km inland from San Diego is still in range.
    expect(nearestStation(STATIONS, 32.8, -115.9)?.id).toBe('9410170');
  });

  it('looks up an explicit station id with its distance from the point', () => {
    const s = findStation(STATIONS, '9414290', 32.71, -117.17);
    expect(s?.name).toBe('San Francisco');
    expect(s?.distanceKm).toBeGreaterThan(700);
    expect(findStation(STATIONS, '0000000', 32.71, -117.17)).toBeNull();
  });
});

describe('NOAA predictions', () => {
  it('parses GMT "YYYY-MM-DD HH:MM" to ISO instants', () => {
    expect(parseNoaaTime('2026-11-14 18:41')).toBe('2026-11-14T18:41:00.000Z');
    expect(parseNoaaTime('2026-01-01 00:00')).toBe('2026-01-01T00:00:00.000Z');
    for (const bad of ['2026-11-14T18:41', '2026-13-01 00:00', '2026-02-31 01:00', '', 42, null]) {
      expect(parseNoaaTime(bad), String(bad)).toBeNull();
    }
  });

  it('maps hilo predictions and sorts them', () => {
    const out = parsePredictions({
      predictions: [
        { t: '2026-11-14 09:15', v: '3.405', type: 'H' },
        { t: '2026-11-14 02:05', v: '0.458', type: 'L' },
        { t: '2026-11-14 11:51', v: '-0.247', type: 'LL' },
        { t: 'garbage', v: '1', type: 'H' },
        { t: '2026-11-14 12:00', v: 'x', type: 'H' },
        { t: '2026-11-14 13:00', v: '1.0', type: '?' },
      ],
    });
    expect(out).toEqual([
      { time: '2026-11-14T02:05:00.000Z', type: 'low', height: 0.46 },
      { time: '2026-11-14T09:15:00.000Z', type: 'high', height: 3.41 },
      { time: '2026-11-14T11:51:00.000Z', type: 'low', height: -0.25 },
    ]);
  });

  it('treats a NOAA error body (HTTP 200) as an upstream failure', () => {
    const body = {
      error: { message: ' The station is not a valid station or there is system error.' },
    };
    expect(() => parsePredictions(body)).toThrow(UpstreamError);
    expect(() => parsePredictions(body)).toThrow('Tide predictions unavailable');
    expect(() => parsePredictions({})).toThrow(UpstreamError);
  });

  it('selects from the last tide before now through 48 h ahead', () => {
    const events = parsePredictions({
      predictions: [
        { t: '2026-11-14 02:00', v: '0.5', type: 'L' },
        { t: '2026-11-14 09:00', v: '3.4', type: 'H' },
        { t: '2026-11-14 15:00', v: '1.0', type: 'L' },
        { t: '2026-11-15 20:00', v: '4.8', type: 'H' },
        { t: '2026-11-16 15:00', v: '0.9', type: 'L' },
      ],
    });
    const now = Date.parse('2026-11-14T12:00:00Z');
    expect(selectTides(events, now).map((e) => e.time)).toEqual([
      '2026-11-14T09:00:00.000Z',
      '2026-11-14T15:00:00.000Z',
      '2026-11-15T20:00:00.000Z',
    ]);
    // Before the first event: nothing before now, start at the first.
    expect(selectTides(events, Date.parse('2026-11-13T00:00:00Z'))[0].time).toBe(
      '2026-11-14T02:00:00.000Z'
    );
    expect(selectTides([], now)).toEqual([]);
  });

  it('starts the request from yesterday in UTC', () => {
    expect(noaaBeginDate(Date.parse('2026-11-15T00:30:00Z'))).toBe('20261114');
    expect(noaaBeginDate(Date.parse('2026-01-01T23:00:00Z'))).toBe('20251231');
  });
});

describe('Open-Meteo Marine mapping', () => {
  it('maps current wave, swell and water temperature', () => {
    expect(
      mapMarine({
        current: {
          time: '2026-11-15T19:00',
          wave_height: 6.037,
          wave_direction: 266,
          wave_period: 12.8,
          swell_wave_height: 5.512,
          swell_wave_direction: 359.6,
          swell_wave_period: 10.9,
          sea_surface_temperature: 63.46,
        },
      })
    ).toEqual({
      waveHeight: 6,
      wavePeriod: 12.8,
      waveDirection: 266,
      swellHeight: 5.5,
      swellPeriod: 10.9,
      swellDirection: 0,
      waterTemperature: 63.5,
    });
  });

  it('keeps partial data with nulls', () => {
    const s = mapMarine({ current: { wave_height: 1.2, sea_surface_temperature: null } });
    expect(s?.waveHeight).toBe(1.2);
    expect(s?.waterTemperature).toBeNull();
    expect(s?.swellHeight).toBeNull();
  });

  it('returns null inland, where every value is null', () => {
    expect(
      mapMarine({
        current: {
          time: '2026-11-15T19:00',
          wave_height: null,
          wave_direction: null,
          wave_period: null,
          swell_wave_height: null,
          swell_wave_direction: null,
          swell_wave_period: null,
          sea_surface_temperature: null,
        },
      })
    ).toBeNull();
  });

  it('throws when the body has no current block', () => {
    expect(() => mapMarine({})).toThrow(UpstreamError);
  });

  it('keys the cache by 2 dp point and units', () => {
    expect(marineKey(32.71449, -117.17361, 'imperial')).toBe('32.71,-117.17|imperial');
  });
});
