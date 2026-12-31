// Host check that no pattern crashes a device that's short of memory: every registered operator
// (native/OperatorList.h) renders with less and less heap, whole and fragmented, and must never
// make an allocation that isn't there. New operators are covered just by being in the list.
//
//   c++ -std=c++17 -O1 -DESP32_BUILD -Iesp32/test/host esp32/test/memory_test.cpp -o /tmp/memory_test && /tmp/memory_test
//
// CI runs it as the memory scenario of esp32/test/emu/run.mjs (firmware-emu.yml).
#include <cstddef>
#include <cstdlib>
#include <new>

// A small heap, for the low-memory checks: while `limit` is set, allocations may hold that much
// in total and `maxBlock` in one piece (a fragmented heap). A plain `new` that doesn't fit is
// what aborts the device, so it's counted (and served anyway, to carry on). Blocks up to SMALL
// always fit: strings and map nodes, which nothing checks for.
namespace TestHeap {
static size_t limit = 0, maxBlock = 0, used = 0;
static int aborts = 0;
static const size_t SMALL = 1024;
struct Head { alignas(std::max_align_t) size_t counted; };
static bool fits(size_t n) { return !limit || n <= SMALL || (n <= maxBlock && used + n <= limit); }
static void* take(size_t n) {
    Head* h = (Head*)std::malloc(sizeof(Head) + n);
    h->counted = limit ? n : 0;
    used += h->counted;
    return h + 1;
}
static void* tryTake(size_t n) { return fits(n) ? take(n) : nullptr; }
static void give(void* p) {
    if (!p) return;
    Head* h = (Head*)p - 1;
    used -= h->counted;
    std::free(h);
}
static void begin(size_t total, size_t block) { limit = total; maxBlock = block; used = 0; aborts = 0; }
static void end() { limit = 0; }
}
void* operator new(size_t n) { if (!TestHeap::fits(n)) TestHeap::aborts++; return TestHeap::take(n); }
void operator delete(void* p) noexcept { TestHeap::give(p); }
void operator delete(void* p, size_t) noexcept { TestHeap::give(p); }
#define OPUTIL_MALLOC TestHeap::tryTake
#define OPUTIL_FREE TestHeap::give

#include "../../native/OperatorList.h"
#include <cstdio>
#include <string>
#include <vector>

static int failures = 0;
static void check(bool ok, const std::string& what) {
    printf("%s  %s\n", ok ? "ok  " : "FAIL", what.c_str());
    if (!ok) failures++;
}

static ParameterValue valueOf(const ParameterInfo& p, bool high) {
    switch (p.type) {
        case ParameterInfo::STRING: return p.defaultValue;
        case ParameterInfo::COLOR: return p.defaultValue;
        case ParameterInfo::BOOL: return ParameterValue(high);
        case ParameterInfo::SELECT: return high ? ParameterValue((int)p.options.size() - 1) : p.defaultValue;
        default: return high ? p.maxValue : p.defaultValue;
    }
}

static int lit(const std::vector<CRGB>& f) {
    int n = 0;
    for (const CRGB& c : f) if (c.r || c.g || c.b) n++;
    return n;
}

int main() {
    const uint32_t sizes[][2] = { { 32, 32 }, { 16, 16 }, { 40, 40 }, { 600, 1 } };
    Audio::g_source = Audio::SOURCE_NONE;
    for (const std::string& name : OperatorRegistry::getInstance().getOperatorNames()) {
        int aborts = 0;
        for (auto& sz : sizes) {
            const uint32_t W = sz[0], H = sz[1];
            std::vector<CRGB> in(W * H, CRGB(200, 100, 50)), out(W * H);
            for (size_t kb = 0; kb <= 96; kb += 8) for (size_t block : { kb, kb / 4 }) {
                auto op = OperatorRegistry::getInstance().createOperator(name);
                std::vector<ParameterValue> lo, hi;
                for (const ParameterInfo& p : op->getParameterInfo()) { lo.push_back(valueOf(p, false)); hi.push_back(valueOf(p, true)); }
                TestHeap::begin(kb * 1024 + 1, block * 1024 + 1);
                // As set, then with every control turned up, then on another strip's size.
                for (int i = 0; i < 4; i++) op->render(in.data(), in.data(), out.data(), W, H, i * 20, 20, lo);
                for (int i = 4; i < 8; i++) op->render(in.data(), in.data(), out.data(), W, H, i * 20, 20, hi);
                op->render(in.data(), in.data(), out.data(), W, H / 2 + 1 > H ? H : H / 2 + 1, 160, 20, hi);
                op.reset();
                aborts += TestHeap::aborts;
                TestHeap::end();
            }
        }
        check(aborts == 0, name + " never allocates what isn't there");
    }

    // With some memory left, but not enough, they still show something.
    for (const char* name : { "fluid", "sand", "gforce", "particles", "feedback", "blur", "convolve", "pixelate" }) {
        const uint32_t W = 32, H = 32;
        std::vector<CRGB> in(W * H, CRGB(200, 100, 50)), out(W * H);
        for (uint32_t i = 0; i < W * H; i++) if ((i / 4 + i / W / 4) & 1) in[i] = CRGB::Black; // edges, for the filters
        auto op = OperatorRegistry::getInstance().createOperator(name);
        std::vector<ParameterValue> prm;
        for (const ParameterInfo& p : op->getParameterInfo()) prm.push_back(p.defaultValue);
        TestHeap::begin(36 * 1024, 10 * 1024);
        for (int i = 0; i < 30; i++) op->render(in.data(), in.data(), out.data(), W, H, i * 20, 20, prm);
        TestHeap::end();
        check(lit(out) > 0, std::string(name) + " still draws on a nearly full heap");
    }

    // A Code node: a display-sized array and a long program's text.
    {
        ChromaScript::Machine m;
        m.prog.ok = true;
        m.prog.arraySize = { ChromaScript::ARR_COUNT, 2000 };
        TestHeap::begin(20 * 1024, 20 * 1024);
        m.layout(1, 1); m.layout(40, 40);
        const int aborts = TestHeap::aborts;
        TestHeap::end();
        bool ok = m.arrayLen.size() == 2;
        for (size_t i = 0; ok && i < 2; i++) ok = m.arrayLen[i] >= 1 && m.arrayStart[i] + m.arrayLen[i] <= m.arrays.size();
        check(aborts == 0 && ok, "script arrays shrink to fit");
    }

    // The simulated microphone (~20 KB) waits for memory.
    {
        Audio::g_source = Audio::SOURCE_SIMULATED;
        TestHeap::begin(16 * 1024, 16 * 1024);
        Audio::tick(1000);
        check(TestHeap::aborts == 0 && !Audio::g_sim, "simulated audio is silent without memory");
        TestHeap::end();
        Audio::tick(1000);
        check(Audio::g_sim != nullptr, "and starts once there is some");
    }

    printf(failures ? "FAILED (%d failures)\n" : "PASSED (%d failures)\n", failures);
    return failures ? 1 : 0;
}
