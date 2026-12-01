/**
 * Idle Now Playing: while music plays on the mirror's Spotify speaker and
 * nobody is in front of it, the current track fills the dark mirror instead
 * of black. Opt-in (status `idleScreen`); the rules are in idleScreenRules.ts.
 *
 * Rendered by App beside (above) .mirror-container, which is fully
 * transparent whenever this shows: it fades in only after the sleep fade has
 * finished, and on wake it fades out in half the wake fade so the arriving
 * person's layout is never covered for long. It has no background of its
 * own; black is the mirror.
 *
 * Burn-in: the content block moves a little on every track change and every
 * few minutes (slow transform, no layout work), so nothing bright stays put.
 */

import { useEffect, useState, type CSSProperties } from 'react';
import {
  artistLine,
  num,
  positionNow,
  progressFraction,
  useSpotifyStatus,
  useTrackClock,
  type SpotifyTrack,
} from './modules/useSpotifyStatus';
import { useNow, validTimeZone, zonedParts } from './modules/time';
import {
  SHIFT_EVERY_MS,
  formatDuration,
  idlePhase,
  nextIdleChange,
  pauseTimeoutMs,
  shiftOffset,
} from './idleScreenRules';
import './IdleNowPlaying.css';

interface Props {
  /** Nobody present: App's mirror container is faded out. */
  absent: boolean;
  /** Sleep/wake fade, ms (config display.fade_duration). */
  fadeMs: number;
  /** config display.presence_timeout, seconds. */
  presenceTimeout?: number;
  /** Mirror time zone (config location.timezone). */
  timezone?: string;
}

/** What is on screen; kept through the fade-out after the phase goes off. */
interface Shown {
  track: SpotifyTrack;
  playing: boolean;
}

export function IdleNowPlaying({ absent, fadeMs, presenceTimeout, timezone }: Props) {
  const { status, track, playing } = useSpotifyStatus();
  const paused = status?.state === 'paused';

  const [absentSince, setAbsentSince] = useState<number | null>(null);
  useEffect(() => {
    setAbsentSince(absent ? Date.now() : null);
  }, [absent]);

  const [pausedSince, setPausedSince] = useState<number | null>(null);
  useEffect(() => {
    setPausedSince(paused ? Date.now() : null);
  }, [paused]);

  // Re-render at the next moment the phase can change by itself (enter
  // delay over, pause timed out).
  const [now, setNow] = useState(() => Date.now());
  const input = {
    absent,
    absentSince,
    status,
    pausedSince,
    now,
    fadeMs,
    pauseTimeoutMs: pauseTimeoutMs(presenceTimeout),
  };
  const phase = idlePhase(input);
  const nextChange = nextIdleChange(input);
  useEffect(() => {
    if (nextChange === null) return;
    const timer = window.setTimeout(
      () => setNow(Date.now()),
      Math.max(0, nextChange - Date.now()) + 20
    );
    return () => window.clearTimeout(timer);
  }, [nextChange]);

  // Hold the last content through the fade-out, then drop it.
  const on = phase !== 'off' && track !== null;
  const exitMs = absent ? fadeMs : Math.round(fadeMs / 2);
  const [held, setHeld] = useState<Shown | null>(null);
  useEffect(() => {
    if (on && track) {
      setHeld({ track, playing });
      return;
    }
    const timer = window.setTimeout(() => setHeld(null), exitMs + 100);
    return () => window.clearTimeout(timer);
  }, [on, track, playing, exitMs]);
  const shown: Shown | null = on && track ? { track, playing } : held;

  // Burn-in shift: a new spot per track and every few minutes.
  const trackKey = shown ? `${shown.track.title}\u0000${shown.track.album}` : '';
  const [step, setStep] = useState(() => Math.floor(Date.now() / SHIFT_EVERY_MS));
  useEffect(() => {
    if (trackKey) setStep((s) => s + 1);
  }, [trackKey]);
  useEffect(() => {
    if (!on) return;
    const timer = window.setInterval(() => setStep((s) => s + 1), SHIFT_EVERY_MS);
    return () => window.clearInterval(timer);
  }, [on]);

  return (
    <div
      className={`idle-np${on ? ' is-on' : ''}`}
      style={{ transitionDuration: `${on ? fadeMs : exitMs}ms` }}
      aria-hidden={!on}
    >
      {shown && (
        <IdleNowPlayingContent
          track={shown.track}
          playing={shown.playing}
          active={on}
          timezone={timezone}
          offset={shiftOffset(step)}
        />
      )}
    </div>
  );
}

interface ContentProps {
  track: SpotifyTrack;
  playing: boolean;
  /** Shown (not fading out): only then do the progress and clock tick. */
  active: boolean;
  timezone?: string;
  /** Burn-in shift, each axis in [-1, 1]. */
  offset: { x: number; y: number };
}

/** The full-screen track view. Exported for tests. */
export function IdleNowPlayingContent({ track, playing, active, timezone, offset }: ContentProps) {
  const ticking = active && playing;
  const now = useTrackClock(ticking, track);
  const clock = useNow(60_000);

  // A cover that fails to load drops out (text-only layout); one that has
  // not loaded yet stays transparent instead of painting in pieces.
  const coverUrl = typeof track.coverUrl === 'string' ? track.coverUrl : '';
  const [failedCover, setFailedCover] = useState<string | null>(null);
  const [loadedCover, setLoadedCover] = useState<string | null>(null);
  const cover = coverUrl && failedCover !== coverUrl ? coverUrl : null;

  const artists = artistLine(track);
  const album = typeof track.album === 'string' ? track.album.trim() : '';
  const duration = num(track.durationMs);
  const fraction = progressFraction(track, playing, now);

  const p = zonedParts(clock, validTimeZone(timezone));
  const hour = String(p.hour % 12 || 12);
  const minute = String(p.minute).padStart(2, '0');
  const period = p.hour < 12 ? 'AM' : 'PM';

  const classes = ['idle-np__block', playing ? '' : 'is-paused', cover ? '' : 'no-cover']
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className={classes}
      style={
        {
          '--idle-shift-x': offset.x.toFixed(3),
          '--idle-shift-y': offset.y.toFixed(3),
        } as CSSProperties
      }
    >
      {cover && (
        <img
          key={cover}
          className={`idle-np__cover${loadedCover === cover ? ' is-loaded' : ''}`}
          src={cover}
          alt=""
          decoding="async"
          onLoad={() => setLoadedCover(cover)}
          onError={() => setFailedCover(cover)}
        />
      )}
      <div className="idle-np__text">
        <div className="idle-np__clock" aria-label={`${hour}:${minute} ${period}`}>
          {hour}:{minute}
          <span className="idle-np__period">{period}</span>
        </div>
        <div className="idle-np__kicker">{playing ? 'Now playing' : 'Paused'}</div>
        <div className="idle-np__title">{track.title}</div>
        {artists && <div className="idle-np__artists">{artists}</div>}
        {album && <div className="idle-np__album">{album}</div>}
        {duration > 0 && (
          <div className="idle-np__progress">
            <div className="idle-np__bar" aria-hidden="true">
              <span
                className={`idle-np__fill${ticking ? ' is-moving' : ''}`}
                style={{ transform: `scaleX(${fraction})` }}
              />
            </div>
            <div className="idle-np__times">
              <span>{formatDuration(positionNow(track, playing, now))}</span>
              <span>{formatDuration(duration)}</span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
