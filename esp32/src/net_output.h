#pragma once
// Network strips: a strip whose pixels go out over WiFi instead of a data pin.
//
// To the rest of the firmware this is one more LED bus. LedBus owns it like a NeoPixelBus,
// the renderer writes pixels into it the same way (canvas, layout, orientation all apply),
// and show() sends the frame to the target as DDP, Art-Net or sACN. So everything that works
// on a wired strip works on a network strip, and nothing upstream knows the difference.
//
// The target is an mDNS name ("porch.local"), a DNS name, or an IP literal, the same
// addresses the app accepts for a WiFi device. Names are resolved off the render path by a
// background task (MDNS.queryHost blocks for its whole timeout) and re-resolved every minute
// and soon after a send fails, so a target that changes IP is followed. Until a name
// resolves, frames are rendered and dropped.
//
// Unicast only: on WiFi, broadcast and multicast go out at the AP's lowest basic rate with no
// retries, and every station has to receive them. Color correction and power limits belong to
// the receiver, which knows its LEDs; this sends the rendered RGB, scaled by the brightness
// LedBus gives it (the sender's global brightness, never its power-limit cap).
#include <Arduino.h>
#include <vector>
#include <NeoPixelBus.h>

#if !defined(CHROMABAY_WIFI) || CHROMABAY_WIFI
#define NETOUT_ENABLED 1
#include <WiFi.h>
#include <WiFiUdp.h>
#include <ESPmDNS.h>
#else
#define NETOUT_ENABLED 0
#endif

namespace NetOut {

enum Proto : uint8_t { DDP = 0, ARTNET = 1, SACN = 2 };
static const uint16_t DDP_PORT = 4048, ARTNET_PORT = 6454, SACN_PORT = 5568;
inline uint16_t defaultPort(uint8_t proto) {
    return proto == ARTNET ? ARTNET_PORT : proto == SACN ? SACN_PORT : DDP_PORT;
}

// Whether this boot has an IP link to send on. main.cpp sets it once WiFi (STA or AP) is up;
// on a Bluetooth boot there is no IP stack at all and network strips stay silent.
inline volatile bool& linkUp() { static volatile bool up = false; return up; }

// ---- Name resolution -------------------------------------------------------------------
// One table of target names shared by every network strip, served by one low-priority task.
struct Target {
    char host[64] = {0};
    uint32_t ip = 0;            // network order (IPAddress's uint32 form); 0 = unresolved
    uint32_t resolvedMs = 0;
    uint32_t wantMs = 0;        // re-resolve at/after this time; 0 = as soon as possible
    uint8_t failures = 0;
    bool inUse = false;
};
static const int kMaxTargets = 8;
inline Target* targets() { static Target t[kMaxTargets]; return t; }
inline portMUX_TYPE* targetsMux() { static portMUX_TYPE m = portMUX_INITIALIZER_UNLOCKED; return &m; }

inline bool parseIp(const char* s, uint32_t& out) {
#if NETOUT_ENABLED
    IPAddress a;
    if (a.fromString(s)) { out = (uint32_t)a; return out != 0; }
#endif
    return false;
}

// Register interest in a host; returns its slot (or -1 when the table is full).
inline int acquire(const char* host) {
    if (!host || !host[0]) return -1;
    Target* t = targets();
    int freeSlot = -1;
    portENTER_CRITICAL(targetsMux());
    // The same host again (in use, or released by a strip rebuild) keeps its slot and its
    // resolved address, so rebuilding strips doesn't send names back through a lookup.
    for (int i = 0; i < kMaxTargets; i++) {
        if (t[i].host[0] && strcasecmp(t[i].host, host) == 0) { t[i].inUse = true; portEXIT_CRITICAL(targetsMux()); return i; }
    }
    for (int i = 0; i < kMaxTargets; i++) if (!t[i].inUse && freeSlot < 0) freeSlot = i;
    if (freeSlot >= 0) {
        Target& s = t[freeSlot];
        s = Target();
        strncpy(s.host, host, sizeof(s.host) - 1);
        s.inUse = true;
        uint32_t lit = 0;
        if (parseIp(host, lit)) { s.ip = lit; s.resolvedMs = millis(); s.wantMs = UINT32_MAX; }
    }
    portEXIT_CRITICAL(targetsMux());
    return freeSlot;
}

// Drop every registration; strips re-acquire as they are rebuilt. Called when the LED
// configuration is replaced, before the new strips exist.
inline void releaseAll() {
    portENTER_CRITICAL(targetsMux());
    for (int i = 0; i < kMaxTargets; i++) targets()[i].inUse = false;
    portEXIT_CRITICAL(targetsMux());
}

inline uint32_t ipOf(int slot) {
    if (slot < 0 || slot >= kMaxTargets) return 0;
    portENTER_CRITICAL(targetsMux());
    uint32_t ip = targets()[slot].ip;
    portEXIT_CRITICAL(targetsMux());
    return ip;
}

// A send to this target failed: look the name up again soon (it may have a new address).
inline void sendFailed(int slot) {
    if (slot < 0 || slot >= kMaxTargets) return;
    portENTER_CRITICAL(targetsMux());
    Target& t = targets()[slot];
    if (t.wantMs != UINT32_MAX) {
        uint32_t soon = millis() + 2000;
        if (t.wantMs == 0 || (int32_t)(t.wantMs - soon) > 0) t.wantMs = soon;
    }
    portEXIT_CRITICAL(targetsMux());
}

#if NETOUT_ENABLED
inline void resolveOne(int slot) {
    char host[64];
    portENTER_CRITICAL(targetsMux());
    memcpy(host, targets()[slot].host, sizeof(host));
    portEXIT_CRITICAL(targetsMux());

    uint32_t ip = 0;
    size_t n = strlen(host);
    if (n > 6 && strcasecmp(host + n - 6, ".local") == 0) {
        char name[64];
        memcpy(name, host, n - 6); name[n - 6] = 0;
        IPAddress a = MDNS.queryHost(name, 1500);
        ip = (uint32_t)a;
    } else {
        IPAddress a;
        if (WiFi.hostByName(host, a) == 1) ip = (uint32_t)a;
    }

    portENTER_CRITICAL(targetsMux());
    Target& t = targets()[slot];
    if (t.inUse && strcmp(t.host, host) == 0) {
        uint32_t now = millis();
        if (ip) { t.ip = ip; t.resolvedMs = now; t.failures = 0; t.wantMs = now + 60000; }
        else {
            // Keep the last good address: a missed mDNS answer is far likelier than a move.
            if (t.failures < 255) t.failures++;
            uint32_t back = t.failures < 3 ? 2000 : t.failures < 10 ? 10000 : 30000;
            t.wantMs = now + back;
        }
    }
    portEXIT_CRITICAL(targetsMux());
}

inline void resolverTask(void*) {
    for (;;) {
        if (linkUp()) {
            uint32_t now = millis();
            for (int i = 0; i < kMaxTargets; i++) {
                bool due;
                portENTER_CRITICAL(targetsMux());
                const Target& t = targets()[i];
                due = t.inUse && t.wantMs != UINT32_MAX && (t.wantMs == 0 || (int32_t)(now - t.wantMs) >= 0);
                portEXIT_CRITICAL(targetsMux());
                if (due) resolveOne(i);
            }
        }
        vTaskDelay(pdMS_TO_TICKS(250));
    }
}

// Start the resolver once WiFi is up. Idempotent.
inline void startResolver() {
    static bool started = false;
    if (started) return;
    started = true;
    xTaskCreate(resolverTask, "netout-dns", 4096, nullptr, 1, nullptr);
}

inline WiFiUDP& socket() { static WiFiUDP u; return u; }
#else
inline void startResolver() {}
#endif

// Short human-readable state of a target for the app's status line.
// ---- Send budget -----------------------------------------------------------------------------
// Every byte crosses the air twice (sender -> AP -> target), and a busy channel drops the
// sender's own control traffic first. So the networked strips share a budget of pixels per
// second: under it they send every rendered frame; over it they all drop together to 30, 20,
// then 10 frames a second. The render rate doesn't change, only how often frames go out.
// The app shows the same tiers (networkSendFps in src/lib/ble.ts).
static const uint32_t SEND_BUDGET_PX_PER_S = 160000;   // ~3.8 Mbit/s of RGB
inline volatile uint32_t& totalPixels() { static volatile uint32_t t = 0; return t; }
inline uint32_t sendFpsFor(uint32_t px) {
    if ((uint64_t)px * 40 <= SEND_BUDGET_PX_PER_S) return 0;   // 0 = every frame
    if ((uint64_t)px * 30 <= SEND_BUDGET_PX_PER_S) return 30;
    if ((uint64_t)px * 20 <= SEND_BUDGET_PX_PER_S) return 20;
    return 10;
}
inline uint32_t sendIntervalMs() { uint32_t f = sendFpsFor(totalPixels()); return f ? 1000 / f : 0; }

inline String statusOf(int slot) {
    if (!linkUp()) return "nolink";
    uint32_t ip = ipOf(slot);
    if (!ip) {
        uint8_t f = 0;
        if (slot >= 0 && slot < kMaxTargets) { portENTER_CRITICAL(targetsMux()); f = targets()[slot].failures; portEXIT_CRITICAL(targetsMux()); }
        return f ? "notfound" : "resolving";
    }
    return String((ip) & 0xFF) + "." + String((ip >> 8) & 0xFF) + "." + String((ip >> 16) & 0xFF) + "." + String((ip >> 24) & 0xFF);
}

// ---- Packets ---------------------------------------------------------------------------
// The sACN source identity: a fixed CID derived from the chip's MAC, so receivers that track
// sources see one stable source per device.
inline const uint8_t* sacnCid() {
    static uint8_t cid[16] = {0};
    static bool made = false;
    if (!made) {
        uint64_t mac = ESP.getEfuseMac();
        const char tag[] = "ChromaBay";
        memcpy(cid, tag, 9);
        for (int i = 0; i < 6; i++) cid[10 + i] = (uint8_t)(mac >> (8 * i));
        made = true;
    }
    return cid;
}

} // namespace NetOut

// The bus. Same shape as the NeoPixelBus calls LedWrapper makes: Begin, Show, CanShow,
// Dirty, SetLuminance, SetPixelColor, GetPixelColor, PixelsSize.
class NetOutputBus {
public:
    NetOutputBus(uint16_t count, uint8_t proto, const char* host, uint16_t port, uint32_t offset)
        : _proto(proto), _port(port ? port : NetOut::defaultPort(proto)), _offset(offset) {
        _px.assign((size_t)count * 3, 0);
        strncpy(_host, host ? host : "", sizeof(_host) - 1);
        NetOut::totalPixels() += count;
    }
    ~NetOutputBus() { if (!_held) NetOut::totalPixels() -= (uint32_t)(_px.size() / 3); }
    NetOutputBus(const NetOutputBus&) = delete;
    NetOutputBus& operator=(const NetOutputBus&) = delete;

    void Begin() { _slot = NetOut::acquire(_host); }
    bool CanShow() const { return true; }
    void Dirty() {}
    void SetLuminance(uint8_t b) { _lum = b; }

    void SetPixelColor(uint16_t i, const RgbColor& c) {
        if ((size_t)i * 3 + 2 >= _px.size()) return;
        uint8_t* p = &_px[(size_t)i * 3];
        // Like NeoPixelBusLg: luminance applies as the pixel is set.
        p[0] = scale(c.R); p[1] = scale(c.G); p[2] = scale(c.B);
    }
    RgbColor GetPixelColor(uint16_t i) const {
        if ((size_t)i * 3 + 2 >= _px.size()) return RgbColor(0);
        const uint8_t* p = &_px[(size_t)i * 3];
        return RgbColor(p[0], p[1], p[2]);
    }
    size_t PixelsSize() const { return _px.size(); }

    int slot() const { return _slot; }
    uint32_t framesSent() const { return _frames; }

    // Held: there's no memory to render this strip, so send nothing. (Sending black would keep
    // the target in streaming mode, dark, when it could be showing its own pattern.)
    // It leaves the send budget too, so it doesn't slow the strips that are sending.
    void setHeld(bool h) {
        if (h == _held) return;
        _held = h;
        const uint32_t px = (uint32_t)(_px.size() / 3);
        if (h) NetOut::totalPixels() -= px; else NetOut::totalPixels() += px;
    }
    bool held() const { return _held; }

    void Show(bool /*consistent*/ = false) {
#if NETOUT_ENABLED
        if (_held || !NetOut::linkUp() || _px.empty()) return;
        // Over budget: send only on the first frame of each interval. A shared time bucket,
        // not a per-strip timer, so all networked strips send the same frames.
        const uint32_t iv = NetOut::sendIntervalMs();
        if (iv) {
            const uint32_t bucket = millis() / iv;
            if (bucket == _lastBucket) return;
            _lastBucket = bucket;
        }
        uint32_t ip = NetOut::ipOf(_slot);
        if (!ip) return;
        IPAddress dst(ip);
        bool ok = true;
        if (_proto == NetOut::ARTNET) ok = sendArtNet(dst);
        else if (_proto == NetOut::SACN) ok = sendSacn(dst);
        else ok = sendDdp(dst);
        if (ok) _frames++;
        else NetOut::sendFailed(_slot);
#endif
    }

private:
    char _host[64] = {0};
    uint8_t _proto;
    uint16_t _port;
    uint32_t _offset;      // DDP: first pixel at the target; Art-Net/sACN: first universe
    std::vector<uint8_t> _px;
    uint8_t _lum = 255;
    int _slot = -1;
    uint8_t _seq = 0;
    uint32_t _frames = 0;
    uint32_t _lastBucket = 0xFFFFFFFF;
    bool _held = false;

    inline uint8_t scale(uint8_t v) const { return _lum == 255 ? v : (uint8_t)(((uint16_t)v * (_lum + 1)) >> 8); }

#if NETOUT_ENABLED
    bool sendDdp(const IPAddress& dst) {
        // 480 RGB pixels (1440 bytes) per packet keeps each one inside a single WiFi frame.
        static const size_t kMax = 1440;
        uint8_t hdr[10];
        _seq = (_seq % 15) + 1; // 1..15; 0 means "sequence unused"
        size_t total = _px.size();
        bool ok = true;
        for (size_t at = 0; at < total; at += kMax) {
            size_t len = total - at < kMax ? total - at : kMax;
            bool last = at + len >= total;
            uint32_t byteOff = _offset * 3u + (uint32_t)at;
            hdr[0] = 0x40 | (last ? 0x01 : 0x00);      // v1, PUSH on the frame's last packet
            hdr[1] = _seq;
            hdr[2] = 0x0B;                            // RGB, 8 bits per channel
            hdr[3] = 1;                               // default output device
            hdr[4] = byteOff >> 24; hdr[5] = byteOff >> 16; hdr[6] = byteOff >> 8; hdr[7] = byteOff;
            hdr[8] = len >> 8; hdr[9] = len;
            WiFiUDP& u = NetOut::socket();
            if (!u.beginPacket(dst, _port)) { ok = false; break; }
            u.write(hdr, sizeof(hdr));
            u.write(&_px[at], len);
            if (!u.endPacket()) ok = false;
        }
        return ok;
    }

    bool sendArtNet(const IPAddress& dst) {
        static const size_t kUni = 510; // 170 RGB pixels per universe
        uint8_t hdr[18];
        _seq = _seq == 255 ? 1 : _seq + 1;
        size_t total = _px.size();
        bool ok = true;
        uint32_t uni = _offset;
        WiFiUDP& u = NetOut::socket();
        for (size_t at = 0; at < total; at += kUni, uni++) {
            size_t len = total - at < kUni ? total - at : kUni;
            memcpy(hdr, "Art-Net\0", 8);
            hdr[8] = 0x00; hdr[9] = 0x50;                 // OpDmx, little-endian
            hdr[10] = 0; hdr[11] = 14;                    // protocol 14
            hdr[12] = _seq; hdr[13] = 0;                  // sequence, physical
            hdr[14] = uni & 0xFF; hdr[15] = (uni >> 8) & 0x7F;
            size_t padded = len + (len & 1);              // DMX length must be even
            hdr[16] = padded >> 8; hdr[17] = padded;
            if (!u.beginPacket(dst, _port)) { ok = false; break; }
            u.write(hdr, sizeof(hdr));
            u.write(&_px[at], len);
            if (padded != len) u.write((uint8_t)0);
            if (!u.endPacket()) ok = false;
        }
        // ArtSync: the universes above are one frame (receivers that honour it show them together).
        uint8_t sync[14] = { 'A','r','t','-','N','e','t',0, 0x00, 0x52, 0, 14, 0, 0 };
        if (ok && u.beginPacket(dst, _port)) { u.write(sync, sizeof(sync)); u.endPacket(); }
        return ok;
    }

    bool sendSacn(const IPAddress& dst) {
        static const size_t kUni = 510;
        uint8_t p[126];
        _seq++;
        size_t total = _px.size();
        bool ok = true;
        uint32_t uni = _offset == 0 ? 1 : _offset; // sACN universes start at 1
        WiFiUDP& u = NetOut::socket();
        for (size_t at = 0; at < total; at += kUni, uni++) {
            size_t len = total - at < kUni ? total - at : kUni;
            uint16_t full = (uint16_t)(126 + len);
            memset(p, 0, sizeof(p));
            p[1] = 0x10;                                            // preamble size
            memcpy(p + 4, "ASC-E1.17\0\0\0", 12);
            uint16_t fl = 0x7000 | (uint16_t)(full - 16); p[16] = fl >> 8; p[17] = fl;
            p[21] = 0x04;                                           // root vector: data
            memcpy(p + 22, NetOut::sacnCid(), 16);
            fl = 0x7000 | (uint16_t)(full - 38); p[38] = fl >> 8; p[39] = fl;
            p[43] = 0x02;                                           // framing vector: data
            strncpy((char*)p + 44, "ChromaBay", 63);
            p[108] = 100;                                           // priority
            p[111] = _seq;
            p[113] = uni >> 8; p[114] = uni;
            fl = 0x7000 | (uint16_t)(full - 115); p[115] = fl >> 8; p[116] = fl;
            p[117] = 0x02; p[118] = 0xA1;                           // DMP set property, address type
            p[122] = 0x01;                                          // address increment 1
            uint16_t cnt = (uint16_t)(len + 1); p[123] = cnt >> 8; p[124] = cnt;
            p[125] = 0;                                             // DMX start code
            if (!u.beginPacket(dst, _port)) { ok = false; break; }
            u.write(p, sizeof(p));
            u.write(&_px[at], len);
            if (!u.endPacket()) ok = false;
        }
        return ok;
    }
#endif
};
