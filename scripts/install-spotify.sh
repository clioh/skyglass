#!/bin/bash
#
# SkyGlass: make this mirror a Spotify Connect speaker (opt-in, docs/SPOTIFY.md)
#
# Installs Spotify Soloist, Spotify's official headless Spotify Connect
# client, into data/spotify/bin/, stores your Soloist API key in
# data/spotify/api-key and turns on spotify.enabled in config/config.yaml.
# The backend then runs Soloist as its own child process
# (packages/backend/src/services/spotify.ts); it is not a PM2 app and not a
# system service. Never run by setup-pi.sh, never in the kit image or a
# release: Spotify does not allow redistributing the binary, so each mirror
# downloads it from Spotify itself.
#
# Usage:
#   ./scripts/install-spotify.sh                    # install, enable, restart the backend
#   ./scripts/install-spotify.sh --key-file <path>  # same, API key read from a file
#   ./scripts/install-spotify.sh --update-binary    # only download the current Soloist
#                                                   # build (no prompts, no sudo, no
#                                                   # restart; run by the backend when
#                                                   # a build expires)
#   ./scripts/install-spotify.sh --config-only      # only set spotify.enabled: true
#
# Run as the user that runs SkyGlass (PM2), not with sudo; it calls sudo only
# to remove what the earlier librespot installer left (raspotify). Safe to run
# again: each step checks first and only changes what is missing.
#
# Platforms: 64-bit Raspberry Pi OS Trixie or newer (Soloist needs a newer
# glibc than Bookworm has). Other Linux builds Spotify publishes (arm32,
# x86_64) and macOS on Apple silicon (dev machines) are picked automatically.
#

set -euo pipefail

# The backend runs --update-binary with whatever PATH PM2 gave it
PATH="${PATH:-}:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
CONFIG_FILE="${SKYGLASS_CONFIG_FILE:-$PROJECT_DIR/config/config.yaml}"
# Contract with the backend (data/spotify/ is git-ignored and survives updates):
#   bin/soloist  the binary (with the tarball's CHANGELOG.md, THIRD_PARTY_LICENSES.txt)
#   api-key      the owner's key, one line, mode 600
#   soloist/, cache/, soloist.pid  written by the backend
SPOTIFY_DIR="${SKYGLASS_SPOTIFY_DIR:-$PROJECT_DIR/data/spotify}"
BIN_DIR="$SPOTIFY_DIR/bin"
SOLOIST_BIN="$BIN_DIR/soloist"
KEY_FILE="$SPOTIFY_DIR/api-key"
LOCK="$SPOTIFY_DIR/.install-lock"
BACKEND_APP="skyglass-backend"

# Spotify's CDN. Spotify publishes no checksums or signatures for these
# archives and replaces them in place (each build expires after 90 days), so
# there is nothing to pin: trust rests on HTTPS to Spotify's host, a safe
# extraction and the downloaded binary running with -V.
SOLOIST_URL_BASE="https://soloist-builds.spotifycdn.com"
MAX_DOWNLOAD_BYTES=209715200 # 200 MB; the arm64 archive is ~13 MB
MAX_UNPACKED_BYTES=524288000 # 500 MB unpacked; the arm64 build is ~34 MB
MAX_ARCHIVE_ENTRIES=100      # it holds 3 files

# What the earlier librespot version of this script did on a mirror: it
# installed this exact raspotify package and masked these units.
OLD_RASPOTIFY_VERSION="0.48.4~librespot.v0.8.0-99b6088"
OLD_MASKED_UNITS="raspotify.service raspotify-crash-report-generator.service librespot.service"
# librespot's files in its --cache dir (data/spotify)
OLD_LIBRESPOT_FILES="credentials.json volume files librespot.pid"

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

# Lock, config.yaml editing, time-limited runs (shared with install-voice.sh)
# shellcheck source-path=SCRIPTDIR source=lib/addon.sh
. "$SCRIPT_DIR/lib/addon.sh"

MODE=install
KEY_SOURCE=""
while [ $# -gt 0 ]; do
    case "$1" in
        --config-only) MODE=config ;;
        --update-binary) MODE=update ;;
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
if [ -n "$KEY_SOURCE" ] && [ "$MODE" != install ]; then
    die "--key-file only goes with a full install (no --config-only or --update-binary)"
fi

CHANGED=false
WORK_DIR=""
HAVE_LOCK=false

cleanup() {
    addon_kill_child
    if [ -n "$WORK_DIR" ]; then rm -rf "$WORK_DIR"; fi
    # Only our own lock (never one another run took over)
    if [ "$HAVE_LOCK" = true ]; then addon_release_lock "$LOCK"; fi
    return 0
}
trap cleanup EXIT

# ------------------------------------------------------------ helpers

run_limited() { addon_run_limited "$@"; }

# Prints "soloist <version> ..." for a working binary, else fails with a
# message for the owner. -V also proves the dynamic loader is happy (glibc).
soloist_version() {
    local bin="$1" out rc=0
    out="$(mktemp "$SPOTIFY_DIR/.version.XXXXXX")"
    run_limited 30 "$out" "$bin" -V || rc=$?
    if [ "$rc" -eq 0 ] && grep -q '^soloist [0-9]' "$out"; then
        head -n 1 "$out"
        rm -f "$out"
        return 0
    fi
    if grep -q 'GLIBC' "$out"; then
        log_error "Soloist does not run on this OS: it needs a newer C library (glibc) than this system has. Raspberry Pi OS Trixie (Debian 13) or newer is needed; Bookworm is too old. Reflash with the current Raspberry Pi OS (64-bit)"
    elif [ "$rc" -eq 10 ]; then
        log_error "This Soloist build has expired and Spotify has not published a newer one yet. Try again later"
    elif [ "$rc" -eq 124 ]; then
        log_error "soloist -V did not finish within 30 s"
    else
        log_error "soloist -V failed (exit $rc): $(head -n 3 "$out" | tr '\n' ' ')"
    fi
    rm -f "$out"
    return 1
}

# Tarball name for this machine
soloist_asset() {
    local os arch
    os="$(uname -s)"
    case "$os" in
        Linux)
            if command -v dpkg > /dev/null 2>&1; then
                # userland, not kernel: 32-bit Pi OS runs a 64-bit kernel
                arch="$(dpkg --print-architecture)"
            else
                arch="$(uname -m)"
            fi
            case "$arch" in
                arm64 | aarch64) echo soloist_release_arm64.tar.gz ;;
                armhf | armv7l)
                    log_warn "32-bit OS: SkyGlass supports 64-bit Raspberry Pi OS; trying Spotify's arm32 build" >&2
                    echo soloist_release_arm32.tar.gz
                    ;;
                amd64 | x86_64) echo soloist_release_x86_64.tar.gz ;;
                *) die "Spotify publishes no Soloist build for $arch. Use 64-bit Raspberry Pi OS" ;;
            esac
            ;;
        Darwin)
            [ "$(uname -m)" = arm64 ] || die "Spotify publishes Soloist for Apple silicon Macs only"
            echo soloist_release_osx_arm64.tar.gz
            ;;
        *) die "Soloist is not available for $os" ;;
    esac
}

ensure_spotify_dir() {
    mkdir -p "$SPOTIFY_DIR"
    # Holds the API key and the Spotify login
    chmod 700 "$SPOTIFY_DIR"
}

# One installer at a time (the owner and the backend may both run it).
take_lock() {
    addon_take_lock "$LOCK" install-spotify.sh
    HAVE_LOCK=true
    # Left by an interrupted run (we hold the lock, so nobody is using them)
    rm -rf "$SPOTIFY_DIR"/.download.* "$SPOTIFY_DIR"/.version.* "$SPOTIFY_DIR"/.api-key.*
}

# The archive is untrusted input: allow only plain files and directories
# with simple relative names, and nothing that climbs out of the target.
check_archive() {
    local archive="$1" names types bytes count total col=5
    # Bound what unpacking writes: the --max-filesize cap only covers the
    # compressed download. The tar stream holds every member's data, so
    # decompressing it (to a count, never to disk, stopping past the cap)
    # bounds the total.
    bytes="$({ gzip -dc < "$archive" 2> /dev/null || true; } | head -c $((MAX_UNPACKED_BYTES + 1)) | wc -c | tr -d ' ')"
    [ "$bytes" -le "$MAX_UNPACKED_BYTES" ] \
        || die "Downloaded archive unpacks to more than $((MAX_UNPACKED_BYTES / 1048576)) MB; not installing it"
    names="$(tar -tzf "$archive")" || die "Downloaded archive is not a readable .tar.gz"
    [ -n "$names" ] || die "Downloaded archive is empty"
    count="$(printf '%s\n' "$names" | wc -l | tr -d ' ')"
    [ "$count" -le "$MAX_ARCHIVE_ENTRIES" ] \
        || die "Downloaded archive has $count entries (expected a handful); not installing it"
    if printf '%s\n' "$names" | grep -Ev '^(\./)?[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*/?$' | grep -q .; then
        die "Downloaded archive has an unexpected file name; not installing it"
    fi
    if printf '%s\n' "$names" | grep -Eq '(^|/)\.\.(/|$)'; then
        die "Downloaded archive has a path outside its folder; not installing it"
    fi
    # Same line count as the names, first column the entry type (GNU and BSD
    # tar); link entries are refused, whatever tar shows them as
    types="$(tar -tvzf "$archive")" || die "Downloaded archive is not a readable .tar.gz"
    if printf '%s\n' "$types" | grep -Ev '^[-d]' | grep -q . \
        || printf '%s\n' "$types" | grep -Eq ' -> | link to '; then
        die "Downloaded archive holds links or special files; not installing it"
    fi
    # And the sizes the headers declare (a sparse member could declare more
    # than the stream holds). Size column: 3 in GNU tar's listing, 5 in bsdtar's.
    if tar --version 2> /dev/null | grep -q 'GNU tar'; then col=3; fi
    total="$(printf '%s\n' "$types" | awk -v c="$col" '
        $c !~ /^[0-9]+$/ { bad = 1 } { t += $c } END { if (bad) print "bad"; else printf "%.0f\n", t }')"
    [ "$total" != bad ] || die "Could not read the member sizes of the downloaded archive; not installing it"
    [ "$total" -le "$MAX_UNPACKED_BYTES" ] \
        || die "Downloaded archive unpacks to more than $((MAX_UNPACKED_BYTES / 1048576)) MB; not installing it"
}

# Download the current build into a fresh dir under $SPOTIFY_DIR (same file
# system as bin/, so the final rename is atomic) and check it. Sets
# NEW_DIR (holding soloist and its text files) and NEW_VERSION.
fetch_soloist() {
    local asset url
    asset="$(soloist_asset)"
    url="$SOLOIST_URL_BASE/$asset"
    command -v curl > /dev/null 2>&1 || die "curl not found"
    command -v tar > /dev/null 2>&1 || die "tar not found"

    WORK_DIR="$(mktemp -d "$SPOTIFY_DIR/.download.XXXXXX")"
    log_info "Downloading $url"
    curl -fsSL --proto '=https' --proto-redir '=https' --retry 3 --connect-timeout 15 \
        --max-time 900 --max-filesize "$MAX_DOWNLOAD_BYTES" \
        -o "$WORK_DIR/$asset" "$url" || die "Download failed: $url"

    check_archive "$WORK_DIR/$asset"
    mkdir "$WORK_DIR/x"
    tar -xzf "$WORK_DIR/$asset" -C "$WORK_DIR/x" || die "Could not unpack $asset"
    NEW_DIR="$WORK_DIR/x"
    if [ ! -f "$NEW_DIR/soloist" ] || [ -L "$NEW_DIR/soloist" ] || [ ! -s "$NEW_DIR/soloist" ]; then
        die "$asset has no soloist binary at its top level; Spotify may have changed the archive. Not installing it"
    fi
    chmod 755 "$NEW_DIR/soloist"
    NEW_VERSION="$(soloist_version "$NEW_DIR/soloist")" || die "The downloaded Soloist does not run here; left the installed one as it was"
}

# Move the checked build into bin/. The binary goes last, by rename(2), so
# the backend sees either the old binary or the new one, never a partial one.
# Its mtime is the install time (the archive's members all carry a fixed
# 1999 date), which the backend uses to tell how old the build is.
install_fetched() {
    local f
    mkdir -p "$BIN_DIR"
    chmod 755 "$BIN_DIR"
    for f in CHANGELOG.md THIRD_PARTY_LICENSES.txt; do
        if [ -f "$NEW_DIR/$f" ] && [ ! -L "$NEW_DIR/$f" ]; then
            chmod 644 "$NEW_DIR/$f"
            mv -f "$NEW_DIR/$f" "$BIN_DIR/$f"
        fi
    done
    touch "$NEW_DIR/soloist"
    mv -f "$NEW_DIR/soloist" "$SOLOIST_BIN"
    CHANGED=true
}

# --update-binary, and the install step when no working binary is there
update_binary() {
    fetch_soloist
    if [ -x "$SOLOIST_BIN" ] && cmp -s "$NEW_DIR/soloist" "$SOLOIST_BIN"; then
        log_info "Soloist is already the current build ($NEW_VERSION); left unchanged"
        return 0
    fi
    install_fetched
    log_info "Installed $NEW_VERSION in $BIN_DIR"
}

install_binary() {
    local current
    if [ -f "$SOLOIST_BIN" ] && current="$(soloist_version "$SOLOIST_BIN" 2> /dev/null)"; then
        log_info "$current already installed ($SOLOIST_BIN)"
        return
    fi
    [ -f "$SOLOIST_BIN" ] && log_warn "$SOLOIST_BIN does not run; downloading it again"
    update_binary
}

# ------------------------------------------------------------ API key

# Soloist keys are one token (Spotify for Developers shows them as spak_...).
# No leading "-": it would read as an option, and the backend refuses it.
key_is_valid() {
    # Length checked apart: macOS regex bounds stop at 255
    [ "${#1}" -ge 16 ] && [ "${#1}" -le 512 ] && [[ "$1" =~ ^[A-Za-z0-9_][A-Za-z0-9_-]*$ ]]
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
        return
    fi
    tmp="$(mktemp "$SPOTIFY_DIR/.api-key.XXXXXX")"
    chmod 600 "$tmp"
    printf '%s\n' "$key" > "$tmp"
    mv -f "$tmp" "$KEY_FILE"
    CHANGED=true
    log_info "Saved the API key in $KEY_FILE (readable by $(id -un) only)"
}

read_key_file() {
    local path="$1" key=""
    [ -f "$path" ] && [ -r "$path" ] || die "Key file $path not found or not readable"
    IFS= read -r key < "$path" || true
    key="${key//[[:space:]]/}"
    key_is_valid "$key" || die "Key file $path does not hold a Soloist API key (one line of letters, digits, - and _, not starting with -)"
    store_key "$key"
}

prompt_key() {
    local key="" tries
    if ! { true < /dev/tty; } 2> /dev/null; then
        die "No API key in $KEY_FILE and no terminal to ask for one. Run again with --key-file <path>"
    fi
    echo
    echo "Soloist needs your own API key: create one at Spotify for Developers (developer.spotify.com)."
    echo "Each owner generates their own; it is tied to your Spotify account, so don't share it."
    for tries in 1 2 3; do
        IFS= read -r -s -p "Soloist API key (typing is hidden): " key < /dev/tty || true
        echo > /dev/tty
        key="${key//[[:space:]]/}"
        if key_is_valid "$key"; then
            store_key "$key"
            return
        fi
        [ "$tries" -lt 3 ] && log_warn "That does not look like a Soloist API key (letters, digits, - and _, not starting with -); try again"
    done
    die "No valid API key entered"
}

ensure_key() {
    local current=""
    if [ -n "$KEY_SOURCE" ]; then
        read_key_file "$KEY_SOURCE"
    elif [ -f "$KEY_FILE" ]; then
        IFS= read -r current < "$KEY_FILE" || true
        if key_is_valid "${current//[[:space:]]/}"; then
            log_info "API key found in $KEY_FILE"
        else
            log_warn "$KEY_FILE does not hold a valid key"
            prompt_key
        fi
    else
        prompt_key
    fi
    # shellcheck disable=SC2012 # fixed name; stat flags differ on macOS
    if [ "$(ls -l "$KEY_FILE" | cut -c1-10)" != "-rw-------" ]; then
        chmod 600 "$KEY_FILE"
        log_info "Made $KEY_FILE readable by $(id -un) only"
    fi
}

# ------------------------------------------------------------ checks

check_platform() {
    [ "$(id -u)" -ne 0 ] || die "Run this as the user that runs SkyGlass (PM2), not as root or with sudo"
    local codename=""
    if [ "$(uname -s)" = Linux ] && [ -r /etc/os-release ]; then
        # shellcheck disable=SC1091 # only exists on the Pi
        codename="$(. /etc/os-release && echo "${VERSION_CODENAME:-}")"
        case "$codename" in
            trixie) log_info "Raspberry Pi OS / Debian $codename" ;;
            bookworm) log_warn "Bookworm: Soloist probably needs Trixie (newer glibc); the -V check below will tell" ;;
            *) log_warn "Untested OS release '${codename:-unknown}' (tested: trixie); continuing" ;;
        esac
    fi
}

# Soloist plays through PipeWire (or PulseAudio) of the user running it
check_audio() {
    [ "$(uname -s)" = Linux ] || return 0
    local rt="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
    if [ -S "$rt/pipewire-0" ] || [ -S "$rt/pulse/native" ]; then
        log_info "PipeWire/PulseAudio is running for $(id -un)"
        return
    fi
    if command -v pipewire > /dev/null 2>&1 || command -v pulseaudio > /dev/null 2>&1; then
        log_warn "PipeWire/PulseAudio is installed but not running for $(id -un) right now (no socket in $rt). Soloist needs it running; on Raspberry Pi OS it starts with the desktop session the kiosk uses"
        return
    fi
    die "Soloist plays through PipeWire or PulseAudio and neither is installed. Install it: sudo apt install pipewire pipewire-pulse wireplumber"
}

# ------------------------------------------------------------ librespot leftovers

# Undo what the earlier librespot installer did, and only that: purge the
# exact raspotify package it installed and unmask its three units when the
# mask no longer hides a unit file. Anything else is the owner's, so it is
# reported, not changed.
remove_librespot_leftovers() {
    local f status version unit dir hidden
    for f in $OLD_LIBRESPOT_FILES; do
        if [ -e "$SPOTIFY_DIR/$f" ]; then
            rm -rf "${SPOTIFY_DIR:?}/$f"
            CHANGED=true
            log_info "Removed librespot's $f from $SPOTIFY_DIR"
        fi
    done

    [ "$(uname -s)" = Linux ] || return 0
    command -v systemctl > /dev/null 2>&1 || return 0

    if command -v dpkg-query > /dev/null 2>&1 \
        && status="$(dpkg-query -W -f='${Status}|${Version}' raspotify 2> /dev/null)"; then
        version="${status#*|}"
        status="${status%%|*}"
        case "$status" in
            *" not-installed") ;;
            *)
                if [ "$version" = "$OLD_RASPOTIFY_VERSION" ]; then
                    log_info "Removing the raspotify package the librespot installer added..."
                    sudo apt-get purge -y raspotify > /dev/null || die "sudo apt-get purge raspotify failed"
                    CHANGED=true
                    log_info "Removed raspotify $version"
                else
                    log_warn "raspotify $version is installed (not by SkyGlass); its raspotify.service is a second Spotify speaker. Remove it with: sudo apt purge raspotify"
                fi
                ;;
        esac
    fi

    for unit in $OLD_MASKED_UNITS; do
        f="/etc/systemd/system/$unit"
        [ -L "$f" ] && [ "$(readlink "$f")" = /dev/null ] || continue
        hidden=""
        for dir in /run/systemd/system /usr/local/lib/systemd/system /usr/lib/systemd/system /lib/systemd/system; do
            if [ -e "$dir/$unit" ]; then
                hidden="$dir/$unit"
                break
            fi
        done
        if [ -n "$hidden" ]; then
            log_warn "Leaving $unit masked: $hidden exists and would run a second Spotify speaker"
            continue
        fi
        sudo systemctl unmask "$unit" > /dev/null 2>&1 || die "sudo systemctl unmask $unit failed"
        CHANGED=true
        log_info "Unmasked $unit (masked by the librespot installer; nothing left behind it)"
    done
}

# ------------------------------------------------------------ config.yaml

# Set spotify.enabled: true in config.yaml, editing only that line (or adding
# it), so comments and every other setting stay as they are.
enable_in_config() {
    local rc=0
    addon_set_enabled "$CONFIG_FILE" spotify true "$PROJECT_DIR" || rc=$?
    if [ "$rc" -eq 10 ]; then
        log_info "spotify.enabled is already true in $CONFIG_FILE"
        return
    fi
    CHANGED=true
    log_info "Set spotify.enabled: true in $CONFIG_FILE"
}

# ------------------------------------------------------------ processes

ppid_of() {
    ps -o ppid= -p "$1" 2> /dev/null | tr -d ' ' || true
}

# PID of the PM2-run backend (empty if not running)
backend_pid() {
    command -v pm2 > /dev/null 2>&1 || return 0
    local pid
    pid="$(pm2 pid "$BACKEND_APP" 2> /dev/null | tail -n 1 | tr -cd '0-9')" || true
    [ -n "$pid" ] && [ "$pid" != 0 ] && echo "$pid"
    return 0
}

# Main soloist processes (not its crashpad helpers or `soloist ctl` clients).
# Soloist's command line holds the API key: it is matched here, never printed.
soloist_pids() {
    local pid
    for pid in $(pgrep -x soloist 2> /dev/null || true); do
        ps -o args= -p "$pid" 2> /dev/null | awk '$2 == "ctl" || / --type=/ { f = 1 } END { exit !f }' && continue
        echo "$pid"
    done
}

# PID of the Soloist the backend started (empty if none)
backend_soloist_pid() {
    local bp pid
    bp="$(backend_pid)"
    [ -n "$bp" ] || return 0
    for pid in $(soloist_pids); do
        if [ "$(ppid_of "$pid")" = "$bp" ]; then
            echo "$pid"
            return 0
        fi
    done
    return 0
}

unit_of() {
    local unit
    unit="$(sed -n 's#.*/##p' "/proc/$1/cgroup" 2> /dev/null | head -n 1)" || true
    echo "${unit:-no unit}"
}

# Any other Spotify Connect client on this machine shows up as a second
# speaker. Reported, not stopped: none of these were set up by SkyGlass.
warn_other_speakers() {
    local bp ours="" pid name file
    bp="$(backend_pid)"
    [ -f "$SPOTIFY_DIR/soloist.pid" ] && ours="$(tr -cd '0-9' < "$SPOTIFY_DIR/soloist.pid" || true)"
    for pid in $(soloist_pids); do
        [ -n "$bp" ] && [ "$(ppid_of "$pid")" = "$bp" ] && continue
        # Orphaned by an earlier backend; the backend stops it itself
        [ -n "$ours" ] && [ "$pid" = "$ours" ] && continue
        log_warn "soloist (pid $pid, $(unit_of "$pid")) is not run by SkyGlass and shows up as a second speaker. Stop it: kill $pid"
    done
    for name in librespot spotifyd raspotify; do
        for pid in $(pgrep -x "$name" 2> /dev/null || true); do
            log_warn "$name (pid $pid, $(unit_of "$pid")) is running and shows up as a second Spotify speaker. Stop it"
        done
    done

    command -v systemctl > /dev/null 2>&1 || return 0
    if systemctl is-enabled --quiet spotifyd.service 2> /dev/null \
        || systemctl is-active --quiet spotifyd.service 2> /dev/null; then
        log_warn "spotifyd.service is enabled: it shows up as a second Spotify speaker. Disable it with: sudo systemctl disable --now spotifyd"
    fi
    for file in "${HOME:-/nonexistent}"/.config/systemd/user/*.service; do
        [ -f "$file" ] || continue
        if grep -Eq '^[[:space:]]*ExecStart=.*(librespot|spotifyd|soloist)' "$file" 2> /dev/null; then
            log_warn "User unit $(basename "$file") runs a Spotify Connect client. Disable it with: systemctl --user disable --now $(basename "$file")"
        fi
    done
}

restart_backend() {
    if ! command -v pm2 > /dev/null 2>&1 || ! pm2 describe "$BACKEND_APP" > /dev/null 2>&1; then
        log_warn "$BACKEND_APP is not running under PM2; it starts Soloist the next time it starts (npm run start)"
        return
    fi
    if [ "$CHANGED" = false ] && [ -n "$(backend_soloist_pid)" ]; then
        log_info "Nothing changed and Soloist is running; not restarting $BACKEND_APP"
        return
    fi

    log_info "Restarting $BACKEND_APP..."
    pm2 restart "$BACKEND_APP" > /dev/null || die "pm2 restart $BACKEND_APP failed (pm2 logs $BACKEND_APP)"

    local i pid
    for i in $(seq 1 30); do
        pid="$(backend_soloist_pid)"
        if [ -n "$pid" ]; then
            log_info "Soloist is running (pid $pid)."
            log_info "Now open Spotify on your phone, tap the devices icon and pick the mirror (spotify.device_name, SkyGlass by default) once: that logs it in to your account, and it stays logged in"
            return
        fi
        sleep 1
    done
    log_warn "Soloist has not started after ${i}s. Check: pm2 logs $BACKEND_APP --lines 100 | grep -i spotify"
}

# ------------------------------------------------------------ main

main() {
    case "$MODE" in
        config)
            enable_in_config
            log_info "Restart the backend to start Soloist"
            ;;
        update)
            [ "$(id -u)" -ne 0 ] || die "Run this as the user that runs SkyGlass, not as root"
            ensure_spotify_dir
            take_lock
            update_binary
            ;;
        install)
            echo "========================================"
            echo "  SkyGlass - Spotify Connect (Soloist)"
            echo "========================================"
            check_platform
            # Before anything changes
            if [ -n "$KEY_SOURCE" ] && { [ ! -f "$KEY_SOURCE" ] || [ ! -r "$KEY_SOURCE" ]; }; then
                die "Key file $KEY_SOURCE not found or not readable"
            fi
            check_audio
            ensure_spotify_dir
            take_lock
            remove_librespot_leftovers
            install_binary
            ensure_key
            enable_in_config
            warn_other_speakers
            restart_backend
            log_info "Done. Audio output and troubleshooting: docs/SPOTIFY.md"
            ;;
    esac
}

main
