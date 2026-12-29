#pragma once
// Motion reactivity, shared by the firmware and the WASM preview (same math in both places,
// like AudioReactive.h). Three parts:
//
//   Motion::Features   what a frame can react to: gravity (with and without shakes), tilt,
//                      the display's rotation, rotation rate, a shake level and tap / shake
//                      pulses. All in the PATTERN's frame: x to the right, y DOWN (the way
//                      rows are numbered), z toward the viewer. Gravity is in g.
//   Motion::g_features the CURRENT features. The host keeps it fresh (like Audio::g_features):
//                      the firmware copies the IMU task's latest result in once per frame;
//                      the preview either feeds a phone's motion sensor to a Processor or
//                      simulates a gently rocking display.
//   Motion::Processor  turns raw accelerometer + gyro samples (already in the pattern frame,
//                      see Mount) into Features: smoothing, steady "down", shake level, taps.
//
// Mount says how the sensor sits relative to the pattern, as two of the sensor's six
// signed axes: the one pointing to the pattern's right and the one pointing up. The third
// (toward the viewer) is their cross product, so every one of the 24 rotations is reachable
// and a mirror image is not. A board built in at any other angle uses a "free" mount instead:
// the same two directions as arbitrary vectors in the sensor's frame.
//
// No FastLED/Arduino dependency, so it can be unit-tested on a host compiler.
#include <cstdint>
#include <cmath>

namespace Motion {

struct Features {
    // Apparent gravity, including shakes: what loose things on the display "feel" (g). The
    // sand and fluid simulations fall along this, so shaking the device throws them around.
    float ax = 0.0f, ay = 1.0f, az = 0.0f;
    // Steady gravity direction (unit length, shakes filtered out): "down" for tilt.
    float dx = 0.0f, dy = 1.0f, dz = 0.0f;
    // Rotation rate in degrees per second about the pattern's x, y and z (viewing) axes.
    float rx = 0.0f, ry = 0.0f, rz = 0.0f;
    float angle = 0.0f;   // 0..1: how far the display is turned about the viewing axis
                          // (0 = upright, 0.25 = a quarter turn clockwise, as seen by the viewer)
    float motion = 0.0f;  // 0..1 shaking (acceleration beyond gravity), fast attack, slow release
    float spin = 0.0f;    // 0..1 rotation speed (1 = 360 deg/s or more)
    float tap = 0.0f;     // 1 on a tap, decaying (~0.2 s)
    float shake = 0.0f;   // 1 when a shake starts, decaying (~0.4 s)
    uint32_t taps = 0, doubleTaps = 0, shakes = 0; // counters (wrap)
    bool freefall = false;
    bool active = false;  // a source is feeding this (sensor running, or simulated)
};

inline Features g_features{};
inline const Features& get() { return g_features; }
inline void set(const Features& f) { g_features = f; }

inline float clamp01(float v) { return v < 0.0f ? 0.0f : (v > 1.0f ? 1.0f : v); }

// ---------------------------------------------------------------------------------------
// Mount: sensor axes → pattern axes
// ---------------------------------------------------------------------------------------
// Axis codes: 0 +X, 1 -X, 2 +Y, 3 -Y, 4 +Z, 5 -Z (the sensor's own axes).
enum Axis : uint8_t { PX = 0, NX = 1, PY = 2, NY = 3, PZ = 4, NZ = 5 };

struct Mount {
    uint8_t right = PX;   // sensor axis pointing to the pattern's right
    uint8_t up = PY;      // sensor axis pointing to the pattern's top
    bool free = false;    // any angle: use the two vectors below instead of the axes above
    float r[3] = { 1.0f, 0.0f, 0.0f }; // the pattern's right, in the sensor's frame
    float u[3] = { 0.0f, 1.0f, 0.0f }; // the pattern's up, in the sensor's frame
};

inline void axisVec(uint8_t code, float v[3]) {
    v[0] = v[1] = v[2] = 0.0f;
    if (code > NZ) code = PX;
    v[code / 2] = (code & 1) ? -1.0f : 1.0f;
}

inline float dot3(const float a[3], const float b[3]) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }

/** Scale to unit length; false (untouched) when it's too short to have a direction. */
inline bool normalize3(float v[3]) {
    const float n = sqrtf(dot3(v, v));
    if (!(n > 0.05f) || !(n < 1e6f)) return false;
    for (int i = 0; i < 3; i++) v[i] /= n;
    return true;
}

/**
 * A usable mount: right and up must be different, perpendicular axes. A free mount's vectors are
 * made unit length and perpendicular (up is kept, right gives way); if they can't be, it falls
 * back to the axes.
 */
inline Mount sanitize(Mount m) {
    if (m.right > NZ || m.up > NZ || m.right / 2 == m.up / 2) { m.right = PX; m.up = PY; }
    if (m.free) {
        m.free = normalize3(m.u) && normalize3(m.r);
        if (m.free) {
            const float d = dot3(m.r, m.u);
            for (int i = 0; i < 3; i++) m.r[i] -= d * m.u[i];
            m.free = normalize3(m.r);
        }
    }
    if (!m.free) { axisVec(m.right, m.r); axisVec(m.up, m.u); }
    return m;
}

/** Sensor-frame vector → pattern frame (x right, y DOWN, z toward the viewer). */
inline void toPattern(const Mount& mIn, const float s[3], float p[3]) {
    const Mount m = sanitize(mIn);
    const float *r = m.r, *u = m.u; // sanitize() fills these in for axis mounts too
    const float z[3] = { r[1] * u[2] - r[2] * u[1], r[2] * u[0] - r[0] * u[2], r[0] * u[1] - r[1] * u[0] };
    p[0] = dot3(s, r); p[1] = -dot3(s, u); p[2] = dot3(s, z);
}

// Rotation rates turn the other way round the flipped y axis: a rate about "up" is minus a
// rate about "down". toPattern already negates the y component, which is exactly that.

// ---------------------------------------------------------------------------------------
// Processor
// ---------------------------------------------------------------------------------------
struct Config {
    uint8_t tapSens = 50;   // 0..100: how light a tap counts (software detector; the IMU's own
                            // tap engine gets the same setting translated to its threshold)
};

class Processor {
public:
    Config cfg;

    void reset() { _init = false; _f = Features{}; }

    /**
     * One sample. `acc` = accelerometer in g, `gyro` in deg/s, both ALREADY in the pattern frame
     * (Motion::toPattern). An accelerometer reads +1 g UP when at rest (it measures the push
     * that holds it up), so gravity is the negative of it. `hwTaps`: taps the sensor detected
     * itself since the last sample (bit 0 single, bit 1 double); with hwTapsValid false, taps
     * are found in software from sudden jolts.
     */
    void push(const float acc[3], const float gyro[3], float dt, uint8_t hwTaps = 0, bool hwTapsValid = false) {
        if (!(dt > 0.0f) || dt > 0.5f) dt = 0.01f;
        const float gx = -acc[0], gy = -acc[1], gz = -acc[2];
        if (!_init) {
            _f.ax = gx; _f.ay = gy; _f.az = gz;
            _sx = gx; _sy = gy; _sz = gz;
            _lastMag = sqrtf(gx * gx + gy * gy + gz * gz);
            _init = true;
        }
        // Apparent gravity: just enough smoothing to take the sensor noise off (~15 ms).
        const float ka = 1.0f - expf(-dt / 0.015f);
        _f.ax += (gx - _f.ax) * ka; _f.ay += (gy - _f.ay) * ka; _f.az += (gz - _f.az) * ka;
        // Steady gravity: a slower average (~0.25 s), so shakes don't move "down".
        const float ks = 1.0f - expf(-dt / 0.25f);
        _sx += (gx - _sx) * ks; _sy += (gy - _sy) * ks; _sz += (gz - _sz) * ks;
        const float sn = sqrtf(_sx * _sx + _sy * _sy + _sz * _sz);
        if (sn > 0.2f) { _f.dx = _sx / sn; _f.dy = _sy / sn; _f.dz = _sz / sn; }

        // How the display is turned about the viewing axis (meaningful when it hangs upright).
        if (_f.dx * _f.dx + _f.dy * _f.dy > 0.04f) {
            float a = atan2f(_f.dx, _f.dy) / 6.28318531f; // down = +y → 0; turned a quarter clockwise, down = +x → 0.25
            _f.angle = a < 0.0f ? a + 1.0f : a;
        }

        // Rotation rate, lightly smoothed.
        const float kg = 1.0f - expf(-dt / 0.03f);
        _f.rx += (gyro[0] - _f.rx) * kg; _f.ry += (gyro[1] - _f.ry) * kg; _f.rz += (gyro[2] - _f.rz) * kg;
        const float w = sqrtf(_f.rx * _f.rx + _f.ry * _f.ry + _f.rz * _f.rz);
        _f.spin = clamp01(w / 360.0f);

        // Shake level: acceleration beyond the steady gravity, instant attack, ~0.5 s release.
        const float lx = gx - _sx, ly = gy - _sy, lz = gz - _sz;
        const float lin = sqrtf(lx * lx + ly * ly + lz * lz);
        const float target = clamp01((lin - 0.08f) / 1.2f);
        _f.motion = target >= _f.motion ? target : _f.motion + (target - _f.motion) * (1.0f - expf(-dt / 0.5f));

        // Shake events: the level crossing a threshold, at most one every 0.6 s.
        _shakeHold -= dt;
        if (_f.motion > 0.45f && _shakeHold <= 0.0f) { _f.shakes++; _f.shake = 1.0f; _shakeHold = 0.6f; }
        _f.shake *= expf(-dt / 0.4f);

        // Free fall: almost no acceleration at all for a moment.
        const float mag = sqrtf(gx * gx + gy * gy + gz * gz);
        _fallTime = mag < 0.35f ? _fallTime + dt : 0.0f;
        _f.freefall = _fallTime > 0.06f;

        // Taps.
        _tapHold -= dt;
        if (hwTapsValid) {
            if (hwTaps & 1) tapEvent(false);
            if (hwTaps & 2) tapEvent(true);
        } else {
            // A jolt: the magnitude jumping between two samples, while it was calm before.
            const float jolt = fabsf(mag - _lastMag);
            const float thr = 0.25f + (100.0f - (float)cfg.tapSens) * 0.012f; // 0.25..1.45 g
            // The second tap of a double lands while the first is still ringing, so it needs
            // only a short calm; a lone tap needs a longer one.
            const bool inDouble = _sinceTap < 0.5f && !_dblDone;
            if (jolt > thr && _calm > (inDouble ? 0.04f : 0.15f) && _tapHold <= 0.0f && _sinceTap > 0.1f) {
                const bool dbl = inDouble;
                tapEvent(dbl);
            }
            _calm = jolt < 0.12f ? _calm + dt : 0.0f;
        }
        _sinceTap += dt;
        _f.tap *= expf(-dt / 0.2f);
        _lastMag = mag;
        _f.active = true;
    }

    const Features& features() const { return _f; }

private:
    void tapEvent(bool dbl) {
        _f.tap = 1.0f;
        if (dbl) _f.doubleTaps++; else _f.taps++;
        _dblDone = dbl;
        _tapHold = 0.08f;
        _sinceTap = 0.0f;
    }
    Features _f;
    bool _init = false;
    float _sx = 0.0f, _sy = 1.0f, _sz = 0.0f;
    float _lastMag = 1.0f, _calm = 0.0f, _tapHold = 0.0f, _sinceTap = 10.0f;
    float _shakeHold = 0.0f, _fallTime = 0.0f;
    bool _dblDone = false;
};

// ---------------------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------------------
// Where the host's features come from. The preview defaults to SIMULATED; the firmware to the
// sensor when one is found (NONE leaves everything at rest: gravity straight down).
enum Source : uint8_t { SOURCE_NONE = 0, SOURCE_LIVE = 1, SOURCE_SIMULATED = 2 };
inline uint8_t g_source = SOURCE_NONE;

/**
 * The simulated display: hanging upright, rocking about the viewing axis (two slow waves, up to
 * ~45 degrees), a tap every 4 s and a short shake every 12 s. A pure function of the timestamp,
 * so every preview and every device on the same clock shows the same thing.
 */
inline Features simulate(uint32_t tMs) {
    Features f;
    const float t = (float)(tMs % 1200000u) * 0.001f; // a 20-minute loop keeps float precision
    const float TAU = 6.28318531f;
    const float th = 0.55f * sinf(TAU * t / 9.0f) + 0.2f * sinf(TAU * t / 3.7f + 1.0f);
    const float dth = 0.55f * TAU / 9.0f * cosf(TAU * t / 9.0f) + 0.2f * TAU / 3.7f * cosf(TAU * t / 3.7f + 1.0f);
    // Turned clockwise by th (as the viewer sees it): in the display's own frame, down swings
    // toward +x (its x axis now points down-right).
    f.dx = sinf(th); f.dy = cosf(th); f.dz = 0.0f;
    f.ax = f.dx; f.ay = f.dy; f.az = 0.0f;
    f.rz = dth * 57.2957795f;
    f.spin = clamp01(fabsf(f.rz) / 360.0f);
    float a = th / TAU; f.angle = a < 0.0f ? a + 1.0f : a;
    // Shake: 0.8 s of jiggling at the 8 s mark of every 12 s.
    const float inCycle = fmodf(t, 12.0f);
    const uint32_t cycles = (uint32_t)(t / 12.0f);
    if (inCycle >= 8.0f && inCycle < 8.8f) {
        const float env = sinf(TAU * 0.5f * (inCycle - 8.0f) / 0.8f);
        f.ax += 1.1f * env * sinf(TAU * 6.0f * t);
        f.ay += 0.7f * env * sinf(TAU * 4.5f * t + 0.7f);
        f.motion = clamp01(0.9f * env + 0.1f);
    } else if (inCycle >= 8.8f) {
        f.motion = 0.9f * 0.1f * expf(-(inCycle - 8.8f) / 0.5f); // releasing
    }
    f.shakes = cycles + (inCycle >= 8.0f ? 1u : 0u);
    f.shake = inCycle >= 8.0f ? expf(-(inCycle - 8.0f) / 0.4f) : 0.0f;
    // Taps every 4 s.
    const float sinceTap = fmodf(t, 4.0f);
    f.taps = (uint32_t)(t / 4.0f);
    f.tap = expf(-sinceTap / 0.2f);
    f.active = true;
    return f;
}

/** For hosts that render on a timestamp: refresh g_features when simulating. */
inline void tick(uint32_t tMs) {
    if (g_source != SOURCE_SIMULATED) return;
    g_features = simulate(tMs);
}

} // namespace Motion
