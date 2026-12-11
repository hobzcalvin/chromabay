#pragma once

#include "BaseOperator.h"

// Brightness <-> Hue, in either direction:
//  - Brightness → Rainbow: each pixel's luma picks a hue around the full color wheel. At
//    defaults (offset 0, cycles 1): black and white are red (hue wraps), 50% gray is cyan.
//    Output is full-value color. `cycles` packs more rainbow bands across the brightness
//    range; `offset` rotates the mapping.
//  - Hue → Brightness (was the separate Hue → Grayscale operator, see src/lib/legacyOperators.ts):
//    each pixel's hue becomes its brightness, so a full rainbow flattens to a gray ramp.
//    `offset` rotates which hue maps to black; `invert` flips light/dark. Gray input has no
//    real hue, so it goes toward black: feed it color.
class LumaToHueOperator : public BaseOperator {
public:
    void render(
        CRGB* inputBuffer1,
        CRGB* /* inputBuffer2 */,
        CRGB* outputBuffer,
        uint32_t width,
        uint32_t height,
        uint32_t /* timestampMs */,
        uint32_t /* deltaTimeMs */,
        const std::vector<ParameterValue>& parameters
    ) override {
        int direction = getInt(parameters, 0, 0);
        int offset = getInt(parameters, 1, 0);
        float cycles = getFloat(parameters, 2, 1.0f);
        uint8_t sat = (uint8_t)getInt(parameters, 3, 255);
        bool invert = getBool(parameters, 4, false);
        uint32_t total = width * height;

        if (!inputBuffer1) {
            for (uint32_t i = 0; i < total; i++) outputBuffer[i] = CRGB::Black;
            return;
        }

        if (direction == 1) {
            for (uint32_t i = 0; i < total; i++) {
                CHSV hsv = rgb2hsv_approximate(inputBuffer1[i]);
                int g = ((hsv.h + offset) % 256 + 256) % 256;
                // Scale by saturation so near-gray pixels (no real hue) don't get a bogus level.
                g = (int)(g * (hsv.s / 255.0f));
                if (invert) g = 255 - g;
                uint8_t gray = (uint8_t)g;
                outputBuffer[i] = CRGB(gray, gray, gray);
            }
            return;
        }

        for (uint32_t i = 0; i < total; i++) {
            CRGB c = inputBuffer1[i];
            float luma = 0.299f * c.r + 0.587f * c.g + 0.114f * c.b; // 0..255
            int hue = (int)(luma * cycles) + offset;
            uint8_t h = (uint8_t)(((hue % 256) + 256) % 256);
            CRGB out = CHSV(h, sat, 255);
            outputBuffer[i] = out;
        }
    }

    const char* getName() const override { return "lumahue"; }
    const char* getDisplayName() const override { return "Brightness ↔ Hue"; }

    std::vector<ParameterInfo> getParameterInfo() const override {
        return {
            ParameterInfo("direction", "Direction", ParameterInfo::SELECT, 0,
                          std::vector<std::string>{ "Brightness → Rainbow", "Hue → Brightness" }),
            ParameterInfo("offset", "Hue Offset", ParameterInfo::INT, 0, 0, 255),
            ParameterInfo("cycles", "Cycles (→ Rainbow)", ParameterInfo::FLOAT, 1.0f, 0.25f, 6.0f),
            ParameterInfo("saturation", "Saturation (→ Rainbow)", ParameterInfo::INT, 255, 0, 255),
            ParameterInfo("invert", "Invert (→ Brightness)", ParameterInfo::BOOL, false)
        };
    }
};

REGISTER_OPERATOR(LumaToHueOperator);
