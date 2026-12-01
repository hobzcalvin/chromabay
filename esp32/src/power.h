#pragma once
// Battery monitoring and the status light, for battery-powered boards like the ChromaBay
// controller (battery through a 1M/1M divider on GPIO10, the charger's /PG "USB power good" on
// GPIO12, a green status LED on GPIO41).
//
// Battery: the ADC reading times the divider ratio, smoothed, turned into a percentage with a
// typical single-cell LiPo discharge curve. On USB the reading is the charger's voltage, not
// the cell's resting one, so the percentage is only meaningful on battery; "charging" vs
// "charged" is a guess from the voltage while on USB (the charge LED itself is hardware).
// Saver: on battery, LED brightness is scaled down below `lowPct` and cut at `offPct`, to save
// the cell (and the boost converter's input current, which rises as the cell sags).
//
// Status light: dark normally. It answers what you do, briefly: a blink per button click,
// a soft pulse when the pattern changes, a short flicker when the app sends a command, a
// double blink every few seconds on low battery, and a flash at power-on. Each of those can be
// switched off (`mask`); "identify" blinks it for a few seconds so you can find a device.
#include <Arduino.h>
#include <Preferences.h>

namespace Power {

enum LedEvent : uint8_t {
    EV_BUTTON = 1, EV_PATTERN = 2, EV_COMMAND = 4, EV_LOWBAT = 8, EV_BOOT = 16, EV_TAP = 32,
};
static const uint8_t EV_DEFAULT = EV_BUTTON | EV_PATTERN | EV_COMMAND | EV_LOWBAT | EV_BOOT;

struct Settings {
    int8_t   batPin = -1;        // ADC pin with the battery divider; -1 = no battery monitor
    uint16_t divMilli = 2000;    // divider ratio x1000 (1M/1M = 2.000)
    int16_t  calMv = 0;          // added to the battery voltage (calibration), mV
    int8_t   pgPin = -1;         // charger "power good" (low = USB present); -1 = none
    uint8_t  lowPct = 15;        // saver starts dimming below this (on battery)
    uint8_t  offPct = 3;         // saver turns the LEDs off at or below this
    bool     saver = true;
    int8_t   ledPin = -1;        // status LED (active high); -1 = none
    uint8_t  ledMask = EV_DEFAULT;
    uint8_t  ledBright = 255;    // PWM level for a full blink
    uint16_t maxMa = 0;          // current limiter (WLED's ABL): LED supply budget in mA; 0 = off
    uint8_t  ledMa = 55;         // one LED's draw at full white, mA (WLED's default for WS2812)
    uint16_t resMilli = 0;       // battery internal resistance + wiring, mOhm; 0 = measure it (auto)
    int8_t   statPin = -1;       // charger status (open drain, low = charging, blinking = fault:
                                 // BQ2560x STAT, TP4056 CHRG, ...); -1 = none (guess from voltage)
};

static const char* NS = "cbay_pw";

inline bool hasSaved() {
    Preferences p;
    if (!p.begin(NS, true)) return false;
    bool has = p.isKey("bpin");
    p.end();
    return has;
}

inline Settings load(const Settings& defaults) {
    Settings s = defaults;
    Preferences p;
    if (!p.begin(NS, true)) return s;
    if (!p.isKey("bpin")) { p.end(); return s; }
    s.batPin = p.getChar("bpin", s.batPin);
    s.divMilli = p.getUShort("bdiv", s.divMilli);
    s.calMv = p.getShort("bcal", s.calMv);
    s.pgPin = p.getChar("pg", s.pgPin);
    s.statPin = p.getChar("stpin", s.statPin);
    s.lowPct = p.getUChar("blow", s.lowPct);
    s.offPct = p.getUChar("boff", s.offPct);
    s.saver = p.getBool("bsave", s.saver);
    s.ledPin = p.getChar("sled", s.ledPin);
    s.ledMask = p.getUChar("sledm", s.ledMask);
    s.ledBright = p.getUChar("sledb", s.ledBright);
    s.maxMa = p.getUShort("maxma", s.maxMa);
    s.ledMa = p.getUChar("ledma", s.ledMa);
    s.resMilli = p.getUShort("bres", s.resMilli);
    p.end();
    return s;
}

// The resistance measured from load steps (auto mode), kept across boots. 0 = not yet measured.
inline uint16_t loadLearnedRes() {
    Preferences p;
    if (!p.begin(NS, true)) return 0;
    uint16_t v = p.getUShort("breslrn", 0);
    p.end();
    return v;
}
inline void saveLearnedRes(uint16_t mOhm) {
    Preferences p;
    if (!p.begin(NS, false)) return;
    p.putUShort("breslrn", mOhm);
    p.end();
}

inline void save(const Settings& s) {
    Preferences p;
    if (!p.begin(NS, false)) return;
    p.putChar("bpin", s.batPin); p.putUShort("bdiv", s.divMilli); p.putShort("bcal", s.calMv);
    p.putChar("pg", s.pgPin); p.putChar("stpin", s.statPin); p.putUChar("blow", s.lowPct); p.putUChar("boff", s.offPct);
    p.putBool("bsave", s.saver);
    p.putChar("sled", s.ledPin); p.putUChar("sledm", s.ledMask); p.putUChar("sledb", s.ledBright);
    p.putUShort("maxma", s.maxMa); p.putUChar("ledma", s.ledMa); p.putUShort("bres", s.resMilli);
    p.end();
}

// ---- battery ------------------------------------------------------------------------------

// Single-cell LiPo, resting voltage → % (a common table; good to ~10% at light load).
inline float percentFromVolts(float v) {
    static const float V[] = { 3.27f, 3.61f, 3.69f, 3.71f, 3.73f, 3.75f, 3.77f, 3.79f, 3.80f, 3.82f, 3.84f,
                               3.85f, 3.87f, 3.91f, 3.95f, 3.98f, 4.02f, 4.08f, 4.11f, 4.15f, 4.20f };
    const int n = sizeof(V) / sizeof(V[0]);
    if (v <= V[0]) return 0.0f;
    if (v >= V[n - 1]) return 100.0f;
    for (int i = 1; i < n; i++) {
        if (v < V[i]) return 5.0f * ((float)(i - 1) + (v - V[i - 1]) / (V[i] - V[i - 1]));
    }
    return 100.0f;
}

inline Settings g;
inline float g_volts = 0.0f;      // smoothed battery voltage, load-compensated (0 = not measured)
inline float g_vraw = 0.0f;       // smoothed battery voltage as measured (under load)
inline float g_ledNowMa = 0.0f;   // the LEDs' estimated draw right now, mA at 5 V (main.cpp keeps it)
// Battery resistance, learned from load steps (auto mode): the voltage change over the change in
// estimated cell current whenever the load jumps (power-on, pattern / brightness changes, the
// saver dimming). Against the board's own current ESTIMATE, so any error in that estimate (other
// LED types, other efficiency) is absorbed into it, and the compensation stays right.
inline float g_resLearned = 0.0f;  // ohm, 0 = not measured yet
inline uint8_t g_resSamples = 0;   // load steps measured this boot
inline float g_prevV = 0.0f, g_prevI = 0.0f;
inline uint32_t g_resSavedAt = 0;
inline uint16_t g_resSavedMilli = 0;
constexpr float RES_DEFAULT = 0.10f;   // until measured: typical for a small cell + wiring

/** The resistance in use for compensation (ohm). */
inline float resistance() {
    if (g.resMilli > 0) return (float)g.resMilli / 1000.0f;
    return g_resLearned > 0.0f ? g_resLearned : RES_DEFAULT;
}
inline float g_pct = -1.0f;       // -1 = unknown
inline int8_t g_usb = -1;         // 1 = USB power present, 0 = on battery, -1 = unknown (no /PG pin)
inline bool g_saverOff = false;   // the saver has turned the LEDs off
inline uint8_t g_emptyReads = 0;   // consecutive readings at or below offPct
inline uint8_t g_cap = 255;       // output cap from the saver: only the fade-out at cutoff (255 = none)
// Low-battery dimming lowers the real brightness setting (main.cpp), so the app's slider shows it
// and the user can simply turn it back up. g_dimFrac is the fraction of the user's brightness the
// saver wants (1 = no dimming); g_dimFrom is the user's brightness before it started (0 = not
// dimming); g_dimOverride = the user changed brightness while dimmed, hands off until USB returns.
inline float g_dimFrac = 1.0f;
inline uint8_t g_dimFrom = 0;
inline bool g_dimOverride = false;
// Charger status from its pin: -1 = no pin, 0 = not charging (done, or no input), 1 = charging,
// 2 = fault.
inline int8_t g_chg = -1;
inline uint32_t g_offAtMs = 0;    // when the saver cut the LEDs (for the fade-out)
static constexpr uint32_t FADE_OUT_MS = 2500;
inline uint32_t g_lastRead = 0;
inline bool g_haveBattery = true; // false when the reading says nothing is connected
// "Charged" = at the charger's 4.2 V and no longer rising (the CV phase tapering off). A plain
// voltage threshold flips too early: under charge current the cell reads ~0.05 V above its rest.
inline float g_chgRefV = 0.0f;    // voltage at the start of the current 3-minute window
inline uint32_t g_chgRefT = 0;
inline bool g_charged = false;

inline const char* stateText() {
    if (g.batPin < 0) return "no battery monitor";
    if (g_volts <= 0.0f) return "measuring";
    if (!g_haveBattery) return g_usb == 1 ? "no battery (on USB)" : "no battery";
    if (g_usb == 1 && g_chg == 2) return "on USB, charger fault";
    if (g_usb == 1 && g_chg >= 0) return g_chg == 1 ? "on USB, charging" : "on USB, charged";
    if (g_usb == 1) return g_charged ? "on USB, charged" : "on USB, charging";
    if (g_usb != 0 && g_chg == 1) return "charging";
    if (g_saverOff) return "on battery, LEDs off to save it";
    if (g_dimFrom) return "on battery, low: dimmed";
    if (g_dimOverride) return "on battery, low (dimming overridden)";
    return g_usb == 0 ? "on battery" : "battery";
}

inline void begin(const Settings& s) {
    g = s;
    g_volts = 0.0f; g_vraw = 0.0f; g_pct = -1.0f; g_usb = -1; g_saverOff = false; g_emptyReads = 0; g_cap = 255; g_lastRead = 0;
    g_dimFrac = 1.0f;
    g_prevV = 0.0f; g_resSamples = 0;
    if (g_resLearned <= 0.0f) { g_resSavedMilli = loadLearnedRes(); g_resLearned = g_resSavedMilli / 1000.0f; }
    if (g.batPin >= 0) {
        analogSetPinAttenuation(g.batPin, ADC_11db);
        pinMode(g.batPin, INPUT);
    }
    if (g.pgPin >= 0) pinMode(g.pgPin, INPUT); // the board pulls it up; the charger pulls it low
    if (g.statPin >= 0) pinMode(g.statPin, INPUT_PULLUP); // open drain; the LED's own path may pull it too
}

// Charger status pin: sampled every loop and judged over 3 s: chargers report a fault by
// blinking it (~1 Hz).
inline void statSample() {
    if (g.statPin < 0) { g_chg = -1; return; }
    static uint32_t winStart = 0; static uint8_t edges = 0, lowSeen = 0, highSeen = 0; static int last = -1;
    const uint32_t now = millis();
    const int lv = digitalRead(g.statPin);
    if (last >= 0 && lv != last) edges++;
    last = lv;
    if (lv == LOW) lowSeen = 1; else highSeen = 1;
    if (!winStart) winStart = now;
    if (now - winStart >= 3000) {
        g_chg = edges >= 3 ? 2 : (lowSeen && !highSeen ? 1 : (highSeen && !lowSeen ? 0 : g_chg));
        winStart = now; edges = 0; lowSeen = highSeen = 0;
    }
}

// Read and update the brightness cap. Call from the loop; it reads at most every 500 ms.
inline void update() {
    const uint32_t now = millis();
    if (g_lastRead && now - g_lastRead < 500) return;
    g_lastRead = now;
    if (g.pgPin >= 0) g_usb = digitalRead(g.pgPin) == LOW ? 1 : 0;
    if (g_usb != 1) { g_charged = false; g_chgRefT = 0; }
    if (g.batPin < 0) { g_cap = 255; g_saverOff = false; g_dimFrac = 1.0f; return; }
    uint32_t mv = 0;
    for (int i = 0; i < 16; i++) mv += analogReadMilliVolts(g.batPin);
    const float v = (float)mv / 16.0f * (float)g.divMilli / 1000.0f / 1000.0f + (float)g.calMv / 1000.0f;
    // A cell is 2.5-4.4 V. Much below that is no cell (the divider reads ~0 with nothing on BAT).
    g_haveBattery = v > 2.5f;
    // Load compensation: under load the cell reads lower than its charge (I x R of the cell and
    // wiring; a small cell at ~1 A sags ~0.1 V), and the percentage table is for a cell at rest.
    // Cell current = the LEDs through the boost (~88% efficient) + the ESP32 and sensors (~0.3 W).
    // Only on battery: on USB the charger, not the LEDs, sets the battery's voltage.
    float vc = v;
    if (g_usb == 0 && v > 2.5f) {
        const float watts = 5.1f * (g_ledNowMa / 1000.0f) / 0.88f + 0.30f;
        const float amps = watts / v;
        // Learn the resistance from a load step between this reading and the last (500 ms apart).
        if (g_prevV > 2.5f) {
            const float dI = amps - g_prevI, dV = g_prevV - v;
            if (fabsf(dI) >= 0.30f) {   // smaller steps are within the ADC's noise
                const float r = dV / dI;
                if (r > 0.01f && r < 1.0f) {
                    g_resLearned = g_resLearned > 0.0f ? g_resLearned + (r - g_resLearned) * 0.25f : r;
                    if (g_resSamples < 255) g_resSamples++;
                }
            }
        }
        g_prevV = v; g_prevI = amps;
        vc = v + amps * resistance();
    } else {
        g_prevV = 0.0f;
    }
    // Keep the learned value across boots (at most every 10 min, and only when it moved > 10%).
    if (g_resLearned > 0.0f) {
        const uint16_t mo = (uint16_t)lroundf(g_resLearned * 1000.0f);
        if ((!g_resSavedMilli || abs((int)mo - (int)g_resSavedMilli) * 10 > (int)g_resSavedMilli) &&
            (!g_resSavedAt || millis() - g_resSavedAt > 600000)) {
            saveLearnedRes(mo); g_resSavedMilli = mo; g_resSavedAt = millis() | 1;
        }
    }
    // First reading as-is; after that always smoothed (~5 s). No jumping to a reading that differs
    // a lot: one glitch would otherwise read as an empty battery, and the saver latches off.
    if (g_volts <= 0.0f) { g_volts = vc; g_vraw = v; }
    else { g_volts += (vc - g_volts) * 0.1f; g_vraw += (v - g_vraw) * 0.1f; }
    g_pct = g_haveBattery ? percentFromVolts(g_volts) : -1.0f;
    if (g_usb == 1 && g_haveBattery) {
        if (!g_chgRefT) { g_chgRefT = now; g_chgRefV = g_volts; }
        else if (now - g_chgRefT >= 180000) {
            // Near 4.2 V and up less than 5 mV in 3 minutes: done (or close enough to say so).
            if (g_volts >= 4.18f && g_volts - g_chgRefV < 0.005f) g_charged = true;
            g_chgRefT = now; g_chgRefV = g_volts;
        }
        if (g_volts < 4.10f) g_charged = false;   // drawn down on USB, or a new charge cycle
    }

    // Saver: only when we KNOW we're on battery (the charger's /PG says no USB). Without that pin a
    // low reading could just as well be a USB-powered board with a misconfigured battery pin, and
    // turning its LEDs off "to save the battery" would be exactly wrong.
    const bool onBattery = g_haveBattery && g_usb == 0;
    if (!g.saver || !onBattery) { g_cap = 255; g_saverOff = false; g_dimFrac = 1.0f; return; }
    // Once the LEDs are cut, they stay cut until USB power returns: with the load gone the cell
    // bounces back up 0.1 V or more, and coming back on would only flatten it further.
    // ...and only after it has read empty continuously for ~3 s (6 readings), never on one.
    // Empty by the (compensated) percentage, or, whatever the estimate says, the cell itself
    // sagging under 3.3 V: the compensation can only ever make the gauge read higher, so this
    // floor keeps a wrong resistance setting from running the cell flat.
    const bool empty = g_pct <= (float)g.offPct || g_vraw < 3.30f;
    g_emptyReads = empty ? g_emptyReads + 1 : 0;
    if (!g_saverOff && g_emptyReads >= 6) { g_saverOff = true; g_offAtMs = now; }
    if (g_saverOff) return;   // the cap fades to 0 (fadeCap), then the relay drops
    if (g_pct < (float)g.lowPct && g.lowPct > g.offPct) {
        // Linear from full at lowPct down to a quarter at offPct + 2, then, in the last two
        // percent, almost nothing: the LEDs are about to go out, and that should be obvious.
        // (Two, because the cell's knee makes the last few percent go quickly: on a bench run
        // 5% -> 3% took about two and a half minutes.)
        if (g_pct <= (float)g.offPct + 2.0f) { g_dimFrac = 0.06f; return; }
        if (g.lowPct <= g.offPct + 2) { g_dimFrac = 1.0f; return; }
        const float t = (g_pct - (float)g.offPct - 2.0f) / (float)(g.lowPct - g.offPct - 2);
        g_dimFrac = 0.25f + 0.75f * (t < 0 ? 0 : (t > 1 ? 1 : t));
    } else {
        g_dimFrac = 1.0f;
    }
}

/** The output cap right now: 255, or the fade to 0 once the saver has cut the LEDs. */
inline uint8_t fadeCap(uint32_t now) {
    if (!g_saverOff) return 255;
    const uint32_t dt = now - g_offAtMs;
    return dt >= FADE_OUT_MS ? 0 : (uint8_t)(255 - 255 * dt / FADE_OUT_MS);
}

// ---- current limiter ------------------------------------------------------------------------
inline uint8_t g_ablCap = 255;    // brightness cap from the current limiter (this frame)
inline uint16_t g_estMa = 0;      // estimated LED current after limiting, mA

/**
 * The cap that keeps the estimated current under maxMa for a frame whose pixels add up to
 * `rgbSum` (R+G+B, before brightness) over `leds` LEDs at brightness `bright`. Dark LEDs still
 * draw ~1 mA each (WS2812), which is counted but can't be limited.
 */
inline uint8_t limitFor(uint32_t rgbSum, uint32_t leds, uint8_t bright) {
    const float idle = (float)leds;
    const float atFull = (float)g.ledMa * (float)rgbSum / 765.0f;   // mA at brightness 255
    const float est = idle + atFull * (float)bright / 255.0f;
    if (g.maxMa == 0 || leds == 0) { g_estMa = 0; g_ledNowMa = est; return 255; }
    if (est <= (float)g.maxMa || atFull <= 0.0f || bright == 0) { g_estMa = (uint16_t)fminf(est, 65535.0f); g_ledNowMa = est; return 255; }
    float allowed = ((float)g.maxMa - idle) / atFull * 255.0f;        // brightness that fits
    if (allowed < 1.0f) allowed = 1.0f;
    g_estMa = g.maxMa;
    g_ledNowMa = (float)g.maxMa;
    float cap = allowed * 255.0f / (float)bright;
    return (uint8_t)(cap >= 255.0f ? 255.0f : cap);
}

// The saver has cut the LEDs and we're still on battery: deep-sleep soon, while the cell still
// has some reserve (main.cpp does it). Needs the "power good" pin, so plugging in can wake it.
inline uint32_t g_criticalSince = 0;
inline bool wantsDeepSleep() {
    const bool critical = g.batPin >= 0 && g.pgPin >= 0 && g.saver && g_haveBattery && g_usb == 0 && g_saverOff;
    if (!critical) { g_criticalSince = 0; return false; }
    if (!g_criticalSince) g_criticalSince = millis() | 1;
    return millis() - g_criticalSince > 10000;
}

/** At power-on: the battery is already empty (resting voltage), so don't start at all. */
inline bool emptyAtBoot() {
    return g.batPin >= 0 && g.pgPin >= 0 && g.saver && g_haveBattery && g_usb == 0 && g_pct >= 0.0f &&
           g_pct <= (float)g.offPct + 2.0f;
}

inline bool lowBattery() {
    const bool onBattery = g_haveBattery && g_pct >= 0 && g_usb == 0;
    return g.batPin >= 0 && onBattery && g_pct < (float)g.lowPct;
}

// ---- status LED ---------------------------------------------------------------------------

struct Step { uint8_t level; uint16_t ms; };
inline Step g_seq[12];
inline uint8_t g_seqLen = 0, g_seqPos = 0;
inline uint32_t g_stepAt = 0;
inline int g_ledLevel = -1;
inline volatile uint32_t g_cmdBlipReq = 0;      // set from the BLE task: millis() of the last command
inline uint32_t g_lastCmdBlip = 0;
inline uint32_t g_nextLowBlink = 0;
inline uint32_t g_identifyUntil = 0;

inline void ledWrite(int level) {
    if (g.ledPin < 0 || level == g_ledLevel) return;
    analogWrite(g.ledPin, level);
    g_ledLevel = level;
}

inline void ledBegin() {
    g_seqLen = 0; g_ledLevel = -1;
    if (g.ledPin >= 0) { pinMode(g.ledPin, OUTPUT); ledWrite(0); }
}

/** Release the old status LED pin (call before changing settings). */
inline void ledEnd() {
    if (g.ledPin >= 0) { analogWrite(g.ledPin, 0); pinMode(g.ledPin, INPUT); }
    g_ledLevel = -1; g_seqLen = 0;
}

inline void play(std::initializer_list<Step> steps, bool interrupt = true) {
    if (g.ledPin < 0) return;
    if (!interrupt && g_seqPos < g_seqLen) return;
    g_seqLen = 0;
    for (const Step& s : steps) if (g_seqLen < 12) g_seq[g_seqLen++] = s;
    g_seqPos = 0; g_stepAt = millis();
    if (g_seqLen) ledWrite((g_seq[0].level * g.ledBright) / 255);
}

inline void blinks(int n, uint16_t on = 70, uint16_t off = 110) {
    Step s[12]; int k = 0;
    for (int i = 0; i < n && k < 11; i++) { s[k++] = { 255, on }; s[k++] = { 0, off }; }
    g_seqLen = 0;
    for (int i = 0; i < k; i++) g_seq[g_seqLen++] = s[i];
    g_seqPos = 0; g_stepAt = millis();
    if (g_seqLen) ledWrite((g_seq[0].level * g.ledBright) / 255);
}

inline void event(LedEvent ev, int count = 1) {
    if (g.ledPin < 0 || !(g.ledMask & ev)) return;
    switch (ev) {
        case EV_BUTTON: case EV_TAP: blinks(count); break;
        case EV_PATTERN: play({ { 60, 40 }, { 140, 40 }, { 255, 60 }, { 140, 40 }, { 60, 40 }, { 0, 10 } }, false); break;
        case EV_BOOT: play({ { 255, 250 }, { 0, 10 } }); break;
        default: break;
    }
}

/** From any task: the app sent a command. Shown as a short, dim flicker (rate-limited). */
inline void noteCommand() { g_cmdBlipReq = millis() | 1; }

inline void identify(uint32_t ms = 4000) { g_identifyUntil = millis() + ms; }

inline void ledUpdate() {
    if (g.ledPin < 0) return;
    const uint32_t now = millis();
    if (g_identifyUntil && (int32_t)(g_identifyUntil - now) > 0) {
        ledWrite(((now / 120) & 1) ? g.ledBright : 0);
        return;
    }
    if (g_identifyUntil) { g_identifyUntil = 0; ledWrite(0); }
    if (g_seqPos < g_seqLen) {
        if (now - g_stepAt >= g_seq[g_seqPos].ms) {
            g_stepAt = now;
            if (++g_seqPos < g_seqLen) ledWrite((g_seq[g_seqPos].level * g.ledBright) / 255);
            else ledWrite(0);
        }
        return;
    }
    const uint32_t req = g_cmdBlipReq;
    if (req && (g.ledMask & EV_COMMAND) && now - g_lastCmdBlip > 150) {
        g_cmdBlipReq = 0;
        g_lastCmdBlip = now;
        play({ { 90, 25 }, { 0, 10 } });
        return;
    }
    g_cmdBlipReq = 0;
    if ((g.ledMask & EV_LOWBAT) && lowBattery()) {
        if ((int32_t)(now - g_nextLowBlink) >= 0) {
            g_nextLowBlink = now + 5000;
            blinks(2, 60, 140);
        }
    }
}

inline bool usesPin(int pin) {
    return pin >= 0 && (pin == g.batPin || pin == g.pgPin || pin == g.ledPin || pin == g.statPin);
}

} // namespace Power
