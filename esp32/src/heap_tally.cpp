#include "heap_tally.h"
#include <Arduino.h>
#include <esp_heap_caps.h>

// One scope at a time, on one task (the loop task: loading a pattern, and its first frame).
static TaskHandle_t volatile s_task = nullptr;
static volatile int32_t s_net = 0;

// Each block also costs the heap a 4-byte header.
static inline int32_t blockBytes(void* p) { return (int32_t)heap_caps_get_allocated_size(p) + 4; }
static inline bool counting() { return s_task && s_task == xTaskGetCurrentTaskHandle(); }

namespace HeapTally {
Scope::Scope() { s_net = 0; s_task = xTaskGetCurrentTaskHandle(); }
Scope::~Scope() { s_task = nullptr; }
uint32_t Scope::held() const { return s_net > 0 ? (uint32_t)s_net : 0; }
} // namespace HeapTally

// operator new(size_t) and operator delete(void*). The array and sized forms call these.
extern "C" {
void* __real__Znwj(size_t n);
void __real__ZdlPv(void* p);

void* __wrap__Znwj(size_t n) {
    void* p = __real__Znwj(n);
    if (p && counting()) s_net += blockBytes(p);
    return p;
}

void __wrap__ZdlPv(void* p) {
    if (p && counting()) s_net -= blockBytes(p);
    __real__ZdlPv(p);
}
}
