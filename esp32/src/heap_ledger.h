#pragma once
// Where the heap goes at boot: free heap after each setup() stage, so the cost of each
// subsystem (filesystem, LED strips, the pattern and its buffers, audio, motion, BLE or WiFi)
// can be read off a real device. Printed to the console as it happens, and sent to Sentry in
// the boot log line. (Not in the diagnostics read: that is already full at BLE's 512 bytes.)
#include <Arduino.h>

namespace HeapLedger {

struct Step { const char* name; uint32_t freeBytes; };
static const uint8_t MAX_STEPS = 16;

inline Step* steps() { static Step s[MAX_STEPS]; return s; }
inline uint8_t& count() { static uint8_t n = 0; return n; }

/** Record the free heap now, under `name` (a string literal). */
inline void mark(const char* name) {
    const uint32_t f = ESP.getFreeHeap();
    uint8_t& n = count();
    const uint32_t prev = n ? steps()[n - 1].freeBytes : f;
    if (n < MAX_STEPS) steps()[n++] = { name, f };
    Serial.printf("[heap] %-9s %7u free  %+7d\n", name, (unsigned)f, (int)f - (int)prev);
}

/** `fs -1234 leds -5678 …`: what each stage took, for one log line. */
inline String deltas() {
    String s;
    for (uint8_t i = 1; i < count(); i++) {
        if (i > 1) s += ' ';
        s += steps()[i].name;
        s += ' ';
        s += String((int)steps()[i].freeBytes - (int)steps()[i - 1].freeBytes);
    }
    return s;
}

} // namespace HeapLedger
