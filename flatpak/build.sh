#!/usr/bin/env bash
# Build (and optionally install) the Silo Desktop Flatpak.
#
#   ./flatpak/build.sh            build build/silo-desktop.flatpak
#   ./flatpak/build.sh --install  build and install it for the current user
#
# Needs: nodejs, npm, flatpak, flatpak-builder
#   CachyOS / Arch:  sudo pacman -S --needed nodejs npm flatpak flatpak-builder
set -euo pipefail

APP_ID=io.github.zymphad.SiloDesktop
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

echo "==> Building the Electron app"
npm ci
npx electron-builder --linux dir --publish never

echo "==> Making sure Flathub is available for the runtime and Electron BaseApp"
flatpak remote-add --user --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo

echo "==> Building the Flatpak"
INSTALL_ARGS=()
if [[ "${1:-}" == "--install" ]]; then INSTALL_ARGS=(--install); fi
flatpak-builder --user --install-deps-from=flathub --force-clean \
  --repo=build/repo ${INSTALL_ARGS[@]+"${INSTALL_ARGS[@]}"} build/flatpak "flatpak/${APP_ID}.yml"

echo "==> Bundling"
flatpak build-bundle build/repo build/silo-desktop.flatpak "$APP_ID" \
  --runtime-repo=https://dl.flathub.org/repo/flathub.flatpakrepo

echo
echo "Done: build/silo-desktop.flatpak"
if [[ "${1:-}" == "--install" ]]; then
  echo "Installed. Launch it from your app menu or with: flatpak run $APP_ID"
else
  echo "Install it with: flatpak install --user build/silo-desktop.flatpak"
fi
