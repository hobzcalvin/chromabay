#pragma once

#include "BaseOperator.h"
#include "text_fonts.h"
#include "WallClock.h"
#include <string>
#include <cstdio>
#include <cstring>

// Clock - renders the current wall-clock time (HH:MM, optionally :SS) using the bitmap font.
// Time comes from WallClock::get() (Unix seconds), which the host keeps current, in the local
// time zone the app reports (follows daylight saving), shifted by a whole number of hours for a
// clock of somewhere else. Shows "--:--" until synced.
//
// Size "Fit screen" picks the largest font that fits, on one line ("10:34") or stacked (hours
// over minutes, no colon), so a 16x16 panel gets two rows of small digits instead of a cut-off
// "10". Move right / down nudge the whole thing by whole pixels.
class TimeOperator : public BaseOperator {
public:
    void render(
        CRGB* /* in1 */, CRGB* /* in2 */, CRGB* outputBuffer,
        uint32_t width, uint32_t height,
        uint32_t /* timestampMs */, uint32_t /* deltaTimeMs */,
        const std::vector<ParameterValue>& parameters
    ) override {
        if (width == 0 || height == 0) return;
        int    is12h     = getInt(parameters, 0, 0);        // SELECT: 0 = 24-hour, 1 = 12-hour
        bool   showSecs  = getBool(parameters, 1, false);
        CRGB   color     = getColor(parameters, 2, CRGB(255, 255, 255));
        int    shiftH    = getInt(parameters, 3, 0);        // hours from local time
        int    size      = getInt(parameters, 4, 0);        // 0 fit, 1 small, 2 medium, 3 large
        int    layout    = getInt(parameters, 5, 0);        // 0 auto, 1 one line, 2 stacked
        int    dx        = getInt(parameters, 6, 0);
        int    dy        = getInt(parameters, 7, 0);

        for (uint32_t i = 0; i < width * height; i++) outputBuffer[i] = CRGB::Black;

        // Up to three fields: hours, minutes, seconds.
        char f[3][4];
        int nf = showSecs ? 3 : 2;
        uint32_t epoch = WallClock::get();
        if (epoch == 0) {
            // Not synced yet — show placeholder so it's obviously "waiting", not broken.
            for (int i = 0; i < 3; i++) strcpy(f[i], "--");
        } else {
            long local = (long)epoch + (long)WallClock::getTzOffsetMin() * 60 + (long)shiftH * 3600;
            local %= 86400; if (local < 0) local += 86400;
            int h = (int)(local / 3600), m = (int)((local % 3600) / 60), s = (int)(local % 60);
            if (is12h) { h %= 12; if (h == 0) h = 12; snprintf(f[0], 4, "%d", h); }
            else snprintf(f[0], 4, "%02d", h);
            snprintf(f[1], 4, "%02d", m);
            snprintf(f[2], 4, "%02d", s);
        }
        char line[12];
        snprintf(line, sizeof(line), showSecs ? "%s:%s:%s" : "%s:%s", f[0], f[1], f[2]);

        const TextFonts::BitmapFont* fonts[3] = { &TextFonts::FONT_16x32, &TextFonts::FONT_8x16, &TextFonts::FONT_5x8 };
        const int W = (int)width, H = (int)height;
        auto oneFits = [&](const TextFonts::BitmapFont* ft) { return textWidth(ft, line) <= W && ft->h <= H; };
        auto stackFits = [&](const TextFonts::BitmapFont* ft) {
            if (ft->h * nf > H) return false;
            for (int i = 0; i < nf; i++) if (textWidth(ft, f[i]) > W) return false;
            return true;
        };

        const TextFonts::BitmapFont* font = &TextFonts::FONT_5x8;
        bool stacked = false;
        if (size == 0) {
            bool found = false;
            for (const auto* ft : fonts) {
                if (layout != 2 && oneFits(ft)) { font = ft; found = true; break; }
                if (layout != 1 && stackFits(ft)) { font = ft; stacked = true; found = true; break; }
            }
            // Nothing fits: the small font, stacked if the height allows it.
            if (!found) stacked = layout == 2 || (layout == 0 && TextFonts::FONT_5x8.h * nf <= H);
        } else {
            font = fonts[3 - (size < 1 ? 1 : size > 3 ? 3 : size)];
            if (layout == 2) stacked = true;
            else if (layout == 0) stacked = !oneFits(font) && stackFits(font);
        }

        if (stacked) {
            int top = (H - font->h * nf) / 2 + dy;
            for (int i = 0; i < nf; i++) drawLine(outputBuffer, W, H, font, f[i], top + i * font->h, dx, color);
        } else {
            drawLine(outputBuffer, W, H, font, line, (H - font->h) / 2 + dy, dx, color);
        }
    }

    const char* getName() const override { return "clock"; }
    const char* getDisplayName() const override { return "Clock"; }

    std::vector<ParameterInfo> getParameterInfo() const override {
        return {
            ParameterInfo("format", "Format", ParameterInfo::SELECT, 0, std::vector<std::string>{ "24-hour", "12-hour" }),
            ParameterInfo("seconds", "Show seconds", ParameterInfo::BOOL, ParameterValue(false)),
            ParameterInfo("color", "Color", ParameterInfo::COLOR, ParameterValue(CRGB(255, 255, 255))),
            ParameterInfo("hours", "Hours from local time", ParameterInfo::INT, 0, -23, 23),
            ParameterInfo("size", "Size", ParameterInfo::SELECT, 0,
                std::vector<std::string>{ "Fit screen", "Small", "Medium", "Large" }),
            ParameterInfo("layout", "Layout", ParameterInfo::SELECT, 0,
                std::vector<std::string>{ "Auto", "One line", "Stacked" }),
            ParameterInfo("x", "Move right (px)", ParameterInfo::INT, 0, -64, 64),
            ParameterInfo("y", "Move down (px)", ParameterInfo::INT, 0, -64, 64)
        };
    }

private:
    static int advOf(const TextFonts::BitmapFont* f, unsigned char ch) {
        int g = (int)ch - TextFonts::FIRST_CHAR;
        if (g < 0 || g >= TextFonts::NUM_GLYPHS) return 0;
        return f->widths ? (int)f->widths[g] : f->w;
    }
    static int textWidth(const TextFonts::BitmapFont* f, const char* text) {
        int w = 0;
        for (const char* p = text; *p; p++) w += advOf(f, (unsigned char)*p);
        return w;
    }

    // Blit one line, centered horizontally (cropped evenly when too wide), its top at `top`.
    static void drawLine(CRGB* out, int width, int height, const TextFonts::BitmapFont* f,
                         const char* text, int top, int dx, const CRGB& color) {
        const int fw = f->w, fh = f->h, bpr = f->bytesPerRow;
        int cursor = (width - textWidth(f, text)) / 2 + dx;
        for (const char* p = text; *p; p++) {
            unsigned char ch = (unsigned char)*p;
            int g = (int)ch - TextFonts::FIRST_CHAR;
            if (g >= 0 && g < TextFonts::NUM_GLYPHS && cursor + fw > 0 && cursor < width) {
                for (int ty = 0; ty < fh; ty++) {
                    int sy = top + ty;
                    if (sy < 0 || sy >= height) continue;
                    for (int col = 0; col < fw; col++) {
                        int sx = cursor + col;
                        if (sx < 0 || sx >= width) continue;
                        uint8_t byte = f->data[(size_t)(g * fh + ty) * bpr + (col >> 3)];
                        if (byte & (0x80 >> (col & 7))) out[(size_t)sy * width + sx] = color;
                    }
                }
            }
            cursor += advOf(f, ch);
        }
    }
};

REGISTER_OPERATOR(TimeOperator);
