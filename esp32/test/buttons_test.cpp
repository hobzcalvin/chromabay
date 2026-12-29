// Host checks for the push buttons (esp32/src/buttons.h): gestures, brightness steps and the
// settings format. No hardware:
//
//   c++ -std=c++17 -O1 -Wall esp32/test/buttons_test.cpp -o /tmp/buttons_test && /tmp/buttons_test
//
// CI runs it as the buttons-host scenario of esp32/test/emu/run.mjs (firmware-emu.yml).
#include "../src/buttons.h"
#include <cstdio>
#include <string>
#include <vector>
using namespace Buttons;

static int failures = 0;
static void check(bool ok, const char* what, const std::string& got = "") {
    printf("%s  %s%s%s\n", ok ? "ok  " : "FAIL", what, ok ? "" : ": got ", ok ? "" : got.c_str());
    if (!ok) failures++;
}

struct Span { uint32_t from, to; }; // ms the button is held down

// Runs a script of presses, one poll per ms, and returns the events as "single@450 ..." .
static std::string play(const Button& b, std::vector<Span> downs, uint32_t end, uint16_t gap = GAP_DEFAULT, bool times = false, uint32_t t0 = 0) {
    Gesture g;
    auto levelAt = [&](uint32_t t) { for (auto& s : downs) if (t >= s.from && t < s.to) return false; return true; };
    g.reset(levelAt(0), t0);
    std::string out;
    static const char* N[] = { "", "single", "double", "long", "repeat" };
    for (uint32_t t = 0; t < end; t++) {
        Event e = g.poll(levelAt(t), t0 + t, b, gap);
        if (e == EV_NONE) continue;
        if (!out.empty()) out += " ";
        out += N[e];
        if (times) out += "@" + std::to_string(t);
    }
    return out;
}
static void expect(const char* what, const std::string& got, const std::string& want) { check(got == want, what, got + " (want " + want + ")"); }

int main() {
    Button all; all.pin = 1;                                    // the defaults: all three set
    Button one = all; one.act[DOUBLE] = one.act[LONG] = ACT_NONE;
    Button noDouble = all; noDouble.act[DOUBLE] = ACT_NONE;
    Button noLong = all; noLong.act[LONG] = ACT_NONE;

    expect("a click waits out the double-click window", play(all, { { 100, 200 } }, 2000, 300, true), "single@532");
    expect("two quick presses are one double click", play(all, { { 100, 180 }, { 300, 380 } }, 2000), "double");
    expect("a hold is a long press, and only that", play(all, { { 100, 1050 } }, 2000), "long");
    expect("holding on repeats", play(all, { { 100, 1650 } }, 2500), "long repeat repeat");
    expect("two slow presses are two clicks", play(all, { { 100, 180 }, { 700, 780 } }, 2000), "single single");
    expect("a longer window makes those a double click", play(all, { { 100, 180 }, { 700, 780 } }, 2000, 600), "double");
    expect("a second press arriving as the window ends still counts", play(all, { { 100, 200 }, { 520, 600 } }, 2000), "double");
    expect("three presses: a double click, then a click", play(all, { { 100, 180 }, { 300, 380 }, { 500, 580 } }, 2000), "double single");
    expect("holding the second press is just the double click", play(all, { { 100, 180 }, { 300, 2000 } }, 3000), "double");
    expect("no double click set: a click counts on release", play(noDouble, { { 100, 200 } }, 2000, 300, true), "single@231");
    expect("no double click set: quick presses are clicks", play(noDouble, { { 100, 180 }, { 300, 380 } }, 2000), "single single");
    expect("no double click set: a long press still works", play(noDouble, { { 100, 1050 } }, 2000), "long");
    expect("only a click set: it counts on the press", play(one, { { 100, 2000 } }, 3000, 300, true), "single@131");
    expect("no long press set: a hold is a click", play(noLong, { { 100, 2000 } }, 3000), "single");
    expect("contact bounce is one click", play(all, { { 100, 104 }, { 107, 110 }, { 113, 200 }, { 203, 206 } }, 2000), "single");
    expect("a blip shorter than the debounce is nothing", play(all, { { 100, 120 } }, 2000), "");
    expect("held since before it was set up: not a press", play(all, { { 0, 3000 } }, 5000), "");
    expect("then the next press works", play(all, { { 0, 3000 }, { 3500, 3600 } }, 5000), "single");
    expect("millis() wrapping round changes nothing", play(all, { { 100, 180 }, { 300, 380 }, { 1000, 1950 } }, 3000, 300, false, 0xFFFFFFFFu - 250), "double long");
    { // the press that wakes a sleeping device is swallowed
        Gesture g; g.reset(true, 0); bool any = false;
        for (uint32_t t = 0; t < 3000; t++) { any |= g.poll(!(t >= 100 && t < 1500), t, all, 300) != EV_NONE; if (g.pressed) g.swallow(); }
        check(!any, "a swallowed press does nothing, however long");
    }

    auto walk = [](uint8_t b, bool up, bool wrap, int n) { std::string s; for (int i = 0; i < n; i++) { b = stepBrightness(b, up, wrap); s += (i ? " " : "") + std::to_string(b); } return s; };
    expect("down / cycle", walk(255, false, true, 11), "128 64 32 16 8 4 2 1 0 255 128");
    expect("up / cycle", walk(64, true, true, 5), "128 255 0 1 2");
    expect("down stops at off", walk(3, false, false, 4), "2 1 0 0");
    expect("up stops at full", walk(100, true, false, 3), "128 255 255");
    expect("up from off", walk(0, true, false, 2), "1 2");

    Config c; c.gapMs = 450; c.count = MAX;
    for (size_t i = 0; i < MAX; i++) { c.b[i].pin = (int8_t)(48 - i); c.b[i].act[0] = i % ACT_COUNT; c.b[i].act[1] = ACT_NONE; c.b[i].act[2] = ACT_ON_OFF; }
    uint8_t buf[BYTES_MAX]; size_t n = serialize(c, buf);
    Config r;
    bool same = n == BYTES_MAX && parse(buf, n, r) && r.gapMs == 450 && r.count == MAX;
    for (size_t i = 0; same && i < MAX; i++) { same = r.b[i].pin == c.b[i].pin; for (int s = 0; s < SLOTS; s++) same = same && r.b[i].act[s] == c.b[i].act[s]; }
    check(same, "a full set of buttons survives the round trip");
    const uint8_t none[] = { 1, 44, 1 };
    check(parse(none, 3, r) && r.count == 0 && r.gapMs == 300, "no buttons is a valid setting");
    const uint8_t odd[] = { 1, 0, 0, 5, 200, 5, 7 };
    check(parse(odd, 7, r) && r.gapMs == GAP_MIN && r.b[0].act[0] == ACT_NONE && r.b[0].act[1] == 5, "unknown action does nothing; speed is clamped");
    const uint8_t cut[] = { 1, 44, 1, 5, 1 }, future[] = { 2, 44, 1 };
    r.gapMs = 777;
    check(!parse(cut, 5, r) && !parse(future, 3, r) && !parse(buf, 0, r) && r.gapMs == 777, "a cut-off or unknown format is refused and changes nothing");

    printf(failures ? "\n%d FAILED\n" : "\nall ok\n", failures);
    return failures ? 1 : 0;
}
