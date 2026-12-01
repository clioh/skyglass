"""fetch_models.py: manifest, verification, safe extraction, idempotency (no network)."""

import hashlib
import io
import json
import tarfile

import pytest

import fetch_models as fm


def sha(data):
    return hashlib.sha256(data).hexdigest()


class FakeResp(io.BytesIO):
    def __init__(self, data, url="https://example.test/file", length=None):
        super().__init__(data)
        self._url = url
        self.headers = {"Content-Length": str(len(data) if length is None else length)}

    def geturl(self):
        return self._url


class Server:
    def __init__(self, files):
        self.files = files
        self.calls = []

    def __call__(self, url):
        self.calls.append(url)
        return FakeResp(self.files[url])


def plain_model(name="m.bin", data=b"model-bytes", url="https://example.test/m.bin"):
    return {"id": "plain", "dir": "plain",
            "files": {name: {"url": url, "sha256": sha(data), "size": len(data)}}}


def make_tar(members):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:bz2") as tar:
        for name, data, kind in members:
            info = tarfile.TarInfo(name)
            if kind == "file":
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
            elif kind == "symlink":
                info.type = tarfile.SYMTYPE
                info.linkname = data
                tar.addfile(info)
    return buf.getvalue()


def archive_model(blob, files, url="https://example.test/a.tar.bz2"):
    return {"id": "arch", "dir": "arch", "archive": "tar.bz2", "url": url,
            "sha256": sha(blob), "size": len(blob), "files": files}


def test_real_manifest_is_valid_and_pinned():
    models = fm.load_manifest()
    assert {m["id"] for m in models} == {"silero-vad", "whisper-tiny.en", "piper-en_US-ljspeech-medium",
                                         "lexicon-en-us"}
    total = sum(fm.download_size(m) for m in models)
    assert total < 250e6
    for m in models:
        assert m["licence"] and m["purpose"]
        urls = [m["url"]] if m.get("archive") else [s["url"] for s in m["files"].values()]
        for url in urls:
            assert url.startswith("https://")
            assert "latest" not in url and "/main/" not in url
            assert "/releases/assets/" in url or "/resolve/" in url
        for spec in m["files"].values():
            assert len(spec["sha256"]) == 64 and spec["size"] > 0


def test_plain_download_and_idempotent(tmp_path):
    model = plain_model()
    server = Server({"https://example.test/m.bin": b"model-bytes"})
    assert fm.fetch_model(model, tmp_path, open_url=server, log=lambda m: None) is True
    assert (tmp_path / "plain" / "m.bin").read_bytes() == b"model-bytes"
    assert fm.fetch_model(model, tmp_path, open_url=server, log=lambda m: None) is False
    assert len(server.calls) == 1
    assert not list((tmp_path / "plain").glob("*.part"))


def test_corrupt_file_is_replaced(tmp_path):
    model = plain_model()
    (tmp_path / "plain").mkdir()
    (tmp_path / "plain" / "m.bin").write_bytes(b"model-bytez")  # same size, wrong hash
    server = Server({"https://example.test/m.bin": b"model-bytes"})
    assert fm.fetch_model(model, tmp_path, open_url=server, log=lambda m: None) is True
    assert (tmp_path / "plain" / "m.bin").read_bytes() == b"model-bytes"


def test_sha_mismatch_fails_and_leaves_nothing(tmp_path):
    model = plain_model()
    server = Server({"https://example.test/m.bin": b"evil-bytes!"})
    with pytest.raises(fm.FetchError, match="sha256"):
        fm.fetch_model(model, tmp_path, open_url=server, log=lambda m: None)
    assert list((tmp_path / "plain").iterdir()) == []


def test_oversized_download_is_cut_off(tmp_path):
    model = plain_model()

    def opener(url):
        return FakeResp(b"x" * 1000, length=0)

    with pytest.raises(fm.FetchError, match="larger"):
        fm.fetch_model(model, tmp_path, open_url=opener, log=lambda m: None)


def test_content_length_over_cap_is_rejected(tmp_path):
    with pytest.raises(fm.FetchError, match="more than"):
        fm.download("https://example.test/x", tmp_path / "x", 10, "0" * 64,
                    open_url=lambda url: FakeResp(b"", length=11), log=lambda m: None)


def test_http_urls_are_refused(tmp_path):
    with pytest.raises(fm.FetchError, match="HTTPS"):
        fm.download("http://example.test/x", tmp_path / "x", 1, "0" * 64, log=lambda m: None)


def test_redirect_to_http_is_refused(tmp_path):
    with pytest.raises(fm.FetchError, match="non-HTTPS"):
        fm.download("https://example.test/x", tmp_path / "x", 3, sha(b"abc"),
                    open_url=lambda url: FakeResp(b"abc", url="http://cdn.test/x"), log=lambda m: None)


def test_archive_extracts_only_listed_regular_files(tmp_path):
    good = b"encoder weights"
    blob = make_tar([
        ("pkg/encoder.onnx", good, "file"),
        ("pkg/../../escape.txt", b"nope", "file"),
        ("/etc/passwd", b"nope", "file"),
        ("serious", b"stray top-level file", "file"),
        ("pkg/link", "/etc/passwd", "symlink"),
    ])
    model = archive_model(blob, {"encoder.onnx": {"from": "pkg/encoder.onnx", "sha256": sha(good),
                                                  "size": len(good)}})
    server = Server({model["url"]: blob})
    fm.fetch_model(model, tmp_path, open_url=server, log=lambda m: None)
    written = sorted(p.relative_to(tmp_path).as_posix() for p in tmp_path.rglob("*"))
    assert written == ["arch", "arch/encoder.onnx"]


def test_archive_symlink_in_place_of_a_wanted_file_is_rejected(tmp_path):
    blob = make_tar([("pkg/encoder.onnx", "/etc/passwd", "symlink")])
    model = archive_model(blob, {"encoder.onnx": {"from": "pkg/encoder.onnx", "sha256": "0" * 64, "size": 5}})
    with pytest.raises(fm.FetchError, match="not a regular file"):
        fm.fetch_model(model, tmp_path, open_url=Server({model["url"]: blob}), log=lambda m: None)
    assert not (tmp_path / "arch" / ".download.tar.bz2").exists()


def test_archive_missing_member_fails(tmp_path):
    blob = make_tar([("pkg/other", b"x", "file")])
    model = archive_model(blob, {"encoder.onnx": {"from": "pkg/encoder.onnx", "sha256": "0" * 64, "size": 1}})
    with pytest.raises(fm.FetchError, match="lacks"):
        fm.fetch_model(model, tmp_path, open_url=Server({model["url"]: blob}), log=lambda m: None)


@pytest.mark.parametrize("patch,match", [
    ({"dir": "../up"}, "unsafe dir"),
    ({"files": {"../x": {"url": "https://a/b", "sha256": "0" * 64, "size": 1}}}, "unsafe file name"),
    ({"files": {"x": {"url": "http://a/b", "sha256": "0" * 64, "size": 1}}}, "https"),
    ({"files": {"x": {"url": "https://a/b", "size": 1}}}, "sha256"),
    ({"archive": "zip"}, "unsupported archive"),
])
def test_manifest_validation(tmp_path, patch, match):
    model = dict(plain_model(), **patch)
    path = tmp_path / "models.json"
    path.write_text(json.dumps({"schema": 1, "models": [model]}))
    with pytest.raises(fm.FetchError, match=match):
        fm.load_manifest(path)


def test_main_reports_failure(tmp_path, monkeypatch, capsys):
    model = plain_model()
    path = tmp_path / "models.json"
    path.write_text(json.dumps({"schema": 1, "models": [model]}))

    def boom(url):
        raise fm.FetchError("network unreachable")

    monkeypatch.setattr(fm, "_open_url", boom)
    assert fm.main(["--models-dir", str(tmp_path / "out"), "--manifest", str(path)]) == 1
    assert "network unreachable" in capsys.readouterr().err


def test_default_models_dir_env(monkeypatch, tmp_path):
    monkeypatch.setenv("SKYGLASS_VOICE_DIR", str(tmp_path))
    assert fm.default_models_dir() == tmp_path / "models"
    monkeypatch.delenv("SKYGLASS_VOICE_DIR")
    assert fm.default_models_dir() == fm.REPO_ROOT / "data" / "voice" / "models"
