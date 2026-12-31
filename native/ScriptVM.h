#pragma once
// ChromaScript virtual machine: runs the bytecode the app's compiler produces
// (src/lib/script/, language reference in documentation/CHROMASCRIPT.md).
//
// The app does all the hard work: parsing, type checking, inlining every function call,
// expanding hydra-style texture chains into plain per-pixel math, folding constants, hoisting
// everything that doesn't change from pixel to pixel out of the pixel loop, and allocating
// registers. What reaches the device is a flat list of float register ops in four sections:
//
//   init   once, when the program loads (initial values of `var` state)
//   frame  once per frame (the `frame { }` block and top-level `let`s)
//   prep   once per render call (pixel-invariant work hoisted out of the pixel loop)
//   pixel  once per pixel; OUT sets the pixel's colour
//
// Everything is a float register: no stack, no heap, no calls, no strings. Arrays are fixed
// float arrays sized by the program. A runaway loop can't hang the device: every section has
// an instruction budget, and running out ends that section (the pixel is black) and sets a
// status bit the app can show.
//
// Header-only C++11 so it compiles unchanged into the firmware and the WASM preview.
//
// ── Bytecode (version 1), little-endian ─────────────────────────────────────────────────
//   u8 0xC5, u8 version(1), u8 flags (FLAG_*), u8 register count
//   u8 n, n × { u8 reg, f32 value }          constants (loaded once)
//   u8 n, n × { u8 builtin id, u8 reg }      inputs the VM writes (BI_*)
//   u8 n, n × { u8 slot, u8 reg }            node params: slot 0-7 = p1..p8 (one reg),
//                                            8-11 = c1..c4 (three regs, 0..1 each)
//   u8 n, n × { u16 size }                   arrays; a size of ARR_COUNT/ARR_WIDTH/ARR_HEIGHT
//                                            sizes it to the display (pixels / columns / rows)
//   u16 init, u16 frame, u16 prep, u16 pixel  section lengths in bytes, then the code
// An instruction is an opcode byte followed by its operand bytes (see kOperands). Jump
// offsets are signed 16-bit, relative to the end of the jump instruction, within a section.

#include <stdint.h>
#include <string.h>
#include <math.h>
#include <vector>
#include <string>
#include "AudioReactive.h"
#include "HeapRoom.h"

namespace ChromaScript {

enum Flags : uint8_t {
    FLAG_IN1 = 1, FLAG_IN2 = 2, FLAG_PREV = 4, FLAG_AUDIO = 8, FLAG_MOTION = 16, FLAG_CLOCK = 32
};

// Values the VM writes into registers. Pixel ones change per pixel, the rest per render.
enum Builtin : uint8_t {
    BI_X = 0, BI_Y, BI_U, BI_V, BI_I, BI_PX, BI_PY, BI_STX, BI_STY,   // per pixel
    BI_T = 16, BI_DT, BI_WIDTH, BI_HEIGHT, BI_COUNT, BI_FRAMES,
    BI_VOLUME = 32, BI_BASS, BI_MID, BI_TREBLE, BI_BEAT, BI_BEATPHASE, BI_BPM,
    BI_GRAVX = 48, BI_GRAVY, BI_GRAVZ, BI_ACCX, BI_ACCY, BI_ACCZ, BI_TURN, BI_SHAKING, BI_SPIN, BI_TAP, BI_SHAKE,
    BI_HOUR = 64, BI_MINUTE, BI_SECOND,
};

enum Op : uint8_t {
    OP_END = 0, OP_MOV = 1,
    OP_ADD = 2, OP_SUB = 3, OP_MUL = 4, OP_DIV = 5, OP_MOD = 6, OP_POW = 7, OP_MIN = 8, OP_MAX = 9,
    OP_ATAN2 = 10, OP_STEP = 11, OP_LT = 12, OP_LE = 13, OP_EQ = 14, OP_NE = 15, OP_AND = 16, OP_OR = 17,
    OP_HASH = 18,
    OP_NEG = 32, OP_ABS = 33, OP_FLOOR = 34, OP_CEIL = 35, OP_ROUND = 36, OP_FRACT = 37, OP_SQRT = 38,
    OP_SIN = 39, OP_COS = 40, OP_TAN = 41, OP_ASIN = 42, OP_ACOS = 43, OP_ATAN = 44, OP_EXP = 45,
    OP_LOG = 46, OP_SIGN = 47, OP_NOT = 48, OP_WAVE = 49, OP_TRI = 50, /* 51 unused */ OP_LOG2 = 52,
    OP_BAND = 53, OP_RAND = 54,
    OP_SEL = 64, OP_MIX = 65, OP_CLAMP = 66, OP_SSTEP = 67, OP_PERLIN = 68, OP_FBM = 69, OP_HSV = 70,
    OP_SAMPLE = 71, OP_SQUARE = 72, OP_FMA = 73,
    OP_ALOAD = 80, OP_ASTORE = 81, OP_ALEN = 82,
    OP_JMP = 96, OP_JZ = 97, OP_JNZ = 98, OP_OUT = 99, OP_RET = 100,
};

// Operand byte count after the opcode (0xFF = not an opcode).
static inline uint8_t operandBytes(uint8_t op) {
    if (op == OP_END || op == OP_RET) return 0;
    if (op == OP_MOV) return 2;
    if (op >= OP_ADD && op <= OP_HASH) return 3;
    if (op == OP_RAND) return 1;
    if (op >= OP_NEG && op <= OP_BAND && op != 51) return 2;
    if (op == OP_FBM) return 5;
    if (op >= OP_SEL && op <= OP_FMA) return 4;
    if (op == OP_ALOAD || op == OP_ASTORE) return 3;
    if (op == OP_ALEN) return 2;
    if (op == OP_JMP) return 2;
    if (op == OP_JZ || op == OP_JNZ) return 3;
    if (op == OP_OUT) return 3;
    return 0xFF;
}

static const float TAU = 6.28318531f;

// Classic improved Perlin noise, float, with a fixed permutation so the preview and every
// device agree. Returns roughly -1..1.
static inline float fade(float t) { return t * t * t * (t * (t * 6.0f - 15.0f) + 10.0f); }
static inline float grad3(uint8_t h, float x, float y, float z) {
    h &= 15;
    float u = h < 8 ? x : y;
    float v = h < 4 ? y : (h == 12 || h == 14 ? x : z);
    return ((h & 1) ? -u : u) + ((h & 2) ? -v : v);
}
static inline uint8_t perm(int i) {
    static const uint8_t P[256] = {
        151,160,137,91,90,15,131,13,201,95,96,53,194,233,7,225,140,36,103,30,69,142,8,99,37,240,21,10,23,
        190,6,148,247,120,234,75,0,26,197,62,94,252,219,203,117,35,11,32,57,177,33,88,237,149,56,87,174,20,
        125,136,171,168,68,175,74,165,71,134,139,48,27,166,77,146,158,231,83,111,229,122,60,211,133,230,220,
        105,92,41,55,46,245,40,244,102,143,54,65,25,63,161,1,216,80,73,209,76,132,187,208,89,18,169,200,196,
        135,130,116,188,159,86,164,100,109,198,173,186,3,64,52,217,226,250,124,123,5,202,38,147,118,126,255,
        82,85,212,207,206,59,227,47,16,58,17,182,189,28,42,223,183,170,213,119,248,152,2,44,154,163,70,221,
        153,101,155,167,43,172,9,129,22,39,253,19,98,108,110,79,113,224,232,178,185,112,104,218,246,97,228,
        251,34,242,193,238,210,144,12,191,179,162,241,81,51,145,235,249,14,239,107,49,192,214,31,181,199,
        106,157,184,84,204,176,115,121,50,45,127,4,150,254,138,236,205,93,222,114,67,29,24,72,243,141,128,
        195,78,66,215,61,156,180 };
    return P[i & 255];
}
static inline float perlin3(float x, float y, float z) {
    float fx = floorf(x), fy = floorf(y), fz = floorf(z);
    int X = (int)fx & 255, Y = (int)fy & 255, Z = (int)fz & 255;
    x -= fx; y -= fy; z -= fz;
    float u = fade(x), v = fade(y), w = fade(z);
    int A = perm(X) + Y, AA = perm(A) + Z, AB = perm(A + 1) + Z;
    int B = perm(X + 1) + Y, BA = perm(B) + Z, BB = perm(B + 1) + Z;
    auto L = [](float t, float a, float b) { return a + t * (b - a); };
    return L(w, L(v, L(u, grad3(perm(AA), x, y, z), grad3(perm(BA), x - 1, y, z)),
                     L(u, grad3(perm(AB), x, y - 1, z), grad3(perm(BB), x - 1, y - 1, z))),
                L(v, L(u, grad3(perm(AA + 1), x, y, z - 1), grad3(perm(BA + 1), x - 1, y, z - 1)),
                     L(u, grad3(perm(AB + 1), x, y - 1, z - 1), grad3(perm(BB + 1), x - 1, y - 1, z - 1))));
}

static inline uint32_t hashU(uint32_t n) {
    n = (n ^ 61u) ^ (n >> 16); n *= 9u; n ^= n >> 4; n *= 0x27d4eb2du; n ^= n >> 15;
    return n;
}
static inline uint32_t floatBits(float f) { uint32_t u; memcpy(&u, &f, 4); return u; }

// HSV (all 0..1, hue wraps) to RGB 0..1. Smooth hue, like hsv() in Pixelblaze and GLSL.
static inline void hsv2rgb(float h, float s, float v, float* o) {
    h = h - floorf(h);
    s = s < 0 ? 0 : (s > 1 ? 1 : s);
    float k[3] = { 1.0f, 2.0f / 3.0f, 1.0f / 3.0f };
    for (int c = 0; c < 3; c++) {
        float f = h + k[c]; f -= floorf(f);
        float p = fabsf(f * 6.0f - 3.0f);
        float q = p - 1.0f; q = q < 0 ? 0 : (q > 1 ? 1 : q);
        o[c] = v * (1.0f + s * (q - 1.0f));
    }
}

struct Program {
    bool ok = false;
    uint8_t flags = 0, nregs = 0;
    std::vector<uint8_t> code;           // all four sections back to back
    uint16_t start[4] = {0, 0, 0, 0};    // section offsets into code
    uint16_t len[4] = {0, 0, 0, 0};
    std::vector<uint8_t> constReg; std::vector<float> constVal;
    std::vector<uint8_t> builtinId, builtinReg;
    std::vector<uint8_t> paramSlot, paramReg;
    std::vector<uint16_t> arraySize;
};

enum Section { SEC_INIT = 0, SEC_FRAME, SEC_PREP, SEC_PIXEL };

// Status bits, readable from the app (getOperatorStatus).
enum Status : int { ST_OK = 0, ST_BAD_CODE = 1, ST_BUDGET = 2, ST_EMPTY = 4 };

static const uint32_t kMaxArrayFloats = 8192;   // 32 KB, across all of a program's arrays
// Array sizes that follow the display, so `var heat = array(count)` fits any matrix.
enum ArraySize : uint16_t { ARR_COUNT = 0xFFFF, ARR_WIDTH = 0xFFFE, ARR_HEIGHT = 0xFFFD };
static inline bool isDisplaySized(uint16_t s) { return s >= ARR_HEIGHT; }

static inline int b64val(char c) {
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '+' || c == '-') return 62;
    if (c == '/' || c == '_') return 63;
    return -1;
}

static inline bool base64Decode(const std::string& s, std::vector<uint8_t>& out) {
    out.clear();
    out.reserve(s.size() * 3 / 4);
    uint32_t acc = 0; int bits = 0;
    for (char c : s) {
        if (c == '=' || c == ' ' || c == '\n' || c == '\r') continue;
        int v = b64val(c);
        if (v < 0) return false;
        acc = (acc << 6) | (uint32_t)v; bits += 6;
        if (bits >= 8) { bits -= 8; out.push_back((uint8_t)((acc >> bits) & 0xFF)); }
    }
    return true;
}

// Parse and verify. Every register operand, jump target and array index is checked here, once,
// so the interpreter loop can trust the code.
static inline bool parse(const std::vector<uint8_t>& b, Program& p) {
    p = Program();
    size_t k = 0, n = b.size();
    auto u8 = [&](uint8_t& v) { if (k >= n) return false; v = b[k++]; return true; };
    auto u16 = [&](uint16_t& v) { if (k + 2 > n) return false; v = (uint16_t)(b[k] | (b[k + 1] << 8)); k += 2; return true; };
    uint8_t magic, ver, cnt;
    if (!u8(magic) || magic != 0xC5 || !u8(ver) || ver != 1 || !u8(p.flags) || !u8(p.nregs)) return false;
    if (!u8(cnt)) return false;
    for (int i = 0; i < cnt; i++) {
        uint8_t r; if (!u8(r) || k + 4 > n) return false;
        float f; memcpy(&f, &b[k], 4); k += 4;
        p.constReg.push_back(r); p.constVal.push_back(f);
    }
    if (!u8(cnt)) return false;
    for (int i = 0; i < cnt; i++) { uint8_t id, r; if (!u8(id) || !u8(r)) return false; p.builtinId.push_back(id); p.builtinReg.push_back(r); }
    if (!u8(cnt)) return false;
    for (int i = 0; i < cnt; i++) {
        uint8_t s, r; if (!u8(s) || !u8(r) || s > 11) return false;
        if (s >= 8 && (int)r + 2 > 255) return false;
        p.paramSlot.push_back(s); p.paramReg.push_back(r);
    }
    if (!u8(cnt)) return false;
    uint32_t total = 0;
    for (int i = 0; i < cnt; i++) {
        uint16_t sz; if (!u16(sz) || sz == 0) return false;
        if (!isDisplaySized(sz)) total += sz;   // display-sized ones share what's left (layout())
        p.arraySize.push_back(sz);
    }
    if (total > kMaxArrayFloats) return false;
    uint32_t off = 0;
    for (int s = 0; s < 4; s++) { if (!u16(p.len[s])) return false; p.start[s] = (uint16_t)off; off += p.len[s]; }
    if (k + off != n) return false;
    p.code.assign(b.begin() + k, b.end());

    // Verify each section: whole instructions, jumps land on instruction starts inside it.
    for (int s = 0; s < 4; s++) {
        std::vector<uint8_t> isStart(p.len[s] + 1, 0);
        uint32_t pc = 0;
        const uint8_t* c = p.code.data() + p.start[s];
        while (pc < p.len[s]) {
            isStart[pc] = 1;
            uint8_t ob = operandBytes(c[pc]);
            if (ob == 0xFF || pc + 1 + ob > p.len[s]) return false;
            uint8_t op = c[pc];
            if (op == OP_HSV || op == OP_SAMPLE) { if ((int)c[pc + 1] + 2 > 255) return false; }
            if (op == OP_OUT || op == OP_ALEN || op == OP_ALOAD || op == OP_ASTORE) {
                if ((op == OP_ALOAD || op == OP_ALEN) && c[pc + 2] >= p.arraySize.size()) return false;
                if (op == OP_ASTORE && c[pc + 1] >= p.arraySize.size()) return false;
            }
            if (op == OP_SAMPLE && (c[pc + 2] < 1 || c[pc + 2] > 3)) return false;
            pc += 1 + ob;
        }
        isStart[p.len[s]] = 1; // jumping to the end = leaving the section
        pc = 0;
        while (pc < p.len[s]) {
            uint8_t op = c[pc], ob = operandBytes(op);
            if (op == OP_JMP || op == OP_JZ || op == OP_JNZ) {
                const uint8_t* o = c + pc + 1 + (op == OP_JMP ? 0 : 1);
                int16_t rel = (int16_t)(o[0] | (o[1] << 8));
                int32_t to = (int32_t)(pc + 1 + ob) + rel;
                if (to < 0 || to > (int32_t)p.len[s] || !isStart[to]) return false;
            }
            pc += 1 + ob;
        }
    }
    p.ok = true;
    return true;
}

// What the VM needs from outside for one render call.
struct Env {
    const uint8_t* in1 = nullptr;   // CRGB buffers (3 bytes/pixel), may be null
    const uint8_t* in2 = nullptr;
    const uint8_t* prev = nullptr;
    uint32_t width = 0, height = 0;
    float cx = 0, cy = 0, inv = 1;  // OpUtil::Frame equivalents
};

class Machine {
public:
    Program prog;
    float R[256];
    std::vector<float> arrays;
    std::vector<uint32_t> arrayStart;
    std::vector<uint32_t> arrayLen;
    uint32_t laidW = 0, laidH = 0;
    float out[3] = {0, 0, 0};
    uint32_t rng = 0x9E3779B9u;
    int status = ST_EMPTY;
    uint32_t frames = 0;

    static const uint32_t kPixelBudget = 4096;
    static const uint32_t kFrameBudget = 200000;
    static const uint32_t kMinFrameBudget = 20000;  // see nextFrameBudget
    // Pixels may each use kPixelBudget, but a loop that never ends uses it on every pixel: on a
    // 360-LED matrix that was 3 seconds a frame, with everything else on the device waiting.
    // After kMaxOverPixels have run out in one frame, the rest of it shares kPixelPool.
    static const uint32_t kMaxOverPixels = 8;
    static const uint32_t kPixelPool = 32768;
    static const uint32_t kMinPixelBudget = 64;     // what an ordinary pixel program needs

    /** The per-pixel limit for the rest of a frame once `over` of its pixels have run out. */
    static uint32_t pixelBudget(uint32_t over, uint32_t pixels) {
        if (over < kMaxOverPixels || !pixels) return kPixelBudget;
        uint32_t b = kPixelPool / pixels;
        return b < kMinPixelBudget ? kMinPixelBudget : b > kPixelBudget ? kPixelBudget : b;
    }
    /** The next frame's limit for a frame or prep section: half after one that ran out, doubling
     *  back up after one that finished. */
    static uint32_t nextFrameBudget(uint32_t used, bool finished) {
        uint32_t b = finished ? used * 2 : used / 2;
        return b < kMinFrameBudget ? kMinFrameBudget : b > kFrameBudget ? kFrameBudget : b;
    }

    bool load(const std::vector<uint8_t>& bytes) {
        status = ST_EMPTY;
        if (bytes.empty()) { prog = Program(); return false; }
        if (!parse(bytes, prog)) { prog = Program(); status = ST_BAD_CODE; return false; }
        status = ST_OK;
        memset(R, 0, sizeof(R));
        for (size_t i = 0; i < prog.constReg.size(); i++) R[prog.constReg[i]] = prog.constVal[i];
        arrayStart.clear(); arrayLen.clear(); std::vector<float>().swap(arrays);
        laidW = laidH = 0;
        layout(1, 1);
        frames = 0;
        return true; // the caller runs SEC_INIT once params and inputs are set
    }

    // Size the arrays for a display. Display-sized arrays only ever grow (keeping their
    // contents), so a pattern drawn on several strips of different lengths doesn't reset them.
    void layout(uint32_t w, uint32_t h) {
        if (w <= laidW && h <= laidH && !arrayLen.empty()) return;
        if (w < laidW) w = laidW;
        if (h < laidH) h = laidH;
        size_t n = prog.arraySize.size();
        // Display-sized arrays get what they need; if together they'd pass the budget, each is
        // cut back in proportion (indexes wrap, so a too-short array still works, just shared).
        uint32_t fixed = 0, want = 0;
        std::vector<uint32_t> len(n), start(n);
        for (size_t i = 0; i < n; i++) {
            uint16_t s = prog.arraySize[i];
            len[i] = s == ARR_COUNT ? w * h : s == ARR_WIDTH ? w : s == ARR_HEIGHT ? h : s;
            if (isDisplaySized(s)) want += len[i]; else fixed += len[i];
        }
        uint32_t room = kMaxArrayFloats - fixed;   // parse() checked fixed <= kMaxArrayFloats
        uint32_t total = 0;
        for (size_t i = 0; i < n; i++) {
            if (isDisplaySized(prog.arraySize[i]) && want > room) len[i] = (uint32_t)((uint64_t)len[i] * room / want);
            if (len[i] < 1) len[i] = 1;
            start[i] = total; total += len[i];
        }
        // Short of memory: shorter arrays (still valid, see above), or the ones there are.
        while (total > n && !OpUtil::hasRoom(total * sizeof(float))) {
            total = 0;
            for (size_t i = 0; i < n; i++) { len[i] = len[i] > 1 ? len[i] / 2 : 1; start[i] = total; total += len[i]; }
            if (!arrayLen.empty() && total <= arrays.size()) { laidW = w; laidH = h; return; }
        }
        std::vector<float> next(total, 0.0f);
        for (size_t i = 0; i < arrayLen.size() && i < n; i++)
            for (uint32_t k = 0; k < arrayLen[i] && k < len[i]; k++) next[start[i] + k] = arrays[arrayStart[i] + k];
        arrays.swap(next); arrayStart.swap(start); arrayLen.swap(len);
        laidW = w; laidH = h;
    }

    // Copy a node param into its registers. Colours arrive as 0..255 bytes.
    void setParams(const float* slots /* 8 */, const uint8_t (*colors)[3] /* 4 */) {
        for (size_t i = 0; i < prog.paramSlot.size(); i++) {
            uint8_t s = prog.paramSlot[i], r = prog.paramReg[i];
            if (s < 8) R[r] = slots[s];
            else for (int c = 0; c < 3; c++) R[r + c] = colors[s - 8][c] / 255.0f;
        }
    }

    void setBuiltin(uint8_t id, float v) {
        for (size_t i = 0; i < prog.builtinId.size(); i++) if (prog.builtinId[i] == id) R[prog.builtinReg[i]] = v;
    }
    bool uses(uint8_t id) const {
        for (uint8_t b : prog.builtinId) if (b == id) return true;
        return false;
    }

    // Run one section. `env` is needed by SAMPLE (pixel and prep only).
    // Returns false if the budget ran out (`limit` instructions; 0 = the section's own limit).
    bool run(int sec, const Env* env, uint32_t limit = 0) {
        if (!prog.ok) return true;
        const uint8_t* c = prog.code.data() + prog.start[sec];
        const uint32_t n = prog.len[sec];
        uint32_t budget = limit ? limit : sec == SEC_PIXEL ? kPixelBudget : kFrameBudget;
        uint32_t pc = 0;
        float* r = R;
        while (pc < n) {
            if (--budget == 0) { status |= ST_BUDGET; return false; }
            const uint8_t op = c[pc];
            const uint8_t* a = c + pc + 1;
            switch (op) {
            case OP_END: case OP_RET: return true;
            case OP_MOV: r[a[0]] = r[a[1]]; pc += 3; continue;
            case OP_ADD: r[a[0]] = r[a[1]] + r[a[2]]; break;
            case OP_SUB: r[a[0]] = r[a[1]] - r[a[2]]; break;
            case OP_MUL: r[a[0]] = r[a[1]] * r[a[2]]; break;
            case OP_DIV: { float d = r[a[2]]; r[a[0]] = d != 0.0f ? r[a[1]] / d : 0.0f; break; }
            case OP_MOD: { float d = r[a[2]], x = r[a[1]]; r[a[0]] = d != 0.0f ? x - d * floorf(x / d) : 0.0f; break; }
            case OP_POW: { float x = r[a[1]], e = r[a[2]]; float v = powf(x, e); r[a[0]] = (v == v) ? v : powf(fabsf(x), e); break; }
            case OP_MIN: r[a[0]] = fminf(r[a[1]], r[a[2]]); break;
            case OP_MAX: r[a[0]] = fmaxf(r[a[1]], r[a[2]]); break;
            case OP_ATAN2: r[a[0]] = atan2f(r[a[1]], r[a[2]]); break;
            case OP_STEP: r[a[0]] = r[a[2]] >= r[a[1]] ? 1.0f : 0.0f; break;
            case OP_LT: r[a[0]] = r[a[1]] < r[a[2]] ? 1.0f : 0.0f; break;
            case OP_LE: r[a[0]] = r[a[1]] <= r[a[2]] ? 1.0f : 0.0f; break;
            case OP_EQ: r[a[0]] = r[a[1]] == r[a[2]] ? 1.0f : 0.0f; break;
            case OP_NE: r[a[0]] = r[a[1]] != r[a[2]] ? 1.0f : 0.0f; break;
            case OP_AND: r[a[0]] = (r[a[1]] != 0.0f && r[a[2]] != 0.0f) ? 1.0f : 0.0f; break;
            case OP_OR: r[a[0]] = (r[a[1]] != 0.0f || r[a[2]] != 0.0f) ? 1.0f : 0.0f; break;
            case OP_HASH: {
                uint32_t h = hashU(floatBits(r[a[1]]) * 0x9E3779B1u ^ hashU(floatBits(r[a[2]]) + 0x7F4A7C15u));
                r[a[0]] = (float)(h & 0x00FFFFFFu) / 16777216.0f; break;
            }
            case OP_NEG: r[a[0]] = -r[a[1]]; pc += 3; continue;
            case OP_ABS: r[a[0]] = fabsf(r[a[1]]); pc += 3; continue;
            case OP_FLOOR: r[a[0]] = floorf(r[a[1]]); pc += 3; continue;
            case OP_CEIL: r[a[0]] = ceilf(r[a[1]]); pc += 3; continue;
            case OP_ROUND: r[a[0]] = floorf(r[a[1]] + 0.5f); pc += 3; continue;
            case OP_FRACT: { float x = r[a[1]]; r[a[0]] = x - floorf(x); pc += 3; continue; }
            case OP_SQRT: { float x = r[a[1]]; r[a[0]] = x > 0.0f ? sqrtf(x) : 0.0f; pc += 3; continue; }
            case OP_SIN: r[a[0]] = sinf(r[a[1]]); pc += 3; continue;
            case OP_COS: r[a[0]] = cosf(r[a[1]]); pc += 3; continue;
            case OP_TAN: r[a[0]] = tanf(r[a[1]]); pc += 3; continue;
            case OP_ASIN: { float x = r[a[1]]; x = x < -1 ? -1 : (x > 1 ? 1 : x); r[a[0]] = asinf(x); pc += 3; continue; }
            case OP_ACOS: { float x = r[a[1]]; x = x < -1 ? -1 : (x > 1 ? 1 : x); r[a[0]] = acosf(x); pc += 3; continue; }
            case OP_ATAN: r[a[0]] = atanf(r[a[1]]); pc += 3; continue;
            case OP_EXP: r[a[0]] = expf(r[a[1]]); pc += 3; continue;
            case OP_LOG: { float x = r[a[1]]; r[a[0]] = logf(x > 1e-30f ? x : 1e-30f); pc += 3; continue; }
            case OP_LOG2: { float x = r[a[1]]; r[a[0]] = log2f(x > 1e-30f ? x : 1e-30f); pc += 3; continue; }
            case OP_SIGN: { float x = r[a[1]]; r[a[0]] = x > 0 ? 1.0f : (x < 0 ? -1.0f : 0.0f); pc += 3; continue; }
            case OP_NOT: r[a[0]] = r[a[1]] == 0.0f ? 1.0f : 0.0f; pc += 3; continue;
            case OP_WAVE: r[a[0]] = 0.5f + 0.5f * sinf(r[a[1]] * TAU); pc += 3; continue;
            case OP_TRI: { float x = r[a[1]]; x -= floorf(x); r[a[0]] = 1.0f - fabsf(x * 2.0f - 1.0f); pc += 3; continue; }
            case OP_BAND: r[a[0]] = bandAt(r[a[1]]); pc += 3; continue;
            case OP_RAND: rng ^= rng << 13; rng ^= rng >> 17; rng ^= rng << 5;
                r[a[0]] = (float)(rng & 0x00FFFFFFu) / 16777216.0f; pc += 2; continue;
            case OP_SEL: r[a[0]] = r[a[1]] != 0.0f ? r[a[2]] : r[a[3]]; pc += 5; continue;
            case OP_MIX: { float x = r[a[1]]; r[a[0]] = x + (r[a[2]] - x) * r[a[3]]; pc += 5; continue; }
            case OP_CLAMP: { float x = r[a[1]], lo = r[a[2]], hi = r[a[3]]; r[a[0]] = x < lo ? lo : (x > hi ? hi : x); pc += 5; continue; }
            case OP_SSTEP: {
                float e0 = r[a[1]], e1 = r[a[2]], x = r[a[3]];
                float t = e1 != e0 ? (x - e0) / (e1 - e0) : (x < e0 ? 0.0f : 1.0f);
                t = t < 0 ? 0 : (t > 1 ? 1 : t);
                r[a[0]] = t * t * (3.0f - 2.0f * t); pc += 5; continue;
            }
            case OP_PERLIN: r[a[0]] = 0.5f + 0.5f * perlin3(r[a[1]], r[a[2]], r[a[3]]); pc += 5; continue;
            case OP_FBM: {
                float x = r[a[1]], y = r[a[2]], z = r[a[3]];
                int oct = (int)r[a[4]]; oct = oct < 1 ? 1 : (oct > 8 ? 8 : oct);
                float sum = 0, amp = 1, norm = 0;
                for (int o = 0; o < oct; o++) { sum += perlin3(x, y, z) * amp; norm += amp; amp *= 0.5f; x *= 2; y *= 2; z *= 2; }
                r[a[0]] = 0.5f + 0.5f * sum / norm; pc += 6; continue;
            }
            case OP_HSV: { float o[3]; hsv2rgb(r[a[1]], r[a[2]], r[a[3]], o); r[a[0]] = o[0]; r[a[0] + 1] = o[1]; r[a[0] + 2] = o[2]; pc += 5; continue; }
            case OP_SAMPLE: { sample(env, a[1], r[a[2]], r[a[3]], &r[a[0]]); pc += 5; continue; }
            case OP_SQUARE: { float x = r[a[1]]; x -= floorf(x); r[a[0]] = x < r[a[2]] ? 1.0f : 0.0f; pc += 5; continue; }
            case OP_FMA: r[a[0]] = r[a[1]] * r[a[2]] + r[a[3]]; pc += 5; continue;
            case OP_ALOAD: r[a[0]] = arrays[arrayStart[a[1]] + index(r[a[2]], a[1])]; break;
            case OP_ASTORE: arrays[arrayStart[a[0]] + index(r[a[1]], a[0])] = r[a[2]]; break;
            case OP_ALEN: r[a[0]] = (float)arrayLen[a[1]]; pc += 3; continue;
            case OP_JMP: pc += 3 + (int16_t)(a[0] | (a[1] << 8)); continue;
            case OP_JZ: pc += 4; if (r[a[0]] == 0.0f) pc += (int16_t)(a[1] | (a[2] << 8)); continue;
            case OP_JNZ: pc += 4; if (r[a[0]] != 0.0f) pc += (int16_t)(a[1] | (a[2] << 8)); continue;
            case OP_OUT: out[0] = r[a[0]]; out[1] = r[a[1]]; out[2] = r[a[2]]; pc += 4; continue;
            default: status |= ST_BAD_CODE; return false; // unreachable: parse() verified opcodes
            }
            pc += 4; // the three-operand ops that `break`
        }
        return true;
    }

private:
    inline uint32_t index(float f, uint8_t arr) const {
        int32_t i = (int32_t)floorf(f);
        int32_t n = (int32_t)arrayLen[arr];
        i %= n; if (i < 0) i += n;
        return (uint32_t)i;
    }

    static float bandAt(float p) { return Audio::bandAt(Audio::get(), p); }

    // Bilinear, wrapping (like a hydra texture), in texture coordinates: the longer side spans
    // 0..1, the shorter side the matching centred slice.
    static void sample(const Env* env, uint8_t src, float sx, float sy, float* o) {
        const uint8_t* buf = !env ? nullptr : (src == 1 ? env->in1 : src == 2 ? env->in2 : env->prev);
        if (!buf || env->width == 0 || env->height == 0) { o[0] = o[1] = o[2] = 0.0f; return; }
        uint32_t w = env->width, h = env->height;
        float fx = (sx * 2.0f - 1.0f) / env->inv + env->cx - 0.5f;
        float fy = (sy * 2.0f - 1.0f) / env->inv + env->cy - 0.5f;
        if (!(fx == fx) || !(fy == fy) || fabsf(fx) > 1e6f || fabsf(fy) > 1e6f) { o[0] = o[1] = o[2] = 0.0f; return; }
        int x0 = (int)floorf(fx), y0 = (int)floorf(fy);
        float tx = fx - (float)x0, ty = fy - (float)y0;
        auto wrap = [](int v, int m) { int q = v % m; return q < 0 ? q + m : q; };
        int x1 = wrap(x0 + 1, (int)w), y1 = wrap(y0 + 1, (int)h);
        x0 = wrap(x0, (int)w); y0 = wrap(y0, (int)h);
        const uint8_t* p00 = buf + ((size_t)y0 * w + x0) * 3;
        const uint8_t* p10 = buf + ((size_t)y0 * w + x1) * 3;
        const uint8_t* p01 = buf + ((size_t)y1 * w + x0) * 3;
        const uint8_t* p11 = buf + ((size_t)y1 * w + x1) * 3;
        float w00 = (1 - tx) * (1 - ty), w10 = tx * (1 - ty), w01 = (1 - tx) * ty, w11 = tx * ty;
        for (int c = 0; c < 3; c++)
            o[c] = (p00[c] * w00 + p10[c] * w10 + p01[c] * w01 + p11[c] * w11) * (1.0f / 255.0f);
    }
};

} // namespace ChromaScript
