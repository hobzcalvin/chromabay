#pragma once
// Owner lock: a secured device obeys only apps signed in to its owner's account.
// The whole design, its limits included, is in documentation/SECURITY.md.
//
// The device stores the owner's PUBLIC key (ECDSA P-256) and nothing else, so nothing secret
// crosses the link when it's secured and nothing useful can be read out of its flash. Each
// connection gets a random challenge; the app proves it holds the private key by signing it.
// Until then every endpoint but SECURITY and a short DEVICE_INFO is closed (Endpoints::setGate).
//
// SECURITY characteristic (feat >= 16):
//   read   JSON: "sec" secured, "auth" this connection has proved itself, "own" the owner key's
//          first 8 bytes (hex), "nonce" the challenge (hex; new after every attempt), "res" how
//          the last attempt went ("" none yet, "ok", "badsig", "owned", "notauth", "store",
//          "badreq"), "btn" the button's pin (-1 none)
//   write  [1][pub 64][sig 64]  secure this device for that key (only while it isn't secured)
//          [2][sig 64]          prove ownership for this connection
//          [3][sig 64]          stop securing it (only once proved)
//   Signed: SHA-256 of "ChromaBay-sec-v1" | op | device id (12 hex chars) | nonce (16) | pub (64).
//
// Forgotten login: someone holding the device can clear the owner (nothing else is touched), by
// holding the button at power-on or, with no button, by switching it on briefly six times.
#include <Arduino.h>
#include <Preferences.h>
#include <esp_random.h>
#include <esp_system.h>
#include "psa/crypto.h"

namespace Security {

static const size_t KEY_LEN = 64, SIG_LEN = 64, NONCE_LEN = 16;
enum Op : uint8_t { OP_CLAIM = 1, OP_AUTH = 2, OP_RELEASE = 3 };

static const uint16_t CONN_NONE = 0xFFFF; // nobody connected
static const uint16_t CONN_WIFI = 0xFFFE; // the Wi-Fi client (a Bluetooth one uses its handle)

static const uint32_t AUTH_TIMEOUT_MS   = 20000; // an unproved connection may hold the link this long
static const uint32_t RETRY_DELAY_MS    = 1000;  // after a bad signature
static const uint32_t HOLD_WINDOW_MS    = 15000; // the hold has to start this soon after power-on
static const uint32_t HOLD_MS           = 8000;
static const uint32_t HOLD_MAX_MS       = 60000; // longer is a stuck pin, not a person
static const uint32_t CYCLE_CLEAR_MS    = 10000; // on for this long = not a quick power cycle
static const uint8_t  CYCLES_TO_RELEASE = 6;

static const char *NVS_NS = "cbsec";

// The link's task (Bluetooth host, or loop on Wi-Fi) starts sessions and stages requests; the loop
// task carries them out. gMux covers what both write.
inline portMUX_TYPE gMux = portMUX_INITIALIZER_UNLOCKED;
inline uint8_t gOwner[KEY_LEN] = {0};
inline volatile bool gSecured = false;
inline volatile bool gAuthed = false;
inline volatile uint16_t gConn = CONN_NONE;
inline volatile uint32_t gSession = 0;
inline volatile uint32_t gSessionStartMs = 0;
inline uint8_t gNonce[NONCE_LEN] = {0};
inline const char *volatile gResult = "";
inline uint8_t gReq[1 + KEY_LEN + SIG_LEN];
inline volatile size_t gReqLen = 0; // > 0: a request is waiting for the loop task
inline uint32_t gNotBeforeMs = 0;
inline uint8_t gCycles = 0;         // quick power-ons counted so far, this one included

inline bool secured() { return gSecured; }
/** May whoever is connected use the device? */
inline bool open() { return !gSecured || gAuthed; }
/** As open(), for one particular connection. */
inline bool openFor(uint16_t conn) { return !gSecured || (gAuthed && conn == gConn); }

inline void renewNonce() {
    uint8_t n[NONCE_LEN];
    esp_fill_random(n, sizeof(n));
    portENTER_CRITICAL(&gMux);
    memcpy(gNonce, n, sizeof(n));
    portEXIT_CRITICAL(&gMux);
}

inline void sessionStart(uint16_t conn) {
    portENTER_CRITICAL(&gMux);
    gAuthed = false;
    gConn = conn;
    gSession = gSession + 1;
    gSessionStartMs = millis();
    gReqLen = 0;
    gResult = "";
    portEXIT_CRITICAL(&gMux);
    renewNonce();
}
inline void sessionEnd() { sessionStart(CONN_NONE); }

inline bool storeOwner(const uint8_t *pub) {
    Preferences p;
    if (!p.begin(NVS_NS, /*readOnly=*/false)) return false;
    bool ok = pub ? p.putBytes("owner", pub, KEY_LEN) == KEY_LEN : (!p.isKey("owner") || p.remove("owner"));
    if (p.isKey("cyc")) p.remove("cyc");
    p.end();
    return ok;
}

/** Forget the owner. Everything else on the device stays. */
inline bool clearOwner() {
    if (!storeOwner(nullptr)) return false;
    gSecured = false;
    memset(gOwner, 0, sizeof(gOwner));
    return true;
}

/** Load the owner, and count this power-on. Returns true if enough quick ones have now followed
 *  each other to clear the owner. Call once in setup(), before either transport starts. */
inline bool begin() {
    renewNonce();
    Preferences p;
    if (!p.begin(NVS_NS, /*readOnly=*/true)) return false; // never secured
    gSecured = p.isKey("owner") && p.getBytes("owner", gOwner, KEY_LEN) == KEY_LEN;
    gCycles = p.getUChar("cyc", 0);
    p.end();
    if (!gSecured) return false;
    // Only a real power-on counts: a crash loop or an update must never unlock the device.
    if (esp_reset_reason() != ESP_RST_POWERON) return false;
    gCycles++;
    if (gCycles >= CYCLES_TO_RELEASE) { gCycles = 0; return clearOwner(); }
    if (p.begin(NVS_NS, false)) { p.putUChar("cyc", gCycles); p.end(); }
    Serial.printf("[Security] secured; quick power-on %u of %u\n", gCycles, CYCLES_TO_RELEASE);
    return false;
}

/** Loop task: this boot has lasted, so it isn't one of a run of quick ones. */
inline void tickPowerCycles() {
    if (!gCycles || millis() < CYCLE_CLEAR_MS) return;
    gCycles = 0;
    Preferences p;
    if (p.begin(NVS_NS, false)) { if (p.isKey("cyc")) p.remove("cyc"); p.end(); }
}

enum HoldEvent : uint8_t { HOLD_NONE, HOLD_READY, HOLD_RELEASED };
inline uint32_t gHoldStartMs = 0;
inline bool gHolding = false, gHoldReady = false;

/** True while a press that could become the owner reset is going on (its long press is ours). */
inline bool holdPending() { return gHolding && gSecured; }

/** Loop task, with the button's debounced-enough state. HOLD_READY once it's been held long
 *  enough (tell the person), HOLD_RELEASED when they let go: only then is the owner cleared, so
 *  a button pin stuck low can't unlock anything. */
inline HoldEvent tickHold(bool pressed) {
    static uint32_t lastPressedMs = 0;
    const uint32_t now = millis();
    if (pressed) lastPressedMs = now;
    if (!gHolding) {
        if (pressed && gSecured && now < HOLD_WINDOW_MS) { gHolding = true; gHoldReady = false; gHoldStartMs = now; }
        return HOLD_NONE;
    }
    if (pressed) {
        if (gHoldReady || now - gHoldStartMs < HOLD_MS) return HOLD_NONE;
        gHoldReady = true;
        return HOLD_READY;
    }
    if (now - lastPressedMs < 50) return HOLD_NONE; // contact bounce
    gHolding = false;
    const bool done = gHoldReady && lastPressedMs - gHoldStartMs < HOLD_MAX_MS;
    gHoldReady = false;
    return done && clearOwner() ? HOLD_RELEASED : HOLD_NONE;
}

inline String hex(const uint8_t *d, size_t n) {
    static const char *H = "0123456789abcdef";
    String s;
    s.reserve(n * 2);
    for (size_t i = 0; i < n; i++) { s += H[d[i] >> 4]; s += H[d[i] & 15]; }
    return s;
}

inline String json(int buttonPin) {
    uint8_t n[NONCE_LEN];
    portENTER_CRITICAL(&gMux);
    memcpy(n, gNonce, sizeof(n));
    portEXIT_CRITICAL(&gMux);
    // The proof belongs to the connection asking: there is only ever one (see the gate).
    return String("{\"sec\":") + (gSecured ? "1" : "0") + ",\"auth\":" + (gSecured && gAuthed ? "1" : "0")
         + ",\"own\":\"" + (gSecured ? hex(gOwner, 8) : String("")) + "\",\"nonce\":\"" + hex(n, sizeof(n))
         + "\",\"res\":\"" + (const char *)gResult + "\",\"btn\":" + String(buttonPin) + "}";
}

/** Stage a SECURITY write. One at a time: a second is dropped until the first is answered. */
inline void stage(const uint8_t *data, size_t len) {
    if (!data || len == 0) return;
    portENTER_CRITICAL(&gMux);
    if (gReqLen == 0) {
        // Too long to be anything: keep the op, and let process() answer "badreq".
        const size_t n = len <= sizeof(gReq) ? len : 1;
        memcpy(gReq, data, n);
        gReqLen = n;
    }
    portEXIT_CRITICAL(&gMux);
}

/** ECDSA P-256 over SHA-256. ~3.4 KB of stack; the loop task has 12. */
inline bool __attribute__((noinline)) verify(const uint8_t *pub, uint8_t op, const char *deviceId,
                                             const uint8_t *nonce, const uint8_t *sig) {
    uint8_t m[16 + 1 + 12 + NONCE_LEN + KEY_LEN], hash[32], key[65];
    if (strlen(deviceId) != 12) return false;
    memcpy(m, "ChromaBay-sec-v1", 16);
    m[16] = op;
    memcpy(m + 17, deviceId, 12);
    memcpy(m + 29, nonce, NONCE_LEN);
    memcpy(m + 29 + NONCE_LEN, pub, KEY_LEN);
    size_t hashLen = 0;
    if (psa_crypto_init() != PSA_SUCCESS
        || psa_hash_compute(PSA_ALG_SHA_256, m, sizeof(m), hash, sizeof(hash), &hashLen) != PSA_SUCCESS) return false;
    key[0] = 0x04; // uncompressed point
    memcpy(key + 1, pub, KEY_LEN);
    psa_key_attributes_t attr = PSA_KEY_ATTRIBUTES_INIT;
    psa_set_key_usage_flags(&attr, PSA_KEY_USAGE_VERIFY_HASH);
    psa_set_key_algorithm(&attr, PSA_ALG_ECDSA(PSA_ALG_SHA_256));
    psa_set_key_type(&attr, PSA_KEY_TYPE_ECC_PUBLIC_KEY(PSA_ECC_FAMILY_SECP_R1));
    psa_set_key_bits(&attr, 256);
    psa_key_id_t id;
    if (psa_import_key(&attr, key, sizeof(key), &id) != PSA_SUCCESS) return false;
    const psa_status_t st = psa_verify_hash(id, PSA_ALG_ECDSA(PSA_ALG_SHA_256), hash, sizeof(hash), sig, SIG_LEN);
    psa_destroy_key(id);
    return st == PSA_SUCCESS;
}

enum Outcome : uint8_t { NOTHING, ANSWERED, OPENED, CLAIMED, RELEASED };

/** Loop task: carry out a staged request. Anything but NOTHING means there is an answer to send. */
inline Outcome process(const char *deviceId) {
    if (gReqLen == 0 || (int32_t)(millis() - gNotBeforeMs) < 0) return NOTHING;
    uint8_t req[sizeof(gReq)], nonce[NONCE_LEN];
    portENTER_CRITICAL(&gMux);
    const size_t len = gReqLen;
    const uint32_t session = gSession;
    memcpy(req, gReq, sizeof(req));
    memcpy(nonce, gNonce, sizeof(nonce));
    portEXIT_CRITICAL(&gMux);
    if (len == 0) return NOTHING;

    const uint8_t op = req[0];
    const char *res = "ok";
    Outcome out = ANSWERED;
    if (op == OP_CLAIM ? len != 1 + KEY_LEN + SIG_LEN : (op != OP_AUTH && op != OP_RELEASE) || len != 1 + SIG_LEN) res = "badreq";
    else if (op == OP_CLAIM && gSecured) res = "owned";
    else if (op != OP_CLAIM && !gSecured) res = "badreq";
    else if (op == OP_RELEASE && !gAuthed) res = "notauth";
    else if (!verify(op == OP_CLAIM ? req + 1 : gOwner, op, deviceId, nonce, req + len - SIG_LEN)) {
        res = "badsig";
        gNotBeforeMs = millis() + RETRY_DELAY_MS;
    }

    const bool ok = strcmp(res, "ok") == 0;
    // The connection may have gone (and another come) while the signature was checked.
    if (session != gSession) return NOTHING;
    if (ok && op == OP_CLAIM && !storeOwner(req + 1)) res = "store";
    else if (ok && op == OP_RELEASE && !clearOwner()) res = "store";
    else if (ok) out = op == OP_CLAIM ? CLAIMED : op == OP_AUTH ? OPENED : RELEASED;

    renewNonce();
    portENTER_CRITICAL(&gMux);
    if (session == gSession) {
        gResult = res;
        if (out == OPENED || out == CLAIMED) gAuthed = true;
        gReqLen = 0;
    } else if (out == OPENED) {
        out = NOTHING;
    }
    if (out == CLAIMED) { memcpy(gOwner, req + 1, KEY_LEN); gSecured = true; }
    portEXIT_CRITICAL(&gMux);
    return out;
}

/** Has an unproved connection held a secured device's only link for too long? */
inline bool overstayed() {
    return gConn != CONN_NONE && !open() && millis() - gSessionStartMs > AUTH_TIMEOUT_MS;
}

} // namespace Security
