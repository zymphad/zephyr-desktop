# How the Silo phone app controls Zephyr

With *Admin → Zephyr → Remote control* turned on, Zephyr shows up in the Silo app's Cast list like a
Silo TV. It speaks the same protocol as Silo's TV apps, version 2 of "Silo Control". The code here is
Zephyr's own.

## The pieces

| File | Job |
| --- | --- |
| `src/remote/receiver.js` | Turns it on and off, knows who is signed in, and connects the parts below. |
| `src/remote/mdns.js` | Announces `_silocast._tcp` on the home network over mDNS. |
| `src/remote/tls.js` | The encrypted channel. |
| `src/remote/protocol.js` | The messages: greeting, which video to play, buttons, and what is on. |
| `src/mpv/player.js` (`play`, `remoteState`, `control`) | Starts videos and passes buttons on. |
| `src/mpv/preload.js` (`remoteState`, `remoteControl`, `remoteStart`) | Reads and presses Silo's own player controls in the hidden page. |
| `src/preload.js` (`buildRemotePage`) | The page in the admin panel. |

## One video

1. The phone finds Zephyr, connects to TCP port 47815 and says which server it is on. If that port is
   taken, Zephyr uses another one and announces that.
2. It offers its server and profile. Zephyr agrees when both are the ones it is signed in with, and
   otherwise says which profile it uses. It never signs in as someone else.
3. It asks for a video. Zephyr opens `/watch/<id>` the way Silo's Play button does, in full screen. A
   video that is already playing is left first, so that its position is saved.
4. Twice a second Zephyr sends the title, position, tracks, quality and volume, and the phone sends
   what its buttons do. They go through Silo's own controls, so progress and quality stay right.

## Good to know

- Every Silo app has the same key for the encrypted channel. It keeps the messages private, but it
  doesn't prove who connects: anyone on the home network who uses the same server can control what
  plays. That is how Silo's TV apps work too, and why this is off by default. A phone can't read or
  change anything else.
- Electron's own TLS lacks the one cipher that the phones offer for this
  (`TLS_PSK_WITH_AES_128_GCM_SHA256`), so `tls.js` has the server's side of TLS 1.2 for just that
  cipher. The encryption itself is Node's.
- Playing with a profile that Zephyr isn't using, skipping intros from the phone and moving the
  subtitles aren't supported.
- It needs mpv. Watch Parties and Silo's own player can't be controlled.
