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
- **Plays with mpv.** Films and episodes play in [mpv](https://mpv.io), with Silo's own controls,
  subtitles and progress on top. On Auto the server can send the original file, including HEVC,
  10-bit and MKV, instead of converting it. See [how it works](docs/mpv-player.md).
  mpv's keyboard controls work, and the admin panel has an editor for `mpv.conf`.
- **HDR.** On a Wayland desktop such as KDE Plasma, HDR videos are shown in HDR when the screen has HDR turned on.
- **Remote control from your phone.** Turn it on in the admin panel under *Zephyr → Remote control*, and
  the Silo app on your phone can play videos in Zephyr and control them, as with a Silo TV. The phone has
  to be on the same network and use the same server, and can use its own profile. See [how it works](docs/remote-control.md).
- **Desktop media controls.** Play/pause/next from keyboard media keys and the KDE Plasma
  media applet over MPRIS.
- **Episodes in rows.** A season's episodes are five across and three rows high, and the rest scroll down. Small windows fit fewer across.
- **Add to Collection on posters.** The **⋮** menu on posters has it too, in the library and elsewhere, not only
  on a title's own page.
- **Scan from the sidebar.** Admins can right-click a library in the sidebar to scan it, or to stop a scan
  that is running.
- **Series Page button.** The pages of an episode and of a season lead straight back to the series.
- **Dual Audio badge.** Posters and episodes with both English and another audio language say so below
  their other badges. Switch it on or off in the admin panel under *Appearance*, after *Multi-Audio* in
  the list of badges.
- **Text size.** The admin panel has a page under *Zephyr → Text size* that enlarges all of Zephyr, up to
  250%. <kbd>Ctrl</kbd>+<kbd>+</kbd> does the same from any page.
- **Zephyr's version in Silo's admin panel**, at the foot of the sidebar under the server's build.
- **No screen blanking** while something is playing.
- **Tray icon** with show/hide, server switching and *Close to Tray*.
- Window size and position remembered, single instance, fullscreen on <kbd>F11</kbd>.
- Links that leave your server open in your normal browser.

## File manager

Zephyr has its own file manager built into the window. It does not open Dolphin or any other app,
and it talks to your NAS over SMB by itself, so nothing has to be mounted.

On a show or movie, open the **⋮** menu (on the poster or on the title's page) and choose
**Open File Source**, right under *Match Item*. Zephyr asks Silo for that title's files and shows
them, already selected, in the file manager. **← Back to Silo** or <kbd>Esc</kbd> returns to the player.
You can also open it from **File → File Manager…** (<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F</kbd>), the tray
menu or the launcher's *File Manager* action.

One-time setup:

1. **Silo Settings**: paste an admin API key (Silo → Settings → API Keys).
2. **Connect to NAS**: the NAS address (for example `192.168.1.20`), the shared folder (for example
   `Media`), and your NAS user name and password. The password is kept encrypted on this computer.
3. **Match Automatically** in Silo Settings pairs each Silo library folder (such as
   `/Volume1/Media/TV`) with the same folder on the NAS share. You can also pick one with **Browse…**.

What you can do:

- Browse folders, sort by name, type, size or date, filter, show hidden files. Going up returns
  to your place in the list, with the folder you came from marked.
- Drag a column's right edge to make it narrower or wider. Double-click the edge to fit the longest
  entry, or right-click it to reset every column. Zephyr remembers the widths.
- Select with click, <kbd>Ctrl</kbd>/<kbd>Shift</kbd>+click or <kbd>Ctrl</kbd>+<kbd>A</kbd>. The **Select ▾** menu picks
  every file of a type (all NFO files, all JPG images…), every name matching a pattern such as
  `*-thumb.jpg, *.nfo`, or inverts the selection (<kbd>Ctrl</kbd>+<kbd>I</kbd>).
- **New Folder** (<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>N</kbd>) creates a folder where you are.
- **Move…** (<kbd>F6</kbd>) moves the selected files and folders to a folder you pick, also in another
  library. On the same share that is instant. To another share or disk the files are copied, checked and
  only then removed from the old place, with a progress bar and a Cancel button. Between shares of one NAS
  the NAS does the copying. Nothing is ever overwritten.
- **Delete** asks first. Files deleted over SMB are gone for good unless the NAS Recycle Bin is on
  for that share (TOS → Control Panel → Shared Folder). Folders on this computer can use **Move to Trash**.
- **Batch rename** (<kbd>F2</kbd>) with a live preview: find/replace (plain or regex), a name template
  with `{name}`, `{n:2}`, `{title}`, `{year}`, `{se}` (S01E01), `{season:2}`, `{episode:2}`, `{tvdb}`,
  `{tmdb}`, `{imdb}` and `{parent}`, case changes, and dots to spaces. Open File Source fills in the
  title, year and IDs from Silo. `{tvdb-{tvdb}}` gives `{tvdb-81189}`, and a tag or `()` left empty is
  dropped. Season and episode numbers come from the file names unless you type a Season or Start.
  Duplicate names, names a NAS refuses and overwrites are blocked before anything changes.
- **Silo rescans what changed.** After a rename, move or delete, Zephyr asks Silo to rescan just that folder.

Folders mounted on this computer (`/mnt`, `/media`, `/run/media`, GVFS) are listed under
*On This Computer* too. For a mount elsewhere:
`flatpak override --user --filesystem=/path/to/share io.github.zymphad.Zephyr`.

## Install on CachyOS

### With automatic updates

```sh
flatpak install --user https://zymphad.github.io/zephyr-desktop/zephyr.flatpakref
```

New releases then show up in Shelly, Discover and `flatpak update` like any other Flatpak's.
Install it with `--user`: the update source isn't signed, and Flatpak refuses that for system-wide installs.

### From a file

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

The first build also compiles mpv and FFmpeg, so it takes longer than later ones.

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
| <kbd>Ctrl</kbd>+<kbd>+</kbd> / <kbd>Ctrl</kbd>+<kbd>-</kbd> / <kbd>Ctrl</kbd>+<kbd>0</kbd> | Larger, smaller or normal text |
| <kbd>Ctrl</kbd>+<kbd>Q</kbd> | Quit |
| <kbd>Alt</kbd> | Show the menu bar |

While a video plays, [mpv's own keys](https://mpv.io/manual/stable/#keyboard-control) work. The full
list is in the admin panel under *Zephyr → mpv → Keyboard controls*.

## Troubleshooting

- **A video doesn't play properly in mpv**: untick *Settings → Play Videos with mpv* to go back to Silo's
  own player. If only the picture is wrong, try mpv without the graphics card's decoder first: put
  `hwdec=no` in *Admin → Zephyr → mpv*.
- **Your phone doesn't find Zephyr or can't connect**: a firewall may be in the way. With ufw, as on CachyOS,
  run `sudo ufw allow 47815/tcp`. Guest Wi-Fi and "client isolation" in the router block it too.
- **Silo's own player** (with mpv off, and in Watch Parties) has two settings of its own. *Compatible
  Playback on Auto* (on by default) asks the server to convert files that can play sound with no picture.
  *Hardware Video Decoding* (off by default) uses the graphics card.
- **Self-signed HTTPS**: Chromium rejects untrusted certificates. Use a trusted certificate
  (e.g. via your reverse proxy) or connect over `http://` on your LAN.
- **Settings file**: `~/.var/app/io.github.zymphad.Zephyr/config/Zephyr/settings.json`.

## How it is built

Electron 45 shell (`src/main.js`) around the Silo web client, with a local connect page
(`src/connect/`) and about window (`src/about/`). Silo's pages run sandboxed with no
access to Node or to the app's bridge; only the local pages can manage servers.
Videos play in mpv, a separate program ([details](docs/mpv-player.md)).
The Flatpak (`flatpak/`) uses the Freedesktop 25.08 runtime and `org.electronjs.Electron2.BaseApp`
with zypak for Chromium's sandbox, and compiles mpv, FFmpeg, libass and libplacebo from source.

## Branding and trademarks

Zephyr is a third-party **Silo client**, based on Silo. It is not made or endorsed by
the Silo team.

Silo, the Silo logo and the icons in `assets/silo/` are trademarks of Silo Media L.L.C.,
copied unmodified from [silo-server](https://github.com/Silo-Server/silo-server) and **not**
covered by this repository's license (see [`assets/silo/NOTICE`](assets/silo/NOTICE)).

## License

MIT for the code in this repository. Silo brand assets: all rights reserved by Silo Media L.L.C.

The Flatpak also contains mpv, FFmpeg, libass and libplacebo, which Zephyr runs as a separate
program and which keep their own licenses (GPL, LGPL and ISC). The approach to using mpv was
inspired by [Silage](https://github.com/evman/silage); no code was copied from it.
