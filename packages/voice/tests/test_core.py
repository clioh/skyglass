"""State machine: protocol, mic control, wake -> record -> utterance -> say/resume."""

from conftest import FakeMic, FakeSpeaker, Harness
from voice_core import LISTENING, RECORDING, SPEAKING, WAITING, Timings


def wake_and_command(h, command_s=1.0):
    h.line({"cmd": "listen", "on": True})
    h.silence(0.5)
    h.speech(0.6)        # "hey mirror"
    h.silence(0.3)       # segment ends -> wake check
    h.silence(0.4)       # pause before the command
    h.speech(command_s)  # the command
    h.silence(1.0)       # trailing silence ends it


def test_starts_with_microphone_closed():
    h = Harness()
    assert not h.mic.is_open
    assert h.mic.opens == 0
    h.silence(1.0)
    assert h.vad.calls == 0  # audio is not even looked at while off
    assert h.events == []


def test_listen_on_opens_and_off_releases_the_device():
    h = Harness()
    h.line({"cmd": "listen", "on": True})
    assert h.mic.is_open and h.mic.opens == 1
    h.line({"cmd": "listen", "on": False})
    assert not h.mic.is_open and h.mic.closes == 1
    h.line({"cmd": "listen", "on": True})
    assert h.mic.opens == 2


def test_wake_record_utterance_say_spoke():
    h = Harness(asr_texts=["Hey, mirror.", "What's the weather at the airport?"])
    wake_and_command(h)
    assert h.names() == ["wake", "utterance"]
    assert h.events[1]["text"] == "What's the weather at the airport?"
    assert h.speaker.chimes == 1
    assert h.core.phase == WAITING

    # audio is ignored while waiting for the backend
    calls = h.vad.calls
    h.speech(1.0)
    assert h.vad.calls == calls

    h.line({"cmd": "say", "id": 3, "text": "Clear skies."})
    assert h.speaker.said == [(3, "Clear skies.")]
    assert h.core.phase == SPEAKING
    h.speech(0.5)  # the mirror's own voice: never reaches the VAD
    assert h.vad.calls == calls
    h.core.on_spoken(3)
    assert h.events[-1] == {"event": "spoke", "id": 3}
    assert h.core.phase == LISTENING

    # capture stays muted for the playback tail, then listens again
    h.speech(0.2)
    assert h.vad.calls == calls
    h.silence(0.5)
    assert h.vad.calls > calls


def test_command_in_the_same_breath_strips_the_wake_phrase():
    h = Harness(asr_texts=["Hey mirror, what's the", "Hey mirror, what's the weather?"])
    h.line({"cmd": "listen", "on": True})
    h.silence(0.3)
    h.speech(3.0)   # longer than the wake window: checked while still talking
    h.silence(1.0)
    assert h.names() == ["wake", "utterance"]
    assert h.events[1]["text"] == "what's the weather?"
    # the final transcription covers the whole breath, wake phrase included
    assert h.asr.lengths[1] > 3.0


def test_misheard_wake_phrase_is_still_stripped_from_a_one_breath_command():
    h = Harness(asr_texts=["Hey mirror, when is my", "Hey Mira, when is my first flight?"])
    h.line({"cmd": "listen", "on": True})
    h.speech(3.0)
    h.silence(1.0)
    assert h.events[1] == {"event": "utterance", "text": "when is my first flight?"}


def test_separate_command_keeps_a_name_that_looks_like_the_phrase():
    # wake-only segment, then "Hey Mira, ..." is a command addressed to someone: not stripped loosely
    h = Harness(asr_texts=["Hey mirror.", "Hey Mira, call mom."])
    h.line({"cmd": "listen", "on": True})
    h.speech(0.6)
    h.silence(0.4)
    h.speech(1.0)
    h.silence(1.0)
    assert h.events[1]["text"] == "Hey Mira, call mom."


def test_short_command_after_wake_in_one_segment():
    h = Harness(asr_texts=["Hey mirror, lights off.", "Hey mirror, lights off."])
    h.line({"cmd": "listen", "on": True})
    h.speech(1.2)
    h.silence(1.2)
    assert h.names() == ["wake", "utterance"]
    assert h.events[1]["text"] == "lights off."


def test_no_speech_after_wake_gives_empty_utterance_after_4s():
    h = Harness(asr_texts=["hey mirror"])
    h.line({"cmd": "listen", "on": True})
    h.speech(0.6)
    h.silence(0.1)
    assert h.names() == ["wake"]
    h.silence(3.7)
    assert h.names() == ["wake"]
    h.silence(0.4)
    assert h.names() == ["wake", "utterance"]
    assert h.events[1]["text"] == ""
    assert len(h.asr.lengths) == 1  # nothing transcribed for the empty command


def test_command_is_capped_at_10s():
    h = Harness(asr_texts=["hey mirror", "a very long ramble"])
    h.line({"cmd": "listen", "on": True})
    h.speech(0.6)
    h.silence(0.1)
    h.speech(12.0)
    assert h.names() == ["wake", "utterance"]
    assert h.asr.lengths[1] <= 10.0 + 1.0 + 0.1  # 10 s cap (+ pre-roll)


def test_trailing_silence_of_08s_ends_the_command():
    h = Harness(asr_texts=["hey mirror", "lights"])
    h.line({"cmd": "listen", "on": True})
    h.speech(0.6)
    h.silence(0.1)
    h.speech(0.5)
    h.silence(0.6)
    assert h.names() == ["wake"]
    h.silence(0.3)
    assert h.names() == ["wake", "utterance"]


def test_self_resume_after_20s_without_say():
    h = Harness(asr_texts=["hey mirror", "hello"])
    wake_and_command(h)
    assert h.core.phase == WAITING
    h.clock.advance(19.0)
    h.core.tick()
    assert h.core.phase == WAITING
    h.clock.advance(1.5)
    h.core.tick()
    assert h.core.phase == LISTENING


def test_resume_command_returns_to_listening():
    h = Harness(asr_texts=["hey mirror", "hello"])
    wake_and_command(h)
    h.line({"cmd": "resume"})
    assert h.core.phase == LISTENING
    assert h.mic.is_open


def test_non_wake_speech_is_ignored():
    h = Harness(asr_texts=["They admired the mirror.", "Hey Miranda!", "hey miller"])
    h.line({"cmd": "listen", "on": True})
    for _ in range(3):
        h.speech(0.8)
        h.silence(0.5)
    assert h.events == []
    assert h.speaker.chimes == 0


def test_malformed_and_unknown_lines_are_ignored():
    h = Harness()
    for bad in ["", "not json", "[1,2]", "{\"cmd\":\"dance\"}", "{\"cmd\":\"listen\"}",
                "{\"cmd\":\"listen\",\"on\":\"yes\"}", "{\"cmd\":\"say\",\"id\":\"3\",\"text\":\"x\"}",
                "{\"cmd\":\"say\",\"id\":true,\"text\":\"x\"}", "{\"cmd\":\"say\",\"id\":3}", "{" * 50]:
        h.line(bad)
    assert h.events == []
    assert not h.mic.is_open
    assert h.speaker.said == []


def test_new_say_while_speaking_aborts_the_current_reply():
    h = Harness()
    h.line({"cmd": "listen", "on": True})
    h.line({"cmd": "say", "id": 1, "text": "one"})
    h.line({"cmd": "say", "id": 2, "text": "two"})
    assert h.events == [{"event": "spoke", "id": 1}]  # aborted id still reported
    assert h.speaker.cancels == 1 and h.speaker.said[-1] == (2, "two")
    h.core.on_spoken(1)  # late completion of the aborted reply: ignored
    assert h.core.phase == SPEAKING and len(h.events) == 1
    h.core.on_spoken(2)
    assert [e["id"] for e in h.events] == [1, 2]
    assert h.core.phase == LISTENING


def test_resume_while_stuck_speaking_aborts_and_listens_again():
    h = Harness(asr_texts=["hey mirror", "lights on"])
    h.line({"cmd": "listen", "on": True})
    h.line({"cmd": "say", "id": 4, "text": "This reply never finishes."})
    h.silence(2.0)  # playback stuck: on_spoken never comes
    assert h.core.phase == SPEAKING
    h.line({"cmd": "resume"})
    assert h.events == [{"event": "spoke", "id": 4}]
    assert h.speaker.cancels == 1 and h.core.phase == LISTENING
    h.silence(0.5)  # speak tail
    h.speech(0.6)
    h.silence(0.1)
    assert h.events[-1] == {"event": "wake"}  # not deaf
    h.core.on_spoken(4)  # a late completion changes nothing
    assert h.names() == ["spoke", "wake"]


def test_playback_watchdog_abandons_a_stuck_reply():
    h = Harness()
    h.line({"cmd": "listen", "on": True})
    text = "x" * 100  # 8 s + 0.12 s/char = 20 s
    h.line({"cmd": "say", "id": 6, "text": text})
    h.clock.advance(19.5)
    h.core.tick()
    assert h.core.phase == SPEAKING and h.events == []
    h.clock.advance(1.0)
    h.core.tick()
    assert h.events[0]["event"] == "error" and h.events[0]["code"] == "audio"
    assert h.events[1] == {"event": "spoke", "id": 6}
    assert h.core.phase == LISTENING and h.speaker.cancels == 1


def test_say_works_with_microphone_closed():
    h = Harness()
    h.line({"cmd": "say", "id": 9, "text": "Good morning."})
    h.core.on_spoken(9)
    assert h.events == [{"event": "spoke", "id": 9}]
    assert not h.mic.is_open


def test_listen_off_during_recording_drops_it_and_closes_the_mic():
    h = Harness(asr_texts=["hey mirror", "never sent"])
    h.line({"cmd": "listen", "on": True})
    h.speech(0.6)
    h.silence(0.1)
    h.speech(0.5)
    assert h.core.phase == RECORDING
    h.line({"cmd": "listen", "on": False})
    assert not h.mic.is_open
    h.silence(2.0)
    assert h.names() == ["wake"]


def test_missing_microphone_reports_once_and_retries():
    mic = FakeMic(fail_times=2)
    h = Harness(mic=mic)
    h.line({"cmd": "listen", "on": True})
    assert h.events == [{"event": "error", "code": "no_microphone", "message": "no microphone attached"}]
    h.clock.advance(5.1)
    h.core.tick()           # second failure: not reported again
    assert len(h.events) == 1 and not mic.is_open
    h.clock.advance(5.1)
    h.core.tick()           # plugged in: the backend is told, so it can clear the problem
    assert mic.is_open
    assert h.events[1:] == [{"event": "microphone", "input": mic.name}]


def test_no_retry_once_listening_is_off():
    mic = FakeMic(fail_times=5)
    h = Harness(mic=mic)
    h.line({"cmd": "listen", "on": True})
    h.line({"cmd": "listen", "on": False})
    h.clock.advance(60)
    h.core.tick()
    assert mic.fail_times == 4  # only the first attempt


def test_microphone_lost_mid_recording():
    h = Harness(asr_texts=["hey mirror"])
    h.line({"cmd": "listen", "on": True})
    h.speech(0.6)
    h.silence(0.1)
    h.core.on_mic_lost("input stream stopped")
    assert not h.mic.is_open
    assert h.events[-1]["code"] == "no_microphone"
    assert h.core.phase == LISTENING
    h.clock.advance(5.1)
    h.core.tick()
    assert h.mic.is_open


def test_chime_mutes_capture_after_a_wake_only_segment():
    h = Harness(asr_texts=["hey mirror", "lights on"], speaker=FakeSpeaker(chime_s=0.2))
    h.line({"cmd": "listen", "on": True})
    h.speech(0.6)
    h.silence(0.1)
    calls = h.vad.calls
    h.speech(0.2)  # chime echo (0.2 s chime + 0.15 s tail): discarded
    assert h.vad.calls == calls
    h.speech(0.6)
    h.silence(1.0)
    assert h.names() == ["wake", "utterance"]
    assert h.events[1]["text"] == "lights on"


def test_second_look_on_a_near_miss():
    h = Harness(asr_texts=["Hey, Mira.", "Hey mirror."])
    h.line({"cmd": "listen", "on": True})
    h.silence(1.0)
    h.speech(0.6)
    h.silence(0.1)
    assert h.names() == ["wake"]
    assert h.asr.lengths[1] < h.asr.lengths[0]  # second look is trimmed


def test_no_second_look_for_unrelated_speech():
    h = Harness(asr_texts=["Turn it up.", "Hey mirror."])
    h.line({"cmd": "listen", "on": True})
    h.speech(0.6)
    h.silence(0.1)
    assert h.events == []
    assert len(h.asr.lengths) == 1


def test_long_speech_without_wake_is_skipped_until_a_pause():
    t = Timings(max_segment_s=4.0)
    h = Harness(asr_texts=["the news at six", "hey mirror", "time"], timings=t)
    h.line({"cmd": "listen", "on": True})
    h.speech(8.0)           # TV talking: one check, then dropped
    assert len(h.asr.lengths) == 1
    h.silence(0.3)
    h.speech(0.6)
    h.silence(0.1)
    assert h.names() == ["wake"]


def test_end_of_input_finishes_a_recording():
    h = Harness(asr_texts=["hey mirror", "lights"])
    h.line({"cmd": "listen", "on": True})
    h.speech(0.6)
    h.silence(0.1)
    h.speech(0.5)
    h.core.end_of_input()
    assert h.names() == ["wake", "utterance"]
    assert h.events[1]["text"] == "lights"


def test_asr_failure_reports_model_error_and_keeps_listening():
    class Boom:
        def transcribe(self, samples):
            raise RuntimeError("onnx failed")

    h = Harness()
    h.core.asr = Boom()
    h.line({"cmd": "listen", "on": True})
    h.speech(0.6)
    h.silence(0.1)
    assert h.events[0]["event"] == "error" and h.events[0]["code"] == "model"
    assert h.core.phase == LISTENING and h.mic.is_open
