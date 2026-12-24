#pragma once
// "Upgrades only" for signed updates. Without it, signing is easy to get round: install an old
// release that is just as well signed but still takes unsigned images, then use that.
//
// Every image carries its version once, right after FW_VERSION_TAG, so the signature over the
// image covers it too. The device looks for it as the update streams in. Releases from before
// the tag have none, and count as older than anything.
//
// No Arduino in here: esp32/test/fw_version_test.cpp runs it on the host.
#include <stddef.h>
#include <stdint.h>
#include <string.h>

namespace FwVersion {

/** "fwvX.Y.Z" or "fwvX.Y.Z-channel" to numbers. False for a developer's build ("fwv0.1+hash…"). */
inline bool parse(const char *s, uint32_t out[3]) {
    if (strncmp(s, "fwv", 3) != 0) return false;
    s += 3;
    for (int i = 0; i < 3; i++) {
        if (*s < '0' || *s > '9') return false;
        uint32_t n = 0;
        for (int digits = 0; *s >= '0' && *s <= '9'; s++) {
            if (++digits > 9) return false;
            n = n * 10 + (uint32_t)(*s - '0');
        }
        out[i] = n;
        if (i < 2 && *s++ != '.') return false;
    }
    return *s == '\0' || *s == '-';
}

/** Is `candidate` ("" = it has no tag) older than what's running? A developer's build has no place
 *  in the order, so anything signed may replace it, and it never counts as an upgrade itself. */
inline bool isDowngrade(const char *running, const char *candidate) {
    uint32_t a[3], b[3];
    if (!parse(running, a)) return false;
    if (!parse(candidate, b)) return true;
    for (int i = 0; i < 3; i++)
        if (a[i] != b[i]) return b[i] < a[i];
    return false; // the same version again is fine
}

/** Finds the tag in a stream of chunks, wherever they split. */
class Scanner {
public:
    void reset() { _match = 0; _len = 0; _state = SEEK; }
    void feed(const char *tag, const uint8_t *data, size_t len) {
        const size_t tagLen = strlen(tag);
        for (size_t i = 0; i < len && _state != DONE; i++) {
            const char c = (char)data[i];
            if (_state == SEEK) {
                // The tag's first character appears nowhere else in it, so this is all the
                // backtracking there is.
                _match = c == tag[_match] ? _match + 1 : (c == tag[0] ? 1 : 0);
                if (_match == tagLen) { _state = READ; _len = 0; }
            } else if (c == '\0') {
                // Nothing after it: that's the tag as the scanner itself uses it, not a version.
                if (_len) _state = DONE; else { _state = SEEK; _match = 0; }
            } else if (_len < sizeof(_v) - 1) {
                _v[_len++] = c;
            } else { // not a version after all
                _state = SEEK; _match = 0; _len = 0;
            }
        }
    }
    /** "" until found. */
    const char *version() { _v[_state == DONE ? _len : 0] = '\0'; return _v; }

private:
    enum State : uint8_t { SEEK, READ, DONE } _state = SEEK;
    size_t _match = 0, _len = 0;
    char _v[64];
};

} // namespace FwVersion
