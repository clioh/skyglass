import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { VoiceOverlayView, spotlightInstance } from './VoiceOverlay';
import type { VoiceStatus } from './modules/useVoiceStatus';
import type { ModuleInstance } from './modules/index';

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

function render(
  s: VoiceStatus | null,
  opts: { awake?: boolean; preview?: boolean; modules?: ModuleInstance[] | null } = {}
) {
  return renderToStaticMarkup(
    <VoiceOverlayView
      status={s}
      awake={opts.awake ?? true}
      preview={opts.preview ?? false}
      modules={opts.modules ?? null}
      timezone="UTC"
    />
  );
}

describe('VoiceOverlayView', () => {
  it('renders nothing visible when voice is off, disabled or in standby', () => {
    for (const s of [
      null,
      status({ enabled: false }),
      status({ state: 'off' }),
      status({ state: 'standby' }),
    ]) {
      const html = render(s);
      expect(html).not.toContain('is-on');
      expect(html).not.toContain('voice__talk');
    }
  });

  it('idle: the microphone mark only, no veil', () => {
    const html = render(status({ state: 'idle', wakeWord: 'hello glass' }));
    expect(html).toContain('voice__mic is-on');
    expect(html).toContain('aria-label="Microphone on"');
    expect(html).toContain('Say “hello glass”');
    expect(html).not.toContain('voice__veil is-on');
    expect(html).not.toContain('voice__talk');
  });

  it('listening: veil, recording mark and the line, not the old transcript', () => {
    const html = render(status({ state: 'listening', transcript: 'old words' }));
    expect(html).toContain('voice__veil is-on');
    expect(html).toContain('voice__mic is-on is-recording');
    expect(html).toContain('Listening');
    expect(html).toContain('data-mode="listening"');
    expect(html).not.toContain('old words');
  });

  it('thinking: what was heard as the main line, with the working line', () => {
    const html = render(status({ state: 'thinking', transcript: 'what time is sunset' }));
    expect(html).toContain('voice__heard is-main');
    expect(html).toContain('“what time is sunset”');
    expect(html).toContain('data-mode="thinking"');
  });

  it('speaking and a lingering reply: reply primary, transcript secondary', () => {
    for (const state of ['speaking', 'idle'] as const) {
      const html = render(status({ state, transcript: 'sunset', reply: 'Sunset is at 5:12 pm.' }));
      expect(html).toContain('class="voice__heard"');
      expect(html).toContain('voice__reply" data-length="short"');
      expect(html).toContain('Sunset is at 5:12 pm.');
    }
  });

  it('long replies render whole, a size step down', () => {
    const reply = 'word '.repeat(90).trim();
    const html = render(status({ state: 'speaking', reply }));
    expect(html).toContain('data-length="xlong"');
    expect(html).toContain(reply);
  });

  it('asleep: nothing for idle, the exchange when one is in progress', () => {
    expect(render(status({ state: 'idle' }), { awake: false })).not.toContain('is-on');
    expect(render(status({ state: 'listening' }), { awake: false })).toContain('Listening');
  });

  it('no microphone: a small note, nothing loud for failed', () => {
    const noMic = render(status({ state: 'off', problem: 'no_microphone' }));
    expect(noMic).toContain('Voice: no microphone found');
    const failed = render(status({ state: 'off', problem: 'failed' }));
    expect(failed).not.toContain('voice__note');
    expect(failed).not.toContain('is-on');
  });

  it('spotlight: the widget large over the veil, with the layout settings', () => {
    const modules: ModuleInstance[] = [
      {
        instanceId: 'clock-1',
        moduleId: 'digital-clock',
        position: { x: 0, y: 0 },
        size: 'small',
        config: {},
      },
    ];
    const html = render(
      status({
        state: 'speaking',
        reply: 'Here is the time.',
        spotlight: { module: 'digital-clock', until: Date.now() + 10_000 },
      }),
      { modules }
    );
    expect(html).toContain('voice__veil is-on');
    expect(html).toContain('voice__block has-spot has-talk');
    expect(html).toContain('data-instance-id="clock-1"');
    expect(html).toContain('--cols:3;--rows:2');
  });

  it('spotlight: expired, unknown or during a preview shows nothing', () => {
    const cases: [VoiceStatus, boolean][] = [
      [status({ spotlight: { module: 'digital-clock', until: Date.now() - 1 } }), false],
      [status({ spotlight: { module: 'no-such-widget', until: Date.now() + 10_000 } }), false],
      [status({ spotlight: { module: 'digital-clock', until: Date.now() + 10_000 } }), true],
    ];
    for (const [s, preview] of cases) {
      const html = render(s, { preview });
      expect(html).not.toContain('voice__spot');
      expect(html).not.toContain('voice__veil is-on');
    }
  });
});

describe('spotlightInstance', () => {
  it('prefers the layout instance, else defaults (large, no settings)', () => {
    const own: ModuleInstance = {
      instanceId: 'm1',
      moduleId: 'metar',
      position: { x: 3, y: 1 },
      size: 'wide',
      config: { icao: 'KSFO' },
    };
    expect(spotlightInstance('metar', [own])).toEqual(own);
    expect(spotlightInstance('metar', null)).toMatchObject({
      moduleId: 'metar',
      size: 'large',
      config: {},
    });
  });
});
