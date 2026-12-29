#pragma once
// Push buttons: any number (up to MAX), each on its own GPIO, each with an action for a click, a
// double click and a long press. This file is the part with no hardware in it (gesture detection
// and the settings format), so esp32/test/buttons_test.cpp can check it on a computer; main.cpp
// reads the pins and carries out the actions.
#include <cstddef>
#include <cstdint>

namespace Buttons {

// What a gesture can do. The numbers are saved on devices and sent by the app: append only.
enum Action : uint8_t {
    ACT_NONE = 0,
    ACT_BRI_DOWN_CYCLE = 1,  // one step dimmer; from off, back to full
    ACT_BRI_UP_CYCLE = 2,    // one step brighter; from full, to off
    ACT_BRI_DOWN = 3,        // one step dimmer, stops at off; as a long press, repeats while held
    ACT_BRI_UP = 4,          // one step brighter, stops at full; as a long press, repeats while held
    ACT_NEXT_PATTERN = 5,
    ACT_PREV_PATTERN = 6,
    ACT_TOGGLE_CYCLE = 7,
    ACT_ON_OFF = 8,          // off, or back on at the brightness it had
    ACT_RANDOM_PATTERN = 9,
    ACT_COUNT
};

enum Slot : uint8_t { SINGLE = 0, DOUBLE = 1, LONG = 2, SLOTS = 3 };

// 24 keeps the settings, as JSON, inside the 512 bytes a Bluetooth read can carry.
static const size_t MAX = 24;
static const uint16_t GAP_MIN = 150, GAP_MAX = 1000, GAP_DEFAULT = 300;
static const uint32_t DEBOUNCE_MS = 30;
static const uint32_t LONG_MS = 800;
static const uint32_t REPEAT_MS = 300;

struct Button {
    int8_t pin = -1;
    uint8_t act[SLOTS] = { ACT_BRI_DOWN_CYCLE, ACT_NEXT_PATTERN, ACT_TOGGLE_CYCLE };
};

struct Config {
    uint16_t gapMs = GAP_DEFAULT; // a second press within this long of the first's release: a double click
    uint8_t count = 0;
    Button b[MAX];
};

// The settings as bytes, both on the wire (BUTTONS_CONFIG write) and on flash:
//   [u8 format = 1][u16 gapMs LE] then per button [u8 pin][u8 click][u8 double][u8 long]
static const uint8_t FORMAT = 1;
static const size_t BYTES_MAX = 3 + 4 * MAX;

inline bool parse(const uint8_t* d, size_t len, Config& out) {
    if (!d || len < 3 || len > BYTES_MAX || d[0] != FORMAT || (len - 3) % 4 != 0) return false;
    Config c;
    const uint16_t gap = (uint16_t)(d[1] | (d[2] << 8));
    c.gapMs = gap < GAP_MIN ? GAP_MIN : gap > GAP_MAX ? GAP_MAX : gap;
    for (size_t i = 3; i < len; i += 4) {
        Button& b = c.b[c.count++];
        b.pin = d[i] < 128 ? (int8_t)d[i] : (int8_t)-1;
        // An action from a newer app: do nothing rather than guess.
        for (int s = 0; s < SLOTS; s++) b.act[s] = d[i + 1 + s] < ACT_COUNT ? d[i + 1 + s] : (uint8_t)ACT_NONE;
    }
    out = c;
    return true;
}

/** Writes the settings to `d` (BYTES_MAX long); returns the length. */
inline size_t serialize(const Config& c, uint8_t* d) {
    size_t n = 0;
    d[n++] = FORMAT;
    d[n++] = (uint8_t)(c.gapMs & 0xFF);
    d[n++] = (uint8_t)(c.gapMs >> 8);
    for (size_t i = 0; i < c.count; i++) {
        d[n++] = (uint8_t)c.b[i].pin;
        for (int s = 0; s < SLOTS; s++) d[n++] = c.b[i].act[s];
    }
    return n;
}

// Brightness steps: powers of 2, which look about even (linear steps barely change the top end
// and skip the low levels). A value between steps goes to the next one in that direction.
static const uint8_t RUNGS[] = { 0, 1, 2, 4, 8, 16, 32, 64, 128, 255 };
static const int RUNG_COUNT = sizeof(RUNGS);

inline uint8_t stepBrightness(uint8_t b, bool up, bool wrap) {
    if (up) {
        if (b == 255) return wrap ? 0 : 255;
        for (int i = 0; i < RUNG_COUNT; i++) if (RUNGS[i] > b) return RUNGS[i];
        return 255;
    }
    if (b == 0) return wrap ? 255 : 0;
    for (int i = RUNG_COUNT - 1; i >= 0; i--) if (RUNGS[i] < b) return RUNGS[i];
    return 0;
}

enum Event : uint8_t { EV_NONE, EV_SINGLE, EV_DOUBLE, EV_LONG, EV_REPEAT };

// One button's debouncing and gestures. Pressed = pin low. It only waits for what the button
// uses: with no double click, a click counts on release; with neither a double click nor a long
// press, on the press itself.
struct Gesture {
    bool raw = true, stable = true;   // pin level: true = high = up
    bool longFired = false;           // this press already counted as a long press
    bool pressed = false;             // poll() just saw a (debounced) press
    uint8_t clicks = 0;
    uint32_t rawAt = 0, pressAt = 0, releaseAt = 0, repeatAt = 0;

    /** Start from the pin's level now: a button held (or shorted) at that moment isn't a press. */
    void reset(bool level, uint32_t now) { *this = Gesture(); raw = stable = level; rawAt = now; }
    /** Don't count the press under way as anything. */
    void swallow() { clicks = 0; longFired = false; }

    Event poll(bool level, uint32_t now, const Button& b, uint16_t gapMs) {
        const bool hasDouble = b.act[DOUBLE] != ACT_NONE, hasLong = b.act[LONG] != ACT_NONE;
        pressed = false;
        if (level != raw) { raw = level; rawAt = now; }
        if (now - rawAt > DEBOUNCE_MS && raw != stable) {
            stable = raw;
            if (!stable) {
                pressed = true;
                longFired = false;
                pressAt = now;
                clicks++;
                if (clicks >= 2) { clicks = 0; return EV_DOUBLE; }
                if (!hasDouble && !hasLong) { clicks = 0; return EV_SINGLE; }
            } else {
                releaseAt = now;
                longFired = false;
                if (clicks == 1 && !hasDouble) { clicks = 0; return EV_SINGLE; }
            }
        }
        if (!stable && hasLong && clicks == 1 && now - pressAt >= LONG_MS) {
            clicks = 0;
            longFired = true;
            repeatAt = now;
            return EV_LONG;
        }
        if (!stable && longFired && now - repeatAt >= REPEAT_MS) { repeatAt = now; return EV_REPEAT; }
        // Released, and no second press in time. (raw: not while one is still being debounced.)
        if (clicks == 1 && stable && raw && now - releaseAt > gapMs) { clicks = 0; return EV_SINGLE; }
        return EV_NONE;
    }
};

} // namespace Buttons
