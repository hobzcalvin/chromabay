# Moving a light from WLED

What ChromaBay takes over from [WLED](https://kno.wled.ge/), how, and what it can't.

## Ways in

| Way | Where | What it reads |
|---|---|---|
| Convert over the air | Devices → **Convert a WLED device** | WLED's files stay on the board's filesystem. The app asks the board for them on first connect and applies them. The converter also saves a copy first, in case they don't survive |
| WLED's backup files | Show Settings → Firmware → **Import from WLED** | `cfg.json`, `ledmap.json` and `2d-gaps.json`, picked together; `presets.json` too if there were timers |
| A WLED on the network | the same place, by address | The same, read from a WLED that is still running. Useful for an ESP8266, which can't run ChromaBay. Needs the native app or a Chromium browser that allows local network access |

Code: `src/lib/wledImport.ts` (configuration), `wledFetch.ts` (network),
`wledMigration.ts` (writing it to a device). The firmware's part is LAYOUT_GET codes 0xF0–0xFC and
0xFF (`firmware_version.h`, feature levels 8 and 15). A board on older firmware still gives its
configuration and ledmap; the rest then comes from the converter's copy, or by hand.

## What comes over

- **Outputs**: chipset, pins, LED count, color order (per-range overrides too, when they cover a
  whole output), reversed, skipped first LEDs, SPI speed, auto-white mode. DDP, E1.31 and Art-Net
  outputs become network strips, which run in WiFi mode.
- **Arrangement**: matrix panels from any corner, vertical, serpentine, several of them, gaps, and
  `ledmap.json`. WLED draws one picture across all outputs. ChromaBay gives each strip its own
  canvas, so with several outputs each gets a custom layout of the whole picture that holds only its
  own LEDs. Clear a strip's custom layout to have it play the whole pattern by itself.
- **Brightness, gamma, current limit** (per-output limits are added up), **device name**, **push
  buttons** (their pins; the first gets the usual actions, the rest next / previous pattern),
  **relay**, **microphone** (AudioReactive).
- **Schedule**: a timer that turns the light on and one that turns it off, with the first one's days. A WLED
  timer runs a preset, so `presets.json` is read for this, and only for this.
- **Network streaming**: protocol, first universe, timeout.
- **WiFi**: on a converted board, the network and password. The board reads the password from its own
  flash and never sends it to the app. Bluetooth stays on until you switch.

## What doesn't

Presets, playlists, effects and palettes, on purpose: the hardware carries over, what the light
shows starts fresh.

The import says so when one of these was in use:

- MQTT, Alexa, Philips Hue, infrared and ESP-NOW remotes, other usermods. WLED sync has a
  counterpart to set up by hand: Play together.
- Timers beyond one on and one off a day, sunrise and sunset, and date ranges.
- Switches, PIR, touch and analog inputs, and buttons wired to 3.3 V.
- PWM and on/off outputs, and a few chipsets (WS2801, LPD8806, P9813...).
- The white channel swap, and layouts over 8188 cells.

Not mentioned by the import: presets, `ledmap1.json` and up, nightlight,
button and Alexa macros, and transition times.
