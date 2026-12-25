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
| `src/remote/guest.js` | Gets a session for the phone's own profile, when Zephyr uses another one. |
| `src/mpv/player.js` (`play`, `remoteState`, `control`) | Starts videos and passes buttons on. |
| `src/mpv/preload.js` (`remoteState`, `remoteControl`, `remoteStart`) | Reads and presses Silo's own player controls in the hidden page. |
| `src/preload.js` (`buildRemotePage`) | The page in the admin panel. |

## One video

1. The phone finds Zephyr, connects to TCP port 47815 and says which server it is on. If that port is
   taken, Zephyr uses another one and announces that.
2. It offers its server and profile. The server has to be the same. If Zephyr is signed in with that
   profile, it agrees at once. If not, it asks the server for a "remote playback" session and sends the
   phone the code, and the phone's app approves it by itself.
3. It asks for a video. Zephyr opens `/watch/<id>` the way Silo's Play button does, in full screen. A
   video that is already playing is left first, so that its position is saved.
4. Twice a second Zephyr sends the title, position, tracks, quality and volume, and the phone sends
   what its buttons do. They go through Silo's own controls, so progress and quality stay right.
5. When something goes wrong, the state says so for eight seconds. The phone's app drops an ordinary
   error message as soon as the next state arrives.

## Good to know

- Every Silo app has the same key for the encrypted channel. It keeps the messages private, but it
  doesn't prove who connects: anyone on the home network who uses the same server can control what
  plays. That is how Silo's TV apps work too, and why this is off by default. A phone can't read or
  change anything else.
- Electron's own TLS lacks the one cipher that the phones offer for this
  (`TLS_PSK_WITH_AES_128_GCM_SHA256`), so `tls.js` has the server's side of TLS 1.2 for just that
  cipher. The encryption itself is Node's.
- A session for a phone's own profile can only play videos, for that one profile, for a day at most.
  It lives in memory, apart from Zephyr's own sign-in, and is signed out when the phone disconnects and
  the video has ended. What is watched counts for the phone's profile. When Zephyr is closed first, the
  session runs out by itself. The server has to support this, or both have to use the same profile.
- Skipping intros from the phone and moving the subtitles aren't supported.
- It needs mpv. Watch Parties and Silo's own player can't be controlled.
