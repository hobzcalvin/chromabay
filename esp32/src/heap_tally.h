#pragma once
// How much heap a stretch of code keeps, counted from its own new/delete.
//
// Comparing ESP.getFreeHeap() before and after counts everyone else too: on WiFi the network
// stack allocates and frees kilobytes at any moment, and the pattern's "ph" came out anywhere
// from 160 to 1,900 bytes for a pattern holding 3,600. operator new/delete are wrapped at link
// time (heap_tally.cpp, --wrap in platformio.ini) and count only the task that opened the Scope.
#include <stdint.h>

namespace HeapTally {

class Scope {
public:
    Scope();
    ~Scope();
    Scope(const Scope&) = delete;
    Scope& operator=(const Scope&) = delete;
    /** Bytes allocated and not freed since the scope opened (0 if it freed more than it took). */
    uint32_t held() const;
};

} // namespace HeapTally
