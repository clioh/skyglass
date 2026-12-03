#!/bin/bash
#
# Update failure tests on a real mirror (docs/UPDATES.md "Testing on a Pi";
# docs/PRE_LAUNCH_CHECKLIST.md §3 "Updates that fail"). Run from a computer
# that can SSH into a dev mirror (scripts/reference-card.sh, or Raspberry Pi
# Imager with SSH on). Kit cards have SSH off and can't be tested this way.
#
#   npm run test:update:pi -- [--host skyglass.local] [--power-loss]
#
# Builds the backend and mirror UI once, then packs and installs a series of
# releases with scripts/update.sh, the same path every customer update takes:
#
#   baseline      this tree plus a throwaway release key (--allow-unsigned)
#   signed        signed by that key, changes the watchdog unit: installs,
#                 the new unit is in /etc/systemd/system and the watchdog runs
#   unsigned      no .sig: refused, services never stopped
#   wrong-key     signed by another key: refused
#   tampered      changed after signing: refused
#   relabelled    a signed release installed as a newer version: refused
#   crash         backend exits 8 s after starting (and the release changes a
#                 unit): the health check rolls back code and unit
#   network-drop  lockfile changed, internet blackholed during the install:
#                 npm install fails, the offline rollback restores node_modules
#   power-loss    (only with --power-loss) hard reset (sysrq b, no sync) right
#                 after the install starts changing files: the next boot's
#                 update.sh --recover brings back the previous version
#                 (fast: --power-loss --only power-loss)
#
# After every scenario the mirror must answer /api/health and serve the UI,
# and config.yaml, paired phones and enrolled faces must be unchanged.
# At the end the working tree is deployed again with scripts/dev-deploy.sh
# and the throwaway key is removed (or replaced by the real one, if this tree
# has config/release-public-key.pem).
#
# Options: --host H --user U --key FILE (as dev-deploy.sh), --skip-build,
# --skip-network, --power-loss, --keep (leave the last test release installed),
# --only a,b (run only these scenarios; baseline and signed always run).
# Outputs: a summary on stdout; each install's output in the log dir it prints.

set -uo pipefail

HOST="skyglass.local"
PI_USER="skyglass"
KEY=""
SKIP_BUILD=false
SKIP_NETWORK=false
POWER_LOSS=false
KEEP=false
ONLY=""

die() { printf '[ERROR] %s\n' "$*" >&2; exit 2; }
step() { printf '\n[STEP] %s\n' "$*"; }
info() { printf '       %s\n' "$*"; }

while [ "$#" -gt 0 ]; do
    case "$1" in
        --host) HOST="${2:?}"; shift 2 ;;
        --user) PI_USER="${2:?}"; shift 2 ;;
        --key) KEY="${2:?}"; shift 2 ;;
        --skip-build) SKIP_BUILD=true; shift ;;
        --skip-network) SKIP_NETWORK=true; shift ;;
        --power-loss) POWER_LOSS=true; shift ;;
        --keep) KEEP=true; shift ;;
        --only) ONLY="${2:?}"; shift 2 ;;
        -h|--help) sed -n '2,40p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) die "Unknown argument: $1" ;;
    esac
done
[[ "$HOST" =~ ^[A-Za-z0-9._:-]+$ ]] || die "Not a host name: $HOST"
[[ "$PI_USER" =~ ^[a-z_][a-z0-9_-]*$ ]] || die "Not a user name: $PI_USER"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
cd "$ROOT"
if [ -z "$KEY" ] && [ -f "$HOME/.ssh/skyglass_ed25519" ]; then KEY="$HOME/.ssh/skyglass_ed25519"; fi
SSH_OPTS=(-o ConnectTimeout=10 -o BatchMode=yes -o ServerAliveInterval=10)
[ -z "$KEY" ] || SSH_OPTS+=(-i "$KEY")
TARGET="$PI_USER@$HOST"
REMOTE="SkyGlass"
RTMP="/tmp/skyglass-hwtest"

pi() { ssh "${SSH_OPTS[@]}" "$TARGET" "$@"; }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/skyglass-hwtest.XXXXXX")"
LOGS="$WORK/logs"
mkdir -p "$LOGS"
STAMP="$(date +%Y%m%d%H%M%S)"
BASE_VER="$(node -p "require('./package.json').version")"
want() { [ -z "$ONLY" ] || [[ ",$ONLY," == *",$1,"* ]]; }
ver() { printf '%s-hwtest.%s.%s' "$BASE_VER" "$STAMP" "$1"; }

PASS=0
FAIL=0
RESULTS=""
ok() { PASS=$((PASS + 1)); RESULTS="$RESULTS\n  PASS  $CURRENT: $1"; info "ok: $1"; }
bad() { FAIL=$((FAIL + 1)); RESULTS="$RESULTS\n  FAIL  $CURRENT: $1"; info "FAIL: $1"; }
check() { # check <description> <command...>
    local what="$1"; shift
    if "$@"; then ok "$what"; else bad "$what"; fi
}

NET_BLOCKED=false
unblock_network() {
    [ "$NET_BLOCKED" = true ] || return 0
    pi 'for r in 0.0.0.0/1 128.0.0.0/1; do sudo -n ip route del blackhole $r 2>/dev/null; done
        for r in ::/1 8000::/1; do sudo -n ip -6 route del blackhole $r 2>/dev/null; done; true'
    NET_BLOCKED=false
}
cleanup() {
    unblock_network
    # Keep the logs; never leave the throwaway private keys behind
    rm -rf "$WORK/trees" "$WORK/out" "$WORK"/*-priv.b64
}
trap cleanup EXIT

# ---------------------------------------------------------------- remote checks
remote_version() { pi "head -1 $REMOTE/VERSION" 2>/dev/null; }
backend_pid() { pi 'pm2 pid skyglass-backend' 2>/dev/null | tail -1 | tr -cd '0-9'; }
healthy() {
    # Up to 60 s: right after a rollback PM2 may still be starting the apps
    pi 'for i in $(seq 1 30); do
          curl -fsS -m 5 http://localhost:3001/api/health > /dev/null 2>&1 \
            && curl -fsS -m 5 http://localhost:3001/ 2>/dev/null | grep -qi "<html" && exit 0
          sleep 2
        done; exit 1'
}
runtime_fingerprint() {
    pi "cd $REMOTE && { sha256sum config/config.yaml data/paired-devices.json 2>/dev/null;
                       find packages/presence/face_data -type f 2>/dev/null | sort | xargs -r sha256sum; }"
}
log_mark() { pi "wc -l < $REMOTE/logs/update.log 2>/dev/null || echo 0" | tr -d ' '; }
log_since() { pi "tail -n +$(( $1 + 1 )) $REMOTE/logs/update.log"; }
log_has() { log_since "$1" | grep -q "$2"; }
no_update_state() { pi "test ! -e $REMOTE/.update-state && test ! -e $REMOTE/.update-lock"; }
unit_has() { pi "grep -q '$1' /etc/systemd/system/$2.service"; }
unit_lacks() { ! unit_has "$1" "$2"; }

# --------------------------------------------------------------- local packing
# The tree every test release starts from: this checkout with fresh dists,
# minus what never ships, plus the throwaway public key.
make_base_tree() {
    mkdir -p "$WORK/trees"
    rsync -a --exclude=node_modules --exclude=.git --exclude=venv --exclude=.venv \
        --exclude=face_data --exclude=.turbo --exclude=packages/mobile --exclude=packages/website \
        --exclude=packages/data --exclude=data --exclude=logs --exclude=config/config.yaml \
        --exclude='.update-*' --exclude=.backup \
        "$ROOT/" "$WORK/trees/base/"
    cp "$WORK/test-pub.pem" "$WORK/trees/base/config/release-public-key.pem"
}

# pack <name> <version> [mutator function]: prints the tarball path
pack() {
    local name="$1" version="$2" mutate="${3:-}"
    local tree="$WORK/trees/$name"
    rm -rf "$tree"
    cp -R "$WORK/trees/base" "$tree"
    if [ -n "$mutate" ]; then (cd "$tree" && "$mutate") || return 1; fi
    "$tree/scripts/build-release-tarball.sh" "$version" "$WORK/out/$name" 2> "$LOGS/pack-$name.log"
}

sign() { # sign <tarball> <version> [private key] [public key]
    local priv="${3:-$WORK/test-priv.b64}" pub="${4:-$WORK/test-pub.pem}"
    RELEASE_SIGNING_KEY="$(cat "$priv")" RELEASE_PUBLIC_KEY_FILE="$pub" \
        node "$ROOT/scripts/release-signature.mjs" sign "$1" "$2" > /dev/null
}

sha_of() { shasum -a 256 "$1" | awk '{print $1}'; }

# install <name> <tarball> <version> [extra update.sh args...]: sets RC
install() {
    local name="$1" tb="$2" version="$3"; shift 3
    local base sig_arg=""
    base="$(basename "$tb")"
    pi "mkdir -p $RTMP && rm -f $RTMP/*"
    scp "${SSH_OPTS[@]}" -q "$tb" "$TARGET:$RTMP/$base" || { RC=255; return; }
    if [ -f "$tb.sig" ]; then
        scp "${SSH_OPTS[@]}" -q "$tb.sig" "$TARGET:$RTMP/$base.sig" || { RC=255; return; }
        sig_arg="--signature $RTMP/$base.sig"
    fi
    pi "cd $REMOTE && ./scripts/update.sh --apply-tarball $RTMP/$base --sha256 $(sha_of "$tb") \
        --version $version $sig_arg $*" > "$LOGS/$name.out" 2>&1
    RC=$?
    info "update.sh exit $RC (output: $LOGS/$name.out)"
}

# install, but update.sh runs detached on the Pi and is waited for: for a
# scenario that may cut our SSH connection (it stays down while npm retries),
# so its output and exit code are read back afterwards instead of streamed.
install_detached() {
    local name="$1" tb="$2" version="$3"; shift 3
    local base sig_arg="" i
    base="$(basename "$tb")"
    pi "mkdir -p $RTMP && rm -f $RTMP/*"
    scp "${SSH_OPTS[@]}" -q "$tb" "$TARGET:$RTMP/$base" || { RC=255; return; }
    if [ -f "$tb.sig" ]; then
        scp "${SSH_OPTS[@]}" -q "$tb.sig" "$TARGET:$RTMP/$base.sig" || { RC=255; return; }
        sig_arg="--signature $RTMP/$base.sig"
    fi
    pi "cd $REMOTE || exit 1; nohup sh -c './scripts/update.sh --apply-tarball $RTMP/$base --sha256 $(sha_of "$tb") \
        --version $version $sig_arg $* > $RTMP/$name.out 2>&1; echo \$? > $RTMP/$name.rc' > /dev/null 2>&1 &" \
        || { RC=255; return; }
    RC=255
    for i in $(seq 1 240); do   # up to 20 min (npm install times out at 30, but fails fast offline)
        sleep 5
        if pi "test -s $RTMP/$name.rc" 2> /dev/null; then
            RC="$(pi "cat $RTMP/$name.rc" | tr -d '[:space:]')"
            break
        fi
    done
    pi "cat $RTMP/$name.out" > "$LOGS/$name.out" 2>&1 || true
    info "update.sh exit $RC (output: $LOGS/$name.out)"
}

# -------------------------------------------------------------------- mutators
watchdog_marker() { printf '\n# hwtest marker %s\n' "$1" >> config/systemd/skyglass-watchdog.service; }
mutate_signed() { watchdog_marker "A-$STAMP"; }
mutate_crash() {
    watchdog_marker "B-$STAMP"
    printf '\n// hwtest: crash a few seconds after starting\nsetTimeout(() => process.exit(1), 8000);\n' \
        >> packages/backend/dist/server.js
}
# A dependency that is nowhere in the tree (check: grep node_modules/left-pad
# package-lock.json), so npm install has to download it
NEW_DEP=left-pad
mutate_lockfile() {
    node -e '
      const fs = require("fs");
      const p = JSON.parse(fs.readFileSync("packages/backend/package.json", "utf8"));
      p.dependencies["left-pad"] = "1.3.0";
      fs.writeFileSync("packages/backend/package.json", JSON.stringify(p, null, 2) + "\n");'
    npm install --package-lock-only --ignore-scripts --no-audit --no-fund > /dev/null 2>&1
}

# ======================================================================= setup
step "Checking $TARGET"
pi "test -x $REMOTE/scripts/update.sh && sudo -n true" \
    || die "Can't reach $TARGET with passwordless sudo, or $REMOTE/scripts/update.sh is missing"
START_VERSION="$(remote_version)"
info "mirror is on v$START_VERSION"
healthy || die "The mirror isn't healthy before the test; fix that first"
RUNTIME_BEFORE="$(runtime_fingerprint)"

if [ "$SKIP_BUILD" != true ]; then
    step "Building the backend and mirror UI"
    npx turbo build --filter=@skyglass/backend --filter=@skyglass/frontend > "$LOGS/build.log" 2>&1 \
        || die "Build failed: $LOGS/build.log"
fi
node scripts/release-signature.mjs keygen "$WORK/test-pub.pem" > "$WORK/test-priv.b64"
node scripts/release-signature.mjs keygen "$WORK/other-pub.pem" > "$WORK/other-priv.b64"
make_base_tree

V0="$(ver 0)"; V1="$(ver 1)"; V2="$(ver 2)"; V3="$(ver 3)"; V4="$(ver 4)"; V5="$(ver 5)"

# =================================================================== scenarios
CURRENT=baseline
step "baseline: v$V0 with a throwaway release key (--allow-unsigned)"
TB="$(pack baseline "$V0")" || die "pack failed: $LOGS/pack-baseline.log"
install baseline "$TB" "$V0" --allow-unsigned
[ "$RC" -eq 0 ] || die "The baseline install failed (exit $RC): $LOGS/baseline.out"
check "on v$V0" test "$(remote_version)" = "$V0"
check "throwaway key installed" pi "cmp -s $REMOTE/config/release-public-key.pem - " < "$WORK/test-pub.pem"
check "healthy" healthy

CURRENT=signed
step "signed: v$V1, signed, changes the watchdog unit"
TB="$(pack signed "$V1" mutate_signed)" && sign "$TB" "$V1"
M="$(log_mark)"
install signed "$TB" "$V1"
check "update.sh exit 0" test "$RC" -eq 0
check "on v$V1" test "$(remote_version)" = "$V1"
check "update.log: Signature verified" log_has "$M" 'Signature verified'
check "update.log: unit installed" log_has "$M" 'systemd units changed: skyglass-watchdog'
check "new watchdog unit installed" unit_has "A-$STAMP" skyglass-watchdog
check "watchdog active" pi 'systemctl is-active --quiet skyglass-watchdog'
check "healthy" healthy

refused() { # refused <name> <tarball> <version>: must not stop services or change anything
    local pid_before
    pid_before="$(backend_pid)"
    install "$1" "$2" "$3"
    check "update.sh refused (exit $RC)" test "$RC" -ne 0
    check "still on v$V1" test "$(remote_version)" = "$V1"
    check "services never restarted (backend pid ${pid_before:-unknown})" \
        test -n "$pid_before" -a "$(backend_pid)" = "$pid_before"
    check "no update state left" no_update_state
}

if want unsigned; then
CURRENT=unsigned
step "unsigned: v$V2 without a .sig"
TB="$(pack unsigned "$V2")"
refused unsigned "$TB" "$V2"
check "says not signed" grep -q 'is not signed' "$LOGS/unsigned.out"
fi

if want wrong-key; then
CURRENT=wrong-key
step "wrong-key: v$V2 signed by another key"
TB="$(pack wrong-key "$V2")" && sign "$TB" "$V2" "$WORK/other-priv.b64" "$WORK/other-pub.pem"
refused wrong-key "$TB" "$V2"
check "says bad signature" grep -q 'Bad signature' "$LOGS/wrong-key.out"
fi

if want tampered; then
CURRENT=tampered
step "tampered: v$V2 changed after signing"
TB="$(pack tampered "$V2")" && sign "$TB" "$V2"
printf 'x' >> "$TB"
refused tampered "$TB" "$V2"
check "says bad signature" grep -q 'Bad signature' "$LOGS/tampered.out"
fi

if want relabelled; then
CURRENT=relabelled
step "relabelled: the signed v$V1 tarball offered as v$V2"
TB="$WORK/out/signed/skyglass-v$V1.tar.gz"
refused relabelled "$TB" "$V2"
check "says bad signature" grep -q 'Bad signature' "$LOGS/relabelled.out"
fi

if want crash; then
CURRENT=crash
step "crash: v$V3 backend exits 8 s after starting, and changes the watchdog unit"
TB="$(pack crash "$V3" mutate_crash)" && sign "$TB" "$V3"
M="$(log_mark)"
install crash "$TB" "$V3"
check "update.sh failed (exit $RC)" test "$RC" -ne 0
check "back on v$V1" test "$(remote_version)" = "$V1"
check "log: rolled back" bash -c "grep -q 'Rolled back to v$V1' '$LOGS/crash.out'"
check "previous watchdog unit restored" unit_has "A-$STAMP" skyglass-watchdog
check "crash release's unit gone" unit_lacks "B-$STAMP" skyglass-watchdog
check "no update state left" no_update_state
check "healthy" healthy
fi

if [ "$SKIP_NETWORK" != true ] && want network-drop; then
    CURRENT=network-drop
    step "network-drop: v$V4 changes the lockfile; the internet is blackholed"
    TB="$(pack network-drop "$V4" mutate_lockfile)" && sign "$TB" "$V4"
    # LAN routes are more specific than these, so SSH keeps working. A timer
    # removes them in 10 minutes in case this script dies.
    # Timer first, so a half-added set of routes is always removed
    NET_BLOCKED=true
    pi 'sudo -n systemd-run --quiet --on-active=600 /bin/sh -c "ip route del blackhole 0.0.0.0/1; ip route del blackhole 128.0.0.0/1; ip -6 route del blackhole ::/1; ip -6 route del blackhole 8000::/1"
        for r in 0.0.0.0/1 128.0.0.0/1; do sudo -n ip route add blackhole $r || exit 1; done
        for r in ::/1 8000::/1; do sudo -n ip -6 route add blackhole $r 2>/dev/null || true; done' \
        || bad "could not add the blackhole routes"

    check "internet unreachable" pi '! curl -fsS -m 5 https://registry.npmjs.org/ > /dev/null 2>&1'
    install_detached network-drop "$TB" "$V4"
    unblock_network
    check "update.sh failed (exit $RC)" test "$RC" -ne 0
    check "npm install failed" grep -q 'npm install failed' "$LOGS/network-drop.out"
    check "back on v$V1" test "$(remote_version)" = "$V1"
    check "node_modules restored (no $NEW_DEP)" pi "test ! -e $REMOTE/node_modules/$NEW_DEP && test ! -e $REMOTE/packages/backend/node_modules/$NEW_DEP"
    check "no update state left" no_update_state
    check "healthy" healthy
fi

if [ "$POWER_LOSS" = true ] && want power-loss; then
    CURRENT=power-loss
    step "power-loss: hard reset while v$V5 is being installed"
    TB="$(pack power-loss "$V5")" && sign "$TB" "$V5"
    base="$(basename "$TB")"
    BOOT_MARK="$(pi "wc -l < $REMOTE/logs/boot-mode.log 2>/dev/null || echo 0" | tr -d ' ')"
    pi "mkdir -p $RTMP && rm -f $RTMP/*"
    scp "${SSH_OPTS[@]}" -q "$TB" "$TB.sig" "$TARGET:$RTMP/"
    # "cd; nohup ... &", not "cd && nohup ... &": that would background the cd too
    pi "cd $REMOTE || exit 1; nohup ./scripts/update.sh --apply-tarball $RTMP/$base --sha256 $(sha_of "$TB") \
        --version $V5 --signature $RTMP/$base.sig > $RTMP/power-loss.out 2>&1 < /dev/null &
        for i in \$(seq 1 600); do
          grep -q '^phase=applying' .update-state 2>/dev/null && break
          sleep 0.1
        done
        sleep 1
        grep -q '^phase=' .update-state && echo 'resetting mid-install' && echo b | sudo -n tee /proc/sysrq-trigger" \
        > "$LOGS/power-loss.out" 2>&1
    info "$(head -1 "$LOGS/power-loss.out")"
    info "waiting for the mirror to come back..."
    sleep 20
    back=false
    for _ in $(seq 1 60); do
        if pi true 2> /dev/null; then back=true; break; fi
        sleep 5
    done
    check "mirror came back" test "$back" = true
    if [ "$back" = true ]; then
        for _ in $(seq 1 36); do no_update_state && break; sleep 5; done
        check "no update state left (boot recovered it)" no_update_state
        check "back on v$V1" test "$(remote_version)" = "$V1"
        check "boot ran --recover" pi "tail -n +$((BOOT_MARK + 1)) $REMOTE/logs/boot-mode.log | grep -q 'Interrupted update found'"
        check "healthy" healthy
    fi
fi

CURRENT=runtime
step "Runtime state"
check "config.yaml, paired phones and faces unchanged" test "$(runtime_fingerprint)" = "$RUNTIME_BEFORE"

# ===================================================================== restore
if [ "$KEEP" != true ]; then
    step "Putting this working tree back on the mirror"
    CURRENT=restore
    redeploy() {
        "$ROOT/scripts/dev-deploy.sh" --host "$HOST" --user "$PI_USER" ${KEY:+--key "$KEY"} --skip-build \
            > "$LOGS/restore.log" 2>&1
    }
    check "dev-deploy of this tree ($LOGS/restore.log)" redeploy
    if [ -f "$ROOT/config/release-public-key.pem" ]; then
        check "real release key back on the mirror" pi "cmp -s $REMOTE/config/release-public-key.pem -" \
            < "$ROOT/config/release-public-key.pem"
    else
        pi "rm -f $REMOTE/config/release-public-key.pem"
    fi
    check "healthy" healthy
    info "mirror is on v$(remote_version)"
fi

printf '\n== Update failure tests on %s: %d passed, %d failed ==%b\n' "$HOST" "$PASS" "$FAIL" "$RESULTS"
printf 'Logs: %s\n' "$LOGS"
[ "$FAIL" -eq 0 ]
