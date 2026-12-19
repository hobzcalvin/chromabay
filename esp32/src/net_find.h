#pragma once
// Find: what on this network will display pixels, for the app's network-strip picker.
//
// The app on iOS can browse Bonjour itself, but a browser can't browse anything, so the
// device does the looking and reports back over the control protocol. That way the picker
// works wherever WiFi control works.
//
// Three ways a pixel receiver makes itself known, all asked at once:
//   - mDNS _chromabay._tcp: other ChromaBays (TXT name, and leds when they advertise it).
//   - mDNS _wled._tcp: WLED, which advertises this from its own firmware.
//   - Art-Net ArtPoll: the standard discovery for DMX-over-IP. Every Art-Net node answers
//     with an ArtPollReply (name, IP, the universes it outputs), which covers most dedicated
//     pixel controllers (Falcon, PixLite, ESPixelStick, ...) and lighting nodes generally.
// sACN and DDP have no receiver discovery of their own; a device that speaks only those and
// advertises nothing has to be typed in by address.
//
// A scan runs about three seconds: the mDNS queries on a worker task (they block), the
// ArtPoll on the loop task (UDP sockets aren't shared across tasks). Results are a JSON
// array the app reads (and is notified of) on the NET_FIND endpoint.
#include <Arduino.h>
#include <vector>
#include <WiFi.h>
#include <WiFiUdp.h>
#include <ESPmDNS.h>
#include "net_http.h"
#include "net_output.h"

namespace NetFind {

struct Found {
    String name;
    String host;       // what the app should store: name.local when there is one, else the IP
    uint32_t ip = 0;
    String kind;       // "chromabay" | "wled" | "artnet"
    uint16_t leds = 0; // 0 = unknown
    uint16_t universe = 0; // Art-Net: the first universe it outputs
};

static const uint32_t SCAN_MS = 3000;
static const uint16_t ARTNET_PORT = 6454;

inline portMUX_TYPE* mux() { static portMUX_TYPE m = portMUX_INITIALIZER_UNLOCKED; return &m; }
inline std::vector<Found>& found() { static std::vector<Found> f; return f; }
inline volatile bool& scanning() { static volatile bool s = false; return s; }
inline volatile bool& mdnsDone() { static volatile bool d = true; return d; }
inline uint32_t& scanStartMs() { static uint32_t t = 0; return t; }
inline uint32_t& selfIp() { static uint32_t ip = 0; return ip; }

// Called when a scan completes, with the JSON to send (the endpoint's notify).
using DoneFn = void (*)(const String& json);
inline DoneFn& onDone() { static DoneFn f = nullptr; return f; }

inline String ipString(uint32_t ip) {
    return String(ip & 0xFF) + "." + String((ip >> 8) & 0xFF) + "." + String((ip >> 16) & 0xFF) + "." + String((ip >> 24) & 0xFF);
}

inline String jsonEsc(const String& s) {
    String o;
    for (size_t i = 0; i < s.length(); i++) {
        char c = s[i];
        if (c == '"' || c == '\\') { o += '\\'; o += c; }
        else if ((uint8_t)c < 0x20) o += ' ';
        else o += c;
    }
    return o;
}

// Add or merge one result: the same IP seen two ways is one device (WLED answers both mDNS
// and ArtPoll; a ChromaBay with Art-Net on does too). The more specific kind wins.
inline void add(const Found& f) {
    if (f.ip == 0 || f.ip == selfIp()) return;
    auto rank = [](const String& k) { return k == "chromabay" ? 3 : k == "wled" ? 2 : 1; };
    portENTER_CRITICAL(mux());
    for (auto& e : found()) {
        if (e.ip != f.ip) continue;
        if (rank(f.kind) > rank(e.kind)) { e.kind = f.kind; if (f.host.length()) e.host = f.host; if (f.name.length()) e.name = f.name; }
        if (!e.leds && f.leds) e.leds = f.leds;
        if (!e.universe && f.universe) e.universe = f.universe;
        if (!e.name.length()) e.name = f.name;
        portEXIT_CRITICAL(mux());
        return;
    }
    found().push_back(f);
    portEXIT_CRITICAL(mux());
}

inline String toJson() {
    String j = "{\"scanning\":";
    j += scanning() ? "true" : "false";
    j += ",\"link\":";
    j += NetOut::linkUp() ? "true" : "false";
    j += ",\"found\":[";
    portENTER_CRITICAL(mux());
    std::vector<Found> copy = found();
    portEXIT_CRITICAL(mux());
    for (size_t i = 0; i < copy.size(); i++) {
        const Found& f = copy[i];
        if (i) j += ',';
        j += "{\"name\":\"" + jsonEsc(f.name) + "\",\"host\":\"" + jsonEsc(f.host) + "\",\"ip\":\"" + ipString(f.ip) +
             "\",\"kind\":\"" + f.kind + "\"";
        if (f.leds) j += ",\"leds\":" + String(f.leds);
        if (f.kind == "artnet") j += ",\"uni\":" + String(f.universe);
        j += '}';
    }
    j += "]}";
    return j;
}

// ---- mDNS (worker task) ----------------------------------------------------------------
inline void browse(const char* service, const char* kind) {
    int n = MDNS.queryService(service, "tcp");
    for (int i = 0; i < n; i++) {
        Found f;
        f.kind = kind;
        f.ip = (uint32_t)MDNS.IP(i);
        String h = MDNS.hostname(i);
        f.host = h.length() ? (h.endsWith(".local") ? h : h + ".local") : ipString(f.ip);
        f.name = MDNS.hasTxt(i, "name") ? MDNS.txt(i, "name") : h;
        if (MDNS.hasTxt(i, "leds")) f.leds = (uint16_t)MDNS.txt(i, "leds").toInt();
        add(f);
    }
}

inline void mdnsTask(void*) {
    browse("chromabay", "chromabay");
    browse("wled", "wled");
    mdnsDone() = true;
    vTaskDelete(nullptr);
}

// ---- Art-Net (loop task) ---------------------------------------------------------------
// ArtPollReply: IP at 10, ShortName at 26 (18), LongName at 44 (64), NetSwitch 18, SubSwitch
// 19, SwOut[0] at 190. Only the fields a picker needs are read.
inline void onArtPollReply(const uint8_t* p, int r) {
    if (r < 207) return;
    Found f;
    f.kind = "artnet";
    f.ip = (uint32_t)p[10] | ((uint32_t)p[11] << 8) | ((uint32_t)p[12] << 16) | ((uint32_t)p[13] << 24);
    char sn[19] = {0}; memcpy(sn, p + 26, 18);
    char ln[65] = {0}; memcpy(ln, p + 44, 64);
    f.name = ln[0] ? String(ln) : String(sn);
    f.host = ipString(f.ip);
    f.universe = (uint16_t)(((p[18] & 0x7F) << 8) | ((p[19] & 0x0F) << 4) | (p[190] & 0x0F));
    add(f);
}

// Our own answer to someone else's ArtPoll, so lighting software (and other ChromaBays'
// Find) sees this device. Sent only while it listens for Art-Net.
inline void sendArtPollReply(WiFiUDP& u, const IPAddress& to, const String& name, uint16_t universe) {
    uint8_t p[239];
    memset(p, 0, sizeof(p));
    memcpy(p, "Art-Net\0", 8);
    p[8] = 0x00; p[9] = 0x21;                                   // OpPollReply
    IPAddress me = WiFi.localIP();
    p[10] = me[0]; p[11] = me[1]; p[12] = me[2]; p[13] = me[3];
    p[14] = ARTNET_PORT & 0xFF; p[15] = ARTNET_PORT >> 8;       // port, little-endian
    p[18] = (universe >> 8) & 0x7F;                             // NetSwitch
    p[19] = (universe >> 4) & 0x0F;                             // SubSwitch
    p[23] = 0xD0;                                               // Status1: normal
    String s = name.length() ? name : String("ChromaBay");
    strncpy((char*)p + 26, s.c_str(), 17);
    strncpy((char*)p + 44, (String("ChromaBay ") + s).c_str(), 63);
    strncpy((char*)p + 108, "#0001 [0000] ChromaBay pixels", 63);
    p[173] = 1;                                                 // NumPorts (lo)
    p[174] = 0x80;                                              // PortTypes[0]: output, DMX512
    p[182] = 0x80;                                              // GoodOutput[0]: data
    p[190] = universe & 0x0F;                                   // SwOut[0]
    uint64_t mac = ESP.getEfuseMac();
    for (int i = 0; i < 6; i++) p[201 + i] = (uint8_t)(mac >> (8 * i));
    p[207] = me[0]; p[208] = me[1]; p[209] = me[2]; p[210] = me[3]; // BindIp
    p[211] = 1;                                                 // BindIndex
    if (u.beginPacket(to, ARTNET_PORT)) { u.write(p, sizeof(p)); u.endPacket(); }
}

// The socket on 6454 while a scan needs one and the stream receiver isn't using that port
// (when it is, RtStream forwards ArtPollReplies to onArtPollReply()).
inline WiFiUDP& ownSocket() { static WiFiUDP u; return u; }
inline bool& ownOpen() { static bool o = false; return o; }

/** Start a scan (no-op if one is running). `artnetPortTaken`: the stream receiver owns 6454. */
inline void start(bool artnetPortTaken) {
    if (scanning()) return;
    portENTER_CRITICAL(mux());
    found().clear();
    portEXIT_CRITICAL(mux());
    scanStartMs() = millis();
    if (!NetOut::linkUp()) {
        scanning() = false;
        if (onDone()) onDone()(toJson());
        return;
    }
    scanning() = true;
    selfIp() = (uint32_t)WiFi.localIP();
    mdnsDone() = false;
    if (xTaskCreate(mdnsTask, "netfind-mdns", 6144, nullptr, 1, nullptr) != pdPASS) mdnsDone() = true;
    if (!artnetPortTaken && !ownOpen()) ownOpen() = ownSocket().begin(ARTNET_PORT);
    // ArtPoll, to the subnet broadcast: "Art-Net\0", OpPoll 0x2000, protocol 14, flags, priority.
    uint8_t poll[14] = { 'A','r','t','-','N','e','t',0, 0x00, 0x20, 0, 14, 0x00, 0x00 };
    WiFiUDP& u = NetOut::socket();
    IPAddress bc = WiFi.broadcastIP();
    if (u.beginPacket(bc, ARTNET_PORT)) { u.write(poll, sizeof(poll)); u.endPacket(); }
}

/** Poll from loop(): collects ArtPollReplies on our own socket and finishes the scan. */
inline void tick() {
    if (ownOpen()) {
        uint8_t buf[300];
        int n;
        while ((n = ownSocket().parsePacket()) > 0) {
            int r = ownSocket().read(buf, sizeof(buf));
            if (r >= 10 && memcmp(buf, "Art-Net", 7) == 0 && buf[8] == 0x00 && buf[9] == 0x21) onArtPollReply(buf, r);
        }
    }
    if (scanning() && (uint32_t)(millis() - scanStartMs()) >= SCAN_MS && mdnsDone()) {
        scanning() = false;
        if (ownOpen()) { ownSocket().stop(); ownOpen() = false; }
        if (onDone()) onDone()(toJson());
    }
}

// ---- Shape of a target -----------------------------------------------------------------
// "Copy shape from target": ask a ChromaBay for its layout document, or a WLED for its LED
// count and matrix size. HTTP blocks, so it runs on a worker task; the answer goes out through
// onDone() as {"shape":{...}} (or {"shape":null,"host":...} when the target didn't say).
inline String& shapeHost() { static String h; return h; }
inline String& shapeResult() { static String r; return r; }
inline volatile bool& shapeReady() { static volatile bool r = false; return r; }

// The value after "key": in a flat JSON text (enough for WLED's info, without a JSON parser).
inline long jsonNumberAfter(const String& s, const char* key, int from = 0) {
    String k = String("\"") + key + "\":";
    int i = s.indexOf(k, from);
    if (i < 0) return -1;
    return s.substring(i + k.length()).toInt();
}

// Answers go to the app over the WebSocket (a WiFi boot has no BLE), whose frames carry up
// to 64 KB; these caps keep the whole answer under that.
static const size_t SHAPE_DOC_MAX = 40000, SHAPE_INFO_MAX = 8000, SHAPE_LEDMAP_MAX = 20000;

inline void shapeTask(void*) {
    String host = shapeHost();
    String out;
    String doc;
    // A ChromaBay serves its layout document (custom layouts included) on 8081.
    int code = NetHttp::getText(host, 8081, "/layout", doc, SHAPE_DOC_MAX);
    if (code == 200 && doc.startsWith("{")) {
        out = "{\"shape\":" + doc + ",\"host\":\"" + jsonEsc(host) + "\",\"kind\":\"chromabay\"}";
    } else {
        String info;
        code = NetHttp::getText(host, 80, "/json/info", info, SHAPE_INFO_MAX);
        long count = code == 200 ? jsonNumberAfter(info, "count", info.indexOf("\"leds\"")) : -1;
        if (count > 0) {
            long w = jsonNumberAfter(info, "w", info.indexOf("\"matrix\""));
            long h = jsonNumberAfter(info, "h", info.indexOf("\"matrix\""));
            out = "{\"shape\":{\"strips\":[{\"num\":" + String(count);
            if (w > 0 && h > 0 && info.indexOf("\"matrix\"") >= 0) out += ",\"w\":" + String(w) + ",\"h\":" + String(h);
            out += "}]}";
            // WLED's custom layout, if it has one: passed through for the app to read.
            String ledmap;
            if (NetHttp::getText(host, 80, "/ledmap.json", ledmap, SHAPE_LEDMAP_MAX) == 200) {
                ledmap.trim();
                if (ledmap.startsWith("{") && ledmap.endsWith("}")) out += ",\"ledmap\":" + ledmap;
            }
            out += ",\"host\":\"" + jsonEsc(host) + "\",\"kind\":\"wled\"}";
        } else {
            out = "{\"shape\":null,\"host\":\"" + jsonEsc(host) + "\"}";
        }
    }
    shapeResult() = out;
    shapeReady() = true;
    vTaskDelete(nullptr);
}

inline void fetchShape(const String& host) {
    if (!NetOut::linkUp()) { if (onDone()) onDone()("{\"shape\":null,\"host\":\"" + jsonEsc(host) + "\",\"link\":false}"); return; }
    shapeHost() = host;
    shapeReady() = false;
    if (xTaskCreate(shapeTask, "netfind-shape", 8192, nullptr, 1, nullptr) != pdPASS && onDone())
        onDone()("{\"shape\":null,\"host\":\"" + jsonEsc(host) + "\"}");
}

/** Poll from loop(): delivers a finished shape fetch. */
inline void tickShape() {
    if (shapeReady()) { shapeReady() = false; if (onDone()) onDone()(shapeResult()); }
}

} // namespace NetFind
