# shellcheck shell=bash
#
# Shared helpers for the opt-in add-on installers (sourced by
# scripts/install-spotify.sh and scripts/install-voice.sh; bash 3.2 safe,
# because macOS still ships it as /bin/bash). Callers define die, log_info
# and log_warn before sourcing this.

# Run "$@" (a command or a shell function) with output to $2, killed after $1
# seconds (exit 124). No GNU timeout(1) on macOS. It runs in its own process
# group (job control on just for that fork), so a timeout kills everything it
# started, and nothing it started outlives it. ADDON_CHILD holds its pid
# (= group id) meanwhile, for addon_kill_child.
ADDON_CHILD=""
addon_run_limited() {
    local secs="$1" out="$2" pid ticks=0 rc=0
    shift 2
    set -m
    "$@" > "$out" 2>&1 < /dev/null &
    pid=$!
    set +m
    ADDON_CHILD="$pid"
    while kill -0 "$pid" 2> /dev/null; do
        if [ "$ticks" -ge $((secs * 10)) ]; then
            kill -9 -- "-$pid" 2> /dev/null || kill -9 "$pid" 2> /dev/null || true
            wait "$pid" 2> /dev/null || true
            addon_reap_group "$pid"
            ADDON_CHILD=""
            return 124
        fi
        sleep 0.1
        ticks=$((ticks + 1))
    done
    wait "$pid" 2> /dev/null || rc=$?
    addon_reap_group "$pid"
    ADDON_CHILD=""
    return "$rc"
}

# From an EXIT trap: stop a running addon_run_limited child's whole group
# (it is not in the caller's process group, so a signal to that misses it)
addon_kill_child() {
    [ -n "$ADDON_CHILD" ] || return 0
    addon_reap_group "$ADDON_CHILD"
    ADDON_CHILD=""
}

# Kill what is left of process group $1 and wait until it is gone (~10 s)
addon_reap_group() {
    local i=0
    kill -9 -- "-$1" 2> /dev/null || return 0
    while kill -0 -- "-$1" 2> /dev/null && [ "$i" -lt 100 ]; do
        sleep 0.1
        i=$((i + 1))
    done
    return 0
}

# Locks are symlinks whose target is the holder's pid: creating one is a
# single atomic symlink(2), so a lock never exists without its pid.
addon_lock_pid() {
    readlink "$1" 2> /dev/null || true
}

# Creates lock $1 for this process; fails if it exists
addon_make_lock() {
    ln -sn "$$" "$1" 2> /dev/null
}

# addon_take_lock <lock> <name>: one run of installer <name> at a time. Dies
# if a live run holds <lock>; takes over a lock whose holder died.
addon_take_lock() {
    local lock="$1" name="$2" pid breaker="$1.break"
    local busy="Another $2 is running; try again when it has finished"
    if ! addon_make_lock "$lock"; then
        pid="$(addon_lock_pid "$lock")"
        if [ -n "$pid" ] && kill -0 "$pid" 2> /dev/null; then
            die "Another $name is running (pid $pid); try again when it has finished"
        fi
        # Stale: its holder died. Take it over only while holding the
        # breaker, and only if the same dead pid still holds it, so a lock a
        # live run holds is never removed.
        if ! addon_make_lock "$breaker"; then
            pid="$(addon_lock_pid "$breaker")"
            if [ -z "$pid" ] || ! kill -0 "$pid" 2> /dev/null; then
                # Its holder died within the takeover; clear it for the next run
                rm -f "$breaker"
            fi
            die "$busy"
        fi
        if [ "$(addon_lock_pid "$lock")" != "$pid" ]; then
            rm -f "$breaker"
            die "$busy"
        fi
        rm -f "$lock"
        if ! addon_make_lock "$lock"; then
            rm -f "$breaker"
            die "$busy"
        fi
        rm -f "$breaker"
    fi
}

# addon_release_lock <lock>: removes it only if this process holds it (never
# one another run took over)
addon_release_lock() {
    if [ "$(addon_lock_pid "$1")" = "$$" ]; then
        rm -f "$1"
    fi
    return 0
}

# addon_set_enabled <config.yaml> <block> <true|false> <project dir>
#
# Sets <block>.enabled in config.yaml, editing only that line (or adding it),
# so comments and every other setting stay as they are. The result is checked
# with the backend's own YAML parser (when installed) before it replaces the
# file, by rename, so a failure leaves config.yaml as it was. Returns 0 when
# it changed the file, 10 when the value was already set (or, for false, the
# block or key is absent, which the default.yaml false covers); dies on errors.
addon_set_enabled() {
    local cfg="$1" block="$2" value="$3" project="$4"
    local tmp="$cfg.$block-tmp" rc=0
    rm -f "$tmp" || die "Could not remove $tmp"
    [ -f "$cfg" ]|| die "$cfg not found. Install SkyGlass and finish setup first (scripts/setup-pi.sh, then the phone app)"
    command -v python3 > /dev/null 2>&1 || die "python3 not found"

    python3 -I - "$cfg" "$tmp" "$block" "$value" << 'PY' || rc=$?
import os
import re
import sys

src, dst, block, value = sys.argv[1:5]
with open(src, encoding='utf-8') as f:
    lines = f.read().split('\n')

top = re.compile(r'^' + re.escape(block) + r'\s*:\s*(?P<rest>[^#]*?)\s*(#.*)?$')
start = next((i for i, l in enumerate(lines) if top.match(l)), None)

if start is None:
    if value == 'false':
        sys.exit(10)  # absent = the default (false)
    while lines and lines[-1] == '':
        lines.pop()
    lines += ['', block + ':', '  enabled: ' + value, '']
else:
    rest = top.match(lines[start]).group('rest')
    if rest in ('', 'null', '~', '{}'):
        if rest:
            if value == 'false':
                sys.exit(10)
            lines[start] = block + ':'
    else:
        sys.stderr.write('%s: in %s is written inline (%r); write it as a block '
                         '(%s:, then "  enabled: %s" on its own line)\n'
                         % (block, src, rest, block, value))
        sys.exit(2)
    end = start + 1
    while end < len(lines) and (lines[end].strip() == '' or lines[end][:1] in (' ', '\t')
                                or lines[end].lstrip().startswith('#')):
        end += 1
    body = [i for i in range(start + 1, end)
            if lines[i].strip() and not lines[i].lstrip().startswith('#')]
    indent = re.match(r'^(\s*)', lines[body[0]]).group(1) if body else '  '
    key = re.compile(r'^' + re.escape(indent) + r'enabled\s*:\s*(?P<val>[^#]*?)(?P<c>\s+#.*)?$')
    hit = next((i for i in body if key.match(lines[i])), None)
    if hit is None:
        if value == 'false':
            sys.exit(10)
        lines.insert(start + 1, indent + 'enabled: ' + value)
    elif key.match(lines[hit]).group('val') == value:
        sys.exit(10)  # already set
    else:
        lines[hit] = indent + 'enabled: ' + value + (key.match(lines[hit]).group('c') or '')

with open(dst, 'w', encoding='utf-8') as f:
    f.write('\n'.join(lines))
os.chmod(dst, os.stat(src).st_mode & 0o7777)
PY
    case "$rc" in
        0) ;;
        10) return 10 ;;
        *)
            rm -f "$tmp"
            die "Could not update $cfg"
            ;;
    esac

    # Check the result with the backend's own YAML parser when it is installed
    rc=0
    node -e '
        let Y;
        try { Y = require("module").createRequire(process.argv[1])("yaml"); } catch { process.exit(4); }
        let d;
        try { d = Y.parse(require("fs").readFileSync(process.argv[2], "utf8")); } catch (e) {
            console.error(String(e.message).split("\n")[0]); process.exit(2);
        }
        const b = d && d[process.argv[3]];
        process.exit(b && b.enabled === (process.argv[4] === "true") ? 0 : 3);
    ' "$project/packages/backend/package.json" "$tmp" "$block" "$value" 2> /dev/null || rc=$?
    case "$rc" in
        0) ;;
        4 | 127) log_warn "Could not check the YAML (node or the yaml package missing); writing it anyway" ;;
        *)
            rm -f "$tmp"
            die "The edited $cfg did not parse with $block.enabled: $value (left unchanged). Check its $block: block"
            ;;
    esac

    # Callers run this as `addon_set_enabled ... || rc=$?`, where set -e is
    # off, so every step checks its own result
    mv -f "$tmp" "$cfg" || die "Could not replace $cfg"
    return 0
}
