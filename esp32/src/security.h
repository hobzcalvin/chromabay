#pragma once
// Who may do what on this device: its owner, everyone else, and someone standing next to it.
// The whole design, its limits included, is in documentation/SECURITY.md.
//
// OWNER. The device stores the owner's PUBLIC key (ECDSA P-256) and nothing else, so nothing
// secret crosses the link and nothing useful can be read out of its flash. Each connection gets a
// random challenge; the app proves it holds the private key by signing it. The owner may do
// everything, and sets the level everyone else has (Access). With no owner, everyone may do
// everything. Each row of the endpoint table says the access it takes (Endpoints::setGate).
//
// OVERRIDE. Two things need someone AT the device, whoever is asking: removing an owner without
// their key, and installing firmware that isn't a signed upgrade. One gesture opens both for 10
// minutes, or until one is used: switch it on 3 times in a row, or hold the button (or BOOT) for
// 5 s just after power-on. By itself it changes nothing, so a flickering supply does no harm.
//
// SECURITY characteristic (feat >= 16):
//   read   JSON: "sec" has an owner, "acc" what this connection may do (Access), "lvl" what
//          everyone else may, "own" the owner key's first 8 bytes (hex), "nonce" the challenge
//          (hex; new after every attempt), "res" how the last attempt went ("" none yet, "ok",
//          "badsig", "owned", "notauth", "closed", "store", "badreq"), "btn" the button's pin and
//          "boot" the BOOT button's (-1 none), "ovr" seconds the override stays open (0 closed)
//   write  [1][level][pub 64][sig 64]  take ownership (only while it has no owner)
//          [2][0][sig 64]              prove ownership for this connection
//          [3][0][sig 64]              give it up (only once proved)
//          [4][0]                      remove the owner (only while the override is open)
//          [5][level][sig 64]          set everyone else's level (only once proved)
//   Signed: SHA-256 of "ChromaBay-sec-v1" | op | level or 0 | device id (12 hex chars) |
//   nonce (16) | pub (64).
#include <Arduino.h>
#include <Preferences.h>
#include <esp_random.h>
#include <esp_system.h>
#include "psa/crypto.h"

namespace Security {

static const size_t KEY_LEN = 64, SIG_LEN = 64, NONCE_LEN = 16;
enum Op : uint8_t { OP_CLAIM = 1, OP_AUTH = 2, OP_RELEASE = 3, OP_RESET = 4, OP_LEVEL = 5 };

// What a connection may do; each includes those before it. Stored (NVS) and sent, so don't renumber.
enum Access : uint8_t {
    NOTHING_MUCH = 0, // name, id, chip, version
    PLAY         = 1, // choose patterns, cycle, brightness, show an edited pattern
    PATTERNS     = 2, // add and remove patterns
    SETTINGS     = 3,
    FULL         = 4, // signed firmware upgrades, and the lock itself: the owner, or anyone if there's none
};

static const uint16_t CONN_NONE = 0xFFFF; // nobody connected
static const uint16_t CONN_WIFI = 0xFFFE; // the Wi-Fi client (a Bluetooth one uses its handle)

static const uint32_t AUTH_TIMEOUT_MS   = 20000; // an unproved connection may hold the link this long
static const uint32_t RETRY_DELAY_MS    = 1000;  // after a bad signature
static const uint32_t HOLD_WINDOW_MS    = 10000; // the hold has to start this soon after power-on
static const uint32_t HOLD_MS           = 5000;
static const uint32_t HOLD_MAX_MS       = 60000; // longer is a stuck pin, not a person
static const uint32_t CYCLE_CLEAR_MS    = 10000; // on for this long = not a quick power-on
static const uint8_t  CYCLES_TO_OPEN    = 3;
static const uint32_t OVERRIDE_MS       = 600000;

static const char *NVS_NS = "cbsec";

// The link's task (Bluetooth host, or loop on Wi-Fi) starts sessions and stages requests; the loop
// task carries them out. gMux covers what both write.
inline portMUX_TYPE gMux = portMUX_INITIALIZER_UNLOCKED;
inline uint8_t gOwner[KEY_LEN] = {0};
inline volatile bool gSecured = false;
inline volatile bool gAuthed = false;
inline volatile uint8_t gLevel = NOTHING_MUCH; // everyone but the owner
inline volatile bool gOverride = false;
inline volatile uint32_t gOverrideStartMs = 0;
inline volatile uint16_t gConn = CONN_NONE;
inline volatile uint32_t gSession = 0;
inline volatile uint32_t gSessionStartMs = 0;
inline uint8_t gNonce[NONCE_LEN] = {0};
inline const char *volatile gResult = "";
inline uint8_t gReq[2 + KEY_LEN + SIG_LEN];
inline volatile size_t gReqLen = 0; // > 0: a request is waiting for the loop task
inline uint32_t gNotBeforeMs = 0;
inline uint8_t gCycles = 0;         // quick power-ons counted so far, this one included

inline bool secured() { return gSecured; }
/** What one particular connection may do. */
inline uint8_t accessFor(uint16_t conn) {
    if (!gSecured) return FULL;
    if (conn != gConn) return NOTHING_MUCH;
    return gAuthed ? (uint8_t)FULL : (uint8_t)gLevel;
}
/** What whoever is connected may do. */
inline uint8_t access() { return accessFor(gConn); }

inline uint32_t overrideLeftMs() {
    if (!gOverride) return 0;
    const uint32_t gone = millis() - gOverrideStartMs;
    return gone < OVERRIDE_MS ? OVERRIDE_MS - gone : 0;
}
inline bool overrideOpen() { return overrideLeftMs() > 0; }
inline void openOverride() { gOverrideStartMs = millis(); gOverride = true; }
inline void closeOverride() { gOverride = false; }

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

/** Forget the owner. Everything else on the device stays. */
inline bool clearOwner() {
    Preferences p;
    if (!p.begin(NVS_NS, /*readOnly=*/false)) return false;
    const bool ok = !p.isKey("owner") || p.remove("owner");
    p.end();
    if (!ok) return false;
    gSecured = false;
    memset(gOwner, 0, sizeof(gOwner));
    return true;
}

/** pub nullptr: only the level. */
inline bool store(const uint8_t *pub, uint8_t level) {
    Preferences p;
    if (!p.begin(NVS_NS, /*readOnly=*/false)) return false;
    const bool ok = p.putUChar("lvl", level) == 1 && (!pub || p.putBytes("owner", pub, KEY_LEN) == KEY_LEN);
    p.end();
    return ok;
}

inline void storeCycles(uint8_t n) {
    Preferences p;
    if (p.begin(NVS_NS, /*readOnly=*/false)) { p.putUChar("cyc", n); p.end(); }
}

/** Load the owner and count this power-on (gCycles; the third quick one opens the override). Call
 *  once in setup(), before either transport starts. */
inline void begin() {
    renewNonce();
    uint8_t before = 0;
    Preferences p;
    if (p.begin(NVS_NS, /*readOnly=*/true)) {
        gSecured = p.isKey("owner") && p.getBytes("owner", gOwner, KEY_LEN) == KEY_LEN;
        gLevel = p.getUChar("lvl", NOTHING_MUCH);
        before = p.getUChar("cyc", 0);
        p.end();
    }
    // Only a real power-on counts (the RST button is one too): a crash loop or an update must
    // never open the override.
    if (esp_reset_reason() != ESP_RST_POWERON) return;
    gCycles = before + 1;
    if (gCycles >= CYCLES_TO_OPEN) { storeCycles(0); openOverride(); }
    else storeCycles(gCycles);
}

/** Loop task: this boot has lasted, so it isn't one of a run of quick ones. */
inline void tickPowerCycles() {
    if (!gCycles || millis() < CYCLE_CLEAR_MS) return;
    if (gCycles < CYCLES_TO_OPEN) storeCycles(0);
    gCycles = 0;
}

enum HoldEvent : uint8_t { HOLD_NONE, HOLD_READY, HOLD_RELEASED, HOLD_SHORT };
inline uint32_t gHoldStartMs = 0;
inline bool gHolding = false, gHoldReady = false;

/** True while a press that could open the override is going on (its long press is ours). */
inline bool holdPending() { return gHolding; }

/** Loop task, with the buttons' state. HOLD_READY once one has been held long enough (tell the
 *  person), HOLD_RELEASED when they let go: only then does the override open, so a pin stuck low
 *  can't open it. HOLD_SHORT: let go too soon. */
inline HoldEvent tickHold(bool pressed) {
    static uint32_t lastPressedMs = 0;
    const uint32_t now = millis();
    if (pressed) lastPressedMs = now;
    if (!gHolding) {
        if (pressed && now < HOLD_WINDOW_MS) { gHolding = true; gHoldReady = false; gHoldStartMs = now; }
        return HOLD_NONE;
    }
    if (pressed) {
        if (gHoldReady || now - gHoldStartMs < HOLD_MS) return HOLD_NONE;
        gHoldReady = true;
        return HOLD_READY;
    }
    if (now - lastPressedMs < 50) return HOLD_NONE; // contact bounce
    gHolding = false;
    const bool ready = gHoldReady;
    gHoldReady = false;
    if (!ready) return HOLD_SHORT;
    if (lastPressedMs - gHoldStartMs >= HOLD_MAX_MS) return HOLD_NONE;
    openOverride();
    return HOLD_RELEASED;
}

inline String hex(const uint8_t *d, size_t n) {
    static const char *H = "0123456789abcdef";
    String s;
    s.reserve(n * 2);
    for (size_t i = 0; i < n; i++) { s += H[d[i] >> 4]; s += H[d[i] & 15]; }
    return s;
}

inline String json(int buttonPin, int bootPin) {
    uint8_t n[NONCE_LEN];
    portENTER_CRITICAL(&gMux);
    memcpy(n, gNonce, sizeof(n));
    portEXIT_CRITICAL(&gMux);
    // The access is that of the connection asking: there is only ever one (see the gate).
    return String("{\"sec\":") + (gSecured ? "1" : "0") + ",\"acc\":" + String(access())
         + ",\"lvl\":" + String(gSecured ? gLevel : (uint8_t)FULL) + ",\"own\":\"" + (gSecured ? hex(gOwner, 8) : String(""))
         + "\",\"nonce\":\"" + hex(n, sizeof(n)) + "\",\"res\":\"" + (const char *)gResult + "\",\"btn\":" + String(buttonPin)
         + ",\"boot\":" + String(bootPin) + ",\"ovr\":" + String((unsigned long)((overrideLeftMs() + 999) / 1000)) + "}";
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
inline bool __attribute__((noinline)) verify(const uint8_t *pub, uint8_t op, uint8_t arg, const char *deviceId,
                                             const uint8_t *nonce, const uint8_t *sig) {
    uint8_t m[16 + 2 + 12 + NONCE_LEN + KEY_LEN], hash[32], key[65];
    if (strlen(deviceId) != 12) return false;
    memcpy(m, "ChromaBay-sec-v1", 16);
    m[16] = op;
    m[17] = arg;
    memcpy(m + 18, deviceId, 12);
    memcpy(m + 30, nonce, NONCE_LEN);
    memcpy(m + 30 + NONCE_LEN, pub, KEY_LEN);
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

enum Outcome : uint8_t { NOTHING, ANSWERED, OPENED, CLAIMED, RELEASED, RESET, LEVEL_SET };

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

    const uint8_t op = req[0], arg = len > 1 ? req[1] : 0xFF;
    const size_t want = op == OP_CLAIM ? 2 + KEY_LEN + SIG_LEN : op == OP_RESET ? 2 : 2 + SIG_LEN;
    const bool takesLevel = op == OP_CLAIM || op == OP_LEVEL;
    const char *res = "ok";
    Outcome out = ANSWERED;
    if (op < OP_CLAIM || op > OP_LEVEL || len != want || arg > (takesLevel ? (uint8_t)SETTINGS : 0)) res = "badreq";
    else if (op == OP_CLAIM && gSecured) res = "owned";
    else if (op != OP_CLAIM && !gSecured) res = "badreq";
    else if (op == OP_RESET) { if (!overrideOpen()) res = "closed"; }
    else if ((op == OP_RELEASE || op == OP_LEVEL) && !gAuthed) res = "notauth";
    else if (!verify(op == OP_CLAIM ? req + 2 : gOwner, op, arg, deviceId, nonce, req + len - SIG_LEN)) {
        res = "badsig";
        gNotBeforeMs = millis() + RETRY_DELAY_MS;
    }

    // The connection may have gone (and another come) while the signature was checked.
    if (session != gSession) return NOTHING;
    if (strcmp(res, "ok") == 0) {
        bool kept = true;
        switch (op) {
            case OP_CLAIM:   kept = store(req + 2, arg);   out = CLAIMED;   break;
            case OP_LEVEL:   kept = store(nullptr, arg);   out = LEVEL_SET; break;
            case OP_RELEASE: kept = clearOwner();          out = RELEASED;  break;
            case OP_RESET:   kept = clearOwner();          out = RESET;     break;
            default:         out = OPENED;
        }
        if (!kept) { res = "store"; out = ANSWERED; }
    }

    renewNonce();
    portENTER_CRITICAL(&gMux);
    if (session == gSession) {
        gResult = res;
        if (out == OPENED || out == CLAIMED) gAuthed = true;
        gReqLen = 0;
    } else if (out == OPENED) {
        out = NOTHING;
    }
    if (out == CLAIMED) { memcpy(gOwner, req + 2, KEY_LEN); gSecured = true; }
    if (out == CLAIMED || out == LEVEL_SET) gLevel = arg;
    portEXIT_CRITICAL(&gMux);
    return out;
}

/** Has a connection that may do nothing held the only link for too long? */
inline bool overstayed() {
    return gConn != CONN_NONE && access() == NOTHING_MUCH && millis() - gSessionStartMs > AUTH_TIMEOUT_MS;
}

} // namespace Security
