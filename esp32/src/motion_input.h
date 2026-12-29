#pragma once
// Motion sensor input for motion reactivity: an ST LSM6DS3-family IMU (accelerometer + gyro,
// as on the ChromaBay controller board: LSM6DS3TR-C at 0x6A on SDA 8 / SCL 9) or an InvenSense
// MPU-6050 / 6500 / 9250 (0x68 / 0x69, as on the PIXO Pixel) read over I2C
// on a FreeRTOS task, turned into Motion::Features by the shared Motion::Processor
// (native/MotionInput.h), published once per frame into Motion::g_features for operators and
// automation to read. Shaped like audio_input.h.
//
// Cost: ~1 KB of RAM and a 4 KB task stack while enabled; one 13-byte I2C read 100 times a
// second on core 0 (well under 1% of a core).
#include <Arduino.h>
#include <Preferences.h>
#include <Wire.h>
#include "../../native/MotionInput.h"

namespace MotionInput {

struct Settings {
    bool    enabled = false;
    int8_t  sda = -1, scl = -1;
    uint8_t addr = 0;              // 0 = find it (0x6A, 0x6B, then 0x68, 0x69)
    Motion::Mount mount;           // which sensor directions are the pattern's right and up
    Motion::Config cfg;            // tap sensitivity
    bool    tapButton = false;     // a tap / double tap acts like a click / double click of the button
    bool    simulated = false;     // no sensor: the same rocking display the app's preview shows
};

static const char* NS = "cbay_mo";

/** Has anything ever been saved? (If not, the board defaults apply.) */
inline bool hasSaved() {
    Preferences p;
    if (!p.begin(NS, true)) return false;
    bool has = p.isKey("en");
    p.end();
    return has;
}

inline Settings load(const Settings& defaults) {
    Settings s = defaults;
    Preferences p;
    if (!p.begin(NS, true)) return s;
    if (!p.isKey("en")) { p.end(); return s; }
    s.enabled = p.getBool("en", s.enabled);
    s.sda = p.getChar("sda", s.sda); s.scl = p.getChar("scl", s.scl);
    s.addr = p.getUChar("addr", s.addr);
    s.mount.right = p.getUChar("ri", s.mount.right);
    s.mount.up = p.getUChar("up", s.mount.up);
    float v[6]; // any-angle mount: right, then up
    if (p.getBytesLength("mvec") == sizeof(v) && p.getBytes("mvec", v, sizeof(v)) == sizeof(v)) {
        s.mount.free = p.getBool("free", false);
        for (int i = 0; i < 3; i++) { s.mount.r[i] = v[i]; s.mount.u[i] = v[3 + i]; }
    }
    s.cfg.tapSens = p.getUChar("tap", s.cfg.tapSens);
    s.tapButton = p.getBool("tapbtn", s.tapButton);
    s.simulated = p.getBool("sim", s.simulated);
    p.end();
    s.mount = Motion::sanitize(s.mount);
    return s;
}

inline void save(const Settings& s) {
    Preferences p;
    if (!p.begin(NS, false)) return;
    p.putBool("en", s.enabled);
    p.putChar("sda", s.sda); p.putChar("scl", s.scl); p.putUChar("addr", s.addr);
    p.putUChar("ri", s.mount.right); p.putUChar("up", s.mount.up);
    p.putBool("free", s.mount.free);
    if (s.mount.free) {
        float v[6];
        for (int i = 0; i < 3; i++) { v[i] = s.mount.r[i]; v[3 + i] = s.mount.u[i]; }
        p.putBytes("mvec", v, sizeof(v));
    }
    p.putUChar("tap", s.cfg.tapSens); p.putBool("tapbtn", s.tapButton);
    p.putBool("sim", s.simulated);
    p.end();
}

// ---- the sensor --------------------------------------------------------------------------

namespace Reg {
constexpr uint8_t WHO_AM_I = 0x0F, CTRL1_XL = 0x10, CTRL2_G = 0x11, CTRL3_C = 0x12;
constexpr uint8_t TAP_SRC = 0x1C, OUT_TEMP_L = 0x20, OUTX_L_G = 0x22;
constexpr uint8_t TAP_CFG = 0x58, TAP_THS_6D = 0x59, INT_DUR2 = 0x5A, WAKE_UP_THS = 0x5B;
}

inline const char* chipName(uint8_t who) {
    switch (who) {
        case 0x69: return "LSM6DS3";
        case 0x6A: return "LSM6DS3TR-C/DSL";
        case 0x6B: return "LSM6DS33/ISM330";
        case 0x6C: return "LSM6DSO";
        default:   return nullptr;
    }
}

// InvenSense parts answer WHO_AM_I at a different register (0x75); their values are kept apart
// from ST's by the high bit, so one byte still says which chip was found.
constexpr uint8_t MPU_FLAG = 0x80;
inline bool isMpu(uint8_t who) { return (who & MPU_FLAG) != 0; }
inline const char* mpuName(uint8_t whoRaw) {
    switch (whoRaw) {
        case 0x68: return "MPU-6050";
        case 0x70: return "MPU-6500";
        case 0x71: return "MPU-9250";
        case 0x73: return "MPU-9255";
        default:   return nullptr;
    }
}
inline const char* sensorName(uint8_t who) { return isMpu(who) ? mpuName(who & 0x7F) : chipName(who); }
namespace Mpu {
constexpr uint8_t SMPLRT_DIV = 0x19, CONFIG = 0x1A, GYRO_CONFIG = 0x1B, ACCEL_CONFIG = 0x1C;
constexpr uint8_t ACCEL_XOUT_H = 0x3B, PWR_MGMT_1 = 0x6B, WHO_AM_I = 0x75;
}
// The LSM6DS3, -TR-C and DSL share the tap engine's registers; the others are read for taps
// in software instead.
inline bool hwTapSupported(uint8_t who) { return who == 0x69 || who == 0x6A; }

inline bool writeReg(uint8_t addr, uint8_t reg, uint8_t v) {
    Wire.beginTransmission(addr);
    Wire.write(reg); Wire.write(v);
    return Wire.endTransmission() == 0;
}
inline bool readRegs(uint8_t addr, uint8_t reg, uint8_t* buf, size_t n) {
    Wire.beginTransmission(addr);
    Wire.write(reg);
    if (Wire.endTransmission(false) != 0) return false;
    if (Wire.requestFrom((int)addr, (int)n) != (int)n) return false;
    for (size_t i = 0; i < n; i++) buf[i] = (uint8_t)Wire.read();
    return true;
}

/** WHO_AM_I at `addr`, or 0 when nothing (or no supported part) answers. */
inline uint8_t probeAt(uint8_t addr) {
    uint8_t who = 0;
    if (addr == 0x68 || addr == 0x69) {
        if (!readRegs(addr, Mpu::WHO_AM_I, &who, 1)) return 0;
        return mpuName(who) ? (uint8_t)(who | MPU_FLAG) : 0;
    }
    if (!readRegs(addr, Reg::WHO_AM_I, &who, 1)) return 0;
    return chipName(who) ? who : 0;
}

constexpr uint8_t PROBE_ADDRS[] = { 0x6A, 0x6B, 0x68, 0x69 };

// Tap threshold register (5 bits, 1 LSB = FS/32 = 125 mg at +/-4 g) from 0..100 sensitivity.
inline uint8_t tapThreshold(uint8_t sens) {
    int t = 18 - (int)sens * 15 / 100; // 100 → 3 (0.4 g), 50 → 11 (1.4 g), 0 → 18 (2.25 g)
    return (uint8_t)(t < 2 ? 2 : (t > 31 ? 31 : t));
}

inline bool configure(uint8_t addr, uint8_t who, uint8_t tapSens) {
    if (isMpu(who)) {
        if (!writeReg(addr, Mpu::PWR_MGMT_1, 0x80)) return false; // device reset
        delay(100);
        bool ok = writeReg(addr, Mpu::PWR_MGMT_1, 0x01);         // awake, gyro PLL clock
        delay(10);
        ok = ok && writeReg(addr, Mpu::CONFIG, 0x03);            // DLPF ~44 Hz, 1 kHz internal rate
        ok = ok && writeReg(addr, Mpu::SMPLRT_DIV, 4);           // 200 Hz
        ok = ok && writeReg(addr, Mpu::GYRO_CONFIG, 0x08);       // 500 dps
        ok = ok && writeReg(addr, Mpu::ACCEL_CONFIG, 0x08);      // +/-4 g
        return ok;
    }
    if (!writeReg(addr, Reg::CTRL3_C, 0x01)) return false;  // software reset
    delay(15);
    bool ok = writeReg(addr, Reg::CTRL3_C, 0x44);            // block data update, auto-increment
    ok = ok && writeReg(addr, Reg::CTRL1_XL, 0x58);          // accel 208 Hz, +/-4 g
    ok = ok && writeReg(addr, Reg::CTRL2_G, 0x54);           // gyro 208 Hz, 500 dps
    if (ok && hwTapSupported(who)) {
        writeReg(addr, Reg::TAP_CFG, 0x8F);                  // tap on X/Y/Z, latched, functions on
        writeReg(addr, Reg::TAP_THS_6D, tapThreshold(tapSens));
        writeReg(addr, Reg::INT_DUR2, 0x37);                 // double-tap window ~0.5 s, quiet 3, shock 3
        writeReg(addr, Reg::WAKE_UP_THS, 0x80);              // single AND double tap
    }
    return ok;
}

// ---- runtime state ------------------------------------------------------------------------

constexpr float ACC_G_PER_LSB = 0.122e-3f;   // +/-4 g
constexpr float GYRO_DPS_PER_LSB = 17.5e-3f; // 500 dps
constexpr float MPU_ACC_G_PER_LSB = 1.0f / 8192.0f;  // +/-4 g
constexpr float MPU_GYRO_DPS_PER_LSB = 1.0f / 65.5f; // 500 dps
constexpr uint32_t PERIOD_MS = 10;           // 100 Hz

inline Settings g_settings;
inline Motion::Processor* g_proc = nullptr;
inline TaskHandle_t g_task = nullptr;
inline volatile bool g_stop = false;
inline volatile bool g_running = false;
inline bool g_wireStarted = false;
inline uint8_t g_addr = 0, g_who = 0;
inline Motion::Features g_latest;
inline volatile bool g_fresh = false;
inline portMUX_TYPE g_mux = portMUX_INITIALIZER_UNLOCKED;
inline char g_status[48] = "off";
inline volatile uint32_t g_samples = 0, g_errors = 0;
inline volatile float g_raw[3] = { 0, 0, 0 };      // last accel in the SENSOR's frame (g), for setup
inline volatile float g_temp = 0.0f;               // sensor temperature, degC
inline volatile uint32_t g_pendingTaps = 0;        // bit0 single, bit1 double, for the loop to act on
inline volatile uint8_t g_tapThsWanted = 0xFF;     // live tap sensitivity change for the task to apply
inline float g_bias[3] = { 0, 0, 0 };              // gyro zero-rate offset, deg/s (motion task)
inline bool g_biasInit = false;
inline uint32_t g_stillFor = 0;
inline float g_amAvg = 1.0f;                     // slow average of the accel magnitude (g)

inline void setStatus(const char* s) { strncpy(g_status, s, sizeof(g_status) - 1); g_status[sizeof(g_status) - 1] = 0; }

inline void motionTask(void*) {
    TickType_t last = xTaskGetTickCount();
    uint32_t lastUs = micros();
    const bool hwTap = hwTapSupported(g_who);
    uint32_t badRun = 0;
    while (!g_stop) {
        vTaskDelayUntil(&last, pdMS_TO_TICKS(PERIOD_MS));
        if (g_tapThsWanted != 0xFF && hwTap) {
            writeReg(g_addr, Reg::TAP_THS_6D, g_tapThsWanted);
            g_tapThsWanted = 0xFF;
        }
        uint8_t b[14];
        const bool mpu = isMpu(g_who);
        if (!readRegs(g_addr, mpu ? Mpu::ACCEL_XOUT_H : Reg::OUT_TEMP_L, b, 14)) {
            g_errors++;
            if (++badRun == 50) setStatus("sensor stopped answering");
            continue;
        }
        if (badRun >= 50) setStatus("running");
        badRun = 0;
        uint8_t tapSrc = 0;
        if (hwTap) readRegs(g_addr, Reg::TAP_SRC, &tapSrc, 1);
        auto i16 = [&](int k) { return (int16_t)(b[k] | (b[k + 1] << 8)); };
        auto be16 = [&](int k) { return (int16_t)((b[k] << 8) | b[k + 1]); };
        float gyroS[3], accS[3];
        if (mpu) { // big-endian: accel X Y Z, temp, gyro X Y Z
            for (int c = 0; c < 3; c++) {
                accS[c] = be16(c * 2) * MPU_ACC_G_PER_LSB;
                gyroS[c] = be16(8 + c * 2) * MPU_GYRO_DPS_PER_LSB;
            }
            g_temp = (g_who & 0x7F) == 0x68 ? 36.53f + (float)be16(6) / 340.0f : 21.0f + (float)be16(6) / 333.87f;
        } else {
            g_temp = 25.0f + (float)i16(0) / 256.0f;
            for (int c = 0; c < 3; c++) {
                gyroS[c] = i16(2 + c * 2) * GYRO_DPS_PER_LSB;
                accS[c] = i16(8 + c * 2) * ACC_G_PER_LSB;
            }
        }
        g_raw[0] = accS[0]; g_raw[1] = accS[1]; g_raw[2] = accS[2];
        // Gyro zero-rate offset (a few deg/s on these parts, and it drifts with temperature):
        // learned while the device is still, i.e. gravity alone (~1 g) and the gyro reading
        // close to the current estimate. Moving or not, the estimate is subtracted.
        {
            const float am = sqrtf(accS[0] * accS[0] + accS[1] * accS[1] + accS[2] * accS[2]);
            float d2 = 0;
            for (int k = 0; k < 3; k++) { float d = gyroS[k] - g_bias[k]; d2 += d * d; }
            // "Still" = the magnitude steady (not equal to 1 g: an MPU-6050 can be ~0.1 g off per
            // axis, so lying on one face reads 0.89 g) and the gyro close to its estimate.
            g_amAvg += (am - g_amAvg) * 0.05f;
            const bool still = fabsf(am - 1.0f) < 0.2f && fabsf(am - g_amAvg) < 0.015f &&
                               d2 < (g_biasInit ? 4.0f * 4.0f : 12.0f * 12.0f);
            g_stillFor = still ? g_stillFor + 1 : 0;
            if (g_stillFor > 50) { // half a second of stillness
                const float k = g_biasInit ? 0.01f : 0.2f;
                for (int c = 0; c < 3; c++) g_bias[c] += (gyroS[c] - g_bias[c]) * k;
                if (g_stillFor > 100) g_biasInit = true;
            }
        }
        const float gyroC[3] = { gyroS[0] - g_bias[0], gyroS[1] - g_bias[1], gyroS[2] - g_bias[2] };
        float acc[3], gyro[3];
        const Motion::Mount m = g_settings.mount;
        Motion::toPattern(m, accS, acc);
        Motion::toPattern(m, gyroC, gyro);
        const uint32_t nowUs = micros();
        const float dt = (float)(uint32_t)(nowUs - lastUs) * 1e-6f;
        lastUs = nowUs;
        uint8_t taps = 0;
        if (tapSrc & 0x40) { // TAP_IA
            if (tapSrc & 0x10) taps |= 2;      // DOUBLE_TAP
            else if (tapSrc & 0x20) taps |= 1; // SINGLE_TAP
        }
        g_proc->cfg = g_settings.cfg;
        g_proc->push(acc, gyro, dt, taps, hwTap);
        if (!hwTap) {
            // Software taps: report changes in the processor's counters.
            static uint32_t lt = 0, ld = 0;
            const Motion::Features& f = g_proc->features();
            if (f.taps != lt) taps |= 1;
            if (f.doubleTaps != ld) taps |= 2;
            lt = f.taps; ld = f.doubleTaps;
        }
        if (taps) g_pendingTaps |= taps;
        portENTER_CRITICAL(&g_mux);
        g_latest = g_proc->features();
        g_fresh = true;
        portEXIT_CRITICAL(&g_mux);
        g_samples++;
    }
    g_running = false;
    g_task = nullptr;
    vTaskDelete(nullptr);
}

inline void stop() {
    if (g_task) {
        g_stop = true;
        for (int i = 0; i < 50 && g_task; i++) delay(5);
    }
    delete g_proc; g_proc = nullptr;
    g_running = false;
    if (g_wireStarted) { Wire.end(); g_wireStarted = false; }
    Motion::g_source = Motion::SOURCE_NONE;
    Motion::set(Motion::Features{});
    setStatus("off");
}

/**
 * Free a stuck bus. A reset that lands in the middle of a read (an OTA reboot, a crash) leaves
 * the sensor holding SDA low, waiting for clocks that never come; until it gets them every
 * transaction fails. Nine clocks with SDA released, then a STOP, put it back to idle.
 */
inline void busRecover(int sda, int scl) {
    pinMode(sda, INPUT_PULLUP);
    pinMode(scl, OUTPUT_OPEN_DRAIN);
    digitalWrite(scl, HIGH);
    delayMicroseconds(10);
    for (int i = 0; i < 9 && digitalRead(sda) == LOW; i++) {
        digitalWrite(scl, LOW); delayMicroseconds(10);
        digitalWrite(scl, HIGH); delayMicroseconds(10);
    }
    // STOP: SDA low -> high while SCL is high.
    pinMode(sda, OUTPUT_OPEN_DRAIN);
    digitalWrite(sda, LOW); delayMicroseconds(10);
    digitalWrite(scl, HIGH); delayMicroseconds(10);
    digitalWrite(sda, HIGH); delayMicroseconds(10);
    pinMode(sda, INPUT); pinMode(scl, INPUT);
}

/**
 * Look for the sensor on (sda, scl) without starting anything: the WHO_AM_I value, or 0.
 * Used at boot to recognise the ChromaBay controller board. Leaves the bus released.
 */
inline uint8_t probe(int sda, int scl, uint8_t& addrOut) {
    if (sda < 0 || scl < 0 || g_wireStarted) return 0;
    uint8_t who = 0;
    for (int attempt = 0; attempt < 3 && !who; attempt++) {
        busRecover(sda, scl);
        if (!Wire.begin(sda, scl, 400000)) continue;
        for (uint8_t a : PROBE_ADDRS) {
            who = probeAt(a);
            if (who) { addrOut = a; break; }
        }
        Wire.end();
        if (!who) delay(5);
    }
    return who;
}

// (Re)start from `s`. Safe to call repeatedly; returns false with a status message when the
// configuration can't run.
inline bool start(const Settings& s) {
    stop();
    g_settings = s;
    g_settings.mount = Motion::sanitize(s.mount);
    if (!s.enabled) return false;
    if (s.simulated) {
        Motion::g_source = Motion::SOURCE_SIMULATED; // the renderer ticks it on the frame clock
        setStatus("simulated");
        return true;
    }
    if (s.sda < 0 || s.scl < 0) { setStatus("set the SDA / SCL pins"); return false; }
    if (s.sda == s.scl || !GPIO_IS_VALID_OUTPUT_GPIO(s.sda) || !GPIO_IS_VALID_OUTPUT_GPIO(s.scl)) {
        setStatus("invalid I2C pins"); return false;
    }
    busRecover(s.sda, s.scl);
    if (!Wire.begin(s.sda, s.scl, 400000)) { setStatus("I2C failed to start"); return false; }
    g_wireStarted = true;
    g_addr = 0; g_who = 0;
    if (s.addr) { g_who = probeAt(s.addr); if (g_who) g_addr = s.addr; }
    else {
        for (uint8_t a : PROBE_ADDRS) { g_who = probeAt(a); if (g_who) { g_addr = a; break; } }
    }
    if (!g_who) { stop(); setStatus("no motion sensor found"); return false; }
    if (!configure(g_addr, g_who, s.cfg.tapSens)) { stop(); setStatus("sensor setup failed"); return false; }
    g_proc = new (std::nothrow) Motion::Processor();
    if (!g_proc) { stop(); setStatus("not enough memory"); return false; }
    g_proc->cfg = s.cfg;
    g_stop = false;
    g_running = true;
    g_samples = 0; g_errors = 0; g_pendingTaps = 0;
    g_biasInit = false; g_stillFor = 0; g_amAvg = 1.0f; g_bias[0] = g_bias[1] = g_bias[2] = 0;
    BaseType_t ok = xTaskCreatePinnedToCore(motionTask, "motion", 4096, nullptr, 2, &g_task, 0);
    if (ok != pdPASS) { g_running = false; g_task = nullptr; stop(); setStatus("no room for the motion task"); return false; }
    Motion::g_source = Motion::SOURCE_LIVE;
    char st[48]; snprintf(st, sizeof(st), "running (%s)", sensorName(g_who));
    setStatus(st);
    return true;
}

/**
 * Before deep sleep: put the sensor in power-down (a few uA instead of ~0.9 mA for accel + gyro
 * at 208 Hz; it would otherwise keep running on the 3.3 V rail through the sleep) and stop.
 */
inline void powerDown() {
    if (g_running && g_who) {
        g_stop = true;
        for (int i = 0; i < 50 && g_task; i++) delay(5);
        if (isMpu(g_who)) writeReg(g_addr, Mpu::PWR_MGMT_1, 0x40); // sleep
        else {
            writeReg(g_addr, Reg::CTRL1_XL, 0x00);
            writeReg(g_addr, Reg::CTRL2_G, 0x00);
        }
    }
    stop();
}

/** Apply live-tunable settings (mount, tap sensitivity, tap-as-button) without a restart. */
inline void applyLive(const Settings& s) {
    const bool tapChanged = s.cfg.tapSens != g_settings.cfg.tapSens;
    g_settings.mount = Motion::sanitize(s.mount);
    g_settings.cfg = s.cfg;
    g_settings.tapButton = s.tapButton;
    if (tapChanged && g_running) g_tapThsWanted = tapThreshold(s.cfg.tapSens);
}

// Once per frame on the render task: copy the latest features into Motion::g_features.
inline void snapshot() {
    if (Motion::g_source != Motion::SOURCE_LIVE || !g_fresh) return;
    portENTER_CRITICAL(&g_mux);
    Motion::Features f = g_latest;
    g_fresh = false;
    portEXIT_CRITICAL(&g_mux);
    Motion::set(f);
}

/** Taps since the last call (bit 0 single, bit 1 double). Loop task. */
inline uint8_t takeTaps() {
    uint32_t t = g_pendingTaps;
    g_pendingTaps = 0;
    return (uint8_t)t;
}

inline bool usesPin(int pin) {
    if (!g_settings.enabled || g_settings.simulated || pin < 0) return false;
    return pin == g_settings.sda || pin == g_settings.scl;
}

} // namespace MotionInput
