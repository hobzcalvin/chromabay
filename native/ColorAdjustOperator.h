#pragma once
#include "BaseOperator.h"
#include "OpUtil.h"

// Color Adjust - the per-pixel color controls a grading tool has: brightness, contrast,
// saturation, gamma, and red/green/blue gains (after hydra's brightness/contrast/saturate/
// color). Gamma and the gains also make it a manual color correction for a strip whose
// whites look tinted. A 256-entry table per channel keeps it cheap on the device.
//
// It also took in the small single-purpose color nodes (see src/lib/legacyOperators.ts): a hue shift
// that can turn continuously (was Hue Rotate), Invert, and Posterize. Stages run in this
// order: hue, saturation, the table (brightness / contrast / gamma / gains), invert,
// posterize; each is skipped while at its neutral value, so a node migrated from one of the
// old operators renders exactly as that operator did.
class ColorAdjustOperator : public BaseOperator {
    uint8_t _lut[3][256];
    float _key[7] = { -1, -1, -1, -1, -1, -1, -1 };
    static uint8_t lerp8(uint8_t a, uint8_t b, float t) {
        float v = a + (b - a) * t;
        return v < 0 ? 0 : (v > 255 ? 255 : (uint8_t)v);
    }
    static uint8_t quant(uint8_t c, int levels) {
        float step = 255.0f / (levels - 1);
        return (uint8_t)(roundf(c / step) * step);
    }
public:
    void render(CRGB* in1, CRGB* /* in2 */, CRGB* out, uint32_t width, uint32_t height,
                uint32_t, uint32_t dt, const std::vector<ParameterValue>& p) override {
        uint32_t n = width * height;
        if (!in1) { OpUtil::fillBlack(out, n); return; }
        float bri = getFloat(p, 0, 0.0f);       // -1..1 added
        float con = getFloat(p, 1, 1.0f);       // around mid-grey
        float sat = getFloat(p, 2, 1.0f);       // 0 = grey, 2 = vivid
        float gamma = getFloat(p, 3, 1.0f);     // >1 darkens mids (LED-style), <1 lifts
        float gr = getFloat(p, 4, 1.0f), gg = getFloat(p, 5, 1.0f), gb = getFloat(p, 6, 1.0f);
        float key[7] = { bri, con, gamma, gr, gg, gb, 0 };
        bool dirty = false;
        for (int i = 0; i < 6; i++) if (key[i] != _key[i]) { dirty = true; _key[i] = key[i]; }
        if (dirty) {
            float gains[3] = { gr, gg, gb };
            float g = gamma > 0.05f ? gamma : 0.05f;
            for (int ch = 0; ch < 3; ch++) for (int v = 0; v < 256; v++) {
                float x = (float)v / 255.0f;
                x = (x - 0.5f) * con + 0.5f + bri;
                x = OpUtil::clamp01(x);
                x = powf(x, g) * gains[ch];
                _lut[ch][v] = OpUtil::to8(x);
            }
        }
        float hueSpeed = getFloat(p, 8, 0.0f);   // hue steps per second
        int hueOffset = getInt(p, 7, 0);
        bool doHue = hueSpeed != 0.0f || hueOffset != 0;
        uint8_t hShift = 0;
        if (doHue) {
            int shift = (int)fmodf(advancePhase(dt, hueSpeed), 256.0f) + hueOffset;
            hShift = (uint8_t)(((shift % 256) + 256) % 256);
        }
        bool doLut = bri != 0.0f || con != 1.0f || gamma != 1.0f || gr != 1.0f || gg != 1.0f || gb != 1.0f;
        float inv = getFloat(p, 9, 0.0f);
        if (inv < 0) inv = 0; if (inv > 1) inv = 1;
        int levels = getInt(p, 10, 0);          // < 2 = off

        for (uint32_t i = 0; i < n; i++) {
            CRGB c = in1[i];
            if (doHue) {
                CHSV hsv = rgb2hsv_approximate(c);
                hsv.h = (uint8_t)(hsv.h + hShift);
                c = hsv;
            }
            if (sat != 1.0f) {
                float l = 0.299f * c.r + 0.587f * c.g + 0.114f * c.b;
                float r = l + (c.r - l) * sat, g2 = l + (c.g - l) * sat, b = l + (c.b - l) * sat;
                c = CRGB((uint8_t)(r < 0 ? 0 : r > 255 ? 255 : r), (uint8_t)(g2 < 0 ? 0 : g2 > 255 ? 255 : g2),
                         (uint8_t)(b < 0 ? 0 : b > 255 ? 255 : b));
            }
            if (doLut) c = CRGB(_lut[0][c.r], _lut[1][c.g], _lut[2][c.b]);
            if (inv > 0.0f) c = CRGB(lerp8(c.r, 255 - c.r, inv), lerp8(c.g, 255 - c.g, inv), lerp8(c.b, 255 - c.b, inv));
            if (levels >= 2) c = CRGB(quant(c.r, levels), quant(c.g, levels), quant(c.b, levels));
            out[i] = c;
        }
    }
    const char* getName() const override { return "coloradjust"; }
    const char* getDisplayName() const override { return "Color Adjust"; }
    std::vector<ParameterInfo> getParameterInfo() const override {
        return {
            ParameterInfo("brightness", "Brightness", ParameterInfo::FLOAT, 0.0f, -1.0f, 1.0f),
            ParameterInfo("contrast", "Contrast", ParameterInfo::FLOAT, 1.0f, 0.0f, 4.0f),
            ParameterInfo("saturation", "Saturation", ParameterInfo::FLOAT, 1.0f, 0.0f, 3.0f),
            ParameterInfo("gamma", "Gamma", ParameterInfo::FLOAT, 1.0f, 0.2f, 4.0f),
            ParameterInfo("red", "Red gain", ParameterInfo::FLOAT, 1.0f, 0.0f, 2.0f),
            ParameterInfo("green", "Green gain", ParameterInfo::FLOAT, 1.0f, 0.0f, 2.0f),
            ParameterInfo("blue", "Blue gain", ParameterInfo::FLOAT, 1.0f, 0.0f, 2.0f),
            ParameterInfo("hue", "Hue shift", ParameterInfo::INT, 0, 0, 255),
            ParameterInfo("hue_speed", "Hue speed (steps/sec)", ParameterInfo::FLOAT, 0.0f, 0.0f, 255.0f),
            ParameterInfo("invert", "Invert", ParameterInfo::FLOAT, 0.0f, 0.0f, 1.0f),
            ParameterInfo("posterize", "Posterize levels (0 = off)", ParameterInfo::INT, 0, 0, 16)
        };
    }
};
REGISTER_OPERATOR(ColorAdjustOperator);
