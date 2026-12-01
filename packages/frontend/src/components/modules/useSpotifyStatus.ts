/**
 * useSpotifyStatus — the mirror's Spotify Connect speaker (Soloist) status,
 * shared by the Now Playing widget and the idle Now Playing screen.
 *
 * GET /api/spotify/status is polled once a minute, and the backend pushes the
 * full status on every player event as a `spotify` WebSocket message; the
 * newer of the two wins. Between events the position is advanced locally from
 * `positionMs` at `positionAt` (positionNow, useTrackClock).
 */

import { useEffect, useState } from 'react';
import { useModuleData } from './useModuleData';
import { useWsEvent } from './useWsEvent';

export interface SpotifyTrack {
  title: string;
  /** Artists, or the show name for a podcast episode. */
  artists: string[];
  album: string;
  coverUrl: string | null;
  durationMs: number;
  positionMs: number;
  /** Epoch ms at which positionMs was true. */
  positionAt: number;
}

export type SpotifyProblem = 'no_key' | 'expired' | 'login_needed' | 'failed';

export interface SpotifyStatus {
  installed: boolean;
  enabled: boolean;
  deviceName: string;
  state: 'playing' | 'paused' | 'stopped';
  track: SpotifyTrack | null;
  /** Owner setting: show the idle screen while music plays with nobody present. Missing = false. */
  idleScreen?: boolean;
  /** Missing = null. */
  problem?: SpotifyProblem | null;
}

export interface SpotifyPlayback {
  /** Latest status, or null before the first answer. */
  status: SpotifyStatus | null;
  /** The track to show: null when stopped, not installed, disabled or unknown. */
  track: SpotifyTrack | null;
  playing: boolean;
  /** The owner turned the idle screen on. */
  idleScreen: boolean;
}

function isStatus(value: unknown): value is SpotifyStatus {
  return typeof value === 'object' && value !== null && 'state' in value;
}

export function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** The track worth showing for a status, or null. */
export function playableTrack(status: SpotifyStatus | null): SpotifyTrack | null {
  if (
    !status ||
    status.installed === false ||
    status.enabled === false ||
    status.state === 'stopped' ||
    !status.track ||
    typeof status.track.title !== 'string'
  ) {
    return null;
  }
  return status.track;
}

/** Position now, in ms, clamped to the track. */
export function positionNow(track: SpotifyTrack, playing: boolean, now: number): number {
  const duration = num(track.durationMs);
  let pos = num(track.positionMs);
  if (playing && track.positionAt) pos += Math.max(0, now - num(track.positionAt));
  return duration > 0 ? Math.min(duration, pos) : pos;
}

/** Progress through the track, 0–1 (0 when the duration is unknown). */
export function progressFraction(track: SpotifyTrack, playing: boolean, now: number): number {
  const duration = num(track.durationMs);
  if (duration <= 0) return 0;
  return Math.min(1, Math.max(0, positionNow(track, playing, now) / duration));
}

/** Artists joined for display ("" when none). */
export function artistLine(track: SpotifyTrack): string {
  return Array.isArray(track.artists)
    ? track.artists.filter((a) => typeof a === 'string' && a).join(', ')
    : '';
}

export function useSpotifyStatus(): SpotifyPlayback {
  const { data, lastUpdated } = useModuleData<SpotifyStatus>('/api/spotify/status', {
    refreshMs: 60_000,
  });

  // The WS message carries the whole status; keep it with its arrival time.
  const [pushed, setPushed] = useState<{ status: SpotifyStatus; at: number } | null>(null);
  useWsEvent('spotify', (payload) => {
    if (isStatus(payload)) setPushed({ status: payload, at: Date.now() });
  });
  const status =
    pushed && (lastUpdated === null || pushed.at >= lastUpdated) ? pushed.status : data;

  return {
    status,
    track: playableTrack(status),
    playing: status?.state === 'playing',
    idleScreen: status?.idleScreen === true,
  };
}

/**
 * Epoch ms, refreshed once a second while `ticking` (and once whenever the
 * track changes). Pair it with a 1 s linear CSS transition on the progress
 * line so it moves smoothly between ticks.
 */
export function useTrackClock(ticking: boolean, track: SpotifyTrack | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    if (!ticking) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticking, track]);
  return now;
}
