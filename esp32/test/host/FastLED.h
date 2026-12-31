#pragma once
// Just enough of FastLED for host unit tests of operators (esp32/test/motion_test.cpp, memory_test.cpp): CRGB,
// CHSV (rainbow-ish conversion), qadd8, nscale8_video and a dummy inoise8. Not the real thing;
// tests check physics and coverage, never exact colors.
#include <cstdint>
#include <cmath>

inline uint8_t qadd8(uint8_t a, uint8_t b) { unsigned s = a + b; return (uint8_t)(s > 255 ? 255 : s); }
inline uint8_t inoise8(uint32_t, uint32_t, uint32_t) { return 128; }

struct CHSV { uint8_t h, s, v; CHSV(uint8_t h_, uint8_t s_, uint8_t v_) : h(h_), s(s_), v(v_) {} };

struct CRGB {
    uint8_t r = 0, g = 0, b = 0;
    CRGB() = default;
    constexpr CRGB(uint8_t r_, uint8_t g_, uint8_t b_) : r(r_), g(g_), b(b_) {}
    CRGB(const CHSV& c) {
        float h = c.h / 255.0f * 6.0f, s = c.s / 255.0f, v = c.v / 255.0f;
        int i = (int)h % 6; float f = h - floorf(h);
        float p = v * (1 - s), q = v * (1 - s * f), t = v * (1 - s * (1 - f));
        float rr[6] = { v, q, p, p, t, v }, gg[6] = { t, v, v, q, p, p }, bb[6] = { p, p, t, v, v, q };
        r = (uint8_t)(rr[i] * 255); g = (uint8_t)(gg[i] * 255); b = (uint8_t)(bb[i] * 255);
    }
    CRGB& nscale8_video(uint8_t k) {
        auto sc = [k](uint8_t x) { return (uint8_t)(x == 0 ? 0 : ((x * k) >> 8) + (k ? 1 : 0)); };
        r = sc(r); g = sc(g); b = sc(b); return *this;
    }
    static const CRGB Black, White;
    bool operator==(const CRGB& o) const { return r == o.r && g == o.g && b == o.b; }
};
inline const CRGB CRGB::Black = CRGB(0, 0, 0);
inline const CRGB CRGB::White = CRGB(255, 255, 255);
inline uint8_t scale8(uint8_t x, uint8_t k) { return (uint8_t)((x * (k + 1)) >> 8); }
inline uint8_t scale8_video(uint8_t x, uint8_t k) { return (uint8_t)(((x * k) >> 8) + (x && k ? 1 : 0)); }
inline CHSV rgb2hsv_approximate(const CRGB& c) { // brightness only: hue isn't tested
    uint8_t v = c.r > c.g ? c.r : c.g;
    return CHSV(0, 0, v > c.b ? v : c.b);
}
