# Network output and device groups (design)

Status: **design.** Only the receiver fix in §3 is built.

There are two ways to light LEDs on another device over WiFi. They share one mechanism:

1. **Network strip (manual).** Add a strip to a device that isn't wired to a pin. Its pixels
   go out as DDP, Art-Net or sACN to a target you name by mDNS host or IP: another ChromaBay,
   a WLED, a Falcon, anything that takes a pixel stream.
2. **Play together (automatic).** Turn it on for several devices. They find each other on the
   WiFi and share their layouts, and the least constrained device becomes **leader**. The
   leader renders for everyone, using a network strip for each follower strip that it creates
   itself.

Both are WiFi-only. A boot runs either BLE or WiFi, never both (`gWifiMode`).

**One coordinate space.** Every strip renders the pattern on a canvas of its own `W×H` (`numLeds×1`
for a plain strip, `W×H` for a matrix, the ledmap's `W×H` for a custom layout). All of those canvases
are windows onto the same pattern image, so strips with the same `W×H` line up. That holds across
devices too. The leader never has to arrange anything: it renders each follower strip at that strip's
own canvas and layout, exactly as the follower would. Layouts that are meant to line up across
devices get the same `W×H`. Camera auto-layout of several devices would produce that.

---

## 1. UX

### Manual: add a network strip

On a WiFi-connected device: **Show Settings → LED Strips → Add strip** now asks *Wired* or
*Network*. A network strip's card has:

```
┌ Strip 3 · Network ──────────────────────────────────────────┐
│ Target   [ wled-porch.local              ] [ Find… ]          │
│ Protocol (•) DDP  ( ) Art-Net  ( ) sACN                       │
│ Start    pixel [ 0 ]            (universe [ 1 ] for Art-Net/sACN)
│ Shape    Strip | Matrix | Custom      [ Copy shape from target ]
│ LEDs     [ 300 ]                                              │
│ ● Sending to 192.168.1.40 · 300 px · 40 fps                   │
└──────────────────────────────────────────────────────────────┘
```

- **Target** works the same as adding a WiFi device: `name.local` or an IP. The input,
  validation and remembered hosts are shared with `WifiDevices.svelte`.
- **Find…** opens a picker of what is on the network: ChromaBays (`_chromabay._tcp`) and WLEDs
  (`_wled._tcp`), with name, host and LED count. Picking one fills Target. On iOS the app
  browses itself (BonjourDiscovery). A browser can't browse mDNS, so there the list comes from
  the **device**: it runs the mDNS query and reports the results through a new endpoint. That
  way the picker works everywhere WiFi control works.
- **Copy shape from target** sets LED count, matrix shape or ledmap from the target: from a
  ChromaBay's layout document (§2), or from a WLED's `/json/info` (`leds.count`, matrix size)
  plus its `ledmap.json`. The strip then renders exactly what the target would show.
- **Status line:** *Sending to IP · px · fps*, *Looking up wled-porch.local…*, or *Can't find
  wled-porch.local*. Next to LED Strips there's a total: *Network output 1,200 px ≈ 1.2 Mbit/s*.
  It turns amber at ~5,000 px.
- **If the target is a ChromaBay with DDP receiving off**, the card says so and offers *Turn on
  DDP on Porch* if the app is connected to it, or tells you to turn it on there.
- On a Bluetooth boot the card shows *WiFi only*, the same as streaming today.

Brightness, gamma, white point and power limits are not on the card: the target applies its own.

### Automatic: Play together

**Show Settings → Play together** (WiFi devices only):

```
Play together                                         [ on ]
  Group     [ Home ]          devices with the same name join
  Prefer this device as leader                        [ off ]
  ● Following Porch (ESP32-S3) · 3 devices
```

- Turn it on for each device that should join. Devices with the same group name on the same
  WiFi form a group; the default name is "Home", so turning it on is usually all you do.
- In **Devices**, a group shows as **one card**: the leader's name, then member chips (*Porch ★,
  Garage, Tree*), total LEDs, and status. Tap a chip to open that device's own settings.
- Pattern, parameters, brightness and Cycle on the group card go to the leader, and the whole
  group follows. The app connects to the leader; if you're connected to a follower, it moves
  you.
- Interact preview shows every member's strips, since the app already keeps their shapes in
  `deviceLayoutStore`.
- When the leader changes, the card says so for a few seconds: *Porch left · Garage is leading
  now*. A follower that loses the stream for 2 s plays its own pattern on the shared clock
  until a leader is back.
- The leader's LED Strips list shows the follower strips it is driving as read-only rows:
  *From group · Garage strip 1 · 300 px · 40 fps*. It's clear what the leader is doing, and
  nothing is saved to its config.
- **Client isolation.** Guest networks and some mesh systems block devices from reaching each
  other. Then beacons and DDP both fail without an error. If the app sees several ChromaBays
  with Play together on but they report no peers, the group card says *Your WiFi is blocking
  devices from talking to each other (client isolation)*.

The two features can be used together: a leader can have its own manual network strips too.

---

## 2. Design

### Network strips (firmware)

A network strip is an ordinary `LedStripConfig` with a new chipset value and a few new fields:

```
cs   = NET_DDP (70) | NET_ARTNET (71) | NET_SACN (72)
num, w, h, ort, layout     // unchanged: its shape, and so its render canvas
host = "wled-porch.local"  // mDNS name or IP literal
port = 0                   // 0 = protocol default (4048 / 6454 / 5568)
off  = 0                   // DDP: first pixel at the target; Art-Net/sACN: start universe
```

`pin`, `clk`, `rmt`, gamma, white point and dither are ignored; the receiver owns color and
power. A network strip uses no RMT channel, so it also gets around the C3's two TX channels.

`LedBus` gets `ITYPE_NET_*` internal types. `setPixelColor()` writes into a plain buffer, so
the renderer (canvas, layout, orientation) needs no changes. `show()` sends the buffer:

- **DDP**: 480 RGB pixels per packet, **PUSH on the last one**.
- **Art-Net / sACN**: 170 pixels per universe, then an ArtSync, or an sACN sync packet.

Pixels go out **unscaled**, and the receiver applies its own brightness and power limit.

**Resolving the target.** An IP literal is used as is. A `.local` name goes through
`MDNS.queryHost()`, which blocks, so it runs on a low-priority task. The result is cached,
refreshed every 60 s, and refreshed right away after a send error. Until it resolves, the
strip renders and drops the frame. The status line reads this state from device info.

**Unicast only.** Broadcast and multicast on WiFi go out at the AP's lowest rate with no
retries, and every station has to receive them.

**Bandwidth.** About 1 Mbit/s per 1,000 px at 40 fps, and every byte crosses the air twice
(sender → AP → target). A few thousand pixels per sender is realistic.

### Layout document (a standard feature)

Today the app builds a device's shape from LED config plus `LAYOUT_GET` for each strip. Make
it a single document that the device serves, for the app, peers and "Copy shape from target":

```jsonc
{ "v": 1, "id": "a1b2c3d4e5f6", "rev": 2913,
  "strips": [
    { "num": 300, "w": 300, "h": 1, "ort": 0 },
    { "num": 256, "w": 16, "h": 16, "ort": 8 },
    { "num": 120, "layout": { "w": 40, "h": 20, "map": "<base64 i16>" } } ] }
```

- `LAYOUT_DOC` endpoint, so it works over both BLE and WiFi (chunked like the library dump).
- `GET /layout` on a small HTTP listener on port 8081, for peers. The control WebSocket on 8080
  takes exactly one client, and a peer must not take the app's slot.
- `id` is the eFuse MAC, stable across renames and DHCP changes. `rev` is a hash of the
  document, so a peer re-fetches only when it changes.

### Discovery (Play together)

mDNS stays as is for the app. Add `id`, `grp` and `pt=1` to the `_chromabay._tcp` TXT record so
the app can draw group cards without connecting.

Peers send a **beacon**: about 100 bytes of UDP once a second on port 4049, to the subnet
broadcast address. Broadcast is fine at this size. ESPmDNS queries block and are too slow for
state that changes every second. The beacon carries:

`magic "CBGB" · ver · id · group-name hash · term · leader id · score · layout rev · pixel count · rssi · fw`

### Election

Each device ranks the beacons it hears the same way. The leader is the highest
`(prefer-leader, score, id)`.

The score is an integer, so ties stay deterministic. It counts:

- chip: S3 > ESP32 > C3, and PSRAM;
- free heap at idle;
- mains power over battery;
- RSSI, since the leader sends the most;
- fewer of its own pixels.

**Hysteresis.** The sitting leader keeps the role unless it misses 3 beacons, or a challenger
beats its score by more than 15%. Without this, RSSI noise flips leadership back and forth.

**Terms.** A takeover bumps `term`. A leader that hears a higher term, or the same term with a
better rank, steps down at once.

**Followers accept DDP from their leader's IP only.** So even a short split brain costs at
most a frame of flicker. This is not consensus, and it doesn't need to be.

### Leader and followers

**Leader:**

1. Fetches each member's layout document, again whenever `rev` changes.
2. Creates a **runtime** `NET_DDP` strip for each follower strip. Each gets the follower's IP,
   the follower strip's own `num/w/h/ort/layout`, and `off` = the sum of that follower's
   earlier strip lengths. That lines up with the follower's `setGlobalPixel` walk in physical
   order. These strips are never written to flash.
3. Renders as normal. Same-size canvases render once, which they already do today.
4. Sends group brightness to followers as a control message (`grp` channel on the beacon port),
   not as scaled pixels.
5. If total follower pixels × fps exceeds the send budget, lowers the stream fps (40 → 30 → 20),
   never the render rate.

**Followers:**

- Accept DDP from the leader even if user streaming is off. Being in a group turns this on;
  packets from any other source are ignored.
- Don't render while the stream is live. After 2 s without it, they play their own pattern on
  the shared clock.
- Keep their own power limit and brightness cap.

**Why one renderer instead of everyone rendering** on a shared clock, as Cycle does:

- Sync is exact.
- Stateful operators (feedback, particles, random) can't drift apart.
- Weak devices can show heavy patterns.
- One mic or motion sensor drives everything.

Cycle mode stays as it is.

---

## 3. Built: receiver shows whole frames

`RtStream` used to call `show()` after whatever packets one loop pass had drained, so a frame
split across two passes went out half old, half new. A dithering strip also transmits its
target between frames on its own (`ditherTick`), so holding back `show()` alone wouldn't have
fixed it.

Now packets go into a staging frame (RGB per global pixel, plus a bit per pixel marking it
written) and are committed to the strips in one go:

- **At a frame marker**, once the sender uses them: DDP **PUSH**, Art-Net **OpSync**, or an sACN
  **sync packet**. A sender that sent a marker in the last 4 s is in sync mode (the Art-Net 4
  rule), and its data waits for the next marker. xLights, WLED and Falcon set PUSH on the last
  packet of each DDP frame.
- **Otherwise at the end of the pass**, as before, so senders without markers behave as they
  always did. An sACN packet whose sync address is 0 never waits.
- **After 500 ms** a held frame is shown anyway, so a lost marker costs a delay, not a stuck
  frame.
- **If the heap can't spare the staging frame**, packets paint directly, the old way.

The emulator `stream` scenario covers it: one DDP frame in two packets 0.4 s apart. The first
half must stay hidden until the PUSH, then both halves appear together.

## Build order

1. ~~Receiver: whole frames~~ (done).
2. Network strips, manual: DDP first, then Art-Net/sACN. Target field, status line, bandwidth
   total.
3. Layout document (`LAYOUT_DOC`, `GET /layout`, device id). Move the app's layout read to it.
   Add **Find…** (device-side mDNS browse for the browser) and **Copy shape from target**.
4. Play together: beacon, election, leader's runtime network strips, follower
   accept-from-leader, failover, group card.

## Open questions

- **Frame timing.** DDP has a timecode field. Followers could show each frame at
  `timecode + fixed delay` to smooth out WiFi jitter. Only worth it if v1 looks jittery.
- **Strong followers rendering locally** instead of being streamed to, to save airtime. Only
  once bandwidth is a measured problem.
- **ESP-NOW** would skip the AP hop, but needs everyone on the AP's channel and phones can't
  see it. Not for v1.
