// Host check of which crashes turn the microphone off (esp32/src/mic_guard.h):
//
//   c++ -std=c++17 -Wall esp32/test/mic_guard_test.cpp -o /tmp/mic_guard_test && /tmp/mic_guard_test
//
// CI runs it as the mic-guard scenario of esp32/test/emu/run.mjs (firmware-emu.yml).
#include "../src/mic_guard.h"
#include <cstdio>

static int failures = 0;
static void check(bool ok, const char* what) {
    printf("%s  %s\n", ok ? "ok  " : "FAIL", what);
    if (!ok) failures++;
}

int main() {
    using namespace MicGuard;
    uint32_t n = 99;
    check(judge(mark(STARTING, 0), true, "loopTask", n) == TURN_OFF, "a crash while the mic starts turns it off");
    check(judge(mark(STARTING, 0), true, "", n) == TURN_OFF, "also when nothing says which task crashed");
    check(judge(mark(RUNNING, 0), true, "audio", n) == TURN_OFF, "a crash in the capture task turns it off");
    check(judge(mark(RUNNING, 0), true, "nimble_host", n) == START && n == 1, "a Bluetooth crash just after doesn't");
    check(judge(mark(RUNNING, 0), true, "loopTask", n) == START && n == 1, "nor does a pattern's");
    check(judge(mark(STARTING, 0), false, "", n) == START && n == 0, "a reset or an update isn't a crash");
    check(judge(0, true, "audio", n) == START && n == 0, "a crash long after the start isn't counted");
    check(judge(0xDEADBEEF, true, "audio", n) == START && n == 0, "power-on noise in RTC memory is ignored");
    check(judge(0xA0D10CA5, true, "audio", n) == START && n == 0, "and so is older firmware's mark");

    // The same unrelated crash over and over: one boot without the mic, then it's tried again.
    uint32_t word = mark(RUNNING, 0);
    int starts = 0;
    Verdict v;
    while ((v = judge(word, true, "loopTask", n)) == START && starts < 10) { word = mark(RUNNING, n); starts++; }
    check(v == SKIP_ONCE && starts == 2, "the third unrelated crash in a row skips the mic for one boot");

    printf(failures ? "FAILED (%d failures)\n" : "PASSED (%d failures)\n", failures);
    return failures ? 1 : 0;
}
