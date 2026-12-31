// Host checks for motion reactivity: the sensor-to-pattern mount, the Processor (steady
// gravity, rotation angle, shakes, taps), the simulated source, the motion automation shapes,
// and the Sand / Fluid / Motion / G-Force nodes. No hardware; operators build against a small
// FastLED stand-in (esp32/test/host/FastLED.h):
//
//   c++ -std=c++17 -O1 -Wall -DESP32_BUILD -Iesp32/test/host esp32/test/motion_test.cpp -o /tmp/motion_test && /tmp/motion_test
//
// CI runs it as the motion scenario of esp32/test/emu/run.mjs (firmware-emu.yml).
#include <cstddef>
#include <cstdlib>
#include <new>

// A small heap, for the low-memory checks: while `limit` is set, allocations may hold that much
// in total and `maxBlock` in one piece (a fragmented heap). A plain `new` that doesn't fit is
// what aborts the device, so it's counted (and served anyway, to carry on).
namespace TestHeap {
static size_t limit = 0, maxBlock = 0, used = 0;
static int aborts = 0;
struct Head { alignas(std::max_align_t) size_t counted; };
static bool fits(size_t n) { return !limit || (n <= maxBlock && used + n <= limit); }
static void* take(size_t n) {
    Head* h = (Head*)std::malloc(sizeof(Head) + n);
    h->counted = limit ? n : 0;
    used += h->counted;
    return h + 1;
}
static void* tryTake(size_t n) { return fits(n) ? take(n) : nullptr; }
static void give(void* p) {
    if (!p) return;
    Head* h = (Head*)p - 1;
    used -= h->counted;
    std::free(h);
}
static void begin(size_t total, size_t block) { limit = total; maxBlock = block; used = 0; aborts = 0; }
static void end() { limit = 0; }
}
void* operator new(size_t n) { if (!TestHeap::fits(n)) TestHeap::aborts++; return TestHeap::take(n); }
void operator delete(void* p) noexcept { TestHeap::give(p); }
void operator delete(void* p, size_t) noexcept { TestHeap::give(p); }
#define OPUTIL_MALLOC TestHeap::tryTake
#define OPUTIL_FREE TestHeap::give

#include "../../native/MotionInput.h"
#include "../../native/Modulation.h"
#include "../../native/SandOperator.h"
#include "../../native/FluidOperator.h"
#include "../../native/MotionOperator.h"
#include "../../native/GForceOperator.h"
#include <cstdio>
#include <chrono>
#include <vector>

static int failures = 0;
static void check(bool ok, const char* what) {
    printf("%s  %s\n", ok ? "ok  " : "FAIL", what);
    if (!ok) failures++;
}

static bool near(float a, float b, float eps = 0.02f) { return fabsf(a - b) <= eps; }

// Settle a processor on a constant reading.
static Motion::Processor settled(const float acc[3], float seconds = 2.0f) {
    Motion::Processor p;
    const float gyro[3] = { 0, 0, 0 };
    for (int i = 0; i < (int)(seconds * 100); i++) p.push(acc, gyro, 0.01f);
    return p;
}

// Render `frames` frames of an operator at 50 fps with fixed gravity.
static void run(BaseOperator& op, std::vector<CRGB>& out, uint32_t w, uint32_t h, int frames,
                const std::vector<ParameterValue>& params) {
    out.assign(w * h, CRGB::Black);
    for (int i = 0; i < frames; i++) op.render(nullptr, nullptr, out.data(), w, h, (uint32_t)i * 20, 20, params);
}

static int lit(const std::vector<CRGB>& f) {
    int n = 0;
    for (const CRGB& c : f) if (c.r || c.g || c.b) n++;
    return n;
}
// Mean row / column of lit pixels, weighted by brightness.
static void centroid(const std::vector<CRGB>& f, uint32_t w, float& cx, float& cy) {
    double sx = 0, sy = 0, s = 0;
    for (uint32_t i = 0; i < f.size(); i++) {
        double b = (double)f[i].r + f[i].g + f[i].b;
        sx += b * (i % w); sy += b * (i / w); s += b;
    }
    cx = s > 0 ? (float)(sx / s) : -1; cy = s > 0 ? (float)(sy / s) : -1;
}

static void setGravity(float ax, float ay) {
    Motion::Features f; f.ax = ax; f.ay = ay; f.az = 0; f.dx = ax; f.dy = ay; f.active = true;
    Motion::set(f);
}

int main() {
    // ---- Mount ----
    {
        Motion::Mount m; // default: right = +X, up = +Y, so toward the viewer = +Z
        float s[3] = { 0, 0, 1 }, p[3];
        Motion::toPattern(m, s, p);
        check(near(p[0], 0) && near(p[1], 0) && near(p[2], 1), "default mount: sensor +Z is toward the viewer");
        float up[3] = { 0, 1, 0 };
        Motion::toPattern(m, up, p);
        check(near(p[1], -1), "default mount: sensor +Y is the pattern's up (y = -1, rows count down)");
        // Every right/up pair must be a proper rotation (no mirror images): det = +1.
        int rotations = 0; bool allProper = true;
        for (uint8_t r = 0; r < 6; r++) for (uint8_t u = 0; u < 6; u++) {
            if (r / 2 == u / 2) continue;
            Motion::Mount mm{ r, u };
            float ex[3] = { 1, 0, 0 }, ey[3] = { 0, 1, 0 }, ez[3] = { 0, 0, 1 }, a[3], b[3], c[3];
            Motion::toPattern(mm, ex, a); Motion::toPattern(mm, ey, b); Motion::toPattern(mm, ez, c);
            // Pattern frame is left-handed only by the y flip, so undo it before the determinant.
            a[1] = -a[1]; b[1] = -b[1]; c[1] = -c[1];
            float det = a[0] * (b[1] * c[2] - b[2] * c[1]) - b[0] * (a[1] * c[2] - a[2] * c[1]) + c[0] * (a[1] * b[2] - a[2] * b[1]);
            if (!near(det, 1.0f, 1e-4f)) allProper = false;
            rotations++;
        }
        check(rotations == 24 && allProper, "all 24 right/up mounts are rotations (no mirror images)");
        Motion::Mount bad{ Motion::PX, Motion::NX };
        Motion::Mount fixed = Motion::sanitize(bad);
        check(fixed.right == Motion::PX && fixed.up == Motion::PY, "an impossible mount (right and up on one axis) falls back to the default");

        // Any angle: a board turned 30 degrees in the display's plane.
        Motion::Mount fr; fr.free = true;
        const float c30 = cosf(0.5235988f), s30 = sinf(0.5235988f);
        fr.r[0] = c30; fr.r[1] = -s30; fr.r[2] = 0; fr.u[0] = s30; fr.u[1] = c30; fr.u[2] = 0;
        Motion::toPattern(fr, fr.u, p);
        check(near(p[0], 0, 1e-4f) && near(p[1], -1, 1e-4f) && near(p[2], 0, 1e-4f), "any angle: the up vector reads as straight up");
        Motion::toPattern(fr, s, p);
        check(near(p[2], 1, 1e-4f), "any angle: turned in the display's plane, sensor +Z still faces the viewer");
        // Rough input is straightened: unit length, perpendicular, up kept.
        Motion::Mount rough; rough.free = true;
        const float rr[3] = { 0.9f, 0.4f, 0.2f }, ru[3] = { 0.3f, 0.5f, 0.9f };
        for (int i = 0; i < 3; i++) { rough.r[i] = rr[i]; rough.u[i] = ru[i]; }
        rough = Motion::sanitize(rough);
        check(rough.free && near(Motion::dot3(rough.r, rough.u), 0, 1e-5f) && near(Motion::dot3(rough.r, rough.r), 1, 1e-5f) &&
              near(rough.u[2] / rough.u[0], 3, 1e-3f), "any angle: rough vectors become perpendicular unit vectors, up kept");
        // Directions that don't define a rotation fall back to the axes.
        Motion::Mount par; par.free = true; par.right = Motion::PZ; par.up = Motion::NX;
        for (int i = 0; i < 3; i++) par.r[i] = par.u[i] = 0.5f;
        par = Motion::sanitize(par);
        check(!par.free && near(par.r[2], 1) && near(par.u[0], -1), "any angle: parallel vectors fall back to the axis mount");
    }

    // ---- Processor ----
    {
        // Hanging upright: the accelerometer reads +1 g toward the pattern's top (y = -1).
        const float upright[3] = { 0, -1, 0 };
        Motion::Processor p = settled(upright);
        const Motion::Features& f = p.features();
        check(near(f.dx, 0) && near(f.dy, 1) && near(f.angle, 0), "upright: down = +y, angle 0");
        check(f.motion < 0.05f && f.shakes == 0 && f.taps == 0, "at rest: no motion, no shakes, no taps");

        // Turned a quarter clockwise (as the viewer sees it): gravity points along the display's +x.
        const float quarter[3] = { -1, 0, 0 };
        Motion::Processor q = settled(quarter);
        check(near(q.features().dx, 1) && near(q.features().angle, 0.25f), "a quarter turn clockwise: down = +x, angle 0.25");

        // Lying face up on a table: gravity points away from the viewer.
        const float flat[3] = { 0, 0, 1 };
        Motion::Processor r = settled(flat);
        check(near(r.features().dz, -1), "lying face up: down = -z (away from the viewer)");

        // Shaking: +/- 1.5 g at 6 Hz on top of gravity.
        Motion::Processor s = settled(upright, 1.0f);
        const float gyro[3] = { 0, 0, 0 };
        float peak = 0;
        for (int i = 0; i < 100; i++) {
            float a[3] = { 1.5f * sinf(6.2832f * 6.0f * i * 0.01f), -1, 0 };
            s.push(a, gyro, 0.01f);
            peak = fmaxf(peak, s.features().motion);
        }
        check(peak > 0.6f && s.features().shakes >= 1, "shaking: motion level rises and a shake is counted");
        check(fabsf(s.features().dx) < 0.3f, "shaking: the steady down barely moves");
        for (int i = 0; i < 300; i++) s.push(upright, gyro, 0.01f);
        check(s.features().motion < 0.05f, "after shaking: the motion level falls back");

        // A software tap: one sample jolted by 1.5 g, while calm before.
        Motion::Processor t = settled(upright);
        float jolt[3] = { 0, -2.5f, 0 };
        t.push(jolt, gyro, 0.01f);
        t.push(upright, gyro, 0.01f);
        check(t.features().taps == 1 && t.features().tap > 0.9f, "a sharp jolt counts as one tap");
        // A software double tap: a second jolt 0.25 s later, the first still ringing until 0.15 s.
        {
            Motion::Processor d = settled(upright);
            float ring[3] = { 0, -1.25f, 0 };
            d.push(jolt, gyro, 0.01f);
            for (int i = 0; i < 14; i++) d.push(i % 2 ? upright : ring, gyro, 0.01f);
            for (int i = 0; i < 10; i++) d.push(upright, gyro, 0.01f);
            d.push(jolt, gyro, 0.01f);
            d.push(upright, gyro, 0.01f);
            check(d.features().taps == 1 && d.features().doubleTaps == 1, "software: two quick jolts are a single then a double tap");
            for (int i = 0; i < 25; i++) d.push(upright, gyro, 0.01f);
            d.push(jolt, gyro, 0.01f);
            d.push(upright, gyro, 0.01f);
            check(d.features().taps == 2 && d.features().doubleTaps == 1, "software: a third tap right after a double starts afresh");
        }
        // Hardware-reported taps.
        Motion::Processor h = settled(upright);
        h.push(upright, gyro, 0.01f, 1, true);
        h.push(upright, gyro, 0.01f, 2, true);
        check(h.features().taps == 1 && h.features().doubleTaps == 1, "taps reported by the sensor are counted (single + double)");

        // Spin: 180 deg/s about the viewing axis.
        Motion::Processor w = settled(upright);
        const float spin[3] = { 0, 0, 180 };
        for (int i = 0; i < 50; i++) w.push(upright, spin, 0.01f);
        check(near(w.features().spin, 0.5f, 0.05f), "spinning 180 deg/s reads spin 0.5");

        // Free fall.
        Motion::Processor ff = settled(upright);
        const float zero[3] = { 0, 0, 0 };
        for (int i = 0; i < 10; i++) ff.push(zero, gyro, 0.01f);
        check(ff.features().freefall, "free fall is detected");
    }

    // ---- Simulated source ----
    {
        bool unit = true, angleOk = true, sameAgain = true;
        float minA = 1, maxA = 0; uint32_t taps = 0, shakes = 0;
        for (uint32_t t = 0; t < 24000; t += 37) {
            Motion::Features f = Motion::simulate(t);
            float n = sqrtf(f.dx * f.dx + f.dy * f.dy + f.dz * f.dz);
            if (!near(n, 1, 1e-3f)) unit = false;
            if (f.angle < 0 || f.angle >= 1) angleOk = false;
            float a = f.angle > 0.5f ? f.angle - 1 : f.angle;
            minA = fminf(minA, a); maxA = fmaxf(maxA, a);
            taps = f.taps; shakes = f.shakes;
            Motion::Features g = Motion::simulate(t);
            if (g.ax != f.ax || g.tap != f.tap) sameAgain = false;
        }
        check(unit && angleOk, "simulation: down is a unit vector, angle in [0,1)");
        check(minA < -0.08f && maxA > 0.08f, "simulation: rocks both ways (> 30 degrees)");
        check(taps >= 5 && shakes >= 2, "simulation: taps every 4 s, a shake every 12 s");
        check(sameAgain, "simulation: a pure function of the timestamp");
    }

    // ---- Automation shapes ----
    {
        Motion::Features f; f.dx = 1; f.dy = 0; f.motion = 0.7f; f.angle = 0.25f; f.tap = 1; f.active = true;
        Motion::set(f);
        check(near(Modulation::modulate(Modulation::TILT_X, 0, 10, 0, 1000, 0), 10), "Tilt X: tipped fully right reads max");
        check(near(Modulation::modulate(Modulation::TILT_Y, 0, 10, 0, 1000, 0), 5), "Tilt Y: level reads the middle");
        check(near(Modulation::modulate(Modulation::MOTION_LEVEL, 0, 1, 0, 1000, 0), 0.7f), "Motion: the shake level");
        check(near(Modulation::modulate(Modulation::TURN, 0, 360, 0, 1000, 0), 90), "Turn: a quarter turn reads 90 of 360");
        // Release: a tap falls back over `period`.
        Modulation::ModState st;
        Modulation::modulate(st, Modulation::TAP, 0, 1, 0.5f, 1000, 0);
        f.tap = 0; Motion::set(f);
        float after = Modulation::modulate(st, Modulation::TAP, 0, 1, 0.5f, 1500, 0);
        check(after > 0.25f && after < 0.5f, "Tap with 0.5 s release: ~1/e left after 0.5 s");
        // Turn glides the short way round the wrap.
        Modulation::ModState tw;
        f.angle = 0.98f; Motion::set(f);
        Modulation::modulate(tw, Modulation::TURN, 0, 1, 0.2f, 0, 0);
        f.angle = 0.02f; Motion::set(f);
        float mid = Modulation::modulate(tw, Modulation::TURN, 0, 1, 0.2f, 100, 0);
        check(mid > 0.9f || mid < 0.1f, "Turn glides across 0/1 the short way");
        check(Modulation::isMotionShape(13) && Modulation::isMotionShape(18) && !Modulation::isMotionShape(12) &&
              !Modulation::isAudioShape(13), "motion shapes are 13-18, separate from the audio shapes");
    }

    // ---- Sand ----
    {
        const uint32_t W = 16, H = 16;
        SandOperator sand;
        std::vector<ParameterValue> prm = { ParameterValue(0.4f), ParameterValue(1.0f), ParameterValue(0.3f), ParameterValue(1) };
        std::vector<CRGB> out;
        setGravity(0, 1);
        run(sand, out, W, H, 150, prm);
        int grains = lit(out);
        check(grains == (int)lroundf(0.4f * W * H), "sand: amount 0.4 of 256 pixels = 102 grains, each one pixel");
        // Settled: the bottom 6 rows (96 px) nearly full, nothing above the 7th row from the bottom.
        int bottom = 0, top = 0;
        for (uint32_t i = 0; i < W * H; i++) {
            bool on = out[i].r || out[i].g || out[i].b;
            if (on && i / W >= H - 6) bottom++;
            if (on && i / W < H - 7) top++;
        }
        check(bottom >= 90 && top == 0, "sand: falls and piles at the bottom");
        setGravity(1, 0);
        run(sand, out, W, H, 150, prm);
        float cx, cy; centroid(out, W, cx, cy);
        check(lit(out) == grains && cx > 10.5f, "sand: tipped right, the pile moves right; no grain lost");
        // A hard jolt (3.5 g up and to the left, 0.3 s) throws the grains across.
        for (int i = 0; i < 15; i++) {
            setGravity(-3.0f, -1.5f);
            sand.render(nullptr, nullptr, out.data(), W, H, (uint32_t)i * 20, 20, prm);
        }
        centroid(out, W, cx, cy);
        check(lit(out) == grains && cx < 7.5f, "sand: a jolt throws the pile across");
        // A strip.
        SandOperator strip;
        setGravity(-1, 0.5f);
        std::vector<CRGB> s;
        run(strip, s, 60, 1, 150, prm);
        int lead = 0; while (lead < 60 && (s[lead].r || s[lead].g || s[lead].b)) lead++;
        check(lead == 24 && lit(s) == 24, "sand on a strip: the grains run to the low end");
    }

    // ---- Fluid ----
    {
        const uint32_t W = 16, H = 16;
        FluidOperator fl;
        std::vector<ParameterValue> prm = { ParameterValue(0.45f), ParameterValue(1.0f), ParameterValue(0.6f), ParameterValue(2),
                                            ParameterValue(CRGB(0, 0, 255)) };
        std::vector<CRGB> out;
        setGravity(0, 1);
        run(fl, out, W, H, 200, prm);
        float cx, cy; centroid(out, W, cx, cy);
        int l1 = lit(out);
        bool finite = true;
        for (const CRGB& c : out) if (c.r || c.g) finite = false; // one color: blue only
        check(finite, "fluid: renders only the chosen color");
        check(cy > 10.0f && near(cx, 7.5f, 1.5f), "fluid: settles at the bottom, level");
        check(l1 >= 80 && l1 <= 170, "fluid: about 45% of the display is water");
        int topRows = 0;
        for (uint32_t i = 0; i < W * 5; i++) if (out[i].b > 40) topRows++;
        check(topRows == 0, "fluid: the top rows are dry");
        setGravity(1, 0);
        run(fl, out, W, H, 150, prm);
        centroid(out, W, cx, cy);
        check(cx > 10.0f, "fluid: tipped right, it flows right");
        // Bigger canvases simulate on a 32-cell grid and stay fast.
        FluidOperator big;
        std::vector<CRGB> o2;
        setGravity(0.3f, 1);
        auto t0 = std::chrono::steady_clock::now();
        run(big, o2, 64, 32, 50, prm);
        double ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count() / 50.0;
        printf("      fluid 64x32 (32x16 grid): %.2f ms/frame on this host\n", ms);
        check(lit(o2) > 300, "fluid: a 64x32 canvas renders");
        FluidOperator s16;
        t0 = std::chrono::steady_clock::now();
        run(s16, o2, 16, 16, 100, prm);
        ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count() / 100.0;
        printf("      fluid 16x16: %.3f ms/frame on this host\n", ms);
        FluidOperator strip;
        std::vector<CRGB> s;
        setGravity(-1, 1);
        run(strip, s, 60, 1, 150, prm);
        float sx, sy; centroid(s, 60, sx, sy);
        check(sx < 20 && lit(s) > 10, "fluid on a strip: the water runs to the low end");
    }

    // ---- Motion node ----
    {
        MotionOperator mo;
        std::vector<ParameterValue> prm = { ParameterValue(0) };
        std::vector<CRGB> out;
        setGravity(0, 1);
        run(mo, out, 16, 16, 120, prm);
        float cx, cy; centroid(out, 16, cx, cy);
        check(cy > 11 && near(cx, 7.5f, 0.6f), "Motion (Ball): rolls to the bottom");
        MotionOperator hz;
        Motion::Features f; f.dx = 0; f.dy = 1; Motion::set(f);
        std::vector<ParameterValue> h = { ParameterValue(1) };
        run(hz, out, 16, 16, 1, h);
        check(out[0].r < 20 && out[255].r > 235, "Motion (Horizon): dark on top, bright at the bottom");
        f.dx = 1; f.dy = 0; Motion::set(f);
        run(hz, out, 16, 16, 1, h);
        check(out[0].r < 20 && out[15].r > 235, "Motion (Horizon): turned, the bright side follows gravity");
    }

    // ---- G-Force node ----
    {
        auto setA = [](float ax, float ay, float az) {
            Motion::Features f; f.ax = ax; f.ay = ay; f.az = az; f.active = true; Motion::set(f);
        };
        const std::vector<ParameterValue> prm = { ParameterValue(0.5f), ParameterValue(0.12f), ParameterValue(0),
            ParameterValue(CRGB(255, 255, 255)), ParameterValue(0.0f) };
        std::vector<CRGB> out;
        float cx, cy;
        // Standing up facing the driver (gravity +y). Settle, then speed up: the push is toward the
        // viewer (+z), which shows as DOWN.
        {
            GForceOperator g; setA(0, 1, 0);
            run(g, out, 16, 16, 200, prm);
            centroid(out, 16, cx, cy);
            check(near(cx, 7.5f, 0.3f) && near(cy, 7.5f, 0.3f), "G-Force: at rest the dot sits in the middle");
            setA(0, 1, 0.3f); run(g, out, 16, 16, 50, prm); centroid(out, 16, cx, cy);
            check(cy > 10 && near(cx, 7.5f, 0.5f) && near(g.pushY(), 0.3f, 0.04f), "G-Force upright: speeding up (push toward viewer) moves the dot down");
            setA(0, 1, -0.3f); run(g, out, 16, 16, 50, prm); centroid(out, 16, cx, cy);
            check(cy < 5 && near(cx, 7.5f, 0.5f), "G-Force upright: braking moves the dot up");
            setA(0.3f, 1, 0); run(g, out, 16, 16, 50, prm); centroid(out, 16, cx, cy);
            check(cx > 10 && near(cy, 7.5f, 0.6f), "G-Force upright: a push to the right moves the dot right");
            // Held for 3 s: still most of the way out (Settle 20 s).
            setA(0, 1, 0.3f); run(g, out, 16, 16, 150, prm);
            check(g.pushY() > 0.25f, "G-Force: a held push (3 s of braking) keeps showing");
            // A steady tilt fades out over the settle time.
            run(g, out, 16, 16, 50 * 90, prm);
            check(fabsf(g.pushY()) < 0.03f, "G-Force: a steady tilt settles back to the middle");
        }
        // Lying face up, top edge forward (gravity into the screen, -z): speeding up pushes toward +y.
        {
            GForceOperator g; setA(0, 0, -1);
            run(g, out, 16, 16, 200, prm);
            setA(0, 0.3f, -1); run(g, out, 16, 16, 50, prm); centroid(out, 16, cx, cy);
            check(cy > 10 && near(cx, 7.5f, 0.5f), "G-Force flat: a push toward the bottom edge moves the dot down");
        }
        // A dash mount tipped back 30 degrees behaves like the upright one.
        {
            GForceOperator g; const float c = cosf(0.5236f), s = sinf(0.5236f);
            setA(0, c, -s); run(g, out, 16, 16, 200, prm);
            // Speeding up: a horizontal push toward the driver, in the tipped display's frame.
            setA(0, c + 0.3f * s, -s + 0.3f * c); run(g, out, 16, 16, 50, prm);
            check(near(g.pushY(), 0.3f, 0.04f) && near(g.pushX(), 0.0f, 0.02f), "G-Force: a tipped-back mount reads the same push");
        }
        // Turn 90: what was down is now left.
        {
            std::vector<ParameterValue> t = prm; t.push_back(ParameterValue(0.15f)); t.push_back(ParameterValue(20.0f)); t.push_back(ParameterValue(90.0f));
            GForceOperator g; setA(0, 1, 0); run(g, out, 16, 16, 200, t);
            setA(0, 1, 0.3f); run(g, out, 16, 16, 50, t); centroid(out, 16, cx, cy);
            check(cx < 5 && near(cy, 7.5f, 0.6f), "G-Force: Turn 90 rotates the picture clockwise");
        }
        // Past full scale the dot stays on the display; a strip shows forward / back.
        {
            GForceOperator g; setA(0, 1, 0); run(g, out, 16, 16, 200, prm);
            setA(0, 1, 2.0f); run(g, out, 16, 16, 50, prm);
            check(lit(out) > 0 && out[15 * 16 + 7].r > 0, "G-Force: past full scale the dot is pinned at the edge (red)");
            GForceOperator s; setA(0, 1, 0); run(s, out, 60, 1, 200, prm);
            setA(0, 1, 0.3f); run(s, out, 60, 1, 50, prm); centroid(out, 60, cx, cy);
            check(cx > 40, "G-Force on a strip: speeding up moves the dot toward the end");
            GForceOperator one; run(one, out, 1, 1, 5, prm);
            check(true, "G-Force: a 1x1 canvas doesn't crash");
        }
    }

    // ---- Short of memory: never abort, do with less ----
    {
        setGravity(0, 1);
        const uint32_t W = 32, H = 32;
        const std::vector<ParameterValue> fluidP = { ParameterValue(0.45f), ParameterValue(1.0f), ParameterValue(0.6f), ParameterValue(2),
                                                     ParameterValue(CRGB(0, 0, 255)), ParameterValue(0.0f), ParameterValue(4.0f) };
        std::vector<ParameterValue> fluidMore = fluidP; fluidMore[0] = ParameterValue(0.9f);
        const std::vector<ParameterValue> sandP = { ParameterValue(0.9f) };
        const std::vector<ParameterValue> gP = { ParameterValue(0.5f), ParameterValue(0.12f), ParameterValue(1),
                                                 ParameterValue(CRGB(255, 255, 255)), ParameterValue(0.5f) };
        std::vector<CRGB> out(W * H);
        int aborts = 0, fluidDark = 0, sandDark = 0, gDark = 0;
        for (size_t kb = 0; kb <= 128; kb += 4) for (size_t block : { kb, kb / 2, kb / 4 }) {
            const size_t total = kb * 1024 + 1;
            {
                FluidOperator op; TestHeap::begin(total, block * 1024 + 1);
                run(op, out, W, H, 10, fluidP);
                if (kb >= 40 && block >= 10 && lit(out) < 100) fluidDark++;
                run(op, out, W, H, 10, fluidMore); // turned up while running
                aborts += TestHeap::aborts; TestHeap::end();
            }
            {
                SandOperator op; TestHeap::begin(total, block * 1024 + 1);
                run(op, out, W, H, 10, sandP);
                if (kb >= 20 && block >= 10 && lit(out) < 50) sandDark++;
                aborts += TestHeap::aborts; TestHeap::end();
            }
            {
                GForceOperator op; TestHeap::begin(total, block * 1024 + 1);
                run(op, out, W, H, 10, gP);
                if (lit(out) < 1) gDark++;
                aborts += TestHeap::aborts; TestHeap::end();
            }
        }
        check(aborts == 0, "low memory: Fluid, Sand and G-Force never allocate what isn't there");
        check(fluidDark == 0, "low memory: Fluid still shows water, on a coarser grid");
        check(sandDark == 0, "low memory: Sand still shows grains");
        check(gDark == 0, "low memory: G-Force still shows its dot");
    }

    printf("%s (%d failure%s)\n", failures ? "FAILED" : "PASSED", failures, failures == 1 ? "" : "s");
    return failures ? 1 : 0;
}
