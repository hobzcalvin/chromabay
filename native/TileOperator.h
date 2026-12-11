#pragma once

#include "BaseOperator.h"
#include <math.h>

// Tile & Scroll - repeats the input across the matrix in a tilesX x tilesY grid (each tile
// shows the WHOLE input scaled to the cell), then scrolls the result horizontally or
// vertically, wrapping toroidally so the edge that goes off one side comes back on the
// other. Scrolling was the separate Scroll operator (see src/lib/legacyOperators.ts); a migrated
// Scroll node is 1 x 1 tiles, which pass the input through untouched.
//
// Tiles use float cell sizes so they stay equal even when the matrix size isn't divisible
// by the tile count (an integer-modulo version drifted into progressively narrower tiles).
// Arbitrary scroll angles can't shift a rectangular image without tearing the corners, so
// scrolling is a clean single-axis shift chosen by `vertical`. Black if no input.
class TileOperator : public BaseOperator {
    static inline int wrap(int v, int n) { v %= n; return v < 0 ? v + n : v; }

public:
    void render(
        CRGB* inputBuffer1,
        CRGB* /* inputBuffer2 */,
        CRGB* outputBuffer,
        uint32_t width,
        uint32_t height,
        uint32_t /* timestampMs */,
        uint32_t deltaTimeMs,
        const std::vector<ParameterValue>& parameters
    ) override {
        uint32_t total = width * height;
        if (!inputBuffer1) {
            for (uint32_t i = 0; i < total; i++) outputBuffer[i] = CRGB::Black;
            return;
        }
        int tilesX = getInt(parameters, 0, 2);
        int tilesY = getInt(parameters, 1, 2);
        float speed = getFloat(parameters, 2, 0.0f);    // % of span per second (negative reverses)
        bool vertical = getBool(parameters, 3, false);
        if (tilesX < 1) tilesX = 1;
        if (tilesY < 1) tilesY = 1;

        float cellW = (float)width / (float)tilesX;
        float cellH = (float)height / (float)tilesY;

        int span = vertical ? (int)height : (int)width;
        if (span < 1) span = 1;
        int shift = wrap((int)lroundf(advancePhase(deltaTimeMs, speed / 100.0f) * (float)span), span);
        int shiftX = vertical ? 0 : shift, shiftY = vertical ? shift : 0;

        int idx = 0;
        for (uint32_t y = 0; y < height; y++) {
            int py = wrap((int)y - shiftY, (int)height);    // scrolled position in the tiled image
            int sy = py;
            if (tilesY > 1) {
                float ly = fmodf((float)py, cellH);          // position within this row's cell
                sy = (int)(ly / cellH * (float)height);
                if (sy >= (int)height) sy = (int)height - 1;
            }
            for (uint32_t x = 0; x < width; x++, idx++) {
                int px = wrap((int)x - shiftX, (int)width);
                int sx = px;
                if (tilesX > 1) {
                    float lx = fmodf((float)px, cellW);
                    sx = (int)(lx / cellW * (float)width);
                    if (sx >= (int)width) sx = (int)width - 1;
                }
                outputBuffer[idx] = inputBuffer1[(uint32_t)sy * width + (uint32_t)sx];
            }
        }
    }

    const char* getName() const override { return "tile"; }
    const char* getDisplayName() const override { return "Tile & Scroll"; }

    std::vector<ParameterInfo> getParameterInfo() const override {
        return {
            ParameterInfo("tilesX", "Tiles X", ParameterInfo::INT, 2, 1, 8),
            ParameterInfo("tilesY", "Tiles Y", ParameterInfo::INT, 2, 1, 8),
            ParameterInfo("scroll", "Scroll (%/sec)", ParameterInfo::FLOAT, 0.0f, -200.0f, 200.0f),
            ParameterInfo("vertical", "Scroll vertically", ParameterInfo::BOOL, false)
        };
    }
};

REGISTER_OPERATOR(TileOperator);
