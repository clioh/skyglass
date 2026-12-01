/**
 * Voice assistant, stage one: a local grammar. High-precision patterns per
 * action, free, offline and instant. Anything it does not recognise goes to
 * stage two (Claude, voice-interpreter.ts) when an API key is installed.
 *
 * Transcripts come from speech-to-text, so matching works on a normalized
 * form: lower case, no punctuation, "what's"/"whats" → "what is",
 * "to do"/"to-do" → "todo", and the wake word or "please" left off.
 */

import { resolveWidget, WIDGET_NAMES } from './voice-actions.js';

export interface GrammarMatch {
  action: string;
  params: Record<string, unknown>;
}

const CONTRACTIONS: Array<[RegExp, string]> = [
  [/\bwhats\b/g, 'what is'],
  [/\bwhat s\b/g, 'what is'],
  [/\bwhens\b/g, 'when is'],
  [/\bwhos\b/g, 'who is'],
  [/\bhows\b/g, 'how is'],
  [/\bwheres\b/g, 'where is'],
  [/\bthats\b/g, 'that is'],
  [/\bits\b/g, 'it is'],
  [/\bim\b/g, 'i am'],
  [/\bive\b/g, 'i have'],
  [/\bdont\b/g, 'do not'],
  [/\bcant\b/g, 'can not'],
  [/\bcannot\b/g, 'can not'],
  [/\bto dos\b/g, 'todos'],
  [/\bto do\b/g, 'todo'],
  [/\btodo s\b/g, 'todos'],
  [/\bgoodnight\b/g, 'good night'],
  [/\bnevermind\b/g, 'never mind'],
  [/\bsun rise\b/g, 'sunrise'],
  [/\bsun set\b/g, 'sunset'],
  [/\bmet ar\b/g, 'metar'],
  // What the listener's speech model (Whisper tiny.en) writes for "METAR" and "TAF".
  [/\b(?:matter|meter|meta|mediar|me tar)\b/g, 'metar'],
  [/\btaff\b/g, 'taf'],
  // Speech-to-text spellings of the brand.
  [
    /\b(?:spot ?if ?(?:y|i|ie|ai|eye)|spot a fi|spot of fi|spotty ?fi|spotty ?fly|spot fi|spot fy|spotifys)\b/g,
    'spotify',
  ],
  [/\bper cent\b/g, 'percent'],
];

const POLITE_PREFIX =
  /^(?:(?:ok|okay|so|um|uh|hey|hi|please|mirror|hey mirror|can you|could you|would you|will you|would you please|could you please|can you please|i want to|i would like to|i d like to|id like to|tell me|let me know|do you know)\s+)+/;
const POLITE_SUFFIX = /(?:\s+(?:please|thanks|thank you|for me|mirror|now))+$/;

/** Normalized transcript (see the module comment). `wakeWord` is stripped from the start. */
export function normalizeTranscript(text: string, wakeWord = ''): string {
  let s = text
    .toLowerCase()
    .replace(/[’‘`]/g, "'")
    .replace(/(\w)'(\w)/g, '$1$2') // what's → whats, i'd → id
    .replace(/-/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  for (const [re, to] of CONTRACTIONS) s = s.replace(re, to);
  const wake = wakeWord
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (wake && (s === wake || s.startsWith(`${wake} `))) s = s.slice(wake.length).trim();
  for (let i = 0; i < 3; i++) {
    const before = s;
    s = s.replace(POLITE_PREFIX, '').replace(POLITE_SUFFIX, '').trim();
    if (s === before) break;
  }
  return s;
}

// ---------------------------------------------------------------- ICAO codes

const PHONETIC: Record<string, string> = {
  alpha: 'A',
  alfa: 'A',
  bravo: 'B',
  charlie: 'C',
  delta: 'D',
  echo: 'E',
  foxtrot: 'F',
  golf: 'G',
  hotel: 'H',
  india: 'I',
  juliet: 'J',
  juliett: 'J',
  kilo: 'K',
  lima: 'L',
  mike: 'M',
  november: 'N',
  oscar: 'O',
  papa: 'P',
  quebec: 'Q',
  romeo: 'R',
  sierra: 'S',
  tango: 'T',
  uniform: 'U',
  victor: 'V',
  whiskey: 'W',
  whisky: 'W',
  xray: 'X',
  yankee: 'Y',
  zulu: 'Z',
};

/** "kjfk", "k j f k", "kilo juliet foxtrot kilo" → "KJFK"; anything else null. */
export function parseIcao(spoken: string): string | null {
  const s = spoken.replace(/\bx ray\b/g, 'xray').trim();
  if (/^[a-z]{4}$/.test(s)) return s.toUpperCase();
  const tokens = s.split(' ');
  if (tokens.length !== 4) return null;
  const letters = tokens.map((t) =>
    t.length === 1 && /[a-z]/.test(t) ? t.toUpperCase() : PHONETIC[t]
  );
  return letters.every(Boolean) ? letters.join('') : null;
}

// ---------------------------------------------------------------- patterns

export interface GrammarContext {
  wakeWord?: string;
}

type Rule = (s: string) => GrammarMatch | null;

const m = (action: string, params: Record<string, unknown> = {}): GrammarMatch => ({
  action,
  params,
});

const NUMBER_WORDS: Record<string, number> = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
  thirty: 30,
  forty: 40,
  fourty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
};

/** "fifty", "fifty five", "one hundred", "a hundred", "75" → number; null otherwise. */
export function parseNumber(spoken: string): number | null {
  const s = spoken.trim().replace(/-/g, ' ');
  if (/^\d{1,3}$/.test(s)) return Number(s);
  if (/^(?:one|a) hundred$/.test(s)) return 100;
  const words = s.split(/\s+/);
  if (words.length === 1 && words[0] in NUMBER_WORDS) return NUMBER_WORDS[words[0]];
  if (words.length === 2 && NUMBER_WORDS[words[0]] >= 20 && NUMBER_WORDS[words[0]] % 10 === 0) {
    const unit = NUMBER_WORDS[words[1]];
    if (unit !== undefined && unit >= 1 && unit <= 9) return NUMBER_WORDS[words[0]] + unit;
  }
  return null;
}

const MUSIC = '(?:the )?(?:music|song|songs|track|spotify|playback|tunes|it|this)';

const day = (s: string): 'today' | 'tomorrow' => (/\btomorrow\b/.test(s) ? 'tomorrow' : 'today');

/** A list phrase from "my shopping list", "the todo list", "groceries" → name, null for the default. */
function listName(raw: string | undefined): string | null {
  if (!raw) return null;
  const s = raw
    .replace(/^(?:the|my|our)\s+/, '')
    .replace(/\s+lists?$/, '')
    .trim();
  if (!s || /^(?:todo|todos|tasks?|list)$/.test(s)) return null;
  return s;
}

const SHOW =
  /^(?:show|open|display|bring up|pull up|put up|go to|show me|let me see|zoom in on|enlarge)\s+(?:me\s+)?(.+?)(?:\s+(?:large|big|bigger|full ?screen|on the mirror|on screen))?$/;

const RULES: Rule[] = [
  // ---- music (before everything else: "next", "stop", "play" are short)
  (s) => {
    if (
      new RegExp(
        `^(?:pause|stop|mute|hold|pause ${MUSIC}|stop ${MUSIC}|stop playing|stop the playback|turn off ${MUSIC}|shut ${MUSIC} off|quiet)$`
      ).test(s)
    ) {
      return m('music_pause');
    }
    if (
      new RegExp(
        `^(?:next|skip|next (?:song|track|one)|skip (?:this |the |that )?(?:song|track|one|it|this|that)|play (?:the )?next(?: song| track| one)?|skip ahead)$`
      ).test(s)
    ) {
      return m('music_next');
    }
    if (
      /^(?:previous|previous (?:song|track|one)|last (?:song|track)|play (?:the )?(?:previous|last)(?: song| track| one)?|go back a (?:song|track)|back a (?:song|track)|replay (?:that|this)(?: song| track)?|play that again)$/.test(
        s
      )
    ) {
      return m('music_previous');
    }
    return null;
  },
  (s) => {
    const up = new RegExp(
      `^(?:louder|a bit louder|little louder|(?:turn|crank) (?:it |${MUSIC} |the volume )?up(?: ${MUSIC}| the volume)?(?: a (?:bit|little))?|volume up|raise the volume|increase the volume|more volume|pump it up)$`
    );
    const down = new RegExp(
      `^(?:quieter|softer|a bit quieter|little quieter|turn (?:it |${MUSIC} |the volume )?down(?: ${MUSIC}| the volume)?(?: a (?:bit|little))?|volume down|lower the volume|decrease the volume|less volume|not so loud)$`
    );
    if (up.test(s)) return m('music_volume', { change: 'up', level: null });
    if (down.test(s)) return m('music_volume', { change: 'down', level: null });
    const set =
      /^(?:(?:set |turn |change )?(?:the )?volume (?:to |at )?|(?:set|turn) (?:it|the music) to )(.+?)(?: percent)?$/.exec(
        s
      ) ?? /^(.+?) percent(?: volume)?$/.exec(s);
    if (set) {
      const level = parseNumber(set[1]);
      if (level !== null && level <= 100) return m('music_volume', { change: 'set', level });
    }
    return null;
  },
  (s) => {
    if (
      new RegExp(
        `^(?:play|resume|unpause|continue|start|keep playing|play ${MUSIC}|resume ${MUSIC}|start ${MUSIC}|continue ${MUSIC}|play some music|put (?:some )?music on|put on (?:some )?music|turn on ${MUSIC}|music|spotify|play music on spotify|play something(?: on spotify)?)$`
      ).test(s)
    ) {
      return m('music_play', { request: null });
    }
    const named = /^play (.+?)(?: on spotify)?$/.exec(s);
    return named ? m('music_play', { request: named[1] }) : null;
  },

  // ---- mirror control
  (s) =>
    /^(?:never mind|go back|cancel|close(?: it| that| this)?|dismiss(?: it| that)?|hide(?: it| that| this)?|that is all|thats all|forget it|back|done|ok thanks|okay thanks|thank you|thanks)$/.test(
      s
    )
      ? m('dismiss')
      : null,
  (s) =>
    /^(?:go to sleep|sleep|good night|turn (?:yourself |the (?:screen|display|mirror) )?off|turn off(?: the (?:screen|display|mirror))?|(?:screen|display) off|lights out|go dark)$/.test(
      s
    )
      ? m('display_sleep')
      : null,
  (s) =>
    /^(?:help|what can (?:you|i) (?:do|say|ask)(?: you)?|what do you do|what are (?:the |your )?commands|how do(?:es)? (?:this|it|you) work)$/.test(
      s
    )
      ? m('help')
      : null,
  (s) => {
    const r =
      /^(?:switch|change|go|set|swap)(?: my)?(?: layout)?\s+to\s+(?:the |my )?(.+?)(?:\s+layout)?$/.exec(
        s
      ) ?? /^(?:use|load|show)\s+(?:the |my )?(.+?)\s+layout$/.exec(s);
    if (!r) return null;
    // "switch to the radar": a widget, unless they said "layout".
    const widget = /\blayout$/.test(s) ? null : resolveWidget(r[1]);
    return widget ? m('show_widget', { widget }) : m('switch_layout', { name: r[1] });
  },
  (s) => {
    const r = SHOW.exec(s);
    if (!r) return null;
    const widget = resolveWidget(r[1]);
    return widget ? m('show_widget', { widget }) : null;
  },

  // ---- to-do lists
  (s) => {
    const r =
      /^(?:add|put|write down|stick)\s+(.+?)\s+(?:to|on|onto|in)\s+(?:the |my |our )?(.+?)(?:\s+lists?)?$/.exec(
        s
      );
    if (r) return m('todo_add', { text: r[1], list: listName(r[2]) });
    const bare = /^add\s+(.+?)$/.exec(s);
    return bare && !/\bto$/.test(bare[1]) ? m('todo_add', { text: bare[1], list: null }) : null;
  },
  (s) => {
    const r =
      /^(?:mark|check off|tick off|cross off|complete|finish|finished|done with|i finished|i have finished|i did|i have done|i completed|i have completed)\s+(?:the\s+)?(.+?)(?:\s+(?:as\s+)?(?:done|complete|completed|finished|off))?(?:\s+(?:on|from|in)\s+(?:the |my )?(.+?)(?:\s+lists?)?)?$/.exec(
        s
      );
    if (r && r[1] && !/^(?:my |the )?(?:todo|list)/.test(r[1])) {
      return m('todo_done', { text: r[1], list: listName(r[2]) });
    }
    const isDone = /^(.+?)\s+is\s+(?:done|finished|complete|completed)$/.exec(s);
    return isDone ? m('todo_done', { text: isDone[1].replace(/^the\s+/, ''), list: null }) : null;
  },
  (s) => {
    const r =
      /^(?:what is on|read(?: me)?|what are(?: the)? items on|what is in|list|go through)\s+(?:the |my |our )?(.+?)\s+lists?$/.exec(
        s
      ) ?? /^(?:read|list)(?: me)?\s+(?:the |my )?(todos|todo|tasks)$/.exec(s);
    if (r) return m('todo_read', { list: listName(r[1]) });
    return /^(?:what is on my todo|what do i (?:have|need) todo|what do i have to do today|what are my (?:todos|tasks)|my todos|todos|todo list)$/.test(
      s
    )
      ? m('todo_read', { list: null })
      : null;
  },

  // ---- chores, reminders, music
  (s) => (/\bchores?\b/.test(s) ? m('chores_today') : null),
  (s) =>
    /\breminders?\b/.test(s) && !/^(?:remind|set|add|create|make|new|delete|remove)\b/.test(s)
      ? m('reminders_today')
      : null,
  (s) =>
    /^(?:what is (?:playing|this song|that song|this|on the speaker)|what song is (?:this|that|playing)|who is (?:singing|this|playing)|what am i listening to|name this song)$/.test(
      s
    )
      ? m('now_playing')
      : null,

  // ---- time, date, sun
  (s) =>
    /^(?:what time is it|what is the time|time|the time|current time|what time is it now|do you have the time)$/.test(
      s
    )
      ? m('time_now')
      : null,
  (s) =>
    /^(?:what is (?:the date|today s date|todays date|the date today)|what day is (?:it|today)|what is today|date|today s date|todays date|what day of the week is it)$/.test(
      s
    )
      ? m('date_today')
      : null,
  (s) => {
    const rise = /\b(?:sunrise|sun (?:come|comes) up|sun rises?|get light|gets light)\b/.test(s);
    const set =
      /\b(?:sunset|sun (?:go|goes) down|sun sets?|get dark|gets dark|daylight left)\b/.test(s);
    if (!rise && !set) return null;
    return m('sun_times', { event: rise && set ? 'both' : rise ? 'sunrise' : 'sunset' });
  },

  // ---- calendar
  (s) =>
    /\b(?:next (?:event|meeting|appointment|flight|trip|duty)|what is next|when is my next|what do i have next|whats next)\b/.test(
      s
    )
      ? m('next_event')
      : null,
  (s) =>
    /^(?:what is on (?:my |the )?(?:calendar|schedule|agenda)?\s*(?:for\s+)?(?:today|tomorrow)?|what do i have (?:on |going on )?(?:today|tomorrow|planned today|planned tomorrow)|(?:my |the )?(?:schedule|agenda|calendar)(?: for)?(?: today| tomorrow)?|what is happening (?:today|tomorrow)|what is planned (?:for )?(?:today|tomorrow)|am i (?:busy|free) (?:today|tomorrow)|what is my day (?:like|look like)|what does my day look like|read (?:me )?my (?:calendar|schedule|agenda))$/.test(
      s
    ) && !/^what is on$/.test(s)
      ? m('agenda', { day: day(s) })
      : null,

  // ---- aviation weather
  (s) => {
    const at = /\b(?:metar|weather|conditions)\s+(?:at|for)\s+(.+)$/.exec(s);
    if (at) {
      const icao = parseIcao(at[1].replace(/^the\s+/, ''));
      if (icao) return m('airport_weather', { airport: icao });
    }
    return /\b(?:metar|flight (?:rules|category|conditions)|is it (?:vfr|ifr|v f r|i f r)|airport (?:weather|conditions)|field (?:weather|conditions)|conditions at the (?:airport|field)|weather at the (?:airport|field)|altimeter|ceiling|visibility|current conditions|can i fly|is it flyable|good day to fly)\b/.test(
      s
    )
      ? m('airport_weather', { airport: null })
      : null;
  },

  // ---- general weather
  (s) =>
    /\b(?:forecast|tomorrow|going to rain|will it (?:rain|snow)|chance of rain|need an umbrella|high today|low tonight|later today)\b/.test(
      s
    ) && /\b(?:weather|forecast|rain|snow|umbrella|high|low|hot|cold|warm|tomorrow)\b/.test(s)
      ? m('weather_forecast', { day: day(s) })
      : null,
  (s) =>
    /\b(?:weather|temperature|how (?:hot|cold|warm) is it|is it (?:hot|cold|warm|raining|snowing)|outside)\b/.test(
      s
    )
      ? m('weather_now')
      : null,
];

/** The first rule that matches the normalized transcript, or null. */
export function matchGrammar(transcript: string, ctx: GrammarContext = {}): GrammarMatch | null {
  const s = normalizeTranscript(transcript, ctx.wakeWord);
  if (!s) return null;
  for (const rule of RULES) {
    const hit = rule(s);
    if (hit) return hit;
  }
  return null;
}

/** Spoken widget names, for docs and help. */
export const SPOKEN_WIDGETS = WIDGET_NAMES;
