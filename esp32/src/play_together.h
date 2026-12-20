#pragma once
// Play together: ChromaBays on the same WiFi find each other, and the least constrained one
// renders the pattern for all of them.
//
// Each member sends a small UDP beacon once a second to the subnet broadcast address on
// BEACON_PORT. Everyone ranks the members it hears the same way and so agrees on a leader.
// The leader renders as usual and sends each follower strip's pixels to it as DDP, through
// runtime network strips (net_output.h) built from the follower's layout document. Followers
// accept DDP from their leader and fall back to their own pattern when it goes quiet.
//
// All layouts share one coordinate space (every strip's canvas is a window onto the same
// pattern), so the leader renders each follower strip exactly as the follower would. There is
// nothing to arrange.
//
// This header is the protocol and the election. main.cpp does the rest: building the runtime
// strips, accepting the stream, the settings.
#include <Arduino.h>
#include <WiFi.h>
#include <WiFiUdp.h>

namespace Group {

static const uint16_t BEACON_PORT = 4049;
static const uint32_t BEACON_MS = 1000;
static const uint32_t PEER_TIMEOUT_MS = 3500;   // 3 missed beacons (plus jitter) = gone
static const uint32_t HYSTERESIS_PCT = 115;      // a challenger must beat the leader's score by 15%
static const int kMaxPeers = 8;
static const uint8_t VERSION = 1;

enum Role : uint8_t { SOLO = 0, LEADER = 1, FOLLOWER = 2 };

struct Member {
    uint64_t id = 0;          // eFuse MAC, 48 bits
    uint32_t ip = 0;
    uint32_t groupHash = 0;
    uint32_t term = 0;
    uint64_t leaderId = 0;    // whom it follows (itself when leading)
    uint32_t score = 0;
    bool prefer = false;
    bool leading = false;
    uint16_t pixels = 0;
    uint32_t layoutRev = 0;
    uint8_t bri = 0;
    int8_t rssi = 0;
    char name[25] = {0};
    uint32_t seenMs = 0;
};

// ---- Beacon wire format (62 bytes, little-endian) --------------------------------------
//   0  "CBGB"   4  ver   5  flags (bit0 prefer, bit1 leading)
//   6  id[6]    12 groupHash u32   16 term u32   20 leaderId[6]   26 score u32
//   30 pixels u16   32 layoutRev u32   36 bri u8   37 rssi i8   38 name[24]
static const size_t BEACON_LEN = 62;

inline void put48(uint8_t* p, uint64_t v) { for (int i = 0; i < 6; i++) p[i] = (uint8_t)(v >> (8 * i)); }
inline uint64_t get48(const uint8_t* p) { uint64_t v = 0; for (int i = 0; i < 6; i++) v |= (uint64_t)p[i] << (8 * i); return v; }
inline void put32(uint8_t* p, uint32_t v) { for (int i = 0; i < 4; i++) p[i] = (uint8_t)(v >> (8 * i)); }
inline uint32_t get32(const uint8_t* p) { return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24); }

inline void encode(const Member& m, uint8_t* p) {
    memset(p, 0, BEACON_LEN);
    memcpy(p, "CBGB", 4);
    p[4] = VERSION;
    p[5] = (m.prefer ? 1 : 0) | (m.leading ? 2 : 0);
    put48(p + 6, m.id);
    put32(p + 12, m.groupHash);
    put32(p + 16, m.term);
    put48(p + 20, m.leaderId);
    put32(p + 26, m.score);
    p[30] = m.pixels & 0xFF; p[31] = m.pixels >> 8;
    put32(p + 32, m.layoutRev);
    p[36] = m.bri;
    p[37] = (uint8_t)m.rssi;
    strncpy((char*)p + 38, m.name, 24);
}

inline bool decode(const uint8_t* p, size_t len, Member& m) {
    if (len < BEACON_LEN || memcmp(p, "CBGB", 4) != 0 || p[4] != VERSION) return false;
    m.prefer = p[5] & 1;
    m.leading = (p[5] & 2) != 0;
    m.id = get48(p + 6);
    m.groupHash = get32(p + 12);
    m.term = get32(p + 16);
    m.leaderId = get48(p + 20);
    m.score = get32(p + 26);
    m.pixels = (uint16_t)(p[30] | (p[31] << 8));
    m.layoutRev = get32(p + 32);
    m.bri = p[36];
    m.rssi = (int8_t)p[37];
    memcpy(m.name, p + 38, 24); m.name[24] = 0;
    return m.id != 0;
}

// Case-insensitive FNV-1a of the group name: devices with the same name are one group.
inline uint32_t hashName(const String& s) {
    uint32_t h = 2166136261u;
    for (size_t i = 0; i < s.length(); i++) { char c = s[i]; if (c >= 'A' && c <= 'Z') c += 32; h ^= (uint8_t)c; h *= 16777619u; }
    return h ? h : 1;
}

// ---- Ranking ---------------------------------------------------------------------------
// Leader = the highest (prefer, score, id). The score is an integer so every device ranks
// the same way. Higher is better: a faster chip with more memory, on mains power, with a good
// signal (it sends the most), and driving fewer pixels of its own.
inline uint32_t computeScore(const char* chip, bool psram, uint32_t freeHeap, int8_t usb, int rssi, uint32_t ownPixels) {
    uint32_t s = 0;
    if (strcmp(chip, "esp32s3") == 0) s += 3000; else if (strcmp(chip, "esp32") == 0) s += 2000; else s += 1000;
    if (psram) s += 500;
    uint32_t kb = freeHeap / 1024; s += kb > 300 ? 300 : kb;
    if (usb != 0) s += 200;                       // not known to be on battery
    int r = rssi + 100; if (r < 0) r = 0; if (r > 60) r = 60; s += (uint32_t)r * 3;
    uint32_t px = ownPixels / 20; s -= px > 300 ? 300 : px;
    return s;
}

inline bool outranks(const Member& a, const Member& b) {
    if (a.prefer != b.prefer) return a.prefer;
    if (a.score != b.score) return a.score > b.score;
    return a.id > b.id;
}

// A challenger replaces a sitting leader only by preference or by a clear margin, so signal
// noise doesn't hand leadership back and forth.
inline bool unseats(const Member& challenger, const Member& leader) {
    if (challenger.prefer != leader.prefer) return challenger.prefer;
    return (uint64_t)challenger.score * 100 > (uint64_t)leader.score * HYSTERESIS_PCT;
}

// ---- State -----------------------------------------------------------------------------
struct State {
    bool enabled = false;
    Member self;
    Member peers[kMaxPeers];
    Role role = SOLO;
    uint64_t leaderId = 0;
    uint32_t leaderIp = 0;
    uint32_t lastBeaconMs = 0;
    bool socketOpen = false;
};
inline State& st() { static State s; return s; }
inline WiFiUDP& sock() { static WiFiUDP u; return u; }

inline void forget() { for (auto& p : st().peers) p = Member(); }

inline void notePeer(const Member& m, uint32_t ip) {
    State& s = st();
    if (m.id == s.self.id) return;
    Member* slot = nullptr;
    for (auto& p : s.peers) if (p.id == m.id) { slot = &p; break; }
    if (!slot) {
        for (auto& p : s.peers) if (!p.id || (uint32_t)(millis() - p.seenMs) > PEER_TIMEOUT_MS * 4) { slot = &p; break; }
    }
    if (!slot) return;
    *slot = m;
    slot->ip = ip;
    slot->seenMs = millis();
}

inline bool live(const Member& p) {
    return p.id && p.groupHash == st().self.groupHash && (uint32_t)(millis() - p.seenMs) < PEER_TIMEOUT_MS;
}

/** Run the election over self + live peers. Returns true when the leader changed. */
inline bool elect() {
    State& s = st();
    const Member* best = &s.self;
    const Member* incumbent = s.self.leading ? &s.self : nullptr;
    uint32_t maxTerm = s.self.term;
    bool anyPeer = false;
    for (const auto& p : s.peers) {
        if (!live(p)) continue;
        anyPeer = true;
        if (p.term > maxTerm) maxTerm = p.term;
        if (outranks(p, *best)) best = &p;
        if (p.leading && (!incumbent || p.term > incumbent->term || (p.term == incumbent->term && outranks(p, *incumbent))))
            incumbent = &p;
    }
    uint64_t before = s.leaderId;
    if (!anyPeer) {
        s.role = SOLO;
        s.self.leading = false;
        s.leaderId = 0; s.leaderIp = 0;
        s.self.leaderId = s.self.id;
        return before != 0;
    }
    const Member* leader = (incumbent && !unseats(*best, *incumbent)) ? incumbent : best;
    if (leader == &s.self) {
        if (!s.self.leading) { s.self.term = maxTerm + 1; s.self.leading = true; }
        s.role = LEADER;
        s.leaderId = s.self.id; s.leaderIp = 0;
    } else {
        s.self.leading = false;
        if (maxTerm > s.self.term) s.self.term = maxTerm;
        s.role = FOLLOWER;
        s.leaderId = leader->id; s.leaderIp = leader->ip;
    }
    s.self.leaderId = s.leaderId;
    return before != s.leaderId;
}

/** A member id as text, the way device info "id" writes the MAC: first byte first. (The id is the
 *  eFuse MAC as a little-endian integer, so printing it with %012llx gives the bytes reversed, and
 *  nothing could match a leader to a device.) `out` holds 13 bytes. */
inline const char* idText(uint64_t id, char* out) {
    for (int i = 0; i < 6; i++) snprintf(out + i * 2, 3, "%02x", (unsigned)((id >> (8 * i)) & 0xFF));
    return out;
}

inline const Member* leaderPeer() {
    for (const auto& p : st().peers) if (p.id == st().leaderId && live(p)) return &p;
    return nullptr;
}

/** Open/close the beacon socket to match `on`. */
inline void setEnabled(bool on) {
    State& s = st();
    if (on == s.enabled) return;
    s.enabled = on;
    if (on) { s.socketOpen = sock().begin(BEACON_PORT); s.lastBeaconMs = 0; }
    else {
        if (s.socketOpen) sock().stop();
        s.socketOpen = false;
        forget();
        s.role = SOLO; s.leaderId = 0; s.leaderIp = 0; s.self.leading = false;
    }
}

/** Receive beacons and send ours when due. Returns true when the leader changed. */
inline bool tick() {
    State& s = st();
    if (!s.enabled || !s.socketOpen) return false;
    uint8_t buf[96];
    int n;
    while ((n = sock().parsePacket()) > 0) {
        int r = sock().read(buf, sizeof(buf));
        Member m;
        if (r > 0 && decode(buf, (size_t)r, m)) notePeer(m, (uint32_t)sock().remoteIP());
    }
    uint32_t now = millis();
    bool changed = elect();
    if (s.lastBeaconMs == 0 || (uint32_t)(now - s.lastBeaconMs) >= BEACON_MS) {
        s.lastBeaconMs = now;
        uint8_t out[BEACON_LEN];
        encode(s.self, out);
        IPAddress bc = WiFi.broadcastIP();
        if (sock().beginPacket(bc, BEACON_PORT)) { sock().write(out, sizeof(out)); sock().endPacket(); }
        // And straight to each member we know. WiFi neither acknowledges nor resends a broadcast,
        // and three lost in a row split the group for a few seconds; it does resend these.
        for (const auto& p : s.peers) {
            if (!p.id || !p.ip || (uint32_t)(now - p.seenMs) > PEER_TIMEOUT_MS * 4) continue;
            if (sock().beginPacket(IPAddress(p.ip), BEACON_PORT)) { sock().write(out, sizeof(out)); sock().endPacket(); }
        }
    }
    return changed;
}

inline const char* roleName(Role r) { return r == LEADER ? "leader" : r == FOLLOWER ? "follower" : "solo"; }

} // namespace Group
