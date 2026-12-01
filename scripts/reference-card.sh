#!/bin/bash
#
# SkyGlass reference card setup (macOS and Linux): gets a stock Raspberry Pi OS
# card ready to boot headless, without Raspberry Pi Imager. It is the first step
# of a reference Pi (docs/KIT_CARDS.md) or of a test mirror:
#
#   1. This script, on a stock Raspberry Pi OS card (one bought from Raspberry
#      Pi, or just written with a stock image): user, SSH key, hostname and
#      WiFi, as cloud-init files on the boot partition.
#   2. Boot the Pi, then over SSH: git clone + scripts/setup-pi.sh --yes
#   3. For kits: sudo scripts/prepare-image.sh --yes, then flash-sd.sh --capture
#      once; every later card is flash-sd.sh --image (a few minutes each).
#
# Usage:
#   ./scripts/reference-card.sh [bootVolume] [options]
#
#   bootVolume                  Mounted boot partition (default: /Volumes/bootfs on macOS)
#   --wifi-ssid NAME            Join this network. Without it the Pi needs Ethernet.
#   --wifi-password-file FILE   Passphrase on the first line of FILE. Otherwise
#                               $SKYGLASS_WIFI_PASSWORD, otherwise asked for (in
#                               a dialog on macOS when there is no terminal).
#   --wifi-country CC           Regulatory domain (default US)
#   --user NAME                 Login user (default skyglass). SSH key only, no
#                               password; sudo needs none.
#   --hostname NAME             Default skyglass, so the Pi is skyglass.local
#   --ssh-key FILE              Public key to authorize (default
#                               ~/.ssh/skyglass_ed25519.pub, created when missing)
#   --timezone TZ               Default: this computer's
#   --force                     Replace first-boot settings someone else wrote
#   --dry-run                   Print the files instead of writing them
#   -h, --help
#
# Needs a cloud-init image (Raspberry Pi OS Trixie or later: user-data and
# meta-data on the boot partition). cloud-init applies the user and WiFi once
# per instance-id, so every run writes a new instance-id to meta-data: the
# next boot applies the settings even when the card has booted before (a
# bought card that was tried in a Pi first, or a second run to change WiFi).
# prepare-image.sh removes the files again, with the WiFi passphrase, before
# a golden image is captured.

set -euo pipefail

# shellcheck source=lib/sd-card.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/sd-card.sh"

die() { printf '[ERROR] %s\n' "$*" >&2; exit 1; }
log_info() { printf '[INFO] %s\n' "$*" >&2; }

MARKER="# Written by scripts/reference-card.sh"

BOOT_VOLUME=""
WIFI_SSID=""
WIFI_PASSWORD_FILE=""
WIFI_COUNTRY="US"
PI_USER="skyglass"
PI_HOSTNAME="skyglass"
SSH_KEY_FILE=""
TIMEZONE=""
FORCE=false
DRY_RUN=false

need_value() { [ "$#" -ge 2 ] && [ -n "$2" ] || die "$1 needs a value"; }

while [ "$#" -gt 0 ]; do
    case "$1" in
        --wifi-ssid) need_value "$@"; WIFI_SSID="$2"; shift 2 ;;
        --wifi-password-file) need_value "$@"; WIFI_PASSWORD_FILE="$2"; shift 2 ;;
        --wifi-country) need_value "$@"; WIFI_COUNTRY="$2"; shift 2 ;;
        --user) need_value "$@"; PI_USER="$2"; shift 2 ;;
        --hostname) need_value "$@"; PI_HOSTNAME="$2"; shift 2 ;;
        --ssh-key) need_value "$@"; SSH_KEY_FILE="$2"; shift 2 ;;
        --timezone) need_value "$@"; TIMEZONE="$2"; shift 2 ;;
        --force) FORCE=true; shift ;;
        --dry-run) DRY_RUN=true; shift ;;
        -h|--help) sed -n '2,39p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 0 ;;
        -*) die "Unknown option: $1" ;;
        *) [ -z "$BOOT_VOLUME" ] || die "Unexpected argument: $1"; BOOT_VOLUME="$1"; shift ;;
    esac
done

if [ -z "$BOOT_VOLUME" ] && [ "$(uname)" = "Darwin" ]; then BOOT_VOLUME="/Volumes/bootfs"; fi
[ -n "$BOOT_VOLUME" ] || die "Pass the mounted boot partition, e.g. /media/\$USER/bootfs"
BOOT_VOLUME="${BOOT_VOLUME%/}"

[[ "$PI_USER" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || die "Not a valid user name: $PI_USER"
[ "$PI_USER" != "root" ] || die "--user can't be root"
[[ "$PI_HOSTNAME" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || die "Not a valid hostname: $PI_HOSTNAME"
[[ "$WIFI_COUNTRY" =~ ^[A-Z]{2}$ ]] || die "--wifi-country is a two-letter code such as US: $WIFI_COUNTRY"

if [ -z "$TIMEZONE" ]; then
    TIMEZONE="$(readlink /etc/localtime 2>/dev/null | sed -n 's|.*/zoneinfo/||p' || true)"
fi
[[ "$TIMEZONE" =~ ^[A-Za-z0-9_+/-]*$ ]] || die "Not a valid timezone: $TIMEZONE"

# ------------------------------------------------------------ the card

PROBLEM="$(sd_boot_volume_problem "$BOOT_VOLUME")" || die "$PROBLEM"
USER_DATA="$BOOT_VOLUME/user-data"
NETWORK_CONFIG="$BOOT_VOLUME/network-config"
META_DATA="$BOOT_VOLUME/meta-data"
[ -f "$USER_DATA" ] || [ -f "$META_DATA" ] \
    || die "$BOOT_VOLUME has no cloud-init files (user-data, meta-data): this needs Raspberry Pi OS Trixie or later"

# Has settings: any line that isn't blank or a comment
has_settings() { [ -f "$1" ] && grep -qv -e '^[[:space:]]*#' -e '^[[:space:]]*$' "$1"; }

for f in "$USER_DATA" "$NETWORK_CONFIG"; do
    if [ "$FORCE" != true ] && has_settings "$f" && ! grep -qF "$MARKER" "$f"; then
        die "$f already holds first-boot settings (from Raspberry Pi Imager?). Use --force to replace them."
    fi
done

# ------------------------------------------------------------ SSH key and WiFi

if [ -z "$SSH_KEY_FILE" ]; then
    SSH_KEY_FILE="$HOME/.ssh/skyglass_ed25519.pub"
    if [ ! -f "$SSH_KEY_FILE" ]; then
        command -v ssh-keygen > /dev/null || die "ssh-keygen is required (or pass --ssh-key)"
        log_info "Creating an SSH key: ${SSH_KEY_FILE%.pub}"
        mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"
        ssh-keygen -q -t ed25519 -N "" -C "skyglass" -f "${SSH_KEY_FILE%.pub}"
    fi
fi
[ -r "$SSH_KEY_FILE" ] || die "SSH public key not readable: $SSH_KEY_FILE"
SSH_KEY="$(head -n 1 "$SSH_KEY_FILE" | tr -d '\r')"
[[ "$SSH_KEY" =~ ^(ssh-|ecdsa-|sk-)[a-z0-9@.-]+\ [A-Za-z0-9+/=]+ ]] \
    || die "$SSH_KEY_FILE is not an SSH public key (pass the .pub file)"

WIFI_PASSWORD=""
if [ -n "$WIFI_SSID" ]; then
    [ "${#WIFI_SSID}" -le 32 ] || die "A WiFi name is at most 32 characters"
    if [ -n "$WIFI_PASSWORD_FILE" ]; then
        [ -r "$WIFI_PASSWORD_FILE" ] || die "WiFi password file not readable: $WIFI_PASSWORD_FILE"
        WIFI_PASSWORD="$(head -n 1 "$WIFI_PASSWORD_FILE" | tr -d '\r')"
    elif [ -n "${SKYGLASS_WIFI_PASSWORD:-}" ]; then
        WIFI_PASSWORD="$SKYGLASS_WIFI_PASSWORD"
    elif { : < /dev/tty; } 2> /dev/null; then
        printf 'WiFi password for "%s": ' "$WIFI_SSID" >&2
        IFS= read -rs WIFI_PASSWORD < /dev/tty || die "Could not read the WiFi password"
        printf '\n' >&2
    elif [ "$(uname)" = "Darwin" ] && command -v osascript > /dev/null; then
        # No terminal (run from an editor or an agent): ask in a dialog
        WIFI_PASSWORD="$(osascript -e 'on run argv' \
            -e 'text returned of (display dialog ("WiFi password for " & item 1 of argv) default answer "" with hidden answer with title "SkyGlass card setup")' \
            -e 'end run' "$WIFI_SSID" 2> /dev/null)" || die "No WiFi password given"
    else
        die "No terminal to ask on: use --wifi-password-file or SKYGLASS_WIFI_PASSWORD"
    fi
    [ "${#WIFI_PASSWORD}" -ge 8 ] && [ "${#WIFI_PASSWORD}" -le 64 ] \
        || die "A WiFi password is 8 to 63 characters (open networks aren't supported here)"
fi

# ------------------------------------------------------------ the files

# A YAML double-quoted string
yaml_quote() {
    local s="$1"
    s="${s//\\/\\\\}"
    s="${s//\"/\\\"}"
    printf '"%s"' "$s"
}

# Same shape as Raspberry Pi Imager's cloud-init output: the singular "user:"
# renames the image's default user and keeps its groups; SSH is off in the
# image until enabled.
user_data() {
    printf '#cloud-config\n%s (docs/KIT_CARDS.md)\n' "$MARKER"
    printf 'manage_resolv_conf: false\n'
    printf 'hostname: %s\nmanage_etc_hosts: true\n' "$(yaml_quote "$PI_HOSTNAME")"
    [ -z "$TIMEZONE" ] || printf 'timezone: %s\n' "$(yaml_quote "$TIMEZONE")"
    printf 'user:\n  name: %s\n  shell: /bin/bash\n  lock_passwd: true\n' "$(yaml_quote "$PI_USER")"
    printf '  ssh_authorized_keys:\n  - %s\n' "$(yaml_quote "$SSH_KEY")"
    printf '  sudo: ALL=(ALL) NOPASSWD:ALL\n'
    printf 'ssh_pwauth: false\n'
    printf 'runcmd:\n- [ systemctl, enable, --now, ssh ]\n'
}

# network_config <password>
network_config() {
    printf '%s (docs/KIT_CARDS.md)\n' "$MARKER"
    printf 'network:\n  version: 2\n'
    printf '  ethernets:\n    eth0:\n      dhcp4: true\n      dhcp6: true\n      optional: true\n'
    printf '  wifis:\n    wlan0:\n      dhcp4: true\n      regulatory-domain: "%s"\n' "$WIFI_COUNTRY"
    printf '      access-points:\n        %s:\n          password: %s\n' "$(yaml_quote "$WIFI_SSID")" "$(yaml_quote "$1")"
    printf '      optional: true\n'
}

# meta_data <instanceId>: the card's meta-data with a new instance-id. The stock
# file's "instance_id" (underscore) is not the key cloud-init reads, which is
# why a stock card's instance is always "nocloud".
meta_data() {
    if [ -f "$META_DATA" ]; then
        grep -v -e '^instance[-_]id:' -e "^$MARKER" "$META_DATA" || true
    else
        printf 'dsmode: local\n'
    fi
    printf '%s (docs/KIT_CARDS.md)\ninstance-id: %s\n' "$MARKER" "$1"
}
INSTANCE_ID="skyglass-$(date +%Y%m%d%H%M%S)-$$"

if [ "$DRY_RUN" = true ]; then
    printf 'DRY-RUN: set instance-id %s in %s\n' "$INSTANCE_ID" "$META_DATA" >&2
    printf 'DRY-RUN: write %s\n' "$USER_DATA" >&2
    user_data | sed 's/^/    /' >&2
    if [ -n "$WIFI_SSID" ]; then
        printf 'DRY-RUN: write %s\n' "$NETWORK_CONFIG" >&2
        network_config '********' | sed 's/^/    /' >&2
    fi
    exit 0
fi

user_data > "$USER_DATA" || die "Could not write $USER_DATA"
log_info "User $PI_USER, host $PI_HOSTNAME.local, key $(basename "$SSH_KEY_FILE") -> user-data"
if [ -n "$WIFI_SSID" ]; then
    network_config "$WIFI_PASSWORD" > "$NETWORK_CONFIG" || die "Could not write $NETWORK_CONFIG"
    log_info "WiFi \"$WIFI_SSID\" ($WIFI_COUNTRY) -> network-config"
elif has_settings "$NETWORK_CONFIG"; then
    log_info "No --wifi-ssid: keeping the network-config already on the card"
else
    log_info "No --wifi-ssid: connect the Pi with Ethernet"
fi
NEW_META="$(meta_data "$INSTANCE_ID")"
printf '%s\n' "$NEW_META" > "$META_DATA" || die "Could not write $META_DATA"
log_info "instance-id $INSTANCE_ID -> meta-data (applied on the next boot)"
sync

cat >&2 <<EOF

Eject the card$([ "$(uname)" = "Darwin" ] && printf ' (diskutil eject "%s")' "$BOOT_VOLUME"), boot the Pi and give the first boot a few minutes. Then:

  ssh -i ${SSH_KEY_FILE%.pub} $PI_USER@$PI_HOSTNAME.local
  git clone https://github.com/clioh/skyglass.git ~/SkyGlass
  cd ~/SkyGlass && ./scripts/setup-pi.sh --yes && sudo reboot
EOF
