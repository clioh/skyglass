import pytest

from wake import WAKE_MATCH_THRESHOLD, WakeMatcher, WakeWordError, validate_phrase


@pytest.mark.parametrize("phrase,words", [
    ("hey mirror", ["hey", "mirror"]),
    ("  Hey,   MIRROR! ", ["hey", "mirror"]),
    ("Okay SkyGlass", ["okay", "skyglass"]),
    ("okay okay", ["okay", "okay"]),       # 8 letters as typed (matching folds okay -> ok)
    ("Don't stop", ["dont", "stop"]),
    ("hey magic mirror", ["hey", "magic", "mirror"]),
])
def test_validate_normalises(phrase, words):
    assert validate_phrase(phrase) == words


@pytest.mark.parametrize("phrase,why", [
    ("", "Enter a wake phrase"),
    ("   ", "Enter a wake phrase"),
    ("!!!", "this phrase has 0"),
    ("hé miroir", "letters a to z"),
    ("hey mirror 2", "no digits"),
    ("mirror", "2 to 4 words"),
    ("computer", "this phrase has 1"),
    ("hi you", "at least 6 letters"),
    ("hey there my little mirror", "this phrase has 5"),
    ("hey " + "a" * 40, "40 characters"),
])
def test_validate_rejects(phrase, why):
    with pytest.raises(WakeWordError, match=why) as exc:
        validate_phrase(phrase)
    msg = str(exc.value)
    assert msg[0].isupper() and msg.endswith(".") and "'" not in msg  # a sentence, no reprs


@pytest.mark.parametrize("transcript", [
    "Hey mirror.",
    "Hey, Mirror!",
    "hey mirror what's the weather",
    "Hay mirror.",
    "Hey mirrors",
    "Okay, hey mirror.",
    "Um hey mirror",
    "Heymirror",
    "OK. Hey, mirror!",
])
def test_matches(transcript):
    assert WakeMatcher("hey mirror").match(transcript) is not None


@pytest.mark.parametrize("transcript", [
    "",
    "Hey Miranda!",
    "Hey, Miller.",
    "Hey Mira.",
    "A mirror.",
    "The mirror is clean.",
    "They admired the mirror.",
    "Hey, can you pass me the remote?",
    "Mirror, mirror on the wall",
    "you",
    "Thank you.",
    "They mirror the sky.",
    "Say mirror",
])
def test_rejects(transcript):
    assert WakeMatcher("hey mirror").match(transcript) is None


def test_threshold_errs_toward_fewer_false_wakes():
    assert WAKE_MATCH_THRESHOLD >= 0.8


def test_split_returns_the_command():
    m = WakeMatcher("hey mirror")
    assert m.split("Hey mirror, what's the weather?") == (True, "what's the weather?")
    assert m.split("Hey, mirror. Turn off the display.") == (True, "Turn off the display.")
    assert m.split("Okay hey mirror set a timer for 10 minutes") == (True, "set a timer for 10 minutes")
    assert m.split("Hey mirror.") == (True, "")
    assert m.split("What's the weather?") == (False, "What's the weather?")


def test_phrase_words_as_typed_and_matched():
    m = WakeMatcher("Okay, Okay!")
    assert m.phrase == "okay okay"        # reported in "ready"
    assert m.match("OK, okay.") is not None
    assert m.split("Okay okay, lights on") == (True, "lights on")


def test_window_grows_with_phrase_length():
    assert WakeMatcher("hey mirror").window_s < WakeMatcher("hey there smart mirror").window_s <= 3.5


def test_score_is_independent_of_threshold():
    m = WakeMatcher("hey mirror")
    assert m.score("Hey mirror") == 1.0
    assert 0.6 < m.score("Hey, Mira.") < WAKE_MATCH_THRESHOLD
    assert m.score("") == 0.0
