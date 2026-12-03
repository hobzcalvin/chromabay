#pragma once

#include "BaseOperator.h"
#include "OpUtil.h"
#include "MotionInput.h"
#include <cmath>
#include <vector>

// G-Force - a g-meter: a dot that moves away from the center as the display is pushed
// sideways, like a ball in a shallow bowl. Made for a car: speeding up throws the dot DOWN
// (toward you), braking throws it UP, and a turn throws it to the outside of the curve. The
// harder the push, the further from the center, up to Full scale at the edge.
//
// Only the push shows, not gravity: the node keeps a slow average of the sensor's reading as
// "level" (Settle, ~20 s) and shows the difference. Holding the brake for a few seconds still
// reads as braking; a hill or a tilted mount fades out over the settle time.
//
// The display may be mounted at any angle. The push is turned the same way as tipping the
// display flat onto its back, facing up with its top edge forward:
//   - standing up on the dash, facing you: toward you (speeding up) → down, away (braking) → up
//   - lying flat, top edge toward the front: the same
// Turn rotates the picture for other mounts (e.g. 90 for a display facing sideways); Mirror
// swaps left and right.
class GForceOperator : public BaseOperator {
    float _rx = 0.0f, _ry = 1.0f, _rz = 0.0f; // "level": slow average of the apparent gravity
    float _sx = 0.0f, _sy = 0.0f;             // the push in screen coordinates, smoothed (g)
    float _age = 0.0f;
    bool _init = false;
    std::vector<float> _trail;                // RGB 0..1 per pixel, only while Trail > 0
public:
    enum ColorMode { BY_STRENGTH = 0, ONE_COLOR = 1 };

    /** The push (g) in screen coordinates, x right, y down; for tests. */
    float pushX() const { return _sx; }
    float pushY() const { return _sy; }

    /**
     * Turn a 3-D push into the screen's plane: rotate so the level gravity `u` points into the
     * screen (0,0,-1), as if the display were laid flat on its back, then drop z.
     */
    static void toScreen(const float u[3], const float w[3], float& sx, float& sy) {
        const float t[3] = { 0.0f, 0.0f, -1.0f };
        const float c = u[0] * t[0] + u[1] * t[1] + u[2] * t[2];
        if (c < -0.999f) { sx = w[0]; sy = -w[1]; return; } // face down: half a turn about x
        const float v[3] = { u[1] * t[2] - u[2] * t[1], u[2] * t[0] - u[0] * t[2], u[0] * t[1] - u[1] * t[0] };
        const float vw = v[0] * w[0] + v[1] * w[1] + v[2] * w[2];
        const float k = vw / (1.0f + c);
        // Rodrigues: R w = c w + v × w + v (v·w)/(1+c)
        sx = c * w[0] + (v[1] * w[2] - v[2] * w[1]) + v[0] * k;
        sy = c * w[1] + (v[2] * w[0] - v[0] * w[2]) + v[1] * k;
    }

    void render(CRGB* /* in1 */, CRGB* /* in2 */, CRGB* out, uint32_t width, uint32_t height,
                uint32_t /* timestampMs */, uint32_t deltaTimeMs, const std::vector<ParameterValue>& p) override {
        if (width == 0 || height == 0) return;
        const float range = fmaxf(0.02f, getFloat(p, 0, 0.5f));
        const float size = getFloat(p, 1, 0.12f);
        const int colorMode = getInt(p, 2, BY_STRENGTH);
        const CRGB color = getColor(p, 3, CRGB(255, 255, 255));
        const float trail = OpUtil::clamp01(getFloat(p, 4, 0.3f));
        const float grid = OpUtil::clamp01(getFloat(p, 5, 0.15f));
        const float smoothing = fmaxf(0.0f, getFloat(p, 6, 0.15f));
        const float settle = fmaxf(0.5f, getFloat(p, 7, 20.0f));
        const float turnDeg = getFloat(p, 8, 0.0f);
        const bool mirror = getBool(p, 9, false);

        float dt = (float)deltaTimeMs * 0.001f;
        if (!(dt > 0.0f) || dt > 0.5f) dt = 0.016f;
        const Motion::Features& f = Motion::get();

        // Level: the apparent gravity averaged over the settle time (quick for the first two
        // seconds, so it locks on at power-up instead of showing the mount's tilt as a push).
        if (!_init) { _rx = f.ax; _ry = f.ay; _rz = f.az; _sx = _sy = 0.0f; _age = 0.0f; _init = true; }
        _age += dt;
        const float tau = _age < 2.0f ? fminf(settle, 0.4f) : settle;
        const float kr = 1.0f - expf(-dt / tau);
        _rx += (f.ax - _rx) * kr; _ry += (f.ay - _ry) * kr; _rz += (f.az - _rz) * kr;

        float u[3] = { 0.0f, 1.0f, 0.0f };
        const float rn = sqrtf(_rx * _rx + _ry * _ry + _rz * _rz);
        if (rn > 0.3f) { u[0] = _rx / rn; u[1] = _ry / rn; u[2] = _rz / rn; }
        // The push a loose object feels: apparent gravity minus level gravity (g).
        const float w[3] = { f.ax - u[0] * rn, f.ay - u[1] * rn, f.az - u[2] * rn };
        float px, py;
        toScreen(u, w, px, py);
        if (turnDeg != 0.0f) { // clockwise as seen by the viewer (y is down)
            const float a = turnDeg * 0.0174532925f, ca = cosf(a), sa = sinf(a);
            const float x2 = px * ca - py * sa, y2 = px * sa + py * ca;
            px = x2; py = y2;
        }
        if (mirror) px = -px;
        const float ks = smoothing > 0.0f ? 1.0f - expf(-dt / smoothing) : 1.0f;
        _sx += (px - _sx) * ks; _sy += (py - _sy) * ks;

        // Where the dot goes: full scale reaches the edges (each axis on its own, so a wide
        // display uses its width). A strip shows forward / back along its length.
        const float big = (float)(width > height ? width : height);
        const float r = fmaxf(0.5f, size * big);
        const float cx = 0.5f * (float)(width - 1), cy = 0.5f * (float)(height - 1);
        const bool strip = height == 1 || width == 1;
        const float ex = fmaxf(0.0f, cx - r + 0.5f), ey = fmaxf(0.0f, cy - r + 0.5f);
        float nx = _sx / range, ny = _sy / range;
        if (strip) { const float s = ny; nx = height == 1 ? s : 0.0f; ny = width == 1 ? s : 0.0f; }
        const float nm = sqrtf(nx * nx + ny * ny);
        if (nm > 1.0f) { nx /= nm; ny /= nm; } // pinned at the edge past full scale
        const float dotX = cx + nx * ex, dotY = cy + ny * ey;

        // Dot color: green when gentle, through yellow, to red at full scale.
        CRGB dc = color;
        if (colorMode == BY_STRENGTH) {
            const float m = OpUtil::clamp01(nm);
            dc = CRGB(OpUtil::to8(fminf(1.0f, 2.0f * m)), OpUtil::to8(fminf(1.0f, 2.0f * (1.0f - m))), 0);
        }

        const uint32_t n = width * height;
        const bool useTrail = trail > 0.001f;
        if (useTrail) {
            if (_trail.size() != (size_t)n * 3) _trail.assign((size_t)n * 3, 0.0f);
            const float fade = expf(-dt / (trail * 1.5f)); // Trail 1 = ~1.5 s of tail
            for (float& v : _trail) v *= fade;
        } else if (!_trail.empty()) {
            std::vector<float>().swap(_trail);
        }

        for (uint32_t y = 0; y < height; y++) for (uint32_t x = 0; x < width; x++) {
            const uint32_t i = y * width + x;
            const float ddx = (float)x - dotX, ddy = (float)y - dotY;
            const float d = sqrtf(ddx * ddx + ddy * ddy);
            const float a = OpUtil::clamp01(r + 0.5f - d); // anti-aliased disc
            float vr = dc.r / 255.0f * a, vg = dc.g / 255.0f * a, vb = dc.b / 255.0f * a;
            if (useTrail) {
                float* t = &_trail[(size_t)i * 3];
                t[0] = fmaxf(t[0], vr); t[1] = fmaxf(t[1], vg); t[2] = fmaxf(t[2], vb);
                vr = t[0]; vg = t[1]; vb = t[2];
            }
            // Grid: a center cross and the full-scale ring, dim, under the dot.
            float gv = 0.0f;
            if (grid > 0.0f) {
                const float fx = (float)x - cx, fy = (float)y - cy;
                if (fabsf(fx) < 0.51f || fabsf(fy) < 0.51f) gv = 0.5f;
                if (!strip && ex > 0.5f && ey > 0.5f) {
                    const float re = sqrtf((fx / (ex + r)) * (fx / (ex + r)) + (fy / (ey + r)) * (fy / (ey + r)));
                    const float pxPerUnit = fminf(ex + r, ey + r);
                    gv = fmaxf(gv, OpUtil::clamp01(1.0f - fabsf(re - 1.0f) * pxPerUnit));
                } else if (strip && (x == 0 || y == 0 || x == width - 1 || y == height - 1)) {
                    gv = fmaxf(gv, 0.5f);
                }
                gv *= grid;
            }
            out[i] = CRGB(OpUtil::to8(fmaxf(vr, gv)), OpUtil::to8(fmaxf(vg, gv)), OpUtil::to8(fmaxf(vb, gv)));
        }
    }

    const char* getName() const override { return "gforce"; }
    const char* getDisplayName() const override { return "G-Force"; }
    std::vector<ParameterInfo> getParameterInfo() const override {
        return {
            ParameterInfo("range", "Full scale (g)", ParameterInfo::FLOAT, 0.5f, 0.05f, 2.0f),
            ParameterInfo("size", "Dot size", ParameterInfo::FLOAT, 0.12f, 0.02f, 0.5f),
            ParameterInfo("color_mode", "Color", ParameterInfo::SELECT, BY_STRENGTH,
                std::vector<std::string>{ "Green → red by strength", "One color" }),
            ParameterInfo("color", "Dot color", ParameterInfo::COLOR, ParameterValue(CRGB(255, 255, 255))),
            ParameterInfo("trail", "Trail", ParameterInfo::FLOAT, 0.3f, 0.0f, 1.0f),
            ParameterInfo("grid", "Grid", ParameterInfo::FLOAT, 0.15f, 0.0f, 1.0f),
            ParameterInfo("smoothing", "Smoothing (s)", ParameterInfo::FLOAT, 0.15f, 0.0f, 2.0f),
            ParameterInfo("settle", "Settle (s)", ParameterInfo::FLOAT, 20.0f, 2.0f, 120.0f),
            ParameterInfo("turn", "Turn (°)", ParameterInfo::FLOAT, 0.0f, 0.0f, 360.0f),
            ParameterInfo("mirror", "Mirror", ParameterInfo::BOOL, false)
        };
    }
};

REGISTER_OPERATOR(GForceOperator);
