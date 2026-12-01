import { describe, expect, it } from 'vitest';
import { DEFAULT_WAKE_WORD, MAX_TEXT, parseVoiceStatus } from './useVoiceStatus';

const valid = {
  installed: true,
  enabled: true,
  state: 'thinking',
  wakeWord: 'hey mirror',
  transcript: 'what is the weather at KSFO',
  reply: null,
  spotlight: { module: 'metar', until: 1_700_000_015_000 },
  problem: null,
};

describe('parseVoiceStatus', () => {
  it('accepts a well-formed status', () => {
    expect(parseVoiceStatus(valid)).toEqual(valid);
  });

  it('rejects non-objects and unknown states', () => {
    expect(parseVoiceStatus(null)).toBeNull();
    expect(parseVoiceStatus('listening')).toBeNull();
    expect(parseVoiceStatus([])).toBeNull();
    expect(parseVoiceStatus({ ...valid, state: 'shouting' })).toBeNull();
    expect(parseVoiceStatus({ installed: true, enabled: true })).toBeNull();
  });

  it('treats missing or non-boolean flags as false', () => {
    const s = parseVoiceStatus({ state: 'idle', installed: 'yes', enabled: 1 });
    expect(s?.installed).toBe(false);
    expect(s?.enabled).toBe(false);
  });

  it('falls back to the default wake word', () => {
    expect(parseVoiceStatus({ ...valid, wakeWord: 42 })?.wakeWord).toBe(DEFAULT_WAKE_WORD);
    expect(parseVoiceStatus({ ...valid, wakeWord: '   ' })?.wakeWord).toBe(DEFAULT_WAKE_WORD);
  });

  it('cleans and caps text', () => {
    const s = parseVoiceStatus({
      ...valid,
      transcript: '  what\n\tis\u0007 the   time ',
      reply: 'x'.repeat(MAX_TEXT + 50),
    });
    expect(s?.transcript).toBe('what is the time');
    expect(s?.reply).toHaveLength(MAX_TEXT);
    expect(s?.reply?.endsWith('…')).toBe(true);
    expect(parseVoiceStatus({ ...valid, transcript: 7 })?.transcript).toBeNull();
    expect(parseVoiceStatus({ ...valid, reply: '' })?.reply).toBeNull();
  });

  it('drops malformed spotlights', () => {
    const bad = [
      { module: 'metar' },
      { module: 'metar', until: 'soon' },
      { module: 'metar', until: Number.NaN },
      { module: '../etc', until: 1 },
      { module: 'METAR', until: 1 },
      'metar',
    ];
    for (const spotlight of bad) {
      expect(parseVoiceStatus({ ...valid, spotlight })?.spotlight).toBeNull();
    }
  });

  it('keeps only known problems', () => {
    expect(parseVoiceStatus({ ...valid, problem: 'no_microphone' })?.problem).toBe('no_microphone');
    expect(parseVoiceStatus({ ...valid, problem: 'failed' })?.problem).toBe('failed');
    expect(parseVoiceStatus({ ...valid, problem: 'on_fire' })?.problem).toBeNull();
  });
});
