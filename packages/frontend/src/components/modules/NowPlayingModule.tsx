/**
 * Now playing — what the mirror's Spotify Connect speaker (Soloist) is
 * playing: cover art, title, artists and a thin progress line.
 *
 * Status, WebSocket push and local position tracking live in
 * useSpotifyStatus (shared with the idle Now Playing screen). When stopped,
 * not installed, disabled or unreachable the tile is empty: no header, no
 * "nothing playing" text.
 */

import { useState } from 'react';
import { ModuleProps } from './index';
import { ModuleFrame } from './ModuleFrame';
import {
  artistLine,
  num,
  progressFraction,
  useSpotifyStatus,
  useTrackClock,
} from './useSpotifyStatus';
import './NowPlayingModule.css';

export function NowPlayingModule({ config }: ModuleProps) {
  const showCover = config.showCover !== false;
  const showProgress = config.showProgress !== false;

  const { track, playing } = useSpotifyStatus();

  // Tick once a second while playing; CSS eases the line between ticks.
  const ticking = Boolean(track && playing && showProgress);
  const now = useTrackClock(ticking, track);

  // Hide a cover that fails to load instead of showing a broken image.
  const coverUrl = track && typeof track.coverUrl === 'string' ? track.coverUrl : '';
  const [failedCover, setFailedCover] = useState<string | null>(null);

  if (!track) {
    return <ModuleFrame className="np np-empty">{null}</ModuleFrame>;
  }

  const artists = artistLine(track);
  const duration = num(track.durationMs);
  const fraction = progressFraction(track, playing, now);
  const cover = showCover && coverUrl && failedCover !== coverUrl ? coverUrl : null;

  return (
    <ModuleFrame className={`np${playing ? '' : ' np-paused'}${cover ? '' : ' np-no-cover'}`}>
      <div className="np-body">
        {cover && (
          <img
            className="np-cover"
            src={cover}
            alt=""
            decoding="async"
            onError={() => setFailedCover(cover)}
          />
        )}
        <div className="np-text">
          <span className="np-title">{track.title}</span>
          {artists && <span className="np-artists">{artists}</span>}
          {!playing && <span className="np-state">Paused</span>}
        </div>
      </div>
      {showProgress && duration > 0 && (
        <div className="np-progress" aria-hidden="true">
          <span
            className={`np-progress-fill${ticking ? ' moving' : ''}`}
            style={{ transform: `scaleX(${fraction})` }}
          />
        </div>
      )}
    </ModuleFrame>
  );
}
