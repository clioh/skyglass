/**
 * SkyGlass API Client
 * Handles communication with the mirror's backend API
 */

import { ModuleInstance, MirrorLayout } from './modules';
import { isMirrorId, locateMirror, subnetOf } from './mirrorLocator';
import { File as FsFile } from 'expo-file-system';
import { storage } from './storage';
import { pairingStore, usableMirrorId } from './pairingStore';
import { mirrorOrigin } from './hosts';

export type { ModuleInstance, MirrorLayout };

export interface MirrorDevice {
  /** The mirror's persistent id when known, else "host:port". */
  id: string;
  /** Persistent mirror id from /api/discovery or the mDNS TXT record. */
  mirrorId?: string | null;
  name: string;
  host: string;
  port: number;
  version?: string;
  setupComplete?: boolean;
  /** The setup hotspot's provisioning server: only WiFi setup works there. */
  provisioning?: boolean;
}

/**
 * Whether the mirror the client is pointed at can be reached.
 * - idle: no request has finished since the address was set
 * - searching: a request failed at the network level; looking for the mirror by id
 * - not-found: that search came back empty (requests fail until it's found)
 */
export type MirrorConnectionStatus = 'idle' | 'connected' | 'searching' | 'not-found';

export interface MirrorConnectionState {
  status: MirrorConnectionStatus;
  mirrorId: string | null;
  host: string;
  port: number;
}

/** GET /api/discovery (backend) or the setup hotspot's provisioning server. */
export interface DiscoveryInfo {
  mirrorId: string | null;
  name: string;
  version: string;
  setupComplete: boolean;
  /** Present (true) only on the setup hotspot's provisioning server. */
  provisioning?: boolean;
  /** True on a backend that only answers paired phones past this endpoint. */
  pairingRequired?: boolean;
}

/** GET /api/setup/status. Steps run WiFi → Orientation → License → Location → Airport → Face. */
export interface SetupStatus {
  /** First incomplete step. */
  step: 'wifi' | 'orientation' | 'license' | 'location' | 'airport' | 'face' | 'complete';
  wifiConfigured: boolean;
  /** Also true on mirrors set up before the step existed (they count as landscape). */
  orientationConfigured: boolean;
  /** Always true when licensing is disabled on the mirror. */
  licenseActivated: boolean;
  locationConfigured: boolean;
  airportConfigured: boolean;
  faceEnrolled: boolean;
  setupComplete: boolean;
}

// ============================================================
// LICENSE (see docs/LICENSING.md, "Mirror")
// ============================================================

export type LicenseState =
  | 'disabled'
  | 'unlicensed'
  | 'active'
  | 'expired'
  | 'released'
  | 'revoked'
  | 'bound_elsewhere';

/** GET /api/license/status; also the payload of the mirror's WS `license` event. */
export interface LicenseStatus {
  enabled: boolean;
  state: LicenseState;
  keyLast4?: string;
  /** ISO */
  activatedAt?: string;
  /** ISO; when the offline grace period ends. */
  expiresAt?: string;
  /** ISO; last successful check with skyglass.dev. */
  lastCheckedAt?: string;
  message?: string;
  /** A pre-installed key file (kits) is waiting to be activated. */
  keyFilePending?: boolean;
  supportEmail: string;
  manageUrl: string;
}

export interface Airport {
  icao: string;
  name: string;
  city: string;
  lat?: number;
  lon?: number;
  /** Station also issues TAFs */
  taf?: boolean;
  iata?: string;
  /** Distance from the mirror's location, nearby suggestions only */
  distanceNm?: number;
}

export interface UpdateStatus {
  updateAvailable: boolean;
  currentVersion: string;
  /** The release that will be installed (not always the newest; see newerVersion). */
  latestVersion: string;
  /** Set when an even newer release follows after this one (e.g. after a signing-key change). */
  newerVersion?: string;
  releaseNotes: string;
  releaseName: string;
  publishedAt: string;
  downloadSize: number;
  downloadReady: boolean;
  /** Epoch ms of the last check; 0 until the mirror's first check (30 s after it starts). */
  lastChecked: number;
  autoUpdateEnabled?: boolean;
  autoDownloadEnabled?: boolean;
  /**
   * Why the last check, download or install failed (e.g. no internet, the update
   * server unreachable, the download did not verify). Cleared by a good check.
   */
  error?: string;
  downloadProgress: {
    phase: 'idle' | 'downloading' | 'extracting' | 'installing' | 'complete' | 'error';
    percent: number;
    /** Bytes per second */
    speed: number;
    /** Seconds left */
    eta: number;
    bytesDownloaded?: number;
    totalBytes?: number;
    error?: string;
  };
}

/** POST /api/update/download and /apply; a 400 carries the same shape (thrown as ApiError). */
export interface UpdateActionResult {
  success: boolean;
  message: string;
}

/**
 * The download and the hash check before an install run inside the request, so
 * these can take minutes; the screen polls /status meanwhile for progress.
 */
const UPDATE_ACTION_TIMEOUT_MS = 30 * 60 * 1000;

/** GET/POST /api/update/config */
export interface UpdateConfig {
  autoUpdate: boolean;
  autoDownload: boolean;
  checkInterval: number;
}

// ============================================================
// ADD-ONS (voice assistant, Spotify speaker)
// Both are installed on the mirror over SSH (scripts/install-voice.sh,
// scripts/install-spotify.sh); the phone only reads and changes settings.
// PUT /api/{voice,spotify}/settings answers 409 not_installed when turning
// on something that isn't installed, 409 not_configured before setup;
// PUT /api/voice/api-key answers 400 invalid_key for a malformed key.
// ============================================================

export const NOT_INSTALLED = 'not_installed';
export const NOT_CONFIGURED = 'not_configured';

export type VoiceState = 'off' | 'standby' | 'idle' | 'listening' | 'thinking' | 'speaking';
export type VoiceProblem = 'no_microphone' | 'failed';

export interface VoiceStatus {
  installed: boolean;
  enabled: boolean;
  state: VoiceState;
  wakeWord: string;
  transcript: string | null;
  reply: string | null;
  spotlight: { module: string; until: number } | null;
  problem: VoiceProblem | null;
}

export interface VoiceSettings {
  enabled: boolean;
  wakeWord: string;
  requirePresence: boolean;
  speakReplies: boolean;
  /** Whether an Anthropic API key is stored on the mirror; the key itself is never returned. */
  hasApiKey: boolean;
}

/** GET/PUT /api/voice/settings */
export interface VoiceSettingsResponse {
  status: VoiceStatus;
  settings: VoiceSettings;
}

export type VoiceSettingsUpdate = Partial<
  Pick<VoiceSettings, 'enabled' | 'wakeWord' | 'requirePresence' | 'speakReplies'>
>;

export type SpotifyPlayState = 'playing' | 'paused' | 'stopped';
export type SpotifyProblem = 'no_key' | 'expired' | 'login_needed' | 'failed';

/** Mirrors packages/backend/src/services/spotify.ts SpotifyTrack. */
export interface SpotifyTrack {
  title: string;
  artists: string[];
  album: string;
  /** Same-origin path of the cover proxy, or null. */
  coverUrl: string | null;
  durationMs: number;
  positionMs: number;
  positionAt: number;
}

/** Mirrors packages/backend/src/services/spotify.ts SpotifyStatus. */
export interface SpotifyStatus {
  /** The Soloist binary is present and runs. */
  installed: boolean;
  enabled: boolean;
  deviceName: string;
  state: SpotifyPlayState;
  track: SpotifyTrack | null;
  idleScreen: boolean;
  problem: SpotifyProblem | null;
}

export interface SpotifySettings {
  enabled: boolean;
  /** Name in the Spotify app's device list, 1–64 characters. */
  deviceName: string;
  /** 0–100 */
  initialVolume: number;
  /** Show the playing track full screen while nobody is at the mirror. */
  idleScreen: boolean;
  /**
   * What "play" starts when there is nothing to resume: a spotify:playlist|album|track|episode
   * URI ('' = none). PUT also accepts an open.spotify.com link; the mirror stores it as a URI.
   */
  defaultUri: string;
}

/** GET/PUT /api/spotify/settings */
export interface SpotifySettingsResponse {
  status: SpotifyStatus;
  settings: SpotifySettings;
}

export interface LocationConfig {
  latitude: number;
  longitude: number;
  timezone: string;
}

/**
 * How the mirror panel is mounted (config display.orientation): portrait-cw
 * is "turned right", portrait-ccw "turned left", seen from the front.
 */
export type MirrorOrientation = 'landscape' | 'portrait-cw' | 'portrait-ccw';

/** GET /api/setup/orientation */
export interface OrientationState {
  /** Saved on the mirror. */
  orientation: MirrorOrientation;
  /** Being previewed on the mirror, or null. */
  preview: MirrorOrientation | null;
}

/** Degrees clockwise the mirror turns its camera picture. */
export type CameraDegrees = 0 | 90 | 180 | 270;

/** GET /api/setup/camera-rotation */
export interface CameraRotationState {
  /** Saved setting: `auto` follows the mirror's orientation. */
  rotation: 'auto' | CameraDegrees;
  /** What is applied now. */
  degrees: CameraDegrees;
  /** What `auto` gives for the saved orientation. */
  autoDegrees: CameraDegrees;
}

/** Why the mirror is still waiting to take the next face photo (hands-free capture). */
export type RegistrationGuidanceReason =
  | 'no_face'
  | 'multiple'
  | 'too_far'
  | 'off_centre'
  | 'turn_more'
  | 'other_way'
  | 'hold'
  | 'cooldown';

/** Face enrollment session (POST /api/registration/start, GET /api/registration, 'registration' events). */
export interface RegistrationStatus {
  active: boolean;
  samplesCollected: number;
  samplesNeeded: number;
  userName?: string | null;
  currentInstruction?: string;
  action?:
    | 'started'
    | 'guidance'
    | 'capture-start'
    | 'captured'
    | 'progress'
    | 'completed'
    | 'cancelled';
  /** Latest hint from the presence server; null when idle and at the start of a session. */
  guidance?: { reason: RegistrationGuidanceReason; holdMs: number } | null;
}

export interface MirrorConfig {
  airport: string;
  location: LocationConfig;
  display: { orientation: MirrorOrientation };
}

/** True for both portrait mounts (and the legacy value `portrait`). */
export function isPortrait(orientation: unknown): boolean {
  return typeof orientation === 'string' && orientation.startsWith('portrait');
}

export interface TodoItem {
  id: string;
  text: string;
  done: boolean;
  createdAt: string;
  completedAt: string | null;
}

/** A named to-do list (to-do widget). The mirror always keeps at least one. */
export interface TodoList {
  id: string;
  name: string;
  items: TodoItem[];
}

/** Limits the mirror enforces on data/todos.json. */
export const TODO_LIMITS = { lists: 20, itemsPerList: 200, nameLength: 60 } as const;

/** A birthday added in the app (birthdays widget). Feb 29 shows on Feb 28 in non-leap years. */
export interface Birthday {
  id: string;
  name: string;
  /** 1-12 */
  month: number;
  /** 1-31, valid for the month */
  day: number;
  /** Birth year, when known (gives "turns 34"). */
  year: number | null;
  createdAt: string;
}

export interface BirthdayInput {
  name: string;
  month: number;
  day: number;
  year?: number | null;
}

/** Repeat rule of a reminder. Weekdays are 0 = Sunday .. 6 = Saturday. */
export type ReminderSchedule =
  | { type: 'daily' }
  | {
      type: 'weekly';
      weekdays: number[];
      /** 1-8: every N weeks. */
      intervalWeeks: number;
      /** 'YYYY-MM-DD' in a week that counts as "on"; only matters when intervalWeeks > 1. */
      anchor: string;
    }
  | { type: 'monthly'; day: number }
  | { type: 'yearly'; month: number; day: number };

export interface Reminder {
  id: string;
  text: string;
  schedule: ReminderSchedule;
  /** 'HH:MM' (24 h) or null. */
  time: string | null;
  /** 0-7: shown on the mirror this many days before it is due. */
  leadDays: number;
  createdAt: string;
}

export interface ReminderInput {
  text: string;
  schedule: ReminderSchedule;
  time?: string | null;
  leadDays?: number;
}

// ---- Chores (chores widget) ----

/** GET /api/chores: a repeating chore. */
export interface Chore {
  id: string;
  /** At most 120 characters. */
  text: string;
  /** A mirror user id (GET /api/users), or null for anyone. */
  assigneeId: string | null;
  schedule: ReminderSchedule;
  /** 'YYYY-MM-DD' occurrences ticked off (the mirror keeps the last 60 days). */
  doneDates: string[];
  createdAt: string;
}

export interface ChoreInput {
  text: string;
  assigneeId: string | null;
  schedule: ReminderSchedule;
}

/** GET /api/chores/today: today's chores grouped by person. */
export interface ChoresToday {
  /** 'YYYY-MM-DD' in the mirror's timezone; tick with this date. */
  today: string;
  /**
   * Only people with something due; [] when nothing is. Unassigned chores (and
   * ones whose person was removed) are under userId null, name null.
   */
  people: {
    userId: string | null;
    name: string | null;
    chores: { id: string; text: string; done: boolean }[];
  }[];
}

// ---- Meal plan (meal-plan widget) ----
export type MealSlot = 'breakfast' | 'lunch' | 'dinner';

/** One day of the meal plan; an empty string means nothing planned. */
export interface MealDay {
  /** 'YYYY-MM-DD' */
  date: string;
  breakfast: string;
  lunch: string;
  dinner: string;
}

/** Longest meal text the mirror accepts. */
export const MEAL_TEXT_MAX = 80;
// ---- end meal plan ----

export interface MirrorPhoto {
  id: string;
  /** Path on the mirror, e.g. /api/photos/<id>/file; resolve with photoFileUrl(). */
  url: string;
  uploadedAt: string;
  size: number;
}

// ============================================================
// CALENDAR ACCOUNTS (see /api/calendar/*)
// ============================================================

export type CalendarProviderId = 'google' | 'microsoft' | 'icloud' | 'caldav' | 'ics';
export type CalendarConnectMethod = 'oauth' | 'device-code' | 'password' | 'url';
export type CalendarAccountStatus = 'ok' | 'error' | 'reauth';

export interface CalendarProvider {
  id: CalendarProviderId;
  name: string;
  method: CalendarConnectMethod;
  available: boolean;
  /** Why the provider can't be used on this mirror, shown to the user as-is. */
  reason: string | null;
}

export interface AccountCalendar {
  id: string;
  name: string;
  /** #rrggbb */
  color: string;
  enabled: boolean;
}

export interface CalendarAccount {
  id: string;
  provider: CalendarProviderId;
  /** e.g. "Google", "Work"; user-editable. */
  label: string;
  /** Signed-in identity / Apple ID; null for calendar links. */
  email: string | null;
  /** reauth = credentials rejected or expired; the user must reconnect. */
  status: CalendarAccountStatus;
  /** Last sync error, human-readable. */
  error: string | null;
  lastSyncAt: string | null;
  createdAt: string;
  calendars: AccountCalendar[];
}

export interface CalendarAccountUpdate {
  label?: string;
  calendars?: Array<{ id: string; enabled?: boolean; color?: string }>;
}

export interface MicrosoftDeviceCode {
  sessionId: string;
  userCode: string;
  verificationUri: string;
  /** ISO */
  expiresAt: string;
}

export interface MicrosoftSignInStatus {
  status: 'pending' | 'complete' | 'expired' | 'denied' | 'error';
  account: CalendarAccount | null;
  error: string | null;
}

export interface CalDavCredentials {
  provider: 'icloud' | 'caldav';
  /** Required for 'caldav', ignored for 'icloud'. */
  serverUrl?: string;
  username: string;
  password: string;
  label?: string;
}

// ============================================================
// AIRLINE SCHEDULE (XLSX upload, see /api/schedule/*)
// ============================================================

/** An XLSX flight duty in the shared schedule event shape (GET /api/schedule/flights). */
export interface FlightDuty {
  id: string;
  title: string;
  /** ISO */
  startTime: string;
  /** ISO */
  endTime: string;
  flightNumber?: string;
  departure?: string;
  arrival?: string;
  aircraftType?: string;
  dutyType?: string;
  /** ISO */
  reportTime?: string;
}

/** POST /api/schedule/upload. `events` is a sample: the first 10 rows of the file. */
export interface ScheduleUploadResult {
  success: boolean;
  eventsLoaded: number;
  events: FlightDuty[];
}

// ============================================================
// PAIRING (phone <-> mirror trust; docs: pairing contract)
// ============================================================

/** The mirror as reported by the claim/complete responses. */
export interface PairingMirror {
  id: string;
  name: string;
}

/** POST /api/pairing/claim and /complete. The token is stored, never handed to callers. */
export interface PairingResult {
  deviceId: string;
  mirror: PairingMirror;
}

/** GET /api/users: a person on this mirror. */
export interface MirrorPerson {
  id: string;
  name: string;
  createdAt: string;
  lastSeen: string | null;
  /** Their own phone registered them or accepted their invite. */
  joined: boolean;
  /** Pending invite's expiry (ISO), or null. */
  inviteExpiresAt: string | null;
}

/** POST /api/users/:id/invite. */
export interface PersonInvite {
  /** Single use; goes into the invite link (lib/invites.ts), never stored. */
  token: string;
  expiresAt: string;
  mirrorId: string;
  mirrorName: string;
}

/** POST /api/invites/claim. */
export interface InviteClaimResult extends PairingResult {
  user: { id: string; name: string };
}

/** POST /api/pairing/request. The mirror now shows a 6-digit code. */
export interface PairingRequest {
  requestId: string;
  /** Epoch ms. */
  expiresAt: number;
}

/** GET /api/pairing/devices */
export interface PairedDevice {
  id: string;
  name: string;
  /** ISO */
  createdAt: string;
  /** ISO; null until the phone has used its token. */
  lastSeenAt: string | null;
  /** True for the phone making the request (this phone). */
  current: boolean;
}

/** GET /api/pairing/whoami */
export interface PairingWhoAmI {
  kind: 'local' | 'internal' | 'device';
  deviceId: string | null;
}

/** `code` of the 401 every protected mirror route returns to an unpaired phone. */
export const PAIRING_REQUIRED = 'pairing_required';
/**
 * `code` of a wrong or expired QR secret / 6-digit code (400). On
 * /complete the body also has `attemptsRemaining` and `requestExpired`.
 */
export const INVALID_PAIRING_CODE = 'invalid_pairing_code';
/** 429: code pairing locked after too many wrong codes in 24 h; the QR still works. */
export const PAIRING_LOCKED = 'pairing_locked';
/** 409: the mirror already has its maximum of paired phones (20). */
export const TOO_MANY_DEVICES = 'too_many_devices';
/** WebSocket close code for a phone whose token was revoked. */
export const WS_CLOSE_PAIRING_REQUIRED = 4401;

export function isPairingRequired(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401 && error.code === PAIRING_REQUIRED;
}

/** Endpoints the mirror answers without a pairing token. */
const PUBLIC_ENDPOINTS = new Set([
  '/api/health',
  '/api/discovery',
  '/api/pairing/claim',
  '/api/pairing/request',
  '/api/pairing/complete',
]);

function isPublicEndpoint(endpoint: string): boolean {
  return PUBLIC_ENDPOINTS.has(endpoint.split('?')[0]);
}

interface MirrorAuth {
  mirrorId: string | null;
  token: string | null;
}

interface RequestBehaviour {
  /** Don't open the Pair screen on a 401 pairing_required; the caller handles it. */
  skipPairingRedirect?: boolean;
}

/** Called for each 401 pairing_required from the current mirror. */
export type PairingRequiredListener = (mirror: { host: string; port: number }) => void;

/**
 * Thrown by every mirror request. `status` is the HTTP status for a non-2xx
 * response and undefined for network failures and timeouts, so callers can
 * tell "not found" apart from "unreachable".
 */
export class ApiError extends Error {
  readonly status?: number;
  /**
   * Machine-readable reason from the error body, when it has one: the
   * `status` string the license endpoints return (e.g. 'not_found'), a
   * `code` field, or an identifier-like `error` field (e.g.
   * 'pairing_required', 'invalid_pairing_code').
   */
  readonly code?: string;
  /** The parsed error body, for extra fields such as remaining attempts. */
  readonly details?: Record<string, unknown>;
  constructor(message: string, status?: number, code?: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** After a search comes back empty, further failures don't re-run it for this long. */
const RELOCATE_COOLDOWN_MS = 20000;
const RELOCATE_TIMEOUT_MS = 8000;
/** Unlinking a mirror tries to revoke this phone's token for at most this long. */
const UNPAIR_TIMEOUT_MS = 3000;

class MirrorAPI {
  private baseUrl: string = '';
  private host = '';
  private port = 3001;
  private mirrorId: string | null = null;
  private timeout = 10000;
  private status: MirrorConnectionStatus = 'idle';
  private relocation: Promise<boolean> | null = null;
  private lastRelocationFailure = 0;
  private stateListeners = new Set<(state: MirrorConnectionState) => void>();
  private movedListeners = new Set<(mirrorId: string, host: string, port: number) => void>();
  /** Pairing token per mirror (keyed by authKey()), loaded from the secure store. */
  private auth = new Map<string, MirrorAuth>();
  private authLoading = new Map<string, Promise<MirrorAuth>>();
  private pairingRequiredListener: PairingRequiredListener | null = null;

  /**
   * Point the client at a mirror. Pass the mirror's id whenever it is known:
   * without it the client can't look for the mirror when its address changes.
   */
  setBaseUrl(host: string, port: number = 3001, mirrorId?: string | null) {
    this.host = host;
    this.port = port;
    this.baseUrl = mirrorOrigin(host, port);
    this.mirrorId = isMirrorId(mirrorId) ? mirrorId : null;
    this.lastRelocationFailure = 0;
    this.setStatus('idle', true);
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  getMirrorId(): string | null {
    return this.mirrorId;
  }

  getConnectionState(): MirrorConnectionState {
    return { status: this.status, mirrorId: this.mirrorId, host: this.host, port: this.port };
  }

  /** Listen for connection state changes; returns an unsubscribe function. */
  subscribe(listener: (state: MirrorConnectionState) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  /** Called after the current mirror was found at a new address (already saved). */
  onMirrorMoved(listener: (mirrorId: string, host: string, port: number) => void): () => void {
    this.movedListeners.add(listener);
    return () => {
      this.movedListeners.delete(listener);
    };
  }

  // ------------------------------------------------------------ pairing auth

  /** Register the app-wide handler that opens the Pair screen (lib/pairing). */
  setPairingRequiredListener(listener: PairingRequiredListener | null): void {
    this.pairingRequiredListener = listener;
  }

  /** Tokens follow the mirror's id, so they survive relocation; host:port only without one. */
  private authKey(): string {
    return this.mirrorId ? `id:${this.mirrorId}` : `addr:${this.host}:${this.port}`;
  }

  /**
   * This phone's token for the current mirror. Looked up by getMirrorId();
   * when the client has no id yet, the mirror is asked (public GET
   * /api/discovery), falling back to the id last seen at this address.
   * Cached for the app session.
   */
  private loadAuth(): Promise<MirrorAuth> {
    const key = this.authKey();
    const known = this.auth.get(key);
    if (known) return Promise.resolve(known);
    const pending = this.authLoading.get(key);
    if (pending) return pending;

    const host = this.host;
    const port = this.port;
    const clientId = this.mirrorId;
    const load = (async () => {
      let mirrorId = clientId;
      let identified = mirrorId !== null;
      if (!mirrorId) {
        try {
          const identity = await this.send<DiscoveryInfo>('/api/discovery', {}, this.timeout);
          mirrorId = usableMirrorId(identity?.mirrorId);
          identified = true;
        } catch {
          mirrorId = await pairingStore.idForAddress(host, port);
        }
      }
      if (mirrorId) await pairingStore.rememberAddress(host, port, mirrorId);
      const entry: MirrorAuth = {
        mirrorId,
        token: await pairingStore.getToken(mirrorId, host, port),
      };
      // An unreachable mirror is asked again on the next request.
      if (identified || entry.token) this.auth.set(key, entry);
      return entry;
    })().finally(() => {
      this.authLoading.delete(key);
    });
    this.authLoading.set(key, load);
    return load;
  }

  /** True when this phone holds a pairing token for the current mirror. */
  async hasPairingToken(): Promise<boolean> {
    if (!this.baseUrl) return false;
    return (await this.loadAuth()).token !== null;
  }

  /**
   * Authorization header for the current mirror, for requests the client
   * doesn't make itself (<Image source={{ uri, headers }}>). Empty until a
   * request to the mirror has loaded the token.
   */
  authHeaders(): Record<string, string> {
    const token = this.auth.get(this.authKey())?.token;
    return token ? { Authorization: `Bearer ${token}` } : {};
  }

  private async savePairingToken(
    reportedId: string | null | undefined,
    token: string
  ): Promise<void> {
    const mirrorId = usableMirrorId(reportedId) ?? this.mirrorId;
    await pairingStore.setToken(mirrorId, this.host, this.port, token);
    const entry: MirrorAuth = { mirrorId, token };
    this.auth.set(this.authKey(), entry);
    if (mirrorId) this.auth.set(`id:${mirrorId}`, entry);
  }

  /** Forget this phone's token for the current mirror (on this phone only). */
  async forgetPairing(): Promise<void> {
    if (!this.baseUrl) return;
    const { mirrorId } = await this.loadAuth();
    await pairingStore.clearToken(mirrorId, this.host, this.port);
    const entry: MirrorAuth = { mirrorId, token: null };
    this.auth.set(this.authKey(), entry);
    if (mirrorId) this.auth.set(`id:${mirrorId}`, entry);
  }

  /**
   * Unlink a mirror (My Mirrors): revoke this phone's token on that mirror
   * (DELETE /api/pairing/devices/self, best effort with a short timeout since
   * the mirror may be offline), then drop the stored token whatever happened.
   * Works for any linked mirror, not just the current one, and never throws.
   */
  async unpairMirror(mirror: {
    mirrorId: string | null;
    host: string;
    port: number;
  }): Promise<void> {
    const { host, port } = mirror;
    const mirrorId = usableMirrorId(mirror.mirrorId);
    const token = await pairingStore.getToken(mirrorId, host, port).catch(() => null);
    if (token) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), UNPAIR_TIMEOUT_MS);
      try {
        await fetch(`${mirrorOrigin(host, port)}/api/pairing/devices/self`, {
          method: 'DELETE',
          signal: controller.signal,
          headers: { Authorization: `Bearer ${token}` },
        });
      } catch {
        // Offline or moved: the token is forgotten anyway (the mirror owner can revoke it).
      } finally {
        clearTimeout(timeoutId);
      }
    }
    await pairingStore.clearToken(mirrorId, host, port).catch(() => undefined);
    const cleared: MirrorAuth = { mirrorId, token: null };
    this.auth.set(`addr:${host}:${port}`, cleared);
    if (mirrorId) this.auth.set(`id:${mirrorId}`, cleared);
    // Unlinked the mirror the client points at: detach, so a stray request
    // fails as "not connected" instead of opening the Pair screen.
    const isCurrent =
      (mirrorId !== null && mirrorId === this.mirrorId) ||
      (this.host.toLowerCase() === host.toLowerCase() && this.port === port);
    if (isCurrent) this.resetClient();
  }

  /** Back to a fresh install: no mirror, no cached tokens (lib/devReset). */
  resetClient(): void {
    this.auth.clear();
    this.authLoading.clear();
    this.baseUrl = '';
    this.host = '';
    this.port = 3001;
    this.mirrorId = null;
    this.lastRelocationFailure = 0;
    this.setStatus('idle', true);
  }

  /**
   * The mirror closed this phone's WebSocket with WS_CLOSE_PAIRING_REQUIRED
   * (token revoked): same handling as an HTTP 401 pairing_required.
   */
  async handleSocketPairingRequired(): Promise<void> {
    if (!this.baseUrl) return;
    const key = this.authKey();
    const sent = this.auth.get(key)?.token ?? null;
    await this.handlePairingRequired(key, this.baseUrl, this.host, this.port, sent, {});
  }

  /** ws:// URL of the mirror's live-update socket. */
  getWebSocketUrl(): string {
    return this.baseUrl ? `${this.baseUrl.replace(/^http/, 'ws')}/ws` : '';
  }

  /**
   * Subprotocols to open the socket with: the mirror authenticates phones by
   * the token protocol and selects plain 'skyglass'.
   */
  async getWebSocketProtocols(): Promise<string[]> {
    const { token } = await this.loadAuth().catch(() => ({ token: null }));
    return token ? ['skyglass', `skyglass.token.${token}`] : ['skyglass'];
  }

  /**
   * The mirror rejected this phone. A token we sent is no longer valid
   * (revoked, or the mirror was reset), so drop it unless a newer one was
   * saved meanwhile, then hand over to the Pair screen.
   */
  private async handlePairingRequired(
    key: string,
    base: string,
    host: string,
    port: number,
    sentToken: string | null,
    behaviour: RequestBehaviour
  ): Promise<void> {
    const current = this.auth.get(key);
    if (sentToken && current?.token === sentToken) {
      this.auth.set(key, { mirrorId: current.mirrorId, token: null });
      await pairingStore.clearToken(current.mirrorId, host, port).catch(() => {});
    }
    if (!behaviour.skipPairingRedirect && base === this.baseUrl) {
      this.pairingRequiredListener?.({ host, port });
    }
  }

  private setStatus(status: MirrorConnectionStatus, force = false) {
    if (!force && status === this.status) return;
    this.status = status;
    const state = this.getConnectionState();
    this.stateListeners.forEach((listener) => listener(state));
  }

  /**
   * The current mirror answers at a new address: point the client there,
   * save it on the linked mirror, and tell listeners.
   */
  async moveTo(host: string, port: number): Promise<void> {
    const mirrorId = this.mirrorId;
    this.host = host;
    this.port = port;
    this.baseUrl = mirrorOrigin(host, port);
    this.lastRelocationFailure = 0;
    this.setStatus('connected', true);
    if (!mirrorId) return;
    console.log(`[API] Mirror ${mirrorId} is now at ${host}:${port}`);
    try {
      await storage.updateLinkedMirror(mirrorId, {
        host,
        port,
        lastConnected: new Date().toISOString(),
      });
    } catch (err) {
      console.warn('[API] Could not save the new mirror address:', err);
    }
    this.movedListeners.forEach((listener) => listener(mirrorId, host, port));
  }

  /**
   * Look for the current mirror by id (mDNS, skyglass.local, the /24 it was
   * last seen on and those of other saved mirrors) and move to wherever it
   * answers. Concurrent callers share one search; after a search finds
   * nothing, automatic retries wait RELOCATE_COOLDOWN_MS unless `force`
   * ("Search again"). Resolves true when the mirror was found.
   */
  relocate(force = false): Promise<boolean> {
    const mirrorId = this.mirrorId;
    if (!mirrorId) return Promise.resolve(false);
    if (this.relocation) return this.relocation;
    if (!force && Date.now() - this.lastRelocationFailure < RELOCATE_COOLDOWN_MS) {
      return Promise.resolve(false);
    }

    const lastHost = this.host;
    const lastPort = this.port;
    this.setStatus('searching');
    this.relocation = (async () => {
      try {
        const saved = await storage.getLinkedMirrors().catch(() => []);
        const subnets = saved.map((m) => subnetOf(m.host)).filter((s): s is string => s !== null);
        const found = await locateMirror(mirrorId, {
          lastHost,
          lastPort,
          subnets,
          timeoutMs: RELOCATE_TIMEOUT_MS,
        });
        // Pointed at another mirror while searching: leave that alone.
        if (this.mirrorId !== mirrorId) return false;
        if (!found) {
          this.lastRelocationFailure = Date.now();
          this.setStatus('not-found');
          return false;
        }
        if (found.host !== this.host || found.port !== this.port) {
          await this.moveTo(found.host, found.port);
        } else {
          this.setStatus('connected');
        }
        return true;
      } catch (err) {
        console.warn('[API] Mirror search failed:', err);
        this.lastRelocationFailure = Date.now();
        this.setStatus('not-found');
        return false;
      } finally {
        this.relocation = null;
      }
    })();
    return this.relocation;
  }

  /**
   * Make a request to the main API server.
   *
   * When the mirror can't be reached at all (no HTTP response), the client
   * looks for the same mirror by id and, if it answers at a different
   * address, retries the request there once. HTTP errors are never retried.
   * Pass relocate=false for requests that are expected to cut the connection
   * (joining WiFi).
   */
  private async request<T>(
    endpoint: string,
    options: RequestInit = {},
    timeoutMs: number = this.timeout,
    relocate = true,
    behaviour: RequestBehaviour = {}
  ): Promise<T> {
    if (!this.baseUrl) {
      throw new ApiError('Mirror not connected. Call setBaseUrl first.');
    }

    const failedBase = this.baseUrl;
    try {
      const result = await this.send<T>(endpoint, options, timeoutMs, behaviour);
      if (this.baseUrl === failedBase) this.setStatus('connected');
      return result;
    } catch (error) {
      const unreachable = error instanceof ApiError && error.status === undefined;
      // An HTTP error still means the mirror answered.
      if (!unreachable && this.baseUrl === failedBase) this.setStatus('connected');
      if (!unreachable || !relocate || !this.mirrorId) throw error;
      const found = await this.relocate();
      // Found at the same address: the failure was something else.
      if (!found || this.baseUrl === failedBase) throw error;
      return this.send<T>(endpoint, options, timeoutMs, behaviour);
    }
  }

  private async send<T>(
    endpoint: string,
    options: RequestInit,
    timeoutMs: number,
    behaviour: RequestBehaviour = {}
  ): Promise<T> {
    const base = this.baseUrl;
    const host = this.host;
    const port = this.port;
    const key = this.authKey();
    // A failed token lookup never blocks the request; the mirror answers 401 instead.
    const token = isPublicEndpoint(endpoint)
      ? null
      : await this.loadAuth().then(
          (a) => a.token,
          () => null
        );

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    // fetch must set the multipart boundary itself, so FormData bodies get no Content-Type.
    const isMultipart = typeof FormData !== 'undefined' && options.body instanceof FormData;

    try {
      const response = await fetch(`${base}${endpoint}`, {
        ...options,
        signal: controller.signal,
        headers: {
          ...(isMultipart ? {} : { 'Content-Type': 'application/json' }),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...options.headers,
        },
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        const error = await response.json().catch(() => ({ message: 'Request failed' }));
        const code =
          typeof error?.status === 'string'
            ? error.status
            : typeof error?.code === 'string'
              ? error.code
              : typeof error?.error === 'string' && /^[a-z][a-z0-9_]*$/.test(error.error)
                ? error.error
                : undefined;
        const apiError = new ApiError(
          error?.message || error?.error || `HTTP ${response.status}`,
          response.status,
          code,
          error && typeof error === 'object' ? (error as Record<string, unknown>) : undefined
        );
        if (isPairingRequired(apiError)) {
          await this.handlePairingRequired(key, base, host, port, token, behaviour);
        }
        throw apiError;
      }

      // 204 No Content (e.g. DELETE) has no body to parse.
      if (response.status === 204) return undefined as T;
      return response.json();
    } catch (error) {
      clearTimeout(timeoutId);
      if (error instanceof ApiError) throw error;
      if (error instanceof Error && error.name === 'AbortError') {
        throw new ApiError('Request timed out');
      }
      throw new ApiError(error instanceof Error ? error.message : 'Network request failed');
    }
  }

  // Health check
  async ping(): Promise<{ status: string; timestamp?: number }> {
    return this.request('/api/health');
  }

  /** Identity of the mirror at the current address (mirrorId is its persistent id). */
  async getDiscoveryInfo(): Promise<DiscoveryInfo> {
    return this.request('/api/discovery');
  }

  // ============================================================
  // PAIRING
  // ============================================================

  /** Claim with the secret from the mirror's QR code. Stores the token. */
  async claimPairing(secret: string, deviceName: string): Promise<PairingResult> {
    const res = await this.request<PairingResult & { token: string }>(
      '/api/pairing/claim',
      { method: 'POST', body: JSON.stringify({ secret, deviceName }) },
      this.timeout,
      false
    );
    await this.savePairingToken(res.mirror?.id, res.token);
    return { deviceId: res.deviceId, mirror: res.mirror };
  }

  /** Ask the mirror to show a 6-digit code (replaces any pending request). */
  async requestPairing(deviceName: string): Promise<PairingRequest> {
    return this.request('/api/pairing/request', {
      method: 'POST',
      body: JSON.stringify({ deviceName }),
    });
  }

  /** Finish code pairing. Stores the token. */
  async completePairing(requestId: string, code: string): Promise<PairingResult> {
    const res = await this.request<PairingResult & { token: string }>('/api/pairing/complete', {
      method: 'POST',
      body: JSON.stringify({ requestId, code }),
    });
    await this.savePairingToken(res.mirror?.id, res.token);
    return { deviceId: res.deviceId, mirror: res.mirror };
  }

  /** Who the mirror thinks this phone is. Never opens the Pair screen. */
  async whoami(): Promise<PairingWhoAmI> {
    return this.request('/api/pairing/whoami', {}, this.timeout, true, {
      skipPairingRedirect: true,
    });
  }

  async getPairedDevices(): Promise<PairedDevice[]> {
    const res = await this.request<{ devices: PairedDevice[] }>('/api/pairing/devices');
    return res.devices ?? [];
  }

  async renamePairedDevice(id: string, name: string): Promise<PairedDevice> {
    const res = await this.request<{ device: PairedDevice }>(
      `/api/pairing/devices/${encodeURIComponent(id)}`,
      { method: 'PATCH', body: JSON.stringify({ name }) }
    );
    return res.device;
  }

  /** Revoke a phone. For this phone's own id, call forgetPairing() afterwards. */
  async removePairedDevice(id: string): Promise<void> {
    await this.request<void>(
      `/api/pairing/devices/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
      this.timeout,
      true,
      { skipPairingRedirect: true }
    );
  }

  // ============================================================
  // FACE ENROLLMENT (session control; progress arrives over the WebSocket)
  // ============================================================

  async startRegistration(
    userName: string,
    userId?: string
  ): Promise<RegistrationStatus & { error?: string }> {
    return this.request('/api/registration/start', {
      method: 'POST',
      body: JSON.stringify({ userName, userId }),
    });
  }

  /** Current session state, to catch up on guidance sent before the WebSocket opened. */
  async getRegistration(): Promise<RegistrationStatus> {
    return this.request('/api/registration');
  }

  async captureRegistration(): Promise<{ success: boolean; error?: string }> {
    return this.request('/api/registration/capture', { method: 'POST' });
  }

  async cancelRegistration(): Promise<void> {
    await this.request<unknown>('/api/registration/cancel', { method: 'POST' });
  }

  // Setup endpoints
  async getSetupStatus(): Promise<SetupStatus> {
    return this.request('/api/setup/status');
  }

  async searchAirports(query: string): Promise<Airport[]> {
    return this.request(`/api/setup/airports?q=${encodeURIComponent(query)}`);
  }

  /** Airports nearest the mirror's saved location (or the given point). */
  async getNearbyAirports(lat?: number, lon?: number, limit = 8): Promise<Airport[]> {
    const params = new URLSearchParams({ limit: String(limit) });
    if (lat !== undefined && lon !== undefined) {
      params.set('lat', String(lat));
      params.set('lon', String(lon));
    }
    return this.request(`/api/setup/airports/nearby?${params.toString()}`);
  }

  async setAirport(icao: string): Promise<{ success: boolean }> {
    return this.request('/api/setup/airport', {
      method: 'POST',
      body: JSON.stringify({ icao }),
    });
  }

  async setLocation(location: LocationConfig): Promise<{ success: boolean }> {
    return this.request('/api/setup/location', {
      method: 'POST',
      body: JSON.stringify(location),
    });
  }

  async getLocation(): Promise<LocationConfig | null> {
    return this.request('/api/setup/location');
  }

  async getOrientation(): Promise<OrientationState> {
    return this.request('/api/setup/orientation');
  }

  /**
   * preview: true turns the mirror to `orientation` and shows its "This way
   * up?" check without saving; otherwise it is saved and the check ends.
   */
  async setOrientation(
    orientation: MirrorOrientation,
    preview = false
  ): Promise<{ success: boolean }> {
    return this.request('/api/setup/orientation', {
      method: 'POST',
      body: JSON.stringify({ orientation, preview }),
    });
  }

  /** End a preview: the mirror goes back to its saved orientation. */
  async clearOrientationPreview(): Promise<void> {
    await this.request<unknown>('/api/setup/orientation/preview', { method: 'DELETE' });
  }

  async getCameraRotation(): Promise<CameraRotationState> {
    return this.request('/api/setup/camera-rotation');
  }

  /**
   * Turn the mirror's camera picture a quarter turn clockwise, for a camera
   * that doesn't turn with the display. The mirror follows within a few
   * seconds. Lands back on `auto` when the turn matches it.
   */
  async turnCameraPicture(): Promise<CameraRotationState> {
    const { degrees, autoDegrees } = await this.getCameraRotation();
    const next = ((degrees + 90) % 360) as CameraDegrees;
    return this.request('/api/setup/camera-rotation', {
      method: 'POST',
      body: JSON.stringify({ rotation: next === autoDegrees ? 'auto' : next }),
    });
  }

  // Registered faces (enrollment itself runs on the presence server; see setup/face)
  async getRegisteredFaces(): Promise<{ id: string; name: string; createdAt: string }[]> {
    return this.request('/api/presence/faces');
  }

  async deleteFace(faceId: string): Promise<{ success: boolean }> {
    return this.request(`/api/presence/faces/${encodeURIComponent(faceId)}`, {
      method: 'DELETE',
    });
  }

  // License (docs/LICENSING.md). setLicenseKey and refreshLicense resolve
  // with the new status; a rejected key throws ApiError with `code` set to
  // the license server's status (not_found, bound_to_another_device, revoked).
  async getLicenseStatus(): Promise<LicenseStatus> {
    return this.request('/api/license/status');
  }

  /** Activation round-trips to skyglass.dev, so this allows longer than usual. */
  async setLicenseKey(licenseKey: string): Promise<LicenseStatus> {
    return this.request(
      '/api/license/key',
      { method: 'POST', body: JSON.stringify({ licenseKey }) },
      30000
    );
  }

  async refreshLicense(): Promise<LicenseStatus> {
    return this.request('/api/license/refresh', { method: 'POST' }, 30000);
  }

  // WiFi provisioning
  async getWifiNetworks(): Promise<{ ssid: string; signal: number; secure: boolean }[]> {
    return this.request('/api/wifi/scan');
  }

  /**
   * Hand the mirror its WiFi credentials. On the setup hotspot this only
   * starts the join (the mirror then drops the hotspot), so the result means
   * "accepted"; follow up by finding the mirror on the new network
   * (components/MirrorHandoff). Never relocated: losing the connection here
   * is expected.
   */
  async connectWifi(
    ssid: string,
    password: string
  ): Promise<{ success: boolean; pending?: boolean; error?: string; message?: string }> {
    return this.request(
      '/api/wifi/connect',
      { method: 'POST', body: JSON.stringify({ ssid, password }) },
      60000,
      false
    );
  }

  // Update endpoints
  /**
   * `quiet`: while the mirror restarts for an install it is expected not to
   * answer; use a short timeout and don't go looking for it on the network.
   */
  async getUpdateStatus(opts: { quiet?: boolean } = {}): Promise<UpdateStatus> {
    return opts.quiet
      ? this.request('/api/update/status', {}, 5000, false)
      : this.request('/api/update/status');
  }

  /** Asks GitHub for the newest release; can take a while when it verifies several. */
  async checkForUpdates(): Promise<UpdateStatus> {
    return this.request('/api/update/check', { method: 'POST' }, 60_000);
  }

  /**
   * Resolves when the download has finished and verified (minutes). Not
   * retried at another address: a timeout here doesn't mean the mirror moved.
   */
  async downloadUpdate(): Promise<UpdateActionResult> {
    return this.request(
      '/api/update/download',
      { method: 'POST' },
      UPDATE_ACTION_TIMEOUT_MS,
      false
    );
  }

  /** Resolves once the mirror has started installing; it restarts a few seconds later. */
  async applyUpdate(): Promise<UpdateActionResult> {
    return this.request('/api/update/apply', { method: 'POST' }, UPDATE_ACTION_TIMEOUT_MS, false);
  }

  async getUpdateConfig(): Promise<UpdateConfig> {
    return this.request('/api/update/config');
  }

  /** Partial update; resolves with the full saved config. */
  async setUpdateConfig(changes: Partial<UpdateConfig>): Promise<UpdateConfig> {
    return this.request('/api/update/config', {
      method: 'POST',
      body: JSON.stringify(changes),
    });
  }

  // ============================================================
  // ADD-ONS (voice assistant, Spotify speaker)
  // A 404 from these routes means the mirror's software predates them.
  // ============================================================

  async getVoiceSettings(): Promise<VoiceSettingsResponse> {
    return this.request('/api/voice/settings');
  }

  /** Partial update; resolves with the saved settings and the current status. */
  async setVoiceSettings(changes: VoiceSettingsUpdate): Promise<VoiceSettingsResponse> {
    return this.request('/api/voice/settings', {
      method: 'PUT',
      body: JSON.stringify(changes),
    });
  }

  /** Write-only: the mirror never returns the key. Never log the body of this request. */
  async setVoiceApiKey(key: string): Promise<{ hasApiKey: boolean }> {
    return this.request('/api/voice/api-key', {
      method: 'PUT',
      body: JSON.stringify({ key }),
    });
  }

  async removeVoiceApiKey(): Promise<{ hasApiKey: boolean }> {
    return this.request('/api/voice/api-key', { method: 'DELETE' });
  }

  async getSpotifySettings(): Promise<SpotifySettingsResponse> {
    return this.request('/api/spotify/settings');
  }

  /** Partial update; resolves with the saved settings and the current status. */
  async setSpotifySettings(changes: Partial<SpotifySettings>): Promise<SpotifySettingsResponse> {
    return this.request('/api/spotify/settings', {
      method: 'PUT',
      body: JSON.stringify(changes),
    });
  }

  // Config endpoints
  async getConfig(): Promise<MirrorConfig> {
    return this.request('/api/config');
  }

  // Layout management
  async getLayout(): Promise<MirrorLayout> {
    return this.request('/api/layout');
  }

  async updateLayout(layout: MirrorLayout): Promise<{ success: boolean; layout: MirrorLayout }> {
    return this.request('/api/layout', {
      method: 'PUT',
      body: JSON.stringify(layout),
    });
  }

  // ============================================================
  // USERS
  // ============================================================

  /**
   * Register (or update) this phone's user on the mirror. The mirror upserts
   * by id, so this is safe to call on every connect.
   */
  async createUser(user: {
    id: string;
    name: string;
    preferences?: Record<string, unknown>;
    /** Someone else added from this phone, to be invited; omit for your own profile. */
    invited?: boolean;
  }): Promise<{ success: boolean; mirrorId: string; mirrorName: string }> {
    return this.request('/api/users', {
      method: 'POST',
      body: JSON.stringify(user),
    });
  }

  /** Everyone on this mirror, and whether they have joined from their own phone. */
  async getPeople(): Promise<MirrorPerson[]> {
    return this.request('/api/users');
  }

  /** Remove a person from this mirror (their layouts go too; face data separately). */
  async deletePerson(userId: string): Promise<void> {
    await this.request(`/api/users/${encodeURIComponent(userId)}`, { method: 'DELETE' });
  }

  /** A single-use invite for someone added from a phone (valid 7 days; replaces older ones). */
  async createInvite(userId: string): Promise<PersonInvite> {
    return this.request(`/api/users/${encodeURIComponent(userId)}/invite`, { method: 'POST' });
  }

  /**
   * Accept an invite on the invited person's phone: pairs this phone with the
   * mirror as that person and stores the token. Call setBaseUrl first.
   */
  async claimInvite(token: string, deviceName: string): Promise<InviteClaimResult> {
    const res = await this.request<InviteClaimResult & { token: string }>(
      '/api/invites/claim',
      { method: 'POST', body: JSON.stringify({ token, deviceName }) },
      this.timeout,
      false
    );
    await this.savePairingToken(res.mirror?.id, res.token);
    return { deviceId: res.deviceId, mirror: res.mirror, user: res.user };
  }

  // ============================================================
  // USER-SPECIFIC LAYOUT METHODS
  // ============================================================

  /**
   * Get a user's active layout
   */
  async getUserLayout(userId: string): Promise<{
    id: string;
    name: string;
    modules: ModuleInstance[];
    /** Editor shelf; absent from mirrors that predate it. */
    shelf?: ModuleInstance[];
    updatedAt: string;
  }> {
    return this.request(`/api/users/${userId}/layout`);
  }

  /**
   * Update a user's active layout modules
   */
  async updateUserLayout(
    userId: string,
    modules: ModuleInstance[],
    shelf?: ModuleInstance[]
  ): Promise<{ success: boolean }> {
    return this.request(`/api/users/${userId}/layout`, {
      method: 'PUT',
      body: JSON.stringify({ modules, shelf }),
    });
  }

  // ============================================================
  // DISPLAY HOLD (keep the mirror awake while editing a layout)
  // ============================================================

  /**
   * Keep the mirror's display on for `seconds` regardless of presence.
   * Call again before it expires to extend; see hooks/useDisplayHold.
   */
  async holdDisplay(seconds: number): Promise<{ displayState: string; holdUntil: number }> {
    return this.request('/api/display/hold', {
      method: 'POST',
      body: JSON.stringify({ seconds }),
    });
  }

  /** End the hold early and drop any live preview. */
  async releaseDisplay(): Promise<{ displayState: string }> {
    return this.request('/api/display/release', { method: 'POST' });
  }

  /** Show `modules` on the mirror without saving them (cleared on release). */
  async previewLayout(modules: ModuleInstance[]): Promise<{ success: boolean }> {
    return this.request('/api/display/preview', {
      method: 'POST',
      body: JSON.stringify({ modules }),
    });
  }

  // ============================================================
  // TODOS (to-do widget)
  // ============================================================

  async getTodoLists(): Promise<TodoList[]> {
    const res = await this.request<{ lists: TodoList[] }>('/api/todos/lists');
    return (res.lists ?? []).map((l) => ({ ...l, items: l.items ?? [] }));
  }

  async addTodoList(name: string): Promise<TodoList> {
    const res = await this.request<{ list: TodoList }>('/api/todos/lists', {
      method: 'POST',
      body: JSON.stringify({ name }),
    });
    return { ...res.list, items: res.list.items ?? [] };
  }

  async renameTodoList(listId: string, name: string): Promise<TodoList> {
    const res = await this.request<{ list: TodoList }>(
      `/api/todos/lists/${encodeURIComponent(listId)}`,
      { method: 'PATCH', body: JSON.stringify({ name }) }
    );
    return { ...res.list, items: res.list.items ?? [] };
  }

  /** The mirror refuses to delete its last list. */
  async deleteTodoList(listId: string): Promise<{ success: boolean }> {
    return this.request(`/api/todos/lists/${encodeURIComponent(listId)}`, { method: 'DELETE' });
  }

  async addTodo(listId: string, text: string): Promise<TodoItem> {
    const res = await this.request<{ item: TodoItem }>(
      `/api/todos/lists/${encodeURIComponent(listId)}/items`,
      { method: 'POST', body: JSON.stringify({ text }) }
    );
    return res.item;
  }

  async updateTodo(
    listId: string,
    id: string,
    updates: { text?: string; done?: boolean }
  ): Promise<TodoItem> {
    const res = await this.request<{ item: TodoItem }>(
      `/api/todos/lists/${encodeURIComponent(listId)}/items/${encodeURIComponent(id)}`,
      { method: 'PATCH', body: JSON.stringify(updates) }
    );
    return res.item;
  }

  async deleteTodo(listId: string, id: string): Promise<{ success: boolean }> {
    return this.request(
      `/api/todos/lists/${encodeURIComponent(listId)}/items/${encodeURIComponent(id)}`,
      { method: 'DELETE' }
    );
  }

  /** Replace one list's items; used for reordering. */
  async replaceTodos(
    listId: string,
    items: Pick<TodoItem, 'id' | 'text' | 'done'>[]
  ): Promise<TodoItem[]> {
    const res = await this.request<{ items: TodoItem[] }>(
      `/api/todos/lists/${encodeURIComponent(listId)}/items`,
      {
        method: 'PUT',
        body: JSON.stringify({ items: items.map(({ id, text, done }) => ({ id, text, done })) }),
      }
    );
    return res.items ?? [];
  }

  // ============================================================
  // BIRTHDAYS (birthdays widget)
  // ============================================================

  async getBirthdays(): Promise<Birthday[]> {
    const res = await this.request<{ items: Birthday[] }>('/api/birthdays');
    return res.items ?? [];
  }

  async addBirthday(input: BirthdayInput): Promise<Birthday> {
    const res = await this.request<{ item: Birthday }>('/api/birthdays', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return res.item;
  }

  async updateBirthday(id: string, updates: Partial<BirthdayInput>): Promise<Birthday> {
    const res = await this.request<{ item: Birthday }>(`/api/birthdays/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(updates),
    });
    return res.item;
  }

  async deleteBirthday(id: string): Promise<{ success: boolean }> {
    return this.request(`/api/birthdays/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  // ============================================================
  // REMINDERS (reminders widget)
  // ============================================================

  async getReminders(): Promise<Reminder[]> {
    const res = await this.request<{ items: Reminder[] }>('/api/reminders');
    return res.items ?? [];
  }

  async addReminder(input: ReminderInput): Promise<Reminder> {
    const res = await this.request<{ item: Reminder }>('/api/reminders', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return res.item;
  }

  async updateReminder(id: string, updates: Partial<ReminderInput>): Promise<Reminder> {
    const res = await this.request<{ item: Reminder }>(`/api/reminders/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(updates),
    });
    return res.item;
  }

  async deleteReminder(id: string): Promise<{ success: boolean }> {
    return this.request(`/api/reminders/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  // ============================================================
  // CHORES (chores widget)
  // ============================================================

  async getChores(): Promise<Chore[]> {
    const res = await this.request<{ items: Chore[] }>('/api/chores');
    return res.items ?? [];
  }

  async getChoresToday(): Promise<ChoresToday> {
    return this.request('/api/chores/today');
  }

  async addChore(input: ChoreInput): Promise<Chore> {
    const res = await this.request<{ item: Chore }>('/api/chores', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return res.item;
  }

  async updateChore(id: string, updates: Partial<ChoreInput>): Promise<Chore> {
    const res = await this.request<{ item: Chore }>(`/api/chores/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(updates),
    });
    return res.item;
  }

  async deleteChore(id: string): Promise<{ success: boolean }> {
    return this.request(`/api/chores/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  /**
   * Tick (or untick) one occurrence; `date` is ChoresToday.today. Returns the
   * mirror's current date key (absent from older mirrors) so a caller can
   * tell its list is from a day that has ended.
   */
  async setChoreDone(id: string, date: string, done: boolean): Promise<{ today?: string }> {
    const res = await this.request<{ item: Chore; today?: string }>(
      `/api/chores/${encodeURIComponent(id)}/done`,
      { method: 'PUT', body: JSON.stringify({ date, done }) }
    );
    return { today: typeof res?.today === 'string' ? res.today : undefined };
  }

  // ============================================================
  // MEAL PLAN (meal-plan widget)
  // ============================================================

  /**
   * `days` consecutive days starting at `from` ('YYYY-MM-DD'). Without `from`
   * the mirror starts at its own today (its timezone, not the phone's) and
   * returns that date as `from`. Missing meals come back as ''.
   */
  async getMeals(options: { from?: string; days?: number } = {}): Promise<{
    from: string;
    days: MealDay[];
  }> {
    // Built by hand: React Native's URLSearchParams lacks set().
    const from = options.from ? `&from=${encodeURIComponent(options.from)}` : '';
    const res = await this.request<{
      from: string;
      days: (Partial<Record<MealSlot, string | null>> & { date: string })[];
    }>(`/api/meals?days=${options.days ?? 7}${from}`);
    return {
      from: res.from,
      days: (res.days ?? []).map((d) => ({
        date: d.date,
        breakfast: d.breakfast ?? '',
        lunch: d.lunch ?? '',
        dinner: d.dinner ?? '',
      })),
    };
  }

  /** Set any of a day's meals; an empty string clears that meal. */
  async setMeals(date: string, meals: Partial<Record<MealSlot, string>>): Promise<void> {
    await this.request(`/api/meals/${encodeURIComponent(date)}`, {
      method: 'PUT',
      body: JSON.stringify(meals),
    });
  }

  // ============================================================
  // PHOTOS (photo-frame widget)
  // ============================================================

  async getPhotos(): Promise<MirrorPhoto[]> {
    const res = await this.request<{ photos: MirrorPhoto[] }>('/api/photos');
    return res.photos ?? [];
  }

  /** Absolute URL for a photo's image bytes; load it with photoSource(). */
  photoFileUrl(photo: MirrorPhoto): string {
    return /^https?:\/\//.test(photo.url) ? photo.url : `${this.baseUrl}${photo.url}`;
  }

  /** <Image source> for a photo, with this phone's pairing token. */
  photoSource(photo: MirrorPhoto): { uri: string; headers: Record<string, string> } {
    return { uri: this.photoFileUrl(photo), headers: this.authHeaders() };
  }

  async uploadPhoto(uri: string): Promise<MirrorPhoto> {
    const form = new FormData();
    // Expo replaces the global fetch with expo/fetch, whose FormData only takes
    // strings, Blobs and objects with bytes(): React Native's { uri, name, type }
    // descriptor throws "Unsupported FormDataPart implementation". expo-file-system's
    // File reads the bytes from disk and its name (e.g. <id>.jpg) is the part's
    // filename, which multer needs to treat it as a file. The mirror checks the
    // type from the bytes.
    form.append('photo', new FsFile(uri) as unknown as Blob);
    // Uploads over a home Wi-Fi link can take far longer than a JSON call.
    const res = await this.request<{ photo: MirrorPhoto }>(
      '/api/photos',
      { method: 'POST', body: form },
      60000
    );
    return res.photo;
  }

  async deletePhoto(id: string): Promise<{ success: boolean }> {
    return this.request(`/api/photos/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  // ============================================================
  // CALENDAR ACCOUNTS
  // Credentials are sent once and stay on the mirror; no response carries
  // a secret, and none of these requests are logged.
  // ============================================================

  async getCalendarProviders(): Promise<CalendarProvider[]> {
    const res = await this.request<{ providers: CalendarProvider[] }>('/api/calendar/providers');
    return res.providers ?? [];
  }

  async getCalendarAccounts(): Promise<CalendarAccount[]> {
    const res = await this.request<{ accounts: CalendarAccount[] }>('/api/calendar/accounts');
    return res.accounts ?? [];
  }

  async updateCalendarAccount(
    id: string,
    updates: CalendarAccountUpdate
  ): Promise<CalendarAccount> {
    const res = await this.request<{ account: CalendarAccount }>(
      `/api/calendar/accounts/${encodeURIComponent(id)}`,
      { method: 'PATCH', body: JSON.stringify(updates) }
    );
    return res.account;
  }

  async deleteCalendarAccount(id: string): Promise<void> {
    await this.request<void>(`/api/calendar/accounts/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  /** Sync now; the mirror also rediscovers the account's calendar list. */
  async syncCalendarAccount(id: string): Promise<CalendarAccount> {
    const res = await this.request<{ account: CalendarAccount }>(
      `/api/calendar/accounts/${encodeURIComponent(id)}/sync`,
      { method: 'POST' },
      30000
    );
    return res.account;
  }

  /** returnUrl is where the bounce page sends code/state: Linking.createURL('oauth/google'). */
  async startGoogleSignIn(returnUrl: string): Promise<{ authUrl: string }> {
    return this.request('/api/calendar/google/start', {
      method: 'POST',
      body: JSON.stringify({ returnUrl }),
    });
  }

  /** Resolves with the new account, or the existing one when that Google account was already connected. */
  async completeGoogleSignIn(code: string, state: string): Promise<CalendarAccount> {
    const res = await this.request<{ account: CalendarAccount }>(
      '/api/calendar/google/complete',
      { method: 'POST', body: JSON.stringify({ code, state }) },
      30000
    );
    return res.account;
  }

  async startMicrosoftSignIn(): Promise<MicrosoftDeviceCode> {
    return this.request('/api/calendar/microsoft/start', { method: 'POST' });
  }

  async getMicrosoftSignInStatus(sessionId: string): Promise<MicrosoftSignInStatus> {
    return this.request(`/api/calendar/microsoft/status/${encodeURIComponent(sessionId)}`);
  }

  /** iCloud (Apple ID + app-specific password) or any other CalDAV server. */
  async addCalDavAccount(credentials: CalDavCredentials): Promise<CalendarAccount> {
    const res = await this.request<{ account: CalendarAccount }>(
      '/api/calendar/caldav',
      { method: 'POST', body: JSON.stringify(credentials) },
      45000
    );
    return res.account;
  }

  // ============================================================
  // AIRLINE SCHEDULE (XLSX)
  // ============================================================

  /** Flight duties in the mirror's current XLSX schedule (0 when none was uploaded). */
  async getFlightScheduleCount(): Promise<number> {
    const res = await this.request<{ flightSchedule?: { eventsLoaded?: number } }>(
      '/api/schedule/status'
    );
    return res.flightSchedule?.eventsLoaded ?? 0;
  }

  /** Flight duties from today through the next `days` days (1..30). */
  async getFlightDuties(days = 30): Promise<FlightDuty[]> {
    const res = await this.request<{ flights: FlightDuty[] }>(`/api/schedule/flights?days=${days}`);
    return res.flights ?? [];
  }

  async getNextFlightDuty(): Promise<FlightDuty | null> {
    const res = await this.request<{ flight: FlightDuty | null }>('/api/schedule/next-flight');
    return res.flight ?? null;
  }

  /**
   * Replace the mirror's flight schedule with an XLSX file (multipart field
   * "schedule", 10 MB max). A file the mirror can't read is a 400 and the
   * current schedule stays.
   */
  async uploadFlightSchedule(uri: string): Promise<ScheduleUploadResult> {
    const form = new FormData();
    // A file on disk, as in uploadPhoto (expo/fetch can't send { uri, name, type }).
    form.append('schedule', new FsFile(uri) as unknown as Blob);
    return this.request<ScheduleUploadResult>(
      '/api/schedule/upload',
      { method: 'POST', body: form },
      60000
    );
  }

  /** Remove the mirror's XLSX flight schedule (calendar accounts are untouched). */
  async clearFlightSchedule(): Promise<void> {
    await this.request('/api/schedule', { method: 'DELETE' });
  }

  /** Subscribe to an iCal/ICS link (webcal:// is accepted). */
  async addCalendarLink(url: string, label?: string): Promise<CalendarAccount> {
    const res = await this.request<{ account: CalendarAccount }>(
      '/api/calendar/ics',
      { method: 'POST', body: JSON.stringify(label ? { url, label } : { url }) },
      30000
    );
    return res.account;
  }
}

export const api = new MirrorAPI();
