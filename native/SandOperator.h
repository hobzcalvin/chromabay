#pragma once

#include "BaseOperator.h"
#include "OpUtil.h"
#include "MotionInput.h"
#include <cmath>
#include <vector>

// Sand - grains that fall the way the device is tipped, pile up, and fly when it's shaken.
// Gravity is Motion::g_features' apparent gravity (shakes included), so it follows the motion
// sensor on a device and the simulated rocking (or a phone's sensor) in the preview. The
// approach is the classic LED-matrix "pixel dust": every grain has a sub-pixel position and a
// velocity, at most one grain per pixel, and a grain that would move into an occupied pixel
// slides along whichever axis is free, or bounces.
class SandOperator : public BaseOperator {
    struct Grain { int32_t x, y; int16_t vx, vy; uint8_t hue; uint8_t pad; };
    static const int32_t S = 256;       // sub-pixel steps per pixel
    static const int MAXG = 1500;       // grains (~12 bytes each)
    std::vector<Grain> _g;
    std::vector<uint16_t> _occ;         // per pixel: grain index + 1, 0 = empty
    uint32_t _w = 0, _h = 0;
    uint32_t _rng = 0x2545F491u;
    float _carryX = 0.0f, _carryY = 0.0f;

    uint32_t rnd() { _rng ^= _rng << 13; _rng ^= _rng >> 17; _rng ^= _rng << 5; return _rng; }

    bool reset(uint32_t w, uint32_t h) {
        _w = w; _h = h; _g.clear();
        return OpUtil::tryAssign(_occ, (size_t)w * h, (uint16_t)0);
    }

    // Grow or shrink to `want` grains. New grains go in random free pixels.
    void setCount(int want) {
        const int cells = (int)(_w * _h);
        if (want > cells - 1) want = cells - 1;
        if (want > MAXG) want = MAXG;
        if (want < 0) want = 0;
        // Short of memory: as many grains as fit.
        while (want > (int)_g.size() && !OpUtil::tryReserve(_g, (size_t)want)) want -= (want - (int)_g.size() + 1) / 2;
        while ((int)_g.size() > want) {
            const Grain& q = _g.back();
            _occ[(size_t)(q.y / S) * _w + (uint32_t)(q.x / S)] = 0;
            _g.pop_back();
        }
        int tries = 0;
        while ((int)_g.size() < want && tries < cells * 8) {
            tries++;
            uint32_t px = rnd() % _w, py = rnd() % _h;
            uint16_t& o = _occ[(size_t)py * _w + px];
            if (o) continue;
            Grain q;
            q.x = (int32_t)px * S + S / 2; q.y = (int32_t)py * S + S / 2;
            q.vx = q.vy = 0;
            // Hue from where it was born (top to bottom), so the rainbow starts as layers.
            q.hue = (uint8_t)((py * 200u) / (_h > 1 ? _h - 1 : 1) + (px * 24u) / (_w > 1 ? _w : 1));
            q.pad = 0;
            _g.push_back(q);
            o = (uint16_t)_g.size();
        }
    }

    // One step: every grain moves at most one pixel along each axis.
    void step(int32_t ax, int32_t ay, int32_t vmax, float bounce, int jitter, float fax, float fay) {
        // "Down" for sliding off piles: the main direction of the pull, when there is one.
        int gdx = 0, gdy = 0;
        if (fabsf(fax) > 0.05f || fabsf(fay) > 0.05f) {
            if (fabsf(fax) > fabsf(fay)) gdx = fax > 0 ? 1 : -1; else gdy = fay > 0 ? 1 : -1;
        }
        const int32_t wMax = (int32_t)_w * S - 1, hMax = (int32_t)_h * S - 1;
        const int32_t eb = (int32_t)(bounce * 256.0f);
        for (size_t i = 0; i < _g.size(); i++) {
            Grain& q = _g[i];
            int32_t vx = q.vx + ax + (jitter ? (int32_t)(rnd() % (2 * jitter + 1)) - jitter : 0);
            int32_t vy = q.vy + ay + (jitter ? (int32_t)(rnd() % (2 * jitter + 1)) - jitter : 0);
            // Cap the speed (keeps the direction), so no grain skips over a pixel.
            const int32_t v2 = vx * vx + vy * vy;
            if (v2 > vmax * vmax) {
                const float k = (float)vmax / sqrtf((float)v2);
                vx = (int32_t)((float)vx * k); vy = (int32_t)((float)vy * k);
            }
            q.vx = (int16_t)vx; q.vy = (int16_t)vy;

            int32_t nx = q.x + vx, ny = q.y + vy;
            // Walls: stop at the edge and bounce back.
            if (nx < 0) { nx = 0; q.vx = (int16_t)(-q.vx * eb / 256); }
            else if (nx > wMax) { nx = wMax; q.vx = (int16_t)(-q.vx * eb / 256); }
            if (ny < 0) { ny = 0; q.vy = (int16_t)(-q.vy * eb / 256); }
            else if (ny > hMax) { ny = hMax; q.vy = (int16_t)(-q.vy * eb / 256); }

            const uint32_t ox = (uint32_t)(q.x / S), oy = (uint32_t)(q.y / S);
            const uint32_t cx = (uint32_t)(nx / S), cy = (uint32_t)(ny / S);
            if (cx == ox && cy == oy) { q.x = nx; q.y = ny; continue; }
            const size_t oldI = (size_t)oy * _w + ox;
            if (!_occ[(size_t)cy * _w + cx]) {
                _occ[oldI] = 0; _occ[(size_t)cy * _w + cx] = (uint16_t)(i + 1);
                q.x = nx; q.y = ny; continue;
            }
            // Blocked. Try the axis with more speed first, then the other; bounce on the blocked one.
            const bool xFirst = (q.vx < 0 ? -q.vx : q.vx) >= (q.vy < 0 ? -q.vy : q.vy);
            bool moved = false;
            for (int k = 0; k < 2 && !moved; k++) {
                const bool alongX = (k == 0) == xFirst;
                if (alongX && cx != ox && !_occ[(size_t)oy * _w + cx]) {
                    _occ[oldI] = 0; _occ[(size_t)oy * _w + cx] = (uint16_t)(i + 1);
                    q.x = nx; q.y = (int32_t)oy * S + (q.y % S);
                    q.vy = (int16_t)(-q.vy * eb / 256);
                    moved = true;
                } else if (!alongX && cy != oy && !_occ[(size_t)cy * _w + ox]) {
                    _occ[oldI] = 0; _occ[(size_t)cy * _w + ox] = (uint16_t)(i + 1);
                    q.y = ny; q.x = (int32_t)ox * S + (q.x % S);
                    q.vx = (int16_t)(-q.vx * eb / 256);
                    moved = true;
                }
            }
            if (!moved && (gdx || gdy)) {
                // Resting on the pile: slide off it diagonally (one pixel "down" and one to a
                // random side) when that spot is free, so piles avalanche to a natural slope
                // instead of standing as cliffs.
                const int side = (rnd() & 1) ? 1 : -1;
                for (int k = 0; k < 2 && !moved; k++) {
                    const int sd = k ? -side : side;
                    const int tx = (int)ox + gdx + (gdx ? 0 : sd), ty = (int)oy + gdy + (gdy ? 0 : sd);
                    if (tx < 0 || ty < 0 || tx >= (int)_w || ty >= (int)_h) continue;
                    const size_t ti = (size_t)ty * _w + (uint32_t)tx;
                    if (_occ[ti]) continue;
                    _occ[oldI] = 0; _occ[ti] = (uint16_t)(i + 1);
                    q.x = tx * S + S / 2; q.y = ty * S + S / 2;
                    q.vx /= 2; q.vy /= 2;
                    moved = true;
                }
            }
            if (!moved) {
                // Fully blocked: stay in this pixel (moving within it) and bounce both ways.
                q.x = (cx == ox) ? nx : q.x; q.y = (cy == oy) ? ny : q.y;
                q.vx = (int16_t)(-q.vx * eb / 256); q.vy = (int16_t)(-q.vy * eb / 256);
            }
        }
    }

public:
    void render(CRGB* /* in1 */, CRGB* /* in2 */, CRGB* out, uint32_t width, uint32_t height,
                uint32_t /* timestampMs */, uint32_t deltaTimeMs, const std::vector<ParameterValue>& p) override {
        if (width == 0 || height == 0) return;
        const float amount = OpUtil::clamp01(getFloat(p, 0, 0.4f));
        const float gravity = getFloat(p, 1, 1.0f);
        const float bounce = OpUtil::clamp01(getFloat(p, 2, 0.3f));
        const int colors = getInt(p, 3, 0);
        const CRGB color = getColor(p, 4, CRGB(255, 180, 60));
        const float hueShift = getFloat(p, 5, 0.0f);
        const float bg = OpUtil::clamp01(getFloat(p, 6, 0.0f));

        if (width != _w || height != _h || _occ.size() != (size_t)width * height) {
            if (!reset(width, height)) { // no memory for even the grid: dark, and try again next frame
                for (uint32_t i = 0; i < width * height; i++) out[i] = CRGB::Black;
                return;
            }
        }
        setCount((int)lroundf(amount * (float)(width * height)));

        float dt = (float)deltaTimeMs * 0.001f;
        if (!(dt > 0.0f) || dt > 0.1f) dt = 0.016f;
        const Motion::Features& m = Motion::get();
        // Acceleration in pixels/s^2 per g: grains cross the display in about half a second.
        const float pxPerG = 6.0f * (float)(width > height ? width : height) * gravity;
        // Steps of at most ~1/2 pixel per axis keep the piles tidy.
        const float speedCap = 0.5f;           // pixels per step
        float ax = m.ax * pxPerG, ay = m.ay * pxPerG;
        if (height == 1) ay = 0.0f;            // a strip: only along it
        const int steps = 4;                   // max speed = speedCap pixels per step
        const float sdt = dt / (float)steps;
        // Velocity is kept in sub-pixels per STEP, so scale the acceleration by sdt^2.
        _carryX += ax * sdt * sdt * (float)S; _carryY += ay * sdt * sdt * (float)S;
        const int32_t iax = (int32_t)_carryX, iay = (int32_t)_carryY;
        _carryX -= (float)iax; _carryY -= (float)iay;
        const int32_t vmax = (int32_t)(speedCap * (float)S);
        for (int s = 0; s < steps; s++) step(iax, iay, vmax, bounce, 2, gravity > 0.0f ? m.ax : 0.0f, (gravity > 0.0f && height > 1) ? m.ay : 0.0f);

        // Draw.
        const uint32_t n = width * height;
        CRGB back = color; back.nscale8_video(OpUtil::to8(bg * 0.35f));
        for (uint32_t i = 0; i < n; i++) out[i] = bg > 0.0f ? back : CRGB::Black;
        const uint8_t shift = (uint8_t)((int)hueShift & 255);
        for (size_t i = 0; i < _g.size(); i++) {
            const Grain& q = _g[i];
            const uint32_t idx = (uint32_t)(q.y / S) * width + (uint32_t)(q.x / S);
            CRGB c;
            switch (colors) {
                case 1: c = color; break;                                        // one color
                case 2: c = CHSV((uint8_t)(i * 37u + shift), 230, 255); break;    // confetti
                case 3: {                                                       // glow when moving
                    const float sp = sqrtf((float)q.vx * q.vx + (float)q.vy * q.vy) / (float)vmax;
                    c = color; c.nscale8_video(OpUtil::to8(0.3f + 0.7f * OpUtil::clamp01(sp * 3.0f)));
                    break;
                }
                default: c = CHSV((uint8_t)(q.hue + shift), 240, 255); break;     // rainbow layers
            }
            out[idx] = c;
        }
    }

    const char* getName() const override { return "sand"; }
    const char* getDisplayName() const override { return "Sand"; }
    std::vector<ParameterInfo> getParameterInfo() const override {
        return {
            ParameterInfo("amount", "Amount", ParameterInfo::FLOAT, 0.4f, 0.0f, 0.95f),
            ParameterInfo("gravity", "Gravity", ParameterInfo::FLOAT, 1.0f, 0.0f, 3.0f),
            ParameterInfo("bounce", "Bounce", ParameterInfo::FLOAT, 0.3f, 0.0f, 1.0f),
            ParameterInfo("colors", "Colors", ParameterInfo::SELECT, 0,
                PARAM_OPTIONS( "Rainbow layers", "One color", "Confetti", "Glow when moving" )),
            ParameterInfo("color", "Color", ParameterInfo::COLOR, CRGB(255, 180, 60)),
            ParameterInfo("hue", "Hue shift", ParameterInfo::FLOAT, 0.0f, 0.0f, 255.0f),
            ParameterInfo("background", "Background", ParameterInfo::FLOAT, 0.0f, 0.0f, 1.0f)
        };
    }
};

REGISTER_OPERATOR(SandOperator);
