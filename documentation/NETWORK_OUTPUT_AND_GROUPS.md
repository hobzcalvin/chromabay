# Network output and device groups

Status: **built** (firmware feature levels 12 and 13), except the items under *Not built yet*.

There are two ways to light LEDs on another device over WiFi. They share one mechanism:

1. **Networked strip (manual).** A strip that isn't wired to a pin. Its pixels go out as DDP,
   Art-Net or sACN to a target you name by mDNS host or IP: another ChromaBay, a WLED, a
   Falcon, anything that takes a pixel stream.
2. **Play together (automatic).** Turn it on for several devices. They find each other on the
   WiFi and share their layouts, and the strongest device becomes **leader**. The leader renders
   for everyone, through networked strips it adds itself, one for each follower strip.

Both are WiFi-only. A boot runs either BLE or WiFi, never both (`gWifiMode`).

**One coordinate space.** Every strip renders the pattern on a canvas of its own `W×H` (`numLeds×1`
for a plain strip, `W×H` for a matrix, the ledmap's `W×H` for a custom layout). All of those canvases
are windows onto the same pattern image, so strips with the same `W×H` line up. That holds across
devices too. Nothing has to be arranged: the leader renders each follower strip at that strip's
own canvas and layout, exactly as the follower would.

---

## 1. UX

### Networked strip

**Settings → LEDs** has two buttons: **Add Strip** (wired, as before) and **Add Networked**
(feature level 12 and up). A networked strip's card:

```
┌ Strip 3 · Networked ─────────────────────────────── [Remove] ┐
│ Sends to   [ wled-porch.local              ] [ Find… ]        │
│ Protocol   [ DDP ▾ ]        Start pixel [ 0 ]                 │
│ ▸ Port                                                        │
│ [ Copy shape from target ]  Copied: 300 LEDs.                 │
│ Sending to wled-porch.local (192.168.1.40) · 18,204 frames    │
│ Strip | Matrix | Custom layout      LEDs [ 300 ]  Rotation …  │
└──────────────────────────────────────────────────────────────┘
```

- **Sends to** takes `name.local`, a DNS name or an IP, as when adding a WiFi device.
- **Find…** asks the *device* to search its network for 3 s. The device is the one that sends,
  so its network is the one that matters, and this works the same in a browser and in the app.
  It finds anything that announces it can show pixels:
  - ChromaBays (`_chromabay._tcp`, with LED count from the TXT record `leds`),
  - WLEDs (`_wled._tcp`),
  - any Art-Net node, through an ArtPoll (lighting consoles, Falcon/Advatek/etc. controllers,
    WLED and ChromaBay with Art-Net on). The node's first universe comes with it.

  The ChromaBays this app already knows (Bonjour on iOS, remembered hosts in a browser) are
  added to the list. Picking a row fills the target and protocol (Art-Net nodes get Art-Net at
  their universe, the rest DDP at pixel 0) and copies the shape from a ChromaBay or WLED.
  Nothing standard announces DDP or sACN receivers by mDNS, so those are typed in.
- **Copy shape from target** copies the target's strips: LED count, matrix size, and a custom
  layout when it has one. From a ChromaBay it reads the layout document (§2); from a WLED, its
  `/json/info` (`leds.count`, `leds.matrix.w/h`) and `/ledmap.json`. With DDP and a target of
  several strips, the extra strips are added as networked strips after this one, each at the
  next start pixel, so the target's whole layout is covered. Layouts are uploaded once the
  config is saved.
- **Picking a ChromaBay** reminds you to tick the protocol under its Realtime streaming, or it
  keeps playing its own pattern.
- **Status line**, from the LED config read-back: *Sending to host (IP) · N frames* (plus *· 30
  a second (over the WiFi budget)* when capped, below), *Looking up
  host…*, *Can't find host on the device's network*, or, on a Bluetooth boot, *Not sending: the
  device is on Bluetooth*.
- Pin, color order, gamma, white point and dither are not on the card: the target applies its
  own color correction, brightness cap and power limit.

### Play together

**Settings → Connection**, under Realtime streaming (feature level 12 and up):

```
Play together
  [x] Play together with other ChromaBays on this WiFi
  Group   [ Home ]
  [ ] Prefer this device to render
  Showing the picture from Porch. With Porch, Garage.
```

- Turn it on for each device that should join. Devices with the same group name on the same
  WiFi form a group; the default name is "Home", so turning it on is usually all you do.
- The status says what the device is doing: looking for others, rendering for the group (the
  leader also lists *From group: Garage, strip 1 · 300 LEDs* for each strip it drives), or
  showing the picture from the leader.
- Change pattern and brightness on the leader; the whole group follows, at the leader's
  brightness. A follower whose leader goes quiet for 2 s plays its own pattern again until a
  leader is back.
- Client isolation (guest networks, some mesh systems) blocks beacons and streams alike. The
  devices then stay *Looking for others*.

The two can be combined: a leader can have its own networked strips too, and a follower's
networked strips are in its layout document, so the leader drives them through the follower.

---

## 2. Design

### Networked strips (firmware)

A networked strip is an ordinary `LedStripConfig` with a new chipset value and three new fields:

```
cs   = NET_DDP (70) | NET_ARTNET (71) | NET_SACN (72)
num, w, h, ort, layout      // unchanged: its shape, and so its render canvas
host = "wled-porch.local"   // mDNS name, DNS name or IP literal
port = 0                    // 0 = protocol default (4048 / 6454 / 5568)
noff = 0                    // DDP: first pixel at the target; Art-Net/sACN: first universe
nst, nfr                    // read-only in the read-back: status, frames sent
```

`pin`, `clk`, `rmt`, gamma, white point and dither are ignored. A networked strip uses no RMT
channel, so it also gets around the C3's two TX channels. Its output is left out of the power
estimate, and it gets the global brightness without the power cap (the target has its own).

`NetOutputBus` (`net_output.h`) is the `ITYPE_NET_OUTPUT` bus. `SetPixelColor()` writes into a
plain buffer, so the renderer (canvas, layout, orientation) needs no changes. `Show()` sends it:

- **DDP**: 480 RGB pixels per packet, **PUSH on the last one**.
- **Art-Net / sACN**: 170 pixels per universe, then an ArtSync or an sACN sync packet.

**Resolving the target.** Targets share an 8-slot table. An IP literal is used as is. A `.local`
name goes through `MDNS.queryHost()`, any other name through DNS, on a low-priority task, since
both block. Until it resolves, the strip renders and drops the frame; send errors trigger a new
lookup.

**Memory.** Every strip renders at its own size, one after another, into the same buffers, so those
fit the largest single strip (12 bytes a pixel). A networked strip is only taken on if 40 KB of heap
stays free after it. One that doesn't fit is held: it sends nothing, so its target plays its own
pattern, it doesn't count toward the send budget, and its status (`nst`) is `nomem`. On a leader the
follower's entry in `ptstrips` says `"nomem":1`.

**Unicast only.** Broadcast and multicast on WiFi go out at the AP's lowest rate with no
retries, and every station has to receive them.

**Bandwidth.** About 1 Mbit/s per 1,000 px at 40 fps, and every byte crosses the air twice
(sender → AP → target). A few thousand pixels per sender is realistic.

**Bandwidth.** Under the strip list, *Networked: 4,800 LEDs ≈ 3.5 Mbit/s at 30 frames a
second*. All networked strips together (wired ones don't count, and the leader's runtime strips
for Play together do) share a budget of 160,000 pixels a second (`SEND_BUDGET_PX_PER_S`), about
4,000 LEDs at 40 fps. Over it, every networked strip drops to 30, 20 or 10 frames a second, the
first tier that fits. They send on a shared time bucket, so all targets get the same frames;
patterns still render at full speed for the wired strips. The read-back reports the rate as
`nfps` (0 = every frame); the app mirrors the tiers in `networkSendFps()`.

### Layout document (a standard feature)

Every WiFi boot serves its layout on port 8081 (the control WebSocket on 8080 takes one client,
and a peer must not take the app's slot):

- `GET /layout`: JSON, for people and other software.
- `GET /layout.mpk`: the same as MessagePack, for peers (maps as binary `i16le`).

```jsonc
{ "v": 1, "id": "a1b2c3d4e5f6", "rev": 2913, "name": "Porch",
  "strips": [
    { "num": 300, "w": 300, "h": 1, "ort": 0 },
    { "num": 256, "w": 16, "h": 16, "ort": 8 },
    { "num": 120, "w": 120, "h": 1, "ort": 0, "net": 1,
      "layout": { "w": 40, "h": 20, "map": "<base64 i16le>" } } ] }
```

`id` is the eFuse MAC, stable across renames and DHCP changes. `rev` is a hash of the document,
so a peer re-fetches only when it changes. Strips the device added for Play together are left
out.

Over BLE (and over WiFi, through the same endpoint), `LAYOUT_GET` request `0xF8` answers with the
same document as MessagePack (feature level 13), in the usual chunked notify frames. The app
reads all strips and layouts in one go this way (`readLayoutDocument`) instead of one request
per strip, and falls back to per-strip reads on older firmware.

### Find (`NET_FIND`, `a0be83e0`)

Read, write and notify, over BLE and WiFi like every endpoint:

- write `scan`: mDNS browse (on a worker task) plus an ArtPoll to the subnet broadcast; replies
  are merged by IP; after 3 s it notifies `{"scanning":false,"link":true,"found":[{name, host,
  ip, kind: chromabay|wled|artnet, leds?, uni?}]}`. With no WiFi link it answers at once with
  `link:false`.
- write `shape:<host>`: notifies `{"shape":{"strips":[...]}, "host", "kind"}` or `"shape":null`.
- read: the last scan.

A device with Art-Net receiving on answers ArtPolls itself, so consoles and other ChromaBays find
it.

### Play together: beacons and election (`play_together.h`)

Each member broadcasts a 62-byte **beacon** once a second on UDP 4049:

`"CBGB" · ver · flags (prefer, leading) · id · group-name hash · term · leader id · score · own pixels · layout rev · brightness · name`

Broadcast is fine at this size and rate; ESPmDNS queries block and are too slow for state that
changes every second. A peer is gone after 3.5 s without a beacon.

The same beacon also goes straight to each member already known. WiFi doesn't acknowledge or
resend broadcasts, and a leader that missed three in a row dropped the group for a few seconds;
unicast packets are resent.

The leader is the highest `(prefer, score, id)`. The score is an integer, so ties stay
deterministic: chip (S3 > ESP32 > C3), PSRAM, free heap, not on battery, RSSI (the leader sends
the most), minus a little for its own pixel count.

**Hysteresis.** A sitting leader keeps the role unless it disappears, or a challenger is
preferred or beats its score by more than 15%. **Terms**: a takeover bumps `term`; a leader that
hears a higher term steps down.

### Group card (Devices page)

On WiFi boots with Play together on, device info carries `ptg` (group), `ptr` (role) and
`ptl` (the leader's `id`), and the mDNS TXT record `grp`, `role`, `lead` and `id`, updated as the
group changes (feature level 13). An empty TXT value (`grp` or `lead` with Play together off, or
no leader yet) is left out of the record, not sent bare: the App Store iOS app crashes on a key
with no `=`, and on an empty record. For the same reason the service is added with its whole
TXT record in one call, so its first announcement is never empty. The apps read a missing key as
empty. The Devices page re-reads device info of connected WiFi devices
every 10 s, and puts two or more connected devices of one group in one card:

```
┌ “Home” playing together ──────────────────────────────┐
│ (★ Garage) (Attic) (Porch)                            │
│ ┌ Garage ─ Brightness ▬▬▬▬▬○ ─ [Disconnect] ────────┐  │
│ │ ▶ Settings                                        │  │
│ └───────────────────────────────────────────────────┘  │
└───────────────────────────────────────────────────────┘
```

The leader's card is open, because its patterns and brightness are what everyone shows. Tapping
another chip opens that device's own card (its strips, its WiFi). When the leader changes, a
notice says so: *Porch left · Garage is leading now*. Nearby devices that aren't connected show
*Leading “Home”* or *Playing with “Home”* from their TXT record (iOS).

### Leader and followers

**Leader:**

1. Fetches each follower's `/layout.mpk` (HTTP, on a worker task), again when its `rev` changes.
2. Adds a **runtime** `NET_DDP` strip for each follower strip: the follower's IP, the strip's own
   `num/w/h/ort/layout`, and `noff` = the sum of that follower's earlier strip lengths, which is
   where the follower's DDP receiver puts them. Runtime strips are never saved and never
   reported in the LED config.
3. Renders as normal and sends its brightness in its beacons.

**Followers:**

- Accept DDP from the leader's IP even with streaming off; other senders' DDP is ignored while
  following. Frames are shown whole (§3).
- Take the leader's brightness.
- After 2 s without the stream, play their own pattern.

**Why one renderer instead of everyone rendering on a shared clock**, as Cycle does: sync is
exact; stateful operators (feedback, particles, random) can't drift apart; weak devices can show
heavy patterns; one mic or motion sensor drives everything. Cycle mode stays as it is.

### Tests

Emulator scenarios (`esp32/test/emu`):

- `net-strip`: DDP and Art-Net output bytes against the WASM render.
- `play-together`: fake beacons make the device follow, then show the leader's stream at the
  group brightness with its own streaming off, then go back to its own pattern; a weaker peer
  makes it lead, with a newer term; Find over BLE answers `link:false`.
- `gatt`: the endpoint table, including duplicate UUIDs.

- `mixed-shapes`: a 20x20 strip and a 2,000-pixel line run together; a 16,000-pixel one is held as
  `nomem` while the rest keep going.
- `net-budget`: a 20-pixel and a 4,600-pixel DDP strip; both report `nfps` 30, send about 30
  times a second, and send the same frames.
- `play-together` also serves a peer's `/layout.mpk` from the test, through the emulator's NAT
  (patched so `10.0.2.2` reaches the host's loopback,
  `patches/esp32sim-nat-gateway-host.patch`), and checks the leader streams the peer's strip.
- `content-gen` reads `LAYOUT_GET 0xF8`.

Find's network side needs other hosts on the network; it is covered by unit tests of the parsing
(`net-strips.test.ts`).

**Image size.** The HTTP client is a small one of our own (`net_http.h`): Arduino's
`HTTPClient` cost 110 KB and pushed the C3 release image (with Sentry) past its 1.75 MB app
slot, so it reset-looped at boot. `scripts/check_image_fits.py` now fails the release and
emulator workflows when an image is larger than the smallest app slot in its partition table
(no-WiFi images also against the legacy 0x150000 OTA slot).

---

## 3. Receiver shows whole frames

`RtStream` used to call `show()` after whatever packets one loop pass had drained, so a frame
split across two passes went out half old, half new. A dithering strip also transmits its
target between frames on its own (`ditherTick`), so holding back `show()` alone wouldn't have
fixed it.

Now packets go into a staging frame and are committed to the strips in one go. The staging
frame lives in the pattern renderer's lane buffers, which hold nothing between frames and sit
idle while a stream is live, so it costs no extra memory (a separate buffer only if the lanes are
too small, and direct painting if the heap can't spare that either). Commit happens:

- **At a frame marker**, once the sender uses them: DDP **PUSH**, Art-Net **OpSync**, or an sACN
  **sync packet**. A sender that sent a marker in the last 4 s is in sync mode (the Art-Net 4
  rule), and its data waits for the next marker. xLights, WLED and Falcon set PUSH on the last
  packet of each DDP frame.
- **Otherwise at the end of the pass**, as before, so senders without markers behave as they
  always did. An sACN packet whose sync address is 0 never waits.
- **After 500 ms** a held frame is shown anyway, so a lost marker costs a delay, not a stuck
  frame.

## Not built yet

Ideas, not planned. Build them only if real groups show the need.

### Frame timing (show each frame at a fixed delay)

**Problem.** A follower shows a frame the moment it arrives. WiFi delivers unevenly (one frame
5 ms after the leader renders it, the next 40 ms), so motion can stutter. The leader shows its
own LEDs at once, so followers also trail it by that same varying amount.

**Idea.** The leader stamps each frame with a show time a fixed delay ahead (say 50 ms), and
everyone, the leader included, holds the frame until then. Needs:

- **A shared clock.** Beacons could carry the leader's time, and followers keep an offset,
  NTP-style, taking the lowest-delay samples.
- **The stamp.** DDP has a timecode field (the T flag plus 4 bytes), so the stream format stays
  standard. Art-Net and sACN have none, but Play together uses DDP.
- **A buffer** of one or two frames per device. These could share the renderer's lane buffers,
  as stream staging does.

**Cost.** The whole group lags by the delay, slightly noticeable on sound-reactive patterns.
Frames that arrive after their show time are shown at once (or dropped).

**When.** Only if groups look choppy or out of step on real routers.

### ESP-NOW

**What.** Espressif's peer-to-peer frames: ESP32s send straight to each other, no router hop.
A few milliseconds of latency, no competing with the router's other traffic, and **no WiFi
network needed at all**, which suits outdoor and event installations.

**Limits.**

- **Packet size.** ESP-NOW v1 (our Arduino core 2.x / IDF 4.4) carries 250 bytes, about 80 RGB
  pixels, so a 300-LED follower is 4 packets a frame. ESP-NOW v2 (IDF 5.4+) carries about 1470
  bytes. Big groups would hit the send budget sooner.
- **One channel.** Every device must be on the same WiFi channel. When joined to a router that's
  the router's channel; without one, the group picks a fixed channel.
- **Phones can't speak it.** The phone still controls the leader over BLE or WiFi.
- No delivery guarantee or ordering beyond per-packet ACKs; frame markers (like DDP PUSH) still
  needed.

**The interesting version.** Play together on Bluetooth boots: the phone controls the leader
over BLE, and the leader streams to followers over ESP-NOW, no router anywhere. That needs BLE
and the WiFi radio (ESP-NOW only, no station) running in the same boot, which the firmware
doesn't do today (`gWifiMode` picks one). BLE + ESP-NOW coexistence is supported by ESP-IDF, but
costs heap and some radio time.

## Waiting on an App Store release

See [NEXT_IOS_RELEASE.md](NEXT_IOS_RELEASE.md) (the Bonjour TXT fields are listed there).
