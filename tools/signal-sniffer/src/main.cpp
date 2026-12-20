// Signal sniffer: a spare ESP32 as a poor man's logic analyzer, for working out what
// another controller (e.g. a Twinkly board) sends to its LEDs. See ../README.md.
//
// It busy-polls the GPIO input register with interrupts masked and timestamps every
// edge with the CPU cycle counter, so a whole frame (thousands of bits) fits; the RMT
// peripheral is more precise but on a classic ESP32 it drops any frame longer than
// ~500 pulses. Resolution is one loop iteration, printed with every capture
// (typically 30-60 ns on a 240 MHz ESP32): plenty to tell WS281x-style short and
// long pulses apart, which is the question.
//
// Serial commands (115200 baud, end with Enter):
//   s           scan every free pin for activity (find which wire carries data)
//   p A [B]     pins to capture: one, or two (e.g. clock + data, or an H-bridge pair)
//   g US        quiet time that separates frames, in microseconds (default 50)
//   c           capture one frame and analyze it
//   r           dump the last capture as CSV (edge times in ns)
//   h           help

#include <Arduino.h>
#include "esp_heap_caps.h"
#include "hal/cpu_hal.h"
#include "soc/gpio_reg.h"
#include "soc/soc_caps.h"

#if CONFIG_IDF_TARGET_ESP32
static const int kScanPins[] = {4, 5, 13, 14, 16, 17, 18, 19, 21, 22, 23, 25, 26, 27, 32, 33};
#elif CONFIG_IDF_TARGET_ESP32S3
static const int kScanPins[] = {1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 21};
#elif CONFIG_IDF_TARGET_ESP32C3
static const int kScanPins[] = {0, 1, 2, 3, 4, 5, 6, 7, 10};
#else
#error "unsupported target"
#endif
static const size_t kScanCount = sizeof(kScanPins) / sizeof(kScanPins[0]);

static int pinA = 4;
static int pinB = -1;
static uint32_t gapUs = 50;

// Capture buffer: edge timestamps (cycles) and the pin levels just after each edge
// (bit 0 = pin A, bit 1 = pin B). One allocation, carved in two.
static uint32_t *gT = nullptr;
static uint8_t *gV = nullptr;
static size_t gCap = 0;
static size_t gN = 0;
static uint8_t gIdle = 0;  // levels before the first edge
static bool gOverflow = false, gTimedOut = false;
static uint32_t gIters = 0, gSpan = 0;
static uint32_t gMhz = 240;

static inline uint32_t IRAM_ATTR cycles() { return cpu_hal_get_cycle_count(); }

static inline uint64_t IRAM_ATTR readAll() {
#if SOC_GPIO_PIN_COUNT > 32
    return (uint64_t)REG_READ(GPIO_IN_REG) | ((uint64_t)REG_READ(GPIO_IN1_REG) << 32);
#else
    return REG_READ(GPIO_IN_REG);
#endif
}

static inline uint8_t IRAM_ATTR pack(uint32_t v, uint32_t ma, uint32_t mb) {
    return ((v & ma) ? 1 : 0) | ((v & mb) ? 2 : 0);
}

static uint32_t toNs(uint32_t cyc) { return (uint32_t)((uint64_t)cyc * 1000 / gMhz); }

// ── scan ────────────────────────────────────────────────────────────────────

static void IRAM_ATTR scanLoop(uint64_t mask, uint32_t span, uint32_t *counts, uint64_t *endLevels) {
    portDISABLE_INTERRUPTS();
    uint64_t last = readAll() & mask;
    const uint32_t t0 = cycles();
    while (cycles() - t0 < span) {
        uint64_t v = readAll() & mask;
        uint64_t x = v ^ last;
        if (x) {
            for (size_t i = 0; i < kScanCount; i++)
                if (x & (1ULL << kScanPins[i])) counts[i]++;
            last = v;
        }
    }
    *endLevels = last;
    portENABLE_INTERRUPTS();
}

static void scan() {
    uint64_t mask = 0;
    for (size_t i = 0; i < kScanCount; i++) {
        pinMode(kScanPins[i], INPUT_PULLDOWN);  // so an unconnected pin reads a steady 0
        mask |= 1ULL << kScanPins[i];
    }
    delay(5);
    uint32_t counts[kScanCount] = {};
    uint64_t levels = 0;
    scanLoop(mask, 150 * 1000 * gMhz, counts, &levels);  // 150 ms (watchdog-safe)
    Serial.println("Edges seen in 150 ms (pins have pull-downs, so unconnected ones read 0):");
    bool any = false;
    for (size_t i = 0; i < kScanCount; i++) {
        int lvl = (levels >> kScanPins[i]) & 1;
        Serial.printf("  GPIO%-2d  %6lu edges  now %s%s\n", kScanPins[i], (unsigned long)counts[i],
                      lvl ? "HIGH" : "low ", counts[i] > 20 ? "   <-- active" : "");
        any |= counts[i] > 20;
    }
    if (!any) Serial.println("No pin toggled. Check ground is shared and the other board is animating.");
}

// ── capture ─────────────────────────────────────────────────────────────────

// 0 = frame captured, 1 = the signal never went quiet for the gap time, 2 = no edges.
static int IRAM_ATTR captureFrame(uint32_t ma, uint32_t mb, uint32_t gapCyc, uint32_t waitCyc,
                                  uint32_t frameCyc) {
    const uint32_t mask = ma | mb;
    int rc = 0;
    portDISABLE_INTERRUPTS();
    const uint32_t t0 = cycles();
    uint32_t last = REG_READ(GPIO_IN_REG) & mask;
    uint32_t lastEdge = t0, now = t0;
    // 1. wait for a quiet gap, so the capture starts at the beginning of a frame
    for (;;) {
        now = cycles();
        uint32_t v = REG_READ(GPIO_IN_REG) & mask;
        if (v != last) {
            last = v;
            lastEdge = now;
        } else if (now - lastEdge >= gapCyc) {
            break;
        }
        if (now - t0 >= waitCyc) { rc = 1; break; }
    }
    // 2. wait for the frame's first edge
    if (rc == 0) {
        for (;;) {
            now = cycles();
            uint32_t v = REG_READ(GPIO_IN_REG) & mask;
            if (v != last) {
                gIdle = pack(last, ma, mb);
                gT[0] = now;
                gV[0] = pack(v, ma, mb);
                last = v;
                break;
            }
            if (now - t0 >= waitCyc) { rc = 2; break; }
        }
    }
    // 3. record until the line goes quiet again
    if (rc == 0) {
        size_t n = 1;
        const uint32_t start = now;
        uint32_t iters = 0;
        lastEdge = now;
        for (;;) {
            iters++;
            now = cycles();
            uint32_t v = REG_READ(GPIO_IN_REG) & mask;
            if (v != last) {
                if (n >= gCap) { gOverflow = true; break; }
                gT[n] = now;
                gV[n] = pack(v, ma, mb);
                n++;
                last = v;
                lastEdge = now;
            } else if (now - lastEdge >= gapCyc) {
                break;
            }
            if (now - start >= frameCyc) { gTimedOut = true; break; }
        }
        gN = n;
        gIters = iters;
        gSpan = now - start;
    }
    portENABLE_INTERRUPTS();
    return rc;
}

// ── analysis ────────────────────────────────────────────────────────────────

static const uint32_t kBinNs = 20;
static const int kBins = 250;  // 0 .. 5 µs

struct Hist {
    uint16_t bins[kBins];
    uint32_t total, over, overMin, overMax;
    void clear() { memset(this, 0, sizeof(*this)); overMin = UINT32_MAX; }
    void add(uint32_t ns) {
        total++;
        uint32_t b = ns / kBinNs;
        if (b < (uint32_t)kBins) {
            if (bins[b] < UINT16_MAX) bins[b]++;
        } else {
            over++;
            overMin = min(overMin, ns);
            overMax = max(overMax, ns);
        }
    }
};

struct Cluster { uint32_t count, lo, hi, median; };

// Groups of filled bins separated by at least 100 ns of empty ones.
static int findClusters(const Hist &h, Cluster *out, int maxOut) {
    int n = 0, i = 0;
    while (i < kBins && n < maxOut) {
        if (!h.bins[i]) { i++; continue; }
        int start = i, end = i, empty = 0;
        uint32_t count = 0;
        for (; i < kBins; i++) {
            if (h.bins[i]) { end = i; empty = 0; count += h.bins[i]; }
            else if (++empty >= 5) break;
        }
        uint32_t half = count / 2, acc = 0;
        int med = start;
        for (int j = start; j <= end; j++) {
            acc += h.bins[j];
            if (acc > half) { med = j; break; }
        }
        out[n++] = {count, start * kBinNs, (end + 1) * kBinNs, med * kBinNs + kBinNs / 2};
    }
    return n;
}

static int majorClusters(const Hist &h, Cluster *all, int nAll, Cluster *major) {
    int m = 0;
    for (int i = 0; i < nAll; i++)
        if (all[i].count * 50 >= h.total) major[m++] = all[i];  // >= 2% of pulses
    return m;
}

static void printHist(const char *title, const Hist &h) {
    Serial.printf("  %s (%lu):\n", title, (unsigned long)h.total);
    Cluster c[16];
    int n = findClusters(h, c, 16);
    for (int i = 0; i < n; i++)
        Serial.printf("    ~%4lu ns  (%lu-%lu)  x%lu\n", (unsigned long)c[i].median, (unsigned long)c[i].lo,
                      (unsigned long)c[i].hi, (unsigned long)c[i].count);
    if (h.over)
        Serial.printf("    > 5 us: x%lu  (%.1f-%.1f us)\n", (unsigned long)h.over, h.overMin / 1000.0,
                      h.overMax / 1000.0);
}

// Calls fn(active, widthNs, startCycles) for every complete pulse on one pin.
template <typename F>
static void walkPulses(int bit, F fn) {
    const int idle = (gIdle >> bit) & 1;
    int level = idle;
    bool have = false;
    uint32_t prev = 0;
    for (size_t i = 0; i < gN; i++) {
        int nl = (gV[i] >> bit) & 1;
        if (nl == level) continue;
        if (have) fn(level != idle, toNs(gT[i] - prev), prev);
        level = nl;
        prev = gT[i];
        have = true;
    }
}

static void decode(int bit, bool onActive, uint32_t threshold) {
    Serial.printf("  Decoded as one bit per pulse (%s pulse >= %lu ns = 1), MSB first:\n",
                  onActive ? "active" : "gap between", (unsigned long)threshold);
    uint32_t bits = 0, outBytes = 0;
    uint8_t byte = 0;
    walkPulses(bit, [&](bool active, uint32_t w, uint32_t) {
        if (active != onActive) return;
        byte = (byte << 1) | (w >= threshold ? 1 : 0);
        if (++bits % 8 == 0) {
            if (outBytes < 120) {
                Serial.printf("%s%02X", outBytes % 12 == 0 ? "\n    " : " ", byte);
            }
            outBytes++;
            byte = 0;
        }
    });
    Serial.printf("\n  %lu bits = %lu bytes%s (bits %% 24 = %lu, %% 32 = %lu)\n", (unsigned long)bits,
                  (unsigned long)(bits / 8), outBytes > 120 ? ", first 120 shown" : "",
                  (unsigned long)(bits % 24), (unsigned long)(bits % 32));
}

static void analyzePin(int bit, int gpio) {
    const int idle = (gIdle >> bit) & 1;
    static Hist act, gap, period;
    act.clear(); gap.clear(); period.clear();
    uint32_t lastStart = 0;
    bool haveStart = false;
    size_t pulses = 0;
    walkPulses(bit, [&](bool active, uint32_t w, uint32_t start) {
        if (active) {
            act.add(w);
            pulses++;
            if (haveStart) period.add(toNs(start - lastStart));
            lastStart = start;
            haveStart = true;
        } else {
            gap.add(w);
        }
    });
    Serial.printf("\nGPIO%d: idles %s, %u pulses\n", gpio, idle ? "HIGH" : "LOW", (unsigned)pulses);
    if (!pulses) return;
    printHist(idle ? "active (LOW) pulse widths" : "active (HIGH) pulse widths", act);
    printHist("gaps between pulses", gap);
    printHist("pulse start-to-start (bit period)", period);

    Cluster all[16], ma[16], mg[16];
    int na = majorClusters(act, all, findClusters(act, all, 16), ma);
    int ng = majorClusters(gap, all, findClusters(gap, all, 16), mg);
    if (na == 2) {
        decode(bit, true, (ma[0].hi + ma[1].lo) / 2);
    } else if (na == 1 && ng == 2) {
        decode(bit, false, (mg[0].hi + mg[1].lo) / 2);
    } else {
        Serial.println("  Not a simple short/long pulse code. Send the raw dump (r).");
    }
    if (idle)
        Serial.println("  Note: idles HIGH, i.e. inverted compared with WS281x (which idles low).");
}

static void capture() {
    if (!gCap) { Serial.println("No capture buffer."); return; }
    const uint32_t ma = 1UL << pinA;
    const uint32_t mb = pinB >= 0 ? (1UL << pinB) : 0;
    pinMode(pinA, INPUT);
    if (pinB >= 0) pinMode(pinB, INPUT);
    delay(2);
    // Interrupts are masked during a capture, so keep each attempt well under the
    // 300 ms interrupt watchdog: up to 100 ms to find a frame, 80 ms to record it.
    const uint32_t gapCyc = gapUs * gMhz;
    int rc = 1;
    for (int attempt = 0; attempt < 20; attempt++) {
        gOverflow = gTimedOut = false;
        rc = captureFrame(ma, mb, gapCyc, 100 * 1000 * gMhz, 80 * 1000 * gMhz);
        if (rc == 0) break;
        delay(20);
    }
    if (rc == 1) {
        Serial.printf("The line never stayed quiet for %lu us. Lower the gap (g) or check the pin.\n",
                      (unsigned long)gapUs);
        return;
    }
    if (rc == 2) {
        Serial.printf("No edges on GPIO%d%s. Try a scan (s).\n", pinA, pinB >= 0 ? " / B" : "");
        return;
    }
    Serial.printf("Captured %u edges over %.3f ms; resolution ~%lu ns per sample.%s%s\n", (unsigned)gN,
                  toNs(gSpan) / 1e6, (unsigned long)toNs(gSpan / (gIters ? gIters : 1)),
                  gOverflow ? " Buffer FULL: frame cut short." : "",
                  gTimedOut ? " Hit the 80 ms limit: the gap setting may be too long." : "");
    analyzePin(0, pinA);
    if (pinB >= 0) analyzePin(1, pinB);
}

static void dumpRaw() {
    if (!gN) { Serial.println("Nothing captured yet."); return; }
    Serial.printf("# idle A=%d%s\n", gIdle & 1, pinB >= 0 ? (gIdle & 2 ? " B=1" : " B=0") : "");
    Serial.println(pinB >= 0 ? "edge,t_ns,A,B" : "edge,t_ns,A");
    for (size_t i = 0; i < gN; i++) {
        if (pinB >= 0)
            Serial.printf("%u,%lu,%d,%d\n", (unsigned)i, (unsigned long)toNs(gT[i] - gT[0]), gV[i] & 1,
                          (gV[i] >> 1) & 1);
        else
            Serial.printf("%u,%lu,%d\n", (unsigned)i, (unsigned long)toNs(gT[i] - gT[0]), gV[i] & 1);
    }
    Serial.println("# end");
}

// ── commands ────────────────────────────────────────────────────────────────

static bool capturePinOk(int p) {
    if (p < 0 || p >= 32) return false;  // the capture loop reads only GPIO 0-31
#if CONFIG_IDF_TARGET_ESP32
    if (p >= 6 && p <= 11) return false;  // flash
#endif
    return true;
}

static void help() {
    Serial.println("\nChromaBay signal sniffer");
    Serial.println("  s          scan pins for activity");
    Serial.println("  p A [B]    capture pin(s)");
    Serial.println("  g US       frame gap in us");
    Serial.println("  c          capture + analyze one frame");
    Serial.println("  r          raw CSV dump of last capture");
    Serial.printf("Now: pin A=GPIO%d, B=%s, gap=%lu us, buffer=%u edges, CPU %lu MHz\n", pinA,
                  pinB >= 0 ? String(pinB).c_str() : "none", (unsigned long)gapUs, (unsigned)gCap,
                  (unsigned long)gMhz);
}

static void handle(String line) {
    line.trim();
    if (!line.length()) return;
    char cmd = line[0];
    String rest = line.substring(1);
    rest.trim();
    switch (cmd) {
        case 's': scan(); break;
        case 'c': capture(); break;
        case 'r': dumpRaw(); break;
        case 'g': {
            long v = rest.toInt();
            if (v >= 5 && v <= 20000) gapUs = v;
            Serial.printf("gap = %lu us\n", (unsigned long)gapUs);
            break;
        }
        case 'p': {
            int a = -1, b = -1;
            int n = sscanf(rest.c_str(), "%d %d", &a, &b);
            if (n >= 1 && capturePinOk(a) && (n < 2 || (capturePinOk(b) && b != a))) {
                pinA = a;
                pinB = n >= 2 ? b : -1;
            } else {
                Serial.println("Pins must be GPIO 0-31 (and not flash pins).");
            }
            Serial.printf("pin A = GPIO%d, pin B = %s\n", pinA, pinB >= 0 ? String(pinB).c_str() : "none");
            break;
        }
        default: help();
    }
}

void setup() {
    Serial.begin(115200);
    delay(500);
    gMhz = getCpuFrequencyMhz();
    size_t largest = heap_caps_get_largest_free_block(MALLOC_CAP_8BIT);
    size_t budget = largest > 24 * 1024 ? largest - 16 * 1024 : 0;
    gCap = budget / 5;
    uint8_t *blk = gCap ? (uint8_t *)heap_caps_malloc(gCap * 5, MALLOC_CAP_8BIT) : nullptr;
    if (!blk) gCap = 0;
    gT = (uint32_t *)blk;
    gV = blk + gCap * 4;
    help();
}

void loop() {
    static String line;
    while (Serial.available()) {
        char ch = Serial.read();
        if (ch == '\n' || ch == '\r') {
            handle(line);
            line = "";
        } else {
            line += ch;
        }
    }
    delay(5);
}
