/**
 * The Spotify speaker as the voice assistant uses it: playback commands
 * (MusicControl, voice-actions.ts) and ducking the music while someone talks
 * to the mirror (VoiceDucker, voice.ts). Wraps SpotifyService's command API.
 */

import { spotifyService, type SpotifyService } from './spotify.js';
import type { MusicControl } from './voice-actions.js';
import type { VoiceDucker } from './voice.js';

/** Ducked level: a quarter of the volume, at least 5. */
export function duckedVolume(volume: number): number {
  return Math.max(5, Math.round(volume * 0.25));
}

/**
 * The Spotify speaker for the voice assistant: playback commands
 * (MusicControl) and ducking while someone talks to the mirror (VoiceDucker).
 *
 * Ducking keeps `original`, the volume the person set, from the moment it
 * lowers the music until a restore to it is confirmed:
 * - it is recorded BEFORE set_volume is sent, so a command that times out (or
 *   is refused) although Soloist applied it is still undone at the end;
 * - a wake word that arrives while a restore is in flight reuses it instead
 *   of reading the ducked level as "previous";
 * - a restore that fails keeps it, so the next exchange puts it back.
 * While it is held, state().volume reports it, so "turn it up" steps from
 * the person's level. Setting the volume on purpose (music_volume) drops it.
 */
export function createSpotifyControl(
  spotify: Pick<
    SpotifyService,
    'status' | 'controlState' | 'play' | 'pause' | 'next' | 'previous' | 'setVolume'
  > = spotifyService
): MusicControl & VoiceDucker {
  let original: number | null = null;
  /** Bumped by every duck and deliberate volume change; a restore only clears `original` if unchanged. */
  let generation = 0;
  return {
    state() {
      const status = spotify.status();
      const c = spotify.controlState();
      return {
        enabled: status.enabled,
        installed: status.installed,
        connected: c.connected,
        loggedIn: c.loggedIn,
        playing: c.state === 'playing',
        volume: original ?? c.volume,
        track: status.track ? { title: status.track.title, artists: status.track.artists } : null,
      };
    },
    play: () => spotify.play(),
    pause: () => spotify.pause(),
    next: () => spotify.next(),
    previous: () => spotify.previous(),
    setVolume(v) {
      original = null;
      generation++;
      return spotify.setVolume(v);
    },
    async duck() {
      const c = spotify.controlState();
      if (!c.connected || !c.loggedIn || c.state !== 'playing') return null;
      const level = original ?? c.volume;
      if (level === null) return null;
      const target = duckedVolume(level);
      if (target >= level) return null;
      original = level;
      generation++;
      // Not awaited: the exchange goes on, and the restore is sent after it.
      spotify.setVolume(target).catch((error) => {
        console.warn('[Voice] Could not lower the music:', (error as Error).message);
      });
      return level;
    },
    async restore(previous, action) {
      // The person set the volume themselves during the exchange: keep theirs.
      if (action === 'music_volume') return;
      const level = original ?? previous;
      const mine = generation;
      try {
        await spotify.setVolume(level);
        if (generation === mine) original = null;
      } catch (error) {
        // Kept: the next exchange's restore tries again.
        console.warn('[Voice] Could not restore the music volume:', (error as Error).message);
      }
    },
  };
}
