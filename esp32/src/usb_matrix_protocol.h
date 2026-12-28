#pragma once
// The wire format of the "LOY SPACE" USB LED matrix (32x32, BLE name YS..., USB ID EEEE:3333),
// and the encoder that turns frames into it. No Arduino or ESP-IDF in here: the host test
// (esp32/test/usb_matrix_test.cpp) runs this same code against a model of the matrix.
//
// Packet:  AA 55 FF FF | len u16 = payload + 6 | seq u16 | C1 | type | payload | sum16
//          (little endian; the sum is over every byte before it). type 2 = set. The matrix
//          answers each packet with the same seq, type 0x82, payload 00 when it took it.
// Payload: tag-length-value items. Lengths: one byte under 128, 81 n under 256, else 82 lo hi.
//   30 01 90   draw mode on (the screen is ours)      30 01 65   back to its own playlist
//   32 0D 01 R G B 00 x0 y0 x1 y1        filled rectangle, inclusive corners, u16 each
//   32 L  00 R G B x0 y0 x1 y1 rows...   one-color bitmap, MSB first, rows padded to bytes
// The matrix has no "here is a frame" command, so a frame is the pixels that changed, grouped by
// color, each group as whichever of the two takes fewer bytes.
#include <cstdint>
#include <cstring>
#include <cstddef>

namespace UsbMatrix {

static const int W = 32, H = 32, PIXELS = W * H;
static const size_t MAX_PACKET = 1200;            // the matrix refuses anything longer
static const size_t HEADER = 10, TRAILER = 2;
static const size_t MAX_PAYLOAD = 1150;
static const size_t MAX_ITEM = 3 + 12 + H * W / 8; // a full-screen bitmap

static const uint8_t DRAW_MODE_ON[3] = {0x30, 0x01, 0x90};
static const uint8_t DRAW_MODE_OFF[3] = {0x30, 0x01, 0x65};

// Wrap the payload already sitting at buf + HEADER. Returns the packet's length.
inline size_t seal(uint8_t* buf, size_t payload, uint16_t seq, uint8_t type = 2) {
    const uint16_t len = (uint16_t)(payload + 6);
    const uint8_t head[HEADER] = {0xAA, 0x55, 0xFF, 0xFF, (uint8_t)len, (uint8_t)(len >> 8),
                                  (uint8_t)seq, (uint8_t)(seq >> 8), 0xC1, type};
    memcpy(buf, head, HEADER);
    uint16_t sum = 0;
    for (size_t i = 0; i < HEADER + payload; i++) sum += buf[i];
    buf[HEADER + payload] = (uint8_t)sum;
    buf[HEADER + payload + 1] = (uint8_t)(sum >> 8);
    return HEADER + payload + TRAILER;
}

// Collects the matrix's answers from the byte stream (they can be split or joined anywhere).
class ReplyParser {
public:
    // onReply(seq, ok) for each complete answer to a "set" packet.
    template <class F> void feed(const uint8_t* p, size_t n, F onReply) {
        while (n--) {
            if (_n == sizeof(_b)) drop(1);
            _b[_n++] = *p++;
            for (;;) {
                size_t skip = 0;
                while (skip < _n && !(_b[skip] == 0xAA && (skip + 1 >= _n || _b[skip + 1] == 0x55))) skip++;
                drop(skip);
                if (_n < 6) break;
                const size_t total = 6 + (_b[4] | _b[5] << 8);
                if (total < HEADER + TRAILER || total > sizeof(_b)) { drop(1); continue; }
                if (_n < total) break;
                uint16_t sum = 0;
                for (size_t i = 0; i < total - 2; i++) sum += _b[i];
                if (sum != (uint16_t)(_b[total - 2] | _b[total - 1] << 8)) { drop(1); continue; }
                if (_b[9] == 0x82) onReply((uint16_t)(_b[6] | _b[7] << 8), total == HEADER + 1 + TRAILER && _b[10] == 0);
                drop(total);
            }
        }
    }
    void reset() { _n = 0; }
private:
    uint8_t _b[96];
    size_t _n = 0;
    void drop(size_t k) { if (k) { _n -= k; memmove(_b, _b + k, _n); } }
};

class Encoder {
public:
    // The screen's contents are unknown: the next frame is sent whole.
    void invalidate() { _known = false; }

    // Encode `px` (PIXELS * RGB) as changes from what was sent last. Packets are built in the
    // buffers the sink hands out:
    //   uint8_t* sink.buffer()          MAX_PACKET bytes to build in; nullptr = give up
    //   bool     sink.send(payload)     that many payload bytes sit at buffer + HEADER
    // Returns false if the sink gave up; the next frame is then sent whole.
    template <class Sink> bool frame(const uint8_t* px, Sink& sink) {
        group(px);
        uint8_t* buf = nullptr;
        size_t n = 0;
        for (int g = 0; g < _groups; g++) {
            const size_t need = itemSize(g);
            // Solid runs can be split between packets; a bitmap can't.
            size_t left = need;
            Cursor c{_head[g]};
            while (left) {
                if (buf && n + (_asBitmap ? left : RECT) > MAX_PAYLOAD) {
                    if (!sink.send(n)) return fail();
                    buf = nullptr;
                }
                if (!buf) { buf = sink.buffer(); n = 0; if (!buf) return fail(); }
                if (_asBitmap) { n += putBitmap(buf + HEADER + n, px, g); left = 0; }
                else if (_solid) { n += putRect(buf + HEADER + n, px + 3 * _head[g], _x0, _y0, _x1, _y1); left = 0; }
                else {
                    int x0, x1, y;
                    c.run(_next, x0, x1, y);
                    n += putRect(buf + HEADER + n, px + 3 * _head[g], x0, y, x1, y);
                    left -= RECT;
                }
            }
        }
        if (buf && n && !sink.send(n)) return fail();
        memcpy(_shown, px, sizeof(_shown));
        _known = true;
        return true;
    }

private:
    static const size_t RECT = 15;
    static const uint16_t NONE = 0xFFFF;
    uint8_t _shown[PIXELS * 3];
    bool _known = false;
    // Changed pixels as linked lists, one per color, each in reading order.
    uint16_t _head[PIXELS], _tail[PIXELS], _next[PIXELS];
    uint16_t _table[2048];     // color hash -> group
    int _groups = 0;
    // What itemSize() worked out for the current group.
    bool _asBitmap = false, _solid = false;
    int _x0 = 0, _y0 = 0, _x1 = 0, _y1 = 0;

    struct Cursor {
        uint16_t at;
        // The next horizontal run of neighbors.
        void run(const uint16_t* next, int& x0, int& x1, int& y) {
            x0 = x1 = at % W; y = at / W;
            uint16_t p = at;
            at = next[p];
            while (at != NONE && at == p + 1 && at / W == y) { p = at; x1++; at = next[p]; }
        }
    };

    bool fail() { _known = false; return false; }

    void group(const uint8_t* px) {
        memset(_table, 0xFF, sizeof(_table));
        _groups = 0;
        for (int i = 0; i < PIXELS; i++) {
            const uint8_t* c = px + 3 * i;
            if (_known && !memcmp(c, _shown + 3 * i, 3)) continue;
            const uint32_t key = (uint32_t)c[0] << 16 | c[1] << 8 | c[2];
            uint32_t h = (key * 2654435761u) >> 21;
            while (_table[h] != NONE && memcmp(px + 3 * _head[_table[h]], c, 3)) h = (h + 1) & 2047;
            _next[i] = NONE;
            if (_table[h] == NONE) { _table[h] = (uint16_t)_groups; _head[_groups] = _tail[_groups] = (uint16_t)i; _groups++; }
            else { const int g = _table[h]; _next[_tail[g]] = (uint16_t)i; _tail[g] = (uint16_t)i; }
        }
    }

    size_t itemSize(int g) {
        int count = 0, runs = 0, prev = -2;
        _x0 = W; _y0 = H; _x1 = _y1 = 0;
        for (uint16_t i = _head[g]; i != NONE; i = _next[i]) {
            const int x = i % W, y = i / W;
            if (x < _x0) _x0 = x;
            if (x > _x1) _x1 = x;
            if (y < _y0) _y0 = y;
            if (y > _y1) _y1 = y;
            if (i != prev + 1 || x == 0) runs++;
            prev = i; count++;
        }
        const size_t value = 12 + (size_t)((_x1 - _x0) / 8 + 1) * (_y1 - _y0 + 1);
        const size_t bitmap = value + (value < 128 ? 2 : 3);
        _solid = count == (_x1 - _x0 + 1) * (_y1 - _y0 + 1);
        _asBitmap = !_solid && bitmap < runs * RECT;
        return _solid ? RECT : _asBitmap ? bitmap : runs * RECT;
    }

    static uint8_t* put16(uint8_t* p, int v) { *p++ = (uint8_t)v; *p++ = (uint8_t)(v >> 8); return p; }

    static size_t putRect(uint8_t* p, const uint8_t* rgb, int x0, int y0, int x1, int y1) {
        *p++ = 0x32; *p++ = 0x0D; *p++ = 0x01;
        *p++ = rgb[0]; *p++ = rgb[1]; *p++ = rgb[2]; *p++ = 0;
        put16(put16(put16(put16(p, x0), y0), x1), y1);
        return RECT;
    }

    size_t putBitmap(uint8_t* p, const uint8_t* px, int g) const {
        uint8_t* const start = p;
        const int stride = (_x1 - _x0) / 8 + 1;
        const size_t rows = (size_t)stride * (_y1 - _y0 + 1), value = 12 + rows;
        const uint8_t* rgb = px + 3 * _head[g];
        *p++ = 0x32;
        if (value >= 128) *p++ = 0x81;   // a bitmap here never reaches 256
        *p++ = (uint8_t)value;
        *p++ = 0x00;
        *p++ = rgb[0]; *p++ = rgb[1]; *p++ = rgb[2];
        p = put16(put16(put16(put16(p, _x0), _y0), _x1), _y1);
        memset(p, 0, rows);
        for (uint16_t i = _head[g]; i != NONE; i = _next[i])
            p[(i / W - _y0) * stride + (i % W - _x0) / 8] |= 0x80 >> ((i % W - _x0) & 7);
        return (size_t)(p - start) + rows;
    }
};

} // namespace UsbMatrix
