"""Text normalisation shared by wake-word matching and text-to-speech.

Pure Python (no numpy, no models) so it is unit-testable anywhere.

- ``number_words`` / ``expand_numbers`` turn digits into words, so "7:40"
  matches a wake phrase or is read aloud as "seven forty".
- ``match_words`` splits a transcript into lowercase words for matching.
- ``speakable`` prepares backend text for a lexicon-based TTS voice: digits,
  times and units become words, a few aviation terms get respellings, and
  short words the lexicon does not know (ICAO codes, "VFR") are spelled out
  letter by letter instead of being silently dropped by the voice.
"""

from __future__ import annotations

import re
from typing import Callable, Iterable, List, Optional

_ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
         "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen",
         "seventeen", "eighteen", "nineteen"]
_TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"]
_SCALES = [(10 ** 9, "billion"), (10 ** 6, "million"), (1000, "thousand")]

# Read the way a pilot would say them; the lexicon has no entry for these.
RESPELL = {
    "metar": "mee tar", "metars": "mee tars",
    "taf": "taff", "tafs": "taffs",
    "notam": "no tam", "notams": "no tams",
    "skyglass": "sky glass",
}

# Tokens of at most this many letters that the lexicon lacks are spelled out.
SPELL_MAX_LETTERS = 5


def number_words(n: int) -> str:
    """Cardinal number in words: 270 -> "two hundred seventy"."""
    if n < 0:
        return "minus " + number_words(-n)
    if n < 20:
        return _ONES[n]
    if n < 100:
        tens, ones = divmod(n, 10)
        return _TENS[tens] + ("" if ones == 0 else " " + _ONES[ones])
    if n < 1000:
        hundreds, rest = divmod(n, 100)
        return _ONES[hundreds] + " hundred" + ("" if rest == 0 else " " + number_words(rest))
    for value, name in _SCALES:
        if n >= value:
            head, rest = divmod(n, value)
            return number_words(head) + " " + name + ("" if rest == 0 else " " + number_words(rest))
    raise AssertionError("unreachable")


def _digits_words(digits: str) -> str:
    return " ".join(_ONES[int(d)] for d in digits)


def _time_words(hour: str, minute: str) -> str:
    h, m = int(hour), int(minute)
    if m == 0:
        return number_words(h) + " o'clock" if h <= 12 else number_words(h) + " hundred"
    if m < 10:
        return number_words(h) + " oh " + number_words(m)
    return number_words(h) + " " + number_words(m)


_TIME_RE = re.compile(r"\b(\d{1,2}):(\d{2})\b")
_DECIMAL_RE = re.compile(r"\b(\d+)\.(\d+)\b")
_GROUPED_RE = re.compile(r"\b\d{1,3}(?:,\d{3})+\b")
_INT_RE = re.compile(r"\d+")


def expand_numbers(text: str) -> str:
    """Replace times, decimals and integers in ``text`` with words."""
    text = _TIME_RE.sub(lambda m: _time_words(m.group(1), m.group(2)), text)
    text = _GROUPED_RE.sub(lambda m: m.group(0).replace(",", ""), text)
    text = _DECIMAL_RE.sub(lambda m: number_words(int(m.group(1))) + " point " + _digits_words(m.group(2)), text)

    def _int(m: "re.Match[str]") -> str:
        s = m.group(0)
        # Leading zeros ("0800", "007") are read digit by digit, like a pilot would.
        if len(s) > 1 and s[0] == "0":
            return _digits_words(s)
        if len(s) > 12:
            return _digits_words(s)
        return number_words(int(s))

    text = " ".join(_INT_RE.sub(lambda m: " " + _int(m) + " ", text).split())
    return _SPACE_PUNCT_RE.sub(r"\1", text)


_SPACE_PUNCT_RE = re.compile(r"\s+([.,;:!?])")


_WORD_RE = re.compile(r"[a-z]+")
HOMOPHONES = {"hay": "hey", "hei": "hey", "heh": "hey", "okay": "ok"}


def match_words(text: str) -> List[str]:
    """Lowercase words for matching: digits as words, punctuation and apostrophes dropped."""
    text = expand_numbers(text).lower().replace("'", "").replace("’", "")
    return [HOMOPHONES.get(w, w) for w in _WORD_RE.findall(text)]


def token_match_words(text: str) -> List[List[str]]:
    """``match_words`` per whitespace token of ``text`` (keeps the token mapping)."""
    return [match_words(tok) for tok in text.split()]


_UNITS = [
    (re.compile(r"(\d)\s*%"), r"\1 percent"),
    (re.compile(r"(\d)\s*°\s*C\b"), r"\1 degrees Celsius"),
    (re.compile(r"(\d)\s*°\s*F\b"), r"\1 degrees Fahrenheit"),
    (re.compile(r"(\d)\s*°"), r"\1 degrees"),
    (re.compile(r"(\d)\s*kts?\b", re.I), r"\1 knots"),
    (re.compile(r"(\d)\s*SM\b"), r"\1 statute miles"),
    (re.compile(r"(\d)\s*nm\b"), r"\1 nautical miles"),
    (re.compile(r"(\d)\s*ft\b"), r"\1 feet"),
    (re.compile(r"(\d)\s*mph\b", re.I), r"\1 miles per hour"),
]
_TOKEN_RE = re.compile(r"[A-Za-z]+(?:'[A-Za-z]+)?|[^A-Za-z\s]+|\s+")


def speakable(text: str, known: Optional[Callable[[str], bool]] = None,
              max_chars: int = 2000) -> str:
    """Prepare ``text`` for a lexicon-based voice.

    ``known(word)`` says whether the voice's lexicon has a (lowercase) word;
    without it only numbers, units and respellings are handled.
    """
    text = " ".join(text.split())[:max_chars]
    for pattern, repl in _UNITS:
        text = pattern.sub(repl, text)
    text = expand_numbers(text)
    out: List[str] = []
    for tok in _TOKEN_RE.findall(text):
        if not tok[0].isalpha():
            out.append(tok)
            continue
        low = tok.lower()
        if low in RESPELL:
            out.append(RESPELL[low])
        elif known is None or known(low):
            out.append(tok)
        elif len(tok) <= SPELL_MAX_LETTERS and "'" not in tok:
            out.append(" ".join(tok.upper()))
        else:
            split = _split_compound(low, known)
            out.append(split if split else tok)
    return "".join(out).strip()


def _split_compound(word: str, known: Callable[[str], bool]) -> Optional[str]:
    """"skyglass" -> "sky glass" when both halves are known words."""
    for i in range(2, len(word) - 1):
        if known(word[:i]) and known(word[i:]):
            return word[:i] + " " + word[i:]
    return None


def lexicon_words(lines: Iterable[str]) -> set:
    """Single-word entries of a sherpa-onnx ``word || phones`` lexicon."""
    words = set()
    for line in lines:
        if not line or line[0] == "#":
            continue
        head, sep, _ = line.partition(" || ")
        if sep and " " not in head:
            words.add(head.lower())
    return words
