# Motion reactivity, battery and the status light

This is the "Controller board" experimental channel (`experimental.json` id `board`). It builds on
the audio channel ([AUDIO_REACTIVITY.md](AUDIO_REACTIVITY.md)) and adds what the ChromaBay
controller board (`hardware/controller-board`, rev A) carries: a motion sensor, a battery and a
status light. All of it also works on other boards wired the same way.

## The controller board is set up by itself

At boot the firmware looks for the board's motion sensor (an LSM6DS3TR-C answering on I2C,
GPIO 8 / 9). When it finds it, every setting that was **never saved** defaults to the board's
wiring:

| What | Pins | Default |
|---|---|---|
| Microphone | PDM: clock 38, data 39 | on |
| Motion sensor | I2C SDA 8, SCL 9 (0x6A) | on |
| Battery | GPIO 10 through a 1M/1M divider (×2), charger "power good" on GPIO 12 | saver on |
| Status light (green) | GPIO 41, active high | button, pattern, app commands, low battery, power on |
| Current limit | | 1.8 A (the LED rail is a 5 V / 2 A boost) |
| LEDs | WS2812 on D1 = GPIO 16 (the existing default) | |
| Relay / shifter /OE / button | 37 / 36 / 42 (already on main, every S3) | |

A saved setting always wins. On any other board nothing is assumed: these features are off
until set up. Device info carries `"board":"cb-ctrl-a"` when the board was recognised; the device
card shows "Board: ChromaBay controller" and the battery level.

## Motion

Set up under **Devices → (device) → Motion**. It applies as you change it.

- **Sensor**: an ST LSM6DS3-family part (LSM6DS3, -TR-C, DSL, DSO, ISM330; I2C 0x6A / 0x6B) or an
  InvenSense MPU-6050 / 6500 / 9250 (0x68 / 0x69) on any two GPIOs, found automatically, or
  **Simulated** (the rocking display the app's preview shows) to try patterns without one.
  - *PIXO Pixel* (idlehandsdev/pixopixel, classic ESP32): MPU-6050 on SDA 23 / SCL 22; with the
    board lying flat and the display read normally, right = sensor +Y, up = sensor −X. Its LEDs
    are a 16x16 APA102 (DotStar, BGR) matrix, data GPIO19 / clock GPIO18, rows not serpentine.
    Driven over hardware SPI (2 MHz by default; the strip's Clock Speed setting changes it).
    MPU-6050s carry offsets of ~0.1 g per axis, so "still" (for learning the gyro's zero) is
    judged by a steady magnitude, not by it being exactly 1 g.
- **Live view**: a square standing for the display as you face it, with a ball that rolls
  downhill, plus how it's oriented ("upright", "lying face up", …), how far it's turned, shake and
  spin levels, and tap counters.
- **Which way is up**, *Square to the display*: two of the sensor's six signed axes, *up* and *right* (the third follows,
  so all 24 rotations are possible and mirror images are not). Hang the display the way it will be
  used and press **Up = how it hangs now**; then tip it right and press **Mirror** or **Rotate 90°**
  until the ball rolls the same way. Defaults: up = sensor +Y, right = sensor +X.
- **Which way is up**, *Any angle*: for a board built in at any other angle. **Up = how it hangs
  now** averages the sensor for about a second (and refuses if the display moves) and takes exactly
  that as up. One reading can't say which way the display faces, so that is kept as it was, which is
  already right for a board parallel to the display with its component side toward you. **Front =
  tipped back now**, pressed with the display on its back or tipped back 20° or more, settles the
  rest for any mounting. **Board turned** shows the turn in the display's plane and can be typed.
  Switching back to *Square* picks the nearest axes. The math is in `src/lib/motionMount.ts`.
  An accelerometer's own offset (up to ~0.1 g on an MPU-6050) shifts the result by a few degrees.
  - *Not yet checked on a board:* which physical direction the sensor's axes point. From the
    footprint (unrotated, pin 1 toward the USB end) and ST's drawing, +Y should point toward the
    USB end and +Z out of the component side. The live view settles it either way.
- **Taps**: sensitivity, and **Tapping the device works like its first button** (tap = click, double
  tap = double click; off by default so bumps don't change things). The sensor's own tap engine
  is used on the LSM6DS3 / DSL; other parts (the MPU-6050 included) fall back to a software
  detector.

### In patterns

- **Automation**: under a parameter's 🔄, the 📳 Motion row.
  - *Tilt ←→*, *Tilt ↑↓*: 0.5 when level, toward 1 as the right / bottom edge dips.
  - *Turn*: how far the display is turned about the viewing axis, 0..1 (wraps).
  - *Shake*, *Spin*, *Tap* (a pulse on each tap).
  - The duration field is smoothing: an even glide for Tilt / Turn, a release for the others.
- **Nodes** ([NODES.md](NODES.md)):
  - **Sand**: grains with sub-pixel positions, one per pixel, falling along the *apparent*
    gravity (shakes included, so shaking throws them), sliding off piles at a natural slope.
    The classic LED-matrix "pixel dust" approach.
  - **Fluid**: a small FLIP simulation (particles carry the water and its color; a grid of up to
    32 × 32 cells keeps it incompressible), the technique behind the well-known LED fluid pendants.
    Water (foam where it's fast), rainbow, or one color.
  - **Motion**: the sensor as an image (Ball, Horizon, Tilt → R/G/B, Shake, Tap), like the Audio node.
  - **G-Force**: a g-meter, made for a car. A dot sits in the middle and is pushed off it by
    acceleration, like a ball in a shallow bowl: speeding up throws it **down** (toward you),
    braking **up**, a turn to the **outside** of the curve. Distance from the middle is strength,
    reaching the edge at **Full scale** (0.5 g: everyday hard braking is ~0.3–0.5 g; use 1 g for a
    track). Green → yellow → red with strength, or one color; **Trail** leaves a fading tail,
    **Smoothing** takes the road buzz off.
    - *Gravity is removed* by keeping a slow average of the reading as "level" (**Settle**, 20 s;
      the first 2 s lock on quickly), so a held brake still reads as braking, while a hill or the
      mount's own tilt fades out over the settle time.
    - *Any mount angle*: the push is turned as if the display were laid flat on its back, top edge
      forward. Standing up on the dash facing you, tipped back, or lying flat all read the same.
      **Turn** (degrees, clockwise) rotates the picture for a display facing another way (90 / 270
      for one facing sideways); **Mirror** swaps left and right. A strip shows forward / back along
      its length.
    - The Motion tab's mount (which way is up / right) must be right, so "toward you" is the
      display's front.
- **Examples**: **Add motion example patterns** on the Motion tab adds Sand Pour, Rainbow Water,
  Ocean in a Box, Level Horizon, Marble, Shake the Rainbow, G-Meter and Tap Flash. 📳 before a name marks a
  pattern that reacts to motion (as 🎤 does for audio).
- **Preview**: the editor shows a 📳 button for motion patterns. The preview starts on the
  simulated display (rocking up to ~45°, a tap every 4 s, a shake every 12 s, deterministic so
  thumbnails are stable); on a phone, the button switches to the phone's own motion sensor, run
  through the same C++ processor as the firmware.

### How it works

`native/MotionInput.h` is shared by the firmware and the WASM preview: the feature struct, the
mount mapping, the `Processor` (15 ms smoothing for the apparent gravity, a 0.25 s average for
the steady "down", shake level with instant attack and 0.5 s release, shake / tap / free-fall
events) and the simulation. All in the pattern frame: x right, y down, z toward the viewer.

On the device, `esp32/src/motion_input.h` reads the sensor at 100 Hz on a task on core 0
(208 Hz output rate, ±4 g, ±500 °/s), learns the gyro's zero-rate offset whenever the device is
still, and copies the latest features into `Motion::g_features` once per frame. Cost: a 4 KB
stack and under 1% of a core.

Wire protocol: endpoint `MOTION_CONFIG` (`a0be83e2-…`). A read returns JSON (settings, status,
live values including the raw sensor-frame accelerometer); a write is a msgpack patch of
`en sda scl addr ri up tap tapbtn sim`, plus for any angle `free` (1) and the display's right and
up as vectors in the sensor's frame, `r0 r1 r2 u0 u1 u2`, in thousandths. The firmware makes them
perpendicular unit vectors. `ri` / `up` without `free` (an older app) goes back to the axes. A read
always has the mount in use as `mv` (six thousandths, right then up), which is also how the app knows
the firmware takes any angle. Keep the read under 512 bytes, the most a BLE read carries. Device info reports `"motion":1`.

## Battery, current limit and the status light

Under **Devices → (device) → Power**.

- **Battery**: percent from a single-cell LiPo curve, voltage, and USB present (from the
  charger's "power good"). On USB the reading is the charger's voltage, so the percentage only
  means much on battery. "Charged" vs "charging" comes from a **Charge status pin** when one is set
  (the charger's open-drain STAT / CHRG output: low = charging, blinking = fault; BQ2560x, TP4056,
  MCP73831 and most others have one; rev A doesn't route it to a GPIO, rev 2 will). Without one it's
  guessed: "charged" once the voltage sits at 4.2 V and stops rising. The red charge LED is the
  charger's own. It can stay on with the LEDs running from a weak USB port: the charger is then
  held back by the port's limit and never finishes.
- **Battery saver** (on battery only): below **Start dimming below** (15%) the saver lowers the
  brightness *setting* itself, gradually to a quarter of yours, and to almost nothing in the last two
  percent so it's obvious the LEDs are about to go out. The app's slider shows it, with "Battery
  low: dimmed from N … Back to N" under it. Any brightness change while dimmed (slider, button,
  schedule) is the user taking over: no more dimming until USB returns. USB returning restores the
  user's level if they didn't change it, and the value saved to flash is always the user's level.
  At **Turn the LEDs off at** (3%) the LEDs fade out over 2.5 s and their power (the relay) goes
  off. Once the LEDs are cut they stay off until USB power returns (with the load gone the cell bounces
  back up, and coming back on would only flatten it). Ten seconds later the board deep-sleeps with
  the motion sensor and mic powered down, so it draws tens of µA, about what the power switch leaves
  (the charger and the battery divider stay connected either way). Plugging in USB wakes it (the
  charger's "power good" pin, which must be an RTC-capable GPIO: GPIO 12 on the board is). Switched
  on with an empty battery, it blinks the status light five times and goes straight back to sleep
  without lighting the LEDs. ESP32 and S3 only.
- **Load compensation**: under load a cell reads lower than its charge (a small cell at ~1 A sags
  ~0.1 V), and the percentage curve is for a cell at rest. On battery, the level, dimming and cutoff
  use the measured voltage plus I × R: I from the LEDs' estimated draw through the boost plus ~0.3 W
  for the rest of the board, R measured by the board itself from every load step of 0.3 A or more
  (power-on, pattern and brightness changes), kept across boots and re-learned continuously, so it
  follows whatever battery and LEDs are fitted (and absorbs errors in the LED estimate). Until a
  step has been seen, 100 mΩ. It can be set by hand instead. Since compensation only ever reads
  higher, the LEDs also switch off if the measured voltage stays under 3.3 V. Nothing in the power
  management is specific to one cell or LED setup: thresholds are in percent of a single-cell Li-ion
  curve (what the 4.2 V charger requires), the LED estimate scales with the configured LEDs, and the
  current limit comes from the board's LED supply.
- **Current limit** (WLED's ABL): each frame's LED current is estimated just before it is sent
  (55 mA per LED at full white, 1 mA per dark LED, both like WLED) and brightness is capped to
  keep it under the maximum. Unlike the battery saver, the limiter is a cap on the output that
  always applies, so the slider keeps its full 0–255 range within the limit.
- **Status light**: dark normally, it answers briefly: a blink per button click (two for a double),
  a soft pulse on a pattern change, a short dim flicker for each command from the app (time syncs
  and data reads don't count), a double blink every 5 s on low battery, a flash at power-on, and
  optionally a blink per tap. Each is a checkbox; brightness is adjustable. **Blink it** flashes it
  for 4 s to find a device.

Wire protocol: endpoint `POWER_CONFIG` (`a0be83e1-…`): `bpin bdiv bcal pg blow boff bsave sled
sledm sledb maxma ledma bres stpin` (+ `id` = identify); reads add `v vraw pct usb cap bri ma abl
bresm bresn dimfrom dimovr chg state note`. Device info reports `"power":1` and, when known, `"bat"` (%),
`"usb"` and `"dimFrom"` (the user's brightness while the saver has lowered it).

## Tests

- `esp32/test/motion_test.cpp` (the `motion` scenario of `esp32/test/emu/run.mjs`): the mount's
  24 rotations and any-angle mounts, the processor (upright / turned / flat, shakes, taps, spin, free fall), the
  simulation, the motion shapes, Sand / Fluid / Motion physics, and G-Force (upright, flat and tipped mounts, held braking, settling, Turn, strips) on 16 × 16, strips and large
  canvases.
- Verified on a rev A board (ChromaBay_DA90): board recognised, sensor at 100 Hz with |a| = 1.008 g
  at rest, gyro offset learned to 0.0 °/s, mic capturing (PDM, slot A), battery 4.22 V on USB, all
  seven examples at 50 fps, the current limiter engaging (330 mA estimate → 300 mA test limit),
  and the app's Motion / Power tabs live over Web Bluetooth.
- Not yet checked on hardware (needs hands): which way the sensor's axes physically point, taps,
  the status light's look, the battery saver and deep sleep on battery power, and the mic hearing
  actual sound.
