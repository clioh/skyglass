#!/bin/bash
#
# Pushes this working tree to a development mirror over SSH, without a release
# and without touching the card: builds the backend and mirror UI here, packs
# the same tarball a release has (scripts/build-release-tarball.sh), copies it
# to the Pi and installs it with scripts/update.sh --apply-tarball. That is the
# path every customer update takes, so faces, layouts, config and paired phones
# are kept, and a build that doesn't come up healthy is rolled back
# (docs/UPDATES.md).
#
# Usage:
#   ./scripts/dev-deploy.sh [options]          (npm run deploy:dev)
#
#   --host HOST     Default skyglass.local
#   --user NAME     Default skyglass
#   --key FILE      SSH private key (default ~/.ssh/skyglass_ed25519 when it exists)
#   --dir PATH      Install directory on the Pi (default SkyGlass, in the home directory)
#   --skip-build    Pack the dist/ folders as they are
#   -h, --help
#
# Only for mirrors you can SSH into (scripts/reference-card.sh, or Raspberry Pi
# Imager with SSH on). Kit cards have SSH disabled; they update from GitHub
# Releases. Uncommitted changes are deployed too: the version says so
# (X.Y.Z-dev.<time>.<commit>[.dirty]).
#
# Dev builds aren't signed, so they are installed with --allow-unsigned.
# Changed systemd units are installed as with any update; new apt packages
# still need scripts/setup-pi.sh on the Pi.

set -euo pipefail

die() { printf '[ERROR] %s\n' "$*" >&2; exit 1; }
log_step() { printf '[STEP] %s\n' "$*" >&2; }

HOST="skyglass.local"
PI_USER="skyglass"
KEY=""
REMOTE_DIR="SkyGlass"
SKIP_BUILD=false

need_value() { [ "$#" -ge 2 ] && [ -n "$2" ] || die "$1 needs a value"; }

while [ "$#" -gt 0 ]; do
    case "$1" in
        --host) need_value "$@"; HOST="$2"; shift 2 ;;
        --user) need_value "$@"; PI_USER="$2"; shift 2 ;;
        --key) need_value "$@"; KEY="$2"; shift 2 ;;
        --dir) need_value "$@"; REMOTE_DIR="$2"; shift 2 ;;
        --skip-build) SKIP_BUILD=true; shift ;;
        -h|--help) sed -n '2,28p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 0 ;;
        *) die "Unknown argument: $1" ;;
    esac
done

[[ "$HOST" =~ ^[A-Za-z0-9._:-]+$ ]] || die "Not a host name: $HOST"
[[ "$PI_USER" =~ ^[a-z_][a-z0-9_-]*$ ]] || die "Not a user name: $PI_USER"
[[ "$REMOTE_DIR" =~ ^[A-Za-z0-9._/-]+$ ]] || die "--dir may only hold letters, digits, . _ - and /: $REMOTE_DIR"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [ -z "$KEY" ] && [ -f "$HOME/.ssh/skyglass_ed25519" ]; then KEY="$HOME/.ssh/skyglass_ed25519"; fi
SSH_OPTS=(-o ConnectTimeout=10 -o BatchMode=yes)
[ -z "$KEY" ] || SSH_OPTS+=(-i "$KEY")
TARGET="$PI_USER@$HOST"

log_step "Checking $TARGET..."
# shellcheck disable=SC2029
ssh "${SSH_OPTS[@]}" "$TARGET" "test -x '$REMOTE_DIR/scripts/update.sh'" \
    || die "Can't reach $TARGET, or $REMOTE_DIR/scripts/update.sh isn't there (run scripts/setup-pi.sh on the Pi first)"

BASE="$(node -p "require('./package.json').version")"
COMMIT="$(git rev-parse --short HEAD 2>/dev/null || echo nogit)"
DIRTY=""
[ -z "$(git status --porcelain 2>/dev/null)" ] || DIRTY=".dirty"
VERSION="$BASE-dev.$(date +%Y%m%d%H%M%S).$COMMIT$DIRTY"

if [ "$SKIP_BUILD" != true ]; then
    log_step "Building the backend and mirror UI..."
    npx turbo build --filter=@skyglass/backend --filter=@skyglass/frontend >&2
fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/skyglass-deploy.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
log_step "Packing $VERSION..."
TARBALL="$("$ROOT/scripts/build-release-tarball.sh" "$VERSION" "$WORK")"
SHA="$(awk 'NR == 1 {print $1}' "$TARBALL.sha256")"
REMOTE_TARBALL="/tmp/$(basename "$TARBALL")"

log_step "Copying $(du -h "$TARBALL" | awk '{print $1}') to $TARGET..."
scp "${SSH_OPTS[@]}" -q "$TARBALL" "$TARGET:$REMOTE_TARBALL"

log_step "Installing (services restart; a failed install rolls back)..."
status=0
# shellcheck disable=SC2029
ssh "${SSH_OPTS[@]}" "$TARGET" \
    "'$REMOTE_DIR/scripts/update.sh' --apply-tarball '$REMOTE_TARBALL' --sha256 '$SHA' --version '$VERSION' --allow-unsigned; s=\$?; rm -f '$REMOTE_TARBALL'; exit \$s" \
    || status=$?
[ "$status" -eq 0 ] || die "The install failed (exit $status); see $REMOTE_DIR/logs/update.log on the Pi"
printf '[INFO] %s is running %s\n' "$HOST" "$VERSION" >&2
