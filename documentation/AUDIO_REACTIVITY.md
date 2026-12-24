# Audio reactivity

A device with a microphone can drive patterns from sound. Like WLED, ChromaBay listens on the
device itself: the mic is wired to the ESP32 and analysed there. The app's preview has audio
too, but only so you can see what a pattern does while you edit it.

## Hardware

| Mic | Setting | Notes |
|---|---|---|
| INMP441, ICS-43434 and other I2S MEMS mics | **Generic I2S** | Needs SD, WS and SCK. Either L/R wiring works: both slots are captured and the one with sound is used (this also works around ESP-IDF 4.4 reading the wrong slot on the classic ESP32). The status shows which slot it locked onto. |
| SPH0645 | **SPH0654** (WLED's spelling) | I2S with a late-MSB quirk; the register fix is applied on classic ESP32. |
| I2S codec needing a master clock | **Generic I2S with Mclk** | Also set MCLK (classic ESP32: GPIO 0, 1 or 3). |
| PDM mics (SPM1423, MP34DT01, …) | **Generic I2S PDM** | Only clock (WS) and data (SD). ESP32 and ESP32-S3 only; the C3 can't record PDM. |
| Analog, ES7243, ES8388 | | Not supported yet. Imported WLED settings for them are kept, with the mic off. |
| No mic | **Simulated** | The same synthesized track the app's preview plays (below), for trying audio patterns on real LEDs without a mic. |

On the ChromaBay controller board the built-in PDM mic (clock 38, data 39) is set up by itself
until you change it ([MOTION_REACTIVITY.md](MOTION_REACTIVITY.md)).

Set it up under **Devices → (device) → Audio**. Everything applies as you change it; there is
no Save button (the device writes to flash once the changes stop, so dragging a slider doesn't
wear it). The tab shows the input level with the noise floor marked, the volume, a beat light
and a 16-band spectrum, so it can be tuned by ear:

| In the app | WLED's name | What it does |
|---|---|---|
| Sensitivity | Gain | How much the mic is amplified. Up until loud music fills the Volume bar. |
| Noise floor | Squelch | Quieter than this counts as silence. **Set from 3 s of silence** measures the room and sets it just above. |
| Auto level | AGC | Off, or Normal / Vivid / Lazy: follows the room getting louder or quieter, at different speeds. |
| Advanced → Smooth the volume, Rise, Fall | Limiter, rise, fall | How fast the volume jumps up and falls back. |
| Advanced → Band response | Frequency scale | How the spectrum bars react to level. |

Pins are picked from the GPIOs the chip has; the flash bus is left out (the firmware refuses
it too, since routing I2S there crashes the board). If starting the mic ever crashes the board,
the next boot turns the mic off and the tab says so. Converting a WLED device brings its mic
settings over automatically.

A mic pin that is already an LED data/clock pin or the button pin is refused, and the status
line says which pin clashes. If the mic delivers nothing but zeros for a couple of seconds, the
status says "no signal", which usually means the SD (data) pin or the mic's power is wrong.

## In patterns

- **Automation.** Every parameter that can be automated can follow audio: open 🔄 and pick from
  the 🎵 Audio row.
  - *Volume*, *Bass*, *Mids*, *Treble* and *Beat* (a pulse on each beat). For these, the
    duration field is **Release**: the value jumps up at once and falls back over that many
    seconds (0 = raw).
  - *Beat wave* (a sine) and *Beat ramp* (a sawtooth) are locked to the detected tempo. For
    these, the duration field is **Beats per cycle**.
- **The Audio node** is a generator. It outputs the sound as an image, so any other node can
  use it:
  - *Level* and *Beat* fill the canvas with grey (tinted by Color).
  - *Bass/Mid/Treble → R/G/B* is one flat color. Blend → Multiply it with any pattern so each
    color channel follows its band.
  - *Spectrum* lays the 16 bands along an axis as brightness. This is the useful mode on a
    strip, and a good input for Gradient Map.
  - *Bars* is a classic analyzer with peak markers.

  Recipes:
  - Pulse anything: Pattern → Blend input 1, Audio (Level) → input 2, mode Multiply.
  - Waterfall: Audio (Spectrum) → Feedback with Drift Y.
  - Radial analyzer: Audio (Bars) → Polar Warp.

In the editor, a pattern that uses audio shows a 🎵 button. Click it to switch the preview from
the simulated track to this phone's or computer's microphone (🎤).

The simulated track is synthesized music, not drawn curves: kick, snare, hats, a syncopated
bassline, chords and an arpeggio at 122 bpm in A minor, 16 bars that loop (8 bars full, a
4-bar breakdown with no kick ending in a snare build, 4 bars full with a fill). It is played
through the same analyzer a microphone goes through, with Auto level on, so the preview shows
what the analysis really does with music: real transients, notes moving across the bands, a
tracked tempo, beats that pause in the breakdown. It is deterministic for a given timestamp.

## How it works

`native/AudioReactive.h` is shared by the firmware and the WASM preview:

- 22.05 kHz mono, 512-point FFT with a Hann window, 50% overlap (~86 analyses a second).
- Loudness and AGC run in WLED's units, with a noise gate.
- 16 log-spaced bands, from ~43 Hz to ~9 kHz.
- Onsets come from spectral flux against an adaptive threshold, weighted toward the low end
  (kick and snare) so arpeggios and hats don't count as hits.
- Tempo comes from autocorrelating the onset history over ~6 s. Once it is known, beats come
  from a beat clock that onsets keep aligned (and that stops when the rhythm drops out), rather
  than from every onset, which in most music is several per beat.
- With Auto level on, each band is scaled between its own recent floor and peak, so busy bands
  don't sit pinned at the top. Bands fall back within ~0.12 s.

On the device, `esp32/src/audio_input.h` captures on a task pinned to core 0. Each frame, the
render loop copies the latest result into `Audio::g_features`, which operators and automation
read.

Cost: a few percent of one core on ESP32 and S3, more on the C3 (no FPU, single core). About
30 KB of RAM (the analyzer, DMA buffers and the task stack), allocated only while a mic is on.
About 32 KB of flash.

Wire protocol:
- Endpoint `AUDIO_CONFIG` (`a0be83e3-…`). A read returns JSON: settings, status and coarse live
  levels, renewed 4 times a second at most ([SECURITY.md](SECURITY.md)). A write is a msgpack patch of the same keys.
- Device info reports `"audio":1`.

Tests:
- `esp32/test/audio_test.cpp`: the analyzer on synthetic tones, noise and a 128 bpm kick.
- The `audio-input` emulator scenario: pin clash refused, LEDs pulse at 120 bpm from the
  simulated input, settings survive a reboot.
