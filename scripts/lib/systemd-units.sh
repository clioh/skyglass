#!/bin/bash
#
# The systemd units a SkyGlass install runs, and how their files are rendered
# for one install. Sourced by scripts/setup-pi.sh (fresh install) and
# scripts/update.sh (installs units a release changed), so both write
# byte-identical files and an update only touches units that really changed.
#
# config/systemd/*.service are written for user "pi" in /home/pi/SkyGlass;
# render_unit swaps in the real install directory, home and user.
# skyglass-firstboot is not listed: it exists only on kit cards, armed by
# scripts/prepare-image.sh, and removes itself after the first boot.
#
# Must stay compatible with bash 3.2 (macOS dev machines) and BSD sed.

# Installed (and kept current by update.sh)
SKYGLASS_UNITS="skyglass-boot skyglass-provision skyglass-watchdog"
# Enabled at install; skyglass-provision is started by boot-mode.sh when needed
SKYGLASS_ENABLED_UNITS="skyglass-boot skyglass-watchdog"

# render_unit <source root> <unit name> <install dir> <home> <user>
# Prints the rendered unit file; fails if the source has no such unit.
render_unit() {
    local src="$1/config/systemd/$2.service"
    [ -f "$src" ] || return 1
    sed -e "s|/home/pi/SkyGlass|$3|g" \
        -e "s|/home/pi|$4|g" \
        -e "s|--pm2-user pi|--pm2-user $5|" \
        -e "s|pm2-pi\\.service|pm2-$5.service|" \
        "$src"
}
