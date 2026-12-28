// Host test of the USB matrix encoder (esp32/src/usb_matrix_protocol.h): what it sends, drawn by a
// model of the matrix, must be the frame that went in.
//   c++ -std=c++17 -O1 -Wall esp32/test/usb_matrix_test.cpp -o /tmp/t && /tmp/t
#include "../src/usb_matrix_protocol.h"
#include <cstdio>
#include <cstdlib>
#include <cmath>
#include <vector>
using namespace UsbMatrix;

static int fails = 0;
#define CHECK(c, ...) do { if (!(c)) { fails++; printf("FAIL %s:%d ", __FILE__, __LINE__); printf(__VA_ARGS__); printf("\n"); } } while (0)

// Draws packets the way the matrix does, checking the framing as it goes.
struct Matrix {
    uint8_t px[PIXELS * 3];
    uint8_t buf[MAX_PACKET + 64];
    uint16_t seq = 0;
    size_t bytes = 0, packets = 0;
    int giveUpAfter = -1;
    Matrix() { memset(px, 0xEE, sizeof(px)); }
    uint8_t* buffer() { return giveUpAfter == 0 ? nullptr : buf; }
    bool send(size_t payload) {
        if (giveUpAfter > 0) giveUpAfter--;
        CHECK(payload && payload <= MAX_PAYLOAD, "payload %zu", payload);
        const size_t n = seal(buf, payload, ++seq);
        CHECK(n <= MAX_PACKET, "packet %zu", n);
        take(buf, n);
        bytes += n; packets++;
        return true;
    }
    void take(const uint8_t* b, size_t n) {
        CHECK(b[0] == 0xAA && b[1] == 0x55 && 6u + (b[4] | b[5] << 8) == n && b[8] == 0xC1 && b[9] == 2, "header");
        uint16_t s = 0; for (size_t i = 0; i + 2 < n; i++) s += b[i];
        CHECK(s == (b[n - 2] | b[n - 1] << 8), "sum");
        const uint8_t *p = b + HEADER, *end = b + n - TRAILER;
        while (p < end) {
            CHECK(*p == 0x32, "tag %02x", *p); if (*p++ != 0x32) return;
            size_t len = *p++;
            if (len == 0x81) { len = *p++; CHECK(len >= 128, "long form for %zu", len); }
            else CHECK(len < 128, "length byte %zu", len);
            const uint8_t* v = p; p += len;
            CHECK(p <= end, "item runs past the packet"); if (p > end) return;
            const uint8_t* rgb = v + 1;
            const uint8_t* q = v + (v[0] == 1 ? 5 : 4);
            const int x0 = q[0] | q[1] << 8, y0 = q[2] | q[3] << 8, x1 = q[4] | q[5] << 8, y1 = q[6] | q[7] << 8;
            CHECK(x0 <= x1 && y0 <= y1 && x1 < W && y1 < H, "box %d %d %d %d", x0, y0, x1, y1);
            const int stride = (x1 - x0 + 8) / 8;
            CHECK(len == (v[0] == 1 ? 13u : 12u + stride * (y1 - y0 + 1)), "length %zu", len);
            for (int y = y0; y <= y1; y++) for (int x = x0; x <= x1; x++)
                if (v[0] == 1 || q[8 + (y - y0) * stride + (x - x0) / 8] & (0x80 >> ((x - x0) & 7)))
                    memcpy(px + 3 * (y * W + x), rgb, 3);
        }
    }
};

typedef std::vector<uint8_t> Frame;
template <class F> static Frame make(F f) {
    Frame v(PIXELS * 3);
    for (int i = 0; i < PIXELS; i++) { const uint32_t c = f(i % W, i / W); v[3 * i] = c >> 16; v[3 * i + 1] = c >> 8; v[3 * i + 2] = c; }
    return v;
}
static size_t show(Encoder& e, Matrix& m, const Frame& f, const char* what) {
    const size_t before = m.bytes;
    CHECK(e.frame(f.data(), m), "%s: gave up", what);
    CHECK(!memcmp(m.px, f.data(), f.size()), "%s: picture differs", what);
    return m.bytes - before;
}

int main() {
    static Encoder e; static Matrix m;
    CHECK(show(e, m, make([](int, int) { return 0; }), "black") == 27, "black isn't one rectangle");
    CHECK(show(e, m, make([](int, int) { return 0; }), "same again") == 0, "an unchanged frame sent something");
    CHECK(show(e, m, make([](int x, int y) { return x == 5 && y == 9 ? 0x123456 : 0; }), "one pixel") == 27, "one pixel");
    show(e, m, make([](int x, int y) { return (x + y) & 1 ? 0xFF0000 : 0; }), "checkerboard");
    show(e, m, make([](int x, int y) { return (x ^ y) & 4 ? 0x00FF00 : 0x0000FF; }), "blocks");
    // Every pixel its own color: the worst case. 15 bytes a pixel plus framing.
    const size_t worst = show(e, m, make([](int x, int y) { return (y * W + x) * 4099 + 1; }), "all different");
    CHECK(worst < 16 * 1024, "all different took %zu bytes", worst);
    show(e, m, make([](int x, int y) { return y == 3 ? 0xABCDEF : x == 31 ? 0xABCDEF : 0; }), "row and right edge");

    // Colors that land on the same hash slot, and frames where little, some or everything changes.
    srand(1);
    Frame f = make([](int, int) { return 0; });
    for (int k = 0; k < 3000; k++) {
        const int colors = 1 << (rand() % 12), change = 1 + rand() % PIXELS;
        for (int j = 0; j < change; j++) { const int i = rand() % PIXELS, c = (rand() % colors) * 2048; f[3 * i] = c >> 16; f[3 * i + 1] = c >> 8; f[3 * i + 2] = c; }
        show(e, m, f, "random");
        if (fails > 10) break;
    }
    // Smooth moving color, as patterns make it: the size decides the frame rate.
    size_t total = 0;
    for (int t = 0; t < 100; t++) {
        const Frame p = make([t](int x, int y) {
            const float v = sinf(x / 5.f + t * .05f) + sinf(y / 4.f - t * .04f) + sinf((x + y) / 6.f + t * .03f);
            auto ch = [v](float o) { return (uint32_t)(127 + 120 * sinf(v * 2 + o)); };
            return ch(0) << 16 | ch(2.1f) << 8 | ch(4.2f);
        });
        total += show(e, m, p, "plasma");
    }
    printf("plasma: %zu bytes a frame\n", total / 100);

    // Giving up halfway (unplugged) must not leave the encoder believing the rest was drawn.
    const Frame d = make([](int x, int y) { return (y * W + x) * 997 + 5; });
    m.giveUpAfter = 3;
    CHECK(!e.frame(d.data(), m), "didn't notice the sink giving up");
    m.giveUpAfter = -1;
    memset(m.px, 0x11, sizeof(m.px)); // it was power cycled meanwhile
    show(e, m, d, "after a break");

    // Replies: split anywhere, with noise around them.
    std::vector<uint8_t> in = {0x00, 0xAA, 0x13};
    auto reply = [&in](uint16_t seq, uint8_t code) {
        uint8_t b[16]; b[HEADER] = code; const size_t n = seal(b, 1, seq, 0x82); in.insert(in.end(), b, b + n);
    };
    reply(7, 0); reply(8, 3); in.push_back(0xAA); reply(0xAA55, 0);
    for (size_t step = 1; step < 20; step++) {
        ReplyParser r; std::vector<int> got;
        for (size_t i = 0; i < in.size(); i += step)
            r.feed(&in[i], in.size() - i < step ? in.size() - i : step, [&](uint16_t s, bool ok) { got.push_back(s * 2 + ok); });
        CHECK(got == (std::vector<int>{15, 16, 0xAA55 * 2 + 1}), "replies in steps of %zu: got %zu", step, got.size());
    }
    printf(fails ? "%d failed\n" : "all passed\n", fails);
    return fails ? 1 : 0;
}
