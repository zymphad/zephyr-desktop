#!/bin/sh
# Launcher inside the Flatpak sandbox.
# A per-app TMPDIR lets the host's tray see the icon files Electron writes.
export TMPDIR="${XDG_RUNTIME_DIR}/app/${FLATPAK_ID}"
exec zypak-wrapper /app/silo-desktop/silo-desktop "$@"
