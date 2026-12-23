# How Zephyr plays videos with mpv

Zephyr plays films and episodes with [mpv](https://mpv.io) and keeps Silo's own controls on top.
The idea, mpv for the picture and web controls laid over it, comes from
[Silage](https://github.com/evman/silage). Zephyr's code is its own.

## The pieces

| File | Job |
| --- | --- |
| `src/preload.js` (`playWithMpv`) | Notices Silo opening `/watch/<id>`, hands it over and goes back. Keeps theme music quiet meanwhile. |
| `src/mpv/player.js` | Runs one playback: starts mpv, opens the hidden page, passes picture, input and commands between them. |
| `src/mpv/preload.js` | Runs in the hidden page. Stands in for the `<video>` element so that Silo's player drives mpv. |
| `src/mpv/mpv.js` | Finds and starts mpv, and talks to it over its JSON IPC socket. |
| `src/mpv/convert.js` | Small conversions: overlay size, volume, input events. |

## One playback

1. The play button makes Silo open `/watch/<id>`. Zephyr starts mpv in a window of its own and
   hides the main window. A native window is what lets mpv use Wayland, HDR and the graphics card directly.
2. Silo's web player opens in a hidden page. It believes it has a browser that plays every codec
   mpv plays, so on Auto the server sends the original file instead of converting it.
3. Silo sets the address on its `<video>`. Zephyr gives that address, the session's cookies, the start
   position and the audio track to mpv, and reports time, buffering and errors back.
4. Whatever the hidden page draws (controls, menus, subtitles) goes to mpv as an overlay, at most
   1080 lines high so that a 4K screen doesn't slow playback down.
5. Mouse and keyboard input on mpv's window is sent to the page.
6. When Silo leaves the player, mpv closes and the main window returns.

Progress, next episode, quality, subtitles and audio tracks are therefore still handled by Silo.
Media keys and Plasma's media controls work through the hidden page, which plays silence because
Chromium only offers them for pages with sound.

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
```

The mpv in the Flatpak has no Lua or JavaScript, so scripts don't run.
