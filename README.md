<p align="center">
  <img src="assets/silo/icon-256.png" alt="Silo" width="112" height="112">
</p>

<h1 align="center">Silo Desktop</h1>

<p align="center">A dedicated desktop media player for <a href="https://github.com/Silo-Server/silo-server">Silo</a> media servers, packaged as a Flatpak for CachyOS and other Linux desktops.</p>

<p align="center"><img src="docs/connect.png" alt="Silo Desktop connect screen" width="720"></p>

## What it does

Silo Desktop opens your Silo server's own library and player in a dedicated, always-dark
window, so films, series, audiobooks, podcasts, ebooks and manga all work exactly as the
server ships them. On top of that it adds what a browser tab can't:

- **Saved servers.** Add one or more Silo servers by address (`silo.lan:8080`, `https://media.example.com`).
  Each is checked against the server's `/api/v2/system/identity`, so the same server under
  two addresses is recognised, and the app reopens the last server on launch.
- **Desktop media controls.** Play/pause/next from keyboard media keys and the KDE Plasma
  media applet over MPRIS.
- **Hardware video decoding** through VA-API (toggle under *Settings*).
- **No screen blanking** while something is playing.
- **Tray icon** with show/hide, server switching and *Close to Tray*.
- Window size and position remembered, single instance, fullscreen on <kbd>F11</kbd>.
- Links that leave your server open in your normal browser.

## Install on CachyOS

### From a release / CI build

Download `silo-desktop.flatpak` from the latest
[GitHub Actions run](../../actions/workflows/flatpak.yml) or [release](../../releases), then:

```sh
flatpak remote-add --user --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo
flatpak install --user ./silo-desktop.flatpak
flatpak run io.github.zymphad.SiloDesktop
```

The runtime (`org.freedesktop.Platform 25.08`) and Electron BaseApp come from Flathub automatically.

### Build it yourself

```sh
sudo pacman -S --needed nodejs npm flatpak flatpak-builder git
git clone https://github.com/zymphad/silo-desktop.git
cd silo-desktop
./flatpak/build.sh --install
```

### Run without Flatpak (development)

```sh
npm install
npm start
```

## Keyboard shortcuts

| Keys | Action |
| --- | --- |
| <kbd>F11</kbd> | Toggle fullscreen |
| <kbd>Alt</kbd>+<kbd>←</kbd> / <kbd>Alt</kbd>+<kbd>→</kbd> | Back / forward |
| <kbd>Alt</kbd>+<kbd>Home</kbd> | Server home |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>S</kbd> | Add or switch servers |
| <kbd>Ctrl</kbd>+<kbd>R</kbd> | Reload |
| <kbd>Ctrl</kbd>+<kbd>+</kbd> / <kbd>Ctrl</kbd>+<kbd>-</kbd> / <kbd>Ctrl</kbd>+<kbd>0</kbd> | Zoom |
| <kbd>Ctrl</kbd>+<kbd>Q</kbd> | Quit |
| <kbd>Alt</kbd> | Show the menu bar |

## Troubleshooting

- **Hardware decoding**: check with `flatpak run --command=sh io.github.zymphad.SiloDesktop -c vainfo`
  (install `org.freedesktop.Platform.VAAPI.Intel` for older Intel GPUs). If video
  misbehaves, untick *Settings → Hardware Video Decoding*.
- **Self-signed HTTPS**: Chromium rejects untrusted certificates. Use a trusted certificate
  (e.g. via your reverse proxy) or connect over `http://` on your LAN.
- **Settings file**: `~/.var/app/io.github.zymphad.SiloDesktop/config/Silo Desktop/settings.json`.

## How it is built

Electron 45 shell (`src/main.js`) around the Silo web client, with a local connect page
(`src/connect/`) and about window (`src/about/`). Silo's pages run sandboxed with no
access to Node or to the app's bridge; only the local pages can manage servers.
The Flatpak (`flatpak/`) uses the Freedesktop 25.08 runtime and `org.electronjs.Electron2.BaseApp`
with zypak for Chromium's sandbox.

## Branding and trademarks

Silo Desktop is an **independent client and is not made or endorsed by the Silo team**.
Silo, the Silo logo and the icons in `assets/silo/` are trademarks of Silo Media L.L.C.,
copied unmodified from [silo-server](https://github.com/Silo-Server/silo-server) and **not**
covered by this repository's MIT license (see [`assets/silo/NOTICE`](assets/silo/NOTICE)
and [`assets/silo/TRADEMARK.md`](assets/silo/TRADEMARK.md)).

The Silo brand policy reserves names that start with "Silo" and use of the Silo logo as
another app's icon. This build is for personal use. Before distributing it publicly (for
example on Flathub or as a public release), ask the Silo team for permission at
trademark@siloserver.org, or rename the app and swap in your own icon.

## License

MIT for the code in this repository. Silo brand assets: all rights reserved by Silo Media L.L.C.
