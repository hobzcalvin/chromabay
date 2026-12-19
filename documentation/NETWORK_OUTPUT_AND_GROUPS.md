# Network output and device groups (design)

Status: **design only, nothing built yet.** Two features that turn out to be one mechanism:

1. **Network strips.** A device can add a strip that isn't wired to a pin. Instead it sends
   that strip's pixels over WiFi (DDP, Art-Net, or sACN) to something else on the network:
   another ChromaBay, a WLED, a Falcon, anything that takes pixel streams.
2. **Groups.** WiFi devices find each other, swap layouts, and elect the least constrained one
   as **leader**. The leader renders the pattern for everyone and streams pixels to the others.
   Under the hood, the leader just adds a network strip for each follower strip. That makes
   feature 2 a client of feature 1.

Both are WiFi-only. A boot runs either BLE or WiFi, never both (`gWifiMode`), and a BLE boot has
no IP stack.

---

## 1. Network strips

### Where to send: yes, a destination address is required

Every useful option is **unicast UDP**, so the strip needs a destination. On WiFi, avoid the
alternatives:

- **Broadcast** goes out at the AP's lowest basic rate (often 1–6 Mbit/s), with no ACK and no
  retries, and every station on the network has to wake up to receive it. A few hundred pixels
  at 40 fps would load the whole network.
- **Multicast** (normal sACN) has the same problem on most APs, unless the AP converts
  multicast to unicast, which most consumer APs don't. Keep multicast sACN as a receive option.
  Don't use it as a send default.

What to store as the destination, in order of preference:

| Destination | Stored as | Resolved by | When to use it |
|---|---|---|---|
| **ChromaBay device** | its stable device id (see §3) | group beacons (§2), which carry `id → IP` | the default when the target is ours. Survives DHCP changes |
| **mDNS host** | `wled-porch.local` | `MDNS.queryHost()`, cached, re-resolved every ~60 s and after a send error | WLED and most hobby controllers |
| **IP literal** | `192.168.1.40` | none | static-IP gear (Falcon, PixLite) |

So the config takes a **host string**, not just an IP. The firmware keeps a resolved
`IPAddress` cache next to it. Resolve off the render path: `queryHost` blocks for up to its
timeout, so run it in a low-priority task and keep sending to the last good IP meanwhile.
While a strip has no resolved IP, it renders and discards the frame.

The app helps fill this in. It already browses `_chromabay._tcp`. It can also browse
`_wled._tcp` (WLED advertises it) and offer the results in a picker, so users rarely type an
address. If the target is another ChromaBay, the app stores its device id, not its address.

### Config

A network strip is an ordinary `LedStripConfig` with a new chipset value and a few extra fields:

```
cs   = NET_DDP (70) | NET_ARTNET (71) | NET_SACN (72)
num, w, h, ort, layout     // unchanged: its shape, and so its render canvas
host = "wled-porch.local"  // or a device id, prefixed "cb:" + id
port = 0                   // 0 = protocol default (4048 / 6454 / 5568)
off  = 0                   // DDP: first pixel at the target; Art-Net/sACN: start universe
fps  = 0                   // 0 = follow the render loop; else a send-rate cap
```

`pin`, `clk`, `rmt`, gamma, white point and dither are ignored. Those belong to the receiver,
which knows its own LEDs. Because a network strip uses no RMT channel, it also gets around the
ESP32-C3's two TX channels.

### Firmware

Add `LedBus` internal types `ITYPE_NET_DDP` / `ITYPE_NET_ARTNET` / `ITYPE_NET_SACN`:

- `begin()` opens a `WiFiUDP` and allocates the pixel buffer. No pins.
- `setPixelColor()` writes into the buffer, as for any strip, so the renderer (canvas, layout,
  orientation) treats it like any other strip and needs no changes.
- `show()` packs the buffer and sends it:
  - **DDP**: 480 RGB pixels per packet, with the offset in the header, and the **PUSH flag on
    the last packet only**.
  - **Art-Net / sACN**: 170 pixels per universe, followed by an ArtSync if the receiver
    supports it.
- `canShow()` is always true.
- On a BLE boot, network strips do nothing. They stay in the config and the app shows them
  as "WiFi only". This matches how streaming is labelled today.

**Brightness and power.** Send **unscaled** pixels and let the receiver apply its own global
brightness and power limit (`setBrightnessCap`). Only the receiver knows its PSU. Our
receiver already applies brightness at the bus. So the sender's global brightness doesn't
reach a network strip, unless the strip is in a group, where the leader syncs brightness
separately (§2).

**Bandwidth.** DDP costs 3 bytes per pixel, so 1,000 px at 40 fps ≈ 120 kB/s ≈ 1 Mbit/s. On
infrastructure WiFi, every byte crosses the air twice (sender → AP → receiver). An ESP32
sending UDP with `WiFi.setSleep(false)` handles a few thousand pixels at 40 fps on a decent
network. Show a running total in the app and warn above ~5,000 px. Weak signal (RSSI below
about -75 dBm) hurts most.

### A receiver fix this needs

`RtStream::tick()` currently calls `ledMgr.show()` after whatever packets it has drained in one
loop pass. If a frame arrives split across two loop passes, the strip shows a torn frame. When
a DDP packet has the PUSH flag, the receiver should buffer packets and show only on PUSH. For
Art-Net, it should show on ArtSync when the sender uses it. Senders that never set PUSH keep
today's behavior. WLED does the same.

---

## 2. Groups: discovery, layout exchange, one leader

### Why a leader instead of everyone rendering

There are two ways to make several devices act as one display.

| | **A. Everyone renders** (like Cycle mode today) | **B. One leader renders, others display** |
|---|---|---|
| Network | a little control traffic | continuous pixel stream |
| Sync | shared clock, close but not exact | exact: one renderer |
| Stateful operators (feedback, particles, raindrops, anything random) | drift apart unless fully deterministic | identical by construction |
| Weak devices (C3, no PSRAM) | must render the whole pattern themselves | only display pixels |
| A pattern that flows across devices | each device renders the whole scene canvas | rendered once |
| Mic / motion reactivity | each device hears its own mic | one input drives everything |
| Leader dies | n/a | followers' stream timeout drops them back to their own pattern |

**Build B.** It's what "least constrained device runs the patterns" asks for, and it needs
almost nothing new on followers: they already receive DDP and already fall back after
`rtTimeoutSec`. Mode A is what Cycle mode does now, and it stays as is.

### Discovery: a UDP beacon, alongside mDNS

mDNS stays for **the app** to find devices. Peer state needs faster updates than mDNS gives on
an ESP32: `MDNS.queryService` blocks, and TXT records are slow to propagate. So add a small
**beacon** on UDP port 4049, sent to the subnet broadcast address once a second. At ~100 bytes
per second per device, broadcast is fine here. The beacon carries:

```
magic "CBGB", ver
id          stable device id (eFuse MAC, 6 bytes); never the name
group       group id (u32, 0 = not grouped), set by the app
term        leadership term (u32)
leader      id of the leader this device follows (or itself)
score       capability score (§ election)
layoutRev   hash of its layout document; changes when its strips or layouts do
pixels      total physical pixels
rssi, fw
```

Also add `id` and `group` to the mDNS TXT record, so the app can show groups without
connecting.

**Client isolation.** Guest networks and many mesh systems block station-to-station traffic.
Then beacons, DDP and everything else here fail without an error. Detect it: if a device hears
no beacons but the app can see other ChromaBays over mDNS, the app says *"Your WiFi blocks
devices from talking to each other (client isolation)"*.

### Layout reporting as a standard feature

Today the app learns a device's shape by reading the LED config plus `LAYOUT_GET` for each
strip, and stores it in `deviceLayoutStore`. Make that one versioned **layout document** that
the device itself serves. Then the app, a peer, or a future tool can all ask for the same
thing:

```jsonc
{
  "v": 1, "id": "a1b2c3d4e5f6", "rev": 2913,
  "strips": [
    { "num": 300, "w": 300, "h": 1, "ort": 0 },                       // linear
    { "num": 256, "w": 16, "h": 16, "ort": 8 },                       // serpentine matrix
    { "num": 120, "layout": { "w": 40, "h": 20, "map": "<base64 i16>" } } // ledmap
  ],
  "place": { "x": 0, "y": 0, "w": 1, "h": 1, "rot": 0 }  // where this device sits in its group's space
}
```

- **Over the control protocol:** a new `LAYOUT_DOC` endpoint, a row in `ENDPOINTS`, so it
  works over both BLE and WiFi. Chunk it like the library dump.
- **For peers:** `GET /layout` on a small HTTP listener on port 8081. The control WebSocket on
  8080 holds exactly one client, so a peer must not take the app's slot.
- `rev` is the same hash the beacon carries. A peer re-fetches only when `rev` changes.

### Group space: where each device sits

Rendering continuously across devices needs a shared coordinate space. Each strip already
renders on its own canvas, and strips with the same `W×H` already share one image
(ARBITRARY_LAYOUTS.md, "Multi-strip"). Groups extend that idea across devices:

- The group has a **scene canvas** `SW×SH` (≤ 256 per side, the renderer's cap).
- Each member has a `place` rect in the scene. Set it in the app by dragging devices on a
  canvas, or by running camera auto-layout over several devices at once. Calibration already
  flashes a per-LED binary code, so it would only need to add a device bit or run once per
  device.
- The leader turns each follower strip's own map into a **ledmap in scene coordinates**: every
  LED's position is transformed by `place` and snapped to a scene cell. This produces an
  ordinary ledmap at `SW×SH`.

With `place` unset, each follower strip is rendered at its own canvas, exactly as it would
render alone. That's still useful (perfect sync, offloading heavy patterns) and needs no
arranging.

### Leader mode = network strips

When a device becomes leader, it:

1. Fetches every member's layout document.
2. Creates a **runtime-only network strip** (`NET_DDP`) for each follower strip. Its
   destination is the follower's id; its layout is the scene-space ledmap from above; its
   `off` is the sum of the follower's earlier strip lengths, so it lines up with the
   follower's `setGlobalPixel` indexing in **physical** order (not `rtLayout`). These strips
   are never saved to the config.
3. Renders as usual. Its own strips and the network strips all draw from the same scene
   canvas.

Followers:

- Accept DDP from **their current leader's IP only**, even if the user turned streaming off.
  Group membership turns this on. Packets from any other source are ignored, which also
  handles a brief split brain.
- Don't render their own pattern while the stream is live. If it stops for ~2 s (a group
  timeout, separate from `rtTimeoutSec`), they fall back to their own pattern on the shared
  clock until a leader comes back.
- Keep their own brightness cap and power limit. Group brightness is a control message from
  the leader, not a scale on the pixels.

The leader needs its own WiFi send budget. If the sum of follower pixels × fps is over budget,
lower the stream fps (say from 40 to 30), not the render rate.

### Election

Each device computes the same ranking from the beacons it hears.

**Score** (higher is better; prefer an integer formula over float weights so ties stay
deterministic):

| Factor | Why |
|---|---|
| chip: S3 > ESP32 > C3; PSRAM present | render speed and canvas buffers |
| free heap at idle | headroom for the scene canvas plus N stream buffers |
| on mains, not battery (power.h) | the leader sends all the time |
| RSSI | it transmits the most data |
| fewest own pixels | own output competes with rendering |
| user "prefer as leader" pin | escape hatch; outranks everything else |

**Rules:**

- Leader = highest `(pinned, score, id)`.
- **Hysteresis.** A sitting leader keeps the role unless it misses 3 beacons, or a challenger
  beats its score by more than a margin (say 15%). Without this, RSSI noise flips the
  leadership back and forth.
- A takeover bumps `term`. A device that hears a beacon with a higher `term`, or the same
  term and a better `(score, id)`, while it thinks it is leader steps down at once. With
  followers accepting only one source, the worst case is a frame or two from the old leader.
- This is not consensus, and it doesn't need to be: the cost of being briefly wrong is a
  flicker, not lost data.

### What the app does with a group

- The Devices list shows a group as one entry: its leader, plus member chips.
- Pattern, parameter, brightness and Cycle changes go **to the leader only**. Its library and
  cycle list drive the group. If the app is connected to a follower, the follower forwards
  writes to the leader over the peer channel (or the app reconnects to the leader; the
  simpler option).
- The Interact preview draws the scene: every member's layout placed in group space. The
  app already has the data for this in `deviceLayoutStore`.

---

## 3. Device identity

Both features need an id that survives renames and DHCP changes. Use the eFuse MAC
(`ESP.getEfuseMac()`). It's already unique per chip. Show it nowhere; use it in beacons, the
layout document, mDNS TXT, and network-strip destinations (`cb:<id>`).

## Build order

1. **Receiver:** honor DDP PUSH / ArtSync. Small, standalone, and it improves xLights today.
2. **Network strips**, configured by hand: DDP first, then Art-Net. Destination is an IP or an
   mDNS host. App: chipset option, host field, a `_wled._tcp` + `_chromabay._tcp` picker,
   bandwidth readout.
3. **Device id + layout document** (`LAYOUT_DOC` endpoint, `GET /layout`). Move the app's
   layout read to it.
4. **Beacons + groups without placement:** election, leader-created network strips, follower
   accept-from-leader, failover. Each follower renders at its own canvas.
5. **Group space:** placement UI, scene-space ledmaps, multi-device camera auto-layout.

## Open questions

- **Frame timing.** DDP has a timecode field. A follower could hold a frame and show it at
  `timecode + fixed delay` on the shared clock. That smooths out WiFi jitter, at the cost of
  added latency. Only worth it if v1 looks jittery.
- **Mixed groups.** A strong follower could render locally (mode A) instead of being
  streamed to (mode B), which saves airtime. Leave this out until bandwidth is a measured
  problem.
- **ESP-NOW** gives lower latency and no AP hop, but it needs every device on the AP's
  channel, and phones can't see it. Don't use it for v1. It could help larger groups later.
