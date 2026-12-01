import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  alertsKey,
  cleanText,
  clearAlertsCache,
  getWeatherAlerts,
  mapAlerts,
  MAX_DESCRIPTION_CHARS,
} from './weather-alerts.js';
import { UpstreamError, USER_AGENT } from './upstream.js';

const NOW = Date.parse('2026-11-15T19:00:00Z');

function feature(props: Record<string, unknown>) {
  return {
    id: `https://api.weather.gov/alerts/${String(props.id ?? 'x')}`,
    properties: {
      id: 'urn:oid:1',
      status: 'Actual',
      messageType: 'Alert',
      event: 'Wind Advisory',
      severity: 'Moderate',
      urgency: 'Expected',
      certainty: 'Likely',
      headline: 'Wind Advisory issued November 15',
      description: '* WHAT...Southeast winds\n15 to 25 mph.\n\n* WHERE...Island.',
      instruction: 'Use extra caution.',
      areaDesc: 'Prince of Wales Island',
      senderName: 'NWS Juneau AK',
      onset: '2026-11-15T09:09:00-09:00',
      expires: '2026-11-15T17:15:00-09:00',
      ends: '2026-11-16T06:00:00-09:00',
      ...props,
    },
  };
}

describe('mapAlerts', () => {
  it('maps an NWS alert', () => {
    const out = mapAlerts({ features: [feature({})] }, NOW, 'f');
    expect(out).toEqual({
      supported: true,
      fetchedAt: 'f',
      alerts: [
        {
          id: 'urn:oid:1',
          event: 'Wind Advisory',
          severity: 'moderate',
          urgency: 'Expected',
          certainty: 'Likely',
          headline: 'Wind Advisory issued November 15',
          description: '* WHAT...Southeast winds 15 to 25 mph. * WHERE...Island.',
          instruction: 'Use extra caution.',
          areaDesc: 'Prince of Wales Island',
          sender: 'NWS Juneau AK',
          onset: '2026-11-15T18:09:00.000Z',
          expires: '2026-11-16T02:15:00.000Z',
          ends: '2026-11-16T15:00:00.000Z',
        },
      ],
    });
  });

  it('drops tests, cancels and ended alerts', () => {
    const out = mapAlerts(
      {
        features: [
          feature({ id: 'test', status: 'Test' }),
          feature({ id: 'cancel', messageType: 'Cancel' }),
          feature({ id: 'ended', ends: '2026-11-15T18:00:00Z' }),
          feature({ id: 'expired', ends: null, expires: '2026-11-15T18:59:00Z' }),
          feature({ id: 'keep', ends: null, expires: '2026-11-15T20:00:00Z' }),
          feature({ id: 'noevent', event: '' }),
        ],
      },
      NOW,
      'f'
    );
    expect(out.alerts.map((a) => a.id)).toEqual(['keep']);
  });

  it('sorts most severe first, then soonest onset', () => {
    const out = mapAlerts(
      {
        features: [
          feature({ id: 'minor', severity: 'Minor', onset: '2026-11-15T10:00:00Z' }),
          feature({ id: 'severe-late', severity: 'Severe', onset: '2026-11-16T10:00:00Z' }),
          feature({ id: 'unknown', severity: 'Bogus' }),
          feature({ id: 'severe-early', severity: 'Severe', onset: '2026-11-15T10:00:00Z' }),
          feature({ id: 'extreme', severity: 'Extreme' }),
        ],
      },
      NOW,
      'f'
    );
    expect(out.alerts.map((a) => a.id)).toEqual([
      'extreme',
      'severe-early',
      'severe-late',
      'minor',
      'unknown',
    ]);
    expect(out.alerts[4].severity).toBe('unknown');
  });

  it('nulls missing optional text and falls back to effective for onset', () => {
    const out = mapAlerts(
      {
        features: [
          feature({
            headline: null,
            instruction: '   ',
            senderName: undefined,
            onset: null,
            effective: '2026-11-15T12:00:00Z',
            description: undefined,
          }),
        ],
      },
      NOW,
      'f'
    );
    const a = out.alerts[0];
    expect(a.headline).toBeNull();
    expect(a.instruction).toBeNull();
    expect(a.sender).toBeNull();
    expect(a.description).toBe('');
    expect(a.onset).toBe('2026-11-15T12:00:00.000Z');
  });

  it('throws on a body without features', () => {
    expect(() => mapAlerts({} as never, NOW, 'f')).toThrow(UpstreamError);
  });
});

describe('cleanText', () => {
  it('collapses whitespace and caps on a word boundary', () => {
    expect(cleanText('  a\n\n b\tc ', 50)).toBe('a b c');
    const long = 'word '.repeat(300);
    const out = cleanText(long, MAX_DESCRIPTION_CHARS)!;
    expect(out.length).toBeLessThanOrEqual(MAX_DESCRIPTION_CHARS);
    expect(out.endsWith('word…')).toBe(true);
    expect(cleanText(null, 10)).toBeNull();
  });
});

describe('alertsKey', () => {
  it('rounds to 2 dp', () => {
    expect(alertsKey(40.71283, -74.00597)).toBe('40.71,-74.01');
  });
});

describe('getWeatherAlerts', () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    clearAlertsCache();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/geo+json' },
    });

  it('asks NWS for the point with geo+json and a User-Agent, and caches per 2 dp point', async () => {
    const future = new Date(Date.now() + 3600_000).toISOString();
    fetchMock.mockResolvedValue(json({ features: [feature({ ends: future })] }));
    const out = await getWeatherAlerts(40.712345, -74.006789);
    expect(out.supported).toBe(true);
    expect(out.alerts).toHaveLength(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.weather.gov/alerts/active?point=40.7123,-74.0068');
    const headers = init?.headers as Record<string, string>;
    expect(headers.Accept).toBe('application/geo+json');
    expect(headers['User-Agent']).toBe(USER_AGENT);

    await getWeatherAlerts(40.714, -74.009);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reports supported: false for points outside NWS coverage, and remembers it', async () => {
    fetchMock.mockResolvedValue(
      json({ title: 'Invalid Parameter', detail: 'out of bounds', status: 400 }, 400)
    );
    const out = await getWeatherAlerts(51.5, -0.12);
    expect(out).toMatchObject({ supported: false, alerts: [] });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Past the 5-minute alerts TTL, but still within the 24 h unsupported window.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 60 * 60_000);
    expect((await getWeatherAlerts(51.5, -0.12)).supported).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 25 * 60 * 60_000);
    fetchMock.mockResolvedValue(json({ features: [] }));
    expect((await getWeatherAlerts(51.5, -0.12)).supported).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('treats 404 as unsupported too', async () => {
    fetchMock.mockResolvedValue(json({ status: 404 }, 404));
    expect((await getWeatherAlerts(10, 10)).supported).toBe(false);
  });

  it('throws a generic UpstreamError on other failures', async () => {
    fetchMock.mockResolvedValue(json({ detail: 'secret upstream detail' }, 503));
    await expect(getWeatherAlerts(40, -74)).rejects.toThrow('Upstream returned 503');
  });
});
