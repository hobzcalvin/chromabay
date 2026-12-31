#pragma once
// Checking for memory before taking it, for operators and the audio simulator. No FastLED or
// Arduino dependency.
#include <stddef.h>
#include <stdlib.h>
#include <vector>

// What the memory check below allocates with (the host test swaps in a small heap).
#ifndef OPUTIL_MALLOC
#define OPUTIL_MALLOC malloc
#define OPUTIL_FREE free
#endif

namespace OpUtil {

// Allocating on a device that may not have the memory. There are no exceptions there, so a
// std::vector that can't grow aborts, and since the pattern is restored at boot the device then
// crashes over and over. Anything that grows with the display or can pass about 1 KB is sized
// through tryAssign / tryReserve, and the operator does with less when those say no
// (esp32/test/memory_test.cpp runs every operator short of memory).

// Kept free for everyone else (the radio, a pattern upload).
static const size_t HEAP_RESERVE = 8 * 1024;

/** Is there a free block of `bytes`, with HEAP_RESERVE to spare? */
inline bool hasRoom(size_t bytes) {
    // volatile: a compiler may drop an unused malloc/free pair and assume it succeeded.
    void* volatile a = OPUTIL_MALLOC(bytes);
    void* volatile b = a ? OPUTIL_MALLOC(HEAP_RESERVE) : nullptr;
    const bool ok = a && b;
    OPUTIL_FREE(b); OPUTIL_FREE(a);
    return ok;
}

/** v.assign(n, value), or false with `v` empty when there isn't memory for it. */
template <typename T>
inline bool tryAssign(std::vector<T>& v, size_t n, const T& value) {
    if (v.capacity() < n) {
        std::vector<T>().swap(v); // the old contents aren't needed: free them first
        if (!hasRoom(n * sizeof(T))) return false;
    }
    v.assign(n, value);
    return true;
}

/**
 * v.reserve(n), or false with `v` unchanged. Also the way to fill a big vector: push_back alone
 * doubles the block each time it runs out, holding the old one while it copies.
 */
template <typename T>
inline bool tryReserve(std::vector<T>& v, size_t n) {
    if (v.capacity() >= n) return true;
    if (!hasRoom(n * sizeof(T))) return false;
    v.reserve(n);
    return true;
}

} // namespace OpUtil
