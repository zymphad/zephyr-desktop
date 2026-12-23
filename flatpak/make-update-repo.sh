#!/usr/bin/env bash
# Turn a released zephyr.flatpak into the website Flatpak gets updates from.
#
#   ./flatpak/make-update-repo.sh zephyr.flatpak site https://zymphad.github.io/zephyr-desktop
#
# .github/workflows/updates.yml puts the result on GitHub Pages.
set -euo pipefail

BUNDLE="$1"
SITE="$2"
URL="${3%/}"
APP_ID=io.github.zymphad.Zephyr
FLATHUB=https://dl.flathub.org/repo/flathub.flatpakrepo

mkdir -p "$SITE"
ostree init --repo="$SITE/repo" --mode=archive
flatpak build-import-bundle --no-update-summary "$SITE/repo" "$BUNDLE"
flatpak build-update-repo --title=Zephyr --default-branch=master "$SITE/repo"

# Not signed: Flatpak then trusts the HTTPS address alone, which it accepts for
# installs of a single user (--user), not for system-wide ones.
cat > "$SITE/zephyr.flatpakref" <<REF
[Flatpak Ref]
Title=Zephyr
Name=$APP_ID
Branch=master
Url=$URL/repo
SuggestRemoteName=zephyr
Homepage=https://github.com/zymphad/zephyr-desktop
RuntimeRepo=$FLATHUB
IsRuntime=false
REF

cat > "$SITE/index.html" <<HTML
<!doctype html>
<meta charset="utf-8">
<title>Zephyr</title>
<meta http-equiv="refresh" content="0; url=https://github.com/zymphad/zephyr-desktop#install-on-cachyos">
<a href="https://github.com/zymphad/zephyr-desktop#install-on-cachyos">Install Zephyr</a>
HTML
