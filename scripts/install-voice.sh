#!/bin/bash
#
# SkyGlass: voice assistant (opt-in add-on, like install-spotify.sh)
#
# Creates the Python venv for packages/voice (packages/voice/venv), downloads
# the speech models into data/voice/models, optionally stores an Anthropic API
# key in data/voice/api-key and turns on voice.enabled in config/config.yaml.
# The backend then runs packages/voice/listener.py as its own child process
# (not a PM2 app, not a system service). Never run by setup-pi.sh, never in
# the kit image; updates keep the venv and data/voice/.
#
# Usage:
#   ./scripts/install-voice.sh                    # install, enable, restart the backend
#   ./scripts/install-voice.sh --key-file <path>  # same, Anthropic API key read from a file
#   ./scripts/install-voice.sh --no-key           # same, without asking for a key
#   ./scripts/install-voice.sh --remove-key       # delete the stored API key
#   ./scripts/install-voice.sh --config-only      # only set voice.enabled: true
#   ./scripts/install-voice.sh --disable          # set voice.enabled: false, restart
#                                                 # the backend; files stay
#   ./scripts/install-voice.sh --uninstall [--yes]  # disable, then delete the venv
#                                                 # and data/voice (models, key)
#   ./scripts/install-voice.sh --check            # run the listener's self-check and
#                                                 # list audio devices; changes nothing
#   ./scripts/install-voice.sh --refresh          # pip install + models + self-check
#                                                 # of an installed venv, no prompts,
#                                                 # no config change, no restart (run
#                                                 # by scripts/update.sh)
#
# Run as the user that runs SkyGlass (PM2), not with sudo; it never calls
# sudo and prints the apt line for anything missing. Safe to interrupt and
# run again: each step checks first and only changes what is missing.
#
# Platforms: 64-bit Raspberry Pi OS (Bookworm or Trixie), macOS on Apple
# silicon (dev machines).
#

set -euo pipefail

# update.sh runs --refresh with whatever PATH PM2 gave the backend
PATH="${PATH:-}:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
CONFIG_FILE="${SKYGLASS_CONFIG_FILE:-$PROJECT_DIR/config/config.yaml}"
VOICE_SRC="$PROJECT_DIR/packages/voice"
# Contract with the backend (both git-ignored, both survive updates):
#   packages/voice/venv/  the listener's Python
#   data/voice/models/    speech models (fetch_models.py, models.json)
#   data/voice/api-key    the owner's optional Anthropic key, one line, mode 600
VENV="${SKYGLASS_VOICE_VENV:-$VOICE_SRC/venv}"
VOICE_DIR="${SKYGLASS_VOICE_DIR:-$PROJECT_DIR/data/voice}"
MODELS_DIR="$VOICE_DIR/models"
KEY_FILE="$VOICE_DIR/api-key"
LOCK="$VOICE_DIR/.install-lock"
BACKEND_APP="skyglass-backend"
# Interpreter the venv is made from
BASE_PYTHON="${SKYGLASS_VOICE_BASE_PYTHON:-python3}"
MIN_PYTHON="3.11"
MIN_FREE_MB=1536 # models + wheels, with room to spare
CHECK_TIMEOUT=120 # s for listener.py --check (checks imports and model files)
# Prebuilt wheels from PyPI only. No piwheels: it mostly serves 32-bit Pi
# builds, and every pinned package publishes linux aarch64 and macOS arm64
# wheels on PyPI. Next step: --require-hashes (needs per-platform hashes).
PYPI_URL="https://pypi.org/simple"

if [ -t 1 ]; then
    RED='\033[0;31m'
    GREEN='\033[0;32m'
    YELLOW='\033[1;33m'
    NC='\033[0m'
else
    RED='' GREEN='' YELLOW='' NC=''
fi

log_info() { echo -e "${GREEN}[INFO]${NC} $1"; }
log_warn() { echo -e "${YELLOW}[WARN]${NC} $1"; }
log_error() { echo -e "${RED}[ERROR]${NC} $1" >&2; }
die() {
    log_error "$1"
    exit 1
}

usage() {
    sed -n '2,/^$/p' "${BASH_SOURCE[0]}" | sed -e 's/^# \{0,1\}//' -e '/^$/d'
}

# shellcheck source-path=SCRIPTDIR source=lib/addon.sh
. "$SCRIPT_DIR/lib/addon.sh"

MODE=install
KEY_SOURCE=""
NO_KEY=false
ASSUME_YES=false
set_mode() {
    [ "$MODE" = install ] || die "$1 cannot be combined with another mode (see --help)"
    MODE="$2"
}
while [ $# -gt 0 ]; do
    case "$1" in
        --config-only) set_mode "$1" config ;;
        --disable) set_mode "$1" disable ;;
        --uninstall) set_mode "$1" uninstall ;;
        --check) set_mode "$1" check ;;
        --refresh) set_mode "$1" refresh ;;
        --remove-key) set_mode "$1" remove-key ;;
        --no-key) NO_KEY=true ;;
        -y | --yes) ASSUME_YES=true ;;
        --key-file)
            [ $# -ge 2 ] && [ -n "$2" ] || die "--key-file needs a path"
            KEY_SOURCE="$2"
            shift
            ;;
        --key-file=*)
            KEY_SOURCE="${1#--key-file=}"
            [ -n "$KEY_SOURCE" ] || die "--key-file needs a path"
            ;;
        -h | --help)
            usage
            exit 0
            ;;
        *) die "Unknown option: $1 (see --help)" ;;
    esac
    shift
done
if { [ -n "$KEY_SOURCE" ] || [ "$NO_KEY" = true ]; } && [ "$MODE" != install ]; then
    die "--key-file and --no-key only go with a full install"
fi
[ -z "$KEY_SOURCE" ] || [ "$NO_KEY" = false ] || die "--key-file and --no-key exclude each other"
[ "$ASSUME_YES" = false ] || [ "$MODE" = uninstall ] || die "--yes only goes with --uninstall"

# rm -rf targets: refuse anything that is not plainly ours
case "$VENV" in */venv | */.venv) ;; *) die "SKYGLASS_VOICE_VENV must end in /venv: $VENV" ;; esac
case "$VOICE_DIR" in */voice) ;; *) die "SKYGLASS_VOICE_DIR must end in /voice: $VOICE_DIR" ;; esac

CHANGED=false
HAVE_LOCK=false
KEY_VALUE=""

cleanup() {
    addon_kill_child
    if [ "$HAVE_LOCK" = true ]; then
        # Left by this run if it was interrupted
        rm -f "$VOICE_DIR"/.api-key.* "$VOICE_DIR"/.out.* 2> /dev/null || true
        addon_release_lock "$LOCK"
    fi
    return 0
}
trap cleanup EXIT
# Signals exit through the EXIT trap (update.sh stops a timed-out --refresh
# with TERM to its process group)
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

# ------------------------------------------------------------ helpers

ensure_voice_dir() {
    mkdir -p "$VOICE_DIR"
    # Holds the API key
    chmod 700 "$VOICE_DIR"
}

take_lock() {
    addon_take_lock "$LOCK" install-voice.sh
    HAVE_LOCK=true
    # Left by an interrupted run (we hold the lock, so nobody is using them)
    rm -f "$VOICE_DIR"/.api-key.* "$VOICE_DIR"/.out.*
}

# Runs the venv's python on packages/voice/$1 (cwd packages/voice, as the
# backend does), with the data dir the backend passes
voice_py() {
    local script="$1"
    shift
    (cd "$VOICE_SRC" && SKYGLASS_VOICE_DIR="$VOICE_DIR" exec "$VENV/bin/python" "$script" "$@")
}

# config.yaml: prints <block>.<key> as written (quotes removed), or nothing
config_value() {
    [ -f "$CONFIG_FILE" ] || return 0
    python3 -I - "$CONFIG_FILE" "$1" "$2" << 'PY' 2> /dev/null || true
import re
import sys

path, block, key = sys.argv[1:4]
lines = open(path, encoding='utf-8').read().split('\n')
inside = False
for line in lines:
    if re.match(r'^' + re.escape(block) + r'\s*:', line):
        inside = True
        continue
    if inside and line.strip() and not line[:1].isspace() and not line.lstrip().startswith('#'):
        break
    m = re.match(r'^\s+' + re.escape(key) + r'\s*:\s*(.*?)\s*(\s#.*)?$', line) if inside else None
    if m:
        print(m.group(1).strip('\'"'))
        break
PY
}

voice_enabled() {
    [ "$(config_value voice enabled)" = true ]
}

# ------------------------------------------------------------ checks

MISSING_APT=""
need_apt() {
    case " $MISSING_APT " in *" $1 "*) ;; *) MISSING_APT="${MISSING_APT:+$MISSING_APT }$1" ;; esac
}

check_platform() {
    [ "$(id -u)" -ne 0 ] || die "Run this as the user that runs SkyGlass (PM2), not as root or with sudo"
    local arch codename=""
    case "$(uname -s)" in
        Linux)
            if command -v dpkg > /dev/null 2>&1; then
                # userland, not kernel: 32-bit Pi OS runs a 64-bit kernel
                arch="$(dpkg --print-architecture)"
            else
                arch="$(uname -m)"
            fi
            case "$arch" in
                arm64 | aarch64) ;;
                amd64 | x86_64) log_warn "x86_64 Linux: not a mirror, but the listener runs here for development" ;;
                *) die "The voice assistant needs 64-bit Raspberry Pi OS (this is $arch). Reflash with Raspberry Pi OS (64-bit)" ;;
            esac
            if [ -r /etc/os-release ]; then
                # shellcheck disable=SC1091 # only exists on Linux
                codename="$(. /etc/os-release && echo "${VERSION_CODENAME:-}")"
            fi
            case "$codename" in
                bookworm | trixie) log_info "Raspberry Pi OS / Debian $codename ($arch)" ;;
                *) log_warn "Untested OS release '${codename:-unknown}' (tested: bookworm, trixie); continuing" ;;
            esac
            ;;
        Darwin)
            [ "$(uname -m)" = arm64 ] || die "On macOS the voice assistant is supported on Apple silicon only"
            log_info "macOS $(sw_vers -productVersion 2> /dev/null || true) (development machine)"
            ;;
        *) die "The voice assistant runs on 64-bit Raspberry Pi OS (or macOS for development), not $(uname -s)" ;;
    esac
}

check_python() {
    local v
    if ! command -v "$BASE_PYTHON" > /dev/null 2>&1; then
        [ "$(uname -s)" = Darwin ] && die "$BASE_PYTHON not found. Install Python $MIN_PYTHON or newer (brew install python)"
        need_apt python3
        need_apt python3-venv
        return
    fi
    v="$("$BASE_PYTHON" -c 'import sys; print("%d.%d" % sys.version_info[:2])')" || die "$BASE_PYTHON does not run"
    if ! "$BASE_PYTHON" -c 'import sys; sys.exit(sys.version_info[:2] < tuple(int(x) for x in sys.argv[1].split(".")))' "$MIN_PYTHON"; then
        die "The voice assistant needs Python $MIN_PYTHON or newer; $BASE_PYTHON is $v. Use a newer Raspberry Pi OS, or point SKYGLASS_VOICE_BASE_PYTHON at a newer python3"
    fi
    # pip needs TLS for PyPI (a self-built Python can lack the ssl module)
    "$BASE_PYTHON" -c 'import ssl' > /dev/null 2>&1 \
        || die "$BASE_PYTHON has no ssl module, so pip cannot reach PyPI over HTTPS. Use the system python3 or one built with OpenSSL"
    # Debian splits venv's pip bootstrap into python3-venv
    if ! "$BASE_PYTHON" -c 'import ensurepip, venv' > /dev/null 2>&1; then
        [ "$(uname -s)" = Darwin ] && die "$BASE_PYTHON has no venv module; install Python from python.org or Homebrew"
        need_apt python3-venv
        return
    fi
    log_info "Python $v"
}

# PortAudio (the listener's audio I/O) and the user's sound server
check_audio() {
    [ "$(uname -s)" = Linux ] || return 0 # the macOS wheels bundle PortAudio
    if ldconfig -p 2> /dev/null | grep -q 'libportaudio\.so\.2'; then
        log_info "PortAudio found"
    else
        need_apt libportaudio2
    fi
    local rt="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}" pipewire=false
    if [ -S "$rt/pipewire-0" ] || [ -S "$rt/pulse/native" ]; then
        log_info "PipeWire/PulseAudio is running for $(id -un)"
        [ -S "$rt/pipewire-0" ] && pipewire=true
    elif command -v pipewire > /dev/null 2>&1 || command -v pulseaudio > /dev/null 2>&1; then
        log_warn "PipeWire/PulseAudio is installed but not running for $(id -un) right now (no socket in $rt). The listener needs it; on Raspberry Pi OS it starts with the desktop session the kiosk uses"
        command -v pipewire > /dev/null 2>&1 && pipewire=true
    else
        need_apt pipewire
        need_apt pipewire-pulse
        need_apt wireplumber
        pipewire=true
    fi
    # PortAudio talks ALSA; with PipeWire, pipewire-alsa routes ALSA's
    # "default" device through it (PulseAudio has its own ALSA plugin). Only
    # asked for where dpkg can tell (Debian / Raspberry Pi OS).
    if [ "$pipewire" = true ] && command -v dpkg-query > /dev/null 2>&1 \
        && ! dpkg-query -W -f='${Status}' pipewire-alsa 2> /dev/null | grep -q 'install ok installed'; then
        need_apt pipewire-alsa
    fi
}

# One apt line for everything missing, then stop (this script never sudos)
stop_if_missing_apt() {
    [ -n "$MISSING_APT" ] || return 0
    die "Missing system packages. Install them, then run this again:
    sudo apt install $MISSING_APT"
}

check_sources() {
    local f
    for f in listener.py fetch_models.py requirements.txt; do
        [ -f "$VOICE_SRC/$f" ] || die "$VOICE_SRC/$f is missing; this SkyGlass install has no voice assistant (update first)"
    done
    check_requirements "$VOICE_SRC/requirements.txt"
}

# requirements.txt may only pin packages: name==version, optionally with
# [extras], an environment marker and --hash= options. No options that change
# where packages come from or pull in other files (-i, -f, -r, -c, -e, ...),
# no direct references (name @ url, bare URLs, git+, file:).
check_requirements() {
    local problem
    problem="$(python3 -I - "$1" << 'PY'
import re
import sys

pin = re.compile(r'^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?(?:\[[A-Za-z0-9._,-]+\])?'
                 r'==[0-9][A-Za-z0-9.!+_-]*$')
hash_opt = re.compile(r'^--hash=[a-z0-9]+:[0-9a-fA-F]+$')
logical, start = '', 0
lines = open(sys.argv[1], encoding='utf-8').read().split('\n')
for n, raw in enumerate(lines, 1):
    line = re.sub(r'(^|\s)#.*$', '', raw).rstrip()
    if not logical:
        start = n
    if line.endswith('\\'):
        logical += line[:-1] + ' '
        continue
    logical += line
    entry, logical = logical.strip(), ''
    if not entry:
        continue
    words = entry.split()
    spec, opts = [], []
    for w in words:
        (opts if w.startswith('-') else spec).append(w)
    spec = ' '.join(spec)
    req, _, marker = spec.partition(';')
    req = req.replace(' ', '')
    bad = (not pin.match(req) or '@' in marker or '://' in marker
           or any(not hash_opt.match(o) for o in opts))
    if bad:
        print('line %d: %s' % (start, entry[:120]))
        sys.exit(0)
PY
)" || die "Could not read $1"
    [ -z "$problem" ] || die "$1 may only pin packages (name==version), $problem. Refusing to install from it"
}

check_disk() {
    local kb
    kb="$(df -Pk "$VOICE_DIR" 2> /dev/null | awk 'NR == 2 {print $4}')"
    case "$kb" in '' | *[!0-9]*) return 0 ;; esac
    if [ "$kb" -lt $((MIN_FREE_MB * 1024)) ]; then
        log_warn "Only $((kb / 1024)) MB free; the venv and speech models need about $MIN_FREE_MB MB. The install may run out of space"
    fi
}

# ------------------------------------------------------------ venv and models

venv_ok() {
    [ -x "$VENV/bin/python" ] || return 1
    "$VENV/bin/python" -c 'import sys, pip; sys.exit(sys.version_info[:2] < tuple(int(x) for x in sys.argv[1].split(".")))' \
        "$MIN_PYTHON" > /dev/null 2>&1
}

ensure_venv() {
    if venv_ok; then
        log_info "Python venv found ($VENV)"
        return
    fi
    if [ -e "$VENV" ]; then
        log_warn "$VENV is broken or too old; creating it again"
        rm -rf "${VENV:?}"
    fi
    log_info "Creating the Python venv ($VENV)..."
    "$BASE_PYTHON" -m venv "$VENV" < /dev/null || die "python3 -m venv failed"
    venv_ok || die "The new venv at $VENV does not run"
    CHANGED=true
}

# pip with nothing from the environment: every PIP_* variable unset (pip.conf
# too: PIP_CONFIG_FILE=/dev/null loads no config file), python -I (no
# PYTHONPATH, user site or cwd), prebuilt wheels only (no package build code
# runs here), PyPI over HTTPS only. Never reads the terminal (it would swallow
# typed-ahead key input). Output goes to $1.
run_pip() {
    local out="$1" v
    shift
    (
        for v in $(compgen -e); do
            case "$v" in PIP_*) unset "$v" ;; esac
        done
        export PIP_CONFIG_FILE=/dev/null
        exec "$VENV/bin/python" -I -m pip install --quiet --progress-bar off --no-input \
            --disable-pip-version-check --only-binary :all: --index-url "$PYPI_URL" "$@"
    ) > "$out" 2>&1 < /dev/null
}

# Explains a failed run_pip from its output in $1, then dies
pip_failed() {
    local out="$1" what="$2" pkg pyver
    pkg="$(sed -n 's/.*No matching distribution found for \([^ ]*\).*/\1/p' "$out" | head -n 1)"
    # pip says the same when it never reached the index (offline, TLS)
    if grep -Eq 'Could not fetch URL|Retrying \(|SSLError|NewConnectionError|ConnectTimeout|ProxyError' "$out"; then
        pkg=""
    fi
    if [ -n "$pkg" ]; then
        pyver="$("$VENV/bin/python" -c 'import sys; print("%d.%d" % sys.version_info[:2])' 2> /dev/null || echo '?')"
        rm -f "$out"
        die "No prebuilt package (wheel) of $pkg for Python $pyver on $(uname -s) $(uname -m), and SkyGlass does not build packages from source on the mirror. Use 64-bit Raspberry Pi OS (Bookworm or Trixie), or report this pin"
    fi
    log_error "$what failed:"
    tail -n 15 "$out" | sed 's/^/    /' >&2
    rm -f "$out"
    die "$what failed (network?). Run this again; it picks up where it stopped"
}

pip_install() {
    local out
    log_info "Installing the listener's Python packages (a few minutes the first time)..."
    out="$(mktemp "$VOICE_DIR/.out.XXXXXX")"
    run_pip "$out" --upgrade pip || pip_failed "$out" "Upgrading pip in the venv"
    run_pip "$out" -r "$VOICE_SRC/requirements.txt" || pip_failed "$out" "pip install -r packages/voice/requirements.txt"
    rm -f "$out"
}

fetch_models() {
    log_info "Fetching the speech models into $MODELS_DIR (checksums pinned in models.json)..."
    voice_py fetch_models.py --models-dir "$MODELS_DIR" < /dev/null \
        || die "Downloading the speech models failed (network?). Run this again; finished files are kept"
}

# listener.py --check must pass before voice is enabled
run_check() {
    local out rc=0
    out="$(mktemp "$VOICE_DIR/.out.XXXXXX")"
    addon_run_limited "$CHECK_TIMEOUT" "$out" voice_py listener.py --check || rc=$?
    if [ "$rc" -eq 0 ]; then
        log_info "Listener self-check passed: $(tail -n 1 "$out")"
        rm -f "$out"
        return 0
    fi
    [ "$rc" -eq 124 ] && log_error "listener.py --check did not finish within ${CHECK_TIMEOUT}s"
    log_error "listener.py --check failed (exit $rc):"
    tail -n 15 "$out" | sed 's/^/    /' >&2
    rm -f "$out"
    return 1
}

# Prints the audio devices; warns (never fails) when there is no microphone
show_devices() {
    local out rc=0 inputs
    out="$(mktemp "$VOICE_DIR/.out.XXXXXX")"
    addon_run_limited 30 "$out" voice_py listener.py --list-devices --json || rc=$?
    if [ "$rc" -ne 0 ]; then
        log_warn "listener.py --list-devices failed (exit $rc); check the audio devices later with --check"
        rm -f "$out"
        return 0
    fi
    # JSON {"inputs": [{"name": ...}, ...], "outputs": [...]} is summarised
    # (and an empty inputs list warned about); anything else is shown as is
    inputs="$("$VENV/bin/python" -I - "$out" << 'PY' || echo unknown
import json
import sys

try:
    d = json.loads(open(sys.argv[1], encoding='utf-8').read())
    assert isinstance(d, dict) and isinstance(d.get('inputs'), list)
except Exception:
    print('unknown')
    sys.exit(0)
for kind in ('inputs', 'outputs'):
    names = [x.get('name', '?') if isinstance(x, dict) else str(x) for x in d.get(kind) or []]
    print('%s: %s' % (kind[:-1].capitalize(), ', '.join(names) or 'none'), file=sys.stderr)
print(len(d.get('inputs') or []))
PY
)"
    case "$inputs" in
        unknown) sed 's/^/    /' "$out" ;;
        0) log_warn "No microphone found. Plug in a USB microphone (any time; the mirror shows a hint until it hears one)" ;;
    esac
    rm -f "$out"
    log_info "To pick devices, set voice.input_device / voice.output_device in $CONFIG_FILE (names as listed above)"
}

# ------------------------------------------------------------ API key

# Anthropic keys: sk-ant-..., one token
key_is_valid() {
    # Same shape check as the backend (PUT /api/voice/api-key) and the phone app
    # (sk-ant- plus 16 to 500 printable, non-space ASCII characters). The length is
    # tested apart: ERE repeat counts stop at 255.
    local LC_ALL=C
    [ "${#1}" -ge 23 ] && [ "${#1}" -le 507 ] && [[ "$1" =~ ^sk-ant-[!-~]+$ ]]
}

read_key_source() {
    local key=""
    [ -f "$KEY_SOURCE" ] && [ -r "$KEY_SOURCE" ] || die "Key file $KEY_SOURCE not found or not readable"
    IFS= read -r key < "$KEY_SOURCE" || true
    key="${key//[[:space:]]/}"
    key_is_valid "$key" || die "Key file $KEY_SOURCE does not hold an Anthropic API key (one line starting with sk-ant-)"
    KEY_VALUE="$key"
}

# Writes $1 to $KEY_FILE (mode 600) unless it already holds it. printf is a
# builtin, so the key never appears in a process's arguments.
store_key() {
    local key="$1" old="" tmp
    if [ -f "$KEY_FILE" ]; then
        IFS= read -r old < "$KEY_FILE" || true
        old="${old//[[:space:]]/}"
    fi
    if [ "$old" = "$key" ]; then
        log_info "API key in $KEY_FILE is unchanged"
    else
        tmp="$(umask 077 && mktemp "$VOICE_DIR/.api-key.XXXXXX")"
        chmod 600 "$tmp"
        printf '%s\n' "$key" > "$tmp"
        mv -f "$tmp" "$KEY_FILE"
        CHANGED=true
        log_info "Saved the API key in $KEY_FILE (readable by $(id -un) only)"
    fi
    # shellcheck disable=SC2012 # fixed name; stat flags differ on macOS
    if [ "$(ls -l "$KEY_FILE" | cut -c1-10)" != "-rw-------" ]; then
        chmod 600 "$KEY_FILE"
    fi
}

prompt_key() {
    local key=""
    if ! { true < /dev/tty; } 2> /dev/null; then
        log_info "No terminal to ask for an API key; skipped. Add one later: $0 --key-file <path>"
        return
    fi
    echo
    echo "Optional: an Anthropic API key lets the mirror answer free-form requests."
    echo "Without one it still understands its built-in commands, fully offline. With one, only the"
    echo "transcribed text of requests those commands don't cover is sent to Anthropic (audio never"
    echo "leaves the mirror), and that usage is billed to your own Anthropic account."
    for _ in 1 2 3; do
        IFS= read -r -s -p "Anthropic API key (typing is hidden; Enter to skip): " key < /dev/tty || true
        echo > /dev/tty
        key="${key//[[:space:]]/}"
        if [ -z "$key" ]; then
            log_info "No API key; built-in commands only. Add one later: $0 --key-file <path>"
            return
        fi
        if key_is_valid "$key"; then
            store_key "$key"
            return
        fi
        log_warn "That does not look like an Anthropic API key (one token starting with sk-ant-)"
    done
    log_warn "No valid API key entered; built-in commands only. Add one later: $0 --key-file <path>"
}

ensure_key() {
    local current=""
    if [ -n "$KEY_VALUE" ]; then
        store_key "$KEY_VALUE"
    elif [ -f "$KEY_FILE" ]; then
        IFS= read -r current < "$KEY_FILE" || true
        if key_is_valid "${current//[[:space:]]/}"; then
            log_info "API key found in $KEY_FILE (remove it with --remove-key)"
            store_key "${current//[[:space:]]/}"
        elif [ "$NO_KEY" = true ]; then
            log_warn "$KEY_FILE does not hold a valid key; the listener will ignore it (--remove-key deletes it)"
        else
            log_warn "$KEY_FILE does not hold a valid key"
            prompt_key
        fi
    elif [ "$NO_KEY" = true ]; then
        log_info "No API key (--no-key); built-in commands only"
    else
        prompt_key
    fi
}

# ------------------------------------------------------------ processes

backend_pid() {
    command -v pm2 > /dev/null 2>&1 || return 0
    local pid
    pid="$(pm2 pid "$BACKEND_APP" 2> /dev/null | tail -n 1 | tr -cd '0-9')" || true
    [ -n "$pid" ] && [ "$pid" != 0 ] && echo "$pid"
    return 0
}

# PID of the listener the backend started (empty if none)
listener_pid() {
    local bp pid
    bp="$(backend_pid)"
    [ -n "$bp" ] || return 0
    for pid in $(pgrep -f 'listener\.py' 2> /dev/null || true); do
        if [ "$(ps -o ppid= -p "$pid" 2> /dev/null | tr -d ' ')" = "$bp" ]; then
            echo "$pid"
            return 0
        fi
    done
    return 0
}

backend_under_pm2() {
    command -v pm2 > /dev/null 2>&1 && pm2 describe "$BACKEND_APP" > /dev/null 2>&1
}

restart_backend() {
    if ! backend_under_pm2; then
        log_warn "$BACKEND_APP is not running under PM2. On a mirror it picks this up the next time it starts (npm run start); in a dev checkout restart npm run dev"
        return
    fi
    if [ "$CHANGED" = false ] && { ! voice_enabled || [ -n "$(listener_pid)" ]; }; then
        log_info "Nothing changed; not restarting $BACKEND_APP"
        return
    fi
    log_info "Restarting $BACKEND_APP..."
    pm2 restart "$BACKEND_APP" > /dev/null || die "pm2 restart $BACKEND_APP failed (pm2 logs $BACKEND_APP)"
    voice_enabled || return 0
    local i pid
    for i in $(seq 1 20); do
        pid="$(listener_pid)"
        if [ -n "$pid" ]; then
            log_info "The voice listener is running (pid $pid)"
            return
        fi
        sleep 1
    done
    log_warn "The voice listener has not started after ${i}s. Check: pm2 logs $BACKEND_APP --lines 100 | grep -i voice"
}

# ------------------------------------------------------------ config.yaml

set_enabled() {
    local rc=0
    addon_set_enabled "$CONFIG_FILE" voice "$1" "$PROJECT_DIR" || rc=$?
    if [ "$rc" -eq 10 ]; then
        log_info "voice.enabled is already $1 in $CONFIG_FILE"
        return
    fi
    CHANGED=true
    log_info "Set voice.enabled: $1 in $CONFIG_FILE"
}

# ------------------------------------------------------------ modes

summary() {
    local wake
    wake="$(config_value voice wake_word)"
    wake="${wake:-hey mirror}"
    cat << EOF

========================================
  Voice assistant installed
========================================
  Listener venv:  $VENV
  Speech models:  $MODELS_DIR
  API key:        $([ -f "$KEY_FILE" ] && echo "stored in $KEY_FILE" || echo "none (built-in commands only)")
  Wake word:      "$wake" (voice.wake_word in $CONFIG_FILE)

  Try:
    "$wake, what's the weather"
    "$wake, add milk to my shopping list"
    "$wake, show the winds aloft"

  Turn it off:    $0 --disable
  Remove it:      $0 --uninstall
EOF
}

do_install() {
    echo "========================================"
    echo "  SkyGlass - voice assistant"
    echo "========================================"
    check_platform
    # Before anything changes
    [ -z "$KEY_SOURCE" ] || read_key_source
    [ -f "$CONFIG_FILE" ] || die "$CONFIG_FILE not found. Finish setting up the mirror first (scripts/setup-pi.sh, then the phone app)"
    check_sources
    check_python
    check_audio
    stop_if_missing_apt
    ensure_voice_dir
    take_lock
    check_disk
    ensure_venv
    pip_install
    fetch_models
    run_check || die "The voice assistant did not pass its self-check, so it was not turned on. Fix the error above and run this again"
    show_devices
    ensure_key
    set_enabled true
    restart_backend
    summary
}

do_refresh() {
    [ "$(id -u)" -ne 0 ] || die "Run this as the user that runs SkyGlass, not as root"
    venv_ok || die "The voice assistant is not installed ($VENV); run $0 without --refresh"
    check_sources
    ensure_voice_dir
    take_lock
    check_disk
    pip_install
    fetch_models
    run_check || die "The voice assistant failed its self-check after the refresh; run $0 to see why"
    log_info "Voice assistant refreshed"
}

do_check() {
    local rc=0 enabled
    enabled="$(config_value voice enabled)"
    log_info "voice.enabled: ${enabled:-false (not set)} ($CONFIG_FILE)"
    if [ -f "$KEY_FILE" ]; then
        # shellcheck disable=SC2012 # fixed name; stat flags differ on macOS
        if [ "$(ls -l "$KEY_FILE" | cut -c1-10)" = "-rw-------" ]; then
            log_info "API key: present ($KEY_FILE)"
        else
            log_warn "API key: present, but $KEY_FILE is readable by others (chmod 600 it, or run the installer again)"
        fi
    else
        log_info "API key: none (built-in commands only)"
    fi
    if ! venv_ok; then
        log_error "Not installed: no working venv at $VENV (run $0)"
        return 1
    fi
    if [ ! -d "$VOICE_DIR" ]; then
        log_error "Not installed: $VOICE_DIR is missing (run $0)"
        return 1
    fi
    # Its only writes: the check's output, in a temp file it deletes
    run_check || rc=1
    show_devices
    return "$rc"
}

do_disable() {
    if [ ! -f "$CONFIG_FILE" ]; then
        log_info "$CONFIG_FILE not found; voice is off"
        return
    fi
    set_enabled false
    restart_backend
}

do_remove_key() {
    if [ ! -f "$KEY_FILE" ]; then
        log_info "No API key stored ($KEY_FILE)"
        return
    fi
    ensure_voice_dir
    take_lock
    rm -f "$KEY_FILE"
    CHANGED=true
    log_info "Deleted $KEY_FILE; the mirror now understands its built-in commands only"
    restart_backend
}

do_uninstall() {
    local answer=""
    [ "$(id -u)" -ne 0 ] || die "Run this as the user that runs SkyGlass, not as root"
    if [ "$ASSUME_YES" != true ]; then
        { true < /dev/tty; } 2> /dev/null || die "No terminal to confirm; run again with --yes"
        read -r -p "Delete $VENV and $VOICE_DIR (speech models and API key)? [y/N] " answer < /dev/tty || true
        case "$answer" in y | Y | yes | YES) ;; *) die "Cancelled; nothing was changed" ;; esac
    fi
    do_disable
    if [ -d "$VOICE_DIR" ]; then
        take_lock
    fi
    if [ -e "$VENV" ]; then
        rm -rf "${VENV:?}"
        log_info "Deleted $VENV"
    fi
    if [ -d "$VOICE_DIR" ]; then
        # Everything but our lock, then the lock and the dir
        find "$VOICE_DIR" -mindepth 1 -maxdepth 1 ! -name .install-lock -exec rm -rf -- {} +
        addon_release_lock "$LOCK"
        HAVE_LOCK=false
        rmdir "$VOICE_DIR" 2> /dev/null || log_warn "$VOICE_DIR is not empty (another run started?); left it"
        log_info "Deleted $VOICE_DIR"
    fi
    log_info "Voice assistant removed. Install it again any time: $0"
}

case "$MODE" in
    install) do_install ;;
    refresh) do_refresh ;;
    config)
        set_enabled true
        log_info "Restart the backend to start the listener"
        ;;
    disable) do_disable ;;
    check) do_check ;;
    remove-key) do_remove_key ;;
    uninstall) do_uninstall ;;
esac
