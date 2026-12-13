# WING Master

A desktop show-control app for the Behringer WING. It adds things the console cannot do by itself:

- A song-based scene manager. Each song has its own saved mix and recall scope.
- **IEM-safe recall.** Protected IEM buses and every send to them are never saved or recalled.
- **Show check.** A readiness score for the whole show, with the exact items to fix. It also warns when a learned MIDI button is off or its WING port is unplugged.
- **Setlist find.** Search by song, artist or key when the show gets long.
- **Keyboard help.** Press **?** to see every shortcut on any screen.
- **WING buttons.** Learn the console's Custom Control buttons and use them for GO, PREV and UNDO.
- **Recall preview.** See what a song will write before you press GO.
- Per-song fade times, smooth fades, and click-free mute fades.
- Five-step undo and a five-deep scene history for every song.
- Automatic reconnect after a WiFi drop, and automatic data backups.
- A live mixer for inputs, aux, buses, mains, matrices and DCAs.
- Guarded recall of the WING's own scenes, with an IEM anchor.
- Main-output fade, fade-to-mute, OSC console and macros.

![Setlist screen](docs/setlist.png)

More screens: [Song](docs/song.png) · [Mixer](docs/mixer.png) · [WING](docs/wing.png) · [Tools](docs/tools.png)

## Connection: read this first

**WING control is OSC over the network. USB/ASIO is audio, not control.**

| Path | What it does |
|---|---|
| Ethernet / WiFi, UDP 2223 | Full control: faders, mutes, scenes, every parameter |
| USB-B, ASIO driver | 48 × 48 audio interface, plus MIDI I/O |
| USB MIDI remote | Limited mapped controls, not full scene control |

The app uses OSC. It works over WiFi. For live fades, a cable is better because UDP over WiFi can drop packets and make a fade stutter.

On the WING:

1. Connect the WING LAN port to your router or access point.
2. On the WING, open **SETUP → NETWORK** and note the IP address (or set a static IP / DHCP reservation).
3. Put the laptop on the same network. If you connect the laptop directly to the WING with a cable, set static IPs on both.
4. Allow the app through the Windows firewall on **private networks**. OSC is UDP.

The WING answers discovery on UDP 2222. If **Discover** finds nothing, enter the IP by hand. Discovery often fails when the WiFi access point blocks broadcasts or the firewall blocks UDP replies.

The WING has no OSC password. Use a trusted network, not open venue WiFi.

If **OSC Remote Lock** is on in the WING, the app shows `READ-ONLY`, and it refuses writes instead of failing silently. Turn the lock off in **SETUP → REMOTE**, then reconnect.

## Buttons on the WING

The app cannot add new buttons to the WING screen. The WING can, however, send MIDI when you press a Custom Control button. The app learns those buttons and runs its own actions. This is the same CC-button idea that wcc and wxfade use.

1. Connect the WING USB-B port to the laptop. The USB connection carries audio and MIDI. You can also use WING MIDI OUT with a USB-MIDI interface.
2. On the WING, open **SETUP → REMOTE**. Turn on the **MIDI REMOTE CONTROL** option for USB. This lets the console send MIDI over the USB cable.
3. Press **SETUP** twice to open **CC EDIT**. Pick a CC button.
4. Assign **MIDI NOTE (PUSH)** (or **MIDI CC (PUSH)**), MIDI channel 1, Note 60. Use a different note for each button.
5. In the app, open **Tools → WING buttons (MIDI)**. Press **Enable MIDI**. Choose an action, press **Learn**, then press that WING button.
6. Repeat for GO, PREV, UNDO, STOP, Fade mains out and Restore mains.

For MIDI CC, use **PUSH**, not TOGGLE. A toggle button sends only on every other press. A footswitch or any MIDI controller that sends a note or CC works too. A learned button is tied to the MIDI port it came from, so a note from another keyboard does not run the show.

If no MIDI input appears, check the USB cable and **SETUP → REMOTE**. On the WING Standard the port is **WING MIDI control**. On the Rack and Compact it is **WING MIDI DAW 2**. The app listens on every MIDI input and runs only the button learned on its own port.

MIDI is separate from OSC. OSC controls the mix. MIDI only carries the button presses. The mappings are saved in the app data file and stay after a restart.

## Quick keys

- **Space** — GO (next song)
- **P** — previous song
- **U** — undo the last recall
- **Esc** — stop the current fade
- **?** — open the shortcut panel

## Install and run

Requires Node.js 20 or newer.

```bash
npm install
npm start
```

Electron 40 is used because its installer supports Node 20. The app is a normal desktop window, not a browser page.

Useful scripts:

```bash
npm test        # 46 tests, including a fake WING over real UDP
npm run check   # syntax check plus the tests
npm run smoke   # hidden window, writes screenshots to the temp folder
```

### Set up Freebuff Desktop on a new PC

`setup-freebuff.ps1` downloads the official Freebuff Desktop app for Windows, installs it for the current user, and opens it. Use it on a new Windows 10 or 11 PC.

1. Copy this repository to the PC. A ZIP download is enough.
2. Open PowerShell in the repository folder.
3. Run:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-freebuff.ps1
```

The first screen asks you to sign in. Sign in once with your own Freebuff account. Freebuff keeps the session on that PC. The script does not save your password or token in the repository.

If Windows shows a SmartScreen warning, click **More info**, then **Run anyway**. The installer is not code-signed yet. If the download fails, get the app from [freebuff.com](https://freebuff.com).

`-SkipLaunch` installs the app without opening it. `-DryRun` shows the steps and downloads nothing.

## First show

1. Connect to the console.
2. Open **Tools**. Set the IEM buses (for example 5 and 6), the inputs that must never be recalled, the fade defaults, and the update rate. Save.
3. Open **Song → IEM safety** or **Tools → IEM send check** and run **Scan**. All active sends to IEM buses should be **PRE**. If the scan is incomplete, fix the network and scan again; do not trust a partial scan.
4. Add each song. Set its key, BPM and notes. Choose the Save and Recall scopes. Set a fade time.
5. Put the console in that song's starting mix. Press **Capture scene**. Repeat for each song.
6. If you use the WING's own scenes, open **WING**, press **Capture IEM anchor**, and leave **Guard IEM on scene recall** on.
7. On **Setlist**, press **Run full check**. Fix every red row before doors.
8. During the show, use **GO** or the space bar for the next song. **P** recalls the previous song. **U** undoes the last recall. **Esc** stops a fade.

Test with the PA muted before you trust it on a show.

## Show check

The top of **Setlist** shows a score from 0 to 100 and a list of checks. Green is ready, yellow is a warning, red is a blocker.

- **Run full check** reads the send modes from the console and checks the saved show data.
- It looks for a console link, OSC Remote Lock, protected IEM buses, a complete IEM scan, a saved anchor, uncaptured songs, empty recall scopes, DCA recall, duplicate names and a slow link.
- A missing scan is a blocker, not a warning. An unverified POST send can move an IEM mix.
- The scan and the anchor must cover every protected bus. The app asks for a new scan when you change the bus list.
- When the guard is on, an anchor that misses a bus is a blocker. When the guard is off, it is a warning.
- The check is advice, not a lock. A red row does not stop a recall. Read it and decide.

A full check scans every input and aux strip. It is quick on a cable and slower on WiFi. When every check passes except warnings, the card says **Ready with warnings**.

## Recall preview

Open a song. **Recall preview** shows what the next recall will write:

- How many strips and values are in the recall scope.
- The fade time for that song.
- How many IEM bus masters and sends are left alone.
- Which groups are in the recall scope.

The preview uses the saved scene only. It does not read or write the console.

## What gets saved and recalled

Each group has two switches:

- **Save** includes that group when you capture.
- **Recall** writes that group when you recall.

Each group also has part switches: **Fader**, **Mute**, **Pan** and **Sends**.

The app stores its own snapshots in a JSON file. It does not need a special WING show file, and it does not change the WING's scene list.

### IEM protection

These rules are enforced in code before any write:

1. A protected bus master is never saved or recalled.
2. A send to a protected bus is never saved or recalled.
3. A protected input is never touched.
4. Only groups and parts with Recall enabled are written.

The app also reads the send mode of every active send to a protected bus. If a channel fader or mute will move and one of its IEM sends is **POST**, the recall is blocked by default. A POST-fader send follows its channel fader, so the IEM mix would change. Fix it by setting that send to **PRE** (the app can do it), or enable **Allow POST-fader IEM sends** in Tools if you accept the risk.

Two WING features can still move an IEM mix indirectly:

- A DCA can control a protected bus fader. DCA recall is off by default. If you turn it on, check the DCA tags.
- A mute group can mute a protected bus. The app does not change mute groups, but a WING scene can.

### Scene history and undo

Every capture keeps the scene it replaces. The Song tab lists the last five, with the time and size of each one. **Restore** puts an older scene back and keeps the current one in the list, so a restore can be reversed. A restore changes the saved data only. The console changes when you recall the song.

The top bar keeps the last five recalls for **UNDO**. Each undo starts from the values that are on the console now, so two undos in a row still land in the right place. An undo also respects the IEM buses that are protected now: if a bus became protected after the recall, that value is skipped. Undo runs the same POST-fader check as a recall, so it is blocked when a fader move would change an IEM mix. The undo list is in memory and clears when the app closes.

### Fades

The WING has no native scene crossfade over OSC, so the app writes interpolated values at a fixed rate.

- Each song has a default fade time. Each group can override it.
- Faders, pans and send levels fade.
- A mute or send-on change is turned into a gain dip: the level goes to -∞, the mute switches, then the stored level comes back. This avoids a click and lets the next song fade up.
- 0 seconds means instant.
- The fade curve is Smooth or Linear, set in Tools.
- **STOP** on the progress bar stops a fade where it is. The console keeps the values it reached; undo is still available.

Fades send many UDP packets. Use 5 GHz WiFi or a cable for important shows. The update rate is adjustable.

## WING scenes and the IEM anchor

The **WING** tab is separate from songs.

- It lists the scenes in the open WING show, shows the active scene, and can recall by index, next or previous.
- **Capture IEM anchor** stores the protected bus masters and all sends to those buses.
- With **Guard IEM on scene recall** on, the app recalls the WING scene, then immediately puts the anchor back. The scene can still change channel faders; a POST-fader IEM send would follow them. PRE sends are safe.

Do not run app songs and WING scenes for the same show. Pick one system.

## Mixer and quick tools

- **Mixer** reads names, faders and mutes from the console. It refreshes while open.
- **FADE** on a strip fades it to silence, mutes it, and puts the fader back for the next unmute.
- **Fade mains** fades all main outputs to -∞. **Restore** brings them back.
- **Undo** reverses the last recall with the same fade time.
- **Macros** send one OSC message each.
- **OSC console** can Query, Set or Dump any WING node. This is the escape hatch for parameters the mixer does not show (EQ, dynamics, routing, FX).
- **Export backup** writes songs, settings and the anchor to one JSON file.

## Where data lives

Windows: `%APPDATA%\wing-master\wing-master-data.json`

Each save also writes these files next to the data file:

- `wing-master-data.json.bak` — the state before the last save.
- `backups/wing-master-YYYY-MM-DD.json` — one copy per day. The last 8 are kept.

The daily copy is written at the first save of the day. The `.bak` copy covers the most recent change. Use **Tools → Export backup** before firmware updates or laptop changes. Import replaces all songs, settings and the anchor.

## Limits and safety

- **No metering.** WING meters use a different binary protocol on TCP 2222. This app does not read them.
- **No deep channel editing.** EQ, dynamics, inserts and routing are not in the mixer. Use macros or the OSC console for those.
- **No WING scene authoring.** The app recalls existing WING scenes; it does not create or rename them.
- **The IEM anchor covers bus masters and sends, not bus processing or output routing.** A WING scene can change those. Use app songs when IEM safety must be absolute.
- **The show check uses the last IEM scan.** Send modes can change after a scan. Scan again after soundcheck.
- **The undo list is not saved.** It is in memory only, and it clears when the app closes.
- **A reconnect does not resume a fade.** If the link drops during a fade, the fade stops where it is. Check the mix, then recall again or use undo.
- **The app cannot draw buttons on the WING screen.** It can map the WING Custom Control buttons that send MIDI. Use the USB-B or DIN MIDI connection for this, not WiFi.
- **One console at a time.**
- OSC has no authentication. Keep the console on a trusted LAN.
- The app is a remote control. It can make the PA loud. Test with the PA muted.

## Protocol notes

- OSC control: UDP 2223.
- Discovery: UDP 2222, message `WING?`.
- Node dump: send a string `*` to a node, for example `/ch/1`. Do not dump `/ch` or `/`; the reply is too large.
- Bulk set: send `key=value,key=value` as a string to a node, or dotted keys to `/`.
- Scene recall: set `/$ctl/lib/$actionidx` and `/$ctl/lib/$action`, with `GO` or `GOTAG`. Use index 0 for NEXT/PREV.
- The protocol reference is by Patrick-Gilles Maillot, published by Behringer: [WING Remote Protocols](https://cdn-media.empowertribe.com/f255e02a7d164692b3ac2aff862cfcad/WING%20Remote%20Protocols%20FW%203.0.6.pdf).

## Project layout

```
main.js              Electron main process, IPC, data wiring
preload.js           Safe bridge for the UI
src/osc.js           OSC encoder/decoder, UDP, discovery
src/wing.js          WING session: capture, recall, scenes, anchor
src/plan.js          Scope filtering, recall preview and IEM-safe plans
src/check.js         Pre-show readiness checks
src/midi.js          MIDI button parsing, matching and validation
src/fade.js          Interpolation, mute dips, final landing
src/dump.js          WING node dump parser
src/store.js         JSON store and validation
ui/                  Desktop UI (no framework, no build step)
test/                Unit tests and a fake WING over UDP
setup-freebuff.ps1   Freebuff Desktop install for a new PC
```
