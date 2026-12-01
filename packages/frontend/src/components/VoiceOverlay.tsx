/**
 * Voice assistant overlay (opt-in add-on, like the Spotify speaker). Mounted
 * once by App on the mirror screen only; the precedence rules with setup,
 * pairing, previews and sleep are in voiceRules.ts.
 *
 * The mirror may have a microphone but no speaker, so what is on the glass
 * must be complete on its own:
 *
 * - idle: a small microphone mark at the top centre whenever the mic is
 *   open (privacy affordance), with a "Say “hey mirror”" hint that fades a
 *   few seconds after the mic opens.
 * - listening: the layout dims at once and "Listening" comes up over a thin
 *   accent line that opens from the centre: the acknowledgement that covers
 *   the latency until the answer.
 * - thinking: what was heard, with the line sweeping while it works.
 * - speaking / a reply still set: the reply large, what was heard above it.
 * - spotlight: a widget from the registry shown large and centred over the
 *   dimmed layout until `until`.
 *
 * Dimming is a black veil, not a panel: black is the mirror. The overlay is
 * position: fixed over the grid and never changes its layout.
 */

import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useVoiceStatus, type VoiceStatus } from './modules/useVoiceStatus';
import {
  SIZE_DIMENSIONS,
  getModuleComponent,
  type ModuleInstance,
  type ModuleProps,
} from './modules/index';
import {
  HINT_MS,
  activeSpotlight,
  micOpen,
  replySize,
  showNoMicrophone,
  voiceView,
  type VoiceView,
} from './voiceRules';
import './VoiceOverlay.css';

/** How long the conversation stays rendered while it fades out. */
const EXIT_MS = 600;

interface Props {
  /** Someone is present (or the display is held on): App's isPresent. */
  awake: boolean;
  /** The phone is previewing an unsaved layout: no spotlight. */
  preview: boolean;
  /** The layout on screen; its instance of a spotlighted widget supplies settings and size. */
  modules: ModuleInstance[] | null;
  airport?: string;
  timezone?: string;
  latitude?: number;
  longitude?: number;
}

type Shared = Pick<ModuleProps, 'airport' | 'timezone' | 'latitude' | 'longitude'>;

/** What the stage shows; held through the fade-out. */
interface Stage {
  view: Exclude<VoiceView, 'none' | 'idle'> | null;
  transcript: string | null;
  reply: string | null;
  spotlight: ModuleInstance | null;
}

/** The layout's instance of a widget, or one with default settings. */
export function spotlightInstance(
  moduleId: string,
  modules: ModuleInstance[] | null
): ModuleInstance {
  const own = modules?.find((m) => m.moduleId === moduleId);
  if (own) return { ...own, config: own.config ?? {} };
  return {
    instanceId: `voice-spotlight-${moduleId}`,
    moduleId,
    position: { x: 0, y: 0 },
    size: 'large',
    config: {},
  };
}

export function VoiceOverlay({ awake, preview, modules, ...shared }: Props) {
  const status = useVoiceStatus();
  return (
    <VoiceOverlayView
      status={status}
      awake={awake}
      preview={preview}
      modules={modules}
      {...shared}
    />
  );
}

/** The overlay for a given status. Exported for tests. */
export function VoiceOverlayView({
  status,
  awake,
  preview,
  modules,
  ...shared
}: Props & { status: VoiceStatus | null }) {
  const view = voiceView(status, awake);
  const mic = micOpen(status) && view !== 'none';
  const noMic = showNoMicrophone(status, awake);

  // Wake-word hint: comes up when the mic opens (someone arrived), then fades.
  const [hintOn, setHintOn] = useState(false);
  useEffect(() => {
    setHintOn(mic);
    if (!mic) return;
    const timer = window.setTimeout(() => setHintOn(false), HINT_MS);
    return () => window.clearTimeout(timer);
  }, [mic]);
  const hint = hintOn && view === 'idle';

  // Spotlight: re-render when it runs out.
  const [now, setNow] = useState(() => Date.now());
  const until = status?.spotlight?.until ?? null;
  useEffect(() => {
    setNow(Date.now());
    if (until === null) return;
    const left = until - Date.now();
    if (left <= 0) return;
    const timer = window.setTimeout(() => setNow(Date.now()), left + 20);
    return () => window.clearTimeout(timer);
  }, [until]);
  const spot = activeSpotlight(status, {
    now,
    awake,
    preview,
    known: (id) => getModuleComponent(id) !== null,
  });

  const talkView = view === 'listening' || view === 'thinking' || view === 'reply' ? view : null;
  const live: Stage | null =
    talkView || spot
      ? {
          view: talkView,
          transcript: talkView && talkView !== 'listening' ? (status?.transcript ?? null) : null,
          reply: talkView === 'reply' ? (status?.reply ?? null) : null,
          spotlight: spot ? spotlightInstance(spot.module, modules) : null,
        }
      : null;

  // Keep the last stage through the fade-out, then drop it.
  const on = live !== null;
  const lastLive = useRef<Stage | null>(null);
  useEffect(() => {
    if (live) lastLive.current = live;
  });
  const [held, setHeld] = useState<Stage | null>(null);
  useEffect(() => {
    if (on) {
      setHeld(null);
      return;
    }
    setHeld(lastLive.current);
    lastLive.current = null;
    const timer = window.setTimeout(() => setHeld(null), EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [on]);
  const stage = live ?? held;

  return (
    <div className="voice" data-view={view}>
      <div className={`voice__veil${on ? ' is-on' : ''}`} aria-hidden="true" />

      <div
        className={`voice__mic${mic ? ' is-on' : ''}${view === 'listening' ? ' is-recording' : ''}`}
        role="status"
        aria-label={mic ? 'Microphone on' : undefined}
      >
        <MicGlyph />
        <span className={`voice__hint${hint ? ' is-on' : ''}`}>
          Say “{status?.wakeWord ?? 'hey mirror'}”
        </span>
      </div>

      {noMic && !mic && (
        <div className="voice__mic voice__mic--problem is-on" role="status">
          <MicGlyph off />
          <span className="voice__note">Voice: no microphone found</span>
        </div>
      )}

      <div className={`voice__stage${on ? ' is-on' : ''}`} aria-hidden={!on}>
        {stage && <StageContent stage={stage} shared={shared} />}
      </div>
    </div>
  );
}

function StageContent({ stage, shared }: { stage: Stage; shared: Shared }) {
  const { view, transcript, reply, spotlight } = stage;
  const talk = view !== null;
  return (
    <div className={`voice__block${spotlight ? ' has-spot' : ''}${talk ? ' has-talk' : ''}`}>
      {spotlight && <SpotlightTile instance={spotlight} shared={shared} />}
      {talk && (
        <div className="voice__talk" key={view} aria-live="polite">
          {view === 'listening' && <div className="voice__listening">Listening</div>}
          {transcript && (
            <div className={`voice__heard${view === 'thinking' ? ' is-main' : ''}`}>
              “{transcript}”
            </div>
          )}
          {view === 'reply' && reply && (
            <div className="voice__reply" data-length={replySize(reply)}>
              {reply}
            </div>
          )}
          <div className="voice__line" data-mode={view} aria-hidden="true">
            <span />
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * A widget at its grid size, scaled up to fill the spotlight area. It is
 * rendered exactly as in the grid (a .module tile, so its container-query
 * type works) and then transformed, so it reads larger instead of just
 * roomier. The scale is computed in CSS from --cols / --rows.
 */
function SpotlightTile({ instance, shared }: { instance: ModuleInstance; shared: Shared }) {
  const Component = getModuleComponent(instance.moduleId);
  if (!Component) return null;
  const { cols, rows } = SIZE_DIMENSIONS[instance.size] || SIZE_DIMENSIONS.large;
  return (
    <div className="voice__spot" style={{ '--cols': cols, '--rows': rows } as CSSProperties}>
      <div
        className="module voice__tile"
        data-module-id={instance.moduleId}
        data-instance-id={instance.instanceId}
        data-size={instance.size}
      >
        <Component
          instanceId={instance.instanceId}
          moduleId={instance.moduleId}
          size={instance.size}
          config={instance.config ?? {}}
          {...shared}
        />
      </div>
    </div>
  );
}

function MicGlyph({ off = false }: { off?: boolean }) {
  return (
    <svg className="voice__glyph" viewBox="0 0 24 24" aria-hidden="true">
      <rect x="8.5" y="2.5" width="7" height="12" rx="3.5" />
      <path d="M5 11.5a7 7 0 0 0 14 0M12 18.5v3" />
      {off && <path d="M4 3l16 18" />}
    </svg>
  );
}
