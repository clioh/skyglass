/**
 * Voice assistant phrasing: everything a reply says goes through these
 * helpers, so replies are written for the ear. A text-to-speech engine reads
 * "270@12KT" or "A2992" badly; these spell numbers out ("two seven zero at
 * one two knots", "three thousand five hundred feet") and never use symbols
 * or unit abbreviations.
 */

const ONES = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
  'thirteen',
  'fourteen',
  'fifteen',
  'sixteen',
  'seventeen',
  'eighteen',
  'nineteen',
];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

function under1000(n: number): string {
  const parts: string[] = [];
  const hundreds = Math.floor(n / 100);
  const rest = n % 100;
  if (hundreds > 0) parts.push(`${ONES[hundreds]} hundred`);
  if (rest > 0 || parts.length === 0) {
    if (rest < 20) parts.push(ONES[rest]);
    else
      parts.push(
        rest % 10 === 0 ? TENS[rest / 10] : `${TENS[Math.floor(rest / 10)]} ${ONES[rest % 10]}`
      );
  }
  return parts.join(' ');
}

/** An integer in words: 3500 → "three thousand five hundred", -4 → "minus four". */
export function sayNumber(value: number): string {
  if (!Number.isFinite(value)) return 'unknown';
  const n = Math.round(value);
  if (n < 0) return `minus ${sayNumber(-n)}`;
  if (n >= 1_000_000) return String(n);
  const thousands = Math.floor(n / 1000);
  const rest = n % 1000;
  if (thousands === 0) return under1000(rest);
  return rest === 0
    ? `${under1000(thousands)} thousand`
    : `${under1000(thousands)} thousand ${under1000(rest)}`;
}

const DIGIT_WORDS = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'niner',
];

/** Digits one by one, aviation style: "270" → "two seven zero", "29.92" → "two niner niner two". */
export function sayDigits(digits: string): string {
  return digits
    .replace(/\D/g, '')
    .split('')
    .map((d) => DIGIT_WORDS[Number(d)])
    .join(' ');
}

const ORDINAL_ONES: Record<string, string> = {
  one: 'first',
  two: 'second',
  three: 'third',
  five: 'fifth',
  eight: 'eighth',
  nine: 'ninth',
  twelve: 'twelfth',
};

/** 1 → "first", 22 → "twenty second", 30 → "thirtieth". */
export function sayOrdinal(n: number): string {
  const words = sayNumber(n).split(' ');
  const last = words.pop() ?? '';
  let ord: string;
  if (ORDINAL_ONES[last]) ord = ORDINAL_ONES[last];
  else if (last.endsWith('y')) ord = `${last.slice(0, -1)}ieth`;
  else ord = `${last}th`;
  return [...words, ord].join(' ');
}

/** "a", "a and b", "a, b and c". */
export function sayList(items: string[]): string {
  const xs = items.filter(Boolean);
  if (xs.length <= 1) return xs[0] ?? '';
  return `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`;
}

/** "1 item" / "3 items" in words. */
export function sayCount(n: number, singular: string, plural = `${singular}s`): string {
  return `${sayNumber(n)} ${n === 1 ? singular : plural}`;
}

/**
 * Text that came from the user's own data (to-do items, event titles) made
 * safe to speak: symbols a TTS engine reads oddly become words or go, and it
 * is kept short.
 */
export function speakable(text: string, max = 120): string {
  const cleaned = text
    .replace(/&/g, ' and ')
    .replace(/\+/g, ' plus ')
    .replace(/@/g, ' at ')
    .replace(/%/g, ' percent ')
    .replace(/#/g, ' number ')
    .replace(/[^\p{L}\p{N}\s'.,:;!?-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= max) return cleaned;
  const cut = cleaned.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return (space > max / 2 ? cut.slice(0, space) : cut).trim();
}

// ---------------------------------------------------------------- aviation

/** Flight category spoken: VFR → "V F R", MVFR → "marginal V F R". */
export function sayFlightRules(rules: string): string {
  switch (rules) {
    case 'VFR':
      return 'V F R';
    case 'MVFR':
      return 'marginal V F R';
    case 'IFR':
      return 'I F R';
    case 'LIFR':
      return 'low I F R';
    default:
      return 'unknown';
  }
}

/** METAR wind: "calm", "variable at five knots", "two seven zero at one two knots, gusting two zero". */
export function sayWind(
  wind: { direction: number | null; speed: number; gust: number | null } | null
): string {
  if (!wind) return 'wind not reported';
  if (wind.speed === 0 && (wind.direction === 0 || wind.direction === null)) return 'wind calm';
  const dir =
    wind.direction === null ? 'variable' : sayDigits(String(wind.direction).padStart(3, '0'));
  const speed = `${sayDigits(String(wind.speed))} ${wind.speed === 1 ? 'knot' : 'knots'}`;
  const gust = wind.gust ? `, gusting ${sayDigits(String(wind.gust))}` : '';
  return `wind ${dir} at ${speed}${gust}`;
}

/** Statute miles: "ten miles or more", "three miles", "one half mile", "one and a half miles". */
export function sayVisibility(miles: number | null): string {
  if (miles === null) return 'visibility not reported';
  if (miles >= 10) return 'visibility ten miles or more';
  const whole = Math.floor(miles);
  const frac = miles - whole;
  const fracWords =
    Math.abs(frac - 0.25) < 0.01
      ? 'a quarter'
      : Math.abs(frac - 0.5) < 0.01
        ? 'a half'
        : Math.abs(frac - 0.75) < 0.01
          ? 'three quarters'
          : null;
  if (whole === 0 && fracWords) {
    return `visibility ${fracWords === 'a half' ? 'one half' : fracWords} of a mile`;
  }
  if (fracWords) return `visibility ${sayNumber(whole)} and ${fracWords} miles`;
  const rounded = Math.round(miles);
  return `visibility ${sayNumber(rounded)} ${rounded === 1 ? 'mile' : 'miles'}`;
}

const COVERAGE_WORDS: Record<string, string> = {
  BKN: 'broken',
  OVC: 'overcast',
  VV: 'vertical visibility',
};

/** "ceiling broken at three thousand five hundred feet", or "no ceiling". */
export function sayCeiling(
  ceiling: number | null,
  clouds: Array<{ coverage: string; altitude: number | null }> = []
): string {
  if (ceiling === null) return 'no ceiling';
  const layer = clouds.find((c) => c.altitude === ceiling && COVERAGE_WORDS[c.coverage]);
  const kind = layer ? `${COVERAGE_WORDS[layer.coverage]} at ` : '';
  return `ceiling ${kind}${sayNumber(ceiling)} feet`;
}

/** 29.92 → "altimeter two niner niner two". */
export function sayAltimeter(inHg: number | null): string {
  if (inHg === null) return 'altimeter not reported';
  return `altimeter ${sayDigits(inHg.toFixed(2))}`;
}

/** Celsius: "temperature one five, dew point minus two, Celsius" style, in plain words. */
export function sayTempDew(temp: number | null, dew: number | null): string {
  if (temp === null) return 'temperature not reported';
  const t = `temperature ${sayNumber(temp)}`;
  const d = dew === null ? '' : `, dew point ${sayNumber(dew)}`;
  return `${t}${d} degrees Celsius`;
}

/**
 * The observation time of a METAR (`DDHHMM`, UTC) as epoch ms: the latest
 * such time not after `now` (handles month rollover). Null when unparseable.
 */
export function metarObservedAt(observationTime: string, now: number): number | null {
  const m = /^(\d{2})(\d{2})(\d{2})Z?$/i.exec(observationTime.trim());
  if (!m) return null;
  const [day, hour, minute] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (day < 1 || day > 31 || hour > 23 || minute > 59) return null;
  const n = new Date(now);
  for (let back = 0; back < 2; back++) {
    const t = Date.UTC(n.getUTCFullYear(), n.getUTCMonth() - back, day, hour, minute);
    if (new Date(t).getUTCDate() === day && t <= now + 5 * 60_000) return t;
  }
  return null;
}

/** "observed just now", "observed twelve minutes ago", "observed two hours ago". */
export function sayAge(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 2) return 'observed just now';
  if (minutes < 90) return `observed ${sayNumber(minutes)} minutes ago`;
  const hours = Math.round(minutes / 60);
  return `observed ${sayCount(hours, 'hour')} ago`;
}

// ---------------------------------------------------------------- time and date

function wall(ts: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
  }).formatToParts(new Date(ts));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return {
    weekday: get('weekday'),
    month: get('month'),
    day: Number(get('day')),
    hour: Number(get('hour')) % 24,
    minute: Number(get('minute')),
  };
}

/** Clock time in words: "seven forty five in the morning", "noon", "six o'clock in the evening". */
export function sayClockTime(ts: number, timeZone: string): string {
  const { hour, minute } = wall(ts, timeZone);
  if (minute === 0 && hour === 12) return 'noon';
  if (minute === 0 && hour === 0) return 'midnight';
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  const mins =
    minute === 0 ? "o'clock" : minute < 10 ? `oh ${sayNumber(minute)}` : sayNumber(minute);
  const period = hour < 12 ? 'in the morning' : hour < 17 ? 'in the afternoon' : 'in the evening';
  return `${sayNumber(h12)} ${mins} ${period}`;
}

/** "Sunday, November fifteenth". */
export function sayDate(ts: number, timeZone: string): string {
  const { weekday, month, day } = wall(ts, timeZone);
  return `${weekday}, ${month} ${sayOrdinal(day)}`;
}

/** Weekday name of `ts` in `timeZone`. */
export function sayWeekday(ts: number, timeZone: string): string {
  return wall(ts, timeZone).weekday;
}

// ---------------------------------------------------------------- weather

/** "fifty two degrees". */
export function sayDegrees(value: number): string {
  const n = Math.round(value);
  return `${sayNumber(n)} ${Math.abs(n) === 1 ? 'degree' : 'degrees'}`;
}

/** Wind speed with its unit spelled out. */
export function saySpeed(value: number, units: 'imperial' | 'metric'): string {
  const n = Math.round(value);
  return `${sayNumber(n)} ${units === 'imperial' ? 'miles' : 'kilometers'} per hour`;
}
