#pragma once
// A plain-HTTP GET for peers on the LAN (layout documents, WLED's info and ledmap).
//
// Not HTTPClient: that class costs ~20 KB of flash for redirects, auth, keep-alive and TLS
// plumbing none of these requests use, and the C3's 1.75 MB app slot has no such room. Asking
// for HTTP/1.0 means the server may not answer chunked and closes the connection when done, so
// the body is simply everything after the headers.
#include <Arduino.h>
#include <WiFi.h>
#include <vector>

namespace NetHttp {

/**
 * GET http://host:port/path. Returns the status code (-1: no connection or no valid answer) and
 * fills `body` with up to `maxBytes`; a longer body is a failure (-2). Blocks up to timeoutMs:
 * call it from a worker task.
 */
inline int get(const String& host, uint16_t port, const char* path, std::vector<uint8_t>& body,
               size_t maxBytes, uint32_t timeoutMs = 3000) {
    body.clear();
    WiFiClient c;
    if (!c.connect(host.c_str(), port, (int32_t)timeoutMs)) return -1;
    c.print(String("GET ") + path + " HTTP/1.0\r\nHost: " + host + "\r\nConnection: close\r\n\r\n");

    const uint32_t t0 = millis();
    String line;
    int code = -1;
    bool headersDone = false;
    long contentLength = -1;
    while ((uint32_t)(millis() - t0) < timeoutMs) {
        int a = c.available();
        if (a <= 0) {
            if (!c.connected()) break;
            delay(2);
            continue;
        }
        if (!headersDone) {
            char ch = (char)c.read();
            if (ch == '\r') continue;
            if (ch != '\n') { if (line.length() < 256) line += ch; continue; }
            if (code < 0) {
                // "HTTP/1.x 200 OK"
                int sp = line.indexOf(' ');
                code = sp > 0 ? line.substring(sp + 1).toInt() : 0;
                if (code <= 0) return -1;
            } else if (line.length() == 0) {
                headersDone = true;
                if (contentLength > (long)maxBytes) return -2;
                if (contentLength >= 0) body.reserve((size_t)contentLength);
            } else if (line.length() > 15 && line.substring(0, 15).equalsIgnoreCase("content-length:")) {
                contentLength = line.substring(15).toInt();
            }
            line = "";
            continue;
        }
        size_t room = maxBytes - body.size();
        if (room == 0) return -2;
        size_t old = body.size();
        size_t n = std::min((size_t)a, room);
        body.resize(old + n);
        n = c.read(body.data() + old, n);
        body.resize(old + n);
        if (contentLength >= 0 && (long)body.size() >= contentLength) break;
    }
    c.stop();
    if (!headersDone) return -1;
    if (contentLength >= 0 && (long)body.size() < contentLength) return -1;  // cut short
    return code;
}

/** The same, as text. */
inline int getText(const String& host, uint16_t port, const char* path, String& out, size_t maxBytes, uint32_t timeoutMs = 3000) {
    std::vector<uint8_t> b;
    int code = get(host, port, path, b, maxBytes, timeoutMs);
    out = "";
    if (code > 0 && !b.empty()) { out.reserve(b.size()); for (uint8_t ch : b) out += (char)ch; }
    return code;
}

} // namespace NetHttp
