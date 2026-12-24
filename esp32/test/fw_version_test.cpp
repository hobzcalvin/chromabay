// Host test of the "upgrades only" rule (src/fw_version_check.h). Run by the emulator suite's
// `fw-version` scenario, or: c++ -std=c++11 fw_version_test.cpp && ./a.out
#include "../src/fw_version_check.h"
#include <algorithm>
#include <cstdio>
#include <string>
#include <vector>

static int fails = 0;
#define CHECK(c) do { if (!(c)) { printf("FAIL line %d: %s\n", __LINE__, #c); fails++; } } while (0)
static const char *TAG = "\x01" "CBFW=";

static std::string scan(const std::string &image, size_t chunk) {
    FwVersion::Scanner s;
    s.reset();
    for (size_t i = 0; i < image.size(); i += chunk)
        s.feed(TAG, (const uint8_t *)image.data() + i, std::min(chunk, image.size() - i));
    return s.version();
}

int main() {
    using FwVersion::isDowngrade;
    CHECK(!isDowngrade("fwv0.1.200", "fwv0.1.201"));
    CHECK(!isDowngrade("fwv0.1.200", "fwv0.1.200"));
    CHECK(isDowngrade("fwv0.1.200", "fwv0.1.199"));
    CHECK(!isDowngrade("fwv0.1.99", "fwv0.1.100")); // numbers, not text
    CHECK(!isDowngrade("fwv0.1.200", "fwv0.2.1"));
    CHECK(isDowngrade("fwv1.0.1", "fwv0.9.999"));
    CHECK(isDowngrade("fwv0.1.200-lasers", "fwv0.1.199")); // off a channel, to an older main build
    CHECK(!isDowngrade("fwv0.1.200", "fwv0.1.201-lasers"));
    CHECK(isDowngrade("fwv0.1.200", ""));                  // from before the tag
    CHECK(isDowngrade("fwv0.1.200", "fwv0.1+abc.1224"));   // a developer's build
    CHECK(isDowngrade("fwv0.1.200", "fwv0.1.99999999999"));
    CHECK(isDowngrade("fwv0.1.200", "fwv0.1.201x"));
    CHECK(!isDowngrade("fwv0.1+abc.1224", "fwv0.1.5"));

    std::string z(1, '\0');
    std::string image = std::string("\x01\x01" "CBFjunk") + z + TAG + z + "\x01" "CB" + TAG + "fwv0.1.201" + z + "more" + TAG + "fwv9.9.9" + z;
    for (size_t chunk : {1, 2, 3, 5, 7, 16, 500}) CHECK(scan(image, chunk) == "fwv0.1.201");
    CHECK(scan("no tag here", 4) == "");
    CHECK(scan(std::string(TAG) + "fwv0.1.2", 4) == ""); // cut short
    CHECK(scan(std::string(TAG) + std::string(200, 'x') + z + TAG + "fwv0.1.7" + z, 9) == "fwv0.1.7");

    printf(fails ? "%d failed\n" : "all passed\n", fails);
    return fails ? 1 : 0;
}
