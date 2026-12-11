#pragma once
#include "BaseOperator.h"
#include <cmath>

// Solid Color - every pixel one color. The constant you reach for when building effects by
// hand: the second input of a Blend (tint, multiply down, add a floor), the color behind a
// Shape, or something to automate.
//
// Effect animates it: Pulse fades it smoothly up and down (was the Fade operator), Strobe
// flashes it on for the On fraction of each cycle (was the Strobe operator). See
// src/lib/legacyOperators.ts for how patterns using those load.
class SolidOperator : public BaseOperator {
public:
    void render(CRGB* /* in1 */, CRGB* /* in2 */, CRGB* out, uint32_t width, uint32_t height,
                uint32_t, uint32_t dt, const std::vector<ParameterValue>& p) override {
        CRGB c = getColor(p, 0, CRGB(255, 120, 0));
        float bri = getFloat(p, 1, 1.0f);
        int effect = getInt(p, 2, 0);
        float rate = getFloat(p, 3, 1.0f);    // cycles per second
        float duty = getFloat(p, 4, 0.1f);    // Strobe: fraction of each cycle that's on
        if (bri < 0) bri = 0; if (bri > 1) bri = 1;
        c.nscale8_video((uint8_t)(bri * 255.0f + 0.5f));

        if (effect != 0) {
            float cycles = advancePhase(dt, rate);
            if (effect == 1) {
                // Pulse: 0 -> full -> 0 on a sine, starting at half, through FastLED's HSV
                // dimming curve (value squared), which looks even to the eye.
                float k = (sinf(cycles * 6.2831853f) + 1.0f) * 0.5f;
                uint8_t v = (uint8_t)(255.0f * k);
                if (v != 255) {
                    v = scale8_video(v, v);
                    c = v ? CRGB(scale8(c.r, v), scale8(c.g, v), scale8(c.b, v)) : CRGB::Black;
                }
            } else if (cycles - floorf(cycles) >= duty) {
                c = CRGB::Black;              // Strobe, off part of the cycle
            }
        }
        uint32_t n = width * height;
        for (uint32_t i = 0; i < n; i++) out[i] = c;
    }
    const char* getName() const override { return "solid"; }
    const char* getDisplayName() const override { return "Solid Color"; }
    std::vector<ParameterInfo> getParameterInfo() const override {
        return {
            ParameterInfo("color", "Color", ParameterInfo::COLOR, CRGB(255, 120, 0)),
            ParameterInfo("brightness", "Brightness", ParameterInfo::FLOAT, 1.0f, 0.0f, 1.0f),
            ParameterInfo("effect", "Effect", ParameterInfo::SELECT, 0, std::vector<std::string>{ "Steady", "Pulse", "Strobe" }),
            ParameterInfo("rate", "Rate (Hz, Pulse / Strobe)", ParameterInfo::FLOAT, 1.0f, 0.01f, 20.0f),
            ParameterInfo("duty", "On fraction (Strobe)", ParameterInfo::FLOAT, 0.1f, 0.01f, 0.9f)
        };
    }
};

REGISTER_OPERATOR(SolidOperator);
