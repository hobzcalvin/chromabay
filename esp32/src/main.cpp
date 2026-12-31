#include <Arduino.h>
#include <FastLED.h> // Still needed for CRGB struct and color math
#include <LittleFS.h>
#include <algorithm>  // std::sort for the name-sorted pattern library
#include <cstring>    // strcmp / memcpy
#include <vector>
#include <NimBLEDevice.h>
#include <NimBLEServer.h>
#include <NimBLEUtils.h>
// Compile-time transport selection. Default build (CHROMABAY_WIFI=1) includes the WiFi/TCP
// transport + Art-Net/sACN streaming; it needs the new (>=1.75MB) OTA partition. The nowifi
// build (=0) drops all of that so the image is small enough to OTA onto legacy 1.375MB-slot
// devices (WiFi on those requires a USB reflash to repartition). BLE control, patterns,
// sleep timer, RGB test and the Clock node work in both.
#ifndef CHROMABAY_WIFI
#define CHROMABAY_WIFI 1
#endif
#if CHROMABAY_WIFI
#include <esp_wifi.h>
#include <ping/ping_sock.h>
#include <WiFi.h>       // WiFi transport (alternative to BLE, chosen per comm mode)
#include <WiFiUdp.h>    // Art-Net / sACN realtime pixel streaming (UDP)
#include <ESPmDNS.h>    // advertise the endpoint as _chromabay._tcp for app discovery
#include <mdns.h>       // the service with its full TXT in one call, and dropping a TXT item (ESPmDNS can do neither)
#include "play_together.h" // Play together: devices on the WiFi share one renderer
#include "net_http.h"
#include "net_find.h"   // Find: pixel receivers on the network (mDNS + ArtPoll), for the network-strip picker
#include <mbedtls/sha1.h>    // WebSocket handshake (Sec-WebSocket-Accept = base64(sha1(key+GUID)))
#endif
#include <mbedtls/base64.h> // the layout document's JSON (custom layouts as base64)
#include "esp_ota_ops.h" // For OTA updates
#include "esp_heap_caps.h" // largest contiguous block — the number that decides an OTA
#include "esp_chip_info.h" // Report which ESP32 variant we're running on (device-info JSON)
#if CONFIG_IDF_TARGET_ESP32S3
#include "esp_efuse.h"       // octal-flash check before driving GPIO33-37 (board pin defaults)
#include "esp_efuse_table.h"
#endif
#include "device_settings.h" // NVS-backed comm mode / WiFi creds / sleep timer / rgb-test
#include "diag_log.h"
#include "endpoints.h"      // one endpoint table, carried by BLE or Wi-Fi alike
#include "esp_sntp.h"       // SNTP (UTC) when on WiFi
#include <time.h>           // wall-clock: time()/localtime for the on/off schedule
#include <sys/time.h>       // settimeofday() — feed the system clock from app sync / NTP

// PSA Crypto API includes for signature verification
#include "psa/crypto.h"

#include "led_manager.h" // Include the new LED Manager
#include "config_manager.h"   // Restore MessagePack config handling
#include "firmware_version.h" // Include firmware version header
#include "content_gen.h"    // config/layout/library change counters reported in device info
#include "heap_ledger.h"     // free heap after each setup() stage
#include "sentry_reporting.h" // Crash/reset-reason reporting (no-op unless a DSN is baked in)
#include "pattern_renderer_base.h" // Include pattern renderer
#include "audio_input.h"     // I2S/PDM microphone → Audio::g_features (audio reactivity)
#include "mic_guard.h"       // which crashes turn the mic off
#include <esp_core_dump.h>
#include "motion_input.h"    // I2C motion sensor → Motion::g_features (motion reactivity)
#include "power.h"           // battery monitor + status LED
#include "buttons.h"         // push buttons: gestures, actions, settings format
#include "driver/rtc_io.h"   // rtc_gpio_is_valid_gpio (deep-sleep wake on USB power)
#include "esp_sleep.h"

// The loop task renders the LEDs and also runs sentry_flush(), which puts a 2 KB envelope on
// this stack on top of whatever the caller holds. At Arduino's default 8 KB, devices reported
// as little as 1.4 KB to spare (device.loop_stack_free), and a stack overflow's only warning
// is the crash. 12 KB costs 4 KB of heap.
SET_LOOP_TASK_STACK_SIZE(12 * 1024);

// Survives deep sleep (not a power cut): why and at what reading the board last put itself to
// sleep, so DIAGNOSTICS can say so after it wakes.
static RTC_DATA_ATTR float gSleptAtVolts = 0.0f;
static RTC_DATA_ATTR float gSleptAtPct = -1.0f;
static RTC_DATA_ATTR uint32_t gSleepCount = 0;

// The ChromaBay controller board was recognised at boot (see detectBoard).
static bool gBoardDetected = false;

// Latency tracing for bench debugging, off unless built with -DCB_TIMING_TRACE: when a write
// arrives vs when the loop applies it, and any loop step slow enough to delay that.
#ifdef CB_TIMING_TRACE
#define TTRACE(...) Serial.printf(__VA_ARGS__)
#define TIMED(name, call) do { uint32_t _t0 = millis(); call; uint32_t _dt = millis() - _t0; \
    if (_dt > 25) Serial.printf("[T] slow %s %lums @%lu\n", name, (unsigned long)_dt, (unsigned long)millis()); } while (0)
#else
#define TTRACE(...) do {} while (0)
#define TIMED(name, call) do { call; } while (0)
#endif

// LED Configuration (some of these are now defaults for LedManager config)
// Default LED data pin. Overridable per chip from platformio.ini (each board's onboard
// LED sits on a different GPIO — e.g. 13 on classic ESP32, 35 on AtomS3, 2 on XIAO C3).
// It's only a first-boot default; the app can reassign the pin at runtime.
#ifndef CHROMABAY_DEFAULT_LED_PIN
#define CHROMABAY_DEFAULT_LED_PIN 13
#endif
#define LED_PIN     CHROMABAY_DEFAULT_LED_PIN
#define NUM_LEDS    64  // 5x5 LED matrix (DISPLAY_WIDTH * DISPLAY_HEIGHT)
#define BRIGHTNESS  20      // Applied to LedManager
// Never boot dark: a device that lost power (or was saved at a very low value) comes back
// visibly so it's obviously alive + controllable. Floors the power-on brightness only; live
// slider sets afterward can still go to 0.
#define BOOT_MIN_BRIGHTNESS 16

// Note: CRGB type still needed for pattern renderer, but no global array needed

// LedManager instance
LedConfig::LedManager ledMgr;
// ConfigManager instance (depends on ledMgr)
LedConfig::ConfigManager configMgr(ledMgr);
// Pattern renderer instance
PatternRendererBase* patternRenderer = nullptr;

// NimBLE LED Service (ChromaBay custom LED service UUID - restored)
#define SERVICE_UUID           "a0be83e4-8dc9-47f0-ab40-b19721d20ed1"
// Original RX/TX Characteristics
#define CHARACTERISTIC_UUID_RX "a0be83e5-8dc9-47f0-ab40-b19721d20ed1"
#define CHARACTERISTIC_UUID_TX "a0be83e6-8dc9-47f0-ab40-b19721d20ed1"

// New OTA Characteristics
#define CHARACTERISTIC_UUID_DEVICE_INFO "a0be83e7-8dc9-47f0-ab40-b19721d20ed1"
#define CHARACTERISTIC_UUID_OTA_CONTROL "a0be83e8-8dc9-47f0-ab40-b19721d20ed1"
#define CHARACTERISTIC_UUID_OTA_DATA    "a0be83e9-8dc9-47f0-ab40-b19721d20ed1"
#define CHARACTERISTIC_UUID_OTA_STATUS  "a0be83ea-8dc9-47f0-ab40-b19721d20ed1"
#define CHARACTERISTIC_UUID_OTA_SIGNATURE "a0be83eb-8dc9-47f0-ab40-b19721d20ed1"

// Pattern Sync Characteristic - for receiving messagepack-encoded patterns
#define CHARACTERISTIC_UUID_PATTERN_SYNC "a0be83ec-8dc9-47f0-ab40-b19721d20ed1"
#define CHARACTERISTIC_UUID_PLAYLIST_SYNC "a0be83f0-8dc9-47f0-ab40-b19721d20ed1" // pattern cycling playlist

// LED Configuration Characteristics - for getting/setting strip configuration
#define CHARACTERISTIC_UUID_LED_CONFIG_GET "a0be83ed-8dc9-47f0-ab40-b19721d20ed1"
#define CHARACTERISTIC_UUID_LED_CONFIG_SET "a0be83ee-8dc9-47f0-ab40-b19721d20ed1"
// Arbitrary pixel layout (WLED ledmap) upload, per strip.
#define CHARACTERISTIC_UUID_LAYOUT_SET "a0be83f5-8dc9-47f0-ab40-b19721d20ed1"
// Layout read-back: write u8 stripIndex to request; device NOTIFYs the layout chunked.
#define CHARACTERISTIC_UUID_LAYOUT_GET "a0be83f6-8dc9-47f0-ab40-b19721d20ed1"
// Auto-layout camera calibration: write [u8 cmd(1=start,0=stop)][u8 stripIndex(0xFF=all)][u8 brightness(0=>default 40)][u8 mode(0=strobe,1=full;default 1)].
#define CHARACTERISTIC_UUID_CALIBRATION "a0be83f7-8dc9-47f0-ab40-b19721d20ed1"

// Timestamp Sync Characteristic - for synchronizing time across devices
#define CHARACTERISTIC_UUID_TIMESTAMP_SYNC "a0be83ef-8dc9-47f0-ab40-b19721d20ed1"

// Brightness Characteristic - live global brightness (single byte, applied immediately)
#define CHARACTERISTIC_UUID_BRIGHTNESS "a0be83f1-8dc9-47f0-ab40-b19721d20ed1"

// Device Name Characteristic - read/write the user-facing BLE device name
#define CHARACTERISTIC_UUID_DEVICE_NAME "a0be83f2-8dc9-47f0-ab40-b19721d20ed1"

// Button Pin Characteristic - read/write the first button's GPIO (decimal string; "-1" = none).
// Only for apps from before several buttons (feat < 17); BUTTONS_CONFIG has the whole setup.
#define CHARACTERISTIC_UUID_BUTTON_PIN "a0be83f3-8dc9-47f0-ab40-b19721d20ed1"

// Button Event Characteristic - NOTIFY that a button changed what this device plays, so the
// app can follow: "next", "prev", "random" or "cycle". (Brightness has its own notify.)
#define CHARACTERISTIC_UUID_BUTTON_EVENT "a0be83f4-8dc9-47f0-ab40-b19721d20ed1"
// Buttons (feat >= 17): every button's pin and its three actions, and the double-click speed.
// Write: the bytes in buttons.h, always the whole setup. Read: JSON, see onButtonsConfigRead.
#define CHARACTERISTIC_UUID_BUTTONS_CONFIG "a0be83df-8dc9-47f0-ab40-b19721d20ed1"

// Library Command Characteristic - WRITE ops on the on-device pattern set:
//   [0x00]                = clear the whole library
//   [0x01][name UTF-8...] = delete the pattern with that name
#define CHARACTERISTIC_UUID_LIBRARY_CMD "a0be83f8-8dc9-47f0-ab40-b19721d20ed1"
// Read the device's stored pattern library back to the app (notify-chunked), for the app's
// "From Devices" view. App writes any byte to request; device NOTIFYs each stored pattern's
// MessagePack framed [u8 idx][u16 totalLen LE][u16 offset LE][bytes], then a done sentinel idx=0xFF.
#define CHARACTERISTIC_UUID_LIBRARY_DUMP "a0be83f9-8dc9-47f0-ab40-b19721d20ed1"

// Comm/Device settings characteristic - read returns a JSON of the device settings
// (comm mode, wifi ssid, sleep timer, rgb-test, wifi ip); write is a JSON patch. Used to
// provision WiFi over BLE and to flip settings; a mode/ssid change triggers a reboot.
#define CHARACTERISTIC_UUID_COMM_CONFIG "a0be83fa-8dc9-47f0-ab40-b19721d20ed1"

// Audio input (microphone) settings + live levels. Read returns JSON: the WLED-shaped settings
// (en/type/sd/ws/sck/mclk/sq/gain/agc/lim/rise/fall/scale), a status string and the current
// levels, so the app can show a meter while you tune gain. Write is a msgpack patch of the same
// keys; capture restarts with the new settings. Device info carries "audio":1 when present.
#define CHARACTERISTIC_UUID_AUDIO_CONFIG "a0be83e3-8dc9-47f0-ab40-b19721d20ed1"

// Find (network strips' target picker). Write "scan" to look for pixel receivers on the WiFi
// (mDNS + Art-Net ArtPoll, ~3 s), or "shape:<host>" to fetch a target's LED shape. The result
// is JSON, notified when ready; a read returns the latest scan. On a Bluetooth boot both
// answer at once with "link":false (there is no WiFi to look on). See net_find.h.
#define CHARACTERISTIC_UUID_NET_FIND "a0be83e0-8dc9-47f0-ab40-b19721d20ed1"

// TCP transport: port the device listens on in WiFi mode, and the framed-message protocol
// version. Each frame is [u8 channel][u32 len LE][payload]. Channels mirror the BLE
// characteristics (see TcpChannel below). mDNS service: _chromabay._tcp.
#define CHROMABAY_TCP_PORT 8080

// OTA Constants
#define MAX_BLE_CHUNK_SIZE 500 

// --- Device settings + transport selection -----------------------------------------
// Loaded from NVS at boot. gWifiMode is true when this boot is running the WiFi/TCP
// transport (STA connected); false = BLE. Exactly one transport is active per boot; the
// app flips the mode (over whichever transport is live) and the device reboots into it.
DeviceSettings::Settings gSettings;
static bool gWifiMode = false;           // this boot is serving over WiFi/TCP
// A COMM_CONFIG (settings) write, staged for the loop task (which saves to NVS and, if the
// mode/creds changed, reboots into the new transport — never from a BLE/TCP callback).
static uint8_t* commCfgBuf = nullptr;
static size_t   commCfgLen = 0;
static volatile bool newCommCfgAvailable = false;

// Sleep timer: after gSettings.sleepMinutes of no app activity + no button, blank the
// output and pause rendering until any activity wakes it. 0 = disabled.
static bool gAsleep = false;
static uint32_t gLastActivityMs = 0;
static void noteActivity();              // defined below; resets the sleep countdown / wakes

// On/off is tied to GLOBAL BRIGHTNESS: brightness 0 == off (output blanked + render skipped);
// any non-zero == on. The daily schedule + a power toggle just drive brightness, so the one
// control the user already touches is the single source of on/off.
//  - gClockValid: true once we know the wall-clock time (app TIMESTAMP_SYNC or WiFi NTP).
//  - gSchedInOffWindow: schedule edge state; on a transition it sets brightness (0 / last-on).
//  - gBriDark: mirror of "brightness == 0", used to blank once + skip rendering.
// On power loss the clock resets to unknown → schedule inert until the app connects / NTP.
static bool gClockValid = false;
static bool gSchedInOffWindow = false;
static bool gBriDark = false;
static const uint32_t LNZB_DEBOUNCE_MS = 10000; // brightness must hold ~10s before we trust it as "settled"
static void blankAllStrips();            // defined below; writes every LED black once

// Realtime streaming (Art-Net/sACN): while millis() < gRealtimeUntilMs the render loop
// yields to streamed pixels; it lapses back to the pattern/cycle after rtTimeout of silence.
static uint32_t gRealtimeUntilMs = 0;

NimBLEServer* pServer = nullptr;
// Handle of the current central connection (captured in onConnect), so we can request a
// faster connection interval during OTA. 0xFFFF = none.
static uint16_t currentConnHandle = 0xFFFF;
// Original RX/TX Characteristics
// OTA Characteristics

// Pattern Sync Characteristic

// LED Configuration Characteristics
// A board converted from WLED over the air keeps WLED's partition table and its LittleFS, so
// WLED's own /cfg.json and /ledmap*.json are still here on ChromaBay's first boot. The app
// reads them (LAYOUT_GET 0xF0..0xFA, and 0xFB for the rest) and applies the settings, then
// retires them (0xFF).
// Parsing lives in the app (src/lib/wledImport.ts) to keep JSON out of the firmware.
static volatile bool gHasWledFiles = false;
static const uint8_t WLED_FILE_CFG = 0xF0, WLED_FILE_LEDMAP = 0xF1, WLED_FILE_LAST = 0xFA, WLED_RETIRE = 0xFF;
// LAYOUT_GET 0xF8: the layout document (msgpack, see LayoutDoc), all strips in one answer.
static const uint8_t LAYOUT_DOC_REQUEST = 0xF8;
static const std::vector<uint8_t>& layoutDocMpk();
static void wledFilePath(uint8_t code, char* out, size_t n) {
    if (code == WLED_FILE_CFG) snprintf(out, n, "/cfg.json");
    else if (code == WLED_FILE_LEDMAP) snprintf(out, n, "/ledmap.json");
    else snprintf(out, n, "/ledmap%u.json", (unsigned)(code - WLED_FILE_LEDMAP));
}
// The other files, by number: [0xFB][file][part], WLED_PART_SIZE bytes a part (a short or empty
// part is the last one), since a presets.json can outgrow both a frame's u16 total and the heap.
static const uint8_t WLED_FILE_MORE = 0xFB, WLED_TAKE_WIFI = 0xFC;
static const uint8_t WLED_MORE_COUNT = 2; // presets (the app needs them to read the timers), 2D gaps
static const size_t  WLED_PART_SIZE = 8192;
static void wledMorePath(uint8_t file, char* out, size_t n) {
    snprintf(out, n, "%s", file == 0 ? "/presets.json" : "/2d-gaps.json");
}
static volatile uint8_t layoutGetFile = 0, layoutGetPart = 0; // arguments of WLED_FILE_MORE
static volatile int layoutGetRequest = -1;                // strip index requested via LAYOUT_GET write, -1 = none
static volatile uint8_t libraryDumpRequest = 0;     // 1 = whole library, 2 = current pattern only           // set by LIBRARY_DUMP write, served from loop()

// Auto-layout calibration: when active, strips flash a structured-light sequence so the app
// camera can decode each LED's index -> position. Cycle of (1 + bits) frames, each held
// CALIB_FRAME_MS: [ALL-ON ref][bit0][bit1]...[bit(bits-1)]; LED i is on in frame "bitB" iff
// bit B of i is set. (No all-off frame: the decoder gets each pixel's OFF level from the bit
// frames it's dark in, and dropping it keeps the scene bright so the camera doesn't re-expose.)
static volatile bool calibrating = false;
static uint8_t calibStrip = 0xFF;     // which strip flashes (0xFF = all)
static uint8_t calibBits = 8;         // ceil(log2(maxNumLeds))
static uint8_t calibBrightness = 40;  // per-channel white level while flashing (camera-tunable).
                                      // Kept LOW on purpose: at full 255 the LEDs saturate the
                                      // camera and bloom into one solid blob, so adjacent LEDs
                                      // can't be told apart. Dim => distinct dots => decodable.
static uint8_t calibMode = 1;         // 0 = strobe (ALL off/on only — for fast exposure tuning),
                                      // 1 = full structured-light sequence (off/on + bit planes).
static uint32_t calibStartMs = 0;
// Hold each calibration frame this long. Must stay well above the camera's frame interval so
// several frames land cleanly in each slot — at 30fps a 120ms slot only gets ~3 frames and, with
// loop/show() jitter, the bit-planes under-sample and misalign (decode fails even on a perfectly
// sharp image). 220ms ≈ 6-7 frames/slot, which is the value that decoded reliably. Camera motion
// is handled by registration in the decoder, not by blinking faster.
static const uint32_t CALIB_FRAME_MS = 220;

// Blink Pins: a wiring aid. For BLINK_DURATION_MS every strip's data pin (and clock pin, on
// 4-wire chipsets) is released from its LED driver and driven as a plain GPIO, high for one
// second and low for one second, so a meter, scope or bare LED can find which wire is which. The callback only stages the request; the loop task owns the pins (processBlink).
// Another BLINK_PINS write restarts the 10 s run. Any OTHER command ends it early and puts the
// LED drivers back (see onEndpointWrite), as does a button press, a realtime packet, an OTA,
// or the calibration flash.
#define CHARACTERISTIC_UUID_BLINK_PINS "a0be83fe-8dc9-47f0-ab40-b19721d20ed1"
// Diagnostics (read): state + the DiagLog event ring as JSON, for the app's "report a problem"
// form. See diag_log.h. feat >= 7.
#define CHARACTERISTIC_UUID_DIAGNOSTICS "a0be83ff-8dc9-47f0-ab40-b19721d20ed1"
static volatile bool blinkRequest = false;  // BLINK_PINS write: start, or restart, a run
static volatile bool blinkCancel = false;   // any other command: end the run, restore output
static bool gBlinking = false;              // loop-task only: pins are ours, strips torn down
static bool blinkLevel = false;
static uint32_t blinkStartMs = 0;
static uint32_t blinkRtMark = 0;            // gRealtimeUntilMs at start; a change = a stream arrived
static LedConfig::FullLedConfiguration blinkSaved; // the strips to rebuild afterwards
static std::vector<uint8_t> blinkPins;
static const uint32_t BLINK_DURATION_MS = 10000;
static const uint32_t BLINK_HALF_PERIOD_MS = 1000; // 1 s on, 1 s off
// Ends a run and rebuilds the strips; a no-op when not blinking. Also called first by loop-task
// work that reads or rebuilds the strips (a new LED config, a layout), so that work never runs
// against the torn-down state — its command can land after this pass's processBlink().
static void endBlink();

// Timestamp Sync Characteristic

// Playlist Sync Characteristic (pattern cycling)

// Brightness Characteristic (live global brightness)

// Device Name Characteristic (user-settable BLE name; defaults to a MAC-suffixed name)
static String deviceName;
static const char* DEVICE_NAME_FILE = "/device_name.txt";

// Buttons (see buttons.h). Polled in loop() (no ISR) to stay clear of the BLE host task. A fixed
// array, so a settings read on the BLE task never meets a list being reallocated.
static const char* BUTTONS_FILE = "/buttons.bin";       // the settings, in the wire format
static const char* BUTTON_PIN_FILE = "/button_pin.txt"; // the first button's pin; all there was before feat 17
static Buttons::Config gButtons;
static Buttons::Gesture gButtonState[Buttons::MAX];
static bool gButtonActive[Buttons::MAX] = {};           // false: a strip has its pin
static char gButtonsNote[72] = "";                      // what was wrong with the last write, if anything
static bool isButtonPin(int pin) {
    for (size_t i = 0; i < gButtons.count; i++) if (gButtonActive[i] && gButtons.b[i].pin == pin) return true;
    return false;
}

// Name / button writes arrive on the BLE host task but touch flash + advertising, so
// (like patterns/config) they're staged here and applied on the loop task. Doing the
// LittleFS write on the BLE task races the loop's flash writes and can fail to commit.
static volatile bool deviceNamePending = false;
static String pendingDeviceName;
static volatile bool buttonPinPending = false;
static volatile int pendingButtonPin = -1;
static volatile bool buttonsPending = false;   // a whole setup (BUTTONS_CONFIG), under buttonsMux
static volatile bool buttonsApplying = false;
static Buttons::Config pendingButtons;
static portMUX_TYPE buttonsMux = portMUX_INITIALIZER_UNLOCKED;

// Pattern Storage — every fully-reassembled pattern push, oldest first, on its way from the
// BLE host task (onWrite) to the Arduino loop task (processReceivedPattern). A queue, not one
// slot: a library push (the app's "sync") must each reach flash, and "sync all" sends many
// back to back, where a single slot would keep only the newest. Live pushes are coalesced on
// the loop side instead, so a slider drag still only shows the latest.
struct PendingPattern { uint8_t* buf; size_t size; };
static const size_t PATTERN_QUEUE_MAX = 16;
static PendingPattern patternQueue[PATTERN_QUEUE_MAX];
static size_t patternQueueHead = 0;  // oldest entry
static size_t patternQueueCount = 0;
// Guards the queue hand-off between the BLE host task and the loop task. Without it, a
// rapid follow-up write (e.g. dragging a slider) could free a buffer while
// loadPatternFromMessagePack is mid-parse on the loop task -> use-after-free -> garbage
// frame (rainbow artifacts). Only pointers move under it — no allocation or free.
static portMUX_TYPE patternMux = portMUX_INITIALIZER_UNLOCKED;

// Pattern-sync reassembly. A pattern can exceed one BLE write (a CoreBluetooth value
// caps at 512B — e.g. an SVG-fill pattern with a detailed path), so the app sends it in
// chunks framed [u16 totalLen LE][u16 offset LE][payload], same scheme as LAYOUT_SET.
// These are touched only by the BLE host task (onWrite), so no lock is needed here;
// the completed buffer is handed to the loop task via patternQueue under patternMux.
static uint8_t* patternRxBuf = nullptr;
static size_t patternRxSize = 0;
static size_t patternRxAccum = 0;

// Debounced pattern persistence. The pattern is applied to the renderer instantly on
// every BLE update (live preview is unaffected), but writing to flash on every update
// would thrash LittleFS during editing. We stage the latest pattern and persist it
// only once edits settle (see processPatternFlashSave). Loop-task only — no lock.
static uint8_t* patternSaveBuf = nullptr;
static size_t patternSaveSize = 0;
static String patternSaveName;   // pattern name captured at receive, used to key the library
static bool patternSaveDirty = false;
static uint32_t patternSaveChangedAtMs = 0;
static const uint32_t PATTERN_SAVE_DEBOUNCE_MS = 2000;
// The pattern on the LEDs was loaded from the library (a button, or the cycle) after the power-on
// copy was last written, so that copy is of an earlier one. See processPatternFlashSave.
static bool bootCopyStale = false;
static uint32_t bootCopyStaleAtMs = 0;
// false = "current only" (a Live push — persisted as the boot pattern but NOT cycled);
// true  = shown AND added to the library — only a push from an app too old to send the
// top-level `lib` bool. An explicit lib=true (a sync) never gets here: it is stored without
// being shown (see storeLibraryPush).
static bool patternSaveIsLib = true;

// Live global brightness: the app sends a single byte on each slider tick. We stage
// it here (BLE task) and apply it from loop() via ledMgr.setGlobalBrightness() — the
// lightweight path that just rescales output at show(), no strip reallocation. The
// persisted save is debounced so dragging doesn't thrash flash.
static volatile bool newBrightnessAvailable = false;
static volatile uint8_t pendingBrightness = 255;
// The app's UTC offset (minutes) from the latest TIMESTAMP_SYNC, staged for the loop task,
// which saves it if it changed (e.g. daylight saving began). INT16_MIN = nothing staged.
static volatile int16_t pendingTzOffsetMin = INT16_MIN;
static bool brightnessDirty = false;
static uint32_t brightnessChangedAtMs = 0;

// Pattern library + cycling. The device stores a SET of named patterns (see the
// /lib library below). Cycling is just an auto-advance through that set in a stable
// name-sorted order, driven by the SYNCED clock so connected devices step together.
// Cycling on/off is independent of the stored patterns — turning it off only stops
// advancing. The control payload is [u32 intervalMs][u8 enabled][u32 crossfadeMs], staged
// from the BLE task and applied (with flash persistence) on the loop task. The crossfade
// tail is optional so an older app, which sends only the first five bytes, still works.
static uint32_t cycleIntervalMs = 30000; // default 30s
static uint32_t cycleCrossfadeMs = 0;    // 0 = cut between patterns (the behaviour before this existed)
static bool cyclingActive = false;
// The cycle runs on real time (cycleNowMs): slot = now / interval, the same on every device that
// knows the time, whichever phone set it. lastCycleSlot is the slot last applied (-1 = apply on
// the next tick); cycleSkip is how many patterns this device's buttons have moved it on (this
// device only; cleared whenever the app sets the cycle, which lines devices up again).
static int64_t lastCycleSlot = -1;
static int32_t cycleSkip = 0;
// The names to cycle through, in order, as the app sent them (feat 11): every device it sets
// cycling gets the same list, so they agree on each slot's pattern even when one is missing a
// pattern (that device keeps showing its previous one for that slot). Empty = this device's own
// library in name order, as before.
static std::vector<String> cycleList;
static const char* CYCLE_LIST_FILE = "/cycle_list.txt";
static portMUX_TYPE cycleListMux = portMUX_INITIALIZER_UNLOCKED;
static uint8_t* cycleListRxBuf = nullptr;   // being received (BLE task only)
static uint16_t cycleListRxTotal = 0, cycleListRxGot = 0;
static uint8_t* cycleListPending = nullptr; // complete, waiting for the loop task (under the mux)
static uint16_t cycleListPendingLen = 0;
static volatile bool newCycleListAvailable = false;
static uint32_t pendingCycleIntervalMs = 0;
static uint32_t pendingCycleCrossfadeMs = 0;
static bool pendingCycleHasCrossfade = false;
static bool pendingCycleEnabled = false;
static bool newCycleControlAvailable = false;

// Library command queue (see CHARACTERISTIC_UUID_LIBRARY_CMD). Filled in the BLE callback,
// drained in order on the loop task (does flash I/O). A queue, not one slot: the app can
// write several commands (e.g. deletes) before the loop gets to the first.
static const size_t LIB_CMD_MAX = 96;
static const size_t LIB_CMD_QUEUE = 8;
struct LibCmd { uint8_t len; uint8_t data[LIB_CMD_MAX]; };
static LibCmd libCmdQueue[LIB_CMD_QUEUE];
static size_t libCmdHead = 0, libCmdCount = 0; // guarded by libCmdMux
static portMUX_TYPE libCmdMux = portMUX_INITIALIZER_UNLOCKED;
static volatile uint32_t libCmdDropped = 0;

// Pattern library index — declared here so the button handler (above the storage
// helpers) can advance through it. The /lib storage helpers are defined further down.
static std::vector<String> libNames; // file-index i -> pattern name (/lib/<i>.mp)
static std::vector<int> libOrder;     // file-indices sorted by name (cycle/advance order)
static bool libSetActiveByOrderPos(int pos); // defined with the library helpers below

// LED Config Storage
// Like patterns, incoming LED configuration is staged here by the BLE write
// callback and applied later from loop() (see processReceivedLedConfig). The
// BLE callback runs on the NimBLE host task while the render loop runs on the
// Arduino task; applying the config (which frees/reallocates the renderer's
// pixel buffers and destroys/recreates LED strips) directly from the callback
// races with update()/render() and corrupts the output buffers.
static uint8_t* ledConfigBuffer = nullptr;
static size_t ledConfigBufferSize = 0;
static volatile bool newLedConfigAvailable = false;

// Staged arbitrary-layout upload (applied from loop(), same reason as LED config above).
// Reassembled from chunked writes: each frame is [u16 totalLen][u16 offset][bytes].
static uint8_t* layoutBuffer = nullptr;
static size_t layoutBufferSize = 0;     // == totalLen once the first chunk arrives
static size_t layoutAccumLen = 0;       // bytes received so far (in-order)
static uint8_t layoutRxStripIndex = 0xFF;
static volatile bool newLayoutAvailable = false;

bool deviceConnected = false;
String receivedData = "";

// Single-core targets (ESP32-C3, -S2) run the render loop, the NimBLE host, AND the BT
// controller ISRs on one core, so Bluetooth activity preempts LED output. For timing-critical
// one-wire LEDs (WS2812) that shows up as flicker when a refill is delayed past the reset
// window. We can't reprioritize the BT controller ISR from here, but we CAN cut how often the
// vulnerable show() runs — see the single-core mitigations below. (Dual-core boards run the
// loop on core 1 and BLE on core 0, so they don't need this.) Clock+data LEDs (APA102) are
// immune to the timing hit and are the robust choice on single-core hardware.
#if defined(CONFIG_FREERTOS_UNICORE)
static const bool SINGLE_CORE = true;
#else
static const bool SINGLE_CORE = false;
#endif

// Pattern rendering variables
unsigned long lastUpdate = 0;
// Base animation cadence. On single-core we back off a touch (fewer show()s = fewer windows
// for a BLE ISR to glitch WS2812 timing); the difference is imperceptible in the animation.
const unsigned long updateInterval = SINGLE_CORE ? 30 : 20;
unsigned long fpsLastReport = 0;          // serial FPS report timer
uint32_t fpsFrames = 0;                   // rendered frames since last report
static uint32_t gLastFpsX10 = 0;          // the last report's fps x10, for diagnostics

// OTA State Variables
esp_ota_handle_t ota_handle = 0;
const esp_partition_t *update_partition = nullptr;
bool ota_in_progress = false;
int ota_received_size = 0;
uint8_t received_signature[FIRMWARE_SIGNATURE_LENGTH];
bool signature_received = false;

// Signature verification task variables.
// volatile: written by the verification task, read by loop() on the Arduino task.
// volatile too: the task clears this itself just before deleting, and the Arduino/BLE
// tasks read it to decide whether a verifier is parked.
volatile TaskHandle_t signature_task_handle = nullptr;
volatile bool signature_verification_complete = false;
volatile bool signature_verification_result = false;

// OTA finalize is deferred from the BLE callback to loop() so it doesn't block
// the BLE host task. While true, loop() watches signature_verification_complete
// and finalizes (or times out) the update. See finalizeOtaIfReady().
volatile bool ota_finalizing = false;
unsigned long ota_finalize_start_ms = 0;

// When true, the pending finalize skips ECDSA signature verification entirely. Set ONLY
// by the explicit END_OTA_UNSIGNED control command (the app's "install from file" path,
// e.g. reverting to WLED); registry/OTA updates use signed END_OTA and never touch this.
// Reset at the start of every OTA and after each finalize so it can't leak between updates.
volatile bool ota_skip_signature = false;

// Structure to pass data to signature verification task
struct SignatureVerificationData {
    uint8_t signature[FIRMWARE_SIGNATURE_LENGTH];
    const esp_partition_t* partition;
    size_t firmware_size;
};

// Inputs for the parked verifier task. A plain global rather than a malloc handed to
// xTaskCreate: the task now outlives the call that fills this in, and one struct that
// lives as long as the OTA state around it cannot be leaked by an abort path.
SignatureVerificationData ota_verify_data = {};

// What a released verifier is being told to do. Carried in the task notification VALUE rather
// than a shared global: a task standing down and a task freshly started for the next update
// must not be able to read each other's intent.
static const uint32_t OTA_VERIFY_RUN        = 1;
static const uint32_t OTA_VERIFY_STAND_DOWN = 2;

// Timestamp synchronization variables
unsigned long syncedTimestampMs = 0;    // The synchronized timestamp from mobile app
unsigned long syncedLocalTime = 0;      // Local millis() when the sync was received
bool timestampSynced = false;           // Whether we have received a sync
// Full-precision wall clock (the 32-bit syncedTimestampMs above wraps ~every 49 days, fine
// for animation phase but not absolute time). Captured from the same 64-bit sync; feeds the
// Clock node via WallClock::set() in loop().
uint64_t syncedEpochMs = 0;
uint32_t syncedEpochLocalMs = 0;

// Function to get the current synchronized timestamp
unsigned long getSynchronizedTime() {
    if (timestampSynced) {
        // Calculate elapsed time since sync point using local millis()
        unsigned long currentLocalTime = millis();
        unsigned long elapsedTime = currentLocalTime - syncedLocalTime;
        return syncedTimestampMs + elapsedTime;
    } else {
        // Fall back to local time if no sync received
        return millis();
    }
}

// Function to verify firmware signature using PSA Crypto API
bool verifyFirmwareSignature(const uint8_t* signature, size_t sigLen, const esp_partition_t* partition, size_t firmware_size) {
    if (sigLen != FIRMWARE_SIGNATURE_LENGTH) {
        Serial.printf("Invalid signature length: %d, expected %d\n", sigLen, FIRMWARE_SIGNATURE_LENGTH);
        return false;
    }

    psa_status_t status;
    psa_key_id_t key_id;
    psa_key_attributes_t attributes = PSA_KEY_ATTRIBUTES_INIT;
    uint8_t firmware_hash[PSA_HASH_LENGTH(PSA_ALG_SHA_256)];

    // Initialize PSA Crypto
    status = psa_crypto_init();
    if (status != PSA_SUCCESS) {
        Serial.printf("Failed to initialize PSA Crypto: %ld\n", status);
        return false;
    }

    // Prepare public key in uncompressed format for PSA (0x04 + X + Y)
    uint8_t uncompressed_key[65];
    uncompressed_key[0] = 0x04; // Uncompressed point indicator
    memcpy(&uncompressed_key[1], FIRMWARE_PUBLIC_KEY, 64); // Copy X + Y coordinates

    // Set key attributes for ECDSA P-256 public key
    psa_set_key_usage_flags(&attributes, PSA_KEY_USAGE_VERIFY_HASH);
    psa_set_key_algorithm(&attributes, PSA_ALG_ECDSA(PSA_ALG_SHA_256));
    psa_set_key_type(&attributes, PSA_KEY_TYPE_ECC_PUBLIC_KEY(PSA_ECC_FAMILY_SECP_R1));
    psa_set_key_bits(&attributes, 256);

    // Import the public key
    status = psa_import_key(&attributes, uncompressed_key, sizeof(uncompressed_key), &key_id);
    if (status != PSA_SUCCESS) {
        Serial.printf("Failed to import public key: %ld\n", status);
        psa_reset_key_attributes(&attributes);
        return false;
    }

    // Hash the firmware data using PSA
    psa_hash_operation_t hash_op = PSA_HASH_OPERATION_INIT;
    status = psa_hash_setup(&hash_op, PSA_ALG_SHA_256);
    if (status != PSA_SUCCESS) {
        Serial.printf("Failed to setup hash operation: %ld\n", status);
        psa_destroy_key(key_id);
        psa_reset_key_attributes(&attributes);
        return false;
    }

    // Read firmware from partition in chunks and hash it
    const size_t CHUNK_SIZE = 4096;
    uint8_t* chunk_buffer = (uint8_t*)malloc(CHUNK_SIZE);
    if (!chunk_buffer) {
        Serial.println("Failed to allocate chunk buffer for hashing");
        psa_hash_abort(&hash_op);
        psa_destroy_key(key_id);
        psa_reset_key_attributes(&attributes);
        return false;
    }

    size_t remaining = firmware_size;
    size_t offset = 0;
    bool hash_success = true;

    while (remaining > 0 && hash_success) {
        size_t to_read = (remaining < CHUNK_SIZE) ? remaining : CHUNK_SIZE;
        
        esp_err_t read_err = esp_partition_read(partition, offset, chunk_buffer, to_read);
        if (read_err != ESP_OK) {
            Serial.printf("Failed to read partition at offset %d: %s\n", offset, esp_err_to_name(read_err));
            hash_success = false;
            break;
        }
        
        status = psa_hash_update(&hash_op, chunk_buffer, to_read);
        if (status != PSA_SUCCESS) {
            Serial.printf("Failed to update hash: %ld\n", status);
            hash_success = false;
            break;
        }
        
        offset += to_read;
        remaining -= to_read;
    }

    free(chunk_buffer);

    if (!hash_success) {
        psa_hash_abort(&hash_op);
        psa_destroy_key(key_id);
        psa_reset_key_attributes(&attributes);
        return false;
    }

    size_t hash_length;
    status = psa_hash_finish(&hash_op, firmware_hash, sizeof(firmware_hash), &hash_length);
    if (status != PSA_SUCCESS) {
        Serial.printf("Failed to finish hash: %ld\n", status);
        psa_destroy_key(key_id);
        psa_reset_key_attributes(&attributes);
        return false;
    }

    // Verify signature (r||s format)
    status = psa_verify_hash(key_id, PSA_ALG_ECDSA(PSA_ALG_SHA_256), 
                            firmware_hash, sizeof(firmware_hash), 
                            signature, sigLen);
    
    bool verification_result = (status == PSA_SUCCESS);
    
    if (verification_result) {
        Serial.println("Firmware signature verification PASSED");
    } else {
        Serial.println("Firmware signature verification FAILED");
    }

    // Cleanup
    psa_destroy_key(key_id);
    psa_reset_key_attributes(&attributes);
    
    return verification_result;
}

// Signature verification task (runs on separate thread with large stack).
//
// Created at the START of an OTA and parked here until the finalize wakes it. It used to
// be created at the finalize instead, which is the worst possible moment: 16 KB is the
// largest single allocation an update makes, and the heap is at its thinnest once the
// transfer's in-flight buffers have been through it. A real update failed exactly there —
// all 1.4 MB pushed, then OTA_ERR_TASK_CREATE. See otaVerifyTaskStart().
void signatureVerificationTask(void* parameter) {
    (void)parameter;

    // Released by otaVerifyTaskRelease(), either to do the work or to stand down.
    uint32_t order = OTA_VERIFY_STAND_DOWN;
    xTaskNotifyWait(0, UINT32_MAX, &order, portMAX_DELAY);

    if (order == OTA_VERIFY_RUN) {
        Serial.println("OTA: Starting signature verification on dedicated task...");

        // Call the PSA signature verification with large stack
        signature_verification_result = verifyFirmwareSignature(
            ota_verify_data.signature,
            FIRMWARE_SIGNATURE_LENGTH,
            ota_verify_data.partition,
            ota_verify_data.firmware_size
        );

        signature_verification_complete = true;
        // The number that justifies the sizes in OTA_VERIFY_STACKS. Printed every time so it
        // stays honest as mbedtls/PSA changes underneath us.
        Serial.printf("OTA: sig_verify stack headroom left: %u bytes\n",
                      (unsigned)uxTaskGetStackHighWaterMark(nullptr));
    } else {
        Serial.println("OTA: signature verification task standing down (not needed).");
    }

    // The handle was already claimed by whoever released us, so there is nothing to clear
    // here — and nothing that can still be holding a pointer to this task. FreeRTOS reclaims
    // the stack once the idle task runs, which is why nothing is freed by hand.
    vTaskDelete(nullptr);
}

static void otaVerifyTaskRelease(bool cancelled);  // defined below; stands a parked task down

static void otaVerifyTaskRelease(bool cancelled);  // defined below; stands a parked task down

// What we are willing to give the verifier, best first.
//
// A task stack must come from ONE contiguous run of internal 8-bit DRAM, which is a far
// scarcer thing than the free-heap total implies. Butterfly — a classic ESP32 driving a real
// installation — reported 70 KB free and still could not place 16 KB, so asking once and
// giving up meant refusing to update the device at all. Ask for the comfortable size, then
// settle. 16 KB was a guess and a costly one: measured on hardware, the verification leaves
// 12,956 of 16,384 bytes untouched, so it actually uses about 3.4 KB. Every size below keeps
// well over twice that, and the headroom is logged on every run so this stays a measurement
// rather than a new guess.
static const uint32_t OTA_VERIFY_STACKS[] = { 12288, 8192, 6144 };

// Reserve the verifier task up front. Returns false only if even the smallest stack won't
// fit, which the caller reports BEFORE a megabyte is transferred rather than after. Any
// leftover task from a previous aborted OTA is given a moment to finish dying.
static bool otaVerifyTaskStart() {
    // A verifier still parked from an earlier update should not exist by the time we get
    // here, but stand it down rather than strand it if it does.
    if (signature_task_handle != nullptr) otaVerifyTaskRelease(true);

    signature_verification_complete = false;
    signature_verification_result = false;

    for (size_t i = 0; i < sizeof(OTA_VERIFY_STACKS) / sizeof(OTA_VERIFY_STACKS[0]); i++) {
        TaskHandle_t handle = nullptr;
        BaseType_t created = xTaskCreate(
            signatureVerificationTask, "sig_verify", OTA_VERIFY_STACKS[i], nullptr, 1, &handle);
        if (created == pdPASS) {
            if (i > 0) {
                Serial.printf("OTA: verifier placed with a %u-byte stack (%u would not fit)\n",
                              (unsigned)OTA_VERIFY_STACKS[i], (unsigned)OTA_VERIFY_STACKS[0]);
            }
            signature_task_handle = handle;
            return true;
        }
    }
    // Free heap alone never explained this failure; the largest contiguous block does.
    Serial.printf("OTA: no room for a verify task — free %u, largest internal block %u\n",
                  (unsigned)ESP.getFreeHeap(),
                  (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT));
    return false;
}

// Wake the parked task: cancelled=false to verify, cancelled=true to have it exit and
// return its stack. Safe to call when no task is parked, and safe to call repeatedly.
//
// The handle is CLAIMED before the notify, and that is the whole point rather than tidiness.
// The Wi-Fi lost-link cleanup runs on every tick that finds no client, and the verifier is a
// low-priority task that may not be scheduled for many milliseconds. A release that merely
// READ the handle therefore re-fired on every one of those ticks — and the moment the task
// reached vTaskDelete, the next notify wrote into a freed TCB. That is heap corruption on the
// loop task, and it is how a device went dark after a burst of abandoned updates.
static void otaVerifyTaskRelease(bool cancelled) {
    TaskHandle_t handle = signature_task_handle;
    if (handle == nullptr) return;
    signature_task_handle = nullptr;  // claimed: exactly one release can ever reach this task
    xTaskNotify(handle, cancelled ? OTA_VERIFY_STAND_DOWN : OTA_VERIFY_RUN,
                eSetValueWithOverwrite);
}

// The link carrying an update went away.
//
// One function because there is more than one way to lose a link and they must all clean up
// identically. Bluetooth did this inline and Wi-Fi did not do it at all, which is the bug: a
// Wi-Fi client that vanished mid-update left `ota_in_progress` set, the OTA handle open, a
// 16 KB verifier parked forever, and — if it vanished during the finalize — `ota_finalizing`
// true beside a handle about to be zeroed, so loop() would hand esp_ota_end() a dead handle.
// Nothing reset any of it short of a reboot.
//
// Genuinely idempotent, which matters because the Wi-Fi caller runs on EVERY tick that finds
// no client: the first call clears every flag it tests and otaVerifyTaskRelease() claims the
// task handle, so the guard below is true forever after until another update starts.
static void abortOtaForLostLink(const char *why) {
    if (!ota_in_progress && signature_task_handle == nullptr && !ota_finalizing) return;
    Serial.printf("%s during OTA. Aborting OTA.\n", why);
    DiagLog::note("ota abort: %.18s", why);
    SentryReporting::logWarn("OTA abort: %s", why);
    if (ota_handle != 0) esp_ota_abort(ota_handle);
    otaVerifyTaskRelease(true);
    SentryReporting::otaFinish(false);
    // ota_finalizing FIRST: it is the one flag that, left set beside a zeroed handle, turns a
    // lost link into esp_ota_end(0) on the loop task.
    ota_finalizing = false;
    ota_in_progress = false;
    ota_handle = 0;
    ota_received_size = 0;
    signature_received = false;
    ota_skip_signature = false;
    Endpoints::notify(CHARACTERISTIC_UUID_OTA_STATUS, "OTA_ERR_DISCONNECTED");
}


// Function to update the Device Info characteristic
// This should be called periodically or when relevant info changes (e.g., heap on connect)
// The ESP32 variant this firmware is running on. Matches the app's registry `chip` field
// and esptool's --chip name, so the app can pick the right OTA image and never push a
// wrong-architecture build to a device.
static const char* chipModelName() {
    esp_chip_info_t ci;
    esp_chip_info(&ci);
    switch (ci.model) {
        case CHIP_ESP32:   return "esp32";
        case CHIP_ESP32S2: return "esp32s2";
        case CHIP_ESP32S3: return "esp32s3";
        case CHIP_ESP32C3: return "esp32c3";
        default:           return "unknown";
    }
}

// Build the device-info JSON. Shared by the BLE characteristic and the WiFi/TCP transport.
// `feat` lets the app gate features/prompt upgrades; `mode`/`ip` tell it which transport is
// live and where to reach the device on WiFi.
// The factory eFuse MAC as 12 lowercase hex digits: the same `device_id` sentry-micro tags the
// device's own events with, so the app can tag its events to match and a report can be joined
// across the app and firmware Sentry projects.
static String deviceIdHex() {
    uint8_t mac[6] = {0};
    char id[13] = "";
    if (esp_efuse_mac_get_default(mac) == ESP_OK)
        snprintf(id, sizeof(id), "%02x%02x%02x%02x%02x%02x", mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
    return String(id);
}

// A string as a JSON string literal's contents (pattern and device names are user text).
static String jsonEscape(const char* in) {
    String o;
    for (const char* c = in; *c; c++) {
        char ch = *c;
        if (ch == '"' || ch == '\\') { o += '\\'; o += ch; }
        else if ((uint8_t)ch < 0x20) { char b[8]; snprintf(b, sizeof(b), "\\u%04x", (unsigned)(uint8_t)ch); o += b; }
        else o += ch;
    }
    return o;
}

// Whether the pattern on the LEDs is a stored library pattern (part of the cycle), or a Live
// one only shown. Empty name = nothing loaded.
static bool currentPatternIsLibrary() {
    if (!patternRenderer) return false;
    const char* n = patternRenderer->getCurrentPatternName();
    for (const String& l : libNames) if (l == n) return true;
    return false;
}

String buildDeviceInfoJson() {
    String j = "{";
    j += "\"fw_ver\":\"" + String(FIRMWARE_VERSION) + "\",";
    j += "\"hw_ver\":\"" + String(HARDWARE_VERSION) + "\",";
    j += "\"feat\":" + String(FIRMWARE_FEATURES) + ",";
    if (gHasWledFiles) j += "\"wled\":1,"; // WLED's settings are still on flash (see gHasWledFiles)
    j += "\"audio\":1,"; // AUDIO_CONFIG endpoint + audio automation shapes + Audio node
    j += "\"motion\":1,\"power\":1,"; // MOTION_CONFIG + POWER_CONFIG endpoints, motion shapes + nodes
    if (gBoardDetected) j += "\"board\":\"cb-ctrl-a\",";
    if (Power::g_pct >= 0.0f) j += "\"bat\":" + String((int)lroundf(Power::g_pct)) + ",";
    if (Power::g_dimFrom) j += "\"dimFrom\":" + String(Power::g_dimFrom) + ",";
    if (Power::g_usb >= 0) j += "\"usb\":" + String((int)Power::g_usb) + ",";
    // Does THIS image support WiFi, and how big is the OTA slot the app can flash into? The
    // app compares `slot` (the size of the partition the NEXT OTA writes to — the inactive
    // app slot, read from the live partition table, so it's correct even on devices we only
    // ever reached over OTA / WLED-conversion) against a variant's image size to pick the
    // WiFi vs no-WiFi build that actually fits.
    j += "\"wifi\":" + String(CHROMABAY_WIFI ? 1 : 0) + ",";
    { const esp_partition_t* up = esp_ota_get_next_update_partition(NULL);
      if (up) j += "\"slot\":" + String((uint32_t)up->size) + ","; }
    j += "\"chip\":\"" + String(chipModelName()) + "\",";
    j += "\"id\":\"" + deviceIdHex() + "\",";
    j += "\"name\":\"" + deviceName + "\",";
    j += "\"mode\":\"" + String(gWifiMode ? "wifi" : "ble") + "\",";
#if CHROMABAY_WIFI
    if (gWifiMode) j += "\"ip\":\"" + WiFi.localIP().toString() + "\",";
    // Play together: its group, its role in it and who leads (ids as in "id"), so the app can
    // show one card per group and send the controls to the leader.
    if (gWifiMode && gSettings.ptEnable) {
        const Group::State& g = Group::st();
        j += "\"ptg\":\"" + jsonEscape(gSettings.ptGroup.c_str()) + "\",\"ptr\":\"" + String(Group::roleName(g.role)) + "\",";
        if (g.leaderId) { char b[13]; j += "\"ptl\":\"" + String(Group::idText(g.leaderId, b)) + "\","; }
    }
#endif
    j += "\"sleep\":" + String(gSettings.sleepMinutes) + ",";
    j += "\"rgbtest\":" + String(gSettings.rgbTest ? 1 : 0) + ",";
    // Content generations (content_gen.h) and the live brightness — brightness changes all the
    // time and isn't part of "config changed", so an app reusing a cached config takes it from here.
    j += "\"gcfg\":" + String(ContentGen::get(ContentGen::CFG)) + ",";
    j += "\"glay\":" + String(ContentGen::get(ContentGen::LAY)) + ",";
    j += "\"glib\":" + String(ContentGen::get(ContentGen::LIB)) + ",";
    j += "\"bri\":" + String(ledMgr.getGlobalBrightness()) + ",";
    // What it's playing (feat 11): the pattern on the LEDs ("" = none), whether that's only a
    // Live pattern (not in the library), and the cycle: on/off, interval and crossfade in ms.
    j += "\"pat\":\"" + jsonEscape(patternRenderer ? patternRenderer->getCurrentPatternName() : "") + "\",";
    j += "\"live\":" + String(currentPatternIsLibrary() ? 0 : 1) + ",";
    j += "\"cyc\":" + String(cyclingActive ? 1 : 0) + ",";
    j += "\"cyci\":" + String((unsigned long)cycleIntervalMs) + ",";
    j += "\"cycf\":" + String((unsigned long)cycleCrossfadeMs) + ",";
    // What the current pattern holds (its operators and their buffers): free heap + this is
    // what a different pattern could use. The app checks a pattern against it before sending.
    j += "\"ph\":" + String(patternRenderer ? patternRenderer->patternHeapBytes() : 0) + ",";
    j += "\"heap\":" + String(ESP.getFreeHeap());
    j += "}";
    return j;
}

static void onDeviceInfoRead(Endpoints::Link& link) {
    link.send(buildDeviceInfoJson());
}

#if CHROMABAY_WIFI
static String wifiLinkText(); // WifiLink::linkText()
#endif

// What the device is doing and has just done, for a problem report (diag_log.h). Read on demand:
// built here, not kept up to date.
static void onDiagnosticsRead(Endpoints::Link& link) {
    const uint32_t now = millis();
    uint32_t notes = 0;
    String j = "{";
    j += "\"id\":\"" + deviceIdHex() + "\",";
    j += "\"fw\":\"" + String(FIRMWARE_VERSION) + "\",";
    j += "\"up\":" + String(now) + ",";
    // How this boot started (esp_reset_reason / esp_sleep_get_wakeup_cause numbers), and, after a
    // battery deep sleep, the reading it went to sleep at.
    j += "\"rst\":" + String((int)esp_reset_reason()) + ",\"wake\":" + String((int)esp_sleep_get_wakeup_cause()) + ",";
    if (gSleepCount) j += "\"slept\":[" + String(gSleepCount) + "," + String(gSleptAtVolts, 3) + "," + String(gSleptAtPct, 1) + "],";
    j += "\"heap\":" + String(ESP.getFreeHeap()) + ",";
    j += "\"minheap\":" + String(ESP.getMinFreeHeap()) + ",";
    j += "\"maxblock\":" + String((uint32_t)heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT)) + ",";
    j += "\"fps10\":" + String(gLastFpsX10) + ",";
    j += "\"bri\":" + String(ledMgr.getGlobalBrightness()) + ",";
    j += "\"bri_pending\":" + String(newBrightnessAvailable ? 1 : 0) + ",";
    j += "\"pattern\":\"" + String(patternRenderer ? patternRenderer->getCurrentPatternName() : "") + "\",";
    j += "\"lib\":" + String((unsigned)libNames.size()) + ",";
    j += "\"cycling\":" + String(cyclingActive ? 1 : 0) + ",";
    j += "\"synced\":" + String(timestampSynced ? 1 : 0) + ",";
    j += "\"clock\":" + String((unsigned long)getSynchronizedTime()) + ",";
    j += "\"streaming\":" + String((int32_t)(now - gRealtimeUntilMs) < 0 ? 1 : 0) + ",";
    j += "\"asleep\":" + String(gAsleep ? 1 : 0) + ",";
    j += "\"dark\":" + String(gBriDark ? 1 : 0) + ",";
    j += "\"blinking\":" + String(gBlinking ? 1 : 0) + ",";
    j += "\"calibrating\":" + String(calibrating ? 1 : 0) + ",";
    j += "\"ota\":" + String(ota_in_progress ? 1 : 0) + ",";
    j += "\"mode\":\"" + String(gWifiMode ? "wifi" : "ble") + "\",";
#if CHROMABAY_WIFI
    if (gWifiMode) j += "\"wifi\":\"" + wifiLinkText() + "\",";
#endif
    // The mic, if one is set up: what it is doing, and whether it is delivering.
    if (AudioInput::g_settings.enabled)
        j += "\"audio\":\"" + String(AudioInput::g_status) + " / blocks " + String((unsigned)AudioInput::g_blocks) + "\",";
    if (MotionInput::g_settings.enabled)
        j += "\"motion\":\"" + String(MotionInput::g_status) + " / n " + String((unsigned)MotionInput::g_samples) + "\",";
    if (Power::g.batPin >= 0)
        j += "\"bat\":\"" + String(Power::g_volts, 2) + "V " + String(Power::stateText()) + "\",";
    // Events last, newest first to go if the link can't carry them all (BLE: 512 bytes).
    String head = j + "\"notes\":";
    size_t limit = link.maxLen();
    const size_t tail = 16; // the notes count, the key and the closing brace
    String ev = DiagLog::json(&notes, limit ? (limit > head.length() + tail ? limit - head.length() - tail : 2) : 0);
    j = head + String(notes) + ",\"events\":" + ev + "}";
    link.send(j);
}

void updateDeviceInfoCharacteristic() {
    // Seeds the value a BLE read answers from, and pushes the change to whichever link is
    // attached. (Always an explicit length: NimBLE's setValue(const char*) has proven
    // unreliable for strings.)
    Endpoints::notify(CHARACTERISTIC_UUID_DEVICE_INFO, buildDeviceInfoJson());
}

// --- Shared staging/serialization helpers (used by BOTH the BLE callbacks and the WiFi
// --- TCP transport, so a command behaves identically over either link) -----------------

// Any inbound command or button press counts as activity: reset the sleep countdown and,
// if we were asleep, wake (rendering resumes in loop()).
static void noteActivity() {
    gLastActivityMs = millis();
    if (gAsleep) { gAsleep = false; Serial.println("[Sleep] woke on activity"); DiagLog::note("wake"); }
}

// Write every LED on every strip black and push it out once. Used when going to sleep or
// entering a scheduled-off window; the render guard then keeps rendering paused so it stays
// dark (the configured brightness is untouched, so waking restores the look).
static void blankAllStrips() {
    // Dither-safe blank: writing black + show() alone leaves a dithered strip lit (show()
    // re-emits the last dither target). ledMgr.blank() zeroes the dither buffers + transmits
    // black, so the LEDs actually go dark for sleep / scheduled-off.
    ledMgr.blank();
}

// Hand a fully-reassembled pattern msgpack buffer to the render loop. Takes ownership of
// `full`. Safe to call from either task — the queue is under patternMux.
void stageCompletePattern(uint8_t* full, size_t fullLen) {
    if (!full) return;
    DiagLog::note("pat rx %uB", (unsigned)fullLen);
    TTRACE("[T] pattern rx %u bytes @%lu\n", (unsigned)fullLen, (unsigned long)millis());
    noteActivity();
    uint8_t* dropped = nullptr;
    portENTER_CRITICAL(&patternMux);
    if (patternQueueCount == PATTERN_QUEUE_MAX) { // the loop hasn't kept up: drop the oldest
        dropped = patternQueue[patternQueueHead].buf;
        patternQueueHead = (patternQueueHead + 1) % PATTERN_QUEUE_MAX;
        patternQueueCount--;
    }
    patternQueue[(patternQueueHead + patternQueueCount) % PATTERN_QUEUE_MAX] = { full, fullLen };
    patternQueueCount++;
    portEXIT_CRITICAL(&patternMux);
    if (dropped != nullptr) { Serial.println("Pattern queue full — dropped the oldest push"); free(dropped); }
}

// Stage raw LED-config msgpack for processReceivedLedConfig() to apply on the loop task.
void stageLedConfigBytes(const uint8_t* data, size_t len) {
    if (!data || len == 0) return;
    noteActivity();
    if (ledConfigBuffer != nullptr) { free(ledConfigBuffer); ledConfigBuffer = nullptr; ledConfigBufferSize = 0; }
    ledConfigBuffer = (uint8_t*)malloc(len);
    if (ledConfigBuffer != nullptr) {
        memcpy(ledConfigBuffer, data, len);
        ledConfigBufferSize = len;
        newLedConfigAvailable = true;
    } else {
        Serial.println("LED Config: alloc failed");
        ledConfigBufferSize = 0;
    }
}

// Serialize the current LED configuration to MessagePack (same shape the BLE LED_CONFIG_GET
// read returns). Caller owns the returned buffer (free it); returns nullptr on failure.
uint8_t* serializeLedConfigMpack(size_t* outLen) {
    LedConfig::FullLedConfiguration cfg = configMgr.getCurrentConfigurationFromManager();
    mpack_writer_t writer;
    char* buf = nullptr; size_t sz = 0;
    mpack_writer_init_growable(&writer, &buf, &sz);
    mpack_start_map(&writer, 2);
    mpack_write_cstr(&writer, "gb"); mpack_write_u8(&writer, cfg.globalBrightness);
    mpack_write_cstr(&writer, "strips");
    mpack_start_array(&writer, cfg.strips.size());
    size_t stripIdx = 0; // cfg is read back from ledMgr, so its strips are ledMgr's, in order
    for (const auto& strip : cfg.strips) {
        // Every field the config file stores, keys shared with ConfigKeys. The app reads
        // gm/wp/de back and writes them on the next save, so omitting them here reset gamma,
        // white point and dither to defaults whenever any LED setting was saved.
        const bool net = strip.isNetwork();
        const size_t si = stripIdx;
        const bool usb = USB_MATRIX_ENABLED && strip.chipset == LedConfig::LedChipset::USB_MATRIX;
        mpack_start_map(&writer, net ? 22 : usb ? 22 : 16);
#if USB_MATRIX_ENABLED
        if (usb) {
            // Read-only status: "starting", "computer" (one is on the USB port, so it stays a
            // serial port), "waiting" (nothing plugged in), "swapped" (D+ and D- are),
            // "shorted" (they touch), "connected", "other" (something that
            // isn't the matrix), "error", "stopped"; pictures sent, a second and in all; packets
            // the matrix refused.
            const auto& um = UsbMatrix::Driver::get();
            mpack_write_cstr(&writer, "ust");  mpack_write_cstr(&writer, um.status());
            mpack_write_cstr(&writer, "ufps"); mpack_write_u8(&writer, um.fps());
            mpack_write_cstr(&writer, "ufr");  mpack_write_u32(&writer, um.frames());
            mpack_write_cstr(&writer, "uwhy"); mpack_write_cstr(&writer, um.why());
            mpack_write_cstr(&writer, "uprt"); mpack_write_u32(&writer, um.port());
            mpack_write_cstr(&writer, "uerr"); mpack_write_u32(&writer, um.refused());
        }
#endif
        if (net) {
            mpack_write_cstr(&writer, LedConfig::ConfigKeys::NET_HOST);   mpack_write_cstr(&writer, strip.host);
            mpack_write_cstr(&writer, LedConfig::ConfigKeys::NET_PORT);   mpack_write_u16(&writer, strip.netPort);
            mpack_write_cstr(&writer, LedConfig::ConfigKeys::NET_OFFSET); mpack_write_u32(&writer, strip.netOffset);
            // Read-only status for the app's status line: the resolved IP, or "resolving",
            // "notfound", "nolink" (a Bluetooth boot has no WiFi to send on); and frames sent.
            const LedConfig::LedBus* bus = ledMgr.getStrip(si);
            const NetOutputBus* nb = bus ? bus->netBus() : nullptr;
            mpack_write_cstr(&writer, "nst"); mpack_write_cstr(&writer, nb && nb->held() ? "nomem" : NetOut::statusOf(nb ? nb->slot() : -1).c_str());
            mpack_write_cstr(&writer, "nfr"); mpack_write_u32(&writer, nb ? nb->framesSent() : 0);
            // Frames a second the networked strips are held to (0 = every frame; see the send
            // budget in net_output.h).
            mpack_write_cstr(&writer, "nfps"); mpack_write_u8(&writer, (uint8_t)NetOut::sendFpsFor(NetOut::totalPixels()));
        }
        mpack_write_cstr(&writer, "cs");  mpack_write_u8(&writer, static_cast<uint8_t>(strip.chipset));
        mpack_write_cstr(&writer, "pin"); mpack_write_u8(&writer, strip.pin);
        mpack_write_cstr(&writer, "clk"); mpack_write_u8(&writer, strip.clockPin);
        mpack_write_cstr(&writer, LedConfig::ConfigKeys::SPI_KHZ); mpack_write_u16(&writer, strip.spiKhz);
        // Read-only status, not a setting: how the strip is actually driven ("spi", "bitbang",
        // "rmt"), so the app can say when a 4-wire strip couldn't get hardware SPI.
        mpack_write_cstr(&writer, "drv"); mpack_write_cstr(&writer, ledMgr.stripDriver(stripIdx++));
        mpack_write_cstr(&writer, "num"); mpack_write_u16(&writer, strip.numLeds);
        mpack_write_cstr(&writer, "co");  mpack_write_u8(&writer, static_cast<uint8_t>(strip.colorOrder));
        mpack_write_cstr(&writer, "rmt"); mpack_write_u8(&writer, strip.rmtChannel);
        mpack_write_cstr(&writer, "w");   mpack_write_u16(&writer, strip.width);
        mpack_write_cstr(&writer, "h");   mpack_write_u16(&writer, strip.height);
        mpack_write_cstr(&writer, "ort"); mpack_write_u8(&writer, strip.orientation);
        mpack_write_cstr(&writer, LedConfig::ConfigKeys::GAMMA);       mpack_write_u16(&writer, (uint16_t)(strip.gamma * 100.0f + 0.5f));
        mpack_write_cstr(&writer, LedConfig::ConfigKeys::WHITE_POINT); mpack_write_u32(&writer, ((uint32_t)strip.wpR << 16) | ((uint32_t)strip.wpG << 8) | (uint32_t)strip.wpB);
        mpack_write_cstr(&writer, LedConfig::ConfigKeys::DITHER);      mpack_write_bool(&writer, strip.ditherEnable);
        mpack_write_cstr(&writer, LedConfig::ConfigKeys::AUTO_WHITE);  mpack_write_u8(&writer, strip.autoWhiteMode);
        mpack_write_cstr(&writer, LedConfig::ConfigKeys::W_LED_COLOR); mpack_write_u32(&writer, ((uint32_t)strip.wLedR << 16) | ((uint32_t)strip.wLedG << 8) | (uint32_t)strip.wLedB);
        mpack_finish_map(&writer);
    }
    mpack_finish_array(&writer);
    mpack_finish_map(&writer);
    if (mpack_writer_destroy(&writer) != mpack_ok || !buf) { if (buf) free(buf); return nullptr; }
    if (outLen) *outLen = sz;
    return (uint8_t*)buf;
}

// NimBLE Server Callbacks
// Diagnostic: logs how many patterns the device currently has (RAM cycling state +
// what's persisted in flash). Defined later alongside the flash helpers; declared here
// so the BLE callbacks can trace pattern count across connect/disconnect.
static void logPatternState(const char* when);

class ServerCallbacks: public NimBLEServerCallbacks {
    void onConnect(NimBLEServer* pServer, ble_gap_conn_desc* desc) {
        deviceConnected = true;
        currentConnHandle = desc ? desc->conn_handle : 0xFFFF;
        noteActivity();
        SentryReporting::setBleConnected(true);  // a route for any buffered crash report
        Serial.println("BLE Client Connected");
        DiagLog::note("ble connect");
        logPatternState("connect");
        // Update device info characteristic as heap might have changed or client needs fresh info
        updateDeviceInfoCharacteristic();
        // Note: Mobile app will send timestamp sync after connection is established
    };

    void onDisconnect(NimBLEServer* pServer) {
        currentConnHandle = 0xFFFF;
        deviceConnected = false;
        SentryReporting::setBleConnected(false);
        SentryReporting::recordDisconnect();
        // Warning, not info: on this device a disconnect is usually the app's problem to
        // recover from, and the count alone has never been enough to tell a phone walking
        // out of range from a link that dies while sitting still. The uptime is the tell.
        SentryReporting::logWarn("BLE disconnect after %us up%s", (unsigned)(millis() / 1000),
                                 ota_in_progress ? ", mid-OTA" : "");
        Serial.println("BLE Client Disconnected");
        DiagLog::note("ble disconnect");
        logPatternState("disconnect");
        // If OTA was in progress and client disconnects, abort it to free resources
        abortOtaForLostLink("BLE client disconnected");
    }
};

// NimBLE Characteristic Callbacks (for original RX characteristic)
static void onRxWrite(const uint8_t* data, size_t len, Endpoints::Link& link) {
    (void)data; (void)len; (void)link;
        std::string rxValue((const char*)data, len);
        
        if (rxValue.length() > 0) {
            receivedData = "";
            for (int i = 0; i < rxValue.length(); i++) {
                receivedData += rxValue[i];
            }
            Serial.println("BLE Received (RX): " + receivedData);
            
            // Process general BLE commands
            if (receivedData == "status") {
                String response = "LEDs: " + String(ledMgr.getNumStrips() > 0 ? ledMgr.getStrip(0)->getLength() : 0) + 
                                ", Brightness: " + String(ledMgr.getGlobalBrightness()) + 
                                ", Free Heap: " + String(ESP.getFreeHeap());
                    Endpoints::notify(CHARACTERISTIC_UUID_TX, response);
            } else if (receivedData == "info") {
                String response = "ChromaBay ESP32 - LedManager Rainbow Demo (NimBLE)";
                    Endpoints::notify(CHARACTERISTIC_UUID_TX, response);
            }
        }
    }

// Callback for OTA Signature Characteristic (Write)
static void onOtaSignatureWrite(const uint8_t* data, size_t len, Endpoints::Link& link) {
    (void)data; (void)len; (void)link;
        std::string value((const char*)data, len);
        if (value.length() == FIRMWARE_SIGNATURE_LENGTH) {
            memcpy(received_signature, value.data(), FIRMWARE_SIGNATURE_LENGTH);
            signature_received = true;
            Serial.printf("OTA signature received (%d bytes)\n", value.length());
                Endpoints::notify(CHARACTERISTIC_UUID_OTA_STATUS, "OTA_SIG_RECEIVED");
        } else {
            Serial.printf("OTA Error: Invalid signature length %d bytes (expected %d)\n", value.length(), FIRMWARE_SIGNATURE_LENGTH);
            signature_received = false; 
                Endpoints::notify(CHARACTERISTIC_UUID_OTA_STATUS, "OTA_ERR_SIG_LEN");
        }
    }


// Callback for OTA Control Characteristic (Write)
static void onOtaControlWrite(const uint8_t* data, size_t len, Endpoints::Link& link) {
    (void)data; (void)len; (void)link;
        std::string value_str((const char*)data, len);
        const char* value = value_str.c_str(); 
        if (strlen(value) > 0) {
            Serial.printf("OTA Control: %s\n", value);
            
            if (strcmp(value, "END_OTA") == 0) {
                if (!ota_in_progress || ota_handle == 0) {
                    Serial.println("OTA Error: END_OTA received but no OTA process was active or handle invalid.");
                        Endpoints::notify(CHARACTERISTIC_UUID_OTA_STATUS, "OTA_ERR_NO_ACTIVE_OTA");
                    signature_received = false; 
                    otaVerifyTaskRelease(true);
                    SentryReporting::otaFinish(false);
                    return;
                }

                if (!signature_received) {
                    Serial.println("OTA Error: END_OTA received but no signature was provided.");
                        Endpoints::notify(CHARACTERISTIC_UUID_OTA_STATUS, "OTA_ERR_NO_SIGNATURE");
                    esp_ota_abort(ota_handle);
                    otaVerifyTaskRelease(true);
                    SentryReporting::otaFinish(false);
                    ota_in_progress = false;
                    ota_handle = 0;
                    ota_received_size = 0;
                    signature_received = false;
                    return;
                }

                // Real firmware signature verification - BEFORE esp_ota_end()
                Serial.println("OTA: Verifying firmware signature...");

                // Normally the task was reserved at OTA start, back when the heap could
                // still place it, and all that is left is to hand it the inputs and wake it.
                // If that reservation missed, this is the second and last chance.
                if (signature_task_handle == nullptr && !otaVerifyTaskStart()) {
                    Serial.println("OTA Error: no signature verification task could be created!");
                        Endpoints::notify(CHARACTERISTIC_UUID_OTA_STATUS, "OTA_ERR_TASK_CREATE");
                    esp_ota_abort(ota_handle);
                    SentryReporting::otaFinish(false);
                    ota_in_progress = false;
                    ota_handle = 0;
                    ota_received_size = 0;
                    signature_received = false;
                    return;
                }

                // Copy verification data
                memcpy(ota_verify_data.signature, received_signature, FIRMWARE_SIGNATURE_LENGTH);
                ota_verify_data.partition = update_partition;
                ota_verify_data.firmware_size = ota_received_size;

                // Reset verification status
                signature_verification_complete = false;
                signature_verification_result = false;

                otaVerifyTaskRelease(false);
                
                // Signature verification runs on its own task. Do NOT block the
                // BLE host task waiting for it: spinning here for up to 30s
                // starves the whole BLE stack (connection supervision included)
                // and typically drops the link mid-finalize, and the
                // notifications below may never flush. Flag the finalize and let
                // loop() complete it (verify result -> esp_ota_end ->
                // set_boot_partition -> restart) once the result is ready.
                SentryReporting::otaSet("image_bytes", (int64_t)ota_received_size);
                SentryReporting::otaPhase("ota.verify");
                // See finalizeOtaIfReady().
                ota_finalizing = true;
                ota_finalize_start_ms = millis();
                return;

            } else if (strcmp(value, "END_OTA_UNSIGNED") == 0) {
                // Finalize WITHOUT signature verification. Only ever sent by the app's
                // explicit "install from file" path (arbitrary/unsigned images, e.g.
                // reverting to WLED). Signed END_OTA above stays the path for registry
                // updates. Requires an active OTA just like END_OTA; no signature needed.
                if (!ota_in_progress || ota_handle == 0) {
                    Serial.println("OTA Error: END_OTA_UNSIGNED received but no OTA process was active or handle invalid.");
                        Endpoints::notify(CHARACTERISTIC_UUID_OTA_STATUS, "OTA_ERR_NO_ACTIVE_OTA");
                    signature_received = false;
                    ota_skip_signature = false;
                    otaVerifyTaskRelease(true);
                    SentryReporting::otaFinish(false);
                    return;
                }

                Serial.println("OTA: END_OTA_UNSIGNED received — finalizing without signature verification.");
                    Endpoints::notify(CHARACTERISTIC_UUID_OTA_STATUS, "OTA_UNSIGNED_ACCEPTED");
                // Nothing to verify — let the parked task exit so esp_ota_end() runs with
                // its 16 KB back rather than against it.
                otaVerifyTaskRelease(true);

                // Defer the finalize to loop() (same as END_OTA) but flagged to skip
                // signature verification — see finalizeOtaIfReady().
                ota_skip_signature = true;
                ota_finalizing = true;
                ota_finalize_start_ms = millis();
                return;

            } else if (strcmp(value, "ABORT_OTA") == 0) {
                if (ota_in_progress) {
                    Serial.println("OTA Abort command received. Cleaning up.");
                    if (ota_handle != 0) {
                        esp_ota_abort(ota_handle); 
                    }
                    otaVerifyTaskRelease(true);
                    SentryReporting::otaFinish(false);
                    ota_in_progress = false;
                    ota_handle = 0;
                    ota_received_size = 0;
                    signature_received = false;
                    ota_skip_signature = false;
                        Endpoints::notify(CHARACTERISTIC_UUID_OTA_STATUS, "OTA_ABORTED_CMD");
                } else {
                    Serial.println("Abort command received, but no OTA in progress.");
                        Endpoints::notify(CHARACTERISTIC_UUID_OTA_STATUS, "OTA_WARN_NO_OTA_TO_ABORT");
                }
            } else if (strncmp(value, "TOTAL_SIZE:", 11) == 0) { 
                // Optional: Client can send total firmware size
            }
        } else {
            Serial.println("(empty)");
        }
    }

// Callback for OTA Data Characteristic (Write Without Response, with Notify for ACK)
static void onOtaDataWrite(const uint8_t* data, size_t len, Endpoints::Link& link) {
    (void)data; (void)len; (void)link;
        std::string value((const char*)data, len);
        size_t length = value.length();

        if (length == 0) {
            return;
        }

        if (!ota_in_progress) {
            Serial.println("First OTA data packet received. Starting OTA process...");
            DiagLog::note("ota start");
            signature_received = false; // Reset signature status for new OTA
            ota_skip_signature = false; // Default to signed; only END_OTA_UNSIGNED opts out
            ota_received_size = 0;      // Reset received size

            update_partition = esp_ota_get_next_update_partition(NULL);
            if (update_partition == NULL) {
                Serial.println("OTA Error: No valid update partition found!");
                    Endpoints::notify(CHARACTERISTIC_UUID_OTA_STATUS, "OTA_ERR_NO_PARTITION");
                return;
            }
            Serial.printf("OTA: Writing to partition subtype %d at offset 0x%x\n",
                          update_partition->subtype, update_partition->address);

            // Reserve the 16 KB verification task NOW, before a single byte is accepted.
            // It is the largest allocation an update makes, and it used to be made at the
            // finalize — by which point the transfer's in-flight buffers have ground the
            // heap down and there may be nothing like 16 KB left. An update really did die
            // that way, at 100 %, with OTA_ERR_TASK_CREATE after pushing all 1.4 MB. Doing
            // it here means a device too short on memory to finish says so in the first
            // second, and a device that starts an update can always finish one.
            // Reserving early is an optimisation, NOT a precondition. Refusing the update
            // when it failed was worse than the bug it guarded: a classic ESP32 whose heap
            // had no contiguous 16 KB in it answered every chunk with OTA_ERR_MEMORY and
            // could no longer be updated over the air at all. If the reservation misses,
            // say so and carry on — the finalize will try again, which is exactly the
            // behaviour that shipped updates for years.
            if (!otaVerifyTaskStart()) {
                Serial.println("OTA: could not reserve the verifier up front; will retry at finalize.");
                SentryReporting::logWarn("OTA: sig_verify not reserved (free %u)",
                                         (unsigned)ESP.getFreeHeap());
            }

            // Ask for a link that can survive the transfer, BEFORE touching flash. The
            // previous request (6, 12, 0, 400) asked for a 7.5 ms interval, which violates
            // Apple's rules twice over — interval min must be >= 15 ms, and max must be at
            // least min + 15 ms — and an illegal request is rejected WHOLE. So the 4 s
            // supervision timeout in it never took effect either, and we kept whatever
            // macOS defaults to. 15-30 ms with a 6 s timeout is the fastest legal ask.
            if (pServer && currentConnHandle != 0xFFFF) {
                pServer->updateConnParams(currentConnHandle, 12, 24, 0, 600);
            }

            // The one operation on this device long enough to be worth measuring, and the
            // one that keeps failing. Phases: erase, transfer, verify, finalize.
            SentryReporting::otaBegin();
            SentryReporting::otaPhase("ota.erase");

            // OTA_WITH_SEQUENTIAL_WRITES, not OTA_SIZE_UNKNOWN. NOR flash does have to be
            // erased before it can be rewritten — that part is unavoidable — but the size
            // constant decides WHEN. OTA_SIZE_UNKNOWN erases the whole 1.75 MB slot up
            // front: 1.30 s measured on a PICO-D4, with the flash cache disabled, so the
            // BLE host cannot run and the central hangs up mid-erase. That is the OTA
            // failure. This mode erases each sector inside esp_ota_write() instead, as the
            // data arrives, spreading the same total work into ~40 ms slices between
            // chunks. It requires writes in a continuous sequence, which is exactly how the
            // app streams them.
            const uint32_t otaBeginStart = millis();
            esp_err_t err = esp_ota_begin(update_partition, OTA_WITH_SEQUENTIAL_WRITES, &ota_handle);
            if (err != ESP_OK) {
                Serial.printf("OTA Error: esp_ota_begin failed (%s)\n", esp_err_to_name(err));
                SentryReporting::logError("OTA begin failed: %s", esp_err_to_name(err));
                String errorMsg = "OTA_ERR_BEGIN_FAILED:" + String(esp_err_to_name(err));
                Endpoints::notify(CHARACTERISTIC_UUID_OTA_STATUS, errorMsg);
                otaVerifyTaskRelease(true);
                SentryReporting::otaFinish(false);
                ota_handle = 0; 
                return;
            }
            ota_in_progress = true;

            // Hand back the render buffers for the duration of the update. Rendering is
            // already suspended (ota_in_progress gates it in loop()), so these are pure dead
            // weight from here until the reboot — and they are the largest contiguous
            // allocation the firmware holds, which is exactly the currency an update is short
            // of on a big installation. loop() takes them back if the update fails.
            if (patternRenderer) {
                const uint32_t freed = patternRenderer->bufferBytes();
                if (freed) {
                    patternRenderer->releaseBuffers();
                    Serial.printf("OTA: released %u bytes of render buffers "
                                  "(free %u, largest block %u)\n",
                                  (unsigned)freed, (unsigned)ESP.getFreeHeap(),
                                  (unsigned)heap_caps_get_largest_free_block(
                                      MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT));
                }
            }

            // Turn off LEDs during OTA to save power and avoid interference
            if (ledMgr.getNumStrips() > 0 && ledMgr.getStrip(0)) {
                for(int i = 0; i < ledMgr.getStrip(0)->getLength(); i++) { 
                    ledMgr.setPixelColor(0, i, CRGB::Black); 
                }
                ledMgr.show();
            }
            
            // Logged because this number is the whole story: it used to be 1300 ms, and
            // anything above a second means the link is being asked to survive a stall
            // again.
            Serial.printf("OTA: esp_ota_begin succeeded in %lu ms. Ready for firmware data.\n",
                          (unsigned long)(millis() - otaBeginStart));
            // The erase duration, in the one place someone debugging a failed update will
            // look. It was 1300 ms once, and the link did not survive it.
            SentryReporting::logInfo("OTA start: slot 0x%x, erase %ums",
                                     (unsigned)update_partition->address,
                                     (unsigned)(millis() - otaBeginStart));
            SentryReporting::otaPhase("ota.transfer");
                Endpoints::notify(CHARACTERISTIC_UUID_OTA_STATUS, "OTA_STARTED_READY");
        }

        // Write received data to OTA partition
        esp_err_t err = esp_ota_write(ota_handle, value.data(), length);
        if (err != ESP_OK) {
            Serial.printf("OTA Error: esp_ota_write failed (%s)\n", esp_err_to_name(err));
            String errorMsg = "OTA_ERR_WRITE:" + String(esp_err_to_name(err));
            Endpoints::notify(CHARACTERISTIC_UUID_OTA_STATUS, errorMsg);
            esp_ota_abort(ota_handle); 
            otaVerifyTaskRelease(true);
            SentryReporting::otaFinish(false);
            ota_in_progress = false;
            ota_handle = 0;
            signature_received = false;
            return;
        }

        ota_received_size += length;

        // Print progress every 50KB
        static int lastReportedKB = 0;
        int currentKB = ota_received_size / 1024;
        if (currentKB >= lastReportedKB + 50) {
            lastReportedKB = currentKB;
            Serial.printf("OTA: %d KB received\n", currentKB);
        }

        // Acknowledge chunk receipt by notifying on the same characteristic (flow control)
        uint8_t ack_payload[1] = { (uint8_t)(ota_received_size % 256) }; // Simple ACK
        link.send(ack_payload, 1);
    }

// LED Config Get Callbacks - for reading LED strip configuration
static void onLedConfigGetRead(Endpoints::Link& link) {
    (void)link;
        size_t sz = 0;
        uint8_t* buf = serializeLedConfigMpack(&sz);
        if (buf) {
            link.send(buf, sz);
            Serial.printf("LED Config sent: %d bytes\n", (int)sz);
            free(buf);
        } else {
            Serial.println("Failed to serialize LED config");
        }
    }

// LED Config Set Callbacks - for writing LED strip configuration
static void onLedConfigSetWrite(const uint8_t* data, size_t len, Endpoints::Link& link) {
    (void)data; (void)len; (void)link;
        // Stage the raw MessagePack for the render loop to apply (never apply here — this
        // runs on the BLE host task and would race update()/render()). See stageLedConfigBytes.
        std::string value((const char*)data, len);
        if (value.length() > 0) {
            Serial.printf("LED Config update received: %d bytes\n", (int)value.length());
            stageLedConfigBytes((const uint8_t*)value.data(), value.length());
        }
    }

// Layout Set Callbacks - receive an arbitrary pixel layout (WLED ledmap) for one strip.
// Payload: [u8 stripIndex][u16 W][u16 H][u16 count][count × i16 ledIndex]. Staged for loop().
static void onLayoutSetWrite(const uint8_t* data, size_t len, Endpoints::Link& link) {
        std::string value((const char*)data, len);
        if (value.length() < 4) return; // need [u16 totalLen][u16 offset]
        const uint8_t* d = (const uint8_t*)value.data();
        uint16_t totalLen = (uint16_t)(d[0] | (d[1] << 8));
        uint16_t offset   = (uint16_t)(d[2] | (d[3] << 8));
        size_t dataLen = value.length() - 4;
        uint8_t stripIndex = offset == 0 && dataLen > 0 ? d[4] : layoutRxStripIndex;
        auto status = [&](uint8_t code) {
            uint8_t reply[2] = {code, stripIndex};
            link.send(reply, sizeof(reply));
        };
        if (totalLen == 0 || totalLen > 16384) {
            status(1); // invalid/unsupported size
            return;
        }

        if (offset == 0) { // first chunk: (re)allocate the reassembly buffer
            // A new generation supersedes any completed-but-not-yet-committed upload. Never
            // let processReceivedLayout() mistake this new partial buffer for the old complete
            // one just because the completion flag was still set.
            newLayoutAvailable = false;
            if (layoutBuffer) { free(layoutBuffer); layoutBuffer = nullptr; }
            layoutBuffer = (uint8_t*)malloc(totalLen);
            layoutBufferSize = layoutBuffer ? totalLen : 0;
            layoutAccumLen = 0;
            layoutRxStripIndex = stripIndex;
            if (!layoutBuffer) {
                status(2); // allocation failure
                return;
            }
        }
        if (!layoutBuffer || (size_t)offset + dataLen > layoutBufferSize ||
            (size_t)offset != layoutAccumLen) {
            status(3); // out of order / overrun
            return;
        }
        memcpy(layoutBuffer + offset, d + 4, dataLen);
        layoutAccumLen = (size_t)offset + dataLen; // writes are serialized + in order
        if (layoutAccumLen >= layoutBufferSize) newLayoutAvailable = true;
    }

// Layout Get Callbacks - app writes a u8 strip index; loop() notifies that strip's layout.
static void onLayoutGetWrite(const uint8_t* data, size_t len, Endpoints::Link& link) {
    (void)data; (void)len; (void)link;
        std::string value((const char*)data, len);
        layoutGetFile = value.length() >= 2 ? (uint8_t)value[1] : 0;
        layoutGetPart = value.length() >= 3 ? (uint8_t)value[2] : 0;
        if (value.length() >= 1) layoutGetRequest = (uint8_t)value[0];
    }

// Library Dump Callbacks - app writes any byte; loop() notifies the whole stored library back.


// Library Command Callbacks - stage a [op][payload] command; processLibraryCommand() (loop
// task) does the flash work so we never touch LittleFS from the BLE host task.
// [0x02][u16 totalLen LE][u16 offset LE][bytes]: the cycle name list, newline-separated, in
// order chunks (writes arrive in order). Gathered here and handed to the loop task once complete;
// totalLen 0 clears it.
static void onCycleListChunk(const uint8_t* d, size_t len) {
    if (len < 4) return;
    uint16_t total = (uint16_t)d[0] | ((uint16_t)d[1] << 8);
    uint16_t off = (uint16_t)d[2] | ((uint16_t)d[3] << 8);
    const uint8_t* body = d + 4;
    size_t n = len - 4;
    if (total > 8192) return;
    if (off == 0) {
        free(cycleListRxBuf);
        cycleListRxBuf = total ? (uint8_t*)malloc(total) : nullptr;
        cycleListRxTotal = total;
        cycleListRxGot = 0;
        if (total && !cycleListRxBuf) return;
    }
    if (total != cycleListRxTotal || off != cycleListRxGot || (size_t)off + n > total) return;
    if (n) memcpy(cycleListRxBuf + off, body, n);
    cycleListRxGot += (uint16_t)n;
    if (cycleListRxGot < total) return;
    portENTER_CRITICAL(&cycleListMux);
    uint8_t* old = cycleListPending;
    cycleListPending = cycleListRxBuf;
    cycleListPendingLen = total;
    newCycleListAvailable = true;
    portEXIT_CRITICAL(&cycleListMux);
    free(old);
    cycleListRxBuf = nullptr;
    cycleListRxTotal = cycleListRxGot = 0;
}

static void onLibraryCmdWrite(const uint8_t* data, size_t len, Endpoints::Link& link) {
    (void)data; (void)len; (void)link;
        if (len >= 1 && data[0] == 0x02) { onCycleListChunk(data + 1, len - 1); return; }
        if (len == 0) return;
        size_t n = len > LIB_CMD_MAX ? LIB_CMD_MAX : len;
        bool queued = false;
        portENTER_CRITICAL(&libCmdMux);
        if (libCmdCount < LIB_CMD_QUEUE) {
            LibCmd& c = libCmdQueue[(libCmdHead + libCmdCount) % LIB_CMD_QUEUE];
            memcpy(c.data, data, n);
            c.len = (uint8_t)n;
            libCmdCount++;
            queued = true;
        }
        portEXIT_CRITICAL(&libCmdMux);
        if (!queued) libCmdDropped++;
    }

// Calibration Callbacks - start/stop the auto-layout structured-light flash sequence.
static void onCalibrationWrite(const uint8_t* data, size_t len, Endpoints::Link& link) {
    (void)data; (void)len; (void)link;
        std::string v((const char*)data, len);
        if (v.length() < 1) return;
        uint8_t cmd = (uint8_t)v[0];
        uint8_t strip = (v.length() >= 2) ? (uint8_t)v[1] : 0xFF;
        if (cmd == 1) {
            calibBrightness = (v.length() >= 3 && v[2]) ? (uint8_t)v[2] : 40;
            calibMode = (v.length() >= 4) ? (uint8_t)v[3] : 1;
            uint16_t maxN = 1;
            for (size_t i = 0; i < ledMgr.getNumStrips(); i++) {
                const LedConfig::LedBus* s = ledMgr.getStrip(i);
                if (s && s->getLength() > maxN) maxN = s->getLength();
            }
            uint8_t bits = 1; while ((1u << bits) < maxN) bits++;
            calibBits = bits; calibStrip = strip; calibStartMs = millis(); calibrating = true;
            DiagLog::note("calib start mode %d", calibMode);
            Serial.printf("[Calib] START strip=%d bits=%d bright=%d mode=%d (cycle=%d frames @ %dms)\n",
                          strip, bits, calibBrightness, calibMode, calibMode == 0 ? 2 : 2 + bits, (int)CALIB_FRAME_MS);
        } else {
            calibrating = false;
            Serial.println("[Calib] STOP");
            DiagLog::note("calib stop");
        }
    }

// Blink Pins - any write (payload ignored) starts, or restarts, the 10 s pin blink.
static void onBlinkPinsWrite(const uint8_t* data, size_t len, Endpoints::Link& link) {
    (void)data; (void)len; (void)link;
    noteActivity();
    blinkCancel = false;
    blinkRequest = true;
}

// Runs before every endpoint write, on either link. Anything except another Blink Pins click
// cancels a blink run in progress — except the traffic the app sends on its own, which says
// nothing about what the user wants on the pins: the 10 s clock heartbeat, the crash relay,
// and the read-back requests (layout, library) that are writes only because BLE has no
// "read with an argument".
static void onEndpointWrite(const char* uuid) {
    static const char* const PASSIVE[] = {
        CHARACTERISTIC_UUID_BLINK_PINS, CHARACTERISTIC_UUID_TIMESTAMP_SYNC,
        CHARACTERISTIC_UUID_SENTRY_RX, CHARACTERISTIC_UUID_SENTRY_CONFIG,
        CHARACTERISTIC_UUID_LAYOUT_GET, CHARACTERISTIC_UUID_LIBRARY_DUMP, CHARACTERISTIC_UUID_RX,
    };
    for (const char* p : PASSIVE) if (strcasecmp(uuid, p) == 0) return;
    Power::noteCommand(); // the status light flickers: "heard you"
    blinkRequest = false;
    blinkCancel = true;
}

// Pattern Sync Callbacks - for receiving messagepack-encoded patterns
static void onPatternSyncWrite(const uint8_t* data, size_t len, Endpoints::Link& link) {
    (void)data; (void)len; (void)link;
        std::string value((const char*)data, len);
        if (value.length() < 4) return; // need [u16 totalLen][u16 offset]
        const uint8_t* d = (const uint8_t*)value.data();
        uint16_t totalLen = (uint16_t)(d[0] | (d[1] << 8));
        uint16_t offset   = (uint16_t)(d[2] | (d[3] << 8));
        size_t dataLen = value.length() - 4;
        if (totalLen == 0 || totalLen > 16384) return; // sanity

        // Reassemble chunks (malloc/free here run OUTSIDE the spinlock, on the BLE task).
        if (offset == 0) { // first chunk: (re)allocate the reassembly buffer
            if (patternRxBuf) { free(patternRxBuf); patternRxBuf = nullptr; }
            patternRxBuf = (uint8_t*)malloc(totalLen);
            patternRxSize = patternRxBuf ? totalLen : 0;
            patternRxAccum = 0;
            if (!patternRxBuf) { Serial.println("Pattern Sync: alloc failed"); return; }
        }
        if (!patternRxBuf || (size_t)offset + dataLen > patternRxSize) return; // out of order / overrun
        memcpy(patternRxBuf + offset, d + 4, dataLen);
        patternRxAccum = (size_t)offset + dataLen; // writes are serialized + in order
        if (patternRxAccum < patternRxSize) return; // more chunks still coming

        // Complete pattern reassembled — hand the buffer to the loop task.
        uint8_t* full = patternRxBuf;
        size_t fullLen = patternRxSize;
        patternRxBuf = nullptr; patternRxSize = 0; patternRxAccum = 0;
        stageCompletePattern(full, fullLen);
    }

// Cycle Control Callbacks - receives the cycling on/off + interval + crossfade. Payload is
// [u32 intervalMs LE][u8 enabled][u32 crossfadeMs LE]. The crossfade word is optional: an
// app built before crossfading existed sends five bytes, and the device keeps whatever
// crossfade it already had rather than silently turning it off. Staged here;
// applied/persisted on the loop task.
static void onPlaylistSyncWrite(const uint8_t* data, size_t len, Endpoints::Link& link) {
    (void)data; (void)len; (void)link;
        std::string v((const char*)data, len);
        if (v.length() < 5) return;
        uint32_t iv = 0;
        memcpy(&iv, v.data(), 4);
        pendingCycleIntervalMs = iv;
        pendingCycleEnabled = ((uint8_t)v[4] != 0);
        pendingCycleHasCrossfade = (v.length() >= 9);
        if (pendingCycleHasCrossfade) {
            uint32_t xf = 0;
            memcpy(&xf, v.data() + 5, 4);
            pendingCycleCrossfadeMs = xf;
        }
        newCycleControlAvailable = true;
        noteActivity();
    }

// Timestamp Sync Callbacks - for receiving timestamp synchronization from mobile app
static void onTimestampSyncWrite(const uint8_t* data, size_t len, Endpoints::Link& link) {
    (void)data; (void)len; (void)link;
        std::string value((const char*)data, len);
        // Bytes 0-7 = the frame-sync clock (monotonic ms, matches the browser preview) → drives
        // animation timing. Bytes 8-15 (optional) = the Unix epoch ms → the WALL clock for the
        // Clock node + on/off schedule. These are DIFFERENT clocks: the frame clock is
        // performance.now() (not a real date), so only the epoch may seed time().
        if (value.length() >= 8) {
            uint64_t frameMs = 0;
            memcpy(&frameMs, value.data(), 8);
            unsigned long localTime = millis();
            syncedTimestampMs = (unsigned long)frameMs;
            syncedLocalTime = localTime;
            timestampSynced = true;
            if (patternRenderer) {
                patternRenderer->setSynchronizedTime(syncedTimestampMs, syncedLocalTime);
            }
            if (value.length() >= 16) {
                uint64_t epochMs = 0;
                memcpy(&epochMs, value.data() + 8, 8);
                if (epochMs > 1704067200000ULL) { // sane epoch (after 2024-01-01) only
                    syncedEpochMs = epochMs;
                    syncedEpochLocalMs = (uint32_t)localTime;
                    struct timeval tv = { (time_t)(epochMs / 1000ULL), (suseconds_t)((epochMs % 1000ULL) * 1000ULL) };
                    settimeofday(&tv, nullptr); // seed the system clock for time()/schedule
                }
            }
            if (value.length() >= 18) {
                int16_t tz = 0;
                memcpy(&tz, value.data() + 16, 2);
                if (tz >= -720 && tz <= 840) pendingTzOffsetMin = tz; // UTC-12 .. UTC+14
            }
            DiagLog::note("ts sync %lu", syncedTimestampMs);
            Serial.printf("Timestamp sync: frame=%lu ms, wall-epoch=%s\n", syncedTimestampMs,
                          value.length() >= 16 ? String((uint32_t)(syncedEpochMs / 1000ULL)).c_str() : "(none)");
        } else {
            Serial.printf("Invalid timestamp sync length: %d bytes\n", value.length());
        }
    }

// Live global brightness. The app writes a single byte (0-255) on each slider tick.
// We only stage it here; applying touches the LED strips and must run on the loop
// task (see processReceivedBrightness).
static void onBrightnessRead(Endpoints::Link& link) {
    uint8_t b = ledMgr.getGlobalBrightness();
    link.send(&b, 1);
}

static void onBrightnessWrite(const uint8_t* data, size_t len, Endpoints::Link& link) {
    (void)data; (void)len; (void)link;
        std::string value((const char*)data, len);
        if (value.length() >= 1) {
            pendingBrightness = (uint8_t)value[0];
            newBrightnessAvailable = true;
            DiagLog::note("bri rx %u", (unsigned)pendingBrightness);
            TTRACE("[T] bri rx %u @%lu\n", (unsigned)pendingBrightness, (unsigned long)millis());
            noteActivity();
        }
    }

// Load the device name from flash, or build a default that's unique out of the box
// (ChromaBay_<MAC suffix>). Call after LittleFS is mounted and before NimBLEDevice::init.
static void loadDeviceName() {
    if (LittleFS.exists(DEVICE_NAME_FILE)) {
        File f = LittleFS.open(DEVICE_NAME_FILE, FILE_READ);
        if (f) {
            String n = f.readString();
            f.close();
            n.trim();
            if (n.length() > 0) { deviceName = n; return; }
        }
    }
    // Default: append the low 2 bytes of the factory MAC so multiple units differ.
    uint64_t mac = ESP.getEfuseMac();
    char suffix[8];
    snprintf(suffix, sizeof(suffix), "%02X%02X", (uint8_t)(mac >> 8), (uint8_t)mac);
    deviceName = String("ChromaBay_") + suffix;
}

static void saveDeviceName(const String& name) {
    File f = LittleFS.open(DEVICE_NAME_FILE, FILE_WRITE);
    if (!f) { Serial.println("Device name: failed to open for write"); return; }
    f.print(name);
    f.close();
    Serial.printf("Device name saved: %s\n", name.c_str());
}

// Read/write the user-facing BLE device name. Write persists it, updates the GAP name
// and the advertised name (so future scans show it), and refreshes device info.
static void onDeviceNameRead(Endpoints::Link& link) {
    (void)link;
        link.send((const uint8_t*)deviceName.c_str(), deviceName.length());
    }

static void onDeviceNameWrite(const uint8_t* data, size_t len, Endpoints::Link& link) {
    (void)data; (void)len; (void)link;
        // Stage only — the flash write + advertising update happen on the loop task
        // (processDeviceName) so they don't race the loop's other flash writes.
        std::string value((const char*)data, len);
        pendingDeviceName = String(value.c_str());
        deviceNamePending = true;
    }

// Build the advertisement from scratch: the service UUID in the advertising packet and the
// GAP device name wherever NimBLE puts it. Called at boot and again on every rename.
//
// From scratch, not by NimBLEAdvertising::setName(). In NimBLE-Arduino 1.4.3 a name that
// doesn't fit next to the 128-bit service UUID ("ChromaBay_XXXX" doesn't) is moved into the
// scan response as a pointer and a length, and setName() never clears that. Rename to 10
// characters or fewer and the new name fits in the advertisement, while the scan response
// still points at the GAP name buffer with the OLD length, so ChromaBay_1B44 renamed to
// EmuLight also advertised "EmuLight\0_1B44" (seen in esp32sim; iOS prefers the scan-response
// name). reset() points the name at the current GAP name and empties the scan
// response; removeServices() is needed because reset() keeps the UUID list.
// What the advertisement says about the device's state, so an app can see what a device is
// playing before connecting (feat 11). Manufacturer data, company id 0xFFFF (the id set aside for
// testing/unregistered use; the service UUID beside it is what says this is a ChromaBay), then:
//   [u8 format = 2][u8 flags][u8 global brightness 0-255]
//   [u24 low 3 bytes of the FNV-1a hash of the current pattern name, LE]
//   flags: bit0 cycling, bit1 the pattern is Live only (not in the library), bit2 nothing loaded
// (Format 1, the older firmware's, had no brightness and a full u32 hash.) The format byte comes
// first so a later layout can't be misread as this one. With the 128-bit
// service UUID and the flags this fills the advertisement exactly (31 bytes); the name moves to
// the scan response. The app matches the hash against the pattern names it knows.
static const uint8_t ADV_STATE_FORMAT = 2;
static uint32_t fnv1a32(const char* s) {
    uint32_t h = 2166136261u;
    for (const uint8_t* p = (const uint8_t*)s; *p; p++) { h ^= *p; h *= 16777619u; }
    return h;
}
static std::string advStatePayload() {
    const char* name = patternRenderer ? patternRenderer->getCurrentPatternName() : "";
    uint8_t flags = (cyclingActive ? 1 : 0) | (currentPatternIsLibrary() ? 0 : 2) | (*name ? 0 : 4);
    uint32_t h = fnv1a32(name);
    uint8_t d[8] = { 0xFF, 0xFF, ADV_STATE_FORMAT, flags, ledMgr.getGlobalBrightness(),
                     (uint8_t)h, (uint8_t)(h >> 8), (uint8_t)(h >> 16) };
    return std::string((const char*)d, sizeof(d));
}
static std::string gAdvertisedState;

static void configureAdvertising() {
    NimBLEAdvertising *adv = NimBLEDevice::getAdvertising();
    adv->reset();
    adv->removeServices();
    adv->addServiceUUID(SERVICE_UUID);
    gAdvertisedState = advStatePayload();
    adv->setManufacturerData(gAdvertisedState);
    adv->setScanResponse(true);  // Enable scan response for more space
    adv->setMinPreferred(0x0);
}

// Keep the advertisement in step with what's playing, and keep it on the air. Checked twice a
// second; rebuilt only when it changed or has stopped.
//
// Never touched while connected: NimBLE restarts advertising from its own task the moment the
// link drops, and a rebuild caught in the middle of that would either be put on the air
// without the service UUID, or stop the advertising NimBLE had just started. After that nothing
// started it again, and the device couldn't be found until it was restarted. NimBLE also tries
// only once itself, so if that fails, the check below is what brings the device back.
static void refreshAdvertisedState() {
    static uint32_t lastCheckMs = 0;
    if (gWifiMode || !pServer || millis() - lastCheckMs < 500) return;
    lastCheckMs = millis();
    static uint8_t silentChecks = 0;
    if (pServer->getConnectedCount() > 0) { silentChecks = 0; return; }
    silentChecks = NimBLEDevice::getAdvertising()->isAdvertising() ? 0 : silentChecks + 1;
    const bool stopped = silentChecks >= 2; // twice: a link may be opening or closing right now
    if (!stopped && advStatePayload() == gAdvertisedState) return;
    configureAdvertising();
    const bool started = NimBLEDevice::startAdvertising();
    if (stopped) {
        silentChecks = 0;
        DiagLog::note("adv restart %s", started ? "ok" : "failed");
    }
}

// Apply a staged rename from the loop task: persist to flash, update the GAP +
// advertised name, refresh device info.
void processDeviceName() {
    if (!deviceNamePending) return;
    deviceNamePending = false;
    String n = pendingDeviceName;
    n.trim();
    if (n.length() == 0 || n.length() > 31) return; // keep within BLE name limits
    deviceName = n;
    saveDeviceName(deviceName);
    if (!gWifiMode && pServer) {  // pServer: BLE may not be up yet (WiFi join pending)
        // GAP name first: configureAdvertising() reads it.
        NimBLEDevice::setDeviceName(deviceName.c_str());
        configureAdvertising();
        NimBLEDevice::startAdvertising();
    }
    updateDeviceInfoCharacteristic();
    DiagLog::note("rename %.24s", deviceName.c_str());
    Serial.printf("Device renamed to: %s\n", deviceName.c_str());
}

// --- Board pin defaults + relay ---
// ChromaBay controller board (ESP32-S3): GPIO37 = LED_EN (boost + load switch, pulled down = LED
// power off), GPIO36 = level-shifter /OE (low = outputs on), GPIO42 = user button. So the LEDs
// light with no per-board setup, every S3 build defaults to: relay pin 37 (active high), GPIO36
// held low, button 42. Each default yields to an explicit setting, and to any strip or button
// using the pin. On other S3 boards 36/37 are normally unconnected (or, on octal-flash/PSRAM
// modules, part of the memory bus: skipped below).
#if CONFIG_IDF_TARGET_ESP32S3
#define CHROMABAY_DEFAULT_BUTTON_PIN 42
#define CHROMABAY_DEFAULT_RELAY_PIN  37
#else
#define CHROMABAY_DEFAULT_BUTTON_PIN (-1)
#define CHROMABAY_DEFAULT_RELAY_PIN  (-1)
#endif

static int gRelayPin = -1;    // pin currently driven as the relay (-1 = none)
static int gRelayLevel = -1;  // last level written (-1 = not yet)

// The S3 board defaults touch GPIO36/37, which octal flash/PSRAM modules use for memory.
static bool boardDefaultPinsSafe() {
#if CONFIG_IDF_TARGET_ESP32S3 && !CONFIG_SPIRAM_MODE_OCT
    static int octal = -1;
    if (octal < 0) {
        octal = esp_efuse_read_field_bit(ESP_EFUSE_FLASH_TYPE) ? 1 : 0;
        if (octal) Serial.println("[Board] octal flash: leaving GPIO36/37 alone");
    }
    return !octal;
#else
    return false;
#endif
}

static bool pinUsedByStrip(int pin) {
    for (size_t i = 0; i < ledMgr.getNumStrips(); i++) {
        const LedConfig::LedBus* b = ledMgr.getStrip(i);
        if (!b) continue;
        const LedConfig::LedStripConfig& c = b->getConfig();
        if (c.isPinless()) continue;
        if ((int)c.pin == pin) return true;
        if (LedConfig::isFourWire(c.chipset) && (int)c.clockPin == pin) return true;
    }
    return false;
}

// The relay pin in effect: the setting, or the board default when it was never set.
static int resolveRelayPin() {
    int p = gSettings.relayPin;
    if (p == DeviceSettings::RELAY_DEFAULT) p = boardDefaultPinsSafe() ? CHROMABAY_DEFAULT_RELAY_PIN : -1;
    if (p < 0 || !GPIO_IS_VALID_OUTPUT_GPIO(p) || isButtonPin(p) || pinUsedByStrip(p)) return -1;
    return p;
}

// Power sequencing (the controller board: LED_EN -> boost (~5 ms soft start) -> load switch (RC
// soft start) -> VLED, which also powers the level shifter). Data sent while VLED is still rising
// is latched as garbage: the boot R/G/B test showed most LEDs green instead of red. So:
//   on:  relay active, wait RELAY_SETTLE_MS, THEN drive /OE (GPIO36) low so data reaches the strip
//   off: /OE high first, then relay inactive
// /OE is only sequenced when there is a relay; with none it is simply held low.
static const uint32_t RELAY_SETTLE_MS = 30;
static bool gOeManaged = false;       // GPIO36 is ours (board default, not claimed elsewhere)
static int gOeLevel = -1;
static bool gRelayOn = false;
static uint32_t gRelayOnAtMs = 0;

static void writeOe(int level) {
    if (!gOeManaged || level == gOeLevel) return;
    digitalWrite(36, level);
    gOeLevel = level;
}

// Relay active while the LEDs are on: brightness above 0 and not asleep (blink/calibration also
// need the LEDs powered). Cheap, so the loop calls it every pass instead of hooking each
// place brightness changes.
static void updateRelay(bool force = false) {
    if (gRelayPin < 0) { writeOe(LOW); return; }
    bool on = (ledMgr.getOutputBrightness() > 0 && !gAsleep) || gBlinking || calibrating;
    int level = (on != gSettings.relayInv) ? HIGH : LOW;
    if (force || level != gRelayLevel) {
        if (!on) writeOe(HIGH);                       // outputs off before the power goes
        if (on && (!gRelayOn || gRelayLevel < 0)) gRelayOnAtMs = millis();
        digitalWrite(gRelayPin, level);
        gRelayLevel = level;
        gRelayOn = on;
        Serial.printf("[Relay] GPIO%d %s (%s)\n", gRelayPin, level ? "HIGH" : "LOW", on ? "on" : "off");
    }
    if (gRelayOn && millis() - gRelayOnAtMs >= RELAY_SETTLE_MS) writeOe(LOW);
}

// True once the LED power is up and the outputs are enabled (or nothing gates them).
static bool ledPowerReady() {
    return gRelayPin < 0 || (gRelayOn && millis() - gRelayOnAtMs >= RELAY_SETTLE_MS);
}

// Call after anything that changes the strips, the buttons or the relay setting.
static void refreshButtonPins();
static void applyBoardPinDefaults() {
    refreshButtonPins();
    int relay = resolveRelayPin();
    // GPIO36 = the board's shifter /OE. Claimed first, and HIGH (outputs off) until the relay
    // has settled; with no relay it just goes low.
    bool oe = boardDefaultPinsSafe() && !isButtonPin(36) && 36 != relay && !pinUsedByStrip(36);
    if (oe && !gOeManaged) {
        gOeManaged = true;
        gOeLevel = -1;
        pinMode(36, OUTPUT);
        writeOe(relay >= 0 && !(relay == gRelayPin && ledPowerReady()) ? HIGH : LOW);
    } else if (!oe) {
        gOeManaged = false;
    }
    if (relay != gRelayPin) {
        // Hand the old pin back unless a strip or the button has taken it over.
        if (gRelayPin >= 0 && !isButtonPin(gRelayPin) && !pinUsedByStrip(gRelayPin)) pinMode(gRelayPin, INPUT);
        gRelayPin = relay;
        gRelayLevel = -1;
        gRelayOn = false;
        if (gRelayPin >= 0) { pinMode(gRelayPin, OUTPUT); writeOe(HIGH); }
    }
    updateRelay(true);
}

// --- Push buttons (buttons.h has the gestures and the settings format) ---

static void saveCycleState(); // with the pattern library, below
static int libFind(const String& name);

static int firstButtonPin() { return gButtons.count ? gButtons.b[0].pin : -1; }

// On modules with octal flash GPIO33-37 are its data lines; reading one as a button stops the board.
static bool pinIsMemoryBus(int p) {
#if CONFIG_IDF_TARGET_ESP32S3
    if (p >= 33 && p <= 37 && !boardDefaultPinsSafe()) return true;
#endif
    return AudioInput::isFlashPin(p);
}

// The USB matrix output has no pins in its settings but drives the S3's USB data pins.
static bool pinUsedByUsbMatrix(int p) {
    if (p != 19 && p != 20) return false;
    for (size_t i = 0; i < ledMgr.getNumStrips(); i++) {
        const LedConfig::LedBus* b = ledMgr.getStrip(i);
        if (b && b->getConfig().chipset == LedConfig::LedChipset::USB_MATRIX) return true;
    }
    return false;
}

// Set up the pins of buttons whose GPIO is free, and leave alone those a strip has taken (a
// strip's data would read as presses). Called whenever the buttons or the strips change.
static void refreshButtonPins() {
    for (size_t i = 0; i < gButtons.count; i++) {
        const int p = gButtons.b[i].pin;
        const bool ok = !pinUsedByStrip(p) && !pinUsedByUsbMatrix(p);
        if (ok && !gButtonActive[i]) {
            pinMode(p, INPUT_PULLUP); // button to GND, pressed = LOW
            delayMicroseconds(20);    // let the pull-up charge the wire
            gButtonState[i].reset(digitalRead(p) == HIGH, millis());
        }
        gButtonActive[i] = ok;
    }
}

// Take on a setup, dropping what can't work and saying why in gButtonsNote. Loop task only.
static void applyButtons(const Buttons::Config& want) {
    Buttons::Config c;
    c.gapMs = want.gapMs;
    gButtonsNote[0] = 0;
    for (size_t i = 0; i < want.count; i++) {
        const int p = want.b[i].pin;
        bool dup = false;
        for (size_t k = 0; k < c.count; k++) dup = dup || c.b[k].pin == p;
        const char* why = nullptr;
        if (p < 0 || !GPIO_IS_VALID_GPIO(p) || pinIsMemoryBus(p)) why = "can't be used for a button";
        else if (dup) why = "already has a button";
        else if (pinUsedByStrip(p) || pinUsedByUsbMatrix(p)) why = "is used by the LEDs";
        else if (AudioInput::usesPin(p)) why = "is used by the microphone";
        else if (MotionInput::usesPin(p)) why = "is used by the motion sensor";
        else if (Power::usesPin(p)) why = "is used by the battery or status light";
        else if (gSettings.relayPin == p) why = "is used by the relay";
        if (why) {
            snprintf(gButtonsNote, sizeof(gButtonsNote), "GPIO %d %s", p, why);
            Serial.printf("Buttons: %s\n", gButtonsNote);
            continue;
        }
        c.b[c.count++] = want.b[i];
    }
    // Hand back the pins no longer used, then start the rest afresh.
    for (size_t i = 0; i < gButtons.count; i++) {
        if (!gButtonActive[i]) continue;
        bool kept = false;
        for (size_t k = 0; k < c.count; k++) kept = kept || c.b[k].pin == gButtons.b[i].pin;
        if (!kept) pinMode(gButtons.b[i].pin, INPUT);
    }
    gButtons = c;
    for (bool& a : gButtonActive) a = false;
    refreshButtonPins();
}

static void logButtons() {
    for (size_t i = 0; i < gButtons.count; i++) {
        const Buttons::Button& b = gButtons.b[i];
        Serial.printf("Button pin: %d (click %u, double %u, long %u)\n", b.pin, b.act[0], b.act[1], b.act[2]);
    }
    if (!gButtons.count) Serial.println("Button pin: none");
}

static void loadButtons() {
    Buttons::Config c;
    bool have = false;
    if (LittleFS.exists(BUTTONS_FILE)) {
        File f = LittleFS.open(BUTTONS_FILE, FILE_READ);
        if (f) {
            uint8_t d[Buttons::BYTES_MAX + 1];
            const size_t n = f.read(d, sizeof(d));
            f.close();
            have = Buttons::parse(d, n, c);
        }
    }
    if (!have) {
        // From before several buttons: one pin, with the actions every button had (the defaults).
        int p = -1;
        if (LittleFS.exists(BUTTON_PIN_FILE)) {
            File f = LittleFS.open(BUTTON_PIN_FILE, FILE_READ);
            if (f) {
                String s = f.readString();
                f.close();
                s.trim();
                if (s.length() > 0) p = s.toInt();
            }
        } else if (!pinUsedByStrip(CHROMABAY_DEFAULT_BUTTON_PIN)) {
            p = CHROMABAY_DEFAULT_BUTTON_PIN; // never configured (an explicit "-1" in the file means none)
        }
        if (p >= 0) { c.b[0].pin = (int8_t)p; c.count = 1; }
    }
    // Only what could never work is dropped here: at boot nothing else has claimed its pins yet,
    // and a button whose pin a strip has just stays off (refreshButtonPins).
    gButtons = Buttons::Config();
    gButtons.gapMs = c.gapMs;
    for (size_t i = 0; i < c.count; i++) {
        const int p = c.b[i].pin;
        if (p >= 0 && GPIO_IS_VALID_GPIO(p) && !pinIsMemoryBus(p)) gButtons.b[gButtons.count++] = c.b[i];
    }
    refreshButtonPins();
    logButtons();
}

static void saveButtons() {
    uint8_t d[Buttons::BYTES_MAX];
    const size_t n = Buttons::serialize(gButtons, d);
    File f = LittleFS.open(BUTTONS_FILE, FILE_WRITE);
    if (!f) { Serial.println("Buttons: failed to open for write"); return; }
    f.write(d, n);
    f.close();
    // The first one where older firmware looks, in case this device goes back to it.
    f = LittleFS.open(BUTTON_PIN_FILE, FILE_WRITE);
    if (f) { f.print(firstButtonPin()); f.close(); }
}

static void setBrightnessByButton(uint8_t nb) {
    const uint8_t b = ledMgr.getGlobalBrightness();
    if (nb == b) return;
    ledMgr.setGlobalBrightness(nb);
    brightnessDirty = true;
    brightnessChangedAtMs = millis();
    Serial.printf("Button: brightness %u -> %u\n", b, nb);
}

// Move `by` patterns on (0 = a random other one). Not cycling: through the name-sorted library,
// shown now. Cycling: the cycle itself moves and stays moved (cycleSkip), and keeps cycling from
// there; only this device moves. Loop task: reads flash. Tells the app, so it can follow.
static void stepPattern(int by, const char* ev) {
    Serial.printf("Button: %s pattern\n", ev);
    if (cyclingActive && cycleIntervalMs > 0) {
        const long count = (long)(cycleList.empty() ? libOrder.size() : cycleList.size());
        if (by == 0) by = count > 1 ? (int)random(1, count) : 0;
        cycleSkip += by;
        lastCycleSlot = -1; // show the new position now
        saveCycleState();
    } else if (!libOrder.empty()) {
        // Where the current pattern is, by name. If it isn't in the library: next = the first,
        // previous = the last.
        const int count = (int)libOrder.size();
        const String cur = patternRenderer ? String(patternRenderer->getCurrentPatternName()) : String();
        int pos = by > 0 ? -1 : 0;
        bool found = false;
        for (int p = 0; p < count && !found; p++) if (libNames[libOrder[p]] == cur) { pos = p; found = true; }
        if (by == 0) by = !found ? (int)random(0, count) : count > 1 ? (int)random(1, count) : 0;
        libSetActiveByOrderPos(pos + by); // wraps
    }
    Endpoints::notify(CHARACTERISTIC_UUID_BUTTON_EVENT, (const uint8_t*)ev, strlen(ev));
}

// Cycling on/off, at the interval and crossfade last set (saved with the cycle state). Turning
// it off leaves the current pattern showing.
static void toggleCycle() {
    cyclingActive = !cyclingActive;
    lastCycleSlot = -1;
    saveCycleState();
    DiagLog::note("button cycle %s", cyclingActive ? "on" : "off");
    Serial.printf("Button: cycling %s\n", cyclingActive ? "ON" : "OFF");
    const char* ev = "cycle";
    Endpoints::notify(CHARACTERISTIC_UUID_BUTTON_EVENT, (const uint8_t*)ev, strlen(ev));
}

static void toggleOnOff() {
    static uint8_t before = 0; // the brightness this turned off from
    const uint8_t b = ledMgr.getGlobalBrightness();
    if (b > 0) { before = b; setBrightnessByButton(0); return; }
    // Turned off some other way (the app, a schedule, before a reboot): the last level it settled at.
    setBrightnessByButton(before ? before : gSettings.lastNonZeroBright ? gSettings.lastNonZeroBright : 255);
    before = 0;
}

static void runButtonAction(uint8_t action) {
    const uint8_t b = ledMgr.getGlobalBrightness();
    switch (action) {
        case Buttons::ACT_BRI_DOWN_CYCLE: setBrightnessByButton(Buttons::stepBrightness(b, false, true)); break;
        case Buttons::ACT_BRI_UP_CYCLE:   setBrightnessByButton(Buttons::stepBrightness(b, true, true)); break;
        case Buttons::ACT_BRI_DOWN:       setBrightnessByButton(Buttons::stepBrightness(b, false, false)); break;
        case Buttons::ACT_BRI_UP:         setBrightnessByButton(Buttons::stepBrightness(b, true, false)); break;
        case Buttons::ACT_NEXT_PATTERN:   stepPattern(1, "next"); break;
        case Buttons::ACT_PREV_PATTERN:   stepPattern(-1, "prev"); break;
        case Buttons::ACT_RANDOM_PATTERN: stepPattern(0, "random"); break;
        case Buttons::ACT_TOGGLE_CYCLE:   toggleCycle(); break;
        case Buttons::ACT_ON_OFF:         toggleOnOff(); break;
        default: break;
    }
}

// What a tap on the device does: the first button's action, or a new button's without one.
static uint8_t tapAction(Buttons::Slot s) {
    return gButtons.count ? gButtons.b[0].act[s] : Buttons::Button().act[s];
}

static void processButtons() {
    const uint32_t now = millis();
    for (size_t i = 0; i < gButtons.count; i++) {
        if (!gButtonActive[i]) continue;
        const Buttons::Button b = gButtons.b[i];
        const Buttons::Event ev = gButtonState[i].poll(digitalRead(b.pin) == HIGH, now, b, gButtons.gapMs);
        if (gButtonState[i].pressed) {
            blinkCancel = true; // a press means the user wants the lights back
            const bool wasAsleep = gAsleep;
            noteActivity();
            if (wasAsleep) { gButtonState[i].swallow(); continue; } // this press only wakes it
        }
        if (ev == Buttons::EV_NONE) continue;
        if (ev == Buttons::EV_REPEAT) {
            const uint8_t a = b.act[Buttons::LONG];
            if (a == Buttons::ACT_BRI_DOWN || a == Buttons::ACT_BRI_UP) { noteActivity(); runButtonAction(a); }
            continue;
        }
        const int slot = ev == Buttons::EV_SINGLE ? Buttons::SINGLE : ev == Buttons::EV_DOUBLE ? Buttons::DOUBLE : Buttons::LONG;
        static const char* const NAMES[] = { "single", "double", "long" };
        DiagLog::note("button %s gpio%d", NAMES[slot], b.pin);
        Power::event(Power::EV_BUTTON, slot + 1);
        runButtonAction(b.act[slot]);
    }
}

static void onButtonPinRead(Endpoints::Link& link) { link.send(String(firstButtonPin())); }

// The first button's pin, from an app that knows only one. Its actions stay; -1 removes it.
static void onButtonPinWrite(const uint8_t* data, size_t len, Endpoints::Link& link) {
    (void)link;
    std::string value((const char*)data, len);
    String s = String(value.c_str());
    s.trim();
    const int p = s.length() > 0 ? s.toInt() : -1;
    pendingButtonPin = (p >= 0 && GPIO_IS_VALID_GPIO(p)) ? p : -1;
    buttonPinPending = true; // persisted and set up on the loop task
}

// {"gap":300,"max":24,"b":[[pin,click,double,long],...],"off":[pins a strip has taken],
//  "pend":1 while a write is still to be applied,"note":"why part of the last write was dropped"}
static void onButtonsConfigRead(Endpoints::Link& link) {
    String j = "{\"gap\":" + String(gButtons.gapMs) + ",\"max\":" + String((unsigned)Buttons::MAX) + ",\"b\":[";
    String off;
    for (size_t i = 0; i < gButtons.count; i++) {
        const Buttons::Button& b = gButtons.b[i];
        char t[24];
        snprintf(t, sizeof(t), "%s[%d,%u,%u,%u]", i ? "," : "", b.pin, b.act[0], b.act[1], b.act[2]);
        j += t;
        if (!gButtonActive[i]) { if (off.length()) off += ","; off += String((int)b.pin); }
    }
    j += "],\"off\":[" + off + "],\"pend\":" + String(buttonsPending || buttonPinPending || buttonsApplying ? 1 : 0) +
         ",\"note\":\"" + String(gButtonsNote) + "\"}";
    link.send(j);
}

static void onButtonsConfigWrite(const uint8_t* data, size_t len, Endpoints::Link& link) {
    (void)link;
    Buttons::Config c;
    if (!Buttons::parse(data, len, c)) { Serial.println("Buttons: bad settings, ignored"); return; }
    noteActivity();
    portENTER_CRITICAL(&buttonsMux);
    pendingButtons = c;
    buttonsPending = true;
    portEXIT_CRITICAL(&buttonsMux);
}

// Apply staged button changes from the loop task (persist + set up the pins).
void processButtonUpdates() {
    if (!buttonPinPending && !buttonsPending) return;
    // Up before the pending flags go down, so a read never misses that a change is under way; and
    // those go down before the work, so a write that arrives meanwhile gets its own turn.
    buttonsApplying = true;
    Buttons::Config c = gButtons;
    if (buttonPinPending) {
        buttonPinPending = false;
        const int p = pendingButtonPin;
        Buttons::Config one;
        one.gapMs = c.gapMs;
        if (p >= 0) {
            one.b[0] = c.count ? c.b[0] : Buttons::Button();
            one.b[0].pin = (int8_t)p;
            one.count = 1;
        }
        for (size_t i = 1; i < c.count; i++) if (c.b[i].pin != p) one.b[one.count++] = c.b[i];
        c = one;
    }
    if (buttonsPending) {
        portENTER_CRITICAL(&buttonsMux);
        c = pendingButtons;
        buttonsPending = false;
        portEXIT_CRITICAL(&buttonsMux);
    }
    applyButtons(c);
    saveButtons();
    applyBoardPinDefaults();
    buttonsApplying = false;
    logButtons();
    DiagLog::note("buttons cfg %u", (unsigned)gButtons.count);
}

// --- On-device pattern library ---
// Patterns are stored as contiguous /lib/<i>.mp files, each framed:
//   [u16 nameLen LE][name bytes][raw MessagePack pattern].
// Patterns are upserted BY NAME (the app sends "here's your pattern now"); cycling and
// double-click advance through a stable name-sorted view. The active pattern's name is
// remembered in LIB_CURRENT_FILE so the device resumes it on boot.
static const char* LIB_DIR = "/lib";
static const char* LIB_CURRENT_FILE = "/lib_current.txt";
static const char* CYCLE_FILE = "/cycle.bin"; // [u32 intervalMs][u8 enabled][u32 crossfadeMs]
// The last pattern SHOWN (raw msgpack), regardless of whether it's a library/cycle member.
// A Live ("current only") pattern lands here so the device resumes it on power-on without it
// joining the cycle. Written on every applied pattern; read at boot when not cycling.
static const char* BOOT_CURRENT_FILE = "/current.mpack";
static const size_t LIB_SCAN_MAX = 256;         // upper bound on stored patterns
static const size_t LIB_MIN_FREE_BYTES = 32768; // headroom so the FS never fills

static String libPath(int i) { return String(LIB_DIR) + "/" + i + ".mp"; }

// Read just the name header of /lib/<i>.mp.
static String libReadName(int i) {
    File f = LittleFS.open(libPath(i), FILE_READ);
    if (!f) return String();
    if (f.available() < 2) { f.close(); return String(); }
    uint8_t lo = (uint8_t)f.read();
    uint8_t hi = (uint8_t)f.read();
    uint16_t nameLen = (uint16_t)lo | ((uint16_t)hi << 8);
    String name;
    for (uint16_t k = 0; k < nameLen && f.available(); k++) name += (char)f.read();
    f.close();
    return name;
}

// Recompute libOrder: file-indices sorted by name, for a stable cycle/advance order
// that's identical across devices holding the same set.
static void libRebuildOrder() {
    libOrder.clear();
    for (size_t i = 0; i < libNames.size(); i++) libOrder.push_back((int)i);
    std::sort(libOrder.begin(), libOrder.end(),
              [](int a, int b) { return strcmp(libNames[a].c_str(), libNames[b].c_str()) < 0; });
}

// File index of a stored pattern by name, -1 if absent.
static int libFind(const String& name) {
    for (size_t i = 0; i < libNames.size(); i++) if (libNames[i] == name) return (int)i;
    return -1;
}

// Boot: rebuild the in-RAM index from the contiguous /lib/<i>.mp files.
static void libScan() {
    libNames.clear();
    if (!LittleFS.exists(LIB_DIR)) { LittleFS.mkdir(LIB_DIR); libRebuildOrder(); return; }
    for (size_t i = 0; i < LIB_SCAN_MAX; i++) {
        if (!LittleFS.exists(libPath((int)i))) break; // files are kept contiguous
        libNames.push_back(libReadName((int)i));
    }
    libRebuildOrder();
    Serial.printf("Library: %u stored pattern(s)\n", (unsigned)libNames.size());
    for (size_t i = 0; i < libNames.size(); i++) Serial.printf("  [lib %u] %s\n", (unsigned)i, libNames[i].c_str());
}

// Store/overwrite a pattern by name (loop task only — does flash I/O). `msgpack`/`size`
// is the raw pattern payload as received over BLE.
static bool libUpsert(const String& name, const uint8_t* msgpack, size_t size) {
    if (name.length() == 0 || msgpack == nullptr || size == 0) return false;
    int idx = -1;
    for (size_t i = 0; i < libNames.size(); i++) if (libNames[i] == name) { idx = (int)i; break; }
    const bool isNew = (idx < 0);
    if (isNew) {
        size_t freeBytes = LittleFS.totalBytes() - LittleFS.usedBytes();
        if (libNames.size() >= LIB_SCAN_MAX || freeBytes < size + LIB_MIN_FREE_BYTES) {
            Serial.println("Library: full / low on flash — not adding new pattern");
            return false;
        }
        idx = (int)libNames.size();
    }
    File f = LittleFS.open(libPath(idx), FILE_WRITE);
    if (!f) { Serial.println("Library: write open failed"); return false; }
    uint16_t nameLen = (uint16_t)name.length();
    f.write((uint8_t)(nameLen & 0xFF));
    f.write((uint8_t)((nameLen >> 8) & 0xFF));
    f.write((const uint8_t*)name.c_str(), nameLen);
    size_t w = f.write(msgpack, size);
    f.close();
    if (w != size) { Serial.println("Library: short write"); return false; }
    if (isNew) { libNames.push_back(name); libRebuildOrder(); }
    ContentGen::bump(ContentGen::LIB);
    Serial.printf("Library upsert [%d] '%s' (%u bytes) — %u total\n",
                  idx, name.c_str(), (unsigned)size, (unsigned)libNames.size());
    return true;
}

// Delete a pattern by name. Files are kept contiguous, so shift every higher-indexed file
// down by one (LittleFS.rename) after removing the target. The live/displayed pattern is
// untouched. Loop task only (flash I/O).
static bool libDelete(const String& name) {
    if (name.length() == 0) return false;
    int idx = -1;
    for (size_t i = 0; i < libNames.size(); i++) if (libNames[i] == name) { idx = (int)i; break; }
    if (idx < 0) return false;
    LittleFS.remove(libPath(idx));
    for (size_t j = (size_t)idx + 1; j < libNames.size(); j++) {
        LittleFS.rename(libPath((int)j), libPath((int)j - 1));
    }
    libNames.erase(libNames.begin() + idx);
    libRebuildOrder();
    ContentGen::bump(ContentGen::LIB);
    Serial.printf("Library delete '%s' — %u remaining\n", name.c_str(), (unsigned)libNames.size());
    return true;
}

// Remove every stored pattern (the live/displayed pattern keeps running). Scans the full
// index range so it also sweeps up any straggler left by a partial delete. Loop task only.
static void libClear() {
    for (size_t i = 0; i < LIB_SCAN_MAX; i++) {
        String p = libPath((int)i);
        if (LittleFS.exists(p)) LittleFS.remove(p);
    }
    LittleFS.remove(LIB_CURRENT_FILE);
    libNames.clear();
    libRebuildOrder();
    ContentGen::bump(ContentGen::LIB);
    Serial.println("Library cleared");
}

// Load the pattern at file-index `idx` into the renderer (strips the name header).
static bool libLoadIndex(int idx) {
    if (idx < 0 || (size_t)idx >= libNames.size() || patternRenderer == nullptr) return false;
    File f = LittleFS.open(libPath(idx), FILE_READ);
    if (!f) return false;
    size_t total = f.size();
    if (total < 2) { f.close(); return false; }
    uint8_t lo = (uint8_t)f.read();
    uint8_t hi = (uint8_t)f.read();
    uint16_t nameLen = (uint16_t)lo | ((uint16_t)hi << 8);
    for (uint16_t k = 0; k < nameLen && f.available(); k++) f.read(); // skip name
    if (total < (size_t)2 + nameLen) { f.close(); return false; }
    size_t mpLen = total - 2 - nameLen;
    if (mpLen == 0) { f.close(); return false; }
    uint8_t* buf = (uint8_t*)malloc(mpLen);
    if (!buf) { f.close(); return false; }
    size_t r = f.read(buf, mpLen);
    f.close();
    bool ok = (r == mpLen) && patternRenderer->loadPatternFromMessagePack(buf, mpLen);
    free(buf);
    if (ok) { bootCopyStale = true; bootCopyStaleAtMs = millis(); }
    return ok;
}

// Remember / read which pattern is active (by name), so a reboot resumes it.
static void libSaveCurrentName(const String& name) {
    File f = LittleFS.open(LIB_CURRENT_FILE, FILE_WRITE);
    if (!f) return;
    f.write((const uint8_t*)name.c_str(), name.length());
    f.close();
}
static String libReadCurrentName() {
    if (!LittleFS.exists(LIB_CURRENT_FILE)) return String();
    File f = LittleFS.open(LIB_CURRENT_FILE, FILE_READ);
    if (!f) return String();
    String s;
    while (f.available()) s += (char)f.read();
    f.close();
    s.trim();
    return s;
}

// Persist the raw msgpack of the last-shown pattern as the power-on pattern (see
// BOOT_CURRENT_FILE). Not part of the library/cycle.
static void saveBootCurrent(const uint8_t* msgpack, size_t size) {
    if (msgpack == nullptr || size == 0) return;
    File f = LittleFS.open(BOOT_CURRENT_FILE, FILE_WRITE);
    if (!f) return;
    f.write(msgpack, size);
    f.close();
}
// The same, from the library's copy of the pattern on the LEDs.
static void saveBootCurrentFromLibrary() {
    const int idx = patternRenderer ? libFind(String(patternRenderer->getCurrentPatternName())) : -1;
    if (idx < 0) return; // deleted since
    File f = LittleFS.open(libPath(idx), FILE_READ);
    if (!f) return;
    const size_t total = f.size();
    uint8_t h[2] = { 0, 0 };
    f.read(h, 2);
    const size_t skip = h[0] | ((size_t)h[1] << 8); // [u16 nameLen][name][pattern]
    if (total <= 2 + skip || !f.seek(2 + skip)) { f.close(); return; }
    const size_t size = total - 2 - skip;
    uint8_t* buf = (uint8_t*)malloc(size);
    const bool ok = buf && f.read(buf, size) == size;
    f.close();
    if (ok) {
        saveBootCurrent(buf, size);
        Serial.printf("Power-on pattern: '%s'\n", libNames[idx].c_str());
    }
    free(buf);
}
static bool loadBootCurrent() {
    if (patternRenderer == nullptr || !LittleFS.exists(BOOT_CURRENT_FILE)) return false;
    File f = LittleFS.open(BOOT_CURRENT_FILE, FILE_READ);
    if (!f) return false;
    size_t total = f.size();
    if (total == 0) { f.close(); return false; }
    uint8_t* buf = (uint8_t*)malloc(total);
    if (!buf) { f.close(); return false; }
    size_t r = f.read(buf, total);
    f.close();
    bool ok = (r == total) && patternRenderer->loadPatternFromMessagePack(buf, total);
    free(buf);
    return ok;
}

// Read the top-level `lib` bool from a pattern msgpack (true = add-to-library/cycle,
// false = current-only). Absent (old app) → defaultVal.
static bool readPatternLibFlag(const uint8_t* buf, size_t size, bool defaultVal) {
    mpack_tree_t tree;
    mpack_tree_init_data(&tree, (const char*)buf, size);
    mpack_tree_parse(&tree);
    bool result = defaultVal;
    mpack_node_t root = mpack_tree_root(&tree);
    if (mpack_tree_error(&tree) == mpack_ok && mpack_node_map_contains_cstr(root, "lib")) {
        mpack_node_t n = mpack_node_map_cstr(root, "lib");
        if (mpack_node_type(n) == mpack_type_bool) result = mpack_node_bool(n);
    }
    mpack_tree_destroy(&tree);
    return result;
}

// Make the pattern at sorted position `pos` (wraps) the live + remembered one.
static bool libSetActiveByOrderPos(int pos) {
    size_t count = libOrder.size();
    if (count == 0) return false;
    pos = ((pos % (int)count) + (int)count) % (int)count;
    int fileIdx = libOrder[pos];
    if (!libLoadIndex(fileIdx)) return false;
    libSaveCurrentName(libNames[fileIdx]);
    return true;
}

// Cycle on/off + interval + crossfade persistence (so a device resumes cycling after a
// reboot). The crossfade word was appended to an existing 5-byte file, so a file written by
// older firmware is still read — it just has no crossfade, which is the old behaviour.
static void saveCycleState() {
    File f = LittleFS.open(CYCLE_FILE, FILE_WRITE);
    if (!f) return;
    uint32_t iv = cycleIntervalMs;
    f.write((const uint8_t*)&iv, 4);
    f.write((uint8_t)(cyclingActive ? 1 : 0));
    uint32_t xf = cycleCrossfadeMs;
    f.write((const uint8_t*)&xf, 4);
    int32_t skip = cycleSkip;
    f.write((const uint8_t*)&skip, 4);
    f.close();
}
static void restoreCycleState() {
    if (!LittleFS.exists(CYCLE_FILE)) return;
    File f = LittleFS.open(CYCLE_FILE, FILE_READ);
    if (!f) return;
    if (f.available() >= 5) {
        uint32_t iv = 0;
        f.read((uint8_t*)&iv, 4);
        uint8_t en = (uint8_t)f.read();
        if (iv >= 1) cycleIntervalMs = iv;
        cyclingActive = (en != 0);
        lastCycleSlot = -1;
        if (f.available() >= 4) {
            uint32_t xf = 0;
            f.read((uint8_t*)&xf, 4);
            cycleCrossfadeMs = xf;
        }
        if (f.available() >= 4) {
            int32_t skip = 0;
            f.read((uint8_t*)&skip, 4);
            cycleSkip = skip;
        }
    }
    f.close();
}

static void saveCycleList() {
    if (cycleList.empty()) { LittleFS.remove(CYCLE_LIST_FILE); return; }
    File f = LittleFS.open(CYCLE_LIST_FILE, FILE_WRITE);
    if (!f) return;
    for (const String& n : cycleList) { f.print(n); f.print('\n'); }
    f.close();
}
static void restoreCycleList() {
    cycleList.clear();
    if (!LittleFS.exists(CYCLE_LIST_FILE)) return;
    File f = LittleFS.open(CYCLE_LIST_FILE, FILE_READ);
    if (!f) return;
    while (f.available()) {
        String n = f.readStringUntil('\n');
        if (n.length()) cycleList.push_back(n);
    }
    f.close();
}

// The shared cycle clock, in ms: real time when the device knows it (the app's sync sets the
// system clock, and so does NTP on WiFi), so every device agrees whichever phone set it and a
// phone connecting doesn't move it. Before any time is known, the frame clock (time since boot
// until an app syncs), as cycling always used.
static uint64_t cycleNowMs() {
    struct timeval tv;
    gettimeofday(&tv, nullptr);
    if (tv.tv_sec > 1704067200) return (uint64_t)tv.tv_sec * 1000ULL + (uint64_t)(tv.tv_usec / 1000);
    if (syncedEpochMs > 1704067200000ULL) return syncedEpochMs + (uint32_t)(millis() - syncedEpochLocalMs);
    return (uint64_t)getSynchronizedTime();
}

// Keep showing what's on now until the next cycle boundary (a manual pick, or a library change
// that would otherwise switch patterns mid-slot).
static void holdCycleUntilNextBoundary() {
    if (cyclingActive && cycleIntervalMs > 0) lastCycleSlot = (int64_t)(cycleNowMs() / cycleIntervalMs);
}

// How long the dissolve into the next pattern should last, in ms. Clamped to half the
// interval: a crossfade as long as the interval never finishes before the next one starts,
// and the display would never settle on a pattern at all. 0 = cut.
static uint32_t effectiveCrossfadeMs() {
    if (cycleCrossfadeMs == 0 || cycleIntervalMs == 0) return 0;
    uint32_t maxMs = cycleIntervalMs / 2;
    return (cycleCrossfadeMs > maxMs) ? maxMs : cycleCrossfadeMs;
}

// Diagnostic: report how many patterns the device currently has in its library and
// whether it's auto-cycling. Handy for tracing the count from the serial monitor.
static void logPatternState(const char* when) {
    Serial.printf("[PatternState @ %s] libraryPatterns=%u  cyclingActive=%d  intervalMs=%lu  crossfadeMs=%lu  current='%s'\n",
                  when, (unsigned)libNames.size(), (int)cyclingActive,
                  (unsigned long)cycleIntervalMs,
                  (unsigned long)cycleCrossfadeMs,
                  patternRenderer ? patternRenderer->getCurrentPatternName() : "");
}

// Apply a freshly-received cycle-control command (called from loop()).
void processReceivedCycleControl() {
    if (!newCycleControlAvailable) return;
    newCycleControlAvailable = false;
    if (pendingCycleIntervalMs >= 1) cycleIntervalMs = pendingCycleIntervalMs;
    if (pendingCycleHasCrossfade) cycleCrossfadeMs = pendingCycleCrossfadeMs;
    cyclingActive = pendingCycleEnabled;
    lastCycleSlot = -1; // re-apply on next updateCycle
    cycleSkip = 0;      // the app sets the cycle: line up with the other devices again
    saveCycleState();
    DiagLog::note("cycle %s %lums", cyclingActive ? "on" : "off", (unsigned long)cycleIntervalMs);
    Serial.printf("Cycle control: %s, %lu ms, crossfade %lu ms\n",
                  cyclingActive ? "ON" : "OFF", (unsigned long)cycleIntervalMs,
                  (unsigned long)effectiveCrossfadeMs());
}

// Apply a cycle name list the app sent (see onCycleListChunk). Loop task: writes flash.
void processCycleList() {
    if (!newCycleListAvailable) return;
    portENTER_CRITICAL(&cycleListMux);
    uint8_t* buf = cycleListPending;
    uint16_t len = cycleListPendingLen;
    cycleListPending = nullptr;
    cycleListPendingLen = 0;
    newCycleListAvailable = false;
    portEXIT_CRITICAL(&cycleListMux);
    cycleList.clear();
    size_t start = 0;
    for (size_t i = 0; i <= len; i++) {
        if (i == len || buf[i] == '\n') {
            if (i > start) {
                String n;
                n.reserve(i - start);
                for (size_t k = start; k < i; k++) n += (char)buf[k];
                cycleList.push_back(n);
            }
            start = i + 1;
        }
    }
    free(buf);
    saveCycleList();
    lastCycleSlot = -1; // show this slot's pattern from the new list now
    DiagLog::note("cycle list %u", (unsigned)cycleList.size());
    Serial.printf("Cycle list: %u name(s)\n", (unsigned)cycleList.size());
}

// When cycling, step through the cycle list (or, without one, the name-sorted library) on the
// shared clock, so devices step together. Called every render tick.
void updateCycle() {
    if (!cyclingActive || patternRenderer == nullptr || cycleIntervalMs == 0) return;
    const bool useList = !cycleList.empty();
    const size_t count = useList ? cycleList.size() : libOrder.size();
    if (count == 0) return;
    const uint64_t now = cycleNowMs();
    const int64_t slot = (int64_t)(now / cycleIntervalMs);
    if (slot == lastCycleSlot) return;
    lastCycleSlot = slot;
    const int64_t pos = (((slot + cycleSkip) % (int64_t)count) + (int64_t)count) % (int64_t)count;
    int fileIdx;
    if (useList) {
        fileIdx = libFind(cycleList[(size_t)pos]);
        if (fileIdx < 0) {
            // Not on this device: keep showing the previous pattern for this slot, so the
            // devices that do have it stay in step and this one rejoins at the next slot.
            DiagLog::note("cycle hold (no %.16s)", cycleList[(size_t)pos].c_str());
            Serial.printf("Cycle hold: '%s' is not stored here\n", cycleList[(size_t)pos].c_str());
            return;
        }
    } else {
        fileIdx = libOrder[(size_t)pos];
    }
    if (libNames[fileIdx] == patternRenderer->getCurrentPatternName()) return; // already on it
    // Arm the dissolve BEFORE loading: the renderer starts it when the new pattern lands,
    // because that is when both graphs exist. Anchor it to the boundary we just crossed rather
    // than to now — reading and parsing the pattern takes a different amount of time on every
    // device, and anchoring to the boundary keeps devices in step through the fade instead of
    // staggered by their flash. The renderer counts in the frame clock, so the boundary is
    // carried over into it.
    uint32_t crossfadeMs = effectiveCrossfadeMs();
    if (crossfadeMs > 0) {
        uint64_t sinceBoundary = now - (uint64_t)slot * cycleIntervalMs;
        unsigned long boundary = getSynchronizedTime() - (unsigned long)sinceBoundary;
        patternRenderer->armCrossfade(boundary, crossfadeMs);
    }
    if (libLoadIndex(fileIdx)) {
        libSaveCurrentName(libNames[fileIdx]);
        DiagLog::note("cycle -> %.20s", libNames[fileIdx].c_str());
        Serial.printf("Cycle -> '%s' (%d/%u)%s\n", libNames[fileIdx].c_str(), (int)pos,
                      (unsigned)count, crossfadeMs ? " (crossfading)" : "");
    } else if (crossfadeMs > 0) {
        // The load failed, so setPattern() never came — disarm, or the next pattern to
        // arrive (a live push, say) would inherit a fade it never asked for.
        patternRenderer->cancelCrossfade();
    }
}

// Read meta.name from a pattern msgpack — the key a library push is stored under. Empty if
// the buffer doesn't parse or has no string name.
static String readPatternName(const uint8_t* buf, size_t size) {
    mpack_tree_t tree;
    mpack_tree_init_data(&tree, (const char*)buf, size);
    mpack_tree_parse(&tree);
    std::string name;
    mpack_node_t root = mpack_tree_root(&tree);
    if (mpack_tree_error(&tree) == mpack_ok && mpack_node_map_contains_cstr(root, "meta")) {
        mpack_node_t meta = mpack_node_map_cstr(root, "meta");
        if (mpack_node_map_contains_cstr(meta, "name")) {
            mpack_node_t n = mpack_node_map_cstr(meta, "name");
            if (mpack_node_type(n) == mpack_type_str) name.assign(mpack_node_str(n), mpack_node_strlen(n));
        }
    }
    if (mpack_tree_error(&tree) != mpack_ok) name.clear();
    mpack_tree_destroy(&tree);
    return String(name.c_str());
}

// A library push (explicit lib=true — the app's "sync"): store it by name for cycling and do
// NOT show it. The renderer, the remembered current pattern and the power-on pattern are all
// left alone, so whatever is playing keeps playing. Written straight away, not debounced like
// a live push: a "sync all" sends many in a row, and every one has to land.
// Store a library push, then tell the app how it went: a PATTERN_SYNC notify of
// [u8 status (0 = stored, 1 = not stored)][name UTF-8]. The app waits for this before sending
// the next pattern of a sync, so a 25-pattern sync can no longer outrun the flash writes,
// overflow the queue and silently lose the oldest pushes — and a pattern the device could
// not keep (full, no name) is no longer counted as synced.
static void storeLibraryPush(const uint8_t* buf, size_t size) {
    String name = readPatternName(buf, size);
    bool stored = false;
    if (name.length() == 0) {
        Serial.println("Library push: no pattern name — not stored");
    } else {
        size_t before = libOrder.size();
        stored = libUpsert(name, buf, size);
        DiagLog::note("lib %s %.20s", stored ? "ok" : "FAIL", name.c_str());
        if (stored && libOrder.size() != before) {
            // A new member can shift which pattern this slot points at: hold the current one
            // until the next boundary rather than switching now.
            holdCycleUntilNextBoundary();
        }
    }
    size_t n = name.length() > 180 ? 180 : name.length();
    uint8_t ack[1 + 180];
    ack[0] = stored ? 0 : 1;
    memcpy(ack + 1, name.c_str(), n);
    Endpoints::notify(CHARACTERISTIC_UUID_PATTERN_SYNC, ack, 1 + n);
}

// Function to process received pattern data
void processReceivedPattern() {
    // Drain the queue. Library pushes are each stored (never shown); of the live pushes only
    // the newest is applied, since it supersedes the rest. Each entry is taken under the lock,
    // so it's ours alone — onWrite only ever adds newer buffers.
    //
    // At most ONE library push per call: each is a flash write (100-600 ms), and storing a
    // whole sync's worth in one pass held the loop for seconds — brightness writes sat
    // unapplied and nothing rendered until the last pattern was on flash.
    uint8_t* buf = nullptr;
    size_t size = 0;
    for (;;) {
        PendingPattern p = { nullptr, 0 };
        portENTER_CRITICAL(&patternMux);
        if (patternQueueCount > 0) {
            p = patternQueue[patternQueueHead];
            patternQueueHead = (patternQueueHead + 1) % PATTERN_QUEUE_MAX;
            patternQueueCount--;
        }
        portEXIT_CRITICAL(&patternMux);
        if (p.buf == nullptr) break;
        if (readPatternLibFlag(p.buf, p.size, false)) {
            storeLibraryPush(p.buf, p.size);
            free(p.buf);
            break; // the rest wait for the next loop pass
        }
        if (buf) free(buf);
        buf = p.buf;
        size = p.size;
    }
    if (buf == nullptr) return;
    if (patternRenderer == nullptr) { free(buf); return; }

    // "Here's your pattern now": show it immediately and stage an upsert-BY-NAME into
    // the library (debounced so a slider drag doesn't hammer flash). Cycling is left
    // untouched — it's just an auto-advance, independent of the stored set; this manual
    // pick simply shows until the next cycle boundary.
    // Deliberately NOT traced: a slider drag applies several patterns a second, and
    // finishing a transaction sends — which blocks this task. See SentryReporting::Operation.
    bool success = patternRenderer->loadPatternFromMessagePack(buf, size);
    DiagLog::note(success ? "pat show %.20s" : "pat FAIL %.20s", patternRenderer->getCurrentPatternName());
    if (success) {
        holdCycleUntilNextBoundary(); // don't let the next tick instantly override the manual pick
        patternSaveIsLib = readPatternLibFlag(buf, size, true); // read before ownership transfer
        if (patternSaveBuf) free(patternSaveBuf);
        patternSaveBuf = buf;
        patternSaveSize = size;
        patternSaveName = patternRenderer->getCurrentPatternName(); // key for the library upsert
        patternSaveDirty = true;
        bootCopyStale = false; // this is what to come back to now
        patternSaveChangedAtMs = millis();
        buf = nullptr; // ownership transferred; don't free below
    } else {
        Serial.println("Failed to load pattern into renderer");
    }

    if (buf) free(buf);
}

// Persist the most-recently-applied pattern to flash once updates have settled. The
// pattern is already live in the renderer; this writes only the power-on-restore copy,
// debounced so rapid edits don't hammer LittleFS.
void processPatternFlashSave() {
    // A button picked a library pattern, or cycling stopped on one: come back to that one after a
    // power cycle. Not while cycling, which picks its own pattern at power-on (and would write
    // flash at every step).
    if (bootCopyStale && !cyclingActive && millis() - bootCopyStaleAtMs > PATTERN_SAVE_DEBOUNCE_MS) {
        bootCopyStale = false;
        saveBootCurrentFromLibrary();
    }
    if (patternSaveDirty && (millis() - patternSaveChangedAtMs > PATTERN_SAVE_DEBOUNCE_MS)) {
        patternSaveDirty = false;
        if (patternSaveBuf && patternSaveSize > 0) {
            // Always persist the last-shown pattern as the boot/current pattern (survives
            // power-off), whether or not it's cycled.
            saveBootCurrent(patternSaveBuf, patternSaveSize);
            // A Live push (lib=false) stays current-only, so trying a pattern never pollutes
            // the cycle. (Only an old app's flagless push joins the library here; a sync with
            // lib=true was already stored, unshown, by storeLibraryPush.)
            if (patternSaveIsLib && patternSaveName.length() > 0) {
                if (libUpsert(patternSaveName, patternSaveBuf, patternSaveSize)) {
                    libSaveCurrentName(patternSaveName);
                }
            }
        }
    }
}

// Apply staged live brightness from the loop task, and persist it once the slider
// has settled (debounced to avoid hammering flash during a drag).
void processReceivedBrightness() {
    if (newBrightnessAvailable) {
        uint8_t b = pendingBrightness;
        newBrightnessAvailable = false;
        TTRACE("[T] bri apply %u @%lu\n", (unsigned)b, (unsigned long)millis());
        ledMgr.setGlobalBrightness(b);
        DiagLog::note("bri set %u", (unsigned)b);
        brightnessDirty = true;
        brightnessChangedAtMs = millis();
    }
    if (brightnessDirty && (millis() - brightnessChangedAtMs > 1500)) {
        configMgr.saveConfiguration();
        brightnessDirty = false;
    }
}

// Function to process a staged LED configuration. Runs from loop() on the
// Arduino task, so applying the config (reallocating renderer buffers and
// recreating LED strips) never races with update()/render().
void processReceivedLedConfig() {
    if (!newLedConfigAvailable || ledConfigBuffer == nullptr) {
        return;
    }
    endBlink();

    // Rare, user-initiated, and it rebuilds every strip and every render buffer — exactly
    // the shape Operation is for. Closes (and sends) when this function returns.
    SentryReporting::Operation trace("led config", "device.config.led");
    auto *apply = trace.child("ledconfig.apply");
    trace.set(apply, "payload_bytes", (int64_t)ledConfigBufferSize);
    trace.set(apply, "free_heap", (int64_t)ESP.getFreeHeap());

    // Parse MessagePack data
    mpack_reader_t reader;
    mpack_reader_init_data(&reader, (const char*)ledConfigBuffer, ledConfigBufferSize);

    try {
        uint32_t map_count = mpack_expect_map(&reader);
        LedConfig::FullLedConfiguration newConfig;

        for (uint32_t i = 0; i < map_count; ++i) {
            char key_buffer[16];
            mpack_expect_cstr(&reader, key_buffer, sizeof(key_buffer));

            if (strcmp(key_buffer, "gb") == 0) {
                newConfig.globalBrightness = mpack_expect_u8(&reader);
            } else if (strcmp(key_buffer, "strips") == 0) {
                uint32_t strips_count = mpack_expect_array(&reader);
                newConfig.strips.reserve(strips_count);

                for (uint32_t s = 0; s < strips_count; ++s) {
                    uint32_t strip_map_count = mpack_expect_map(&reader);
                    LedConfig::LedStripConfig stripConfig;

                    for (uint32_t k = 0; k < strip_map_count; ++k) {
                        char strip_key[16];
                        mpack_expect_cstr(&reader, strip_key, sizeof(strip_key));

                        if (strcmp(strip_key, "cs") == 0) {
                            stripConfig.chipset = static_cast<LedConfig::LedChipset>(mpack_expect_u8(&reader));
                        } else if (strcmp(strip_key, "pin") == 0) {
                            stripConfig.pin = mpack_expect_u8(&reader);
                        } else if (strcmp(strip_key, "clk") == 0) {
                            stripConfig.clockPin = mpack_expect_u8(&reader);
                        } else if (strcmp(strip_key, "khz") == 0) {
                            stripConfig.spiKhz = mpack_expect_u16(&reader);
                        } else if (strcmp(strip_key, "num") == 0) {
                            stripConfig.numLeds = mpack_expect_u16(&reader);
                        } else if (strcmp(strip_key, "co") == 0) {
                            stripConfig.colorOrder = static_cast<LedConfig::ColorOrderValue>(mpack_expect_u8(&reader));
                        } else if (strcmp(strip_key, "rmt") == 0) {
                            stripConfig.rmtChannel = mpack_expect_u8(&reader);
                        } else if (strcmp(strip_key, "w") == 0) {
                            stripConfig.width = mpack_expect_u16(&reader);
                        } else if (strcmp(strip_key, "h") == 0) {
                            stripConfig.height = mpack_expect_u16(&reader);
                        } else if (strcmp(strip_key, "ort") == 0) {
                            stripConfig.orientation = mpack_expect_u8(&reader);
                        } else if (strcmp(strip_key, "gm") == 0) {
                            stripConfig.gamma = mpack_expect_u16(&reader) / 100.0f;
                        } else if (strcmp(strip_key, "wp") == 0) {
                            uint32_t wp = mpack_expect_u32(&reader);
                            stripConfig.wpR = (wp >> 16) & 0xFF;
                            stripConfig.wpG = (wp >> 8) & 0xFF;
                            stripConfig.wpB = wp & 0xFF;
                        } else if (strcmp(strip_key, "de") == 0) {
                            stripConfig.ditherEnable = mpack_expect_bool(&reader);
                        } else if (strcmp(strip_key, "aw") == 0) {
                            stripConfig.autoWhiteMode = mpack_expect_u8(&reader);
                        } else if (strcmp(strip_key, "wc") == 0) {
                            uint32_t wc = mpack_expect_u32(&reader);
                            stripConfig.wLedR = (wc >> 16) & 0xFF;
                            stripConfig.wLedG = (wc >> 8) & 0xFF;
                            stripConfig.wLedB = wc & 0xFF;
                        } else if (strcmp(strip_key, LedConfig::ConfigKeys::NET_HOST) == 0) {
                            mpack_expect_cstr(&reader, stripConfig.host, sizeof(stripConfig.host));
                        } else if (strcmp(strip_key, LedConfig::ConfigKeys::NET_PORT) == 0) {
                            stripConfig.netPort = mpack_expect_u16(&reader);
                        } else if (strcmp(strip_key, LedConfig::ConfigKeys::NET_OFFSET) == 0) {
                            stripConfig.netOffset = mpack_expect_u32(&reader);
                        } else {
                            mpack_discard(&reader);
                        }
                    }
                    mpack_done_map(&reader);

                    if (stripConfig.numLeds > 0) {
                        newConfig.strips.push_back(stripConfig);
                    }
                }
                mpack_done_array(&reader);
            } else {
                mpack_discard(&reader);
            }
        }
        mpack_done_map(&reader);

        // mpack never throws: a wrong-typed field (e.g. a nil "pin" from a blank box in the
        // app) puts the reader in an error state, after which every read returns 0 and the
        // strips parse as empty. Applying that would turn every strip off and SAVE it, so
        // reject the whole message instead and keep the running configuration.
        mpack_error_t parseError = mpack_reader_error(&reader);
        if (parseError != mpack_ok) {
            Serial.printf("LED config rejected: %s\n", mpack_error_to_string(parseError));
            SentryReporting::logError("LED config rejected: %s (%u bytes)",
                                      mpack_error_to_string(parseError),
                                      (unsigned)ledConfigBufferSize);
        } else {
            // Apply the new configuration. Safe here: we are on the loop task and run
            // outside update()/render(), so nothing else touches the renderer buffers
            // or LED strips while we reallocate/recreate them.
            // The old render buffers go first, so old and new never have to fit side by side.
            if (patternRenderer) patternRenderer->releaseBuffers();
            configMgr.applyConfiguration(newConfig);
            applyBoardPinDefaults();
            DiagLog::note("ledcfg %u strips bri %u", (unsigned)newConfig.strips.size(), (unsigned)newConfig.globalBrightness);

            // Update pattern renderer matrix config
            if (patternRenderer) {
                patternRenderer->updateMatrixConfig();
            }

            // Save configuration to file
            configMgr.saveConfiguration();
            ContentGen::bump(ContentGen::CFG);

            Serial.println("LED Configuration updated successfully");
            // Recorded inside the transaction above, so the SDK attaches this line to the same
            // trace: in Sentry the operation and the sentence describing it sit together, which
            // is the difference between "device.config.led took 240 ms" and knowing what changed.
            SentryReporting::logInfo("LED config: %u strips, brightness %u",
                                     (unsigned)ledMgr.getNumStrips(),
                                     (unsigned)newConfig.globalBrightness);
        }

    } catch (...) {
        Serial.println("Error parsing LED configuration MessagePack data");
        SentryReporting::logError("LED config rejected: unparseable (%u bytes)",
                                  (unsigned)ledConfigBufferSize);
    }

    mpack_reader_destroy(&reader);

    // Mark config as processed and release the staging buffer
    newLedConfigAvailable = false;
    free(ledConfigBuffer);
    ledConfigBuffer = nullptr;
    ledConfigBufferSize = 0;
}

// Apply a staged arbitrary-layout upload from loop() (safe re: render task). Payload is
// [u8 stripIndex][u16 W][u16 H][u16 count][count×i16] — the body after stripIndex is exactly
// the /layout_<i>.bin file format. count==0 (or empty body) clears the strip's layout.
void processReceivedLayout() {
    // Only act once a full upload has been reassembled. Crucially do NOT touch layoutBuffer
    // while chunks are still arriving (newLayoutAvailable == false) — freeing it here would
    // destroy the in-progress reassembly between chunks.
    if (!newLayoutAvailable) return;
    newLayoutAvailable = false;
    if (layoutBuffer == nullptr || layoutBufferSize < 1) { layoutAccumLen = 0; return; }
    endBlink();
    uint8_t stripIndex = layoutBuffer[0];
    char path[24];
    snprintf(path, sizeof(path), "/layout_%u.bin", (unsigned)stripIndex);

    bool clear = (layoutBufferSize < 7); // need at least W,H,count after the index byte
    uint16_t count = clear ? 0 : (uint16_t)(layoutBuffer[5] | (layoutBuffer[6] << 8));
    bool committed = false;
    if (clear || count == 0) {
        LittleFS.remove(path);
        committed = true; // already absent is also a successful clear
        Serial.printf("[Layout] Strip %u layout cleared\n", (unsigned)stripIndex);
    } else {
        File f = LittleFS.open(path, FILE_WRITE);
        if (f) {
            size_t expected = layoutBufferSize - 1;
            committed = f.write(layoutBuffer + 1, expected) == expected;
            f.close();
            Serial.printf("[Layout] Strip %u layout %s (%u bytes)\n",
                          (unsigned)stripIndex, committed ? "saved" : "write incomplete",
                          (unsigned)expected);
        } else {
            Serial.println("[Layout] Failed to open layout file for writing");
        }
    }
    if (committed) {
        ContentGen::bump(ContentGen::LAY);
        configMgr.loadStripLayouts(); // apply live across all strips
        // A layout sets the canvas size (its W×H replaces the strip's own dimensions), so the
        // render buffers must be re-sized to match — otherwise the next frame renders W×H
        // pixels into buffers sized for the old canvas and runs off the end of the heap block.
        // Same as processReceivedLedConfig(); both run on the loop task, clear of render().
        if (patternRenderer) patternRenderer->updateMatrixConfig();
    }

    // LAYOUT_SET is notify-capable: code 0 means the bytes are now on flash and applied, so
    // the app may safely read back immediately. Code 4 is a commit failure.
    uint8_t status[2] = {committed ? (uint8_t)0 : (uint8_t)4, stripIndex};
    Endpoints::notify(CHARACTERISTIC_UUID_LAYOUT_SET, status, sizeof(status));

    newLayoutAvailable = false;
    free(layoutBuffer);
    layoutBuffer = nullptr;
    layoutBufferSize = 0;
    layoutAccumLen = 0;
    layoutRxStripIndex = 0xFF;
}

// The first string value of `"key":"..."` in a WLED JSON file, after `section` ("" = anywhere).
// WLED writes both files itself, compact and in a fixed order; this isn't a JSON parser.
static String wledJsonString(const char* path, const char* section, const char* key) {
    if (!LittleFS.exists(path)) return "";
    File f = LittleFS.open(path, FILE_READ);
    if (!f) return "";
    String out;
    if (!*section || f.find(section)) {
        String k = String("\"") + key + "\"";
        if (f.find(k.c_str()) && f.find(":") && f.find("\"")) {
            while (f.available() && out.length() < 64) {
                char c = (char)f.read();
                if (c == '"') { f.close(); return out; }
                if (c == '\\') {
                    c = (char)f.read();
                    // WLED's writer escapes only control characters this way; none belong here.
                    if (c != '"' && c != '\\' && c != '/') break;
                }
                out += c;
            }
        }
    }
    f.close();
    return ""; // not there, cut short, or longer than WiFi allows
}

// Keep WLED's WiFi network as ChromaBay's, so switching to WiFi later needs no typing. The
// device reads the password itself (/wsec.json); it is never sent to the app. Bluetooth stays
// the active mode, and a network that is already set stays.
static bool takeWledWifi() {
    if (gSettings.wifiSsid.length()) return false;
    String ssid = wledJsonString("/cfg.json", "\"nw\"", "ssid");
    if (!ssid.length() || ssid.length() > 32 || ssid == "Your_Network") return false;
    String pass = wledJsonString("/wsec.json", "\"nw\"", "psk");
    if (pass.length() && pass.length() < 8) return false;
    gSettings.wifiSsid = ssid;
    gSettings.wifiPass = pass;
    DeviceSettings::save(gSettings);
    Serial.println("[WLED] Kept WLED's WiFi network");
    return true;
}

// Respond to a LAYOUT_GET request: NOTIFY the requested strip's /layout_<i>.bin back to the
// app, chunked as [u16 totalLen][u16 offset][bytes] (same framing as upload). totalLen==0
// means "no layout" (grid mapping). Runs from loop() so file IO doesn't block the BLE task.
void processLayoutGetRequest() {
    int idx = layoutGetRequest;
    if (idx < 0) return;
    layoutGetRequest = -1;

    char path[24];
    size_t maxLen = 16384;
    if (idx == WLED_RETIRE) {
        // Keep WLED's files (renamed) rather than delete them: going back to WLED later can
        // restore them by hand, and the import isn't offered again.
        char from[24], to[32];
        const int n = WLED_FILE_LAST - WLED_FILE_CFG + 1;
        for (int k = 0; k < n + WLED_MORE_COUNT; k++) {
            if (k < n) wledFilePath((uint8_t)(WLED_FILE_CFG + k), from, sizeof(from));
            else wledMorePath((uint8_t)(k - n), from, sizeof(from));
            if (!LittleFS.exists(from)) continue;
            snprintf(to, sizeof(to), "/wled%s", from + 1); // /cfg.json -> /wledcfg.json
            LittleFS.remove(to);
            LittleFS.rename(from, to);
        }
        gHasWledFiles = false;
        DiagLog::note("wled retired");
        uint8_t hdr[4] = {0, 0, 0, 0};
        Endpoints::notify(CHARACTERISTIC_UUID_LAYOUT_GET, hdr, 4);
        Serial.println("[WLED] Imported files retired");
        return;
    } else if (idx == WLED_TAKE_WIFI) {
        uint8_t reply[5] = {1, 0, 0, 0, (uint8_t)(takeWledWifi() ? 1 : 0)};
        Endpoints::notify(CHARACTERISTIC_UUID_LAYOUT_GET, reply, 5);
        return;
    } else if (idx == WLED_FILE_MORE) {
        if (layoutGetFile < WLED_MORE_COUNT) wledMorePath(layoutGetFile, path, sizeof(path));
        else path[0] = 0;
    } else if (idx >= WLED_FILE_CFG && idx <= WLED_FILE_LAST) {
        wledFilePath((uint8_t)idx, path, sizeof(path));
        maxLen = 60000; // a large ledmap; totalLen is a u16
    } else {
        snprintf(path, sizeof(path), "/layout_%u.bin", (unsigned)idx);
    }
    uint8_t* data = nullptr;
    size_t len = 0;
    if (idx == LAYOUT_DOC_REQUEST) {
        // Frames carry a u16 total: a document past that answers "nothing" and the app falls
        // back to reading strip by strip.
        const std::vector<uint8_t>& doc = layoutDocMpk();
        if (!doc.empty() && doc.size() <= 65535 && (data = (uint8_t*)malloc(doc.size()))) {
            memcpy(data, doc.data(), doc.size());
            len = doc.size();
        }
    } else if (path[0] && LittleFS.exists(path)) {
        File f = LittleFS.open(path, FILE_READ);
        if (f) {
            size_t sz = f.size();
            if (idx == WLED_FILE_MORE) { // one part of it
                const size_t from = (size_t)layoutGetPart * WLED_PART_SIZE;
                sz = from < sz && f.seek(from) ? min(sz - from, WLED_PART_SIZE) : 0;
            }
            if (sz > 0 && sz <= maxLen) {
                data = (uint8_t*)malloc(sz);
                if (data && f.readBytes((char*)data, sz) == sz) len = sz;
                else { if (data) { free(data); data = nullptr; } }
            }
            f.close();
        }
    }

    // BLE needs small, paced notifications. A WebSocket is reliable and ordered, so sending
    // multi-kilobyte frames avoids dozens of packets and removes the delay from Wi-Fi reads.
    const size_t CH = gWifiMode ? 4096 : 180;
    if (len == 0) {
        uint8_t hdr[4] = {0, 0, 0, 0}; // totalLen 0
        Endpoints::notify(CHARACTERISTIC_UUID_LAYOUT_GET, hdr, 4);
    } else {
        static uint8_t frame[4 + 4096];
        for (size_t off = 0; off < len; off += CH) {
            size_t n = (len - off < CH) ? (len - off) : CH;
            frame[0] = len & 0xFF; frame[1] = (len >> 8) & 0xFF;
            frame[2] = off & 0xFF; frame[3] = (off >> 8) & 0xFF;
            memcpy(frame + 4, data + off, n);
            // Wait for BLE buffers before each chunk: a fixed gap alone outran slow links and
            // the stack dropped the tail of big layouts (see Endpoints::bleTxHasRoom).
            if (!gWifiMode) Endpoints::waitForBleTxRoom();
            Endpoints::notify(CHARACTERISTIC_UUID_LAYOUT_GET, frame, 4 + n);
            if (!gWifiMode) delay(8); // BLE stack can drop back-to-back notifications
        }
    }
    if (data) free(data);
    Serial.printf("[Layout] Strip %d read-back sent (%u bytes)\n", idx, (unsigned)len);
}

// A dump is served from loop(), not here: reading every pattern off the filesystem inside a
// BLE callback would block the host task for as long as the flash takes.
// Writing 0x01 asks for just the pattern on the LEDs (feat 11), framed the same way as index 0;
// anything else, the whole library.
static void onLibraryDumpWrite(const uint8_t* data, size_t len, Endpoints::Link& link) {
    (void)link;
    libraryDumpRequest = (len >= 1 && data[0] == 0x01) ? 2 : 1;
}

// Respond to a LIBRARY_DUMP request: NOTIFY every stored pattern's MessagePack back to the app,
// framed [u8 idx][u16 totalLen LE][u16 offset LE][bytes], then a done sentinel idx=0xFF. Runs
// from loop() (file IO off the BLE task). The msgpack already carries meta.name, so the file's
// name header is skipped.
//
// Sent ONE chunk per loop pass, paced by the clock, never by delay(). This used to be a single
// loop that slept 8 ms per 180-byte chunk until the whole library was out: a few dozen patterns
// held the loop for seconds, and everything the loop does — rendering, and applying the
// brightness / pattern writes that had arrived meanwhile — waited behind it. The app asks for a
// dump as soon as the Patterns page sees a newly connected device, so "connect, pick a pattern,
// go back and move the brightness slider" landed squarely inside one.
static const size_t LIB_DUMP_CHUNK = 180;
static const uint32_t LIB_DUMP_GAP_MS = 8; // between notifications, so the BLE stack keeps up
static struct {
    bool active = false;
    bool currentOnly = false; // send just the pattern on the LEDs, as index 0
    size_t idx = 0;           // library index being sent
    uint8_t* data = nullptr;  // its msgpack, loaded when we reach it
    size_t len = 0, off = 0;
    size_t sent = 0;
    uint32_t nextAtMs = 0;
} libDump;

// Read pattern i's msgpack (minus the name header). nullptr if absent/unreadable/oversized.
static uint8_t* libDumpLoad(size_t i, size_t* outLen) {
    File f = LittleFS.open(libPath((int)i), FILE_READ);
    if (!f) return nullptr;
    if (f.available() < 2) { f.close(); return nullptr; }
    uint8_t lo = (uint8_t)f.read(), hi = (uint8_t)f.read();
    uint16_t nameLen = (uint16_t)lo | ((uint16_t)hi << 8);
    size_t total = f.size();
    if (total <= (size_t)(2 + nameLen)) { f.close(); return nullptr; }
    size_t mpLen = total - (2 + nameLen);
    if (mpLen > 16384) { f.close(); return nullptr; }
    f.seek(2 + nameLen);
    uint8_t* data = (uint8_t*)malloc(mpLen);
    if (!data) { f.close(); return nullptr; }
    bool ok = (f.readBytes((char*)data, mpLen) == mpLen);
    f.close();
    if (!ok) { free(data); return nullptr; }
    *outLen = mpLen;
    return data;
}

// The pattern on the LEDs as msgpack: the Live push still held for saving, its library file, or
// the saved power-on copy. nullptr if none of those is it.
static uint8_t* currentDumpLoad(size_t* outLen) {
    if (!patternRenderer) return nullptr;
    String name = patternRenderer->getCurrentPatternName();
    if (name.length() == 0) return nullptr;
    if (patternSaveBuf && patternSaveSize > 0 && patternSaveSize <= 16384 && patternSaveName == name) {
        uint8_t* d = (uint8_t*)malloc(patternSaveSize);
        if (!d) return nullptr;
        memcpy(d, patternSaveBuf, patternSaveSize);
        *outLen = patternSaveSize;
        return d;
    }
    int idx = libFind(name);
    if (idx >= 0) return libDumpLoad((size_t)idx, outLen);
    File f = LittleFS.open(BOOT_CURRENT_FILE, FILE_READ);
    if (!f) return nullptr;
    size_t total = f.size();
    if (total == 0 || total > 16384) { f.close(); return nullptr; }
    uint8_t* d = (uint8_t*)malloc(total);
    if (!d) { f.close(); return nullptr; }
    bool ok = f.readBytes((char*)d, total) == total;
    f.close();
    if (!ok || readPatternName(d, total) != name) { free(d); return nullptr; }
    *outLen = total;
    return d;
}

void processLibraryDumpRequest() {
    if (libraryDumpRequest) {
        // A new request (re)starts from the top; the app reassembles by index + offset.
        bool currentOnly = libraryDumpRequest == 2;
        libraryDumpRequest = 0;
        if (libDump.data) free(libDump.data);
        libDump = {};
        libDump.active = true;
        libDump.currentOnly = currentOnly;
    }
    if (!libDump.active) return;
    uint32_t now = millis();
    if ((int32_t)(now - libDump.nextAtMs) < 0) return;
    // No free BLE buffers: the chunk would be dropped in silence. Try again next pass.
    if (!gWifiMode && !Endpoints::bleTxHasRoom()) return;

    // Find the next readable pattern. Bounds are re-checked every pass: the library can change
    // between chunks (a sync or delete), and the worst that does is a short or mixed listing.
    while (!libDump.data) {
        if (libDump.currentOnly) {
            if (libDump.idx == 0) libDump.data = currentDumpLoad(&libDump.len);
            libDump.off = 0;
            if (libDump.data) break;
            libDump.idx = 255; // nothing (more) to send: the sentinel below
        }
        if (libDump.idx >= libNames.size() || libDump.idx >= 255) {
            uint8_t done[5] = {0xFF, 0, 0, 0, 0};
            Endpoints::notify(CHARACTERISTIC_UUID_LIBRARY_DUMP, done, 5);
            Serial.printf("[LibDump] sent %u/%u patterns\n", (unsigned)libDump.sent, (unsigned)libNames.size());
            libDump.active = false;
            return;
        }
        libDump.data = libDumpLoad(libDump.idx, &libDump.len);
        libDump.off = 0;
        if (!libDump.data) libDump.idx++;
    }

    size_t n = libDump.len - libDump.off < LIB_DUMP_CHUNK ? libDump.len - libDump.off : LIB_DUMP_CHUNK;
    uint8_t frame[5 + LIB_DUMP_CHUNK];
    frame[0] = (uint8_t)libDump.idx;
    frame[1] = libDump.len & 0xFF;      frame[2] = (libDump.len >> 8) & 0xFF;
    frame[3] = libDump.off & 0xFF;      frame[4] = (libDump.off >> 8) & 0xFF;
    memcpy(frame + 5, libDump.data + libDump.off, n);
    Endpoints::notify(CHARACTERISTIC_UUID_LIBRARY_DUMP, frame, 5 + n);
    libDump.nextAtMs = now + LIB_DUMP_GAP_MS;
    libDump.off += n;
    if (libDump.off >= libDump.len) {
        free(libDump.data);
        libDump.data = nullptr;
        libDump.idx++;
        libDump.sent++;
    }
}

// Apply the queued library commands (clear / delete-by-name) on the loop task, oldest first.
void processLibraryCommand() {
    if (libCmdDropped) {
        Serial.printf("Library: queue full, dropped %u command(s)\n", (unsigned)libCmdDropped);
        libCmdDropped = 0;
    }
    for (;;) {
        LibCmd c;
        portENTER_CRITICAL(&libCmdMux);
        bool have = libCmdCount > 0;
        if (have) {
            c = libCmdQueue[libCmdHead];
            libCmdHead = (libCmdHead + 1) % LIB_CMD_QUEUE;
            libCmdCount--;
        }
        portEXIT_CRITICAL(&libCmdMux);
        if (!have) return;
        uint8_t op = c.data[0];
        if (op == 0x00) {
            libClear();
        } else if (op == 0x01 && c.len > 1) {
            String name;
            for (size_t i = 1; i < c.len; i++) name += (char)c.data[i];
            libDelete(name);
        }
    }
}

// Drive one structured-light calibration frame onto the strips (replaces pattern render
// while calibrating). Frame = (elapsed / CALIB_FRAME_MS) mod (2 + bits).
void renderCalibrationFrame() {
    // Two sequences, both LED-on-heavy (no long all-off — that only made the camera re-expose
    // and flash dark, slowing the scan with no decode benefit; the decoder derives each pixel's
    // OFF level from the bit frames it's dark in):
    //   strobe (mode 0): [OFF][ON]                  — fast exposure tuning only, cycleLen 2
    //   full   (mode 1): [ALL-ON][bit0]..[bit(b-1)] — structured light, cycleLen 1+bits
    uint32_t cycleLen = (calibMode == 0) ? 2u : (1u + calibBits);
    uint32_t frame = ((millis() - calibStartMs) / CALIB_FRAME_MS) % cycleLen;
    for (size_t s = 0; s < ledMgr.getNumStrips(); s++) {
        LedConfig::LedBus* st = ledMgr.getStrip(s);
        if (!st) continue;
        uint16_t n = st->getLength();
        bool targetStrip = (calibStrip == 0xFF) || (s == calibStrip);
        for (uint16_t i = 0; i < n; i++) {
            bool on;
            if (!targetStrip) on = false;              // non-target strips stay dark
            else if (calibMode == 2) on = true;         // steady ALL-ON (detection: tune exposure)
            else if (calibMode == 0) on = (frame == 1); // strobe: 0=off, 1=on
            else if (frame == 0) on = true;             // full: ALL-ON reference + sync anchor
            else on = ((i >> (frame - 1)) & 1u) != 0;   // full: bit (frame-1) of the LED index
            uint8_t b = calibBrightness;
            st->setPixelColor(i, on ? CRGB(b, b, b) : CRGB(0, 0, 0));
        }
    }
    ledMgr.show();
}

// Take the strip pins off their LED drivers and start toggling them (loop task only).
static void startBlink() {
    calibrating = false; // the flash needs the strips this is about to tear down
    blinkSaved = configMgr.getCurrentConfigurationFromManager();
    blinkPins.clear();
    auto addPin = [](uint8_t p) {
        if (isButtonPin(p) || !GPIO_IS_VALID_OUTPUT_GPIO(p)) return;
        if (std::find(blinkPins.begin(), blinkPins.end(), p) == blinkPins.end()) blinkPins.push_back(p);
    };
    for (const auto& s : blinkSaved.strips) {
        if (s.isPinless()) continue; // nothing to blink
        addPin(s.pin);
        if (LedConfig::isFourWire(s.chipset)) addPin(s.clockPin);
    }
    // Destroying the buses releases their RMT channels / SPI pins; gpio_reset_pin then routes
    // each pin back to plain GPIO so digitalWrite reaches the wire.
    ledMgr.clearStrips();
    for (uint8_t p : blinkPins) {
        gpio_reset_pin((gpio_num_t)p);
        pinMode(p, OUTPUT);
        digitalWrite(p, HIGH);
    }
    blinkLevel = true;
    blinkRtMark = gRealtimeUntilMs;
    gBlinking = true;
    Serial.printf("[Blink] START %u pin(s)\n", (unsigned)blinkPins.size());
    DiagLog::note("blink start");
}

// Stop toggling and hand the pins back: rebuild the strips exactly as they were (layouts
// reload from flash; brightness is whatever it is now, in case it changed meanwhile).
static void endBlink() {
    if (!gBlinking) return;
    gBlinking = false;
    for (uint8_t p : blinkPins) digitalWrite(p, LOW);
    blinkSaved.globalBrightness = ledMgr.getGlobalBrightness();
    configMgr.applyConfiguration(blinkSaved);
    applyBoardPinDefaults();
    blinkSaved.strips.clear();
    blinkPins.clear();
    Serial.println("[Blink] END, LED output restored");
    DiagLog::note("blink end");
}

static void processBlink() {
    if (blinkRequest) {
        blinkRequest = false;
        if (ota_in_progress || ota_finalizing) {
            Serial.println("[Blink] ignored: update in progress");
        } else {
            if (!gBlinking) startBlink();
            blinkStartMs = millis(); // a repeat click restarts the 10 s
        }
    }
    if (!gBlinking) { blinkCancel = false; return; }
    uint32_t elapsed = millis() - blinkStartMs;
    if (blinkCancel || calibrating || ota_in_progress || ota_finalizing
        || gRealtimeUntilMs != blinkRtMark || elapsed >= BLINK_DURATION_MS) {
        blinkCancel = false;
        endBlink();
        return;
    }
    bool level = ((elapsed / BLINK_HALF_PERIOD_MS) & 1u) == 0;
    if (level != blinkLevel) {
        blinkLevel = level;
        for (uint8_t p : blinkPins) digitalWrite(p, level ? HIGH : LOW);
    }
}

// Finalize a pending OTA update from the loop task once the signature
// verification task has produced a result (or timed out). This runs the work
// that used to block the BLE host-task callback: verify result -> esp_ota_end ->
// set_boot_partition -> restart. Running it from loop() keeps the BLE stack
// responsive throughout the finalize.
void finalizeOtaIfReady() {
    if (!ota_finalizing) return;

    // Still verifying: enforce the 30s timeout, otherwise keep waiting. An unsigned
    // finalize has no verification task, so there's nothing to wait on — fall straight through.
    if (!ota_skip_signature && !signature_verification_complete) {
        if (millis() - ota_finalize_start_ms >= 30000) {
            Serial.println("OTA Error: Signature verification timed out!");
            SentryReporting::logError("OTA abort: signature verify timed out (%u bytes)",
                                      (unsigned)ota_received_size);
                Endpoints::notify(CHARACTERISTIC_UUID_OTA_STATUS, "OTA_ERR_SIG_TIMEOUT");
            SentryReporting::otaFinish(false);
            esp_ota_abort(ota_handle);
            ota_finalizing = false;
            ota_in_progress = false;
            ota_handle = 0;
            ota_received_size = 0;
            signature_received = false;
        }
        return;
    }

    // Verification finished (or skipped) — we own the finalize from here.
    ota_finalizing = false;

    if (!ota_skip_signature && !signature_verification_result) {
        Serial.println("OTA Error: Firmware signature verification FAILED!");
        SentryReporting::logError("OTA abort: signature invalid (%u bytes)",
                                  (unsigned)ota_received_size);
            Endpoints::notify(CHARACTERISTIC_UUID_OTA_STATUS, "OTA_ERR_SIG_INVALID");
        SentryReporting::otaFinish(false);
        esp_ota_abort(ota_handle);
        ota_in_progress = false;
        ota_handle = 0;
        ota_received_size = 0;
        signature_received = false;
        ota_skip_signature = false;
        return;
    }

    if (ota_skip_signature) {
        Serial.println("OTA: Finalizing WITHOUT signature verification (unsigned upload).");
    } else {
        Serial.println("OTA: Firmware signature verification PASSED.");
    }
    Serial.printf("OTA End command received. Finalizing update... (Total received: %d bytes)\n", ota_received_size);

    SentryReporting::otaPhase("ota.finalize");
    esp_err_t err = esp_ota_end(ota_handle);
    if (err == ESP_OK) {
        Serial.println("OTA: Firmware write completed successfully.");
        const char* msg = "OTA_VALIDATING";
        Endpoints::notify(CHARACTERISTIC_UUID_OTA_STATUS, msg);
        delay(10); // Allow BLE notification to send

        Serial.println("OTA: Setting new firmware as boot partition...");
        err = esp_ota_set_boot_partition(update_partition);
        if (err == ESP_OK) {
            Serial.println("OTA: Boot partition updated successfully. Rebooting in 2 seconds...");
            // Last line before the reboot, and the one that closes the story a failed update
            // never gets to. otaFinish(true) below flushes it, since nothing runs after this.
            SentryReporting::logInfo("OTA ok: %u bytes%s, rebooting", (unsigned)ota_received_size,
                                     ota_skip_signature ? " (unsigned)" : "");
            const char* msg = "OTA_SUCCESS_REBOOTING";
            DiagLog::note("ota ok, rebooting");
            Endpoints::notify(CHARACTERISTIC_UUID_OTA_STATUS, msg);
            delay(100); // Allow BLE notification to send before reboot
            // Before the reboot, not after: a restart is not a flush, and this transaction
            // is the record of the update that just succeeded.
            SentryReporting::otaFinish(true);
            delay(2000); // Give time for final messages
            esp_restart();
        } else {
            Serial.printf("OTA Error: esp_ota_set_boot_partition failed! (%s)\n", esp_err_to_name(err));
            SentryReporting::logError("OTA failed at set_boot: %s", esp_err_to_name(err));
            String errorMsg = "OTA_ERR_SET_BOOT:" + String(esp_err_to_name(err));
            Endpoints::notify(CHARACTERISTIC_UUID_OTA_STATUS, errorMsg);
        }
    } else {
        Serial.printf("OTA Error: esp_ota_end failed! (%s)\n", esp_err_to_name(err));
        SentryReporting::logError("OTA failed at end: %s (%u bytes)", esp_err_to_name(err),
                                  (unsigned)ota_received_size);
        String errorMsg = "OTA_ERR_END_FAILED:" + String(esp_err_to_name(err));
        Endpoints::notify(CHARACTERISTIC_UUID_OTA_STATUS, errorMsg);
    }

    // Reset OTA state after attempting to end (unless we already rebooted).
    SentryReporting::otaFinish(false);
    ota_in_progress = false;
    ota_handle = 0;
    ota_received_size = 0;
    signature_received = false;
    ota_skip_signature = false;
}

// pushCRGBToStrip function removed - pattern renderer handles LED output directly

// ===================================================================================
// Device settings (COMM_CONFIG) + WiFi/TCP transport
// ===================================================================================

// Current settings as JSON (for a COMM_CONFIG read). Password is intentionally omitted.
#if CHROMABAY_WIFI
static String groupStatusJson(); // Play together's state for the app (defined with it, below)
#endif
static String commSettingsJson() {
    String j = "{";
    j += "\"mode\":\"" + String(gSettings.commMode == DeviceSettings::COMM_WIFI ? "wifi" : "ble") + "\",";
    j += "\"ssid\":\"" + jsonEscape(gSettings.wifiSsid.c_str()) + "\",";
    j += "\"hasPass\":" + String(gSettings.wifiPass.length() > 0 ? 1 : 0) + ",";
    j += "\"fallback\":" + String(gSettings.wifiFallback) + ",";
    j += "\"sleep\":" + String(gSettings.sleepMinutes) + ",";
    j += "\"rgbtest\":" + String(gSettings.rgbTest ? 1 : 0) + ",";
    j += "\"rtproto\":" + String(gSettings.rtProto) + ",";
    // Which streaming protocols this build actually speaks, so the app offers exactly those
    // (older firmware omits it — the app then assumes the original Art-Net|sACN pair).
    j += "\"rtcaps\":" + String(DeviceSettings::RT_ALL) + ",";
    j += "\"rtuni\":" + String(gSettings.rtUniverse) + ",";
    j += "\"rtto\":" + String(gSettings.rtTimeoutSec) + ",";
    j += "\"rtlayout\":" + String(gSettings.rtLayout ? 1 : 0) + ",";
    j += "\"sen\":" + String(gSettings.schedEnable ? 1 : 0) + ",";
    j += "\"son\":" + String(gSettings.schedOnMin) + ",";
    j += "\"sof\":" + String(gSettings.schedOffMin) + ",";
    j += "\"tz\":" + String(gSettings.tzOffsetMin) + ",";
    j += "\"sdw\":" + String(gSettings.schedDays) + ",";
    j += "\"clk\":" + String(gClockValid ? 1 : 0) + ",";  // 1 = device knows the wall-clock time
    // Relay: the pin actually driven (board default included; -1 = none, also when a strip or
    // the button has the configured pin) + whether it is active low. gRelayPin, not
    // resolveRelayPin(): this runs on the BLE task and must not walk the strips.
    j += "\"rly\":" + String(gRelayPin) + ",";
    j += "\"rlyinv\":" + String(gSettings.relayInv ? 1 : 0) + ",";
    j += "\"pt\":" + String(gSettings.ptEnable ? 1 : 0) + ",";
    j += "\"ptgrp\":\"" + jsonEscape(gSettings.ptGroup.c_str()) + "\",";
    j += "\"ptpref\":" + String(gSettings.ptPrefer ? 1 : 0) + ",";
    j += "\"mode_active\":\"" + String(gWifiMode ? "wifi" : "ble") + "\"";
#if CHROMABAY_WIFI
    if (gWifiMode) j += ",\"ip\":\"" + WiFi.localIP().toString() + "\"";
    if (gWifiMode) j += groupStatusJson();
#endif
    j += "}";
    return j;
}

// Stage a COMM_CONFIG write (msgpack map, keys optional: mode/ssid/pass/fallback/sleep/
// rgbtest) for the loop task. Copies the bytes; loop drains via processCommConfig().
static void stageCommConfig(const uint8_t* data, size_t len) {
    if (!data || len == 0 || len > 512) return;
    noteActivity();
    if (commCfgBuf) { free(commCfgBuf); commCfgBuf = nullptr; commCfgLen = 0; }
    commCfgBuf = (uint8_t*)malloc(len);
    if (!commCfgBuf) return;
    memcpy(commCfgBuf, data, len);
    commCfgLen = len;
    newCommCfgAvailable = true;
}

// Apply a staged COMM_CONFIG patch on the loop task. Updates gSettings, persists to NVS,
// and reboots if the active transport must change (mode or WiFi creds). Live-applies
// sleep/rgbtest without a reboot.
void processCommConfig() {
    if (!newCommCfgAvailable) return;
    newCommCfgAvailable = false;

    // Settings writes: WiFi credentials, transport mode, schedule, sleep. Rare, and some of
    // them reboot the device, so this is the last thing measured before that happens.
    SentryReporting::Operation trace("device settings", "device.config.settings");
    auto *apply = trace.child("settings.apply");
    uint8_t* buf = commCfgBuf; size_t len = commCfgLen;
    commCfgBuf = nullptr; commCfgLen = 0;
    if (!buf) return;

    uint8_t  oldMode = gSettings.commMode;
    String   oldSsid = gSettings.wifiSsid;
    String   oldPass = gSettings.wifiPass;

    mpack_tree_t tree;
    mpack_tree_init_data(&tree, (const char*)buf, len);
    mpack_tree_parse(&tree);
    mpack_node_t root = mpack_tree_root(&tree);
    if (mpack_tree_error(&tree) == mpack_ok && mpack_node_type(root) == mpack_type_map) {
        size_t n = mpack_node_map_count(root);
        for (size_t i = 0; i < n; i++) {
            char key[16];
            mpack_node_copy_cstr(mpack_node_map_key_at(root, i), key, sizeof(key));
            mpack_node_t v = mpack_node_map_value_at(root, i);
            if (mpack_tree_error(&tree) != mpack_ok) break;
            if (strcmp(key, "mode") == 0) {
                char m[8] = {0}; mpack_node_copy_cstr(v, m, sizeof(m));
                gSettings.commMode = (strcmp(m, "wifi") == 0) ? DeviceSettings::COMM_WIFI : DeviceSettings::COMM_BLE;
            } else if (strcmp(key, "ssid") == 0) {
                char s[48] = {0}; mpack_node_copy_cstr(v, s, sizeof(s)); gSettings.wifiSsid = String(s);
            } else if (strcmp(key, "pass") == 0) {
                char s[72] = {0}; mpack_node_copy_cstr(v, s, sizeof(s)); gSettings.wifiPass = String(s);
            } else if (strcmp(key, "fallback") == 0) {
                gSettings.wifiFallback = (uint8_t)mpack_node_u8(v);
            } else if (strcmp(key, "sleep") == 0) {
                gSettings.sleepMinutes = (uint16_t)mpack_node_u16(v);
            } else if (strcmp(key, "rgbtest") == 0) {
                gSettings.rgbTest = mpack_node_bool(v);
            } else if (strcmp(key, "rtproto") == 0) {
                gSettings.rtProto = (uint8_t)mpack_node_u8(v);
            } else if (strcmp(key, "rtuni") == 0) {
                gSettings.rtUniverse = (uint16_t)mpack_node_u16(v);
            } else if (strcmp(key, "rtto") == 0) {
                gSettings.rtTimeoutSec = (uint16_t)mpack_node_u16(v);
            } else if (strcmp(key, "rtlayout") == 0) {
                gSettings.rtLayout = mpack_node_bool(v);
            } else if (strcmp(key, "sen") == 0) {
                gSettings.schedEnable = mpack_node_bool(v);
            } else if (strcmp(key, "son") == 0) {
                gSettings.schedOnMin = (uint16_t)mpack_node_u16(v);
            } else if (strcmp(key, "sof") == 0) {
                gSettings.schedOffMin = (uint16_t)mpack_node_u16(v);
            } else if (strcmp(key, "tz") == 0) {
                gSettings.tzOffsetMin = (int16_t)mpack_node_i16(v);
            } else if (strcmp(key, "sdw") == 0) {
                gSettings.schedDays = (uint8_t)mpack_node_u8(v);
            } else if (strcmp(key, "rly") == 0) {
                // -1 = none, -2 = back to the board default, else an output-capable GPIO.
                int p = (int)mpack_node_i32(v);
                if (p == -1 || p == DeviceSettings::RELAY_DEFAULT || (p >= 0 && GPIO_IS_VALID_OUTPUT_GPIO(p)))
                    gSettings.relayPin = (int8_t)p;
            } else if (strcmp(key, "rlyinv") == 0) {
                gSettings.relayInv = mpack_node_bool(v);
            } else if (strcmp(key, "pt") == 0) {
                gSettings.ptEnable = mpack_node_bool(v);
            } else if (strcmp(key, "ptgrp") == 0) {
                // Truncate rather than copy_cstr: a name too long would put the whole tree in
                // error and drop every later key of this write.
                char g[25] = {0};
                if (mpack_node_type(v) == mpack_type_str) {
                    size_t n = mpack_node_strlen(v);
                    if (n > sizeof(g) - 1) n = sizeof(g) - 1;
                    memcpy(g, mpack_node_str(v), n);
                }
                String name = String(g); name.trim();
                gSettings.ptGroup = name.length() ? name : String("Home");
            } else if (strcmp(key, "ptpref") == 0) {
                gSettings.ptPrefer = mpack_node_bool(v);
            }
        }
    } else {
        Serial.println("[CommConfig] bad msgpack patch");
        SentryReporting::logError("settings rejected: bad msgpack (%u bytes)", (unsigned)len);
    }
    mpack_tree_destroy(&tree);
    free(buf);

    DeviceSettings::save(gSettings);
    noteActivity(); // settings change wakes/refreshes the sleep timer too
    applyBoardPinDefaults(); // relay pin / polarity take effect now

    bool transportChanged = (gSettings.commMode != oldMode) ||
                            (gSettings.commMode == DeviceSettings::COMM_WIFI &&
                             (gSettings.wifiSsid != oldSsid || gSettings.wifiPass != oldPass));
#if CHROMABAY_WIFI
    if (transportChanged) {
        DiagLog::note("comm -> %s, reboot", gSettings.commMode == DeviceSettings::COMM_WIFI ? "wifi" : "ble");
        Serial.println("[CommConfig] transport change → rebooting in 400ms");
        // Says why the device is about to disappear, which is otherwise indistinguishable
        // from a crash at the far end. Sent before the reboot, not at scope exit: this
        // function does not return.
        SentryReporting::logWarn("settings: transport → %s, rebooting",
                                 gSettings.commMode == DeviceSettings::COMM_WIFI ? "wifi" : "ble");
        trace.finishNow();
        SentryReporting::flushNow();
        delay(400); // give the BLE/TCP ack a moment to flush
        ESP.restart();
    }
#else
    (void)transportChanged; // no WiFi in this build — mode/creds saved but not acted on
#endif
}

// ===================================================================================
// Audio input (AUDIO_CONFIG)
// ===================================================================================
static uint32_t audioSaveDue = 0; // millis() at which live-tuned settings go to flash; 0 = nothing pending
static uint8_t* audioCfgBuf = nullptr;
static size_t audioCfgLen = 0;
static volatile bool newAudioCfgAvailable = false;

// Which pin, if any, the mic settings would take from the LEDs or the button.
static int audioPinConflict(const AudioInput::Settings& a) {
    if (!a.enabled || a.type == AudioInput::MIC_SIMULATED) return -1;
    const bool pdm = a.type == AudioInput::MIC_PDM;
    int pins[4] = { a.sd, a.ws, pdm ? -1 : a.sck, a.type == AudioInput::MIC_I2S_MCLK ? a.mclk : -1 };
    auto cfg = configMgr.getCurrentConfigurationFromManager();
    for (int p : pins) {
        if (p < 0) continue;
        if (isButtonPin(p)) return p;
        for (const auto& st : cfg.strips) {
            if (st.isPinless()) continue;
            if (p == (int)st.pin) return p;
            if (LedConfig::isFourWire(st.chipset) && p == (int)st.clockPin) return p;
        }
    }
    return -1;
}

// Whether a crash was the mic's doing, and what to do about it: see mic_guard.h.
static RTC_NOINIT_ATTR uint32_t gMicMark;
static uint32_t gMicStartedAt = 0;
static bool gLastBootCrashed = false;
static char gCrashTask[16] = "";  // the task that crashed the last boot, "" if unknown

// Reads the core dump, so before crash reporting starts: that erases it.
static void readLastCrash() {
    // Only a crash counts: a panic or a watchdog. A reset pin, USB reset, OTA reboot or power cycle
    // in those first seconds is not the mic's fault (an external reset used to turn it off).
    const esp_reset_reason_t why = esp_reset_reason();
    gLastBootCrashed = why == ESP_RST_PANIC || why == ESP_RST_INT_WDT || why == ESP_RST_TASK_WDT || why == ESP_RST_WDT;
    // The RTC watchdog (ESP_RST_WDT) resets without a dump, so one found then is an older crash's.
    if (!gLastBootCrashed || why == ESP_RST_WDT || esp_core_dump_image_check() != ESP_OK) return;
    esp_core_dump_summary_t* sum = (esp_core_dump_summary_t*)malloc(sizeof(*sum)); // over 1 KB on the C3
    if (!sum) return;
    if (esp_core_dump_get_summary(sum) == ESP_OK) {
        strncpy(gCrashTask, sum->exc_task, sizeof(gCrashTask) - 1);
        Serial.printf("[Boot] the last boot crashed in task %s\n", gCrashTask);
    }
    free(sum);
}

static void startAudio(const AudioInput::Settings& a) {
    int clash = audioPinConflict(a);
    if (clash >= 0) {
        AudioInput::stop();
        AudioInput::g_settings = a;
        char msg[48]; snprintf(msg, sizeof(msg), "GPIO %d is used by LEDs/button", clash);
        AudioInput::setStatus(msg);
        Serial.printf("[Audio] %s\n", msg);
        SentryReporting::logWarn("audio: %s", msg);
        return;
    }
    // The last boot's crash is judged once, at boot: later starts are someone changing settings.
    static bool judged = false;
    uint32_t crashes = 0;
    const MicGuard::Verdict verdict = judged ? MicGuard::START : MicGuard::judge(gMicMark, gLastBootCrashed, gCrashTask, crashes);
    judged = true;
    gMicMark = 0;
    if (a.enabled && verdict != MicGuard::START) {
        AudioInput::Settings off = a;
        if (verdict == MicGuard::TURN_OFF) {
            // Saved, so it stays off until someone changes the settings; the status says why.
            off.enabled = false;
            AudioInput::save(off);
        }
        AudioInput::stop();
        AudioInput::g_settings = off;
        AudioInput::setStatus(verdict == MicGuard::TURN_OFF ? "turned off: it crashed while starting"
                                                            : "off until restart: repeated crashes");
        SentryReporting::logError("audio: %s (reset %d, task %s)", AudioInput::g_status, (int)esp_reset_reason(),
                                  gCrashTask[0] ? gCrashTask : "?");
        DiagLog::note("audio skipped after crash");
        return;
    }
    if (a.enabled) gMicMark = MicGuard::mark(MicGuard::STARTING, crashes);
    bool ok = AudioInput::start(a);
    gMicMark = ok ? MicGuard::mark(MicGuard::RUNNING, crashes) : 0;
    gMicStartedAt = millis();
    Serial.printf("[Audio] %s (type %u, sd %d ws %d sck %d)\n", AudioInput::g_status, a.type, a.sd, a.ws, a.sck);
    DiagLog::note("audio %s", ok ? "on" : AudioInput::g_status);
    // Reaches Sentry too, so a problem report can tell "mic not configured" from "mic silent".
    if (a.enabled) SentryReporting::logInfo("audio: %s (type %u, sd %d ws %d sck %d)", AudioInput::g_status, a.type, a.sd, a.ws, a.sck);
}

// The mic's status also changes on its own (it locks onto a slot, or finds no signal): note
// each change on the loop task, for problem reports and Sentry.
static void watchAudioStatus() {
    if (gMicMark && millis() - gMicStartedAt > MicGuard::SETTLED_MS) gMicMark = 0;
    if (audioSaveDue && (int32_t)(millis() - audioSaveDue) >= 0) {
        audioSaveDue = 0;
        AudioInput::save(AudioInput::g_settings);
    }
    static char last[48] = "";
    if (!AudioInput::g_settings.enabled || strncmp(last, AudioInput::g_status, sizeof(last)) == 0) return;
    strncpy(last, AudioInput::g_status, sizeof(last) - 1);
    Serial.printf("[Audio] %s\n", last);
    DiagLog::note("audio %s", last);
    SentryReporting::logInfo("audio: %s", last);
}

static String audioJson() {
    const AudioInput::Settings& a = AudioInput::g_settings;
    const Audio::Features& f = Audio::get();
    char b[160];
    String j = "{";
    snprintf(b, sizeof(b), "\"en\":%d,\"type\":%u,\"sd\":%d,\"ws\":%d,\"sck\":%d,\"mclk\":%d,",
             a.enabled ? 1 : 0, a.type, a.sd, a.ws, a.sck, a.mclk);
    j += b;
    snprintf(b, sizeof(b), "\"sq\":%u,\"gain\":%u,\"agc\":%u,\"lim\":%d,\"rise\":%u,\"fall\":%u,\"scale\":%u,",
             a.cfg.squelch, a.cfg.gain, a.cfg.agc, a.cfg.limiter ? 1 : 0, a.cfg.riseMs, a.cfg.fallMs, a.cfg.scale);
    j += b;
    j += "\"status\":\"" + String(AudioInput::g_status) + "\",";
    snprintf(b, sizeof(b), "\"run\":%d,\"pdm\":%d,\"blocks\":%u,\"rawpk\":%.4f,\"lvl\":%.1f,",
             (AudioInput::g_running || Audio::g_source == Audio::SOURCE_SIMULATED) ? 1 : 0,
             AudioInput::pdmSupported() ? 1 : 0, (unsigned)AudioInput::g_blocks, AudioInput::g_rawPeak,
             (double)AudioInput::g_level);
    j += b;
    snprintf(b, sizeof(b), "\"vol\":%.3f,\"bass\":%.3f,\"mid\":%.3f,\"tre\":%.3f,\"beat\":%.3f,\"bpm\":%.1f,\"hz\":%.0f,",
             f.volume, f.bass, f.mid, f.treble, f.beat, f.bpm, f.peakHz);
    j += b;
    j += "\"bands\":[";
    for (int i = 0; i < Audio::kBands; i++) {
        snprintf(b, sizeof(b), "%s%d", i ? "," : "", (int)lroundf(f.bands[i] * 100.0f));
        j += b;
    }
    j += "]}";
    return j;
}

static void onAudioConfigRead(Endpoints::Link& link) {
    link.send(audioJson());
}

static void onAudioConfigWrite(const uint8_t* data, size_t len, Endpoints::Link& link) {
    (void)link;
    if (!data || len == 0 || len > 256) return;
    noteActivity();
    if (audioCfgBuf) { free(audioCfgBuf); audioCfgBuf = nullptr; audioCfgLen = 0; }
    audioCfgBuf = (uint8_t*)malloc(len);
    if (!audioCfgBuf) return;
    memcpy(audioCfgBuf, data, len);
    audioCfgLen = len;
    newAudioCfgAvailable = true;
}

// Loop task: apply a staged AUDIO_CONFIG patch, persist it, restart capture.
static void processAudioConfig() {
    if (!newAudioCfgAvailable) return;
    newAudioCfgAvailable = false;
    uint8_t* buf = audioCfgBuf; size_t len = audioCfgLen;
    audioCfgBuf = nullptr; audioCfgLen = 0;
    if (!buf) return;
    AudioInput::Settings a = AudioInput::g_settings;
    bool restart = false;
    mpack_tree_t tree;
    mpack_tree_init_data(&tree, (const char*)buf, len);
    mpack_tree_parse(&tree);
    mpack_node_t root = mpack_tree_root(&tree);
    if (mpack_tree_error(&tree) == mpack_ok && mpack_node_type(root) == mpack_type_map) {
        size_t n = mpack_node_map_count(root);
        for (size_t i = 0; i < n; i++) {
            char key[8];
            mpack_node_copy_cstr(mpack_node_map_key_at(root, i), key, sizeof(key));
            mpack_node_t v = mpack_node_map_value_at(root, i);
            if (mpack_tree_error(&tree) != mpack_ok) break;
            auto num = [&]() -> int {
                switch (mpack_node_type(v)) {
                    case mpack_type_int:  return (int)mpack_node_i32(v);
                    case mpack_type_uint: return (int)mpack_node_u32(v);
                    case mpack_type_bool: return mpack_node_bool(v) ? 1 : 0;
                    case mpack_type_float: return (int)lroundf(mpack_node_float(v));
                    case mpack_type_double: return (int)lround(mpack_node_double(v));
                    default: return 0;
                }
            };
            int x = num();
            auto pin = [](int p) -> int8_t { return (int8_t)(p < 0 || p > 48 ? -1 : p); };
            if      (!strcmp(key, "en"))    { a.enabled = x != 0; restart = true; }
            else if (!strcmp(key, "type"))  { a.type = (uint8_t)x; restart = true; }
            else if (!strcmp(key, "sd"))    { a.sd = pin(x); restart = true; }
            else if (!strcmp(key, "ws"))    { a.ws = pin(x); restart = true; }
            else if (!strcmp(key, "sck"))   { a.sck = pin(x); restart = true; }
            else if (!strcmp(key, "mclk"))  { a.mclk = pin(x); restart = true; }
            else if (!strcmp(key, "sq"))    a.cfg.squelch = (uint8_t)constrain(x, 0, 255);
            else if (!strcmp(key, "gain"))  a.cfg.gain = (uint8_t)constrain(x, 1, 255);
            else if (!strcmp(key, "agc"))   a.cfg.agc = (uint8_t)constrain(x, 0, 3);
            else if (!strcmp(key, "lim"))   a.cfg.limiter = x != 0;
            else if (!strcmp(key, "rise"))  a.cfg.riseMs = (uint16_t)constrain(x, 0, 5000);
            else if (!strcmp(key, "fall"))  a.cfg.fallMs = (uint16_t)constrain(x, 0, 10000);
            else if (!strcmp(key, "scale")) a.cfg.scale = (uint8_t)constrain(x, 0, 3);
        }
    } else {
        Serial.println("[Audio] bad msgpack patch");
    }
    mpack_tree_destroy(&tree);
    free(buf);
    if (restart || !AudioInput::g_settings.enabled) {
        AudioInput::save(a);
        audioSaveDue = 0;
        startAudio(a);
    } else {
        // Gain/squelch/AGC/dynamics apply live. The app sends these while a slider is being
        // dragged, so the flash write waits until the changes stop (see watchAudioStatus).
        AudioInput::g_settings.cfg = a.cfg;
        audioSaveDue = millis() + 1500;
        if (!audioSaveDue) audioSaveDue = 1;
    }
}

// ===================================================================================
// ChromaBay controller board: recognition + defaults, the motion sensor (MOTION_CONFIG),
// battery + status light (POWER_CONFIG)
// ===================================================================================
// The board (hardware/controller-board, rev A, ESP32-S3) is recognised by its motion sensor:
// an LSM6DS3TR-C answering on I2C at GPIO8/9. When it is found, every setting that was never
// saved defaults to the board's wiring: PDM mic (clock 38, data 39), motion sensor, battery
// divider on GPIO10 with the charger's /PG on GPIO12, and the green status LED on GPIO41.
// (The relay / shifter /OE / button defaults in applyBoardPinDefaults are older and apply to
// every S3.) A saved setting always wins, and none of this happens on other boards.
static const int BOARD_SDA = 8, BOARD_SCL = 9;
static const int BOARD_MIC_CLK = 38, BOARD_MIC_DATA = 39;
static const int BOARD_BAT = 10, BOARD_PG = 12, BOARD_STATUS_LED = 41;
static void detectBoard() {
#if CONFIG_IDF_TARGET_ESP32S3
    if (!boardDefaultPinsSafe()) return;
    for (int p : { BOARD_SDA, BOARD_SCL }) if (isButtonPin(p) || pinUsedByStrip(p)) return;
    uint8_t addr = 0;
    uint8_t who = MotionInput::probe(BOARD_SDA, BOARD_SCL, addr);
    if (MotionInput::isMpu(who)) who = 0; // the board carries an ST part; an MPU-6050 there is someone else's wiring
    // Once recognised, remembered: a probe that fails later (a hung bus, a damaged sensor)
    // must not quietly turn the board's mic / battery / status light defaults off.
    Preferences p;
    bool remembered = false;
    if (p.begin("cbay_bd", false)) {
        remembered = p.getBool("ctrl", false);
        if (who && !remembered) p.putBool("ctrl", true);
        p.end();
    }
    gBoardDetected = who != 0 || remembered;
    Serial.printf("[Board] %s%s\n", gBoardDetected ? "ChromaBay controller board" : "not a ChromaBay controller board",
                  who ? " (motion sensor on GPIO8/9)" : gBoardDetected ? " (remembered; the motion sensor didn't answer)" : " (no motion sensor on GPIO8/9)");
    if (gBoardDetected) DiagLog::note("board: controller rev A%s", who ? "" : " (remembered)");
#endif
}

static AudioInput::Settings audioDefaults() {
    AudioInput::Settings d;
    if (gBoardDetected) {
        d.enabled = true; d.type = AudioInput::MIC_PDM;
        d.ws = BOARD_MIC_CLK; d.sd = BOARD_MIC_DATA;
    }
    return d;
}

static MotionInput::Settings motionDefaults() {
    MotionInput::Settings d;
    if (gBoardDetected) { d.enabled = true; d.sda = BOARD_SDA; d.scl = BOARD_SCL; }
    return d;
}

static Power::Settings powerDefaults() {
    Power::Settings d;
    // The board's LED rail is a 5 V / 2 A boost: keep the estimate under 1.8 A.
    if (gBoardDetected) { d.batPin = BOARD_BAT; d.pgPin = BOARD_PG; d.ledPin = BOARD_STATUS_LED; d.maxMa = 1800; }
    return d;
}

// Is `pin` taken by the LEDs, the button or the relay (things configured before the inputs)?
static bool pinTakenByOutputs(int pin) {
    return pin >= 0 && (isButtonPin(pin) || pin == gRelayPin || pinUsedByStrip(pin));
}

// ---- motion sensor ----
#define CHARACTERISTIC_UUID_MOTION_CONFIG "a0be83e2-8dc9-47f0-ab40-b19721d20ed1"
static uint8_t* motionCfgBuf = nullptr;
static size_t motionCfgLen = 0;
static volatile bool newMotionCfgAvailable = false;
static uint32_t motionSaveDue = 0;

static void startMotion(const MotionInput::Settings& m) {
    if (m.enabled && !m.simulated) {
        for (int p : { (int)m.sda, (int)m.scl }) {
            if (pinTakenByOutputs(p) || AudioInput::usesPin(p)) {
                MotionInput::stop();
                MotionInput::g_settings = m;
                char msg[48]; snprintf(msg, sizeof(msg), "GPIO %d is used by LEDs/button/mic", p);
                MotionInput::setStatus(msg);
                Serial.printf("[Motion] %s\n", msg);
                return;
            }
        }
    }
    bool ok = MotionInput::start(m);
    Serial.printf("[Motion] %s (sda %d scl %d, right %u up %u)\n", MotionInput::g_status, m.sda, m.scl, m.mount.right, m.mount.up);
    DiagLog::note("motion %s", ok ? "on" : MotionInput::g_status);
    if (m.enabled) SentryReporting::logInfo("motion: %s", MotionInput::g_status);
}

// At most 512 bytes: a longer BLE read is cut off (Endpoints::Link::maxLen).
static String motionJson() {
    const MotionInput::Settings& s = MotionInput::g_settings;
    const Motion::Features& f = Motion::get();
    char b[200];
    String j = "{";
    snprintf(b, sizeof(b), "\"en\":%d,\"sda\":%d,\"scl\":%d,\"addr\":%u,\"ri\":%u,\"up\":%u,\"tap\":%u,\"tapbtn\":%d,\"sim\":%d,",
             s.enabled ? 1 : 0, s.sda, s.scl, s.addr, s.mount.right, s.mount.up, s.cfg.tapSens, s.tapButton ? 1 : 0, s.simulated ? 1 : 0);
    j += b;
    // The mount as vectors (thousandths, sensor frame): right x y z, up x y z. Always sent, so its
    // presence also tells the app that this firmware takes any angle.
    const Motion::Mount mt = Motion::sanitize(s.mount);
    auto k = [](float v) { return (int)lroundf(v * 1000.0f); };
    snprintf(b, sizeof(b), "\"free\":%d,\"mv\":[%d,%d,%d,%d,%d,%d],", mt.free ? 1 : 0,
             k(mt.r[0]), k(mt.r[1]), k(mt.r[2]), k(mt.u[0]), k(mt.u[1]), k(mt.u[2]));
    j += b;
    j += "\"status\":\"" + String(MotionInput::g_status) + "\",";
    snprintf(b, sizeof(b), "\"run\":%d,\"board\":%d,\"n\":%u,\"err\":%u,\"temp\":%.1f,\"raw\":[%.3f,%.3f,%.3f],",
             (MotionInput::g_running || Motion::g_source == Motion::SOURCE_SIMULATED) ? 1 : 0, gBoardDetected ? 1 : 0,
             (unsigned)MotionInput::g_samples, (unsigned)MotionInput::g_errors, (double)MotionInput::g_temp,
             (double)MotionInput::g_raw[0], (double)MotionInput::g_raw[1], (double)MotionInput::g_raw[2]);
    j += b;
    snprintf(b, sizeof(b), "\"ax\":%.3f,\"ay\":%.3f,\"az\":%.3f,\"dx\":%.3f,\"dy\":%.3f,\"dz\":%.3f,\"rx\":%.0f,\"ry\":%.0f,\"rz\":%.0f,",
             f.ax, f.ay, f.az, f.dx, f.dy, f.dz, f.rx, f.ry, f.rz);
    j += b;
    snprintf(b, sizeof(b), "\"ang\":%.3f,\"mot\":%.3f,\"spin\":%.3f,\"taps\":%u,\"dtaps\":%u,\"shakes\":%u,\"ff\":%d}",
             f.angle, f.motion, f.spin, (unsigned)f.taps, (unsigned)f.doubleTaps, (unsigned)f.shakes, f.freefall ? 1 : 0);
    j += b;
    return j;
}

static void onMotionConfigRead(Endpoints::Link& link) { link.send(motionJson()); }

static void onMotionConfigWrite(const uint8_t* data, size_t len, Endpoints::Link& link) {
    (void)link;
    if (!data || len == 0 || len > 256) return;
    noteActivity();
    if (motionCfgBuf) { free(motionCfgBuf); motionCfgBuf = nullptr; motionCfgLen = 0; }
    motionCfgBuf = (uint8_t*)malloc(len);
    if (!motionCfgBuf) return;
    memcpy(motionCfgBuf, data, len);
    motionCfgLen = len;
    newMotionCfgAvailable = true;
}

// Reads every key of a msgpack map as an int: fn(key, value). Returns false on a bad patch.
template <typename F>
static bool forEachIntKey(const uint8_t* buf, size_t len, F fn) {
    mpack_tree_t tree;
    mpack_tree_init_data(&tree, (const char*)buf, len);
    mpack_tree_parse(&tree);
    mpack_node_t root = mpack_tree_root(&tree);
    bool ok = mpack_tree_error(&tree) == mpack_ok && mpack_node_type(root) == mpack_type_map;
    if (ok) {
        size_t n = mpack_node_map_count(root);
        for (size_t i = 0; i < n; i++) {
            char key[8];
            mpack_node_copy_cstr(mpack_node_map_key_at(root, i), key, sizeof(key));
            mpack_node_t v = mpack_node_map_value_at(root, i);
            if (mpack_tree_error(&tree) != mpack_ok) { ok = false; break; }
            int x = 0;
            switch (mpack_node_type(v)) {
                case mpack_type_int:  x = (int)mpack_node_i32(v); break;
                case mpack_type_uint: x = (int)mpack_node_u32(v); break;
                case mpack_type_bool: x = mpack_node_bool(v) ? 1 : 0; break;
                case mpack_type_float: x = (int)lroundf(mpack_node_float(v)); break;
                case mpack_type_double: x = (int)lround(mpack_node_double(v)); break;
                default: break;
            }
            fn(key, x);
        }
    }
    mpack_tree_destroy(&tree);
    return ok;
}

static void processMotionConfig() {
    if (motionSaveDue && (int32_t)(millis() - motionSaveDue) >= 0) {
        motionSaveDue = 0;
        MotionInput::save(MotionInput::g_settings);
    }
    if (!newMotionCfgAvailable) return;
    newMotionCfgAvailable = false;
    uint8_t* buf = motionCfgBuf; size_t len = motionCfgLen;
    motionCfgBuf = nullptr; motionCfgLen = 0;
    if (!buf) return;
    MotionInput::Settings m = MotionInput::g_settings;
    bool restart = false;
    int freeWanted = -1; bool axes = false; // `ri` / `up` without `free` (an older app) = back to the axes
    auto pin = [](int p) -> int8_t { return (int8_t)(p < 0 || p > 48 ? -1 : p); };
    bool ok = forEachIntKey(buf, len, [&](const char* key, int x) {
        if      (!strcmp(key, "en"))     { m.enabled = x != 0; restart = true; }
        else if (!strcmp(key, "sda"))    { m.sda = pin(x); restart = true; }
        else if (!strcmp(key, "scl"))    { m.scl = pin(x); restart = true; }
        else if (!strcmp(key, "addr"))   { m.addr = (uint8_t)(x == 0x6A || x == 0x6B || x == 0x68 || x == 0x69 ? x : 0); restart = true; }
        else if (!strcmp(key, "sim"))    { m.simulated = x != 0; restart = true; }
        else if (!strcmp(key, "ri"))     { m.mount.right = (uint8_t)constrain(x, 0, 5); axes = true; }
        else if (!strcmp(key, "up"))     { m.mount.up = (uint8_t)constrain(x, 0, 5); axes = true; }
        else if (!strcmp(key, "free"))   freeWanted = x != 0;
        else if ((key[0] == 'r' || key[0] == 'u') && key[1] >= '0' && key[1] <= '2' && !key[2]) // r0..r2, u0..u2: thousandths
            (key[0] == 'r' ? m.mount.r : m.mount.u)[key[1] - '0'] = (float)constrain(x, -2000, 2000) * 0.001f;
        else if (!strcmp(key, "tap"))    m.cfg.tapSens = (uint8_t)constrain(x, 0, 100);
        else if (!strcmp(key, "tapbtn")) m.tapButton = x != 0;
    });
    free(buf);
    if (!ok) { Serial.println("[Motion] bad msgpack patch"); return; }
    if (freeWanted >= 0) m.mount.free = freeWanted != 0;
    else if (axes) m.mount.free = false;
    m.mount = Motion::sanitize(m.mount);
    if (restart || !MotionInput::g_settings.enabled) {
        MotionInput::save(m);
        motionSaveDue = 0;
        startMotion(m);
    } else {
        MotionInput::applyLive(m);
        motionSaveDue = millis() + 1500;
        if (!motionSaveDue) motionSaveDue = 1;
    }
}

// Taps: the status light answers, and with "tap = button" a tap / double tap act like a click /
// double click of the first button. The sensor reports a single tap at once and a double tap ~0.3 s later, so a
// single only counts once the double-tap window has passed without one.
static uint32_t gTapSingleAt = 0;
static void processTaps() {
    uint8_t t = MotionInput::takeTaps();
    if (t & 1) Power::event(Power::EV_TAP, 1);
    if (t & 2) Power::event(Power::EV_TAP, 2);
    if (!MotionInput::g_settings.tapButton) { gTapSingleAt = 0; return; }
    if (t & 2) {
        gTapSingleAt = 0;
        DiagLog::note("tap double");
        runButtonAction(tapAction(Buttons::DOUBLE));
    } else if (t & 1) {
        gTapSingleAt = millis() | 1;
    }
    if (gTapSingleAt && millis() - gTapSingleAt > 550) {
        gTapSingleAt = 0;
        DiagLog::note("tap single");
        runButtonAction(tapAction(Buttons::SINGLE));
    }
}

// ---- battery + status light ----
#define CHARACTERISTIC_UUID_POWER_CONFIG "a0be83e1-8dc9-47f0-ab40-b19721d20ed1"
static uint8_t* powerCfgBuf = nullptr;
static size_t powerCfgLen = 0;
static volatile bool newPowerCfgAvailable = false;
static char gPowerNote[48] = "";

// Start the battery monitor + status LED from `s`, leaving out any pin something else has.
static void startPower(const Power::Settings& s) {
    Power::ledEnd();
    Power::Settings r = s;
    gPowerNote[0] = 0;
    for (int8_t* p : { &r.batPin, &r.pgPin, &r.ledPin, &r.statPin }) {
        if (*p < 0) continue;
        if (pinTakenByOutputs(*p) || AudioInput::usesPin(*p) || MotionInput::usesPin(*p)) {
            snprintf(gPowerNote, sizeof(gPowerNote), "GPIO %d is used by something else", *p);
            *p = -1;
        } else if (p == &r.ledPin ? !GPIO_IS_VALID_OUTPUT_GPIO(*p) : !GPIO_IS_VALID_GPIO(*p)) {
            snprintf(gPowerNote, sizeof(gPowerNote), "GPIO %d can't be used for that", *p);
            *p = -1;
        }
    }
    Power::begin(r);
    Power::ledBegin();
    Serial.printf("[Power] battery GPIO%d (x%.3f) /PG GPIO%d, status LED GPIO%d%s%s\n", r.batPin, r.divMilli / 1000.0,
                  r.pgPin, r.ledPin, gPowerNote[0] ? " - " : "", gPowerNote);
}

static Power::Settings gPowerSaved; // as saved (pins may be -1 at runtime when they clash)

static String powerJson() {
    const Power::Settings& s = gPowerSaved;
    char b[448];
    String j = "{";
    snprintf(b, sizeof(b), "\"bpin\":%d,\"bdiv\":%u,\"bcal\":%d,\"pg\":%d,\"blow\":%u,\"boff\":%u,\"bsave\":%d,\"sled\":%d,\"sledm\":%u,\"sledb\":%u,",
             s.batPin, s.divMilli, s.calMv, s.pgPin, s.lowPct, s.offPct, s.saver ? 1 : 0, s.ledPin, s.ledMask, s.ledBright);
    j += b;
    snprintf(b, sizeof(b), "\"board\":%d,\"v\":%.3f,\"pct\":%.1f,\"usb\":%d,\"cap\":%u,\"bri\":%u,\"maxma\":%u,\"ledma\":%u,\"ma\":%u,\"abl\":%u,\"vraw\":%.3f,\"bres\":%u,\"bresm\":%u,\"bresn\":%u,\"dimfrom\":%u,\"dimovr\":%d,\"stpin\":%d,\"chg\":%d,",
             gBoardDetected ? 1 : 0, (double)Power::g_volts, (double)Power::g_pct, Power::g_usb, Power::g_cap,
             ledMgr.getOutputBrightness(), s.maxMa, s.ledMa, Power::g_estMa, Power::g_ablCap, (double)Power::g_vraw, s.resMilli,
             (unsigned)lroundf(Power::resistance() * 1000.0f), (unsigned)Power::g_resSamples, Power::g_dimFrom, Power::g_dimOverride ? 1 : 0, s.statPin, Power::g_chg);
    j += b;
    j += "\"state\":\"" + String(Power::stateText()) + "\",";
    j += "\"note\":\"" + String(gPowerNote) + "\"}";
    return j;
}

static void onPowerConfigRead(Endpoints::Link& link) { link.send(powerJson()); }

static void onPowerConfigWrite(const uint8_t* data, size_t len, Endpoints::Link& link) {
    (void)link;
    if (!data || len == 0 || len > 256) return;
    noteActivity();
    if (powerCfgBuf) { free(powerCfgBuf); powerCfgBuf = nullptr; powerCfgLen = 0; }
    powerCfgBuf = (uint8_t*)malloc(len);
    if (!powerCfgBuf) return;
    memcpy(powerCfgBuf, data, len);
    powerCfgLen = len;
    newPowerCfgAvailable = true;
}

static void processPowerConfig() {
    if (!newPowerCfgAvailable) return;
    newPowerCfgAvailable = false;
    uint8_t* buf = powerCfgBuf; size_t len = powerCfgLen;
    powerCfgBuf = nullptr; powerCfgLen = 0;
    if (!buf) return;
    Power::Settings s = gPowerSaved;
    bool identify = false, changed = false;
    auto pin = [](int p) -> int8_t { return (int8_t)(p < 0 || p > 48 ? -1 : p); };
    bool ok = forEachIntKey(buf, len, [&](const char* key, int x) {
        changed = true;
        if      (!strcmp(key, "bpin"))  s.batPin = pin(x);
        else if (!strcmp(key, "bdiv"))  s.divMilli = (uint16_t)constrain(x, 1000, 20000);
        else if (!strcmp(key, "bcal"))  s.calMv = (int16_t)constrain(x, -1000, 1000);
        else if (!strcmp(key, "pg"))    s.pgPin = pin(x);
        else if (!strcmp(key, "stpin")) s.statPin = pin(x);
        else if (!strcmp(key, "blow"))  s.lowPct = (uint8_t)constrain(x, 0, 60);
        else if (!strcmp(key, "boff"))  s.offPct = (uint8_t)constrain(x, 0, 30);
        else if (!strcmp(key, "bsave")) s.saver = x != 0;
        else if (!strcmp(key, "sled"))  s.ledPin = pin(x);
        else if (!strcmp(key, "sledm")) s.ledMask = (uint8_t)x;
        else if (!strcmp(key, "sledb")) s.ledBright = (uint8_t)constrain(x, 1, 255);
        else if (!strcmp(key, "maxma")) s.maxMa = (uint16_t)constrain(x, 0, 60000);
        else if (!strcmp(key, "ledma")) s.ledMa = (uint8_t)constrain(x, 1, 255);
        else if (!strcmp(key, "bres"))  s.resMilli = (uint16_t)constrain(x, 0, 1000);
        else if (!strcmp(key, "id"))    { identify = x != 0; changed = false; }
        else changed = false;
    });
    free(buf);
    if (!ok) { Serial.println("[Power] bad msgpack patch"); return; }
    if (changed) {
        gPowerSaved = s;
        Power::save(s);
        startPower(s);
        DiagLog::note("power cfg bat %d led %d", s.batPin, s.ledPin);
    }
    if (identify) Power::identify();
}

// Status light on pattern changes (from the app, the button, cycling, a tap...).
static void watchPatternChange() {
    static char last[40] = "";
    static bool seen = false;
    if (!patternRenderer) return;
    const char* n = patternRenderer->getCurrentPatternName();
    if (!n || strncmp(last, n, sizeof(last) - 1) == 0) return;
    strncpy(last, n, sizeof(last) - 1);
    if (seen) Power::event(Power::EV_PATTERN);
    seen = true;
}

// Battery empty (the saver has cut the LEDs, still on battery): deep sleep, so the board stops
// draining the cell too. Everything on the 3.3 V rail that would keep running is put down first
// (the motion sensor, the mic's clock), the LED power and the status light are off, and the only
// way out is USB power coming back (the charger's /PG goes low) or the power switch. No timer
// wakes: each one would boot the board and spend more than an hour of sleep's worth of charge.
static void enterBatteryDeepSleep(const char* why) {
#if SOC_PM_SUPPORT_EXT_WAKEUP
    gSleptAtVolts = Power::g_volts; gSleptAtPct = Power::g_pct; gSleepCount++;
    if (Power::g.pgPin < 0 || !rtc_gpio_is_valid_gpio((gpio_num_t)Power::g.pgPin)) return;
    Serial.printf("[Power] %s (%.2f V): deep sleep until USB power\n", why, (double)Power::g_volts);
    DiagLog::note("deep sleep %.2fV", (double)Power::g_volts);
    MotionInput::powerDown();
    AudioInput::stop();
    ledMgr.blank();
    if (gRelayPin >= 0) digitalWrite(gRelayPin, gSettings.relayInv ? HIGH : LOW);
    if (Power::g.ledPin >= 0) { analogWrite(Power::g.ledPin, 0); digitalWrite(Power::g.ledPin, LOW); }
    delay(50);
    esp_sleep_enable_ext0_wakeup((gpio_num_t)Power::g.pgPin, 0);
    esp_deep_sleep_start();
#else
    (void)why;
#endif
}

// The output cap: the battery saver's and the current limiter's, whichever is lower.
// Low battery: the saver lowers the brightness SETTING itself (the app's slider shows it; the
// value saved to flash stays the user's). It only ever lowers. Any other change while dimmed
// (app slider, button, schedule) is the user taking over: hands off until USB power returns.
// When USB returns without an override, the user's brightness comes back.
static void saverBrightness() {
    static uint8_t sSet = 0;    // what the saver last set
    const bool active = Power::g.saver && Power::g_haveBattery && Power::g_usb == 0 && !Power::g_saverOff;
    const uint8_t cur = ledMgr.getGlobalBrightness();
    if (!active) {
        if (Power::g_usb == 1 || !Power::g.saver) {
            if (Power::g_dimFrom && cur == sSet) {
                ledMgr.setGlobalBrightness(Power::g_dimFrom);
                DiagLog::note("bat dim undone %u", Power::g_dimFrom);
            }
            Power::g_dimFrom = 0; Power::g_dimOverride = false; sSet = 0;
            ledMgr.setSaveBrightness(0);
        }
        return;
    }
    if (Power::g_dimFrom && cur != sSet) {          // the user changed it: theirs now
        Serial.printf("[Power] brightness %u -> %u by the user while dimmed: dimming off until USB\n", sSet, cur);
        DiagLog::note("bat dim override %u", cur);
        Power::g_dimFrom = 0; Power::g_dimOverride = true; sSet = 0;
        ledMgr.setSaveBrightness(0);
        return;
    }
    if (Power::g_dimOverride || Power::g_dimFrac >= 1.0f) return;
    if (!Power::g_dimFrom) {
        if (cur == 0) return;                        // already off: nothing to dim
        Power::g_dimFrom = cur;
        ledMgr.setSaveBrightness(cur);
    }
    long t = lroundf((float)Power::g_dimFrom * Power::g_dimFrac);
    const uint8_t target = (uint8_t)(t < 1 ? 1 : t);
    if (target < cur) {
        Serial.printf("[Power] low battery (%.0f%%): brightness %u -> %u (was %u)\n",
                      (double)Power::g_pct, cur, target, Power::g_dimFrom);
        DiagLog::note("bat dim %u->%u", cur, target);
        ledMgr.setGlobalBrightness(target);
        sSet = target;
    } else if (!sSet) {
        sSet = cur;
    }
}

static void applyBrightnessCap() {
    Power::g_cap = Power::fadeCap(millis());
    const uint8_t cap = Power::g_cap < Power::g_ablCap ? Power::g_cap : Power::g_ablCap;
    if (ledMgr.getBrightnessCap() != cap) ledMgr.setBrightnessCap(cap);
}

// Renderer hook, right before each frame goes out: the current limiter.
static void onFrameBeforeShow(uint32_t rgbSum, uint32_t leds) {
    const uint8_t b = (uint8_t)(((uint16_t)ledMgr.getGlobalBrightness() * Power::g_cap + 254) / 255);
    Power::g_ablCap = Power::limitFor(rgbSum, leds, b);
    applyBrightnessCap();
}

// Battery: read, apply the saver's brightness cap, note changes.
static void processPower() {
    // LEDs dark or their power off: the rail draws (nearly) nothing.
    if (ledMgr.getOutputBrightness() == 0 || (gRelayPin >= 0 && !gRelayOn) || gAsleep) Power::g_ledNowMa = 0.0f;
    Power::statSample();
    Power::update();
    saverBrightness();
    static uint8_t lastBatCap = 255;
    if (Power::g_cap != lastBatCap) {
        Serial.printf("[Power] %s: battery cap %u -> %u (%.2f V, %.0f%%)\n", Power::stateText(),
                      lastBatCap, Power::g_cap, (double)Power::g_volts, (double)Power::g_pct);
        DiagLog::note("bat cap %u %.2fV", Power::g_cap, (double)Power::g_volts);
        lastBatCap = Power::g_cap;
    }
    if (Power::g.maxMa == 0) Power::g_ablCap = 255;
    applyBrightnessCap();
    // Battery nearly flat (LEDs already off): deep sleep so the board itself stops draining it.
    // Wakes only when USB power returns (the charger's /PG goes low).
    if (Power::wantsDeepSleep()) enterBatteryDeepSleep("battery empty");
    static int8_t lastUsb = -2;
    if (Power::g_usb != lastUsb) {
        if (lastUsb != -2) DiagLog::note("usb %s", Power::g_usb == 1 ? "in" : "out");
        lastUsb = Power::g_usb;
    }
    Power::ledUpdate();
}

// COMM_CONFIG BLE characteristic: read returns settings JSON; write stages an msgpack patch.
static void onCommConfigRead(Endpoints::Link& link) {
    (void)link;
        String j = commSettingsJson();
        link.send((const uint8_t*)j.c_str(), j.length());
    }

static void onCommConfigWrite(const uint8_t* data, size_t len, Endpoints::Link& link) {
    (void)data; (void)len; (void)link;
        std::string v((const char*)data, len);
        if (!v.empty()) stageCommConfig((const uint8_t*)v.data(), v.length());
    }

#if CHROMABAY_WIFI
// ---- Wi-Fi carriage -------------------------------------------------------------------
// Framed protocol: one WebSocket binary message per operation, [u8 channel][u8 op][payload].
// The channel is DERIVED from the characteristic UUID and the op mirrors BLE's read/write/
// notify, so a message routes into the same handler its characteristic would have called.
//
// There is deliberately no channel enum here any more. There used to be one — 11 entries
// against 22 characteristics — and it was the reason Wi-Fi silently lacked OTA, layouts,
// calibration, the button and the crash relay. See esp32/src/endpoints.h.

// Play together in the mDNS TXT record, for the app's nearby list: grp (the group, empty when
// off), role (solo/leader/follower) and lead (the leader's id). Setting an item replaces it.
//
// An empty value is left out, never sent: mDNS encodes it as a bare key with no "=", and the
// App Store iOS app's Bonjour code crashes on such a key (NetService.dictionary(fromTXTRecord:)
// turns it into NSNull, which Swift can't bridge to Data). The app reads a missing key as empty.
static void setTxt(const char* key, const char* value) {
    if (value && *value) MDNS.addServiceTxt("chromabay", "tcp", key, value);
    else mdns_service_txt_item_remove("_chromabay", "_tcp", key); // not there yet: harmless error
}

struct GroupTxt {
    char lead[13] = "";
    const char* grp;
    const char* role;
    GroupTxt() {
        const Group::State& g = Group::st();
        const bool on = gSettings.ptEnable;
        if (on && g.leaderId) Group::idText(g.leaderId, lead);
        grp = on ? gSettings.ptGroup.c_str() : "";
        role = on ? Group::roleName(g.role) : "off";
    }
};

static void groupTxt() {
    GroupTxt t;
    setTxt("grp", t.grp);
    setTxt("role", t.role);
    setTxt("lead", t.lead);
}

// WebSocket control transport (hand-rolled over WiFiServer — the browser can only speak
// WebSocket, and iOS's webview does too with no native plugin). Each WS binary message is
// [u8 channel][payload]; WS gives message boundaries so there's no length prefix. The channel
// dispatch is identical to the old raw-TCP version.
// The Arduino core starts the WiFi driver itself, with no way to change the settings, so its call
// comes through here (link-time --wrap, see platformio.ini). Sending in batches (A-MPDU) is off
// unless we drive LEDs over the network. With it on, an eero mesh acknowledged our packets but
// didn't deliver half or more of them to other WiFi devices for several seconds, ending about 12 s
// after we joined, on 43 of 90 software restarts; with it off, on 0 of 39. Off, we send about half
// as fast (1.4-2 Mbit/s there): plenty for the app, not for a big network strip. Receiving is
// unaffected. Read when WiFi starts, so adding a first network strip takes effect at a restart.
extern "C" esp_err_t __real_esp_wifi_init(const wifi_init_config_t* config);
extern "C" esp_err_t __wrap_esp_wifi_init(const wifi_init_config_t* config) {
    wifi_init_config_t c = *config;
    bool net = false;
    for (size_t i = 0; i < ledMgr.getNumStrips(); i++) { auto* st = ledMgr.getStrip(i); if (st && st->getConfig().isNetwork()) net = true; }
    if (!net) c.ampdu_tx_enable = 0;
    Serial.printf("[WiFi] sending in batches: %s\n", c.ampdu_tx_enable ? "on" : "off");
    return __real_esp_wifi_init(&c);
}

namespace WifiLink {
    static WiFiServer server(CHROMABAY_TCP_PORT);
    static WiFiClient client;
    static bool wsReady = false;               // HTTP→WS handshake done for `client`
    static std::vector<uint8_t> rx;            // raw inbound bytes (handshake text, then WS frames)
    static std::vector<uint8_t> msg;           // reassembled WS message payload (across fragments)
    static const size_t MAX_FRAME = 64 * 1024;

    // clear() empties a vector but KEEPS its capacity, and these two grow to tens of KB
    // under an update's 8 KiB writes. That retained capacity never came back, which on a
    // classic ESP32 with ~75 KB free is most of the heap — it is why a failed update left
    // the device ~32 KB poorer than before it started, and why the RETRY then had nowhere
    // to put the 16 KB verifier and died with OTA_ERR_TASK_CREATE. swap-with-empty is the
    // only way to actually hand the pages back. Called when the link is idle or restarting,
    // never mid-frame: a live transfer regrows this once and keeps it for its duration.
    static void releaseWsBuffers() {
        if (rx.capacity()) std::vector<uint8_t>().swap(rx);
        if (msg.capacity()) std::vector<uint8_t>().swap(msg);
    }

    // Send a WS binary frame (server→client: unmasked, opcode 0x2).
    static void wsSendBinary(const uint8_t* data, size_t len) {
        if (!client || !client.connected()) return;
        uint8_t hdr[10]; size_t h = 0;
        hdr[0] = 0x82; // FIN + binary
        if (len < 126) { hdr[1] = (uint8_t)len; h = 2; }
        else if (len <= 0xFFFF) { hdr[1] = 126; hdr[2] = (len >> 8) & 0xFF; hdr[3] = len & 0xFF; h = 4; }
        else { hdr[1] = 127; for (int i = 0; i < 8; i++) hdr[2 + i] = (uint8_t)((uint64_t)len >> (8 * (7 - i))); h = 10; }
        client.write(hdr, h);
        if (len && data) client.write(data, len);
    }

    // True when a WS client is connected + handshaked — safe to push unsolicited frames.
    inline bool clientReady() { return wsReady && client && client.connected(); }

    // The one function that puts an endpoint frame on the wire. Registered with Endpoints so
    // every handler, notify() and crash-relay push reaches Wi-Fi without knowing it exists.
    static bool sendEndpointFrame(uint8_t channel, uint8_t op, const uint8_t* data, size_t len) {
        if (!clientReady()) return false;
        static std::vector<uint8_t> buf;
        buf.clear(); buf.reserve(2 + len);
        buf.push_back(channel);
        buf.push_back(op);
        if (len && data) buf.insert(buf.end(), data, data + len);
        wsSendBinary(buf.data(), buf.size());
        return true;
    }

    // Hand a crash-relay frame to the app over Wi-Fi — the mirror of notifying the BLE TX
    // characteristic. Registered with SentryReporting as a function pointer at startup;
    // returning false tells the relay the host is gone, which keeps the report buffered.
    static bool sendSentryFrame(const uint8_t* frame, size_t len) {
        return Endpoints::sendWifi(CHARACTERISTIC_UUID_SENTRY_TX, frame, len);
    }

    static void dispatch(uint8_t ch, uint8_t op, const uint8_t* p, uint32_t len) {
        noteActivity();
        Endpoints::dispatchWifi(ch, op, p, len);
    }

    // Complete the HTTP→WebSocket upgrade once the request headers are fully buffered in `rx`.
    static void doHandshake() {
        // Find end of headers. (The request is small text; rx has no binary yet.)
        int end = -1;
        for (size_t i = 0; i + 3 < rx.size(); i++)
            if (rx[i]=='\r' && rx[i+1]=='\n' && rx[i+2]=='\r' && rx[i+3]=='\n') { end = (int)i; break; }
        if (end < 0) { if (rx.size() > 4096) { client.stop(); rx.clear(); } return; } // wait / cap
        String req((const char*)rx.data(), end);
        int ki = req.indexOf("Sec-WebSocket-Key:");
        if (ki < 0) ki = req.indexOf("sec-websocket-key:"); // header names are case-insensitive
        if (ki < 0) { Serial.println("[WS] no Sec-WebSocket-Key; closing"); client.stop(); rx.clear(); return; }
        ki += 18; while (ki < (int)req.length() && (req[ki]==' ')) ki++;
        int ke = req.indexOf("\r\n", ki); if (ke < 0) ke = req.length();
        String key = req.substring(ki, ke); key.trim();
        String magic = key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
        uint8_t sha[20];
        mbedtls_sha1((const uint8_t*)magic.c_str(), magic.length(), sha);
        unsigned char b64[32]; size_t olen = 0;
        mbedtls_base64_encode(b64, sizeof(b64), &olen, sha, 20);
        String accept = String((const char*)b64).substring(0, olen);
        String resp = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n";
        client.write((const uint8_t*)resp.c_str(), resp.length());
        rx.erase(rx.begin(), rx.begin() + end + 4); // keep any WS bytes already after the headers
        msg.clear(); wsReady = true; deviceConnected = true; noteActivity();
        // The app is reachable: a crash queued from a previous boot can go out now. (It still
        // has to send HELLO before anything is relayed — this only says the pipe exists.)
        SentryReporting::setWifiConnected(true);
        Serial.printf("[WS] handshake OK: %s\n", client.remoteIP().toString().c_str());
    }

    // Make room for `extra` more bytes, or say no.
    //
    // This is the fix for what looked for a long time like an "OTA stall". Growing `msg` one
    // byte at a time made an 8 KiB frame reallocate about thirteen times, and at the last
    // doubling it held the old buffer AND the new one at once. On a memory-tight classic
    // ESP32 that allocation fails — and a failed `operator new` here does not return null, it
    // throws std::bad_alloc, which nothing catches, so the device calls abort() mid-frame.
    // It never hung: it died and rebooted, and the sender saw an update that simply never
    // answered. Reproduced 4/4 by ballasting a roomy devkit down to ~64 KB free.
    //
    // So: reserve once, exactly, and refuse a frame we cannot hold rather than terminating
    // over it. Never take more than half the largest contiguous block — the rest of the
    // firmware still has to run, and a WebSocket frame is not worth the whole heap.
    static bool ensureRoom(std::vector<uint8_t> &v, size_t extra) {
        const size_t want = v.size() + extra;
        if (want <= v.capacity()) return true;
        // Leave a fixed slice of the largest block rather than a fraction of it. Halving was
        // the obvious guard and the wrong one: mid-update the largest block is only ~9 KB, so
        // "half" refused a 5 KB reserve that fits with room to spare, and the device turned a
        // crash into a refusal without turning it into a working update.
        static const size_t WS_ALLOC_HEADROOM = 3072;
        const size_t largest =
            heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
        if (want + WS_ALLOC_HEADROOM > largest) {
            Serial.printf("[WS] refusing a %u-byte frame: largest free block is %u\n",
                          (unsigned)want, (unsigned)largest);
            return false;
        }
        v.reserve(want);
        return true;
    }

    // Parse buffered WS frames; dispatch each complete (FIN) data message. Client→server
    // frames are always masked; we unmask into `msg` and handle continuation/ping/close.
    static void parseFrames() {
        size_t pos = 0;
        while (rx.size() - pos >= 2) {
            uint8_t b0 = rx[pos], b1 = rx[pos + 1];
            bool fin = b0 & 0x80; uint8_t op = b0 & 0x0F; bool masked = b1 & 0x80;
            uint64_t len = b1 & 0x7F; size_t hp = pos + 2;
            if (len == 126) { if (rx.size() - pos < 4) break; len = ((uint64_t)rx[hp] << 8) | rx[hp+1]; hp += 2; }
            else if (len == 127) { if (rx.size() - pos < 10) break; len = 0; for (int i = 0; i < 8; i++) len = (len << 8) | rx[hp+i]; hp += 8; }
            uint8_t mask[4] = {0,0,0,0};
            if (masked) { if (rx.size() < hp + 4) break; for (int i = 0; i < 4; i++) mask[i] = rx[hp+i]; hp += 4; }
            if (len > MAX_FRAME) { client.stop(); releaseWsBuffers(); return; }
            if (rx.size() - hp < len) break; // wait for full payload
            if (op == 0x8) { client.stop(); return; } // close
            if (op == 0x9) { // ping → pong (echo payload, unmasked)
                // RFC 6455: a control frame's payload is at most 125 bytes. Enforcing it keeps
                // this path off the heap entirely instead of trusting a length off the wire.
                if (len > 125) { client.stop(); releaseWsBuffers(); return; }
                uint8_t p[125];
                for (uint64_t i = 0; i < len; i++) p[i] = masked ? (rx[hp+i]^mask[i&3]) : rx[hp+i];
                uint8_t ph[2] = { 0x8A, (uint8_t)len }; client.write(ph, 2); if (len) client.write(p, (size_t)len);
            } else if (op == 0x0 || op == 0x1 || op == 0x2) { // continuation / text / binary
                // A whole message in a single frame is not a special case, it is every message
                // the app sends. Reassembling it into `msg` allocated a second full-size copy
                // of a frame we already hold — and on a memory-tight device that second copy
                // is the one that fails. Unmask in place and dispatch straight out of `rx`.
                // Safe because these bytes are consumed either way: the frame is erased from
                // `rx` at the bottom of this loop, and nothing a handler does appends to `rx`
                // (reads from the socket happen in tick(), before parseFrames runs).
                if (fin && op != 0x0 && msg.empty()) {
                    if (masked) for (uint64_t i = 0; i < len; i++) rx[hp+i] ^= mask[i&3];
                    if (len >= 2) dispatch(rx[hp], rx[hp+1], rx.data()+hp+2, (uint32_t)(len-2));
                } else {
                    // Genuinely fragmented: reassemble, as before.
                    if (!ensureRoom(msg, (size_t)len)) { client.stop(); releaseWsBuffers(); return; }
                    for (uint64_t i = 0; i < len; i++) msg.push_back(masked ? (rx[hp+i]^mask[i&3]) : rx[hp+i]);
                    if (fin) { if (msg.size() >= 2) dispatch(msg[0], msg[1], msg.data()+2, (uint32_t)(msg.size()-2)); msg.clear(); }
                }
            }
            pos = hp + len;
        }
        if (pos > 0) rx.erase(rx.begin(), rx.begin() + pos);
    }

    // ---- Bringing the link up, without holding up the lights ----------------------------
    //
    // Joining a network takes anything from one second to the whole 15 s timeout, and it
    // used to happen inside setup(): a WiFi-mode device sat on a frozen frame (or the end of
    // its R/G/B test) until the router answered or gave up. Now setup() only STARTS the join
    // and loop() finishes it — the saved pattern is rendering the whole time.
    //
    // Exactly one transport still serves per boot. While the join is pending neither is up;
    // when it resolves we either serve over WiFi, or (FB_AP) over our own access point, or
    // (FB_BLE) start Bluetooth so the user can always get back in and fix the credentials.
    //
    // A FB_BLE fallback is not the end of it. The router may simply have been slower to boot
    // than we were (a power cut takes both down at once), so while nobody is using Bluetooth
    // we keep probing for the network in the background. The probe runs the WiFi driver next
    // to BLE — the radio is time-shared, nothing is torn down — and only if it actually
    // associates do we reboot, straight into WiFi. A probe that fails costs nothing visible.
    enum class Phase : uint8_t { Off, Joining, Serving, BleFallback, Probing };
    static Phase phase = Phase::Off;
    static uint32_t phaseStartMs = 0;
    static uint32_t nextProbeMs = 0;
    static uint8_t probeCount = 0;
    static uint32_t bleQuietSinceMs = 0;  // last time a BLE client was connected (or boot)
    static const uint32_t JOIN_TIMEOUT_MS = 15000;
    static const uint32_t PROBE_TIMEOUT_MS = 15000;
    // Nobody on Bluetooth for this long before a probe: someone mid-reconnect, or reading the
    // device info right after a disconnect, shouldn't find the radio busy with WiFi.
    static const uint32_t PROBE_BLE_QUIET_MS = 60000;
    // The WiFi driver's buffers come out of the same heap the renderer and NimBLE live in.
    // Not worth an allocation failure in the middle of a pattern: skip the probe instead.
    static const uint32_t PROBE_MIN_FREE_HEAP = 60 * 1024;
    // Backoff between probes: quick at first (the router is probably still booting), then
    // settling at every 10 minutes for a device whose network is simply gone.
    static uint32_t probeDelayMs(uint8_t n) {
        static const uint32_t steps[] = { 30000, 60000, 120000, 300000 };
        return n < sizeof(steps) / sizeof(steps[0]) ? steps[n] : 600000;
    }

    // True while the transport for this boot is still being decided (the STA join is in
    // flight). setup() defers starting BLE and validating an OTA image until it isn't.
    inline bool pending() { return phase == Phase::Joining; }

    static bool startAp() {
        String ap = deviceName.length() ? deviceName : String("ChromaBay");
        Serial.printf("[WiFi] SoftAP '%s' (join it, then reach 192.168.4.1:%d)\n", ap.c_str(), CHROMABAY_TCP_PORT);
        WiFi.mode(WIFI_AP);
        return WiFi.softAP(ap.c_str()); // open network
    }

    // Start the WebSocket server + mDNS on whichever interface is up (STA or SoftAP).
    static void startServer() {
        server.begin();
        server.setNoDelay(true);
        // Network strips can send from here on (they stay silent on a Bluetooth boot).
        NetOut::linkUp() = true;
        NetOut::startResolver();
        // mDNS: advertise _chromabay._tcp so the app can discover us without a fixed IP,
        // and resolve <host>.local. Sanitize the name to a valid DNS label (lowercase,
        // [a-z0-9-], no leading/trailing hyphen) so e.g. "ChromaBay ED30" → chromabay-ed30.local.
        String host;
        for (size_t i = 0; i < deviceName.length(); i++) {
            char c = deviceName[i];
            if (c >= 'A' && c <= 'Z') c = c - 'A' + 'a';
            if ((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) host += c;
            else if (c == ' ' || c == '_' || c == '-') { if (host.length() && host[host.length()-1] != '-') host += '-'; }
        }
        while (host.length() && host[host.length()-1] == '-') host.remove(host.length()-1);
        if (host.length() == 0) host = "chromabay";
        if (MDNS.begin(host.c_str())) {
            // The service and its whole TXT record in one call, so the first announcement is
            // complete. Adding the service bare (MDNS.addService) and its TXT items one by one
            // announces an empty record first, and the App Store iOS app crashes on an empty
            // record just as on a bare key (see setTxt). Empty values are left out here too.
            // For other devices' Find, leds is how many LEDs this one drives (wired and network).
            uint32_t leds = 0;
            for (size_t i = 0; i < ledMgr.getNumStrips(); i++) { auto* st = ledMgr.getStrip(i); if (st) leds += st->getLength(); }
            String ledsText(leds), idHex = deviceIdHex();
            GroupTxt group; // Play together: grp/role/lead, kept current by groupTxt() as the group changes
            const char* pairs[][2] = {
                {"name", deviceName.c_str()}, {"chip", chipModelName()}, {"leds", ledsText.c_str()},
                {"id", idHex.c_str()}, {"grp", group.grp}, {"role", group.role}, {"lead", group.lead},
            };
            mdns_txt_item_t txt[sizeof(pairs) / sizeof(pairs[0])];
            size_t n = 0;
            for (auto& p : pairs) if (p[1] && *p[1]) txt[n++] = mdns_txt_item_t{p[0], p[1]};
            if (mdns_service_add(NULL, "_chromabay", "_tcp", CHROMABAY_TCP_PORT, txt, n) != ESP_OK)
                Serial.println("[WiFi] mDNS: couldn't add the _chromabay._tcp service");
            Serial.printf("[WiFi] mDNS: %s.local  service _chromabay._tcp:%d\n", host.c_str(), CHROMABAY_TCP_PORT);
        }
    }

    // Why the last attempt failed (a wifi_err_reason_t), for the log: "no such network" and
    // "wrong password" need different fixes. Written from the WiFi event task.
    static volatile uint8_t failReason = 0;
    static const char* failText() {
        return failReason ? WiFi.disconnectReasonName((wifi_err_reason_t)failReason) : "no answer";
    }
    static void onDisconnected(WiFiEvent_t, WiFiEventInfo_t info) {
        const uint8_t r = info.wifi_sta_disconnected.reason;
        if (r == WIFI_REASON_ASSOC_LEAVE) return;  // our own disconnect()
        failReason = r;
        Serial.printf("[WiFi] attempt failed: %s (%u)\n", failText(), r);
    }

    // Some tiny boards (ESP32-S3 / C3 "super mini") have an antenna that distorts at full power:
    // they hear the router fine, but it can't make out their answer, and the attempt dies in the
    // handshake as if the password were wrong. The same attempt at 8.5 dBm gets through. So a
    // failed handshake is retried once at low power. Low power costs range, though (this board on
    // the weakest of three access points lost up to a third of its packets, and none at full power), so
    // it only gets us in: once joined, choosePower() measures both and keeps the better one.
    static bool lowPower = false;
    static void applyPower() { WiFi.setTxPower(lowPower ? WIFI_POWER_8_5dBm : WIFI_POWER_19_5dBm); }
    static void retryAtLowPower() {
        const uint8_t r = failReason;
        if (lowPower || r == 0 || r == WIFI_REASON_NO_AP_FOUND) return;
        lowPower = true;
        Serial.println("[WiFi] trying again at low transmit power");
        WiFi.disconnect();
        WiFi.setTxPower(WIFI_POWER_8_5dBm);
        WiFi.begin(gSettings.wifiSsid.c_str(), gSettings.wifiPass.c_str());
        phaseStartMs = millis();
    }

    static void startJoin() {
        static bool hooked = false;
        if (!hooked) { hooked = true; WiFi.onEvent(onDisconnected, ARDUINO_EVENT_WIFI_STA_DISCONNECTED); }
        failReason = 0;
        Serial.printf("[WiFi] connecting to '%s' (in the background) ...\n", gSettings.wifiSsid.c_str());
        WiFi.mode(WIFI_STA);
        WiFi.setSleep(false); // lower latency / fewer stalls for the control link
        // With several access points on one name (a mesh), join the strongest. The default takes
        // the first to answer, which can be the farthest. Costs about 2 s: every channel is heard.
        WiFi.setScanMethod(WIFI_ALL_CHANNEL_SCAN);
        WiFi.setSortMethod(WIFI_CONNECT_AP_BY_SIGNAL);
        if (lowPower) WiFi.setTxPower(WIFI_POWER_8_5dBm);  // the driver forgets it when it's off
        WiFi.begin(gSettings.wifiSsid.c_str(), gSettings.wifiPass.c_str());
        phaseStartMs = millis();
    }

    // Called from setup() in WiFi mode. Returns immediately:
    //   true  → serving over WiFi already (SoftAP needs no waiting)
    //   false → either joining (pending() is true; loop() finishes it via service()) or
    //           nothing to join and no AP wanted, in which case the caller starts BLE now.
    static bool begin() {
        if (gSettings.wifiSsid.length() == 0) {
            // No SSID: only useful as an AP (else fall back to BLE so the user can provision).
            if (gSettings.wifiFallback == DeviceSettings::FB_AP && startAp()) {
                startServer();
                phase = Phase::Serving;
                return true;
            }
            Serial.println("[WiFi] no SSID set → BLE fallback");
            phase = Phase::Off;  // nothing to probe for either
            return false;
        }
        startJoin();
        phase = Phase::Joining;
        return false;
    }

    // ---- Keeping the link good while serving ---------------------------------------------
    static uint32_t downSinceMs = 0;      // no link since (0 = up)
    static uint16_t drops = 0;            // times the link was lost this boot
    static uint32_t choiceDueMs = 0;      // when choosePower() starts its next round
    static uint8_t choiceRun = 0;         // pings of this comparison so far, CHOICE_RUNS in all
    static uint8_t choiceGot[2] = {0, 0}; // answers at full, at low power
    static esp_ping_handle_t pinger = nullptr;
    static volatile bool pingDone = false;
    static const uint8_t CHOICE_RUNS = 6, CHOICE_PINGS = 10;
    static const uint32_t CHOICE_AGAIN_MS = 10 * 60 * 1000;

    static bool ownAp() { return WiFi.getMode() == WIFI_AP; }

    static void stopPinger() {
        if (!pinger) return;
        esp_ping_stop(pinger);
        esp_ping_delete_session(pinger);
        pinger = nullptr;
    }
    // Only after a join that needed low power: ping the router at both levels, turn about, and
    // keep the one that gets more answers. A tie goes to full power, for its range. No answers at
    // all (a router that ignores pings) says nothing, so what got us in stays.
    static void choosePower() {
        if (pinger) {
            if (!pingDone) return;
            uint32_t got = 0;
            esp_ping_get_profile(pinger, ESP_PING_PROF_REPLY, &got, sizeof(got));
            stopPinger();
            choiceGot[choiceRun % 2 ? 0 : 1] += (uint8_t)got;
            if (++choiceRun == CHOICE_RUNS) {
                const uint8_t full = choiceGot[0], low = choiceGot[1];
                lowPower = low > full || full == 0;
                applyPower();
                choiceRun = choiceGot[0] = choiceGot[1] = 0;
                choiceDueMs = lowPower ? millis() + CHOICE_AGAIN_MS : 0;
                Serial.printf("[WiFi] router answered %u/%u at full power, %u/%u at low: %s\n", full,
                              CHOICE_RUNS / 2 * CHOICE_PINGS, low, CHOICE_RUNS / 2 * CHOICE_PINGS, lowPower ? "low" : "full");
                DiagLog::note("wifi power: %s (full %u, low %u)", lowPower ? "low" : "full", full, low);
                return;
            }
        } else if (!choiceDueMs || (int32_t)(millis() - choiceDueMs) < 0 || ota_in_progress || ota_finalizing) {
            return;
        }
        WiFi.setTxPower(choiceRun % 2 ? WIFI_POWER_19_5dBm : WIFI_POWER_8_5dBm);
        esp_ping_config_t c = ESP_PING_DEFAULT_CONFIG();
        c.count = CHOICE_PINGS; c.interval_ms = 50; c.timeout_ms = 300; c.data_size = 1000;
        c.target_addr = IPADDR4_INIT((uint32_t)WiFi.gatewayIP());
        esp_ping_callbacks_t cb = {};
        cb.on_ping_end = [](esp_ping_handle_t, void*) { pingDone = true; };
        pingDone = false;
        if (esp_ping_new_session(&c, &cb, &pinger) != ESP_OK || esp_ping_start(pinger) != ESP_OK) {
            stopPinger();
            applyPower();
            choiceRun = choiceGot[0] = choiceGot[1] = 0;
            choiceDueMs = millis() + CHOICE_AGAIN_MS;
        }
    }

    static void watchLink() {
        if (ownAp()) return;
        const uint32_t now = millis();
        if (WiFi.status() == WL_CONNECTED) {
            if (downSinceMs) {
                downSinceMs = 0;
                Serial.printf("[WiFi] back (%d dBm)\n", (int)WiFi.RSSI());
                DiagLog::note("wifi back %ddBm", (int)WiFi.RSSI());
                choiceDueMs = lowPower ? now + 10000 : 0;
            }
            choosePower();
            return;
        }
        if (!downSinceMs) {
            downSinceMs = now ? now : 1;
            drops++;
            stopPinger();
            choiceRun = choiceGot[0] = choiceGot[1] = 0;
            DiagLog::note("wifi lost: %.24s", failText());
            phaseStartMs = now;
        }
        // The WiFi library retries by itself, but gives up after some failures (a "wrong
        // password", say, that was really a garbled handshake). Start over, at the other power.
        if (now - phaseStartMs >= JOIN_TIMEOUT_MS) {
            lowPower = !lowPower;
            WiFi.disconnect();
            startJoin();
            applyPower();
        }
    }

    // For the problem report.
    static String linkText() {
        if (ownAp()) return "own network";
        wifi_ap_record_t ap = {};
        char b[80];
        if (esp_wifi_sta_get_ap_info(&ap) != ESP_OK) snprintf(b, sizeof(b), "down, %u drops", drops);
        else snprintf(b, sizeof(b), "%d dBm, ch %u, ap ..%02x%02x, tx %d dBm, %u drops", ap.rssi, ap.primary,
                      ap.bssid[4], ap.bssid[5], (int)WiFi.getTxPower() / 4, drops);
        return b;
    }

    static void onJoined() {
        choiceDueMs = lowPower ? millis() + 10000 : 0;
        Serial.printf("[WiFi] connected: %s (%d dBm)\n", WiFi.localIP().toString().c_str(), (int)WiFi.RSSI());
        // The SSID is broadcast anyway; the password is never logged, here or anywhere.
        SentryReporting::logInfo("wifi: '%s' %ddBm, %ums", gSettings.wifiSsid.c_str(),
                                 (int)WiFi.RSSI(), (unsigned)(millis() - phaseStartMs));
        // Start SNTP so the device learns the time on its own (no app needed) — this
        // is what lets a WiFi-only device run the on/off schedule after a power loss.
        // UTC (offset 0); we apply the timezone offset ourselves for the schedule.
        // configTime() minus its setTimeZone(): the clock stays UTC, and skipping the TZ string
        // parse (tzset → siscanf) keeps newlib's scanf engine out of the firmware.
        if (sntp_enabled()) sntp_stop();
        sntp_setoperatingmode(SNTP_OPMODE_POLL);
        sntp_setservername(0, (char*)"pool.ntp.org");
        sntp_setservername(1, (char*)"time.nist.gov");
        sntp_setservername(2, (char*)"time.google.com");
        sntp_init();
        startServer();
    }

    static void scheduleProbe() {
        nextProbeMs = millis() + probeDelayMs(probeCount);
        if (probeCount < 255) probeCount++;
    }

    static void stopProbe(const char *why) {
        WiFi.disconnect(true);
        WiFi.mode(WIFI_OFF);  // also frees the driver's buffers
        Serial.printf("[WiFi] background probe: %s; next in %us\n", why,
                      (unsigned)(probeDelayMs(probeCount) / 1000));
        phase = Phase::BleFallback;
        scheduleProbe();
    }

    // Poll from loop(), every pass. Resolves a pending join and runs the background probe.
    // `bleClient` is whether a Bluetooth client is connected right now. Returns:
    //   +1 → the join just succeeded: the caller switches this boot to WiFi
    //   -1 → the join just failed into BLE: the caller starts BLE now
    //    0 → nothing to do (including AP fallback, which this handles itself — see below)
    static int service(bool bleClient) {
        const uint32_t now = millis();
        switch (phase) {
        case Phase::Joining:
            if (WiFi.status() == WL_CONNECTED) {
                onJoined();
                phase = Phase::Serving;
                return +1;
            }
            retryAtLowPower();
            if (millis() - phaseStartMs < JOIN_TIMEOUT_MS) return 0;
            if (gSettings.wifiFallback == DeviceSettings::FB_AP) {
                Serial.println("[WiFi] STA failed → SoftAP");
                SentryReporting::logWarn("wifi: '%s' failed (%s) → SoftAP",
                                         gSettings.wifiSsid.c_str(), failText());
                WiFi.disconnect(true);
                if (startAp()) { startServer(); phase = Phase::Serving; return +1; }
                // Couldn't even start an AP: Bluetooth is the only way left in.
            } else {
                Serial.println("[WiFi] STA failed → BLE this boot (will keep retrying while idle)");
                SentryReporting::logWarn("wifi: '%s' failed (%s) → BLE this boot",
                                         gSettings.wifiSsid.c_str(), failText());
            }
            WiFi.disconnect(true);
            WiFi.mode(WIFI_OFF);
            phase = Phase::BleFallback;
            bleQuietSinceMs = now;
            probeCount = 0;
            scheduleProbe();
            return -1;

        case Phase::BleFallback:
            if (bleClient || ota_in_progress || ota_finalizing) { bleQuietSinceMs = now; return 0; }
            if ((int32_t)(now - nextProbeMs) < 0 || now - bleQuietSinceMs < PROBE_BLE_QUIET_MS) return 0;
            if (ESP.getFreeHeap() < PROBE_MIN_FREE_HEAP) {
                Serial.printf("[WiFi] background probe skipped: %u B free\n", (unsigned)ESP.getFreeHeap());
                scheduleProbe();
                return 0;
            }
            startJoin();
            phase = Phase::Probing;
            return 0;

        case Phase::Probing:
            // Someone came in over Bluetooth: they win the radio. Give it back immediately.
            if (bleClient || ota_in_progress || ota_finalizing) { bleQuietSinceMs = now; stopProbe("BLE client connected"); return 0; }
            if (WiFi.status() == WL_CONNECTED) {
                // Rebooting is the clean way across: this boot's BLE stack, its buffers and
                // everything attached to them go away at once, and the next boot joins the
                // network it now knows is there in a second or two (without blocking the
                // lights while it does).
                Serial.printf("[WiFi] background probe joined '%s' → rebooting into WiFi\n",
                              gSettings.wifiSsid.c_str());
                SentryReporting::logInfo("wifi: '%s' back after %u probe(s) → rebooting into WiFi",
                                         gSettings.wifiSsid.c_str(), (unsigned)probeCount);
                DiagLog::note("wifi back, reboot");
                delay(100);
                ESP.restart();
            }
            retryAtLowPower();
            if (millis() - phaseStartMs >= PROBE_TIMEOUT_MS) stopProbe(failText());
            return 0;

        case Phase::Serving:
            watchLink();
            return 0;

        default:
            return 0;
        }
    }

    // Poll from loop(): accept one client, buffer inbound bytes, then run the WS handshake
    // (once) and dispatch any complete frames.
    static void tick() {
        if (server.hasClient()) {
            WiFiClient nc = server.available();
            if (nc) {
                if (client && client.connected()) { nc.stop(); } // one client at a time
                else { client = nc; client.setNoDelay(true); releaseWsBuffers(); wsReady = false;
                       SentryReporting::setWifiConnected(false);  // not until the handshake
                       Serial.printf("[WS] TCP client %s\n", client.remoteIP().toString().c_str()); }
            }
        }
        if (!client || !client.connected()) {
            if (deviceConnected && gWifiMode) { deviceConnected = false; wsReady = false; }
            abortOtaForLostLink("Wi-Fi client disconnected");
            releaseWsBuffers();
            SentryReporting::setWifiConnected(false);
            return;
        }
        int av = client.available();
        while (av > 0) {
            uint8_t b[512]; int n = client.read(b, sizeof(b));
            if (n <= 0) break;
            if (!ensureRoom(rx, (size_t)n)) { client.stop(); releaseWsBuffers(); return; }
            rx.insert(rx.end(), b, b + n);
            if (rx.size() > MAX_FRAME + 64) {
                client.stop(); releaseWsBuffers();
                abortOtaForLostLink("Wi-Fi frame overrun");
                return;
            }
            av = client.available();
        }
        if (!wsReady) doHandshake();
        if (wsReady) parseFrames();
    }
} // namespace WifiLink
static String wifiLinkText() { return WifiLink::linkText(); }

// ---- Art-Net / sACN / DDP realtime pixel streaming --------------------------------------
// Listens for DMX-over-Ethernet (Art-Net, sACN) and DDP, driving pixels directly: it takes
// over from the pattern renderer while packets arrive and reverts after gSettings.rtTimeoutSec
// of silence. Opt-in (rtProto != RT_OFF) and WiFi-only, so it's completely inert by default.
// Play together (defined below): while following a leader this device takes the leader's
// DDP stream, whatever the user's streaming setting, in physical pixel order.
static bool groupFollowing();
static uint32_t groupLeaderIp();
static const uint32_t GROUP_STREAM_TIMEOUT_MS = 2000; // a follower plays its own pattern after this

namespace RtStream {
    static WiFiUDP artnet, sacn, ddp;
    static bool started = false;
    // What the open sockets were opened for. Settings that change which ports we listen on
    // (or which sACN groups we joined) take effect live, without a reboot, so tick() compares
    // these against the current settings and reopens when they drift.
    static uint8_t startedProto = DeviceSettings::RT_OFF;
    static uint16_t startedUni = 0;
    // DDP carries up to 1440 data bytes per packet (480 RGB pixels) vs. one 512-channel DMX
    // universe for the others, so the shared buffer is sized for the largest of the three.
    static uint8_t buf[1500];
    static const uint32_t PX_PER_UNIVERSE = 170; // 512 DMX channels / 3 (RGB)
    static const uint16_t DDP_PORT = 4048;

    // sACN multicast group for a 1-based universe: 239.255.<hi>.<lo>.
    static IPAddress sacnGroup(uint16_t universe) { return IPAddress(239, 255, (universe >> 8) & 0xFF, universe & 0xFF); }

    // sACN has no universe 0, so a start universe of 0 means "from sACN universe 1" — the same
    // window begin() joins. Art-Net universes are 0-based and use rtUniverse as-is.
    static uint16_t sacnFirstUniverse() { return gSettings.rtUniverse == 0 ? 1 : gSettings.rtUniverse; }

    // What to listen for: the user's protocols, plus DDP while following a group leader.
    static uint8_t wantProto() { return gSettings.rtProto | (groupFollowing() ? DeviceSettings::RT_DDP : 0); }
    // Stream into the custom layout only on the user's say-so, never from a group leader
    // (which sends every strip in physical order, the way it renders them).
    static bool layoutMode() { return gSettings.rtLayout && !groupFollowing(); }

    static void begin() {
        uint8_t proto = wantProto();
        if (proto & DeviceSettings::RT_ARTNET) artnet.begin(6454);
        if (proto & DeviceSettings::RT_SACN) {
            // Join a small window of universes starting at rtUniverse so multi-universe rigs work.
            uint16_t u0 = sacnFirstUniverse();
            for (uint16_t u = u0; u < u0 + 8; u++) sacn.beginMulticast(sacnGroup(u), 5568);
        }
        if (proto & DeviceSettings::RT_DDP) ddp.begin(DDP_PORT);
        started = true;
        startedProto = proto;
        startedUni = gSettings.rtUniverse;
        Serial.printf("[RtStream] started proto=%u universe=%u timeout=%us layout=%u\n",
                      proto, gSettings.rtUniverse, gSettings.rtTimeoutSec, gSettings.rtLayout);
    }

    // Write one streamed pixel (global index across strips) to the strips, honoring
    // physical-vs-layout mode.
    static inline void paintGlobalPixel(uint32_t g, uint8_t r, uint8_t gc, uint8_t b) {
        for (size_t s = 0; s < ledMgr.getNumStrips(); s++) {
            LedConfig::LedBus* strip = ledMgr.getStrip((uint8_t)s);
            if (!strip) continue;
            bool useLayout = layoutMode() && strip->hasLayout();
            uint32_t span = useLayout ? (uint32_t)strip->layoutWidth() * strip->layoutHeight() : strip->getLength();
            if (g < span) {
                int phys = useLayout ? strip->layoutLedAt(g) : (int)g;
                if (phys >= 0) ledMgr.setPixelColor((uint8_t)s, (uint16_t)phys, CRGB(r, gc, b));
                return;
            }
            g -= span;
        }
    }

    // ---- Whole frames ----------------------------------------------------------------
    // A frame usually spans several packets (DDP carries 480 RGB pixels, a DMX universe 170).
    // Painting each packet straight onto the strips showed torn frames: show() ran after
    // whatever packets one loop pass had drained, so a frame split across two passes went out
    // half old, half new. And a dithering strip transmits its target between frames on its
    // own (ditherTick), so even holding back show() would not hide a half-written frame.
    //
    // So packets land in a STAGING frame (RGB per global pixel, plus a bit per pixel that
    // arrived) and are committed to the strips in one go:
    //  - at a frame marker, when the sender uses them: the DDP PUSH flag, an ArtSync, an sACN
    //    sync packet. A sender that has sent a marker in the last SYNC_MODE_MS is in "sync
    //    mode" and its data waits for the next marker (the Art-Net 4 rule; xLights, WLED and
    //    Falcon set PUSH on the last packet of each DDP frame);
    //  - otherwise at the end of the loop pass that drained the packets, as before;
    //  - and a held frame whose marker never comes is shown after HOLD_MAX_MS anyway, so a
    //    lost sync packet costs a short delay, not a frozen frame.
    //
    // The staging frame lives in the pattern renderer's lanes. Streaming pauses the pattern,
    // lanes hold nothing between frames (operators keep their own state), and four full-canvas
    // lanes almost always cover every strip's pixels. Only when they don't (many strips, or the
    // renderer's buffers are released for an OTA) does it take memory of its own.
    static const uint32_t SYNC_MODE_MS = 4000;
    static const uint32_t HOLD_MAX_MS  = 500;
    static std::vector<CRGB> ownStage;   // used only when the lanes can't hold the frame
    static std::vector<uint8_t> touched; // 1 bit per global pixel: written since the last commit
    static uint32_t stageSpan = 0;       // pixels the staging frame covers; 0 = paint directly
    static uint32_t stageLanePx = 0;     // pixels per lane when staging on lanes, else 0
    static uint32_t stagedLo = UINT32_MAX, stagedHi = 0; // touched range, [lo, hi)
    static uint32_t stageHeldSinceMs = 0;
    static uint32_t ddpMarkMs = 0, artMarkMs = 0, sacnMarkMs = 0; // last frame marker per protocol (0 = never)

    static inline bool inSyncMode(uint32_t markMs) { return markMs && (millis() - markMs) < SYNC_MODE_MS; }

    // Pixels across every strip, in streaming order (the same walk as paintGlobalPixel).
    static uint32_t globalSpan() {
        uint32_t n = 0;
        for (size_t s = 0; s < ledMgr.getNumStrips(); s++) {
            LedConfig::LedBus* strip = ledMgr.getStrip((uint8_t)s);
            if (!strip) continue;
            n += (layoutMode() && strip->hasLayout()) ? (uint32_t)strip->layoutWidth() * strip->layoutHeight()
                                                             : strip->getLength();
        }
        return n;
    }

    static inline void dropStaged() {
        if (stagedLo != UINT32_MAX && !touched.empty())
            memset(touched.data() + (stagedLo >> 3), 0, ((stagedHi - 1) >> 3) - (stagedLo >> 3) + 1);
        stagedLo = UINT32_MAX; stagedHi = 0;
    }

    // Point the staging frame at the lanes, or at its own memory, for the strips as configured
    // now. Leaves stageSpan 0 (paint directly, torn or not) when neither can be had.
    static void ensureStage() {
        uint32_t n = globalSpan();
        uint32_t lanePx = patternRenderer ? patternRenderer->lanePixels() : 0;
        bool lanesFit = lanePx > 0 && (uint64_t)lanePx * PatternRendererBase::laneCount() >= n;
        if (n == stageSpan && (lanesFit ? lanePx == stageLanePx : (stageLanePx == 0 && ownStage.size() == n))) return;
        dropStaged();
        stageSpan = 0; stageLanePx = 0;
        ownStage.clear(); ownStage.shrink_to_fit();
        if (n == 0) { touched.clear(); touched.shrink_to_fit(); return; }
        if (lanesFit) {
            stageLanePx = lanePx;
        } else {
            if (ESP.getMaxAllocHeap() < n * 3 + n / 8 + 16384) { touched.clear(); return; } // keep headroom
            ownStage.assign(n, CRGB::Black);
        }
        touched.assign((n + 7) / 8, 0);
        stageSpan = n;
    }

    static inline CRGB* stagedPixel(uint32_t g) {
        if (stageLanePx) {
            CRGB* lane = patternRenderer->borrowLane((int)(g / stageLanePx));
            return lane ? &lane[g % stageLanePx] : nullptr;
        }
        return &ownStage[g];
    }

    static inline void setGlobalPixel(uint32_t g, uint8_t r, uint8_t gc, uint8_t b) {
        if (stageSpan == 0) { paintGlobalPixel(g, r, gc, b); return; }
        if (g >= stageSpan) return;
        CRGB* q = stagedPixel(g);
        if (!q) return;
        *q = CRGB(r, gc, b);
        if (stagedLo == UINT32_MAX) stageHeldSinceMs = millis();
        touched[g >> 3] |= (uint8_t)(1u << (g & 7));
        if (g < stagedLo) stagedLo = g;
        if (g + 1 > stagedHi) stagedHi = g + 1;
    }

    static inline bool hasStaged() { return stagedLo != UINT32_MAX; }

    // Copy the staged pixels to the strips and show them. Returns whether it showed anything.
    static bool commit() {
        if (!hasStaged()) return false;
        for (uint32_t g = stagedLo; g < stagedHi; g++) {
            if (!(touched[g >> 3] & (1u << (g & 7)))) continue;
            const CRGB* q = stagedPixel(g);
            if (q) paintGlobalPixel(g, q->r, q->g, q->b);
        }
        dropStaged();
        ledMgr.show();
        return true;
    }

    // `first` is the universe that lands on pixel 0.
    static void applyDmx(uint16_t universe, uint16_t first, const uint8_t* dmx, uint16_t len) {
        if (universe < first) return;
        uint32_t base = (uint32_t)(universe - first) * PX_PER_UNIVERSE;
        uint16_t px = len / 3;
        for (uint16_t p = 0; p < px; p++) setGlobalPixel(base + p, dmx[p*3], dmx[p*3+1], dmx[p*3+2]);
    }

    // DDP (3waylabs Distributed Display Protocol), the transport xLights/WLED/Falcon speak on
    // UDP 4048. Unlike DMX there are no universes: each packet carries a byte offset into one
    // flat pixel array, which is exactly how setGlobalPixel() already indexes the strips.
    //
    // Header (10 bytes, 14 with a timecode):
    //   0  flags   VVxT SRQP  — VV=01 is version 1, T=timecode present, S=storage,
    //                            R=reply, Q=query, P=push
    //   1  sequence number (0 = unused)
    //   2  data type  CRTT TSSS — C=custom, TTT=1 RGB / 3 RGBW, SSS=pixel size
    //   3  source/destination id (1 = the default display output; 250+ are control channels)
    //   4-7 data offset in BYTES, big-endian
    //   8-9 data length in bytes, big-endian
    // Returns true if the packet painted pixels.
    static bool applyDdp(const uint8_t* p, int r) {
        if (r < 10) return false;
        uint8_t flags = p[0];
        if ((flags & 0xC0) != 0x40) return false;          // version 1 only
        if (flags & 0x0E) return false;                    // storage / reply / query: not pixel data
        // Control channels (JSON control 250, JSON config 251, DMX transit 254) aren't ours;
        // anything else — the default output 1, a custom id, or the 255 broadcast — we paint.
        if (p[3] >= 250 && p[3] != 255) return false;
        // Channels per pixel from the data-type byte. Standard types only: a custom type (C
        // set) has no defined layout, so treat it as plain RGB rather than guessing.
        uint8_t cpp = (!(p[2] & 0x80) && ((p[2] >> 3) & 0x07) == 3) ? 4 : 3;
        uint32_t off = ((uint32_t)p[4] << 24) | ((uint32_t)p[5] << 16) | ((uint32_t)p[6] << 8) | p[7];
        uint16_t len = ((uint16_t)p[8] << 8) | p[9];
        int hdr = (flags & 0x10) ? 14 : 10;                // timecode sits between header and data
        if (r <= hdr) return false;
        if (len > (uint16_t)(r - hdr)) len = r - hdr;
        const uint8_t* d = p + hdr;
        uint32_t first = off / cpp;                        // byte offset → pixel index
        uint16_t px = len / cpp;
        for (uint16_t i = 0; i < px; i++) {
            const uint8_t* q = d + (uint32_t)i * cpp;
            // A 4-channel source fed to an RGB strip: fold the white channel into all three
            // with saturation. RGBW strips re-derive their own white from the RGB we set.
            uint8_t w = cpp == 4 ? q[3] : 0;
            setGlobalPixel(first + i, qadd8(q[0], w), qadd8(q[1], w), qadd8(q[2], w));
        }
        return px > 0;
    }

    // Poll from loop() (WiFi mode). Lazily opens (and reopens) sockets so protocol/universe
    // changes take effect without a reboot. Stages any packets (see "Whole frames") and shows
    // each frame once it is complete.
    static void tick() {
        if (started && (wantProto() != startedProto || gSettings.rtUniverse != startedUni)) {
            artnet.stop(); sacn.stop(); ddp.stop();
            started = false;
            dropStaged();
            ddpMarkMs = artMarkMs = sacnMarkMs = 0;
        }
        if (wantProto() == DeviceSettings::RT_OFF) return;
        // The pattern renders into the lanes again once the stream has lapsed, so anything
        // still staged there is no longer ours. (A held frame commits long before that.)
        if (hasStaged() && stageLanePx && (int32_t)(millis() - gRealtimeUntilMs) >= 0) dropStaged();
        if (!started) begin();
        bool got = false;       // any pixel data arrived (keeps the stream alive)
        bool fromLeader = false; // ... from our Play together leader
        const bool following = groupFollowing();
        const uint32_t leaderIp = following ? groupLeaderIp() : 0;
        bool showAtEnd = false; // data from a sender not in sync mode: show after this pass
        bool shown = false;
        uint32_t now = millis();
        int n;
        // Only poll the sockets begin() opened: parsePacket() on one that was never begun fails
        // with EBADF and logs "could not receive data: 9" on every loop pass (seen in esp32sim
        // with Art-Net + DDP on and sACN off).
        while ((startedProto & DeviceSettings::RT_ARTNET) && (n = artnet.parsePacket()) > 0) {
            int r = artnet.read(buf, sizeof(buf));
            ensureStage(); // sized on the first packet, so an idle listener holds no frame
            if (r >= 10 && memcmp(buf, "Art-Net", 7) == 0) {
                uint16_t op = (uint16_t)buf[8] | ((uint16_t)buf[9] << 8);
                if (op == 0x5000 && r >= 18) { // OpDmx
                    uint16_t uni  = (uint16_t)buf[14] | ((uint16_t)buf[15] << 8);
                    uint16_t dlen = ((uint16_t)buf[16] << 8) | buf[17]; // big-endian
                    if (dlen > (uint16_t)(r - 18)) dlen = r - 18;
                    applyDmx(uni, gSettings.rtUniverse, buf + 18, dlen);
                    got = true;
                    if (!inSyncMode(artMarkMs)) showAtEnd = true;
                } else if (op == 0x2000) { // OpPoll: say who we are, so lighting software finds us
                    NetFind::sendArtPollReply(artnet, artnet.remoteIP(), deviceName, gSettings.rtUniverse);
                } else if (op == 0x2100) { // OpPollReply: an answer to our own Find
                    NetFind::onArtPollReply(buf, r);
                } else if (op == 0x5200) { // OpSync: the universes sent so far are one frame
                    artMarkMs = now ? now : 1;
                    shown |= commit();
                }
            }
        }
        while ((startedProto & DeviceSettings::RT_SACN) && (n = sacn.parsePacket()) > 0) {
            int r = sacn.read(buf, sizeof(buf));
            ensureStage();
            if (r < 22 || memcmp(buf + 4, "ASC-E1.17", 9) != 0) continue;
            uint32_t rootVec = ((uint32_t)buf[18] << 24) | ((uint32_t)buf[19] << 16) | ((uint32_t)buf[20] << 8) | buf[21];
            if (rootVec == 0x00000008) {
                // E1.31 extended: framing vector 1 at 40-43 is a synchronization packet.
                if (r >= 47 && buf[40] == 0 && buf[41] == 0 && buf[42] == 0 && buf[43] == 1) {
                    sacnMarkMs = now ? now : 1;
                    shown |= commit();
                }
                continue;
            }
            // E1.31 data: ACN PID at offset 4; sync address 109-110 (0 = the sender doesn't
            // sync this universe); universe at 113-114; DMP property count at 123-124
            // (includes the 1-byte DMX start code at 125); channel data at 126. Only start
            // code 0 is dimmer/pixel data; others (e.g. 0xDD per-address priority) are not.
            if (rootVec == 0x00000004 && r >= 126 && buf[125] == 0) {
                uint16_t syncAddr = ((uint16_t)buf[109] << 8) | buf[110];
                uint16_t uni  = ((uint16_t)buf[113] << 8) | buf[114];
                uint16_t pcnt = ((uint16_t)buf[123] << 8) | buf[124];
                uint16_t dlen = pcnt > 0 ? pcnt - 1 : 0;
                if (dlen > (uint16_t)(r - 126)) dlen = r - 126;
                applyDmx(uni, sacnFirstUniverse(), buf + 126, dlen);
                got = true;
                // Sync packets go to the sync universe's multicast group, which we may not
                // have joined, so wait for one only once one has actually arrived.
                if (syncAddr == 0 || !inSyncMode(sacnMarkMs)) showAtEnd = true;
            }
        }
        while ((startedProto & DeviceSettings::RT_DDP) && (n = ddp.parsePacket()) > 0) {
            int r = ddp.read(buf, sizeof(buf));
            if (r < 10) continue;
            // Following a leader: its stream only (anyone else's would fight it frame by frame).
            if (following) { if ((uint32_t)ddp.remoteIP() != leaderIp) continue; fromLeader = true; }
            ensureStage();
            bool painted = applyDdp(buf, r);
            got |= painted;
            // PUSH (flags bit 0) ends a frame: show it now, before this pass drains packets
            // that already belong to the next one. A packet can be PUSH alone, with no data.
            // Control channels (250-254) have their own PUSH semantics; not our frames.
            bool push = (buf[0] & 0xC0) == 0x40 && (buf[0] & 0x01) && !(buf[0] & 0x0E)
                        && (buf[3] < 250 || buf[3] == 255);
            if (push) {
                ddpMarkMs = now ? now : 1;
                shown |= commit();
                got = true;
            } else if (painted && !inSyncMode(ddpMarkMs)) {
                showAtEnd = true;
            }
        }
        if (showAtEnd) shown |= commit();
        // A marker that never came (lost packet, sender stopped mid-frame): don't hold forever.
        if (hasStaged() && (uint32_t)(millis() - stageHeldSinceMs) >= HOLD_MAX_MS) shown |= commit();
        // No staging frame (heap too tight): packets were painted straight onto the strips.
        if (got && stageSpan == 0) { ledMgr.show(); shown = true; }
        if (got || shown) {
            if ((int32_t)(millis() - gRealtimeUntilMs) >= 0) DiagLog::note("stream on");
            gRealtimeUntilMs = millis() + (fromLeader ? GROUP_STREAM_TIMEOUT_MS : (uint32_t)gSettings.rtTimeoutSec * 1000u);
            noteActivity();
        }
    }
} // namespace RtStream
#endif // CHROMABAY_WIFI

// ---- Layout document ----------------------------------------------------------------------
// What this device physically is: its strips' shapes and custom layouts, in strip order. A
// standard feature: the app's "Copy shape from target" reads it, and a Play together leader
// renders a follower's strips from it. Served on DOC_PORT:
//   GET /layout       JSON  {"v":1,"id":"<mac hex>","rev":N,"name":..,"strips":[{num,w,h,ort,
//                           "net":1?, "layout":{"w","h","map":<base64 of i16 LE>}}]}
//   GET /layout.mpk   the same as msgpack (map as bin), for peers, which have no JSON parser
// and over LAYOUT_GET (request 0xF8, the msgpack) on every boot, Bluetooth too: the app reads
// all of a device's layouts in one request instead of one per strip.
// Network strips are listed too (marked "net"): the leader renders them like any other strip
// and the follower relays their pixels on, and the follower's pixel offsets count them.
// Play together's own runtime strips are not part of this device and are left out.
namespace LayoutDoc {
    static const uint16_t DOC_PORT = 8081;
#if CHROMABAY_WIFI
    static WiFiServer server(DOC_PORT);
    static bool serverStarted = false;
#endif
    static uint32_t cachedKey = 0;
    static bool cacheValid = false;
    static String cachedJson;
    static std::vector<uint8_t> cachedMpk;
    static uint32_t cachedRev = 0;

    static uint64_t deviceId() { return ESP.getEfuseMac() & 0xFFFFFFFFFFFFULL; }
    static String idHex() { return deviceIdHex(); } // the same text as device info "id"

    static String b64(const uint8_t* d, size_t n) {
        size_t olen = 0;
        mbedtls_base64_encode(nullptr, 0, &olen, d, n);
        std::vector<unsigned char> out(olen + 1);
        if (mbedtls_base64_encode(out.data(), out.size(), &olen, d, n) != 0) return String();
        out[olen] = 0;
        return String((const char*)out.data());
    }

    static void rebuild() {
        // msgpack first; the revision is its hash, so it changes exactly when the shape does.
        mpack_writer_t w;
        char* buf = nullptr; size_t sz = 0;
        mpack_writer_init_growable(&w, &buf, &sz);
        size_t count = 0;
        for (size_t i = 0; i < ledMgr.getNumStrips(); i++) { auto* st = ledMgr.getStrip(i); if (st && !st->getConfig().netRuntime) count++; }
        mpack_start_map(&w, 3);
        mpack_write_cstr(&w, "v"); mpack_write_u8(&w, 1);
        mpack_write_cstr(&w, "id"); mpack_write_u64(&w, deviceId());
        mpack_write_cstr(&w, "strips"); mpack_start_array(&w, count);
        String js = "[";
        bool first = true;
        for (size_t i = 0; i < ledMgr.getNumStrips(); i++) {
            LedConfig::LedBus* st = ledMgr.getStrip(i);
            if (!st || st->getConfig().netRuntime) continue;
            const auto& c = st->getConfig();
            const bool lay = st->hasLayout();
            const bool net = c.isNetwork();
            mpack_start_map(&w, 4 + (lay ? 3 : 0) + (net ? 1 : 0));
            mpack_write_cstr(&w, "num"); mpack_write_u16(&w, c.numLeds);
            mpack_write_cstr(&w, "w"); mpack_write_u16(&w, c.width);
            mpack_write_cstr(&w, "h"); mpack_write_u16(&w, c.height);
            mpack_write_cstr(&w, "ort"); mpack_write_u8(&w, c.orientation);
            if (net) { mpack_write_cstr(&w, "net"); mpack_write_u8(&w, 1); }
            if (!first) js += ",";
            first = false;
            js += "{\"num\":" + String(c.numLeds) + ",\"w\":" + String(c.width) + ",\"h\":" + String(c.height) + ",\"ort\":" + String(c.orientation);
            if (net) js += ",\"net\":1";
            if (lay) {
                const uint16_t lw = st->layoutWidth(), lh = st->layoutHeight();
                const uint32_t cells = (uint32_t)lw * lh;
                std::vector<uint8_t> map(cells * 2);
                for (uint32_t k = 0; k < cells; k++) { int16_t v = (int16_t)st->layoutLedAt(k); map[k * 2] = v & 0xFF; map[k * 2 + 1] = (v >> 8) & 0xFF; }
                mpack_write_cstr(&w, "lw"); mpack_write_u16(&w, lw);
                mpack_write_cstr(&w, "lh"); mpack_write_u16(&w, lh);
                mpack_write_cstr(&w, "map"); mpack_write_bin(&w, (const char*)map.data(), map.size());
                js += ",\"layout\":{\"w\":" + String(lw) + ",\"h\":" + String(lh) + ",\"map\":\"" + b64(map.data(), map.size()) + "\"}";
            }
            js += "}";
            mpack_finish_map(&w);
        }
        js += "]";
        mpack_finish_array(&w);
        mpack_finish_map(&w);
        cachedMpk.clear();
        if (mpack_writer_destroy(&w) == mpack_ok && buf) cachedMpk.assign((uint8_t*)buf, (uint8_t*)buf + sz);
        if (buf) free(buf);
        uint32_t h = 2166136261u;
        for (uint8_t b : cachedMpk) { h ^= b; h *= 16777619u; }
        cachedRev = h ? h : 1;
        cachedJson = "{\"v\":1,\"id\":\"" + idHex() + "\",\"rev\":" + String(cachedRev) + ",\"name\":\"" + jsonEscape(deviceName.c_str()) + "\",\"strips\":" + js + "}";
    }

    // The document for the strips as configured now (rebuilt only when config or layouts change).
    static void refresh() {
        uint32_t key = ContentGen::get(ContentGen::CFG) * 2654435761u ^ ContentGen::get(ContentGen::LAY) ^ (uint32_t)ledMgr.getNumStrips();
        if (cacheValid && key == cachedKey) return;
        rebuild();
        cachedKey = key; cacheValid = true;
    }
    static uint32_t rev() { refresh(); return cachedRev; }
    static void invalidate() { cacheValid = false; }
    static const std::vector<uint8_t>& mpk() { refresh(); return cachedMpk; }

#if CHROMABAY_WIFI
    static void tick() {
        if (!serverStarted) { server.begin(); serverStarted = true; }
        WiFiClient c = server.available();
        if (!c) return;
        // One short request; a peer or the app fetching a few KB. Bounded wait for the line.
        String line;
        uint32_t t0 = millis();
        while (c.connected() && (uint32_t)(millis() - t0) < 300) {
            while (c.available()) { char ch = (char)c.read(); if (ch == '\n') goto have; if (ch != '\r' && line.length() < 128) line += ch; }
            delay(1);
        }
    have:
        refresh();
        bool mpk = line.startsWith("GET /layout.mpk");
        bool js = !mpk && line.startsWith("GET /layout");
        if (!mpk && !js) {
            c.print("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        } else {
            size_t len = mpk ? cachedMpk.size() : cachedJson.length();
            c.printf("HTTP/1.1 200 OK\r\nContent-Type: %s\r\nContent-Length: %u\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n",
                     mpk ? "application/msgpack" : "application/json", (unsigned)len);
            if (mpk) c.write(cachedMpk.data(), cachedMpk.size());
            else c.write((const uint8_t*)cachedJson.c_str(), cachedJson.length());
        }
        c.flush();
        c.stop();
    }
#endif
} // namespace LayoutDoc

static const std::vector<uint8_t>& layoutDocMpk() { return LayoutDoc::mpk(); }

#if CHROMABAY_WIFI

// ---- Play together (glue; the protocol and election are in play_together.h) --------------
namespace PlayTogether {
    struct StripDoc { uint16_t num = 0, w = 0, h = 0, lw = 0, lh = 0; uint8_t ort = 0; std::vector<int16_t> map; };
    struct FollowerDoc { uint64_t id = 0; uint32_t ip = 0; uint32_t rev = 0; String name; std::vector<StripDoc> strips; };
    static std::vector<FollowerDoc> docs;          // fetched layouts, by follower
    static uint32_t builtKey = 0;                  // what the runtime strips were last built for
    static bool haveRuntime = false;

    // One layout fetch at a time, on a worker task (HTTP blocks).
    static volatile bool fetchBusy = false, fetchDone = false;
    static uint64_t fetchId = 0; static uint32_t fetchIp = 0, fetchRev = 0;
    static FollowerDoc fetched; static bool fetchOk = false;
    static uint32_t lastFetchFailMs = 0;

    static bool parseDoc(const uint8_t* d, size_t n, FollowerDoc& out) {
        mpack_tree_t tree;
        mpack_tree_init_data(&tree, (const char*)d, n);
        mpack_tree_parse(&tree);
        mpack_node_t root = mpack_tree_root(&tree);
        bool ok = false;
        if (mpack_tree_error(&tree) == mpack_ok && mpack_node_type(root) == mpack_type_map) {
            mpack_node_t arr = mpack_node_map_cstr_optional(root, "strips");
            if (mpack_node_type(arr) == mpack_type_array) {
                size_t cnt = mpack_node_array_length(arr);
                for (size_t i = 0; i < cnt && i < 16; i++) {
                    mpack_node_t m = mpack_node_array_at(arr, i);
                    StripDoc sd;
                    sd.num = mpack_node_u16(mpack_node_map_cstr(m, "num"));
                    sd.w = mpack_node_u16(mpack_node_map_cstr(m, "w"));
                    sd.h = mpack_node_u16(mpack_node_map_cstr(m, "h"));
                    sd.ort = mpack_node_u8(mpack_node_map_cstr(m, "ort"));
                    mpack_node_t mp = mpack_node_map_cstr_optional(m, "map");
                    if (mpack_node_type(mp) == mpack_type_bin) {
                        sd.lw = mpack_node_u16(mpack_node_map_cstr(m, "lw"));
                        sd.lh = mpack_node_u16(mpack_node_map_cstr(m, "lh"));
                        size_t bl = mpack_node_bin_size(mp);
                        const uint8_t* bd = (const uint8_t*)mpack_node_bin_data(mp);
                        if (bd && bl == (size_t)sd.lw * sd.lh * 2) {
                            sd.map.resize(bl / 2);
                            for (size_t k = 0; k < bl / 2; k++) sd.map[k] = (int16_t)(bd[k * 2] | (bd[k * 2 + 1] << 8));
                        } else { sd.lw = sd.lh = 0; }
                    }
                    out.strips.push_back(std::move(sd));
                }
                ok = mpack_tree_error(&tree) == mpack_ok;
            }
        }
        mpack_tree_destroy(&tree);
        return ok;
    }

    static void fetchTask(void*) {
        FollowerDoc d; d.id = fetchId; d.ip = fetchIp; d.rev = fetchRev;
        bool ok = false;
        std::vector<uint8_t> body;
        if (NetHttp::get(IPAddress(fetchIp).toString(), LayoutDoc::DOC_PORT, "/layout.mpk", body, 200000, 4000) == 200)
            ok = !body.empty() && parseDoc(body.data(), body.size(), d);
        fetched = std::move(d); fetchOk = ok;
        fetchDone = true;
        vTaskDelete(nullptr);
    }

    static FollowerDoc* docFor(uint64_t id) { for (auto& d : docs) if (d.id == id) return &d; return nullptr; }

    static void dropRuntime() {
        if (!haveRuntime) return;
        ledMgr.removeRuntimeStrips();
        if (patternRenderer) patternRenderer->updateMatrixConfig();
        haveRuntime = false;
        builtKey = 0;
        Serial.println("[Group] runtime strips removed");
    }

    // Leader: one runtime DDP strip per follower strip, the follower's shape and layout, at
    // the pixel offset the follower's own stream receiver gives it (physical order).
    static void buildRuntime() {
        if (patternRenderer) patternRenderer->releaseBuffers(); // updateMatrixConfig() below takes them again
        ledMgr.removeRuntimeStrips();
        size_t added = 0;
        for (const auto& d : docs) {
            uint32_t offset = 0;
            for (const auto& sd : d.strips) {
                LedConfig::LedStripConfig c;
                c.chipset = LedConfig::LedChipset::NET_DDP;
                c.numLeds = sd.num; c.width = sd.w; c.height = sd.h; c.orientation = sd.ort;
                snprintf(c.host, sizeof(c.host), "%s", IPAddress(d.ip).toString().c_str());
                c.netOffset = offset;
                c.netRuntime = true;
                int idx = ledMgr.addRuntimeStrip(c);
                if (idx >= 0) {
                    added++;
                    if (sd.lw && sd.lh && !sd.map.empty()) {
                        LedConfig::LedBus* b = ledMgr.getStrip((uint8_t)idx);
                        if (b) b->setLayout(sd.map.data(), (uint16_t)sd.map.size(), sd.lw, sd.lh);
                    }
                }
                offset += sd.num;
            }
        }
        if (patternRenderer) patternRenderer->updateMatrixConfig();
        haveRuntime = added > 0;
        Serial.printf("[Group] leading: %u runtime strip(s) for %u follower(s)\n", (unsigned)added, (unsigned)docs.size());
        DiagLog::note("group lead %u strips", (unsigned)added);
    }

    static void selfInfo() {
        Group::Member& me = Group::st().self;
        me.id = LayoutDoc::deviceId();
        me.groupHash = Group::hashName(gSettings.ptGroup);
        me.prefer = gSettings.ptPrefer;
        uint32_t px = 0;
        for (size_t i = 0; i < ledMgr.getNumStrips(); i++) { auto* st = ledMgr.getStrip(i); if (st && !st->getConfig().netRuntime) px += st->getLength(); }
        me.pixels = px > 65535 ? 65535 : (uint16_t)px;
        me.score = Group::computeScore(chipModelName(), ESP.getPsramSize() > 0, ESP.getFreeHeap(), Power::g_usb, WiFi.RSSI(), px);
        me.layoutRev = LayoutDoc::rev();
        me.bri = ledMgr.getGlobalBrightness();
        me.rssi = (int8_t)WiFi.RSSI();
        strncpy(me.name, deviceName.c_str(), 24); me.name[24] = 0;
    }

    static uint8_t lastLeaderBri = 0;

    static void tick() {
        Group::setEnabled(gSettings.ptEnable);
        static bool txtOn = false;
        if (txtOn != gSettings.ptEnable) { txtOn = gSettings.ptEnable; groupTxt(); }
        if (!gSettings.ptEnable) { dropRuntime(); docs.clear(); return; }
        static uint32_t lastSelf = 0;
        if (lastSelf == 0 || (uint32_t)(millis() - lastSelf) >= 1000) { selfInfo(); lastSelf = millis(); }
        bool changed = Group::tick();
        Group::State& g = Group::st();
        if (changed) {
            groupTxt();
            // One write, so another core's output can't land in the middle of the line.
            const Group::Member* l = g.role == Group::FOLLOWER ? Group::leaderPeer() : nullptr;
            if (g.role == Group::FOLLOWER) Serial.printf("[Group] follower, following %s\n", l ? l->name : "?");
            else Serial.printf("[Group] %s\n", Group::roleName(g.role));
            DiagLog::note("group %s", Group::roleName(g.role));
        }

        if (g.role == Group::FOLLOWER) {
            dropRuntime();
            docs.clear();
            // Group brightness: the leader's, when it changes.
            const Group::Member* l = Group::leaderPeer();
            if (l && l->bri != lastLeaderBri) {
                lastLeaderBri = l->bri;
                if (l->bri != ledMgr.getGlobalBrightness()) { pendingBrightness = l->bri; newBrightnessAvailable = true; }
            }
            return;
        }
        lastLeaderBri = 0;
        if (g.role != Group::LEADER) { dropRuntime(); docs.clear(); return; }

        // Leader: collect each live follower's layout, then (re)build when the set changes.
        if (fetchDone) {
            fetchDone = false; fetchBusy = false;
            if (fetchOk) {
                FollowerDoc* d = docFor(fetched.id);
                if (!d) { docs.push_back(FollowerDoc()); d = &docs.back(); }
                *d = std::move(fetched);
            } else lastFetchFailMs = millis();
        }
        uint32_t key = 2166136261u;
        bool complete = true;
        std::vector<uint64_t> liveIds;
        for (const auto& p : g.peers) {
            if (!Group::live(p)) continue;
            liveIds.push_back(p.id);
            FollowerDoc* d = docFor(p.id);
            bool current = d && d->rev == p.layoutRev && d->ip == p.ip;
            if (d) d->name = p.name;
            if (!current) {
                complete = false;
                if (!fetchBusy && (lastFetchFailMs == 0 || (uint32_t)(millis() - lastFetchFailMs) > 2000)) {
                    fetchBusy = true; fetchDone = false;
                    fetchId = p.id; fetchIp = p.ip; fetchRev = p.layoutRev;
                    if (xTaskCreate(fetchTask, "group-layout", 8192, nullptr, 1, nullptr) != pdPASS) { fetchBusy = false; lastFetchFailMs = millis(); }
                }
            }
            key = (key ^ (uint32_t)p.id) * 16777619u; key = (key ^ p.ip) * 16777619u; key = (key ^ p.layoutRev) * 16777619u;
        }
        // Forget followers that left.
        docs.erase(std::remove_if(docs.begin(), docs.end(), [&](const FollowerDoc& d) {
            return std::find(liveIds.begin(), liveIds.end(), d.id) == liveIds.end(); }), docs.end());
        std::sort(docs.begin(), docs.end(), [](const FollowerDoc& a, const FollowerDoc& b) { return a.id < b.id; });
        if (complete && key != builtKey) { buildRuntime(); builtKey = key; }
    }

    // For the app: role, leader, members, and (on a leader) the follower strips it drives.
    static String statusJson() {
        Group::State& g = Group::st();
        String j = ",\"ptrole\":\"" + String(gSettings.ptEnable ? Group::roleName(g.role) : "off") + "\"";
        if (g.role == Group::FOLLOWER) {
            const Group::Member* l = Group::leaderPeer();
            if (l) j += ",\"ptlead\":\"" + jsonEscape(l->name) + "\",\"ptleadip\":\"" + IPAddress(l->ip).toString() + "\"";
        }
        j += ",\"ptpeers\":[";
        bool first = true;
        for (const auto& p : g.peers) {
            if (!Group::live(p)) continue;
            if (!first) j += ",";
            first = false;
            j += "{\"name\":\"" + jsonEscape(p.name) + "\",\"ip\":\"" + IPAddress(p.ip).toString() + "\",\"lead\":" + String(p.id == g.leaderId ? 1 : 0) + "}";
        }
        j += "]";
        if (g.role == Group::LEADER) {
            j += ",\"ptstrips\":[";
            first = true;
            // The runtime strips follow this device's own, in the order buildRuntime adds them.
            std::vector<bool> held;
            for (size_t i = 0; i < ledMgr.getNumStrips(); i++) {
                auto* s = ledMgr.getStrip(i);
                if (s && s->getConfig().netRuntime) held.push_back(s->netBus() && s->netBus()->held());
            }
            size_t k = 0;
            for (const auto& d : docs) for (size_t i = 0; i < d.strips.size(); i++, k++) {
                if (!first) j += ",";
                first = false;
                j += "{\"from\":\"" + jsonEscape(d.name.c_str()) + "\",\"strip\":" + String(i + 1) + ",\"num\":" + String(d.strips[i].num) + (k < held.size() && held[k] ? ",\"nomem\":1}" : "}");
            }
            j += "]";
        }
        return j;
    }
} // namespace PlayTogether

static String groupStatusJson() { return PlayTogether::statusJson(); }
static bool groupFollowing() { return gSettings.ptEnable && Group::st().role == Group::FOLLOWER && Group::st().leaderIp != 0; }
static uint32_t groupLeaderIp() { return Group::st().leaderIp; }
#endif // CHROMABAY_WIFI


// The relay's protocol and the DSN host check live in sentry_reporting.h; these only carry
// bytes into it, so both links reach the identical code.
static void onSentryRxWrite(const uint8_t* data, size_t len, Endpoints::Link& link) {
    (void)link;
    SentryReporting::onHostFrame(data, len);
}
static void onSentryConfigWrite(const uint8_t* data, size_t len, Endpoints::Link& link) {
    (void)link;
    SentryReporting::onConfigWrite(data, len);
}

// ---- Find (NET_FIND) ------------------------------------------------------------------
// Writes arrive on the BLE host task or the WiFi loop; the work (UDP, tasks) starts on the
// loop task, from netFindService().
static volatile uint8_t gNetFindReq = 0;   // 1 = scan, 2 = shape
static String gNetFindHost;
static portMUX_TYPE gNetFindMux = portMUX_INITIALIZER_UNLOCKED;

static void onNetFindWrite(const uint8_t* data, size_t len, Endpoints::Link& link) {
    (void)link;
    String v;
    for (size_t i = 0; i < len && i < 96; i++) v += (char)data[i];
    v.trim();
    if (v.startsWith("shape:")) {
        String host = v.substring(6); host.trim();
        portENTER_CRITICAL(&gNetFindMux);
        gNetFindHost = host;
        portEXIT_CRITICAL(&gNetFindMux);
        gNetFindReq = 2;
    } else {
        gNetFindReq = 1;
    }
}

static void onNetFindRead(Endpoints::Link& link) {
#if CHROMABAY_WIFI
    String j = NetFind::toJson();
#else
    String j = "{\"scanning\":false,\"link\":false,\"found\":[]}";
#endif
    link.send((const uint8_t*)j.c_str(), j.length());
}

static void netFindNotify(const String& json) {
    Endpoints::notify(CHARACTERISTIC_UUID_NET_FIND, (const uint8_t*)json.c_str(), json.length());
}

static void netFindService() {
    uint8_t req = gNetFindReq;
    if (req) {
        gNetFindReq = 0;
#if CHROMABAY_WIFI
        NetFind::onDone() = netFindNotify;
        if (req == 1) NetFind::start((gSettings.rtProto & DeviceSettings::RT_ARTNET) != 0);
        else {
            portENTER_CRITICAL(&gNetFindMux);
            String host = gNetFindHost;
            portEXIT_CRITICAL(&gNetFindMux);
            NetFind::fetchShape(host);
        }
#else
        netFindNotify(req == 1 ? String("{\"scanning\":false,\"link\":false,\"found\":[]}") : String("{\"shape\":null,\"link\":false}"));
#endif
    }
#if CHROMABAY_WIFI
    if (gWifiMode) { NetFind::tick(); NetFind::tickShape(); }
#endif
}

// ── The protocol ────────────────────────────────────────────────────────────────────────
// One row per endpoint. Bluetooth creates a characteristic from each row; Wi-Fi routes a
// channel (derived from the UUID) into the same handler. Adding a row is the whole of adding
// a capability — there is no second list to update, and no way for a link to fall behind.
//
// Order does not matter. props are the BLE properties; they also tell the Wi-Fi side whether
// a read means anything.
static const Endpoints::Endpoint ENDPOINTS[] = {
    // uuid,                              props,                                                          onWrite,               onRead
    { CHARACTERISTIC_UUID_RX,             NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::WRITE_NR,              onRxWrite,             nullptr },
    { CHARACTERISTIC_UUID_TX,             NIMBLE_PROPERTY::NOTIFY,                                        nullptr,               nullptr },
    { CHARACTERISTIC_UUID_DEVICE_INFO,    NIMBLE_PROPERTY::READ | NIMBLE_PROPERTY::NOTIFY,                 nullptr,               onDeviceInfoRead },
    { CHARACTERISTIC_UUID_OTA_CONTROL,    NIMBLE_PROPERTY::WRITE,                                         onOtaControlWrite,     nullptr },
    { CHARACTERISTIC_UUID_OTA_DATA,       NIMBLE_PROPERTY::WRITE_NR | NIMBLE_PROPERTY::NOTIFY,             onOtaDataWrite,        nullptr },
    { CHARACTERISTIC_UUID_OTA_STATUS,     NIMBLE_PROPERTY::NOTIFY,                                        nullptr,               nullptr },
    { CHARACTERISTIC_UUID_OTA_SIGNATURE,  NIMBLE_PROPERTY::WRITE,                                         onOtaSignatureWrite,   nullptr },
    { CHARACTERISTIC_UUID_PATTERN_SYNC,   NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::NOTIFY,                onPatternSyncWrite,    nullptr },
    { CHARACTERISTIC_UUID_LED_CONFIG_GET, NIMBLE_PROPERTY::READ | NIMBLE_PROPERTY::NOTIFY,                 nullptr,               onLedConfigGetRead },
    { CHARACTERISTIC_UUID_LED_CONFIG_SET, NIMBLE_PROPERTY::WRITE,                                         onLedConfigSetWrite,   nullptr },
    { CHARACTERISTIC_UUID_TIMESTAMP_SYNC, NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::NOTIFY,                onTimestampSyncWrite,  nullptr },
    { CHARACTERISTIC_UUID_PLAYLIST_SYNC,  NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::NOTIFY,                onPlaylistSyncWrite,   nullptr },
    { CHARACTERISTIC_UUID_BRIGHTNESS,     NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::WRITE_NR |
                                          NIMBLE_PROPERTY::READ | NIMBLE_PROPERTY::NOTIFY,                 onBrightnessWrite,     onBrightnessRead },
    { CHARACTERISTIC_UUID_DEVICE_NAME,    NIMBLE_PROPERTY::READ | NIMBLE_PROPERTY::WRITE,                  onDeviceNameWrite,     onDeviceNameRead },
    { CHARACTERISTIC_UUID_BUTTON_PIN,     NIMBLE_PROPERTY::READ | NIMBLE_PROPERTY::WRITE,                  onButtonPinWrite,      onButtonPinRead },
    { CHARACTERISTIC_UUID_BUTTONS_CONFIG, NIMBLE_PROPERTY::READ | NIMBLE_PROPERTY::WRITE,                  onButtonsConfigWrite,  onButtonsConfigRead },
    { CHARACTERISTIC_UUID_BUTTON_EVENT,   NIMBLE_PROPERTY::READ | NIMBLE_PROPERTY::NOTIFY,                 nullptr,               nullptr },
    { CHARACTERISTIC_UUID_LAYOUT_SET,     NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::NOTIFY,              onLayoutSetWrite,      nullptr },
    { CHARACTERISTIC_UUID_LAYOUT_GET,     NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::NOTIFY,                onLayoutGetWrite,      nullptr },
    { CHARACTERISTIC_UUID_CALIBRATION,    NIMBLE_PROPERTY::WRITE,                                         onCalibrationWrite,    nullptr },
    { CHARACTERISTIC_UUID_BLINK_PINS,     NIMBLE_PROPERTY::WRITE,                                         onBlinkPinsWrite,      nullptr },
    { CHARACTERISTIC_UUID_DIAGNOSTICS,    NIMBLE_PROPERTY::READ,                                          nullptr,               onDiagnosticsRead },
    { CHARACTERISTIC_UUID_LIBRARY_CMD,    NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::WRITE_NR,              onLibraryCmdWrite,     nullptr },
    { CHARACTERISTIC_UUID_LIBRARY_DUMP,   NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::NOTIFY,                onLibraryDumpWrite,    nullptr },
    { CHARACTERISTIC_UUID_COMM_CONFIG,    NIMBLE_PROPERTY::READ | NIMBLE_PROPERTY::WRITE,                  onCommConfigWrite,     onCommConfigRead },
    { CHARACTERISTIC_UUID_AUDIO_CONFIG,   NIMBLE_PROPERTY::READ | NIMBLE_PROPERTY::WRITE,                  onAudioConfigWrite,    onAudioConfigRead },
    { CHARACTERISTIC_UUID_MOTION_CONFIG,  NIMBLE_PROPERTY::READ | NIMBLE_PROPERTY::WRITE,                  onMotionConfigWrite,   onMotionConfigRead },
    { CHARACTERISTIC_UUID_POWER_CONFIG,   NIMBLE_PROPERTY::READ | NIMBLE_PROPERTY::WRITE,                  onPowerConfigWrite,    onPowerConfigRead },
    { CHARACTERISTIC_UUID_NET_FIND,       NIMBLE_PROPERTY::READ | NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::NOTIFY, onNetFindWrite, onNetFindRead },
    // Crash relay. These are the rows the old hand-mirrored Wi-Fi table had to grow by hand
    // (commit b6743a0); here they are ordinary endpoints like any other.
    { CHARACTERISTIC_UUID_SENTRY_TX,      NIMBLE_PROPERTY::NOTIFY,                                        nullptr,               nullptr },
    { CHARACTERISTIC_UUID_SENTRY_RX,      NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::WRITE_NR,              onSentryRxWrite,       nullptr },
    { CHARACTERISTIC_UUID_SENTRY_CONFIG,  NIMBLE_PROPERTY::WRITE,                                         onSentryConfigWrite,   nullptr },
};


// Leave a new OTA image PENDING_VERIFY until setup() has checked it, rather than letting the
// Arduino core mark it valid first. arduino-esp32 2.x's initArduino() calls
// esp_ota_mark_app_valid_cancel_rollback() before setup() unless the sketch overrides this weak
// hook, which made the health check and rollback below dead code: a release that failed (or
// crashed) during setup was already "valid" and the bootloader never rolled it back. Found in
// esp32sim. Now the image stays pending until "All systems OK", and a first boot that never gets
// there (crash, hang + reboot, or a critical failure) goes back to the previous firmware.
// extern "C": the weak default is C (esp32-hal-misc.c) and no header declares it, so a plain C++
// definition gets a mangled name and silently overrides nothing.
extern "C" bool verifyRollbackLater() { return true; }

#if CHROMABAY_WIFI
// This boot serves over WiFi (STA joined, or our own SoftAP).
static void useWifiTransport() {
    gWifiMode = true;
    Serial.println("Transport: WiFi/TCP (BLE disabled this boot)");
    // Crash reports go out over whichever link the app is on. Without this a device in
    // WiFi mode has no BLE and no route, and buffers panics it can never deliver.
    // The pump matters as much as the writer: a relayed report blocks the loop task, and
    // WifiLink::tick() is what would otherwise deliver the app's answer.
    SentryReporting::setWifiLink(&WifiLink::sendSentryFrame, &WifiLink::tick);
}
#endif

// Is this boot's transport still undecided (a WiFi join running in the background)?
static inline bool wifiJoinPending() {
#if CHROMABAY_WIFI
    return WifiLink::pending();
#else
    return false;
#endif
}

// What setup() concluded about the critical systems, for a validation deferred to loop().
static bool gBootSystemsOK = true;

// Bring up the Bluetooth transport: the GATT server, every endpoint's characteristic, and
// advertising. From setup() on a Bluetooth boot; from loop() when a WiFi boot's background
// join gives up and falls back. Returns false if the stack could not be started.
static bool startBle() {
    NimBLEDevice::init(deviceName.c_str());
    // Transmit at max power (+9dBm). NimBLE's default is much lower, which showed up as a
    // weak RSSI (~-80dBm) even at close range and made the link drop-prone. Applies to the
    // whole radio — advertising, connections, AND OTA transfers — so it also makes firmware
    // updates more reliable. Set once at boot; costs negligible extra current.
    NimBLEDevice::setPower(ESP_PWR_LVL_P9);
    // Negotiate a large ATT MTU so OTA chunks (up to MAX_BLE_CHUNK_SIZE = 500B) ride in
    // a single ATT packet instead of being fragmented — fewer link-layer round-trips.
    // The central (iOS) still caps the actual negotiated value; this just raises our max.
    NimBLEDevice::setMTU(517);
    pServer = NimBLEDevice::createServer();
    if (!pServer) {
        Serial.println("ERROR: Failed to create BLE server!");
        return false;
    }
    pServer->setCallbacks(new ServerCallbacks());

    NimBLEService *pService = pServer->createService(SERVICE_UUID);
    if (!pService) {
        Serial.println("ERROR: Failed to create BLE service!");
        return false;
    }
    // Every characteristic comes from ENDPOINTS — see the table above. This block
    // used to be ~70 lines of hand-written createCharacteristic + setCallbacks pairs,
    // which is precisely where the Wi-Fi side fell behind: adding one here was easy,
    // and remembering to add the matching Wi-Fi channel was not.
    Endpoints::attachBle(pService);

    // A few endpoints answer BLE reads from a stored value, so seed them.
    Endpoints::setValue(CHARACTERISTIC_UUID_DEVICE_NAME, deviceName);
    Endpoints::setValue(CHARACTERISTIC_UUID_BUTTON_PIN, String(firstButtonPin()));
    Endpoints::setValue(CHARACTERISTIC_UUID_BUTTON_EVENT, String(""));

    // The crash relay pushes frames with its own pacing, so it holds the
    // characteristic directly rather than going through notify().
    SentryReporting::setRelayTx(Endpoints::characteristicFor(CHARACTERISTIC_UUID_SENTRY_TX));

    pService->start();
    updateDeviceInfoCharacteristic();

    configureAdvertising();
    NimBLEDevice::startAdvertising();

    Serial.println("BLE services started");
    return true;
}

// Roll a freshly-updated image back if it can't run, or mark it good if it can. Runs once
// the transport is up: at the end of setup(), or — on a WiFi boot whose join is still in
// flight — from loop() when it resolves, so an image that can't start Bluetooth (the way
// back in when WiFi fails) is still caught by the rollback.
static void finishBootValidation(bool criticalSystemsOK) {
    const esp_partition_t *running_partition = esp_ota_get_running_partition();
    esp_ota_img_states_t ota_state;
    if (!criticalSystemsOK) {
        Serial.println("CRITICAL: System initialization failed!");
        
        if (esp_ota_get_state_partition(running_partition, &ota_state) == ESP_OK) {
            if (ota_state == ESP_OTA_IMG_PENDING_VERIFY) {
                Serial.println("Triggering firmware rollback...");
                esp_err_t rollback_err = esp_ota_mark_app_invalid_rollback_and_reboot();
                if (rollback_err != ESP_OK) {
                    Serial.printf("ERROR: Rollback failed: %s\n", esp_err_to_name(rollback_err));
                }
            }
        }
    }

    // --- Mark firmware as valid if all systems OK ---
    if (criticalSystemsOK && esp_ota_get_state_partition(running_partition, &ota_state) == ESP_OK) {
        if (ota_state == ESP_OTA_IMG_PENDING_VERIFY) {
            Serial.println("All systems OK - marking firmware as valid");
            esp_err_t mark_valid_err = esp_ota_mark_app_valid_cancel_rollback();
            if (mark_valid_err != ESP_OK) {
                Serial.printf("Warning: Failed to mark firmware valid: %s\n", esp_err_to_name(mark_valid_err));
            }
        }
    }
}

// Switched on with an empty battery: five quick blinks of the status light ("charge me").
static void chargeMeBlinks() {
    if (Power::g.ledPin < 0) return;
    pinMode(Power::g.ledPin, OUTPUT);
    for (int i = 0; i < 5; i++) { analogWrite(Power::g.ledPin, Power::g.ledBright); delay(70); analogWrite(Power::g.ledPin, 0); delay(110); }
}

// First thing at power-on, before the LED config, library and radio load (~2 s): if this is a
// board with a known battery monitor and the battery is empty, blink and go back to sleep at
// once, without powering the LEDs. Uses only the saved power settings (and the remembered
// controller board for its defaults), so it costs a few ms.
static void earlyBatteryCheck() {
    Preferences p;
    bool board = false;
    if (p.begin("cbay_bd", true)) { board = p.getBool("ctrl", false); p.end(); }
    Power::Settings d;
    if (board) { d.batPin = BOARD_BAT; d.pgPin = BOARD_PG; d.ledPin = BOARD_STATUS_LED; }
    const Power::Settings s = Power::load(d);
    if (s.batPin < 0 || s.pgPin < 0 || !s.saver) return;
    Power::begin(s);
    Power::update();
    if (!Power::emptyAtBoot()) return;
    chargeMeBlinks();
    enterBatteryDeepSleep("battery empty at power-on");
}

void setup() {
#if USB_MATRIX_ENABLED
    UsbMatrix::serialPortBack();
#endif
    Serial.begin(115200);
    earlyBatteryCheck();
    delay(1000);
    Serial.printf("ChromaBay %s starting (hardware %s)\n", FIRMWARE_VERSION, HARDWARE_VERSION);
    HeapLedger::mark("start");

    // Load device settings (comm mode / WiFi creds / sleep timer / rgb-test) from NVS.
    gSettings = DeviceSettings::load();
    gLastActivityMs = millis();
    Serial.printf("Settings: mode=%s ssid='%s' sleep=%umin rgbtest=%u\n",
                  gSettings.commMode == DeviceSettings::COMM_WIFI ? "wifi" : "ble",
                  gSettings.wifiSsid.c_str(), gSettings.sleepMinutes, gSettings.rgbTest);

    // --- Boot-time firmware state check ---
    Serial.printf("Firmware version: %s (feat %d)\n", FIRMWARE_VERSION, FIRMWARE_FEATURES);

    const esp_partition_t *running_partition = esp_ota_get_running_partition();
    if (running_partition) {
        Serial.printf("Boot: running %s at 0x%x\n", running_partition->label, (unsigned)running_partition->address);
    }
    esp_ota_img_states_t ota_state;
    if (esp_ota_get_state_partition(running_partition, &ota_state) == ESP_OK) {
        if (ota_state == ESP_OTA_IMG_PENDING_VERIFY) {
            Serial.println("Boot: Firmware PENDING VERIFICATION - checking critical systems...");
        } else if (ota_state == ESP_OTA_IMG_VALID) {
            Serial.println("Boot: Firmware VALID");
        } else if (ota_state == ESP_OTA_IMG_INVALID) {
            Serial.println("Boot: Firmware INVALID");
        }
    }

    // --- Critical System Initialization with Rollback on Failure ---
    bool criticalSystemsOK = true;

    // Initialize filesystem. Try to mount WITHOUT auto-formatting first so we never
    // silently wipe saved patterns: a reformat only happens if the existing filesystem
    // is genuinely unmountable, and we log it loudly when it does (it's the one event
    // that destroys persisted patterns). With the platform/core pinned in
    // platformio.ini, a firmware update keeps the same LittleFS format, so a healthy
    // device mounts cleanly here and its saved pattern survives the update.
    bool fsFormatted = false;
    if (LittleFS.begin(false)) {
        gHasWledFiles = LittleFS.exists("/cfg.json");
        if (gHasWledFiles) Serial.println("[WLED] Found WLED's cfg.json: settings available to import");
        Serial.println("LittleFS mounted");
    } else {
        Serial.println("WARNING: LittleFS mount failed — formatting (any saved pattern is lost)");
        if (!LittleFS.begin(true)) {
            Serial.println("ERROR: LittleFS Mount Failed!");
            criticalSystemsOK = false;
        } else {
            Serial.println("LittleFS formatted and mounted");
            fsFormatted = true;
        }
    }
    ContentGen::begin();
    HeapLedger::mark("fs");
    // A reformat wiped the config, layouts and library without touching NVS: whatever an app
    // cached for this device no longer describes it.
    if (fsFormatted) {
        ContentGen::bump(ContentGen::CFG);
        ContentGen::bump(ContentGen::LAY);
        ContentGen::bump(ContentGen::LIB);
    }

    // Crash reporting. Started here rather than earlier because its offline buffer lives on
    // the filesystem: a device in BLE mode has no route to the internet at boot, so the report
    // of the crash it just came back from waits on flash until the app connects (or WiFi
    // associates) and tick() can deliver it. Inert unless a DSN has been provisioned.
    readLastCrash();
    SentryReporting::begin();
    SentryReporting::reportLastBoot();
    HeapLedger::mark("sentry");

    // Initialize LED configuration
    LedConfig::LedStripConfig defaultStrip;
    defaultStrip.chipset     = LedConfig::LedChipset::WS2812_RGB;
    defaultStrip.pin         = LED_PIN;
    defaultStrip.numLeds     = NUM_LEDS;
    defaultStrip.colorOrder  = LedConfig::ColorOrderValue::CO_GRB;
    defaultStrip.rmtChannel  = 0;
    defaultStrip.width       = 0;  // 0 = linear strip
    defaultStrip.height      = 0;  // 0 = linear strip
    defaultStrip.orientation = 0;  // 0 = no rotation, no flip, no serpentine
    
    // Ensure we have a valid config file (create/overwrite if missing or empty/invalid)
    configMgr.ensureValidConfigFile(defaultStrip);
    bool configLoadedAndApplied = configMgr.loadAndApplyConfiguration();

    // Fallback to default strip if config loading/application fails or results in no strips
    if (!configLoadedAndApplied || ledMgr.getNumStrips() == 0) {
        Serial.println("Using fallback LED configuration");
        ledMgr.clearStrips();
        if (!ledMgr.addStrip(defaultStrip)) {
            Serial.println("ERROR: Failed to add LED strip!");
            criticalSystemsOK = false;
        } else {
            ledMgr.setGlobalBrightness(BRIGHTNESS);
            ledMgr.begin(); // Initialize the LED hardware driver
        }
    }

    // Never boot dark: a device that was switched off — which is brightness 0 — would come
    // back from a power cut looking broken rather than off. Restore the last level it was
    // actually on at, exactly as the schedule's auto-on does, and fall back to the floor only
    // when there has never been one.
    //
    // Only 0 counts as dark. This used to floor anything below 16, which meant a deliberate
    // dim setting did not survive a power cycle: set 7, come back at 16, and it read as the
    // device forgetting rather than overriding. 7 is a level someone chose; 0 is the device
    // being off.
    HeapLedger::mark("leds");
    if (ledMgr.getNumStrips() > 0 && ledMgr.getGlobalBrightness() == 0) {
        const uint8_t restored = gSettings.lastNonZeroBright ? gSettings.lastNonZeroBright
                                                             : BOOT_MIN_BRIGHTNESS;
        Serial.printf("[Boot] was off (brightness 0) → %u\n", restored);
        ledMgr.setGlobalBrightness(restored);
    }

    if (ledMgr.getNumStrips() == 0) {
        Serial.println("ERROR: No LED strips configured!");
        criticalSystemsOK = false;
    } else {
        Serial.printf("LED strips: %d\n", ledMgr.getNumStrips());
        // Dark at once: LEDs come up in a random state (APA102s often half lit at full
        // brightness), and until the first frame that load sits on the supply right through
        // the radio's start-up current spike. On a USB-powered panel that browned the ESP32
        // out in a loop (PIXO Pixel, 16x16 APA102 on USB).
        ledMgr.blank();
        
        // Initialize pattern renderer
        patternRenderer = new PatternRendererBase(&ledMgr);
        if (patternRenderer) {
            Serial.println("Pattern renderer initialized");
            // Update with current LED configuration
            patternRenderer->updateMatrixConfig();
            // Restore on power-on: prefer a saved cycling playlist, else the last
            // single pattern, so the device resumes instead of starting blank.
            // Rebuild the pattern library and resume: the saved active pattern (by
            // name) if present, else the first in sorted order. Restore cycle state too.
            libScan();
            restoreCycleState();
            restoreCycleList();
            {
                bool loaded = false;
                // Not cycling → resume EXACTLY the last-shown pattern (which may be a Live /
                // current-only pattern that isn't a cycle member). Cycling → fall through to
                // the library; updateCycle() then drives the playlist off the synced clock.
                if (!cyclingActive) loaded = loadBootCurrent();
                if (!loaded) {
                    String cur = libReadCurrentName();
                    if (cur.length() > 0) {
                        for (size_t p = 0; p < libOrder.size(); p++) {
                            if (libNames[libOrder[p]] == cur) { loaded = libSetActiveByOrderPos((int)p); break; }
                        }
                    }
                    if (!loaded && !libOrder.empty()) libSetActiveByOrderPos(0);
                }
            }
            logPatternState("boot");
        } else {
            Serial.println("ERROR: Failed to initialize pattern renderer!");
            criticalSystemsOK = false;
        }
    }
    
    // Button + board pins before the power-on test, so the test is visible on boards whose LED
    // power is switched by a GPIO.
    HeapLedger::mark("pattern");
    loadButtons();
    // Recognise the ChromaBay controller board (its motion sensor) before any input starts (and
    // before the LED power comes on, so an empty battery is caught first), so
    // never-saved settings can default to its wiring. Then the status LED + battery monitor.
    detectBoard();
    gPowerSaved = Power::load(powerDefaults());
    startPower(gPowerSaved);
    if (patternRenderer) patternRenderer->onBeforeShow = onFrameBeforeShow;
    // (The empty-battery check normally happened at the top of setup; this covers a board seen
    // for the first time, whose power settings weren't known then.)
    Power::update();
    if (Power::emptyAtBoot()) { chargeMeBlinks(); enterBatteryDeepSleep("battery empty at power-on"); }
    applyBoardPinDefaults();
    Power::event(Power::EV_BOOT);
    // Let the LED rail come up before the first frame (see RELAY_SETTLE_MS).
    for (uint32_t t0 = millis(); !ledPowerReady() && millis() - t0 < 200; ) { delay(1); updateRelay(); }

    // Power-on test: Red, Green, Blue for 0.5s each before the saved pattern
    // starts (verifies the LEDs work AND that color order is correct — if these
    // don't show as R/G/B in order, the strip's colorOrder config is wrong).
    // The R/G/B flash is toggleable per device (gSettings.rgbTest) — some installs
    // don't want it — but a total absence of strips is still a fatal error.
    if (ledMgr.getNumStrips() > 0) {
        if (gSettings.rgbTest) {
            const CRGB testColors[3] = { CRGB::Red, CRGB::Green, CRGB::Blue };
            for (int c = 0; c < 3; c++) {
                // Drive EVERY LED on EVERY strip for this color.
                for (size_t s = 0; s < ledMgr.getNumStrips(); s++) {
                    const LedConfig::LedBus* strip = ledMgr.getStrip(s);
                    if (!strip) continue;
                    int len = strip->getLength();
                    for (int i = 0; i < len; i++) {
                        ledMgr.setPixelColor(s, i, testColors[c]);
                    }
                }
                ledMgr.show();
                delay(500);
            }
            // Clear all strips.
            for (size_t s = 0; s < ledMgr.getNumStrips(); s++) {
                const LedConfig::LedBus* strip = ledMgr.getStrip(s);
                if (!strip) continue;
                int len = strip->getLength();
                for (int i = 0; i < len; i++) {
                    ledMgr.setPixelColor(s, i, CRGB::Black);
                }
            }
            ledMgr.show();
        }
    } else {
        Serial.println("ERROR: Cannot test LED functionality!");
        criticalSystemsOK = false;
    }
    
    // Load identity + button regardless of transport (used by both BLE and WiFi/mDNS).
    loadDeviceName();
    Serial.printf("Device name: %s\n", deviceName.c_str());
    // Microphone (if one is configured). After the LEDs and button so pin clashes are caught,
    // and before the OTA health check, so an image that crashes starting audio rolls back.
    HeapLedger::mark("power");
    startAudio(AudioInput::load(audioDefaults()));
    HeapLedger::mark("audio");
    startMotion(MotionInput::load(motionDefaults()));
    HeapLedger::mark("motion");

    // The endpoint table is the protocol, so it is installed before either transport starts —
    // not inside the BLE branch, which on a Wi-Fi boot would leave the dispatcher empty.
    Endpoints::install(ENDPOINTS, sizeof(ENDPOINTS) / sizeof(ENDPOINTS[0]));
    Endpoints::setWriteHook(onEndpointWrite);
#if CHROMABAY_WIFI
    Endpoints::setWifiSender(&WifiLink::sendEndpointFrame);
#endif

    // --- Transport selection -----------------------------------------------------------
    // WiFi mode: start bringing up the WiFi transport. Exactly one transport serves per boot
    // (BLE stays off on a WiFi boot to avoid sharing the radio and to save RAM). The STA join
    // runs in the background — the pattern starts right away — and loop() finishes it: on
    // success we serve over WiFi; on failure we fall back to SoftAP or to BLE, so the user
    // can always reconnect and fix credentials. See WifiLink::service().
#if CHROMABAY_WIFI
    if (gSettings.commMode == DeviceSettings::COMM_WIFI) {
        if (WifiLink::begin()) useWifiTransport();
        else Serial.println(WifiLink::pending() ? "Transport: WiFi joining in the background"
                                                : "Transport: BLE (WiFi requested but unavailable)");
    }
#endif

    // Initialize BLE unless we're serving over WiFi (mutually exclusive per boot), or the
    // WiFi join is still in flight — then loop() starts it if (and only if) the join fails.
    if (!gWifiMode && !wifiJoinPending()) {
        if (!startBle()) criticalSystemsOK = false;
    }

    // Deferred while a WiFi join is pending: see finishBootValidation().
    HeapLedger::mark(gWifiMode || wifiJoinPending() ? "wifi" : "ble");
    gBootSystemsOK = criticalSystemsOK;
    if (!wifiJoinPending()) finishBootValidation(criticalSystemsOK);

    Serial.printf("Cores: %d (%s). ", ESP.getChipCores(),
                  SINGLE_CORE ? "single — WS2812 flicker mitigations ON: dithering off, slower frame cadence; prefer APA102"
                              : "multi — render on core 1, BLE on core 0");
    Serial.println("Setup complete");
    DiagLog::note("boot ok %lums", (unsigned long)millis());
    // Recorded, not sent — it rides whenever the app next shows up. Metrics without a clock
    // are held rather than dropped, which is why boot numbers survive a cold start.
    SentryReporting::recordBoot(millis());
    // The line that says which firmware this actually is. Everything else in the log stream
    // is only interesting once you know that, and a device that has been updated four times
    // cannot be asked.
    SentryReporting::logInfo("boot: %s on %s, %ums, %u heap (%s)", FIRMWARE_VERSION, chipModelName(),
                             (unsigned)millis(), (unsigned)ESP.getFreeHeap(), HeapLedger::deltas().c_str());
}

unsigned long lastHeapUpdateTime = 0;
const unsigned long heapUpdateInterval = 5000; // Update heap in device info every 5 seconds

void loop() {
    unsigned long currentTime = millis();
    updateRelay();

    // Keep the wall clock current for the Clock node + on/off schedule (Unix seconds).
    // Prefer the free-running system clock (seeded by app TIMESTAMP_SYNC via settimeofday,
    // and/or kept in sync by NTP on WiFi); fall back to the app-synced snapshot + elapsed
    // millis. Valid once we've heard a plausible time (after 2024-01-01).
    uint32_t nowEpoch = 0;
    time_t sysNow = time(nullptr);
    if (sysNow > 1704067200) { nowEpoch = (uint32_t)sysNow; gClockValid = true; }
    else if (syncedEpochMs > 1704067200000ULL) { nowEpoch = (uint32_t)((syncedEpochMs + (uint64_t)(currentTime - syncedEpochLocalMs)) / 1000ULL); gClockValid = true; }
    else                     { gClockValid = false; }
    if (nowEpoch) WallClock::set(nowEpoch);

    // Follow the phone's time zone (and so daylight saving) for the schedule and Clock node.
    // Saved only when it actually changes, so the every-10-s sync never writes flash.
    if (pendingTzOffsetMin != INT16_MIN) {
        int16_t tz = pendingTzOffsetMin;
        pendingTzOffsetMin = INT16_MIN;
        if (tz != gSettings.tzOffsetMin) {
            Serial.printf("Time zone: UTC%+d min -> UTC%+d min (from the app)\n", gSettings.tzOffsetMin, tz);
            DiagLog::note("tz %d", (int)tz);
            gSettings.tzOffsetMin = tz;
            DeviceSettings::save(gSettings);
        }
    }
    WallClock::setTzOffsetMin(gSettings.tzOffsetMin);

    // Daily on/off schedule: blank output outside the on-window. Re-evaluated each loop so a
    // settings change or a clock arriving takes effect immediately. Inert without a valid
    // clock (e.g. right after a power loss) — output stays on until the time is known.
    if (gSettings.schedEnable && gClockValid && gSettings.schedOnMin != gSettings.schedOffMin) {
        long localEpoch = (long)nowEpoch + (long)gSettings.tzOffsetMin * 60;
        long localDay = localEpoch / 86400;                 // days since 1970 in local time
        long localSec = localEpoch % 86400; if (localSec < 0) { localSec += 86400; localDay--; }
        uint16_t minOfDay = (uint16_t)(localSec / 60);
        int wday = (int)(((localDay % 7) + 7 + 4) % 7);      // 0=Sun..6=Sat (1970-01-01 was Thu)
        int yday = (wday + 6) % 7;                           // the prior day (for midnight-wrap mornings)
        auto dayOn = [&](int d) { return (gSettings.schedDays >> d) & 1; };
        bool inOn;
        if (gSettings.schedOnMin < gSettings.schedOffMin) {  // same-day window
            inOn = (minOfDay >= gSettings.schedOnMin && minOfDay < gSettings.schedOffMin) && dayOn(wday);
        } else {                                             // wraps midnight
            // Evening (>= on) is triggered by TODAY; the morning tail (< off) belongs to the
            // day that turned it on last night (yesterday) — so a Mon-only 20:00→06:00 stays
            // on into Tuesday morning regardless of Tuesday's toggle.
            if (minOfDay >= gSettings.schedOnMin)      inOn = dayOn(wday);
            else if (minOfDay < gSettings.schedOffMin) inOn = dayOn(yday);
            else                                       inOn = false;
        }
        // Fire only on a transition (so a manual change between transitions sticks):
        //  → OFF window: turn brightness to 0.
        //  → ON  window: if currently off (0), restore the last-on level (never on at 0).
        bool off = !inOn;
        if (off != gSchedInOffWindow) {
            gSchedInOffWindow = off;
            if (off) { ledMgr.setGlobalBrightness(0); Serial.println("[Sched] auto-off (brightness 0)"); DiagLog::note("sched off"); }
            else {
                if (ledMgr.getGlobalBrightness() == 0)
                    ledMgr.setGlobalBrightness(gSettings.lastNonZeroBright ? gSettings.lastNonZeroBright : BOOT_MIN_BRIGHTNESS);
                gLastActivityMs = currentTime;
                DiagLog::note("sched on bri %u", ledMgr.getGlobalBrightness());
                Serial.printf("[Sched] auto-on (brightness %u)\n", ledMgr.getGlobalBrightness());
            }
        }
    } else if (gSchedInOffWindow) {
        // Schedule turned off (or the clock was lost) while we had it dark → bring it back on.
        gSchedInOffWindow = false;
        if (ledMgr.getGlobalBrightness() == 0)
            ledMgr.setGlobalBrightness(gSettings.lastNonZeroBright ? gSettings.lastNonZeroBright : BOOT_MIN_BRIGHTNESS);
        gLastActivityMs = currentTime;
    }

    // Remember the last "settled" non-zero brightness (held ~10s), so turning back on never
    // means 0. Watches the actual global brightness, whatever set it (slider, button,
    // schedule) — but a quick drag down through low values never settles, so it captures the
    // level the user was AT before turning down, not a transient.
    {
        static uint8_t sBriObs = 255; static uint32_t sBriSince = 0;
        uint8_t cur = ledMgr.getGlobalBrightness();
        if (cur != sBriObs) { sBriObs = cur; sBriSince = currentTime; }
        else if (cur > 0 && !Power::g_dimFrom && cur != gSettings.lastNonZeroBright && (currentTime - sBriSince) >= LNZB_DEBOUNCE_MS) {
            gSettings.lastNonZeroBright = cur;
            DeviceSettings::saveLastNonZero(cur);
            Serial.printf("[Bri] last-on level = %u\n", cur);
        }
    }

    // Off ≡ brightness 0: blank once and let the render guard skip work while dark.
    {
        uint8_t cur = ledMgr.getGlobalBrightness();
        if (cur == 0 && !gBriDark) { gBriDark = true; blankAllStrips(); }
        else if (cur > 0 && gBriDark) { gBriDark = false; }
    }

    // Report brightness to the app whenever it changes for ANY reason — button press, the
    // on/off schedule (→ 0 or restore), boot floor — so the slider/readout stays in sync.
    // (App writes come back too; the app just displays the value, never echoes, so no loop.)
    {
        static uint8_t lastNotifiedBri = 0xFE; // impossible-first so the first real value sends
        uint8_t cur = ledMgr.getGlobalBrightness();
        if (cur != lastNotifiedBri) {
            lastNotifiedBri = cur;
            if (deviceConnected) Endpoints::notify(CHARACTERISTIC_UUID_BRIGHTNESS, &cur, 1);
        }
    }

    // Update pattern rendering
    if (currentTime - lastUpdate >= updateInterval) {
        lastUpdate = currentTime;
        
        // Pause pattern rendering if OTA is in progress to free up resources
        if (calibrating) {
            // Watchdog: never stay stuck in calibration (which would leave the strip "dark",
            // showing the dim flash sequence instead of a pattern) if the app crashed / closed
            // mid-scan without sending STOP. Auto-exit after 3 minutes.
            if (currentTime - calibStartMs > 180000) {
                calibrating = false;
                Serial.println("[Calib] watchdog timeout -> auto-stop");
            } else {
                renderCalibrationFrame(); // structured-light flash for camera auto-layout
            }
        } else if (patternRenderer != nullptr && !ota_in_progress && !gAsleep && !gBriDark && !gBlinking
                   && (uint32_t)(currentTime) >= gRealtimeUntilMs) {
            // Not streaming (or the stream lapsed) → run the pattern/cycle. While realtime
            // packets are arriving (gRealtimeUntilMs in the future) we hold the streamed
            // frame and skip this, reverting automatically once packets stop.
            updateCycle();   // pick the synced playlist pattern before rendering
            AudioInput::snapshot(); // this frame's audio features, for operators + automation
            MotionInput::snapshot(); // and the motion sensor's
            TIMED("update", patternRenderer->update());
            TIMED("render", patternRenderer->render());
            // The first frame allocates the pattern's operator buffers: the ledger's last step.
            static bool s_firstFrame = true;
            if (s_firstFrame) { s_firstFrame = false; HeapLedger::mark("frame1"); }
            fpsFrames++;
        }
    }

    // Render FPS to the serial console every 5s (counts actual rendered frames).
    if (currentTime - fpsLastReport >= 5000) {
        float secs = (currentTime - fpsLastReport) / 1000.0f;
        Serial.printf("[FPS] %.1f fps (%lu frames / %.1fs)\n", fpsFrames / secs, (unsigned long)fpsFrames, secs);
        // Safe from here precisely because recording a metric never touches the transport.
        SentryReporting::noteFps((uint32_t)(fpsFrames * 10.0f / secs));
        gLastFpsX10 = (uint32_t)(fpsFrames * 10.0f / secs);
        fpsFrames = 0;
        fpsLastReport = currentTime;
    }

    // Process received patterns and LED configuration changes on the loop task,
    // so they never race with update()/render() above.
    processBlink();   // first: a cancelling command restores the strips before the rest run
    TIMED("pattern", processReceivedPattern());
    TIMED("flashsave", processPatternFlashSave());
    TIMED("cycle", processReceivedCycleControl());
    processCycleList();
    TIMED("ledconfig", processReceivedLedConfig());
    TIMED("layout", processReceivedLayout());
    TIMED("layoutget", processLayoutGetRequest());
    TIMED("libdump", processLibraryDumpRequest());
    TIMED("libcmd", processLibraryCommand());
    processReceivedBrightness();
    processButtons();
    processDeviceName();
    processButtonUpdates();
    TIMED("commcfg", processCommConfig());
    processAudioConfig();
    watchAudioStatus();
    processMotionConfig();
    processTaps();
    processPowerConfig();
    processPower();
    watchPatternChange();
    refreshAdvertisedState();

    // Take the render buffers back once an update is no longer in flight. Done here rather
    // than on each abort path because there are many ways for an update to end and only one
    // of them is tidy; a single condition cannot be forgotten by a future one. (The success
    // path never reaches this — it reboots.) Outside the Wi-Fi guard: a Bluetooth update
    // releases the buffers too, and no-Wi-Fi builds must get them back just the same.
    if (!ota_in_progress && !ota_finalizing && patternRenderer && !patternRenderer->buffersReady()) {
        patternRenderer->reacquireBuffers();
        Serial.printf("OTA over: render buffers reacquired (%s)\n",
                      patternRenderer->buffersReady() ? "ok" : "FAILED — dark until reboot");
    }

    // WiFi/TCP transport: accept + read + dispatch framed messages (no-op in BLE mode).
#if CHROMABAY_WIFI
    // Finish a background WiFi join (started in setup()), or probe for the network again
    // while a fallen-back device sits idle on Bluetooth.
    switch (WifiLink::service(deviceConnected)) {
    case +1:
        useWifiTransport();
        finishBootValidation(gBootSystemsOK);
        break;
    case -1: {
        Serial.println("Transport: BLE (WiFi requested but unavailable)");
        const bool bleOk = startBle();
        finishBootValidation(gBootSystemsOK && bleOk);
        break;
    }
    default: break;
    }
    if (gWifiMode) { WifiLink::tick(); RtStream::tick(); LayoutDoc::tick(); PlayTogether::tick(); }
    netFindService();
#endif

    // Retry any buffered crash report. Returns immediately unless something is queued AND
    // the flush interval has elapsed, so a healthy device never pays for this.
    SentryReporting::tick(currentTime);

    // Sleep timer: after gSettings.sleepMinutes of no activity, blank the output and pause
    // rendering. Any inbound command / button press calls noteActivity() → wakes. 0 = off.
    if (gSettings.sleepMinutes > 0) {
        uint32_t idleMs = currentTime - gLastActivityMs;
        if (!gAsleep && idleMs >= (uint32_t)gSettings.sleepMinutes * 60000UL) {
            gAsleep = true;
            DiagLog::note("sleep");
            Serial.printf("[Sleep] idle %us → sleeping (LEDs off)\n", (unsigned)(idleMs / 1000));
            blankAllStrips();
        }
    }

    // Finalize a pending OTA off the BLE host task (verify result, end, reboot)
    finalizeOtaIfReady();

    // Periodically update device info characteristic (for heap value)
    if (currentTime - lastHeapUpdateTime >= heapUpdateInterval) {
        lastHeapUpdateTime = currentTime;
        if (deviceConnected) {
            updateDeviceInfoCharacteristic();
        }
    }
    
    // Temporal dithering: between animation frames, emit high-rate sub-frames for any
    // strips small/fast enough to dither (no-op otherwise). This is what makes low
    // brightness smooth instead of banded.
    // Skipped on single-core: dithering fires 100+ extra show()s/sec, and on a single core
    // each is a fresh window for a BLE ISR to jitter WS2812 timing → the dithering meant to
    // smooth output was itself a top flicker source. (Trade-off: low brightness may band a
    // little on single-core one-wire strips; use APA102 to get both smooth AND flicker-free.)
    // Must also stop while the output is meant to be OFF (schedule/brightness-0 = gBriDark, or
    // sleep = gAsleep): otherwise the dither loop keeps re-emitting the LAST target and the
    // LEDs stay lit/frozen on top of the blank (render is skipped, so the target never updates
    // to black). Gate it on the same "output on" condition as rendering.
    if (!ota_in_progress && !SINGLE_CORE && !gBriDark && !gAsleep && !gBlinking) {
        ledMgr.ditherTick();
    }

    delay(1);
}
