# How Zephyr plays videos with mpv

Zephyr plays films and episodes with [mpv](https://mpv.io) and keeps Silo's own controls on top.
The idea, mpv for the picture and web controls laid over it, comes from
[Silage](https://github.com/evman/silage). Zephyr's code is its own.

## The pieces

| File | Job |
| --- | --- |
| `src/preload.js` (`playWithMpv`) | Notices Silo opening `/watch/<id>`, hands it over and stays on the page. Keeps Silo's own player and theme music quiet meanwhile. |
| `src/mpv/player.js` | Runs one playback: starts mpv, opens the hidden page, passes picture, input and commands between them. |
| `src/mpv/preload.js` | Runs in the hidden page. Stands in for the `<video>` element so that Silo's player drives mpv. |
| `src/mpv/mpv.js` | Finds and starts mpv, and talks to it over its JSON IPC socket. |
| `src/mpv/convert.js` | Small conversions: overlay size, volume, input events, subtitle files and looks. |

## One playback

1. The play button makes Silo open `/watch/<id>`. Zephyr starts mpv in a window of its own and
   hides the main window. A native window is what lets mpv use Wayland, HDR and the graphics card directly.
2. Silo's web player opens in a hidden page. It believes it has a browser that plays every codec
   mpv plays, so on Auto the server sends the original file instead of converting it.
3. Silo sets the address on its `<video>`. Zephyr gives that address, the session's cookies, the start
   position and the audio track to mpv, and reports time, buffering and errors back.
4. Whatever the hidden page draws (controls and menus) goes to mpv as an overlay, at most
   1080 lines high so that a 4K screen doesn't slow playback down.
5. Mouse and keyboard input on mpv's window is sent to the page.
6. When Silo leaves the player, mpv closes and the main window returns.

Progress, next episode, quality, subtitles and audio tracks are therefore still handled by Silo.
Media keys and Plasma's media controls work through the hidden page, which plays silence because
Chromium only offers them for pages with sound.

## Keyboard controls

mpv's default keys work, but Zephyr handles them (`src/mpv/keys.js`) instead of mpv's own bindings, so
that Silo's controls, saved position and track choice stay in step:

- **Seeking, pause, volume, speed, tracks, chapters and episodes** go through Silo's player.
- **Picture, subtitle look, loops and screenshots** go straight to mpv. Screenshots are saved in
  *Pictures/Zephyr*.
- **While a menu is open or a control has the focus**, its keys go to Silo's page as before.

The same table fills the list in the admin panel. mpv is built without Lua, so its console, statistics
page and menus don't exist here. An `input.conf` is not read.

## mpv.conf

*Admin → Zephyr → mpv* edits `~/.var/app/io.github.zymphad.Zephyr/config/Zephyr/mpv.conf`. The options
are loaded after Zephyr's own and apply from the next video. On saving, mpv reads the file once, and
the page lists the lines it rejects. The file belongs to this computer, not to the server.

## Subtitles

mpv draws the subtitles. Silo still decides which track is on, its delay and its look.

- **The original file, embedded track** (text, ASS or PGS): mpv reads the track from the file itself,
  with the file's own fonts.
  For ASS, Silo's player would also ask the server for the whole track, which makes the server read the
  entire video. Zephyr spares it that and answers with an empty script once mpv shows the track.
- **Subtitle files, downloads, live translations, and tracks of a converted stream**: Silo's player loads
  them, and Zephyr gives them to mpv as a file.
- **Drawn elsewhere**: PGS while a converted stream plays is drawn by Silo's page, because it arrives
  in pieces. DVD and DVB subtitles are drawn into the video by the server.

Silo's *subtitle appearance* sets mpv's options for plain text subtitles. ASS keeps its own styling.
Silo's *subtitle brightness* applies to plain text only.

Silo has no interface for this, so `src/mpv/preload.js` reads the choice from the player's React
components. If a Silo update changes those, or mpv can't show a track, Silo's page draws the
subtitles over the video instead.

## HDR

HDR reaches the screen only from a native Wayland window, which mpv's is. mpv asks the compositor
what the screen shows:

- **HDR is on for that screen** (Plasma: *System Settings → Display → Enable HDR*): the picture goes out as
  HDR (PQ), tone-mapped to the brightness the screen reports.
- **HDR is off, or it is an ordinary screen**: mpv converts HDR to normal brightness and colour.

Silage works the same way, but reads KDE's settings file to find out. The compositor's answer also
covers other desktops and follows the window to another screen.

*Playback info* in the player's **⋯** menu says which one is happening, under *mpv → Picture*.
*Stream*, above it, says whether mpv plays the original file or the server converts it, and why. A
converted video is always SDR.

Silo's Auto quality converts a video when a speed test finds the connection less than a quarter faster
than the file needs. Zephyr starts with the original instead. Quality still goes down when playback keeps
buffering, and the server then remembers a limit for 20 minutes to a day; *Restore quality* in the player
clears it.

*Settings → HDR on HDR Screens* turns HDR output off, from the next video on. While HDR is shown, plain
text subtitles use Silo's *HDR* or *Dolby Vision* subtitle brightness.

On its own, Silo's player would have the server repackage HDR and Dolby Vision films. Zephyr reports that
the original can be played, and `sendOriginalToMpv` keeps Silo from handing it to its browser decoder.

Dolby Vision is shown as HDR. Silage's switch of the monitor into Dolby Vision mode needs a modified
KWin, so Zephyr doesn't have it.

## When mpv isn't used

- *Settings → Play Videos with mpv* is off, or mpv isn't installed (outside the Flatpak).
- Watch Parties and Live TV channels, which stay in Silo's own player.
- mpv can't open its window. Zephyr then uses Silo's player until it is restarted.

## Your own mpv options

Zephyr reads `mpv.conf` from its settings folder last, so it overrides the built-in options:
`~/.var/app/io.github.zymphad.Zephyr/config/Zephyr/mpv.conf`. For example:

```
hwdec=no
target-colorspace-hint=yes
sub-font=Noto Sans
```

A `sub-…` option set there wins over Silo's subtitle appearance.

The mpv in the Flatpak has no Lua or JavaScript, so scripts don't run.
