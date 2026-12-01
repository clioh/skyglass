import { describe, expect, it } from 'vitest';
import {
  MAX_SPOTLIGHT_MS,
  activeSpotlight,
  exchangeInProgress,
  micOpen,
  replySize,
  showNoMicrophone,
  voiceView,
} from './voiceRules';
import type { VoiceStatus } from './modules/useVoiceStatus';

const T0 = 1_700_000_000_000;

function status(over: Partial<VoiceStatus> = {}): VoiceStatus {
  return {
    installed: true,
    enabled: true,
    state: 'idle',
    wakeWord: 'hey mirror',
    transcript: null,
    reply: null,
    spotlight: null,
    problem: null,
    ...over,
  };
}

const known = (id: string) => id === 'metar' || id === 'digital-clock';
const spotInput = { now: T0, awake: true, preview: false, known };

describe('voiceView', () => {
  it('is off without a status, when not installed or disabled', () => {
    expect(voiceView(null, true)).toBe('none');
    expect(voiceView(status({ installed: false }), true)).toBe('none');
    expect(voiceView(status({ enabled: false, state: 'listening' }), true)).toBe('none');
  });

  it('maps each state while someone is present', () => {
    expect(voiceView(status({ state: 'off' }), true)).toBe('none');
    expect(voiceView(status({ state: 'standby' }), true)).toBe('none');
    expect(voiceView(status({ state: 'idle' }), true)).toBe('idle');
    expect(voiceView(status({ state: 'listening' }), true)).toBe('listening');
    expect(voiceView(status({ state: 'thinking' }), true)).toBe('thinking');
    expect(voiceView(status({ state: 'speaking' }), true)).toBe('reply');
  });

  it('keeps a reply up after the state returns to idle', () => {
    expect(voiceView(status({ state: 'idle', reply: 'It is 3 pm.' }), true)).toBe('reply');
  });

  it('a new wake word replaces the last reply', () => {
    expect(voiceView(status({ state: 'listening', reply: 'Old answer' }), true)).toBe('listening');
  });

  it('shows nothing while asleep unless an exchange is in progress', () => {
    expect(voiceView(status({ state: 'idle' }), false)).toBe('none');
    expect(voiceView(status({ state: 'standby' }), false)).toBe('none');
    expect(voiceView(status({ state: 'listening' }), false)).toBe('listening');
    expect(voiceView(status({ state: 'thinking' }), false)).toBe('thinking');
    expect(voiceView(status({ state: 'idle', reply: 'Done' }), false)).toBe('reply');
  });
});

describe('micOpen / exchangeInProgress / showNoMicrophone', () => {
  it('reports the microphone open only while it is', () => {
    expect(micOpen(status({ state: 'idle' }))).toBe(true);
    expect(micOpen(status({ state: 'listening' }))).toBe(true);
    expect(micOpen(status({ state: 'standby' }))).toBe(false);
    expect(micOpen(status({ state: 'off' }))).toBe(false);
    expect(micOpen(status({ state: 'idle', enabled: false }))).toBe(false);
  });

  it('counts a lingering reply as an exchange', () => {
    expect(exchangeInProgress(status({ reply: 'x' }))).toBe(true);
    expect(exchangeInProgress(status({ state: 'idle' }))).toBe(false);
    expect(exchangeInProgress(null)).toBe(false);
  });

  it('notes a missing microphone only while enabled and awake', () => {
    const noMic = status({ state: 'off', problem: 'no_microphone' });
    expect(showNoMicrophone(noMic, true)).toBe(true);
    expect(showNoMicrophone(noMic, false)).toBe(false);
    expect(showNoMicrophone({ ...noMic, enabled: false }, true)).toBe(false);
    expect(showNoMicrophone(status({ state: 'off', problem: 'failed' }), true)).toBe(false);
  });
});

describe('activeSpotlight', () => {
  const spot = { module: 'metar', until: T0 + 15_000 };

  it('shows a known widget until `until`', () => {
    expect(activeSpotlight(status({ spotlight: spot }), spotInput)).toEqual(spot);
    expect(
      activeSpotlight(status({ spotlight: spot }), { ...spotInput, now: T0 + 14_999 })
    ).toEqual(spot);
    expect(
      activeSpotlight(status({ spotlight: spot }), { ...spotInput, now: T0 + 15_000 })
    ).toBeNull();
  });

  it('clears as soon as the status clears it', () => {
    expect(activeSpotlight(status({ spotlight: null }), spotInput)).toBeNull();
  });

  it('ignores unknown widgets and absurd expiries', () => {
    expect(
      activeSpotlight(status({ spotlight: { module: 'nope', until: T0 + 5000 } }), spotInput)
    ).toBeNull();
    expect(
      activeSpotlight(
        status({ spotlight: { module: 'metar', until: T0 + MAX_SPOTLIGHT_MS + 1 } }),
        spotInput
      )
    ).toBeNull();
  });

  it('never covers a layout preview', () => {
    expect(
      activeSpotlight(status({ spotlight: spot }), { ...spotInput, preview: true })
    ).toBeNull();
  });

  it('shows with nobody present too (the backend keeps the display on for it)', () => {
    const asleep = { ...spotInput, awake: false };
    expect(activeSpotlight(status({ spotlight: spot }), asleep)).toEqual(spot);
    expect(
      activeSpotlight(status({ spotlight: spot, state: 'speaking', reply: 'Here' }), asleep)
    ).toEqual(spot);
  });

  it('does not show the microphone mark when no microphone was found', () => {
    expect(micOpen(status({ state: 'idle' }))).toBe(true);
    expect(micOpen(status({ state: 'idle', problem: 'no_microphone' }))).toBe(false);
  });

  it('is off when voice is disabled', () => {
    expect(activeSpotlight(status({ spotlight: spot, enabled: false }), spotInput)).toBeNull();
  });
});

describe('replySize', () => {
  it('steps down with length', () => {
    expect(replySize('Yes.')).toBe('short');
    expect(replySize('x'.repeat(100))).toBe('medium');
    expect(replySize('x'.repeat(300))).toBe('long');
    expect(replySize('x'.repeat(800))).toBe('xlong');
  });
});
