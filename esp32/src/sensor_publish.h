#pragma once
// What the app may see of the microphone and the motion sensor: enough to set them up (is it
// working, is the gain right, which way is up), too little to listen in or to track someone with.
//
// The features the patterns use never leave the device as they are. Here they're sampled at most
// four times a second, however often they're read, and rounded: 16 loudness bands in steps of 5 %
// four times a second can't be turned back into speech, where the same bands read as fast as
// Wi-Fi allows might be. The strongest frequency isn't reported at all.
#include <Arduino.h>
#include "audio_input.h"
#include "motion_input.h"

namespace SensorPublish {

static const uint32_t PERIOD_MS = 250;

inline float coarse(float v, float step) {
    const float r = roundf(v / step) * step;
    return r == 0.0f ? 0.0f : r; // no "-0.00"
}

/** Is it time for a new sample? One clock per sensor, so asking more often changes nothing. */
inline bool due(uint32_t &last, bool &have) {
    const uint32_t now = millis();
    if (have && now - last < PERIOD_MS) return false;
    last = now;
    have = true;
    return true;
}

struct AudioView {
    float level = 0, rawPeak = 0, volume = 0, bass = 0, mid = 0, treble = 0, beat = 0, bpm = 0;
    uint8_t bands[Audio::kBands] = {}; // percent, in fives
};

inline AudioView audio() {
    static AudioView v;
    static uint32_t last = 0;
    static bool have = false;
    if (!due(last, have)) return v;
    const Audio::Features &f = Audio::get();
    v.level = roundf(AudioInput::g_level);
    v.rawPeak = coarse(AudioInput::g_rawPeak, 0.1f);
    v.volume = coarse(f.volume, 0.05f);
    v.bass = coarse(f.bass, 0.05f);
    v.mid = coarse(f.mid, 0.05f);
    v.treble = coarse(f.treble, 0.05f);
    v.beat = coarse(f.beat, 0.1f);
    v.bpm = roundf(f.bpm);
    for (int i = 0; i < Audio::kBands; i++) v.bands[i] = (uint8_t)lroundf(coarse(f.bands[i], 0.05f) * 100.0f);
    return v;
}

struct MotionView {
    float raw[3] = {0, 0, 0}, a[3] = {0, 0, 0}, d[3] = {0, 0, 0}, r[3] = {0, 0, 0};
    float angle = 0, motion = 0, spin = 0, tap = 0;
    uint32_t taps = 0, doubleTaps = 0, shakes = 0;
    bool freefall = false;
};

inline MotionView motion() {
    static MotionView v;
    static uint32_t last = 0;
    static bool have = false;
    if (!due(last, have)) return v;
    const Motion::Features &f = Motion::get();
    const float a[3] = {f.ax, f.ay, f.az}, d[3] = {f.dx, f.dy, f.dz}, r[3] = {f.rx, f.ry, f.rz};
    for (int i = 0; i < 3; i++) {
        v.raw[i] = coarse(MotionInput::g_raw[i], 0.05f);
        v.a[i] = coarse(a[i], 0.05f);
        v.d[i] = coarse(d[i], 0.05f);
        v.r[i] = coarse(r[i], 10.0f);
    }
    v.angle = coarse(f.angle, 0.02f);
    v.motion = coarse(f.motion, 0.05f);
    v.spin = coarse(f.spin, 0.05f);
    v.tap = coarse(f.tap, 0.1f);
    v.taps = f.taps;
    v.doubleTaps = f.doubleTaps;
    v.shakes = f.shakes;
    v.freefall = f.freefall;
    return v;
}

} // namespace SensorPublish
