"""Wake phrase: validation, matching against a transcript, stripping it off.

The listener does not use a trained keyword model (see README, "Why no
keyword-spotting model"). A short speech segment is transcribed by the
offline ASR model and the wake phrase must open the transcript. Matching is
on letters with the word breaks removed, so "hey, mirror" == "heymirror",
scored with difflib's ratio; ``WAKE_MATCH_THRESHOLD`` errs toward fewer
false wakes ("hey miller", "hey miranda" and "a mirror" are rejected for
"hey mirror").
"""

from __future__ import annotations

from dataclasses import dataclass
from difflib import SequenceMatcher
from typing import List, Optional, Tuple

from textnorm import match_words, token_match_words

DEFAULT_WAKE_WORD = "hey mirror"

# 0..1 similarity between the phrase and the start of the transcript.
# Raise it for fewer false wakes, lower it if the mirror misses you.
WAKE_MATCH_THRESHOLD = 0.85

# Taking the phrase off a command recorded in the same breath: the audio is
# known to start with it, so "Hey Mira, when is ..." still loses "Hey Mira".
STRIP_THRESHOLD = 0.6

# Words a speaker may put before the wake phrase without breaking the match.
FILLERS = frozenset({"ok", "um", "uh", "oh", "so", "and", "well", "hmm", "ah"})

# Same rules as the backend and the phone app (one contract): letters a-z,
# 2 to 4 words, at least 6 letters as typed, at most 40 characters.
MIN_WORDS = 2
MAX_WORDS = 4
MIN_LETTERS = 6
MAX_CHARS = 40
# Allowed besides letters and spaces; ignored when matching.
_PUNCT = set(",.!?'-\u2019")


class WakeWordError(ValueError):
    """The configured phrase cannot be used as a wake word. The message is a
    sentence for the person setting it (the phone shows it under the field)."""


@dataclass(frozen=True)
class Match:
    score: float
    start: int  # first matched word in the normalised transcript
    end: int    # one past the last matched word


def typed_words(phrase: str) -> List[str]:
    """Lowercase words as typed (punctuation dropped, no homophone folding)."""
    cleaned = "".join(" " if ch in _PUNCT and ch not in "'\u2019" else ch for ch in phrase)
    return [w.replace("'", "").replace("\u2019", "") for w in cleaned.lower().split()]


def validate_phrase(phrase: str) -> List[str]:
    """Words of ``phrase`` as typed, or WakeWordError with a user-facing reason.

    Letters are counted as typed: "okay okay" has 8 letters even though
    matching treats "okay" and "ok" as the same word.
    """
    if not isinstance(phrase, str) or not phrase.strip():
        raise WakeWordError("Enter a wake phrase of 2 to 4 words.")
    raw = phrase.strip()
    if len(raw) > MAX_CHARS:
        raise WakeWordError(f"Keep the wake phrase to {MAX_CHARS} characters or fewer.")
    for ch in raw:
        ok = (ch.isascii() and ch.isalpha()) or ch.isspace() or ch in _PUNCT
        if not ok:
            raise WakeWordError("Use only the letters a to z: no digits, symbols or accented letters "
                                "(the speech model understands English only).")
    words = [w for w in typed_words(raw) if w]
    if not (MIN_WORDS <= len(words) <= MAX_WORDS):
        raise WakeWordError(f"Use {MIN_WORDS} to {MAX_WORDS} words (this phrase has {len(words)}).")
    if sum(len(w) for w in words) < MIN_LETTERS:
        raise WakeWordError(f"Use at least {MIN_LETTERS} letters in total, so that everyday speech "
                            "does not wake the mirror.")
    return words


class WakeMatcher:
    def __init__(self, phrase: str = DEFAULT_WAKE_WORD, threshold: float = WAKE_MATCH_THRESHOLD):
        typed = validate_phrase(phrase)
        self.phrase = " ".join(typed)  # as typed, lowercased (shown in "ready")
        self.words = match_words(self.phrase)  # canonical form used for matching
        self.threshold = threshold
        self._letters = "".join(self.words)

    @property
    def window_s(self) -> float:
        """Seconds of a speech segment transcribed to look for the phrase."""
        return min(3.5, 1.2 + 0.35 * len(self.words))

    def _score(self, words: List[str]) -> float:
        return SequenceMatcher(None, self._letters, "".join(words)).ratio()

    def find(self, words: List[str], threshold: Optional[float] = None) -> Optional[Match]:
        """Best match of the phrase at the start of ``words`` (after one filler word).

        The first word must also start with the phrase's first letter: on
        letters alone "the mirror" scores 0.89 against "hey mirror", and that
        is exactly what people say in a room with a mirror.
        """
        n = len(self.words)
        best: Optional[Match] = None
        starts = [0] + ([1] if words and words[0] in FILLERS else [])
        for start in starts:
            if start >= len(words) or words[start][0] != self._letters[0]:
                continue
            for k in range(max(1, n - 1), n + 2):
                if start + k > len(words):
                    break
                score = self._score(words[start:start + k])
                if best is None or score > best.score:
                    best = Match(score, start, start + k)
        if best is not None and best.score >= (self.threshold if threshold is None else threshold):
            return best
        return None

    def match(self, text: str) -> Optional[Match]:
        return self.find(match_words(text))

    def score(self, text: str) -> float:
        """Best similarity of the phrase to the start of ``text``, threshold ignored."""
        words = match_words(text)
        n = len(self.words)
        best = 0.0
        starts = [0] + ([1] if words and words[0] in FILLERS else [])
        for start in starts:
            for k in range(max(1, n - 1), n + 2):
                if start + k <= len(words):
                    best = max(best, self._score(words[start:start + k]))
        return best

    def split(self, text: str, threshold: Optional[float] = None) -> Tuple[bool, str]:
        """(matched, rest): the transcript with the wake phrase taken off its start.

        ``threshold`` overrides WAKE_MATCH_THRESHOLD: when the audio is known to
        start with the wake phrase, STRIP_THRESHOLD removes a misheard one too.
        """
        tokens = text.split()
        per_token = token_match_words(text)
        flat: List[str] = [w for ws in per_token for w in ws]
        m = self.find(flat, threshold)
        if m is None:
            return False, text.strip()
        # Map the matched word count back to whitespace tokens of the original text.
        consumed, i = 0, 0
        while i < len(tokens) and consumed < m.end:
            consumed += len(per_token[i])
            i += 1
        rest = " ".join(tokens[i:]).lstrip(" ,.;:!?-—").strip()
        return True, rest
