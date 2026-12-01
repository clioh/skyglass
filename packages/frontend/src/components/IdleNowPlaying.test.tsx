import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { IdleNowPlaying, IdleNowPlayingContent } from './IdleNowPlaying';
import type { SpotifyTrack } from './modules/useSpotifyStatus';

const track: SpotifyTrack = {
  title: 'Clair de Lune',
  artists: ['Claude Debussy', 'Isao Tomita'],
  album: 'Suite bergamasque',
  coverUrl: 'https://i.scdn.co/image/abc',
  durationMs: 300_000,
  positionMs: 150_000,
  positionAt: Date.now(),
};

function render(over: Partial<SpotifyTrack> = {}, playing = true) {
  return renderToStaticMarkup(
    <IdleNowPlayingContent
      track={{ ...track, ...over }}
      playing={playing}
      active
      timezone="UTC"
      offset={{ x: 0.5, y: -0.25 }}
    />
  );
}

describe('IdleNowPlayingContent', () => {
  it('shows cover, title, artists, album, progress and the time', () => {
    const html = render();
    expect(html).toContain('class="idle-np__cover"');
    expect(html).toContain('src="https://i.scdn.co/image/abc"');
    expect(html).toContain('Clair de Lune');
    expect(html).toContain('Claude Debussy, Isao Tomita');
    expect(html).toContain('Suite bergamasque');
    expect(html).toContain('Now playing');
    expect(html).toContain('idle-np__fill is-moving');
    expect(html).toContain('5:00');
    expect(html).toMatch(/idle-np__clock[^>]*>\d{1,2}:\d{2}<span class="idle-np__period">(AM|PM)/);
    expect(html).toContain('--idle-shift-x:0.500');
  });

  it('marks a paused track and stops the progress line', () => {
    const html = render({}, false);
    expect(html).toContain('is-paused');
    expect(html).toContain('Paused');
    expect(html).not.toContain('is-moving');
    expect(html).toContain('2:30');
  });

  it('lays out without a cover instead of a broken image', () => {
    const html = render({ coverUrl: null });
    expect(html).not.toContain('<img');
    expect(html).toContain('no-cover');
    expect(html).toContain('Clair de Lune');
  });

  it('copes with missing artists, album and duration', () => {
    const html = render({ artists: [], album: '', durationMs: 0 });
    expect(html).not.toContain('idle-np__artists');
    expect(html).not.toContain('idle-np__album');
    expect(html).not.toContain('idle-np__progress');
  });
});

describe('IdleNowPlaying', () => {
  it('renders an empty, hidden layer before any status arrives', () => {
    const html = renderToStaticMarkup(<IdleNowPlaying absent fadeMs={1000} />);
    expect(html).toMatch(/^<div class="idle-np"[^>]*aria-hidden="true"[^>]*><\/div>$/);
  });
});
