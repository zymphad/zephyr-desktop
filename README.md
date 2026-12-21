<p align="center">
  <img src="assets/silo/icon-256.png" alt="Silo" width="112" height="112">
</p>

<h1 align="center">Zephyr</h1>

<p align="center"><strong>A Silo client for Linux.</strong> A dedicated desktop media player for <a href="https://github.com/Silo-Server/silo-server">Silo</a> media servers, based on Silo's web client and packaged as a Flatpak for CachyOS and other Linux desktops.</p>

<p align="center"><img src="docs/connect.png" alt="Zephyr connect screen" width="720"></p>

> Zephyr is an independent project. It is not made or endorsed by the Silo team.

## What it does

Zephyr opens your Silo server's own library and player in a dedicated, always-dark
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

## File manager

On a show or movie page, open the **⋯** menu and choose **Open File Source** (right under
*Match Item*, so it appears for admins and metadata curators). Zephyr asks Silo for that title's
files and opens them, already selected, in its file manager. You can also open the manager from
**File → File Manager…** (<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F</kbd>, the tray menu, or the launcher's
*File Manager* action) opens a manager for media files on a folder this computer can reach, such
as a Terramaster or other NAS share mounted at `/mnt/nas`.

- Browse folders, sort by name, size or date, filter, show hidden files.
- Select with click, <kbd>Ctrl</kbd>/<kbd>Shift</kbd>+click or <kbd>Ctrl</kbd>+<kbd>A</kbd>.
- **Move to Trash** (<kbd>Delete</kbd>) or **Delete Permanently** (<kbd>Shift</kbd>+<kbd>Delete</kbd>, asks first).
  Some NAS shares have no Trash folder; use Delete Permanently there.
- **Batch rename** (<kbd>F2</kbd>) with a live preview: find/replace (plain or regex), a name template
  with `{name}`, `{n:2}`, `{show}`, `{season:2}`, `{episode:2}`, `{parent}`, case changes, and dots to
  spaces. Duplicate names, names a NAS refuses and overwrites are blocked before anything changes.
- **Silo rescans what changed.** In *Silo Settings*, paste an admin API key (Silo → Settings → API
  Keys), load your libraries and pick where each library folder is on this computer. Zephyr then
  asks Silo to rescan just that folder after a rename or delete.

The Flatpak can reach `/mnt`, `/media` and `/run/media`. For a share mounted elsewhere:
`flatpak override --user --filesystem=/path/to/share io.github.zymphad.Zephyr`.

## Install on CachyOS

### From a release / CI build

Download `zephyr.flatpak` from the latest
[GitHub Actions run](../../actions/workflows/flatpak.yml) or [release](../../releases), then:

```sh
flatpak remote-add --user --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo
flatpak install --user ./zephyr.flatpak
flatpak run io.github.zymphad.Zephyr
```

The runtime (`org.freedesktop.Platform 25.08`) and Electron BaseApp come from Flathub automatically.

### Build it yourself

```sh
sudo pacman -S --needed nodejs npm flatpak flatpak-builder git
git clone https://github.com/zymphad/zephyr-desktop.git
cd zephyr-desktop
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

- **Hardware decoding**: check with `flatpak run --command=sh io.github.zymphad.Zephyr -c vainfo`
  (install `org.freedesktop.Platform.VAAPI.Intel` for older Intel GPUs). If video
  misbehaves, untick *Settings → Hardware Video Decoding*.
- **Self-signed HTTPS**: Chromium rejects untrusted certificates. Use a trusted certificate
  (e.g. via your reverse proxy) or connect over `http://` on your LAN.
- **Settings file**: `~/.var/app/io.github.zymphad.Zephyr/config/Zephyr/settings.json`.

## How it is built

Electron 45 shell (`src/main.js`) around the Silo web client, with a local connect page
(`src/connect/`) and about window (`src/about/`). Silo's pages run sandboxed with no
access to Node or to the app's bridge; only the local pages can manage servers.
The Flatpak (`flatpak/`) uses the Freedesktop 25.08 runtime and `org.electronjs.Electron2.BaseApp`
with zypak for Chromium's sandbox.

## Branding and trademarks

Zephyr is a third-party **Silo client**, based on Silo. It is not made or endorsed by
the Silo team.

Silo, the Silo logo and the icons in `assets/silo/` are trademarks of Silo Media L.L.C.,
copied unmodified from [silo-server](https://github.com/Silo-Server/silo-server) and **not**
covered by this repository's license (see [`assets/silo/NOTICE`](assets/silo/NOTICE)).

## License

MIT for the code in this repository. Silo brand assets: all rights reserved by Silo Media L.L.C.
