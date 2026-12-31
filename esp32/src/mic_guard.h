#pragma once
// Was the microphone to blame for the last crash?
//
// A mic whose settings crash the board would do it again on every boot, so the firmware keeps a
// word in RTC memory (it survives a crash, not a power cycle) saying how far the mic's start had
// got. Found still set after a crash, it decides what this boot does. Only a crash in the mic's
// own code turns the mic off for good: other things crash in those first seconds too (a Bluetooth
// drop during an update did, and the mic was switched off for it).
//
// No Arduino dependency: esp32/test/mic_guard_test.cpp runs it on a host.
#include <stdint.h>
#include <string.h>

namespace MicGuard {

enum Phase : uint32_t { STARTING = 1, RUNNING = 2 }; // inside AudioInput::start(); its first seconds after
enum Verdict { START, SKIP_ONCE, TURN_OFF };

static const uint32_t MAGIC = 0xA0D10C00;   // low byte: phase << 4 | crashes in a row so far
static const uint32_t MAX_CRASHES = 3;
static const uint32_t SETTLED_MS = 5000;    // running this long, it's fine: the word is cleared
static const char* const TASK = "audio";    // the capture task (audio_input.h)

inline uint32_t mark(Phase phase, uint32_t crashes) { return MAGIC | ((uint32_t)phase << 4) | (crashes & 15); }

/**
 * What to do with the mic at boot. `crashed`: this boot follows a panic or watchdog.
 * `task`: the task that crashed, "" if unknown. `crashes` gets the count to mark this start with.
 */
inline Verdict judge(uint32_t word, bool crashed, const char* task, uint32_t& crashes) {
    crashes = 0;
    const uint32_t phase = (word >> 4) & 15;
    if (!crashed || (word & 0xFFFFFF00) != MAGIC || (phase != STARTING && phase != RUNNING)) return START;
    if (phase == STARTING || strcmp(task, TASK) == 0) return TURN_OFF;
    // Something else crashed, or nothing says what. Try again; but if it keeps happening, do
    // one boot without the mic in case it is behind it after all (an interrupt, say).
    crashes = (word & 15) + 1;
    if (crashes < MAX_CRASHES) return START;
    crashes = 0;
    return SKIP_ONCE;
}

} // namespace MicGuard
