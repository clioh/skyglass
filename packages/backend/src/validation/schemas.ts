/**
 * Request Validation Schemas
 *
 * Zod schemas for validating all POST/PUT/PATCH request bodies.
 */

import { z } from 'zod';

// ============= Common Schemas =============

/**
 * Module position schema.
 */
const modulePositionSchema = z.object({
  x: z.number().int().min(0).max(11),
  y: z.number().int().min(0),
});

/**
 * Module size enum.
 */
const moduleSizeSchema = z.enum(['small', 'medium', 'large', 'wide', 'tall', 'full']);

/**
 * Module instance schema.
 */
const moduleInstanceSchema = z.object({
  instanceId: z.string().min(1).max(100),
  moduleId: z.string().min(1).max(100),
  position: modulePositionSchema,
  size: moduleSizeSchema,
  config: z.record(z.string(), z.unknown()).default({}),
});

// ============= Presence Schemas =============

/**
 * Presence update schema (from Python detector).
 */
export const presenceSchema = z.object({
  present: z.boolean(),
  confidence: z.number().min(0).max(1).optional(),
  state: z.string().max(50).optional(),
  // The detector sends null for both once nobody is recognized (absent, or
  // an unknown face), so null must pass or the mirror never hears "absent".
  userId: z.string().max(100).nullable().optional(),
  userName: z.string().max(100).nullable().optional(),
});

export type PresenceInput = z.infer<typeof presenceSchema>;

// ============= User Schemas =============

/**
 * Create/update user schema.
 */
export const createUserSchema = z.object({
  id: z.string().min(1).max(100),
  name: z.string().min(1).max(100),
  preferences: z.record(z.string(), z.unknown()).optional(),
  /** Someone else, added from this phone to be invited (routes/users.ts). */
  invited: z.boolean().optional(),
});

export type CreateUserInput = z.infer<typeof createUserSchema>;

/**
 * User layout modules update schema.
 */
export const userLayoutModulesSchema = z.object({
  modules: z.array(z.record(z.string(), z.unknown())),
  /** Editor shelf (PUT /api/users/:id/layout only); omitted leaves it as is. */
  shelf: z.array(z.record(z.string(), z.unknown())).optional(),
});

export type UserLayoutModulesInput = z.infer<typeof userLayoutModulesSchema>;

/**
 * Create user layout schema.
 */
export const createUserLayoutSchema = z.object({
  name: z.string().min(1).max(100),
  modules: z.array(z.record(z.string(), z.unknown())).optional(),
});

export type CreateUserLayoutInput = z.infer<typeof createUserLayoutSchema>;

// ============= Layout Schemas =============

/**
 * Full layout schema.
 */
export const layoutSchema = z.object({
  id: z.string().max(100).optional(),
  name: z.string().max(100).optional(),
  modules: z.array(moduleInstanceSchema),
  /** Editor shelf: kept with the layout, never drawn on the mirror. */
  shelf: z.array(moduleInstanceSchema).optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});

export type LayoutInput = z.infer<typeof layoutSchema>;

// ============= Setup Schemas =============

/**
 * POST /api/setup/airport body (mobile app sends `{ icao }`).
 */
export const setupAirportSchema = z.object({
  icao: z
    .string()
    .length(4)
    .regex(/^[A-Z]{4}$/i, 'Must be a valid 4-letter ICAO code')
    .transform((v) => v.toUpperCase()),
});

/**
 * POST /api/setup/location body (mobile app sends `{ latitude, longitude, timezone }`).
 */
export const setupLocationSchema = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  timezone: z.string().min(1).max(100).optional(),
});

/**
 * POST /api/setup/orientation body. The legacy value `portrait` is accepted
 * as portrait-cw.
 */
export const setupOrientationSchema = z.object({
  orientation: z
    .enum(['landscape', 'portrait-cw', 'portrait-ccw', 'portrait'])
    .transform((v) => (v === 'portrait' ? 'portrait-cw' : v)),
  preview: z.boolean().optional(),
});

/**
 * POST /api/setup/camera-rotation body: `auto` follows display.orientation,
 * otherwise degrees clockwise (packages/presence/rotation.py).
 */
export const setupCameraRotationSchema = z.object({
  rotation: z.union([
    z.literal('auto'),
    z.literal(0),
    z.literal(90),
    z.literal(180),
    z.literal(270),
  ]),
});

/**
 * POST /api/wifi/connect body.
 */
export const wifiConnectSchema = z.object({
  ssid: z.string().min(1).max(32),
  password: z.string().max(63).optional().default(''),
});

// ============= Gesture Schemas =============

/**
 * Gesture event schema.
 */
export const gestureSchema = z.object({
  gesture: z.enum(['swipe_left', 'swipe_right', 'wave']),
  confidence: z.number().min(0).max(1).optional(),
});

export type GestureInput = z.infer<typeof gestureSchema>;

// ============= Registration Schemas =============

/**
 * Start registration schema.
 */
export const registrationStartSchema = z.object({
  userName: z.string().max(100).optional(),
  // The app's user profile id. The presence server stores the captured face
  // under face_data/users/<userId>/ so the app can list and delete it.
  userId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
});

export type RegistrationStartInput = z.infer<typeof registrationStartSchema>;

/**
 * Registration progress schema.
 */
export const registrationProgressSchema = z.object({
  samplesCollected: z.number().int().min(0).optional(),
  samplesNeeded: z.number().int().min(1).optional(),
});

export type RegistrationProgressInput = z.infer<typeof registrationProgressSchema>;

/**
 * Live capture guidance from the presence server (hands-free capture). Sent
 * only when the reason changes; holdMs is the steadiness time left for 'hold'.
 */
export const REGISTRATION_GUIDANCE_REASONS = [
  'no_face',
  'multiple',
  'too_far',
  'off_centre',
  'turn_more',
  'other_way',
  'hold',
  'cooldown',
] as const;

export const registrationGuidanceSchema = z.object({
  reason: z.enum(REGISTRATION_GUIDANCE_REASONS),
  holdMs: z.number().min(0).max(10000),
});

export type RegistrationGuidanceInput = z.infer<typeof registrationGuidanceSchema>;

// ============= Update Config Schema =============

/**
 * Update config schema.
 */
export const updateConfigSchema = z.object({
  autoUpdate: z.boolean().optional(),
  autoDownload: z.boolean().optional(),
  checkInterval: z.number().int().min(1).max(168).optional(), // 1-168 hours (1 week)
  // No notifyOnly: older phones still send it; zod drops unknown keys.
  // No githubRepo: the release source comes only from GITHUB_REPO on the
  // device. Letting a paired phone change it would let it install any code.
});

export type UpdateConfigInput = z.infer<typeof updateConfigSchema>;

/**
 * Display hold: keep the mirror awake while the app edits or previews a layout.
 */
export const displayHoldSchema = z.object({
  seconds: z.number().int().min(5).max(600).optional(),
});

// ============= Widget data schemas (query + body) =============

/** Express gives repeated query keys as arrays; take the first value. */
const firstQueryValue = (v: unknown) => (Array.isArray(v) ? v[0] : v);
const queryString = z.preprocess(firstQueryValue, z.string());
const queryNumber = z.preprocess(firstQueryValue, z.coerce.number());

const latitude = queryNumber.pipe(z.number().min(-90).max(90));
const longitude = queryNumber.pipe(z.number().min(-180).max(180));
const unitsQuery = z.preprocess(
  firstQueryValue,
  z.enum(['imperial', 'metric']).default('imperial')
);

/** Comma-separated list → uppercase, de-duplicated, non-empty tokens. */
const symbolList = (max: number, pattern: RegExp) =>
  queryString
    .transform((s) => [
      ...new Set(
        s
          .split(',')
          .map((t) => t.trim().toUpperCase())
          .filter(Boolean)
      ),
    ])
    .pipe(
      z
        .array(z.string().regex(pattern, 'Invalid symbol'))
        .min(1, 'At least one symbol is required')
        .max(max, `At most ${max} symbols`)
    );

export const newsQuerySchema = z
  .object({
    source: z.preprocess(
      firstQueryValue,
      z
        .enum(['world', 'us', 'business', 'technology', 'sports', 'aviation', 'custom'])
        .default('world')
    ),
    url: queryString.pipe(z.string().trim().max(2048)).optional(),
    limit: z.preprocess(firstQueryValue, z.coerce.number().int().min(1).max(30).default(10)),
  })
  .refine((q) => q.source !== 'custom' || !!q.url, {
    message: 'url is required for custom source',
    path: ['url'],
  });

export const stocksQuerySchema = z.object({
  symbols: symbolList(12, /^[A-Z0-9^][A-Z0-9.^-]{0,14}$/),
});

export const cryptoQuerySchema = z.object({
  coins: symbolList(10, /^[A-Z0-9]{1,10}$/),
  currency: z.preprocess(
    (v) =>
      typeof firstQueryValue(v) === 'string'
        ? (firstQueryValue(v) as string).toUpperCase()
        : firstQueryValue(v),
    z.enum(['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'JPY', 'CHF']).default('USD')
  ),
});

export const weatherCurrentQuerySchema = z.object({
  lat: latitude,
  lon: longitude,
  units: unitsQuery,
});

export const weatherForecastQuerySchema = weatherCurrentQuerySchema.extend({
  days: z.preprocess(firstQueryValue, z.coerce.number().int().min(1).max(16).default(5)),
});

export const weatherHourlyQuerySchema = weatherCurrentQuerySchema.extend({
  hours: z.preprocess(firstQueryValue, z.coerce.number().int().min(1).max(48).default(12)),
});

export const weatherAlertsQuerySchema = z.object({
  lat: latitude,
  lon: longitude,
});

/** GET /api/tides: optional NOAA station id; empty means "nearest". */
export const tidesQuerySchema = z.object({
  lat: latitude,
  lon: longitude,
  units: unitsQuery,
  station: z.preprocess(
    (v) => {
      const f = firstQueryValue(v);
      return typeof f === 'string' && f.trim() === '' ? undefined : f;
    },
    z
      .string()
      .trim()
      .regex(/^[0-9A-Za-z]{5,10}$/, 'Invalid station id')
      .optional()
  ),
});

export const windsAloftQuerySchema = z.object({
  lat: latitude,
  lon: longitude,
  maxAltitude: z.preprocess(
    firstQueryValue,
    z.coerce.number().int().min(3000).max(53000).default(12000)
  ),
});

// ---- To-do lists widget (services/todos.ts) ----
const todoText = z.string().trim().min(1, 'Text is required').max(500);
const todoListName = z.string().trim().min(1, 'Name is required').max(60);

export const createTodoListSchema = z.strictObject({ name: todoListName });
export const updateTodoListSchema = z.strictObject({ name: todoListName });

export const createTodoSchema = z.object({ text: todoText });

export const updateTodoSchema = z
  .object({ text: todoText.optional(), done: z.boolean().optional() })
  .refine((v) => v.text !== undefined || v.done !== undefined, { message: 'Nothing to update' });

export const replaceTodosSchema = z.object({
  items: z
    .array(
      z.object({
        id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'Invalid id'),
        text: todoText,
        done: z.boolean(),
      })
    )
    .max(200),
});
// ---- end to-do lists ----

// Birthdays widget (services/birthdays.ts). The store also checks the day
// against the month and Feb 29 against the birth year.
const birthdayName = z.string().trim().min(1, 'Name is required').max(80);
const birthdayMonth = z.number().int().min(1).max(12);
const birthdayDay = z.number().int().min(1).max(31);
const birthdayYear = z
  .number()
  .int()
  .min(1900)
  .refine((y) => y <= new Date().getUTCFullYear(), { message: 'Year cannot be in the future' });

export const createBirthdaySchema = z.object({
  name: birthdayName,
  month: birthdayMonth,
  day: birthdayDay,
  year: birthdayYear.nullable().optional(),
});

export const updateBirthdaySchema = z
  .object({
    name: birthdayName.optional(),
    month: birthdayMonth.optional(),
    day: birthdayDay.optional(),
    year: birthdayYear.nullable().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Nothing to update' });

export const birthdaysUpcomingQuerySchema = z.object({
  days: z.preprocess(firstQueryValue, z.coerce.number().int().min(1).max(366).default(30)),
});

// Reminders widget (services/reminders.ts). Weekly `anchor` may be omitted;
// the route fills in today's date.
const reminderText = z.string().trim().min(1, 'Text is required').max(200);
const reminderDateKey = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine((s) => {
    const [y, m, d] = s.split('-').map(Number);
    return m >= 1 && m <= 12 && d >= 1 && d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
  }, 'Not a real date');

export const reminderScheduleSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('daily') }),
  z.strictObject({
    type: z.literal('weekly'),
    weekdays: z
      .array(z.number().int().min(0).max(6))
      .min(1, 'Pick at least one day')
      .max(7)
      .refine((d) => new Set(d).size === d.length, 'Weekdays must be distinct')
      .transform((d) => [...d].sort((a, b) => a - b)),
    intervalWeeks: z.number().int().min(1).max(8).default(1),
    anchor: reminderDateKey.optional(),
  }),
  z.strictObject({ type: z.literal('monthly'), day: z.number().int().min(1).max(31) }),
  z
    .strictObject({
      type: z.literal('yearly'),
      month: z.number().int().min(1).max(12),
      day: z.number().int().min(1).max(31),
    })
    // Leap-year month lengths: Feb 29 is allowed (it falls on Feb 28 otherwise), Apr 31 is not.
    .refine((s) => s.day <= new Date(Date.UTC(2024, s.month, 0)).getUTCDate(), {
      message: 'That month is shorter',
      path: ['day'],
    }),
]);

const reminderFields = {
  text: reminderText,
  schedule: reminderScheduleSchema,
  time: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM (24 h)')
    .nullable()
    .optional(),
  leadDays: z.number().int().min(0).max(7).optional(),
};

export const createReminderSchema = z.strictObject(reminderFields);

export const updateReminderSchema = z
  .strictObject({
    ...reminderFields,
    text: reminderText.optional(),
    schedule: reminderScheduleSchema.optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Nothing to update' });

export const upcomingRemindersQuerySchema = z.object({
  days: z.preprocess(firstQueryValue, z.coerce.number().int().min(1).max(60).default(7)),
});

// ---- Chores widget (services/chores.ts) ----
// Schedules reuse reminderScheduleSchema; the route fills in a weekly anchor
// and checks that assigneeId is a mirror user.
const choreText = z.string().trim().min(1, 'Text is required').max(120);
const choreAssignee = z.string().min(1).max(100).nullable();

export const createChoreSchema = z.strictObject({
  text: choreText,
  assigneeId: choreAssignee.optional(),
  schedule: reminderScheduleSchema,
});

export const updateChoreSchema = z
  .strictObject({
    text: choreText.optional(),
    assigneeId: choreAssignee.optional(),
    schedule: reminderScheduleSchema.optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Nothing to update' });

export const choreDoneSchema = z.strictObject({
  date: reminderDateKey,
  done: z.boolean(),
});
// ---- end chores ----

// ---- Meal plan widget (services/meal-plan.ts) ----
// An empty string clears that meal.
const mealText = z.string().trim().max(80);

export const updateMealDaySchema = z
  .strictObject({
    breakfast: mealText.optional(),
    lunch: mealText.optional(),
    dinner: mealText.optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Nothing to update' });

export const mealPlanQuerySchema = z.object({
  from: z.preprocess(
    firstQueryValue,
    z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
      .refine((s) => {
        const [y, m, d] = s.split('-').map(Number);
        return m >= 1 && m <= 12 && d >= 1 && d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
      }, 'Not a real date')
      .optional()
  ),
  days: z.preprocess(firstQueryValue, z.coerce.number().int().min(1).max(14).default(7)),
});
// ---- end meal plan ----

export const tfrQuerySchema = z
  .object({
    refresh: z.preprocess(firstQueryValue, z.string().optional()),
    lat: latitude.optional(),
    lon: longitude.optional(),
    radiusNm: queryNumber.pipe(z.number().positive().max(3000)).optional(),
  })
  .refine((q) => (q.lat === undefined) === (q.lon === undefined), {
    message: 'lat and lon must be given together',
    path: ['lat'],
  })
  .refine((q) => q.radiusNm === undefined || q.lat !== undefined, {
    message: 'radiusNm requires lat and lon',
    path: ['radiusNm'],
  });

// ---- Spotify Connect (services/spotify.ts) ----
/** GET /api/spotify/cover/:id: a Spotify image file id (20 bytes, hex). */
export const spotifyCoverIdSchema = z.string().regex(/^[0-9a-f]{40}$/);

/** PUT /api/spotify/settings: partial; deviceName is sanitised like normalizeSpotifySettings. */
export const spotifySettingsUpdateSchema = z.strictObject({
  enabled: z.boolean().optional(),
  deviceName: z
    .string()
    .transform((v) => v.trim().replace(/^-+/, '').trim())
    .pipe(z.string().min(1).max(64))
    .optional(),
  initialVolume: z.number().int().min(0).max(100).optional(),
  idleScreen: z.boolean().optional(),
  /** '' clears it; anything else must be a Spotify URI or share link (checked by the route). */
  defaultUri: z.string().max(300).optional(),
});
// ---- end spotify ----

// ============= Voice assistant (services/voice.ts) =============

/** POST /api/voice/command (loopback / internal callers only). */
export const voiceCommandSchema = z.strictObject({
  text: z.string().trim().min(1).max(300),
});

/**
 * PUT /api/voice/settings: partial. Wake word: 2-4 words of letters a-z, at
 * least 6 letters, at most 40 characters. When the listener is installed the
 * route also asks it (listener.py --check --wake-word) before saving.
 */
export const voiceSettingsUpdateSchema = z.strictObject({
  enabled: z.boolean().optional(),
  wakeWord: z
    .string()
    .transform((v) => v.trim().toLowerCase().replace(/\s+/g, ' '))
    .pipe(
      z
        .string()
        .max(40)
        // Same rule as packages/voice/wake.py: letters a-z, at least 6 of them
        .regex(/^[a-z]+(?: [a-z]+){1,3}$/, 'Use two to four words, letters a to z only')
        .refine((v) => v.replace(/ /g, '').length >= 6, 'Use at least six letters')
    )
    .optional(),
  requirePresence: z.boolean().optional(),
  speakReplies: z.boolean().optional(),
});

/**
 * PUT /api/voice/api-key. Shape check only. The route answers a generic
 * error itself instead of these issues, so nothing about the key is reflected.
 */
export const voiceApiKeySchema = z.strictObject({
  key: z
    .string()
    .max(512)
    .regex(/^sk-ant-[\x21-\x7e]{16,500}$/),
});

// ============= Calendar Schemas =============
// Messages are shown verbatim by the phone app.

const calendarLabel = z
  .string()
  .trim()
  .min(1, 'Label is required')
  .max(60, 'Label is too long (max 60 characters)');

export const calendarPatchSchema = z.object({
  label: calendarLabel.optional(),
  calendars: z
    .array(
      z.object({
        id: z.string().min(1).max(1024),
        enabled: z.boolean().optional(),
        color: z
          .string()
          .regex(/^#[0-9a-fA-F]{6}$/, 'Color must be #rrggbb')
          .optional(),
      })
    )
    .max(200)
    .optional(),
});

export const googleStartSchema = z.object({
  returnUrl: z
    .string({ error: 'returnUrl is required' })
    .max(2048, 'Invalid return URL')
    .regex(/^(skyglass|exp|exp\+skyglass):\/\//, 'Invalid return URL'),
});

export const googleCompleteSchema = z.object({
  code: z
    .string({ error: 'Missing authorization code' })
    .min(1, 'Missing authorization code')
    .max(4096),
  state: z.string({ error: 'Missing state' }).min(1, 'Missing state').max(4096),
});

export const caldavAccountSchema = z
  .object({
    provider: z.enum(['icloud', 'caldav'], { error: "provider must be 'icloud' or 'caldav'" }),
    serverUrl: z.string().trim().max(2048, 'Server address is too long').optional(),
    username: z
      .string({ error: 'Username is required' })
      .trim()
      .min(1, 'Username is required')
      .max(320),
    password: z.string({ error: 'Password is required' }).min(1, 'Password is required').max(1024),
    label: calendarLabel.optional(),
  })
  .refine((v) => v.provider !== 'caldav' || !!v.serverUrl, {
    message: 'Enter the CalDAV server address',
    path: ['serverUrl'],
  });

export const icsAccountSchema = z.object({
  url: z
    .string({ error: 'Calendar link is required' })
    .trim()
    .min(1, 'Calendar link is required')
    .max(4096, 'Calendar link is too long')
    .regex(
      /^(https?|webcals?):\/\//i,
      'Calendar link must start with https://, http:// or webcal://'
    ),
  label: calendarLabel.optional(),
});
