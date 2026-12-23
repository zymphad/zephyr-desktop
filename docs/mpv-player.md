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

## When mpv isn't used

- *Settings → Play Videos with mpv* is off, or mpv isn't installed (outside the Flatpak).
- Watch Parties, which stay in Silo's own player.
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
