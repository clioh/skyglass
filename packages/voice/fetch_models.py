#!/usr/bin/env python3
"""Download the voice listener's model files (models.json) into the models directory.

    venv/bin/python fetch_models.py [--models-dir DIR]

Idempotent: a model whose files are all present with the right sha256 is
skipped. Each download goes to a temporary name, is checked against the
manifest's size cap and sha256, and only then are its files moved into
place. Archives are read member by member and only the members listed in
models.json are written (regular files only, to names fixed by the
manifest), so an archive cannot place files anywhere else. HTTPS only,
including redirects.

Standard library only, so it can run before `pip install`.
Exit status: 0 when every model is in place, 1 otherwise.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import ssl
import sys
import tarfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Callable, Dict, List, Optional

HERE = Path(__file__).resolve().parent
MANIFEST = HERE / "models.json"
REPO_ROOT = HERE.parent.parent
USER_AGENT = "skyglass-voice-fetch/1"
CHUNK = 1 << 20
RETRIES = 3
TIMEOUT_S = 60
_SAFE_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")


class FetchError(Exception):
    pass


def _print(msg: str) -> None:
    print(msg, flush=True)


def default_models_dir() -> Path:
    """<repo>/data/voice/models; SKYGLASS_VOICE_DIR replaces the data/voice part."""
    base = os.environ.get("SKYGLASS_VOICE_DIR")
    return (Path(base) if base else REPO_ROOT / "data" / "voice") / "models"


def load_manifest(path: Path = MANIFEST) -> List[dict]:
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    models = data.get("models")
    if data.get("schema") != 1 or not isinstance(models, list) or not models:
        raise FetchError(f"{path}: unsupported manifest")
    seen = set()
    for m in models:
        mid = m.get("id", "?")
        for key in ("id", "dir", "files"):
            if key not in m:
                raise FetchError(f"{path}: model {mid} has no {key!r}")
        if mid in seen:
            raise FetchError(f"{path}: duplicate model id {mid}")
        seen.add(mid)
        if not _SAFE_NAME.match(m["dir"]):
            raise FetchError(f"{path}: model {mid}: unsafe dir {m['dir']!r}")
        archive = m.get("archive")
        if archive not in (None, "tar.bz2", "tar.gz", "tar.xz"):
            raise FetchError(f"{path}: model {mid}: unsupported archive {archive!r}")
        if not m["files"]:
            raise FetchError(f"{path}: model {mid} lists no files")
        if archive:
            for key in ("url", "sha256", "size"):
                if key not in m:
                    raise FetchError(f"{path}: model {mid}: an archive needs {key!r}")
            _check_url(path, mid, m["url"])
        for name, spec in m["files"].items():
            if not _SAFE_NAME.match(name):
                raise FetchError(f"{path}: model {mid}: unsafe file name {name!r}")
            if "sha256" not in spec or "size" not in spec:
                raise FetchError(f"{path}: model {mid}: {name} needs sha256 and size")
            if archive and not spec.get("from"):
                raise FetchError(f"{path}: model {mid}: {name} needs 'from' (archive member)")
            if not archive:
                if "url" not in spec:
                    raise FetchError(f"{path}: model {mid}: {name} needs a url")
                _check_url(path, mid, spec["url"])
    return models


def _check_url(path: Path, mid: str, url: str) -> None:
    if not isinstance(url, str) or not url.startswith("https://"):
        raise FetchError(f"{path}: model {mid}: URL must be https")


def download_size(model: dict) -> int:
    if model.get("archive"):
        return int(model["size"])
    return sum(int(spec["size"]) for spec in model["files"].values())


def model_paths(model: dict, models_dir: Path) -> Dict[str, Path]:
    return {name: models_dir / model["dir"] / name for name in model["files"]}


def missing_files(model: dict, models_dir: Path, verify_hash: bool = False) -> List[str]:
    """Files of ``model`` that are absent or wrong (size; sha256 too when verify_hash)."""
    bad = []
    for name, path in model_paths(model, models_dir).items():
        spec = model["files"][name]
        try:
            if path.is_symlink() or not path.is_file() or path.stat().st_size != spec["size"]:
                bad.append(name)
                continue
        except OSError:
            bad.append(name)
            continue
        if verify_hash and sha256_file(path) != spec["sha256"]:
            bad.append(name)
    return bad


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(CHUNK), b""):
            h.update(block)
    return h.hexdigest()


class _HttpsOnlyRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not newurl.startswith("https://"):
            raise FetchError(f"refusing non-HTTPS redirect to {newurl.split('?')[0]}")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


_CA_BUNDLES = ("/etc/ssl/cert.pem", "/etc/ssl/certs/ca-certificates.crt",
               "/etc/pki/tls/certs/ca-bundle.crt", "/opt/homebrew/etc/openssl@3/cert.pem")


def _ssl_context() -> ssl.SSLContext:
    """Default verifying context; if this Python's OpenSSL has no CA store
    configured (some pyenv/python.org builds on macOS), use certifi or a
    system bundle instead of failing. Verification is never turned off."""
    ctx = ssl.create_default_context()
    paths = ssl.get_default_verify_paths()
    if os.environ.get("SSL_CERT_FILE") or (paths.cafile and os.path.exists(paths.cafile)) \
            or (paths.capath and os.path.isdir(paths.capath) and os.listdir(paths.capath)):
        return ctx
    try:
        import certifi  # type: ignore
        ctx.load_verify_locations(certifi.where())
        return ctx
    except (ImportError, OSError):
        pass
    for bundle in _CA_BUNDLES:
        if os.path.isfile(bundle):
            ctx.load_verify_locations(bundle)
            break
    return ctx


def _open_url(url: str):
    opener = urllib.request.build_opener(_HttpsOnlyRedirects(),
                                         urllib.request.HTTPSHandler(context=_ssl_context()))
    req = urllib.request.Request(url, headers={
        "User-Agent": USER_AGENT,
        # GitHub release-asset API URLs need this to return the file itself.
        "Accept": "application/octet-stream",
    })
    return opener.open(req, timeout=TIMEOUT_S)


def download(url: str, dest: Path, size: int, sha256: str,
             open_url: Optional[Callable] = None, log: Callable[[str], None] = _print) -> None:
    """Download ``url`` to ``dest`` (via dest.part), enforcing the size cap and sha256."""
    open_url = open_url or _open_url
    if not url.startswith("https://"):
        raise FetchError(f"refusing non-HTTPS URL {url}")
    part = dest.with_name(dest.name + ".part")
    last: Optional[Exception] = None
    for attempt in range(1, RETRIES + 1):
        try:
            h = hashlib.sha256()
            got = 0
            with open_url(url) as resp, open(part, "wb") as out:
                final = getattr(resp, "geturl", lambda: url)()
                if not final.startswith("https://"):
                    raise FetchError(f"download ended on a non-HTTPS URL {final.split('?')[0]}")
                length = resp.headers.get("Content-Length") if getattr(resp, "headers", None) else None
                if length is not None and length.isdigit() and int(length) > size:
                    raise FetchError(f"server reports {length} bytes, more than the expected {size}")
                while True:
                    block = resp.read(CHUNK)
                    if not block:
                        break
                    got += len(block)
                    if got > size:
                        raise FetchError(f"download is larger than the expected {size} bytes")
                    h.update(block)
                    out.write(block)
            if got != size:
                raise FetchError(f"downloaded {got} bytes, expected {size}")
            if h.hexdigest() != sha256:
                raise FetchError(f"sha256 mismatch: got {h.hexdigest()}, expected {sha256}")
            os.replace(part, dest)
            return
        except FetchError:
            _unlink(part)
            raise
        except (urllib.error.URLError, OSError, TimeoutError) as exc:
            _unlink(part)
            last = exc
            if attempt < RETRIES:
                log(f"  download failed ({exc}); retrying")
                time.sleep(2 * attempt)
    raise FetchError(f"download failed: {last}")


def _unlink(path: Path) -> None:
    try:
        path.unlink()
    except FileNotFoundError:
        pass


def extract(archive: Path, kind: str, model: dict, target: Path) -> None:
    """Write only the manifest's members of ``archive`` into ``target``, verifying each one."""
    wanted = {spec["from"]: name for name, spec in model["files"].items()}
    mode = {"tar.bz2": "r:bz2", "tar.gz": "r:gz", "tar.xz": "r:xz"}[kind]
    done = set()
    with tarfile.open(archive, mode) as tar:
        for member in tar:
            name = wanted.get(member.name)
            if name is None:
                continue  # everything not listed is ignored, never written
            if not member.isreg():
                raise FetchError(f"archive member {member.name} is not a regular file")
            spec = model["files"][name]
            if member.size != spec["size"]:
                raise FetchError(f"archive member {member.name} is {member.size} bytes, expected {spec['size']}")
            src = tar.extractfile(member)
            if src is None:
                raise FetchError(f"cannot read archive member {member.name}")
            dest = target / name
            part = dest.with_name(dest.name + ".part")
            h = hashlib.sha256()
            try:
                with src, open(part, "wb") as out:
                    for block in iter(lambda: src.read(CHUNK), b""):
                        h.update(block)
                        out.write(block)
                if h.hexdigest() != spec["sha256"]:
                    raise FetchError(f"{member.name}: sha256 mismatch")
                os.replace(part, dest)
            except BaseException:
                _unlink(part)
                raise
            done.add(name)
    missing = sorted(set(model["files"]) - done)
    if missing:
        raise FetchError(f"archive lacks {', '.join(missing)}")


def fetch_model(model: dict, models_dir: Path, open_url: Optional[Callable] = None,
                log: Callable[[str], None] = _print) -> bool:
    """Make ``model``'s files present and verified. Returns True if something was downloaded."""
    target = models_dir / model["dir"]
    if target.is_symlink():
        raise FetchError(f"{target} is a symlink; refusing to write through it")
    target.mkdir(parents=True, exist_ok=True)
    bad = missing_files(model, models_dir, verify_hash=True)
    if not bad:
        log(f"{model['id']}: ok")
        return False
    kind = model.get("archive")
    if kind:
        log(f"{model['id']}: downloading {model['size'] / 1e6:.1f} MB")
        archive = target / (".download." + kind)
        try:
            download(model["url"], archive, model["size"], model["sha256"], open_url, log)
            extract(archive, kind, model, target)
        finally:
            _unlink(archive)
    else:
        for name in bad:  # only the files that are absent or wrong
            spec = model["files"][name]
            log(f"{model['id']}: downloading {name} ({spec['size'] / 1e6:.1f} MB)")
            download(spec["url"], target / name, spec["size"], spec["sha256"], open_url, log)
    bad = missing_files(model, models_dir, verify_hash=True)
    if bad:
        raise FetchError(f"{model['id']}: still missing {', '.join(bad)}")
    log(f"{model['id']}: ok")
    return True


def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--models-dir", type=Path, default=None,
                    help="where to put the models (default: <repo>/data/voice/models; "
                         "SKYGLASS_VOICE_DIR replaces data/voice)")
    ap.add_argument("--manifest", type=Path, default=MANIFEST, help=argparse.SUPPRESS)
    args = ap.parse_args(argv)
    models_dir = (args.models_dir or default_models_dir()).resolve()
    try:
        models = load_manifest(args.manifest)
        models_dir.mkdir(parents=True, exist_ok=True)
    except (FetchError, OSError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    total = sum(download_size(m) for m in models) / 1e6
    _print(f"models directory: {models_dir} ({len(models)} models, {total:.0f} MB to download at most)")
    failed = []
    for model in models:
        try:
            fetch_model(model, models_dir)
        except (FetchError, OSError, tarfile.TarError) as exc:
            print(f"error: {model['id']}: {exc}", file=sys.stderr)
            failed.append(model["id"])
    if failed:
        print(f"failed: {', '.join(failed)}", file=sys.stderr)
        return 1
    _print("all models present")
    return 0


if __name__ == "__main__":
    sys.exit(main())
