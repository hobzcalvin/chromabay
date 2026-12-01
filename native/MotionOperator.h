#pragma once

#include "BaseOperator.h"
#include "OpUtil.h"
#include "MotionInput.h"
#include <cmath>

// Motion - turns the motion sensor (Motion::g_features) into an image, like the Audio node does
// for sound, so any other node can use it:
//   Ball      a ball that rolls the way the display is tipped and bounces off the edges
//   Horizon   a gradient along gravity: dark at the top, bright at the bottom, staying level
//             however the display is turned. Gradient Map it for a sky / sea that stays level,
//             or Threshold it for a water line.
//   Tilt → RGB  one flat color from the direction of gravity (left/right → R, up/down → G,
//             toward/away from the viewer → B), 0.5 each when level
//   Shake     grey brightness from how hard the display is being shaken
//   Tap       a flash on each tap
// Grey modes are tinted by Color (white = plain grey).
class MotionOperator : public BaseOperator {
    float _bx = 0.0f, _by = 0.0f, _bvx = 0.0f, _bvy = 0.0f; // ball, in pixels
    bool _init = false;
public:
    enum Mode { BALL = 0, HORIZON = 1, TILT_RGB = 2, SHAKE = 3, TAP = 4 };

    void render(CRGB* /* in1 */, CRGB* /* in2 */, CRGB* out, uint32_t width, uint32_t height,
                uint32_t /* timestampMs */, uint32_t deltaTimeMs, const std::vector<ParameterValue>& p) override {
        if (width == 0 || height == 0) return;
        const int mode = getInt(p, 0, BALL);
        const CRGB color = getColor(p, 1, CRGB(255, 255, 255));
        const float gain = getFloat(p, 2, 1.0f);
        const float size = getFloat(p, 3, 0.18f);
        const Motion::Features& f = Motion::get();
        const uint32_t n = width * height;
        auto tint = [&](float v) {
            v = OpUtil::clamp01(v);
            return CRGB((uint8_t)(color.r * v), (uint8_t)(color.g * v), (uint8_t)(color.b * v));
        };

        if (mode == SHAKE || mode == TAP) {
            CRGB c = tint((mode == SHAKE ? f.motion : f.tap) * gain);
            for (uint32_t i = 0; i < n; i++) out[i] = c;
            return;
        }
        if (mode == TILT_RGB) {
            auto ch = [&](float v) { return OpUtil::to8(0.5f + 0.5f * v * gain); };
            CRGB c(ch(f.dx), ch(f.dy), ch(-f.dz));
            for (uint32_t i = 0; i < n; i++) out[i] = c;
            return;
        }
        if (mode == HORIZON) {
            // Distance along "down", from the top-most corner (0) to the bottom-most (1).
            const float dx = f.dx, dy = f.dy;
            const float cx = 0.5f * (float)(width - 1), cy = 0.5f * (float)(height - 1);
            const float ext = fabsf(dx) * cx + fabsf(dy) * cy;
            const float inv = ext > 0.001f ? 0.5f / ext : 0.0f;
            for (uint32_t y = 0; y < height; y++) for (uint32_t x = 0; x < width; x++) {
                float d = ((float)x - cx) * dx + ((float)y - cy) * dy;
                float v = ext > 0.001f ? 0.5f + d * inv : 0.5f;
                v = 0.5f + (v - 0.5f) * gain;
                out[y * width + x] = tint(v);
            }
            return;
        }

        // BALL: rolls with the apparent gravity (so a shake throws it), bounces off the edges.
        float dt = (float)deltaTimeMs * 0.001f;
        if (!(dt > 0.0f) || dt > 0.1f) dt = 0.016f;
        const float big = (float)(width > height ? width : height);
        const float r = fmaxf(0.5f, size * big);
        const float xMin = r - 0.5f, xMax = (float)width - 0.5f - r;
        const float yMin = r - 0.5f, yMax = (float)height - 0.5f - r;
        if (!_init) { _bx = 0.5f * (float)(width - 1); _by = 0.5f * (float)(height - 1); _init = true; }
        const float acc = 5.0f * big * gain;   // pixels/s^2 per g
        _bvx += f.ax * acc * dt; _bvy += f.ay * acc * dt;
        const float drag = expf(-dt * 0.8f);
        _bvx *= drag; _bvy *= drag;
        _bx += _bvx * dt; _by += _bvy * dt;
        const float e = 0.55f;
        if (xMin > xMax) { _bx = 0.5f * (float)(width - 1); _bvx = 0; }
        else if (_bx < xMin) { _bx = xMin; _bvx = -_bvx * e; } else if (_bx > xMax) { _bx = xMax; _bvx = -_bvx * e; }
        if (yMin > yMax) { _by = 0.5f * (float)(height - 1); _bvy = 0; }
        else if (_by < yMin) { _by = yMin; _bvy = -_bvy * e; } else if (_by > yMax) { _by = yMax; _bvy = -_bvy * e; }
        for (uint32_t y = 0; y < height; y++) for (uint32_t x = 0; x < width; x++) {
            float ddx = (float)x - _bx, ddy = (float)y - _by;
            float d = sqrtf(ddx * ddx + ddy * ddy);
            out[y * width + x] = tint(OpUtil::clamp01(r + 0.5f - d)); // anti-aliased disc
        }
    }

    const char* getName() const override { return "motion"; }
    const char* getDisplayName() const override { return "Motion"; }
    std::vector<ParameterInfo> getParameterInfo() const override {
        return {
            ParameterInfo("mode", "Show", ParameterInfo::SELECT, BALL,
                std::vector<std::string>{ "Ball", "Horizon", "Tilt → R/G/B", "Shake", "Tap" }),
            ParameterInfo("color", "Color", ParameterInfo::COLOR, ParameterValue(CRGB(255, 255, 255))),
            ParameterInfo("gain", "Gain", ParameterInfo::FLOAT, 1.0f, 0.0f, 4.0f),
            ParameterInfo("size", "Ball size", ParameterInfo::FLOAT, 0.18f, 0.02f, 0.5f)
        };
    }
};

REGISTER_OPERATOR(MotionOperator);
