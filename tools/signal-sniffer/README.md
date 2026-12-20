# Signal sniffer

Firmware that turns a spare ESP32 into a basic logic analyzer. Use it to find out what
another controller sends to its LEDs, so that ChromaBay can learn to speak the same
protocol. It was written for a Twinkly pre-lit tree, but it works on any controller.

It timestamps every edge of one or two pins with the CPU cycle counter, then reports the
widths of the pulses and tries to decode them as bits. The resolution is roughly 30–60 ns
(each capture prints it), which is enough to separate WS281x-style short and long pulses.

## Safety: probe 3.3 V logic only

The sniffer's pins tolerate **3.6 V at most**. Do not connect it to the 24 V wires going
to the tree. Probe on the **controller board**, at the ESP32 pin (or the trace next to it)
that drives the output stage. That signal is 3.3 V logic.

- Join the grounds: the sniffer's GND goes to the Twinkly board's GND.
- Do not connect the two boards' 3V3 or 5V pins. Power the sniffer over its own USB cable
  and the Twinkly from its own 24 V supply.
- Put a 1 kΩ resistor in series with each probe wire. It costs nothing, and it protects
  both boards if you touch the wrong pad.
- Before you clip on, measure the pad with a multimeter: it should read 0–3.3 V.

## Build and flash

```bash
cd tools/signal-sniffer
pio run -e esp32dev -t upload
pio device monitor
```

Use `-e esp32-s3` or `-e esp32-c3` for those chips.

## Check it against a known signal first

Before you open up the Twinkly, try the sniffer on a controller whose protocol you already
know. A ChromaBay board set to WS2812 works well (its GPIO pin, not the 5 V output after
the level shifter). You should see two pulse widths of about 400 and 800 ns, a period near
1250 ns, and the colours you set appearing in the decoded bytes in GRB order.

## Use

Run the Twinkly with its own app and firmware, on a simple effect.

1. **Find the data pin.** Connect probe wires to a few candidate pads, wired to free
   sniffer pins such as GPIO 4, 5, 13 and 14. Then type `s`. Every pin that is toggling
   is marked `active`.
2. **Choose it.** For example, type `p 4`. For a pair such as clock + data, or the two
   sides of an H-bridge, type `p 4 5`.
3. **Capture.** Type `c`. The report gives:
   - which level the line idles at (WS281x idles low; idle high means the signal is
     inverted),
   - the pulse widths, grouped into clusters,
   - the bit period,
   - if there are exactly two pulse lengths, the frame decoded as bytes.
4. Put a known pattern on the tree and capture each one in turn: **all off, all red, all
   green, all blue, all white**. The decoded bytes then show the colour order, and how
   many bytes each LED uses (3 for RGB, 4 for RGBW).
5. If the analysis says it isn't a simple short/long code, type `r` for a CSV dump of
   every edge and send it over.

If the controller sends frames with no gap in between, try `g 20`. If its frames contain
long pauses, try `g 500`.
