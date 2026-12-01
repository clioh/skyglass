import { describe, it, expect } from 'vitest';
import { matchGrammar, normalizeTranscript, parseIcao, parseNumber } from './voice-grammar.js';
import { validateParams } from './voice-actions.js';

describe('normalizeTranscript', () => {
  it.each([
    ["What's the weather?", 'what is the weather'],
    ['whats the weather', 'what is the weather'],
    ['Hey mirror, what time is it', 'what time is it'],
    ['Add milk to my To-Do list please', 'add milk to my todo list'],
    ['add milk to my to do list', 'add milk to my todo list'],
    ['Can you please show the radar?', 'show the radar'],
    ['  Never-mind. ', 'never mind'],
    ['Goodnight', 'good night'],
  ])('%j → %j', (input, out) => {
    expect(normalizeTranscript(input, 'hey mirror')).toBe(out);
  });
});

describe('parseIcao', () => {
  it.each([
    ['kjfk', 'KJFK'],
    ['k j f k', 'KJFK'],
    ['kilo juliet foxtrot kilo', 'KJFK'],
    ['kilo bravo oscar sierra', 'KBOS'],
    ['the airport', null],
    ['k j f', null],
  ])('%j → %j', (spoken, icao) => {
    expect(parseIcao(spoken)).toBe(icao);
  });
});

describe('parseNumber', () => {
  it.each([
    ['fifty', 50],
    ['fifty five', 55],
    ['fifty-five', 55],
    ['twenty', 20],
    ['seven', 7],
    ['one hundred', 100],
    ['a hundred', 100],
    ['75', 75],
    ['zero', 0],
    ['loud', null],
    ['five fifty', null],
  ])('%j → %j', (spoken, n) => {
    expect(parseNumber(spoken)).toBe(n);
  });
});

type Row = [string, string, Record<string, unknown>?];

const TABLE: Row[] = [
  // aviation
  ["What's the METAR?", 'airport_weather', { airport: null }],
  ['what are the conditions at the airport', 'airport_weather', { airport: null }],
  ['what is the flight category', 'airport_weather', { airport: null }],
  ['is it VFR', 'airport_weather', { airport: null }],
  ['whats the altimeter', 'airport_weather', { airport: null }],
  ['can I fly today', 'airport_weather', { airport: null }],
  ['weather at kilo bravo oscar sierra', 'airport_weather', { airport: 'KBOS' }],
  ['metar for k l a x', 'airport_weather', { airport: 'KLAX' }],
  // general weather
  ["What's the weather", 'weather_now'],
  ['how cold is it outside', 'weather_now'],
  ['what is the temperature', 'weather_now'],
  ['is it raining', 'weather_now'],
  ["what's the weather tomorrow", 'weather_forecast', { day: 'tomorrow' }],
  ['what is the forecast', 'weather_forecast', { day: 'today' }],
  ['will it rain today', 'weather_forecast', { day: 'today' }],
  ['do I need an umbrella', 'weather_forecast', { day: 'today' }],
  // time / date / sun
  ['What time is it?', 'time_now'],
  ["what's the time", 'time_now'],
  ["what's the date", 'date_today'],
  ['what day is it', 'date_today'],
  ['what is today', 'date_today'],
  ['when is sunset', 'sun_times', { event: 'sunset' }],
  ['what time is sunrise tomorrow', 'sun_times', { event: 'sunrise' }],
  ['when does it get dark', 'sun_times', { event: 'sunset' }],
  ['sunrise and sunset', 'sun_times', { event: 'both' }],
  // calendar
  ["what's on my calendar today", 'agenda', { day: 'today' }],
  ['what is on my schedule tomorrow', 'agenda', { day: 'tomorrow' }],
  ['what do I have today', 'agenda', { day: 'today' }],
  ['what does my day look like', 'agenda', { day: 'today' }],
  ["what's on today", 'agenda', { day: 'today' }],
  ['my agenda', 'agenda', { day: 'today' }],
  ["what's next", 'next_event'],
  ['when is my next flight', 'next_event'],
  ['what is my next meeting', 'next_event'],
  // to-do
  ['add milk to my shopping list', 'todo_add', { text: 'milk', list: 'shopping' }],
  ['Add eggs to the groceries list', 'todo_add', { text: 'eggs', list: 'groceries' }],
  ['add call mom to my to-do list', 'todo_add', { text: 'call mom', list: null }],
  ['add call mom to my todo', 'todo_add', { text: 'call mom', list: null }],
  ['put batteries on the shopping list', 'todo_add', { text: 'batteries', list: 'shopping' }],
  ['add buy stamps', 'todo_add', { text: 'buy stamps', list: null }],
  ['mark milk as done', 'todo_done', { text: 'milk', list: null }],
  ['check off milk', 'todo_done', { text: 'milk', list: null }],
  ['cross off eggs from the shopping list', 'todo_done', { text: 'eggs', list: 'shopping' }],
  ['I finished the laundry', 'todo_done', { text: 'laundry', list: null }],
  ['the laundry is done', 'todo_done', { text: 'laundry', list: null }],
  ["what's on my shopping list", 'todo_read', { list: 'shopping' }],
  ['read my to do list', 'todo_read', { list: null }],
  ['read me my todos', 'todo_read', { list: null }],
  ['what do I need to do', 'todo_read', { list: null }],
  // chores, reminders, music
  ['what are my chores', 'chores_today'],
  ['any chores today', 'chores_today'],
  ['what are my reminders', 'reminders_today'],
  ["what's playing", 'now_playing'],
  ['what song is this', 'now_playing'],
  // music
  ['play', 'music_play', { request: null }],
  ['Play music', 'music_play', { request: null }],
  ['play Spotify', 'music_play', { request: null }],
  ['play spotty fly', 'music_play', { request: null }],
  ['play spot if i', 'music_play', { request: null }],
  ['resume', 'music_play', { request: null }],
  ['resume the music', 'music_play', { request: null }],
  ['put some music on', 'music_play', { request: null }],
  ['put on some music', 'music_play', { request: null }],
  ['play some jazz', 'music_play', { request: 'some jazz' }],
  ['play the beatles on spotify', 'music_play', { request: 'the beatles' }],
  ['pause', 'music_pause'],
  ['stop', 'music_pause'],
  ['stop the music', 'music_pause'],
  ['pause spotify', 'music_pause'],
  ['next song', 'music_next'],
  ['skip', 'music_next'],
  ['skip this song', 'music_next'],
  ['next', 'music_next'],
  ['previous', 'music_previous'],
  ['previous song', 'music_previous'],
  ['play the last song', 'music_previous'],
  ['turn it up', 'music_volume', { change: 'up', level: null }],
  ['turn up the music', 'music_volume', { change: 'up', level: null }],
  ['louder', 'music_volume', { change: 'up', level: null }],
  ['a bit louder please', 'music_volume', { change: 'up', level: null }],
  ['turn it down', 'music_volume', { change: 'down', level: null }],
  ['quieter', 'music_volume', { change: 'down', level: null }],
  ['volume down', 'music_volume', { change: 'down', level: null }],
  ['volume fifty', 'music_volume', { change: 'set', level: 50 }],
  ['set the volume to thirty five', 'music_volume', { change: 'set', level: 35 }],
  ['volume to 80 percent', 'music_volume', { change: 'set', level: 80 }],
  ['twenty percent', 'music_volume', { change: 'set', level: 20 }],
  ['forty per cent', 'music_volume', { change: 'set', level: 40 }],
  ['what song is this', 'now_playing'],
  // mirror
  ['show the radar', 'show_widget', { widget: 'radar-map' }],
  ['show me the winds aloft', 'show_widget', { widget: 'winds-aloft' }],
  ['show the TAF', 'show_widget', { widget: 'taf' }],
  ['open the calendar', 'show_widget', { widget: 'calendar' }],
  ['pull up the notams', 'show_widget', { widget: 'notams' }],
  ['show me the news full screen', 'show_widget', { widget: 'news' }],
  ['switch to the radar', 'show_widget', { widget: 'radar-map' }],
  ['never mind', 'dismiss'],
  ['go back', 'dismiss'],
  ['close it', 'dismiss'],
  ['thanks', 'dismiss'],
  ['switch to my evening layout', 'switch_layout', { name: 'evening' }],
  ['change layout to weekend', 'switch_layout', { name: 'weekend' }],
  ['use the morning layout', 'switch_layout', { name: 'morning' }],
  ['go to sleep', 'display_sleep'],
  ['good night', 'display_sleep'],
  ['turn off the screen', 'display_sleep'],
  ['what can you do', 'help'],
  ['help', 'help'],
];

describe('matchGrammar', () => {
  it.each(TABLE)('%j → %s', (transcript, action, params) => {
    const hit = matchGrammar(transcript, { wakeWord: 'hey mirror' });
    expect(hit?.action).toBe(action);
    if (params) expect(hit?.params).toEqual(params);
    // Every grammar hit passes its action's schema.
    expect(validateParams(hit!.action, hit!.params)).not.toBeNull();
  });

  it.each([
    'order a pizza',
    'connect to my wifi',
    'what is the meaning of life',
    'show me something nice',
    'volume eleventy',
    'reset the mirror',
    '',
    'hey mirror',
  ])('%j is left for stage two', (transcript) => {
    expect(matchGrammar(transcript, { wakeWord: 'hey mirror' })).toBeNull();
  });
});
