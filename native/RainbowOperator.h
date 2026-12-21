#pragma once

#include "BaseOperator.h"
#include <cmath>

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

// Rainbow: a scrolling hue sweep, either Linear (straight bands across the display at an
// angle) or Radial (concentric rings from a center point; was the separate Radial Rainbow
// operator, see src/lib/legacyOperators.ts). Density is how many hue cycles fit across the
// display (linear) or from the center to the farthest corner (radial); at 0 the whole display
// is one color, cycling through the hues.
class RainbowOperator : public BaseOperator {
public:
    void render(
        CRGB* /* inputBuffer1 */,
        CRGB* /* inputBuffer2 */,
        CRGB* outputBuffer,
        uint32_t width,
        uint32_t height,
        uint32_t /* timestampMs */,
        uint32_t deltaTimeMs,
        const std::vector<ParameterValue>& parameters
    ) override {
        int style = getInt(parameters, 0, 0);
        float speed = getFloat(parameters, 1, 120.0f);
        float saturation = getFloat(parameters, 2, 255.0f);

        // Integrated hue offset (smooth when speed changes; see BaseOperator::advancePhase).
        uint8_t hue_offset = (uint8_t)fmodf(advancePhase(deltaTimeMs, speed), 256.0f);

        if (style == 1) renderRadial(outputBuffer, width, height, saturation, hue_offset, parameters);
        else renderLinear(outputBuffer, width, height, saturation, hue_offset, parameters);
    }

    const char* getName() const override {
        return "rainbow";
    }

    const char* getDisplayName() const override {
        return "Rainbow";
    }

    std::vector<ParameterInfo> getParameterInfo() const override {
        return {
            ParameterInfo("style", "Style", ParameterInfo::SELECT, 0, PARAM_OPTIONS( "Linear", "Radial" )),
            ParameterInfo("speed", "Speed", ParameterInfo::FLOAT, 120.0f, 10.0f, 500.0f),
            ParameterInfo("saturation", "Saturation", ParameterInfo::FLOAT, 255.0f, 0.0f, 255.0f),
            ParameterInfo("angle", "Angle (linear)", ParameterInfo::FLOAT, 0.0f, 0.0f, 360.0f),
            ParameterInfo("center_x", "Center X (radial)", ParameterInfo::FLOAT, 0.5f, 0.0f, 1.0f),
            ParameterInfo("center_y", "Center Y (radial)", ParameterInfo::FLOAT, 0.5f, 0.0f, 1.0f),
            ParameterInfo("frequency", "Density", ParameterInfo::FLOAT, 1.0f, 0.0f, 10.0f)
        };
    }

private:
    void renderLinear(CRGB* outputBuffer, uint32_t width, uint32_t height, float saturation,
                      uint8_t hue_offset, const std::vector<ParameterValue>& parameters) {
        float angle = getFloat(parameters, 3, 0.0f);
        float density = getFloat(parameters, 6, 1.0f);
        float angle_rad = angle * M_PI / 180.0f;
        float cos_angle = cos(angle_rad);
        float sin_angle = sin(angle_rad);

        for (uint32_t y = 0; y < height; y++) {
            for (uint32_t x = 0; x < width; x++) {
                uint32_t index = y * width + x;
                // Normalized coordinates, centered around 0, rotated; hue follows rotated X.
                float centered_x = (float)x / (float)width - 0.5f;
                float centered_y = (float)y / (float)height - 0.5f;
                float rotated_x = centered_x * cos_angle - centered_y * sin_angle;
                float cycles = (rotated_x + 0.5f) * density;
                uint8_t base_hue = (uint8_t)((cycles - floorf(cycles)) * 255.0f);
                uint8_t final_hue = base_hue + hue_offset;
                CHSV hsv_color(final_hue, (uint8_t)saturation, 255);
                outputBuffer[index] = hsv_color;
            }
        }
    }

    void renderRadial(CRGB* outputBuffer, uint32_t width, uint32_t height, float saturation,
                      uint8_t hue_offset, const std::vector<ParameterValue>& parameters) {
        float center_x = getFloat(parameters, 4, 0.5f);
        float center_y = getFloat(parameters, 5, 0.5f);
        float density = getFloat(parameters, 6, 1.0f);

        // Normalize distance by the farthest corner from the center.
        float corner_distances[4] = {
            sqrt((center_x * center_x) + (center_y * center_y)), // (0,0)
            sqrt(((1.0f - center_x) * (1.0f - center_x)) + (center_y * center_y)), // (1,0)
            sqrt((center_x * center_x) + ((1.0f - center_y) * (1.0f - center_y))), // (0,1)
            sqrt(((1.0f - center_x) * (1.0f - center_x)) + ((1.0f - center_y) * (1.0f - center_y))) // (1,1)
        };
        float max_distance = 0.0f;
        for (int i = 0; i < 4; i++) {
            if (corner_distances[i] > max_distance) max_distance = corner_distances[i];
        }

        for (uint32_t y = 0; y < height; y++) {
            for (uint32_t x = 0; x < width; x++) {
                uint32_t index = y * width + x;
                float dx = (float)x / (float)width - center_x;
                float dy = (float)y / (float)height - center_y;
                float distance = sqrt(dx * dx + dy * dy);
                // Repeating rings: the fractional part of distance x density sets the hue.
                float scaled_distance = max_distance > 0.0f ? distance / max_distance * density : 0.0f;
                float hue_float = (scaled_distance - floor(scaled_distance)) * 255.0f;
                uint8_t final_hue = (uint8_t)hue_float + hue_offset;
                CHSV hsv_color(final_hue, (uint8_t)saturation, 255);
                outputBuffer[index] = hsv_color;
            }
        }
    }
};

REGISTER_OPERATOR(RainbowOperator);
