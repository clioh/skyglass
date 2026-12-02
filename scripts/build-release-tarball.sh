#!/bin/bash
#
# Builds the device release tarball from an already-built tree: the one file
# scripts/update.sh installs. Used by .github/workflows/release.yml (tagged
# releases) and scripts/dev-deploy.sh (pushing a working tree to a dev mirror),
# so both install exactly the same set of files.
#
# Usage:
#   ./scripts/build-release-tarball.sh <version> <outDir>
#
# Needs packages/backend/dist and packages/frontend/dist
# (npx turbo build --filter=@skyglass/backend --filter=@skyglass/frontend).
# Writes <outDir>/skyglass-v<version>.tar.gz and .tar.gz.sha256 and prints the
# tarball's path on stdout. The archive has no top-level folder (it is
# extracted straight into ~/SkyGlass) and must stay the only *.tar.gz asset of
# a release (packages/backend/src/services/updater.ts takes the first one).

set -euo pipefail

die() { printf '[ERROR] %s\n' "$*" >&2; exit 1; }

VERSION="${1:-}"
OUT_DIR="${2:-}"
[ -n "$VERSION" ] && [ -n "$OUT_DIR" ] || die "Usage: $0 <version> <outDir>"
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.+-]+)?$ ]] || die "Not a version (X.Y.Z or X.Y.Z-suffix): $VERSION"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"
ASSET="skyglass-v${VERSION}.tar.gz"

[ -f "$ROOT/packages/backend/dist/server.js" ] || die "packages/backend/dist/server.js is missing: build first"
[ -f "$ROOT/packages/frontend/dist/index.html" ] || die "packages/frontend/dist/index.html is missing: build first"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/skyglass-tarball.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
printf '%s\n' "$VERSION" > "$WORK/VERSION"

# COPYFILE_DISABLE: no ._ AppleDouble files when built on macOS
COPYFILE_DISABLE=1 tar -czf "$OUT_DIR/$ASSET" \
    --exclude=node_modules \
    --exclude=venv \
    --exclude=.venv \
    --exclude=face_data \
    --exclude=__pycache__ \
    --exclude=.pytest_cache \
    --exclude=.expo \
    --exclude=.turbo \
    --exclude=.DS_Store \
    --exclude='*.tsbuildinfo' \
    --exclude='*snapshot_*.jpg' \
    --exclude=.env \
    --exclude=.env.local \
    --exclude=packages/mobile \
    --exclude=packages/website \
    --exclude=packages/data \
    --exclude=config/config.yaml \
    -C "$ROOT" package.json package-lock.json turbo.json LICENSE packages scripts config docs \
    -C "$WORK" VERSION

# Fail fast if the archive is missing what update.sh/setup-pi.sh need
tar -tzf "$OUT_DIR/$ASSET" > "$WORK/contents.txt"
for f in package.json VERSION config/pm2.config.cjs scripts/update.sh scripts/setup-pi.sh \
         packages/backend/dist/server.js packages/frontend/dist/index.html \
         packages/presence/requirements.txt \
         packages/presence/models/face_detection_yunet_2023mar.onnx \
         scripts/install-voice.sh scripts/install-spotify.sh scripts/lib/addon.sh \
         scripts/release-signature.mjs scripts/lib/systemd-units.sh config/release-public-key.pem \
         packages/voice/listener.py packages/voice/fetch_models.py \
         packages/voice/requirements.txt packages/voice/models.json; do
    grep -qxE "(\./)?$f" "$WORK/contents.txt" || die "missing $f in $ASSET"
done
# Soloist is downloaded by each mirror (Spotify forbids redistributing it);
# the voice venv, speech models and API keys are per mirror (install-voice.sh)
if grep -qE '(^|/)(node_modules|venv|face_data)/|^(\./)?packages/(mobile|website)/|^(\./)?config/config\.yaml|^(\./)?data/|(^|/)soloist$|(^|/)api-key$' "$WORK/contents.txt"; then
    die "runtime state or unneeded packages leaked into $ASSET"
fi

if command -v sha256sum > /dev/null; then
    (cd "$OUT_DIR" && sha256sum "$ASSET" > "$ASSET.sha256")
else
    (cd "$OUT_DIR" && shasum -a 256 "$ASSET" > "$ASSET.sha256")
fi
printf '%s\n' "$OUT_DIR/$ASSET"
