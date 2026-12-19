/*
 * FASTLED OPERATOR SYSTEM - SIMPLIFIED
 * ====================================
 * 
 * Clean operator system for FastLED WASM with direct buffer management.
 * 
 * Usage:
 * 1. Malloc 3 buffers in JavaScript (buffers 0, 1, 2)
 * 2. Pass buffer pointers directly to render functions
 * 3. Any buffer can be input1, input2, or output
 */

#include <FastLED.h>
#include <emscripten/emscripten.h>
#include <malloc.h> // mallinfo, for getHeapBytesInUse

// Include the base operator system
#include "BaseOperator.h"
#include "Modulation.h"

// Include all operators via centralized list
#include "OperatorList.h"

// Global operator instance management - using vectors with unique_ptr
std::vector<std::unique_ptr<BaseOperator>> activeOperators;
std::vector<std::vector<ParameterValue>> operatorParameters;
// Per-instance, per-parameter automation (LFO/noise/random). Applied over the base parameter
// value each frame in renderOperator; the operator itself never sees the difference.
struct OpModulator { bool active = false; int shape = 0; float mn = 0.0f, mx = 1.0f, period = 1.0f; uint32_t seed = 0; Modulation::ModState st; };
std::vector<std::vector<OpModulator>> operatorModulators;
int nextOperatorId = 1;
// The preview starts on the simulated groove (see setAudioSource).
static const bool g_audioDefaultSource = (Audio::g_source = Audio::SOURCE_SIMULATED, true);
// Likewise motion: a simulated rocking display until the app feeds a real sensor.
static const bool g_motionDefaultSource = (Motion::g_source = Motion::SOURCE_SIMULATED, true);

extern "C" {
    // Bytes of heap in use right now (dlmalloc's count, chunk overhead included). The app
    // measures a pattern's memory with it: create a node's operator, run it for a frame at a
    // device's size, and the difference is what the device will need (patternMemory.ts).
    EMSCRIPTEN_KEEPALIVE
    unsigned int getHeapBytesInUse() {
        return (unsigned int)mallinfo().uordblks;
    }

    // ========================================
    // OPERATOR DISCOVERY AND METADATA API
    // ========================================
    
    EMSCRIPTEN_KEEPALIVE
    int getOperatorCount() {
        return OperatorRegistry::getInstance().getOperatorCount();
    }

    // Current wall-clock time (Unix seconds) for time-aware operators (Clock). The app calls
    // this each frame with Math.floor(Date.now()/1000); 0 = unknown.
    EMSCRIPTEN_KEEPALIVE
    void setWallClock(unsigned int epochSec) {
        WallClock::set((uint32_t)epochSec);
    }

    // Local UTC offset in minutes (DST included), for the Clock node's "Local time".
    EMSCRIPTEN_KEEPALIVE
    void setWallClockTz(int offsetMin) {
        WallClock::setTzOffsetMin((int16_t)offsetMin);
    }
    
    // ========================================
    // AUDIO INPUT (native/AudioReactive.h)
    // ========================================
    // Source: 0 none (silence), 1 live (the app pushes mic samples below), 2 simulated (a
    // deterministic groove evaluated at each render's timestamp; the default, so audio
    // patterns are never dead in the editor, the gallery or thumbnails).

    EMSCRIPTEN_KEEPALIVE
    void setAudioSource(int source) {
        Audio::g_source = (uint8_t)source;
        if (source == Audio::SOURCE_NONE) Audio::set(Audio::Features{});
    }

    static Audio::Analyzer& wasmAnalyzer() {
        static Audio::Analyzer* a = new Audio::Analyzer(22050.0f);
        return *a;
    }

    // Same settings the device takes (WLED AudioReactive names), so the preview of the
    // browser mic behaves like the device would.
    EMSCRIPTEN_KEEPALIVE
    void setAudioConfig(int squelch, int gain, int agc, int limiter, int riseMs, int fallMs, int scale) {
        Audio::Config& c = wasmAnalyzer().cfg;
        c.squelch = (uint8_t)squelch; c.gain = (uint8_t)gain; c.agc = (uint8_t)agc;
        c.limiter = limiter != 0; c.riseMs = (uint16_t)riseMs; c.fallMs = (uint16_t)fallMs;
        c.scale = (uint8_t)scale;
    }

    // Mono float samples in [-1, 1] at `sampleRate` (the app halves 44.1/48 kHz to ~22 kHz).
    EMSCRIPTEN_KEEPALIVE
    void pushAudioSamples(const float* samples, int count, float sampleRate) {
        Audio::Analyzer& a = wasmAnalyzer();
        if (fabsf(a.sampleRate() - sampleRate) > 1.0f) a.setSampleRate(sampleRate);
        if (a.push(samples, count) > 0 && Audio::g_source == Audio::SOURCE_LIVE) Audio::set(a.features());
    }

    // Read one feature for UI meters: 0 volume, 1 volumeRaw, 2 bass, 3 mid, 4 treble, 5 beat,
    // 6 beatPhase, 7 bpm, 8 peakHz, 16..31 bands. Evaluates the simulation at tMs first.
    EMSCRIPTEN_KEEPALIVE
    float getAudioFeature(int index, uint32_t tMs) {
        Audio::tick(tMs);
        const Audio::Features& f = Audio::get();
        switch (index) {
            case 0: return f.volume; case 1: return f.volumeRaw; case 2: return f.bass;
            case 3: return f.mid; case 4: return f.treble; case 5: return f.beat;
            case 6: return f.beatPhase; case 7: return f.bpm; case 8: return f.peakHz;
            default: return (index >= 16 && index < 16 + Audio::kBands) ? f.bands[index - 16] : 0.0f;
        }
    }

    // ========================================
    // MOTION INPUT (native/MotionInput.h)
    // ========================================
    // Source: 0 none (at rest, hanging upright), 1 live (the app pushes a phone's motion
    // sensor below), 2 simulated (a rocking display with taps and shakes; the default).

    EMSCRIPTEN_KEEPALIVE
    void setMotionSource(int source) {
        Motion::g_source = (uint8_t)source;
        if (source != Motion::SOURCE_SIMULATED) Motion::set(Motion::Features{});
    }

    static Motion::Processor& wasmMotion() {
        static Motion::Processor* p = new Motion::Processor();
        return *p;
    }

    // One sample, already in the pattern frame (x right, y DOWN, z toward the viewer):
    // accelerometer in g (reads +1 g UP at rest), rotation rate in deg/s, dt in ms.
    EMSCRIPTEN_KEEPALIVE
    void pushMotionSample(float ax, float ay, float az, float rx, float ry, float rz, float dtMs) {
        const float a[3] = { ax, ay, az }, g[3] = { rx, ry, rz };
        Motion::Processor& p = wasmMotion();
        p.push(a, g, dtMs * 0.001f);
        if (Motion::g_source == Motion::SOURCE_LIVE) Motion::set(p.features());
    }

    // Read one feature for UI: 0 ax, 1 ay, 2 az, 3 dx, 4 dy, 5 dz, 6 angle, 7 motion, 8 spin,
    // 9 tap, 10 rz, 11 taps, 12 shakes. Evaluates the simulation at tMs first.
    EMSCRIPTEN_KEEPALIVE
    float getMotionFeature(int index, uint32_t tMs) {
        Motion::tick(tMs);
        const Motion::Features& f = Motion::get();
        switch (index) {
            case 0: return f.ax; case 1: return f.ay; case 2: return f.az;
            case 3: return f.dx; case 4: return f.dy; case 5: return f.dz;
            case 6: return f.angle; case 7: return f.motion; case 8: return f.spin;
            case 9: return f.tap; case 10: return f.rz;
            case 11: return (float)f.taps; case 12: return (float)f.shakes;
            default: return 0.0f;
        }
    }

    EMSCRIPTEN_KEEPALIVE
    const char* getOperatorName(int index) {
        auto operatorNames = OperatorRegistry::getInstance().getOperatorNames();
        if (index >= 0 && index < (int)operatorNames.size()) {
            // Convert set to vector for indexing
            auto it = operatorNames.begin();
            std::advance(it, index);
            
            // Registry now stores by short names directly
            static std::string buffer;
            buffer = *it;
            return buffer.c_str();
        }
        return nullptr;
    }
    
    EMSCRIPTEN_KEEPALIVE
    const char* getOperatorDisplayName(const char* operatorName) {
        // operatorName is the short name, which is now the registry key
        auto op = OperatorRegistry::getInstance().createOperator(operatorName);
        if (op) {
            static std::string buffer;
            buffer = op->getDisplayName();
            return buffer.c_str();
        }
        return nullptr;
    }
    
    EMSCRIPTEN_KEEPALIVE
    int getOperatorParameterCount(const char* operatorName) {
        // operatorName is the short name, which is now the registry key
        auto op = OperatorRegistry::getInstance().createOperator(operatorName);
        if (op) {
            return op->getParameterInfo().size();
        }
        return 0;
    }
    
    EMSCRIPTEN_KEEPALIVE
    const char* getOperatorParameterInfo(const char* operatorName, int paramIndex) {
        // operatorName is the short name, which is now the registry key
        auto op = OperatorRegistry::getInstance().createOperator(operatorName);
        if (op) {
            auto params = op->getParameterInfo();
            if (paramIndex >= 0 && paramIndex < (int)params.size()) {
                static std::string buffer;
                const auto& param = params[paramIndex];
                
                buffer = std::string("{\"name\":\"") + param.name.c_str() +
                        "\",\"label\":\"" + param.label.c_str() + 
                        "\",\"type\":" + std::to_string((int)param.type);
                
                // Add default value based on type using direct member access
                if (param.type == ParameterInfo::FLOAT) {
                    buffer += ",\"default\":" + std::to_string(param.defaultValue.floatVal);
                    if (param.minValue.type == ParameterValue::FLOAT) {
                        buffer += ",\"min\":" + std::to_string(param.minValue.floatVal);
                    }
                    if (param.maxValue.type == ParameterValue::FLOAT) {
                        buffer += ",\"max\":" + std::to_string(param.maxValue.floatVal);
                    }
                } else if (param.type == ParameterInfo::INT) {
                    buffer += ",\"default\":" + std::to_string(param.defaultValue.intVal);
                    if (param.minValue.type == ParameterValue::INT) {
                        buffer += ",\"min\":" + std::to_string(param.minValue.intVal);
                    }
                    if (param.maxValue.type == ParameterValue::INT) {
                        buffer += ",\"max\":" + std::to_string(param.maxValue.intVal);
                    }
                } else if (param.type == ParameterInfo::BOOL) {
                    buffer += ",\"default\":";
                    buffer += (param.defaultValue.boolVal ? "true" : "false");
                } else if (param.type == ParameterInfo::COLOR) {
                    // Default travels as a "#rrggbb" hex string — what the app's <input type=color> expects.
                    const CRGB& c = param.defaultValue.colorVal;
                    char hex[8];
                    snprintf(hex, sizeof(hex), "#%02x%02x%02x", c.r, c.g, c.b);
                    buffer += std::string(",\"default\":\"") + hex + "\"";
                } else if (param.type == ParameterInfo::SELECT) {
                    // A SELECT is an enum: its value travels as the integer option index.
                    // The default is that index (the label is display-only, in options[]).
                    int defIdx = (param.defaultValue.type == ParameterValue::INT) ? param.defaultValue.intVal : 0;
                    buffer += ",\"default\":" + std::to_string(defIdx);
                    buffer += ",\"options\":[";
                    for (size_t i = 0; i < param.options.size(); i++) {
                        if (i > 0) buffer += ",";
                        buffer += std::string("\"") + param.options[i].c_str() + "\"";
                    }
                    buffer += "]";
                } else if (param.type == ParameterInfo::STRING) {
                    // Text param: default is a JSON-escaped string; maxLen bounds the editor input.
                    std::string esc;
                    for (const char* cp = param.defaultValue.stringVal; *cp; ++cp) {
                        char c = *cp;
                        if (c == '"' || c == '\\') esc += '\\';
                        if (c == '\n') { esc += "\\n"; continue; }
                        esc += c;
                    }
                    // 4096 accommodates flattened SVG-fill polygon blobs (SvgFillOperator),
                    // not just short Text strings.
                    buffer += ",\"default\":\"" + esc + "\",\"maxLen\":4096";
                }
                
                buffer += "}";
                return buffer.c_str();
            }
        }
        return nullptr;
    }
    
    // ========================================
    // OPERATOR INSTANCE MANAGEMENT API
    // ========================================
    
    EMSCRIPTEN_KEEPALIVE
    int createOperatorInstance(const char* operatorName) {
        // operatorName is the short name, which is now the registry key
        auto op = OperatorRegistry::getInstance().createOperator(operatorName);
        if (op) {
            int id = nextOperatorId++;
            
            // Resize vectors if needed
            if (activeOperators.size() <= (size_t)id) {
                activeOperators.resize(id + 1);
            }
            if (operatorParameters.size() <= (size_t)id) {
                operatorParameters.resize(id + 1);
            }
            
            activeOperators[id] = std::move(op);
            printf("Created operator instance %d for %s\n", id, operatorName);
            return id;
        }
        printf("Could not find operator: %s\n", operatorName);
        return -1;
    }
    
    EMSCRIPTEN_KEEPALIVE
    void destroyOperatorInstance(int operatorId) {
        if (operatorId >= 0 && operatorId < (int)activeOperators.size()) {
            activeOperators[operatorId].reset();
            if (operatorId < (int)operatorParameters.size()) {
                operatorParameters[operatorId].clear();
            }
        }
    }
    
    // ========================================
    // PARAMETER SETTING API
    // ========================================
    
    EMSCRIPTEN_KEEPALIVE
    void setOperatorFloatParameter(int operatorId, int paramIndex, float value) {
        if (operatorId >= 0 && operatorId < (int)operatorParameters.size()) {
            if (operatorParameters[operatorId].size() <= (size_t)paramIndex) {
                operatorParameters[operatorId].resize(paramIndex + 1);
            }
            operatorParameters[operatorId][paramIndex] = value;
        }
    }
    
    EMSCRIPTEN_KEEPALIVE
    void setOperatorIntParameter(int operatorId, int paramIndex, int value) {
        if (operatorId >= 0 && operatorId < (int)operatorParameters.size()) {
            if (operatorParameters[operatorId].size() <= (size_t)paramIndex) {
                operatorParameters[operatorId].resize(paramIndex + 1);
            }
            operatorParameters[operatorId][paramIndex] = value;
        }
    }
    
    EMSCRIPTEN_KEEPALIVE
    void setOperatorBoolParameter(int operatorId, int paramIndex, bool value) {
        if (operatorId >= 0 && operatorId < (int)operatorParameters.size()) {
            if (operatorParameters[operatorId].size() <= (size_t)paramIndex) {
                operatorParameters[operatorId].resize(paramIndex + 1);
            }
            operatorParameters[operatorId][paramIndex] = value;
        }
    }
    
    EMSCRIPTEN_KEEPALIVE
    void setOperatorStringParameter(int operatorId, int paramIndex, const char* value) {
        if (operatorId >= 0 && operatorId < (int)operatorParameters.size()) {
            if (operatorParameters[operatorId].size() <= (size_t)paramIndex) {
                operatorParameters[operatorId].resize(paramIndex + 1);
            }
            // A SELECT is an enum read with getInt(). Its value normally arrives as an int
            // (setOperatorIntParameter), but tolerate a string here too: either a numeric
            // index ("2") or a label ("Multiply"). Genuine string params keep the raw string.
            if (operatorId < (int)activeOperators.size() && activeOperators[operatorId]) {
                auto info = activeOperators[operatorId]->getParameterInfo();
                if (paramIndex < (int)info.size() && info[paramIndex].type == ParameterInfo::SELECT) {
                    const auto& opts = info[paramIndex].options;
                    int idx = 0;
                    bool numeric = value[0] != '\0';
                    for (const char* p = value; *p; ++p) if (*p < '0' || *p > '9') { numeric = false; break; }
                    if (numeric) {
                        idx = atoi(value);
                    } else {
                        for (size_t i = 0; i < opts.size(); i++) {
                            if (opts[i] == value) { idx = (int)i; break; }
                        }
                    }
                    operatorParameters[operatorId][paramIndex] = idx;
                    return;
                }
            }
            operatorParameters[operatorId][paramIndex] = std::string(value);
        }
    }
    
    EMSCRIPTEN_KEEPALIVE
    void setOperatorColorParameter(int operatorId, int paramIndex, uint8_t r, uint8_t g, uint8_t b) {
        if (operatorId >= 0 && operatorId < (int)operatorParameters.size()) {
            if (operatorParameters[operatorId].size() <= (size_t)paramIndex) {
                operatorParameters[operatorId].resize(paramIndex + 1);
            }
            operatorParameters[operatorId][paramIndex] = CRGB(r, g, b);
        }
    }

    // ========================================
    // PARAMETER AUTOMATION API
    // ========================================

    EMSCRIPTEN_KEEPALIVE
    void setOperatorModulator(int operatorId, int paramIndex, int shape, float mn, float mx, float period, int seed) {
        if (operatorId < 0 || paramIndex < 0) return;
        if ((int)operatorModulators.size() <= operatorId) operatorModulators.resize(operatorId + 1);
        auto& mods = operatorModulators[operatorId];
        if ((int)mods.size() <= paramIndex) mods.resize(paramIndex + 1);
        // Update the config in place — keep the phase state (st) so frequent param re-syncs
        // don't reset the phase; modulate() shifts the offset when `period` actually changes.
        auto& m = mods[paramIndex];
        m.active = true; m.shape = shape; m.mn = mn; m.mx = mx; m.period = period; m.seed = (uint32_t)seed;
    }

    EMSCRIPTEN_KEEPALIVE
    void clearOperatorModulator(int operatorId, int paramIndex) {
        if (operatorId >= 0 && operatorId < (int)operatorModulators.size() &&
            paramIndex >= 0 && paramIndex < (int)operatorModulators[operatorId].size()) {
            operatorModulators[operatorId][paramIndex].active = false;
        }
    }

    // Standalone evaluation for the editor's live slider readout (no instance needed).
    EMSCRIPTEN_KEEPALIVE
    float evalModulator(int shape, float mn, float mx, float period, uint32_t timestampMs, int seed) {
        return Modulation::modulate(shape, mn, mx, period, timestampMs, (uint32_t)seed);
    }

    // ========================================
    // SIMPLE RENDERING API
    // ========================================
    
    EMSCRIPTEN_KEEPALIVE
    void renderOperator(
        int operatorId,
        CRGB* inputBuffer1,
        CRGB* inputBuffer2,
        CRGB* outputBuffer,
        uint32_t width,
        uint32_t height,
        uint32_t timestampMs,  // Real milliseconds (same units the ESP32 feeds operators directly)
        uint32_t deltaTimeMs
    ) {
        if (operatorId >= 0 && operatorId < (int)activeOperators.size() && activeOperators[operatorId]) {
            Audio::tick(timestampMs); // simulated audio follows the render clock
            Motion::tick(timestampMs); // and so does simulated motion
            static std::vector<ParameterValue> emptyParams;
            auto& parameters = (operatorId < (int)operatorParameters.size()) ?
                operatorParameters[operatorId] :
                emptyParams;

            // Apply any parameter automation over a COPY of the base values (never mutate the
            // stored base). Each modulator carries its own seed (from node id + param name) so
            // simultaneous Random/Perlin automations decorrelate instead of moving in lockstep.
            static std::vector<ParameterValue> eff;
            eff = parameters;
            if (operatorId < (int)operatorModulators.size()) {
                auto& mods = operatorModulators[operatorId];
                auto info = activeOperators[operatorId]->getParameterInfo();
                // A param left at its default may not exist in the base vector; size eff up with
                // defaults so a modulated index is always present (else automation would no-op).
                if ((int)eff.size() < (int)info.size()) {
                    size_t old = eff.size(); eff.resize(info.size());
                    for (size_t k = old; k < info.size(); k++) eff[k] = info[k].defaultValue;
                }
                for (int i = 0; i < (int)mods.size() && i < (int)eff.size(); i++) {
                    if (!mods[i].active) continue;
                    float v = Modulation::modulate(mods[i].st, mods[i].shape, mods[i].mn, mods[i].mx, mods[i].period, timestampMs, mods[i].seed);
                    if (i < (int)info.size() && info[i].type == ParameterInfo::INT) eff[i] = ParameterValue((int)lroundf(v));
                    else eff[i] = ParameterValue(v);
                }
            }

            activeOperators[operatorId]->render(
                inputBuffer1,
                inputBuffer2,
                outputBuffer,
                width,
                height,
                timestampMs,
                deltaTimeMs,
                eff
            );
        }
    }
    
    // Operator status bits (0 = fine); the Code node's are ChromaScript::Status.
    EMSCRIPTEN_KEEPALIVE
    int getOperatorStatus(int operatorId) {
        if (operatorId >= 0 && operatorId < (int)activeOperators.size() && activeOperators[operatorId])
            return activeOperators[operatorId]->getStatus();
        return 0;
    }

    // ========================================
    // BUFFER UTILITY FUNCTIONS
    // ========================================
    
    EMSCRIPTEN_KEEPALIVE
    void clearBuffer(CRGB* buffer, uint32_t numPixels) {
        if (buffer) {
            fill_solid(buffer, numPixels, CRGB::Black);
        }
    }
}

void setup() {
    // Vectors start empty, no initialization needed
}

void loop() {
    // No loop needed for WASM
} 