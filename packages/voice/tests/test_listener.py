"""listener.py: protocol writer, stdin reader, CLI exits (no models, no audio)."""

import io
import json
import queue
import subprocess
import sys

import listener
from conftest import PKG


def test_output_is_one_compact_json_object_per_line():
    buf = io.StringIO()
    out = listener.Output(buf)
    out.event({"event": "utterance", "text": "what's the weather"})
    out.event({"event": "spoke", "id": 3})
    lines = buf.getvalue().splitlines()
    assert lines == ['{"event":"utterance","text":"what\'s the weather"}', '{"event":"spoke","id":3}']
    assert all(json.loads(line) for line in lines)


def test_output_survives_a_closed_pipe():
    class Broken(io.StringIO):
        def write(self, s):
            raise BrokenPipeError

    out = listener.Output(Broken())
    out.event({"event": "wake"})
    assert out.broken
    out.event({"event": "wake"})  # no exception


def test_stdin_reader_lines_long_lines_and_eof():
    data = b'{"cmd":"resume"}\n' + b"x" * (listener.MAX_LINE + 10) + b"\n" + b'{"cmd":"listen","on":true}\n'
    q = queue.Queue()

    class Stdin:
        buffer = io.BytesIO(data)

    listener._stdin_reader(q, Stdin())
    items = []
    while not q.empty():
        items.append(q.get())
    assert items[0] == ("line", '{"cmd":"resume"}\n')
    assert items[-2] == ("line", '{"cmd":"listen","on":true}\n')
    assert items[-1] == ("eof",)
    assert all(len(i[1]) < 100 for i in items if i[0] == "line")  # the long line was dropped


def run_cli(*args, env=None):
    return subprocess.run([sys.executable, str(PKG / "listener.py"), *args], capture_output=True, text=True,
                          timeout=60, env=env)


def test_check_without_models_prints_one_json_line_and_fails(tmp_path):
    r = run_cli("--check", "--models-dir", str(tmp_path))
    assert r.returncode != 0
    lines = r.stdout.splitlines()
    assert len(lines) == 1
    msg = json.loads(lines[0])
    assert msg["ok"] is False and msg["error"]


def test_check_rejects_a_bad_wake_word(tmp_path):
    r = run_cli("--check", "--models-dir", str(tmp_path), "--wake-word", "日本語")
    msg = json.loads(r.stdout)
    assert msg["ok"] is False and r.returncode != 0


def test_check_wake_word_error_wins_over_install_problems(tmp_path):
    # tmp_path has no models: the phrase error must still be the one reported
    r = run_cli("--check", "--models-dir", str(tmp_path), "--wake-word", "mirror")
    assert r.returncode != 0
    assert json.loads(r.stdout) == {"ok": False, "error": "Use 2 to 4 words (this phrase has 1)."}


def test_bad_wake_word_at_start_is_a_model_error(tmp_path):
    r = run_cli("--wake-word", "hi", "--models-dir", str(tmp_path))
    assert r.returncode == 2
    events = [json.loads(line) for line in r.stdout.splitlines()]
    assert events[0]["event"] == "error" and events[0]["code"] == "model"
    assert events[0]["message"] == "Use 2 to 4 words (this phrase has 1)."


def test_missing_models_at_start_is_a_model_error(tmp_path):
    r = run_cli("--models-dir", str(tmp_path))
    assert r.returncode == 2
    events = [json.loads(line) for line in r.stdout.splitlines()]
    assert events == [events[0]] and events[0]["code"] == "model"
