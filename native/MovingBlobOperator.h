#pragma once

#include "BaseOperator.h"
#include "OpUtil.h"
#include <cmath>
#include <cstdint>
#include <vector>

// Moving Blob operator - three soft red, green and blue blobs that drift around the display
// and add up where they overlap.
//
// Each blob is a Gaussian (brightness exp(-d^2 / 2 sigma^2)), so it has no edge: it fades out
// smoothly. Size sets sigma. Blobs move in a space twice the display's size, centred on it:
// a blob's center travels half a display past an edge, out of view, before it wraps around
// to half a display past the opposite edge and drifts back in. The Gaussian is summed over
// the copies one space to either side, so a large blob stays seamless across the wrap. A
// Gaussian is separable, so each frame costs one exp per blob per row and per column, not
// per pixel.
//
// Motion: each blob steers. Every few seconds it picks a new heading and a new pace (a
// fraction of the top speed), and its velocity eases toward that over about a second, so it
// curves gently instead of jumping between directions. Speed scales the top speed live
// (1.0 = one display length per second; 0 holds the blobs still).
//
// Motion is intentionally NOT time-synced across devices: state lives in the operator
// instance and the RNG is seeded per-instance, so each device drifts independently.
class MovingBlobOperator : public BaseOperator {
public:
    void render(
        CRGB* /* inputBuffer1 */,
        CRGB* /* inputBuffer2 */,
        CRGB* outputBuffer,
        uint32_t width,
        uint32_t height,
        uint32_t timestampMs,
        uint32_t /* deltaTimeMs */,
        const std::vector<ParameterValue>& parameters
    ) override {
        if (width == 0 || height == 0) return;

        float speed = getFloat(parameters, 0, 0.3f);           // 0..1
        float blob_size[3] = {                                  // 0..1 each
            getFloat(parameters, 1, 0.3f),
            getFloat(parameters, 2, 0.3f),
            getFloat(parameters, 3, 0.3f)
        };

        const float fw = (float)width;
        const float fh = (float)height;
        const float maxDim = fw > fh ? fw : fh;

        // Lazy one-time init: seed the RNG with per-instance entropy so two devices running
        // the same pattern diverge, and scatter the blobs so they don't start stacked up.
        if (!initialized_) {
            rng_ = (uint32_t)((uintptr_t)this) ^ (timestampMs * 2654435761u) ^ 0x9e3779b9u;
            if (rng_ == 0) rng_ = 0xDEADBEEFu;
            for (int c = 0; c < 3; c++) {
                xPos_[c] = randUnit() * fw; // start in view
                yPos_[c] = randUnit() * fh;
                pickHeading(c);
                vx_[c] = tx_[c];
                vy_[c] = ty_[c];
            }
            initialized_ = true;
        }

        // Frame time from the timestamp (don't trust deltaTimeMs), clamped so a stall
        // doesn't teleport a blob.
        uint32_t dtMs = 16u;
        if (haveLastTs_ && timestampMs >= lastTs_) dtMs = timestampMs - lastTs_;
        lastTs_ = timestampMs;
        haveLastTs_ = true;
        if (dtMs > 100u) dtMs = 100u;
        const float dt = (float)dtMs * 0.001f;

        // --- Move the blobs ---
        const float topSpeed = speed * maxDim;                  // pixels per second
        const float ease = 1.0f - expf(-dt / STEER_SECONDS);
        for (int c = 0; c < 3; c++) {
            holdLeft_[c] -= dt;
            if (holdLeft_[c] <= 0.0f) pickHeading(c);
            vx_[c] += (tx_[c] - vx_[c]) * ease;
            vy_[c] += (ty_[c] - vy_[c]) * ease;
            xPos_[c] = wrapAround(xPos_[c] + vx_[c] * topSpeed * dt, fw);
            yPos_[c] = wrapAround(yPos_[c] + vy_[c] * topSpeed * dt, fh);
        }

        // --- Render: per-blob Gaussian profiles along x and along y, multiplied ---
        if ((gx_.size() != 3 * width && !OpUtil::tryAssign(gx_, 3 * (size_t)width, 0.0f)) ||
            (gy_.size() != 3 * height && !OpUtil::tryAssign(gy_, 3 * (size_t)height, 0.0f))) {
            OpUtil::fillBlack(outputBuffer, width * height); // no memory: dark
            return;
        }
        bool on[3];
        for (int c = 0; c < 3; c++) {
            float sigma = blob_size[c] * SIGMA_PER_SIZE * maxDim;
            on[c] = sigma > 0.01f;
            if (!on[c]) continue;
            float k = -0.5f / (sigma * sigma);
            profile(&gx_[c * width], width, xPos_[c], k);
            profile(&gy_[c * height], height, yPos_[c], k);
        }
        for (uint32_t y = 0; y < height; y++) {
            for (uint32_t x = 0; x < width; x++) {
                uint8_t rgb[3] = { 0, 0, 0 };
                for (int c = 0; c < 3; c++) {
                    if (!on[c]) continue;
                    float v = gx_[c * width + x] * gy_[c * height + y] * 255.0f + 0.5f;
                    rgb[c] = v >= 255.0f ? 255 : (uint8_t)v;
                }
                outputBuffer[y * width + x] = CRGB(rgb[0], rgb[1], rgb[2]);
            }
        }
    }

    const char* getName() const override {
        return "movingblob";
    }

    const char* getDisplayName() const override {
        return "Moving Blobs";
    }

    std::vector<ParameterInfo> getParameterInfo() const override {
        return {
            ParameterInfo("speed", "Speed", ParameterInfo::FLOAT, 0.3f, 0.0f, 1.0f),
            ParameterInfo("red_size", "Red Blob Size", ParameterInfo::FLOAT, 0.3f, 0.0f, 1.0f),
            ParameterInfo("green_size", "Green Blob Size", ParameterInfo::FLOAT, 0.3f, 0.0f, 1.0f),
            ParameterInfo("blue_size", "Blue Blob Size", ParameterInfo::FLOAT, 0.3f, 0.0f, 1.0f)
        };
    }

private:
    // Sigma as a fraction of the display's larger side, at size 1.0. Size 0.3 gives a blob
    // whose glow reaches about a third of the display.
    static constexpr float SIGMA_PER_SIZE = 0.5f;
    // How long a blob takes to swing most of the way onto a new heading.
    static constexpr float STEER_SECONDS = 1.2f;
    // The space blobs move in, as a multiple of the display along each axis (centred on it).
    static constexpr float WORLD_SCALE = 2.0f;

    // exp(k * d^2) at each pixel of an axis of length n, summed over the blob at center and
    // its copies one space (twice the axis) to either side (the wrap).
    static void profile(float* out, uint32_t n, float center, float k) {
        const float span = WORLD_SCALE * (float)n;
        for (uint32_t i = 0; i < n; i++) {
            float d = (float)i - center;
            float a = d - span, b = d + span;
            out[i] = expf(k * d * d) + expf(k * a * a) + expf(k * b * b);
        }
    }

    // A position on an axis of length n, wrapped into the space [-n/2, 3n/2).
    static inline float wrapAround(float v, float n) {
        const float margin = 0.5f * (WORLD_SCALE - 1.0f) * n;
        const float span = WORLD_SCALE * n;
        v = fmodf(v + margin, span);
        if (v < 0.0f) v += span;
        return v - margin;
    }

    // A new heading and pace for blob c, held for 2 to 5 seconds.
    void pickHeading(int c) {
        float angle = randUnit() * 6.2831853f;
        float pace = 0.4f + 0.6f * randUnit();
        tx_[c] = cosf(angle) * pace;
        ty_[c] = sinf(angle) * pace;
        holdLeft_[c] = 2.0f + 3.0f * randUnit();
    }

    // Per-instance xorshift32 PRNG (independent per blob set -> devices diverge).
    inline uint32_t nextRand() {
        uint32_t x = rng_;
        x ^= x << 13; x ^= x >> 17; x ^= x << 5;
        rng_ = x;
        return x;
    }
    // Uniform in [0, 1).
    inline float randUnit() { return (float)(nextRand() >> 8) * (1.0f / 16777216.0f); }

    bool initialized_ = false;
    bool haveLastTs_ = false;
    uint32_t lastTs_ = 0;
    uint32_t rng_ = 0;
    float xPos_[3] = {0, 0, 0};
    float yPos_[3] = {0, 0, 0};
    float vx_[3] = {0, 0, 0};      // velocity, as a fraction of the top speed
    float vy_[3] = {0, 0, 0};
    float tx_[3] = {0, 0, 0};      // the velocity it is steering toward
    float ty_[3] = {0, 0, 0};
    float holdLeft_[3] = {0, 0, 0}; // seconds until the next new heading
    std::vector<float> gx_, gy_;
};

REGISTER_OPERATOR(MovingBlobOperator);
