import { describe, it, expect } from 'vitest';
import type { SpotifyStatus, VoiceStatus } from './api';
import {
  addonErrorMessage,
  addonRowValue,
  apiKeyError,
  isOldMirror,
  isUnreachable,
  normalizeSpotifyUri,
  normalizeWakeWord,
  spotifyLinkError,
  spotifyUriKind,
  spotifyNameError,
  spotifyProblemDetail,
  spotifyStatusLine,
  thingsToTry,
  trackCaption,
  voiceProblemDetail,
  voiceStatusLine,
  wakeWordError,
} from './addons';

/** Shaped like lib/api.ts ApiError without importing the client (it pulls in native modules). */
function apiError(
  message: string,
  status?: number,
  code?: string,
  details?: Record<string, unknown>
) {
  return Object.assign(new Error(message), { name: 'ApiError', status, code, details });
}

const voice = (over: Partial<VoiceStatus> = {}): VoiceStatus => ({
  installed: true,
  enabled: true,
  state: 'idle',
  wakeWord: 'hey mirror',
  transcript: null,
  reply: null,
  spotlight: null,
  problem: null,
  ...over,
});

const spotify = (over: Partial<SpotifyStatus> = {}): SpotifyStatus => ({
  installed: true,
  enabled: true,
  deviceName: 'Hangar',
  state: 'stopped',
  track: null,
  idleScreen: true,
  problem: null,
  ...over,
});

describe('settings row value', () => {
  it('maps installed and enabled', () => {
    expect(addonRowValue({ installed: false, enabled: true })).toBe('Not installed');
    expect(addonRowValue({ installed: true, enabled: false })).toBe('Off');
    expect(addonRowValue({ installed: true, enabled: true })).toBe('On');
  });
});

describe('wake phrase', () => {
  it('normalizes like the mirror', () => {
    expect(normalizeWakeWord('  Hey   Mirror ')).toBe('hey mirror');
  });

  it('accepts two to four words of letters', () => {
    expect(wakeWordError('hey mirror')).toBeNull();
    expect(wakeWordError('Hey Mirror')).toBeNull();
    expect(wakeWordError("o'reilly come here")).toMatch(/letters/);
    expect(wakeWordError('héy mirror')).toMatch(/letters/);
    expect(wakeWordError('ok go')).toMatch(/six letters/);
    expect(wakeWordError('ok sky glass now')).toBeNull();
  });

  it('rejects everything else', () => {
    expect(wakeWordError('')).toMatch(/Enter/);
    expect(wakeWordError('   ')).toMatch(/Enter/);
    expect(wakeWordError('mirror')).toMatch(/two words/);
    expect(wakeWordError('one two three four five')).toMatch(/four words/);
    expect(wakeWordError('hey mirror!')).toMatch(/letters/);
    expect(wakeWordError('hey 2 mirror')).toMatch(/letters/);
    expect(wakeWordError('supercalifragilistic expialidocious mirror')).toMatch(/40/);
  });
});

describe('API key', () => {
  it('needs the Anthropic prefix and no whitespace', () => {
    const key = 'sk-ant-api03-' + 'a'.repeat(40);
    expect(apiKeyError(key)).toBeNull();
    expect(apiKeyError(`  ${key}\n`)).toBeNull();
    expect(apiKeyError('')).toMatch(/Paste/);
    expect(apiKeyError('sk-ant-')).toMatch(/complete/);
    expect(apiKeyError('sk-ant-api03-short')).toMatch(/complete/);
    expect(apiKeyError('sk-proj-abc')).toMatch(/start with/);
    expect(apiKeyError('sk-ant-abc def')).toMatch(/spaces/);
  });
});

describe('voice status', () => {
  it('describes each state', () => {
    expect(voiceStatusLine(voice({ installed: false })).text).toBe('Not installed on this mirror');
    expect(voiceStatusLine(voice({ enabled: false })).text).toBe('Off');
    expect(voiceStatusLine(voice()).text).toBe('Listening for “hey mirror”');
    expect(voiceStatusLine(voice({ wakeWord: 'OK Glass' })).text).toBe('Listening for “ok glass”');
    expect(voiceStatusLine(voice({ state: 'standby' })).text).toBe(
      'Microphone off until someone is at the mirror'
    );
    expect(voiceStatusLine(voice({ state: 'listening' })).text).toBe('Listening…');
    expect(voiceStatusLine(voice({ state: 'thinking' })).text).toBe('Working on a request…');
    expect(voiceStatusLine(voice({ state: 'speaking' })).text).toBe('Replying');
    expect(voiceStatusLine(voice({ state: 'off' })).text).toBe('Not listening yet');
    expect(voiceStatusLine(voice({ state: 'off', problem: 'failed' })).text).toBe(
      'The listener stopped working'
    );
  });

  it('puts problems first, as warnings', () => {
    const line = voiceStatusLine(voice({ problem: 'no_microphone', state: 'standby' }));
    expect(line).toEqual({ text: 'No microphone found', tone: 'warning' });
    expect(voiceStatusLine(voice({ problem: 'failed' })).tone).toBe('warning');
    expect(voiceProblemDetail(voice({ problem: 'no_microphone' }))).toMatch(/USB microphone/);
    expect(voiceProblemDetail(voice())).toBeNull();
    expect(voiceProblemDetail(voice({ enabled: false, problem: 'failed' }))).toBeNull();
  });

  it('builds examples from the wake phrase', () => {
    expect(thingsToTry('ok glass')[0]).toBe('Ok glass, what’s the weather?');
    expect(thingsToTry('')[2]).toBe('Hey mirror, show the winds aloft');
    expect(thingsToTry('hey mirror')).toHaveLength(3);
    expect(thingsToTry('hey mirror', { spotify: true })[3]).toBe('Hey mirror, play Spotify');
  });
});

describe('spotify status', () => {
  it('describes playback', () => {
    expect(spotifyStatusLine(spotify({ installed: false })).text).toBe(
      'Not installed on this mirror'
    );
    expect(spotifyStatusLine(spotify({ enabled: false })).text).toBe('Off');
    expect(spotifyStatusLine(spotify()).text).toBe('Ready as “Hangar”');
    expect(spotifyStatusLine(spotify({ state: 'playing' })).text).toBe('Playing');
    expect(spotifyStatusLine(spotify({ state: 'paused' })).text).toBe('Paused');
  });

  it('explains each problem in plain words', () => {
    for (const problem of ['no_key', 'expired', 'login_needed', 'failed'] as const) {
      expect(spotifyStatusLine(spotify({ problem })).tone).toBe('warning');
      expect(spotifyProblemDetail(spotify({ problem }))).toBeTruthy();
    }
    expect(spotifyProblemDetail(spotify({ problem: 'login_needed' }))).toMatch(/“Hangar”/);
    expect(spotifyProblemDetail(spotify({ problem: 'no_key' }))).toMatch(/install-spotify\.sh/);
    expect(spotifyProblemDetail(spotify())).toBeNull();
  });

  it('checks the speaker name', () => {
    expect(spotifyNameError('Hangar')).toBeNull();
    expect(spotifyNameError('  ')).toMatch(/name/);
    expect(spotifyNameError('x'.repeat(65))).toMatch(/64/);
  });

  it('captions a track', () => {
    expect(trackCaption({ artists: ['A', 'B'], album: 'C' })).toBe('A, B · C');
    expect(trackCaption({ artists: [], album: 'Show' })).toBe('Show');
  });
});

describe('default playlist link', () => {
  const id = '37i9dQZF1DXcBWIGoYBM5M';

  it('accepts URIs and share links like the mirror', () => {
    expect(normalizeSpotifyUri(`spotify:playlist:${id}`)).toBe(`spotify:playlist:${id}`);
    expect(normalizeSpotifyUri(` https://open.spotify.com/playlist/${id}?si=abc `)).toBe(
      `spotify:playlist:${id}`
    );
    expect(normalizeSpotifyUri(`https://open.spotify.com/intl-de/Album/${id}`)).toBe(
      `spotify:album:${id}`
    );
    expect(normalizeSpotifyUri(`https://open.spotify.com/episode/${id}#x`)).toBe(
      `spotify:episode:${id}`
    );
  });

  it('rejects anything else', () => {
    expect(normalizeSpotifyUri(`spotify:artist:${id}`)).toBe('');
    expect(normalizeSpotifyUri(`http://open.spotify.com/track/${id}`)).toBe('');
    expect(normalizeSpotifyUri('https://open.spotify.com/track/short')).toBe('');
    expect(normalizeSpotifyUri('my playlist')).toBe('');
    expect(spotifyLinkError('my playlist')).toMatch(/Spotify link/);
    expect(spotifyLinkError('')).toBeNull();
    expect(spotifyLinkError(`spotify:track:${id}`)).toBeNull();
  });

  it('names the kind', () => {
    expect(spotifyUriKind(`spotify:track:${id}`)).toBe('Song');
    expect(spotifyUriKind(`spotify:playlist:${id}`)).toBe('Playlist');
    expect(spotifyUriKind('nope')).toBeNull();
  });
});

describe('errors', () => {
  it('tells an old mirror and an unreachable one apart', () => {
    expect(isOldMirror(apiError('Not found', 404))).toBe(true);
    expect(isOldMirror(apiError('Request timed out'))).toBe(false);
    expect(isUnreachable(apiError('Request timed out'))).toBe(true);
    expect(isUnreachable(apiError('Server error', 500))).toBe(false);
    expect(isUnreachable(null)).toBe(false);
  });

  it('maps the contract’s error codes', () => {
    const fb = 'fallback';
    expect(addonErrorMessage(apiError('x'), 'voice', fb)).toMatch(/Couldn’t reach/);
    expect(addonErrorMessage(apiError('HTTP 404', 404), 'spotify', fb)).toMatch(
      /doesn’t support Spotify speaker settings/
    );
    expect(addonErrorMessage(apiError('x', 409, 'not_installed'), 'voice', fb)).toBe(
      'The voice assistant isn’t installed on this mirror.'
    );
    expect(addonErrorMessage(apiError('x', 409, 'not_configured'), 'voice', fb)).toMatch(
      /Finish setting up/
    );
    expect(addonErrorMessage(apiError('Wake word too long', 400), 'voice', fb)).toBe(
      'Wake word too long'
    );
    expect(addonErrorMessage(apiError('HTTP 400', 400), 'voice', fb)).toBe(fb);
    expect(
      addonErrorMessage(apiError('That does not look…', 400, 'invalid_key'), 'voice', fb)
    ).toMatch(/didn’t accept that key/);
    expect(
      addonErrorMessage(
        apiError('Validation failed', 400, undefined, {
          error: 'Validation failed',
          details: [{ field: 'defaultUri', message: 'Use a Spotify playlist link' }],
        }),
        'spotify',
        fb
      )
    ).toBe('Use a Spotify playlist link.');
    expect(addonErrorMessage(apiError('Validation failed', 400), 'spotify', fb)).toBe(fb);
    expect(addonErrorMessage(apiError('boom', 500), 'voice', fb)).toBe(fb);
    expect(addonErrorMessage('nope', 'voice', fb)).toBe(fb);
  });
});
