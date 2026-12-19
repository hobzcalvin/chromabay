// printf()/vprintf() via vsnprintf (link-time --wrap, see platformio.ini).
//
// newlib has separate formatter engines for strings (snprintf: _svfprintf_r) and for FILE
// streams (printf/vprintf: _vfprintf_r, plus an integer-only _vfiprintf_r), each 8-12 KB. Our
// code formats into strings (Serial.printf, snprintf), but ESP-IDF's logging (vprintf through
// esp_log), the heap's debug walker and mbedtls reference printf/vprintf, which pulled the
// stream engines in as well. Routing those two through the string engine we ship anyway drops
// the duplicates. Output is identical: formatted, then written to stdout.
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>

int __wrap_vprintf(const char* fmt, va_list ap) {
    char stackBuf[192];
    va_list ap2;
    va_copy(ap2, ap);
    int n = vsnprintf(stackBuf, sizeof stackBuf, fmt, ap);
    if (n < 0) { va_end(ap2); return n; }
    if ((size_t)n < sizeof stackBuf) {
        fwrite(stackBuf, 1, (size_t)n, stdout);
    } else {
        // Longer than the stack buffer: format again into the heap (rare; logs are short).
        char* big = (char*)malloc((size_t)n + 1);
        if (big) {
            vsnprintf(big, (size_t)n + 1, fmt, ap2);
            fwrite(big, 1, (size_t)n, stdout);
            free(big);
        } else {
            fwrite(stackBuf, 1, sizeof stackBuf - 1, stdout); // truncated beats nothing
        }
    }
    va_end(ap2);
    return n;
}

int __wrap_printf(const char* fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    int n = __wrap_vprintf(fmt, ap);
    va_end(ap);
    return n;
}

// sscanf() via newlib's integer-only scanner (vsiscanf), which is linked anyway (the time code
// parses TZ with it). The only sscanf in the firmware parses BLE addresses ("%x:%x:…", in
// NimBLE); this keeps newlib's floating-point scanf engine (~9 KB) out. Integer, string and
// char conversions behave exactly as before; a %f/%e/%g would not convert, so don't parse
// floats with sscanf in this firmware (use strtof).
int __wrap_sscanf(const char* str, const char* fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    int n = vsiscanf(str, fmt, ap);
    va_end(ap);
    return n;
}
