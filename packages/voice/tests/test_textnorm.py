import pytest

from textnorm import expand_numbers, lexicon_words, match_words, number_words, speakable


@pytest.mark.parametrize("n,words", [
    (0, "zero"), (7, "seven"), (13, "thirteen"), (40, "forty"), (42, "forty two"),
    (100, "one hundred"), (270, "two hundred seventy"), (1013, "one thousand thirteen"),
    (29_920, "twenty nine thousand nine hundred twenty"), (2_000_000, "two million"),
    (-5, "minus five"),
])
def test_number_words(n, words):
    assert number_words(n) == words


@pytest.mark.parametrize("text,out", [
    ("7:40", "seven forty"),
    ("07:05", "seven oh five"),
    ("10:00", "ten o'clock"),
    ("18:00", "eighteen hundred"),
    ("29.92", "twenty nine point nine two"),
    ("1,500 feet", "one thousand five hundred feet"),
    ("runway 09", "runway zero nine"),
    ("gate B12.", "gate B twelve."),
    ("NOTAMs: 2, maybe 3!", "NOTAMs: two, maybe three!"),
    ("no numbers", "no numbers"),
])
def test_expand_numbers(text, out):
    assert expand_numbers(text) == out


def test_match_words():
    assert match_words("Hey, Mirror! What's 2?") == ["hey", "mirror", "whats", "two"]
    assert match_words("Hay mirror") == ["hey", "mirror"]
    assert match_words("") == []


KNOWN = {"and", "the", "weather", "at", "is", "wind", "knots", "sky", "glass", "good", "morning",
         "seven", "forty", "two", "hundred", "seventy", "eight", "degrees", "percent", "ten",
         "statute", "miles", "visibility", "clear"}


def known(word):
    return word in KNOWN


def test_speakable_spells_unknown_codes():
    assert speakable("The weather at KJFK is VFR.", known) == "The weather at K J F K is V F R."


def test_speakable_respells_aviation_terms():
    assert speakable("METAR and TAF", known) == "mee tar and taff"


def test_speakable_numbers_and_units():
    assert speakable("Wind 270 at 8 kts", known) == "Wind two hundred seventy at eight knots"
    assert speakable("72°", known) == "seventy two degrees"
    assert speakable("10 SM", known) == "ten statute miles"
    assert speakable("40%", known) == "forty percent"


def test_speakable_splits_compounds():
    assert speakable("skyglass", known) == "sky glass"
    assert speakable("glasssky", known) == "glass sky"


def test_speakable_keeps_long_unknown_words():
    # nothing better to do: the voice skips them (and logs it)
    assert speakable("Supercalifragilistic", known) == "Supercalifragilistic"


def test_speakable_without_lexicon_and_caps_length():
    assert speakable("KJFK  at  7:40") == "KJFK at seven forty"
    assert len(speakable("word " * 1000, max_chars=100)) <= 100
    assert speakable("   ") == ""


def test_lexicon_words():
    lines = ["# comment", "hello || h ə l oʊ", "can't have || k æ n t", "MiRRor || m ɪ ɹ ɚ", "junk"]
    assert lexicon_words(lines) == {"hello", "mirror"}
