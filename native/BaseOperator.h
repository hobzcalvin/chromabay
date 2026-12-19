#pragma once

#include <FastLED.h>
#include <vector>
#include <string>
#include <cstring>
#include <map>
#include <functional>
#include <set>
#include <memory>
#ifndef ESP32_BUILD
#include <emscripten/emscripten.h>
#endif

// ESP32-compatible parameter value (replacement for std::variant)
struct ParameterValue {
    enum Type { FLOAT, INT, BOOL, STRING, COLOR } type;
    union {
        float floatVal;
        int intVal;
        bool boolVal;
        CRGB colorVal;
    };
    std::string stringVal; // String outside union
    
    ParameterValue() : type(FLOAT), floatVal(0.0f) {}
    ParameterValue(float f) : type(FLOAT), floatVal(f) {}
    ParameterValue(int i) : type(INT), intVal(i) {}
    ParameterValue(bool b) : type(BOOL), boolVal(b) {}
    ParameterValue(CRGB c) : type(COLOR), colorVal(c) {}
    ParameterValue(const std::string& s) : type(STRING), stringVal(s) {}
    ParameterValue(const char* s) : type(STRING), stringVal(s) {}
    
    // Copy constructor
    ParameterValue(const ParameterValue& other) : type(other.type), stringVal(other.stringVal) {
        switch(type) {
            case FLOAT: floatVal = other.floatVal; break;
            case INT: intVal = other.intVal; break;
            case BOOL: boolVal = other.boolVal; break;
            case COLOR: colorVal = other.colorVal; break;
            case STRING: break; // already copied stringVal
        }
    }
    
    // Assignment operator
    ParameterValue& operator=(const ParameterValue& other) {
        if (this != &other) {
            type = other.type;
            stringVal = other.stringVal;
            switch(type) {
                case FLOAT: floatVal = other.floatVal; break;
                case INT: intVal = other.intVal; break;
                case BOOL: boolVal = other.boolVal; break;
                case COLOR: colorVal = other.colorVal; break;
                case STRING: break; // already copied stringVal
            }
        }
        return *this;
    }
};

// Parameter metadata. Plain data on purpose: every operator's getParameterInfo() then compiles
// to a copy of a small constant table instead of building std::strings and vectors (that
// construction code was ~90 KB of firmware across the operators).

// A name, label or option text: a string literal, compared by content (never by pointer).
struct ParamName {
    const char* s;
    ParamName(const char* str = "") : s(str) {}
    const char* c_str() const { return s; }
    bool operator==(const char* o) const { return strcmp(s, o) == 0; }
    bool operator==(const std::string& o) const { return o == s; }
    bool operator!=(const char* o) const { return !(*this == o); }
};
inline bool operator==(const std::string& a, const ParamName& b) { return a == b.s; }
inline std::string operator+(const std::string& a, const ParamName& b) { return a + b.s; }

// A SELECT's option labels: a static array (see PARAM_OPTIONS).
struct ParamOptions {
    const char* const* items;
    size_t count;
    ParamOptions() : items(nullptr), count(0) {}
    ParamOptions(const char* const* i, size_t n) : items(i), count(n) {}
    size_t size() const { return count; }
    bool empty() const { return count == 0; }
    ParamName operator[](size_t i) const { return ParamName(items[i]); }
};
// PARAM_OPTIONS("Normal", "Add") → the labels as a static array, no allocation.
#define PARAM_OPTIONS(...) ([]() -> ParamOptions { \
    static const char* const o_[] = { __VA_ARGS__ }; return ParamOptions(o_, sizeof(o_) / sizeof(o_[0])); }())

// A default / min / max: like ParameterValue but without its std::string (text defaults are
// literals), so it's trivially copyable. Converts to ParameterValue where a value is needed.
struct ParamLiteral {
    ParameterValue::Type type;
    union {
        float floatVal;
        int intVal;
        bool boolVal;
        CRGB colorVal;
    };
    const char* stringVal;
    ParamLiteral() : type(ParameterValue::FLOAT), floatVal(0.0f), stringVal("") {}
    ParamLiteral(float f) : type(ParameterValue::FLOAT), floatVal(f), stringVal("") {}
    ParamLiteral(double f) : type(ParameterValue::FLOAT), floatVal((float)f), stringVal("") {}
    ParamLiteral(int i) : type(ParameterValue::INT), intVal(i), stringVal("") {}
    ParamLiteral(bool b) : type(ParameterValue::BOOL), boolVal(b), stringVal("") {}
    ParamLiteral(CRGB c) : type(ParameterValue::COLOR), colorVal(c), stringVal("") {}
    ParamLiteral(const char* str) : type(ParameterValue::STRING), floatVal(0.0f), stringVal(str) {}
    operator ParameterValue() const {
        switch (type) {
            case ParameterValue::INT: return ParameterValue(intVal);
            case ParameterValue::BOOL: return ParameterValue(boolVal);
            case ParameterValue::COLOR: return ParameterValue(colorVal);
            case ParameterValue::STRING: return ParameterValue(stringVal);
            default: return ParameterValue(floatVal);
        }
    }
};

struct ParameterInfo {
    ParamName name;
    ParamName label;
    enum Type { FLOAT, INT, BOOL, COLOR, SELECT, STRING } type; // STRING last: keeps existing values stable
    ParamLiteral defaultValue;
    ParamLiteral minValue;
    ParamLiteral maxValue;
    ParamOptions options; // For SELECT type

    ParameterInfo(const char* n, const char* l, Type t, ParamLiteral def)
        : name(n), label(l), type(t), defaultValue(def) {}

    ParameterInfo(const char* n, const char* l, Type t, ParamLiteral def,
                  ParamLiteral min, ParamLiteral max)
        : name(n), label(l), type(t), defaultValue(def), minValue(min), maxValue(max) {}

    ParameterInfo(const char* n, const char* l, Type t, ParamLiteral def, ParamOptions opts)
        : name(n), label(l), type(t), defaultValue(def), options(opts) {}
};

// Base class for all LED operators
class BaseOperator {
public:
    BaseOperator() = default;
    virtual ~BaseOperator() = default;

    // Main render function - output buffer moved to end
    virtual void render(
        CRGB* inputBuffer1,
        CRGB* inputBuffer2,
        CRGB* outputBuffer,
        uint32_t width,
        uint32_t height,
        uint32_t timestampMs,
        uint32_t deltaTimeMs,
        const std::vector<ParameterValue>& parameters
    ) = 0;

    // Metadata functions
    virtual const char* getName() const = 0; // Short lowercase name for serialization/lookups
    virtual const char* getDisplayName() const = 0;
    virtual std::vector<ParameterInfo> getParameterInfo() const = 0;
    // Operator-specific status bits for the app (0 = fine). The Code node reports bad bytecode
    // and runaway loops here (ChromaScript::Status).
    virtual int getStatus() const { return 0; }
    
    // Integrated animation phase. Operators that used `timestampMs * rate` should instead call
    // advancePhase(deltaTimeMs, rate) and use the returned value. This accumulates ∫rate·dt, which
    // equals timestampMs*rate while `rate` is constant (identical look), but changing rate — by a
    // slider or by automation — moves it CONTINUOUSLY instead of jumping by timestampMs*Δrate.
    // Per-instance state; persists across frames, resets when the operator is created.
    float advancePhase(uint32_t deltaTimeMs, float ratePerSec) {
        float dt = (float)deltaTimeMs * 0.001f;
        if (dt < 0.0f || dt > 0.5f) dt = 0.016f; // guard first-frame / clock-wrap deltas
        _phase += dt * ratePerSec;
        return _phase;
    }

    // Helper functions for parameter access (ESP32-compatible, no templates)

    float getFloat(const std::vector<ParameterValue>& params, size_t index, float defaultVal = 0.0f) const {
        if (index >= params.size()) return defaultVal;
        const ParameterValue& param = params[index];
        if (param.type == ParameterValue::FLOAT) return param.floatVal;
        if (param.type == ParameterValue::INT) return (float)param.intVal;
        return defaultVal;
    }
    
    int getInt(const std::vector<ParameterValue>& params, size_t index, int defaultVal = 0) const {
        if (index >= params.size()) return defaultVal;
        const ParameterValue& param = params[index];
        if (param.type == ParameterValue::INT) return param.intVal;
        if (param.type == ParameterValue::FLOAT) return (int)param.floatVal;
        return defaultVal;
    }
    
    bool getBool(const std::vector<ParameterValue>& params, size_t index, bool defaultVal = false) const {
        if (index >= params.size()) return defaultVal;
        const ParameterValue& param = params[index];
        if (param.type == ParameterValue::BOOL) return param.boolVal;
        // The app may send a boolean param as a 0/1 number, so accept numeric too.
        if (param.type == ParameterValue::INT) return param.intVal != 0;
        if (param.type == ParameterValue::FLOAT) return param.floatVal != 0.0f;
        return defaultVal;
    }
    
    std::string getString(const std::vector<ParameterValue>& params, size_t index, const std::string& defaultVal = "") const {
        if (index >= params.size()) return defaultVal;
        const ParameterValue& param = params[index];
        if (param.type == ParameterValue::STRING) return param.stringVal;
        return defaultVal;
    }
    
    CRGB getColor(const std::vector<ParameterValue>& params, size_t index, CRGB defaultVal = CRGB::Black) const {
        if (index >= params.size()) return defaultVal;
        const ParameterValue& param = params[index];
        if (param.type == ParameterValue::COLOR) return param.colorVal;
        return defaultVal;
    }

    // Fractal (fBm) noise: sum `octaves` of FastLED's inoise8 at doubling frequency and
    // halving amplitude. 1 octave == plain Perlin; more octaves add natural fractal
    // detail (clouds/turbulence). Returns 0..255, centered ~128.
    static uint8_t fbm8(uint32_t x, uint32_t y, uint32_t z, int octaves) {
        if (octaves < 1) octaves = 1;
        if (octaves > 6) octaves = 6;
        long total = 0, norm = 0, amp = 128;
        for (int o = 0; o < octaves && amp > 0; o++) {
            total += ((int)inoise8(x, y, z) - 128) * amp;
            norm += amp;
            amp >>= 1;
            x <<= 1; y <<= 1; z <<= 1;
        }
        if (norm == 0) norm = 1;
        int v = 128 + (int)(total / norm);
        return (uint8_t)(v < 0 ? 0 : (v > 255 ? 255 : v));
    }

protected:
    float _phase = 0.0f; // accumulated animation phase (see advancePhase)
};

// Operator factory function type (using unique_ptr)
using OperatorFactory = std::function<std::unique_ptr<BaseOperator>()>;

// Operator registry class - singleton pattern
class OperatorRegistry {
private:
    std::map<std::string, std::function<std::unique_ptr<BaseOperator>()>> creators;
    
    OperatorRegistry() {
        // Operators register themselves automatically via REGISTER_OPERATOR macro
    }
    
public:
    static OperatorRegistry& getInstance() {
        static OperatorRegistry instance;
        return instance;
    }
    
    template<typename T>
    void registerOperator(const std::string& name) {
        creators[name] = []() -> std::unique_ptr<BaseOperator> { return std::unique_ptr<BaseOperator>(new T()); };
    }
    
    std::unique_ptr<BaseOperator> createOperator(const std::string& name) {
        auto it = creators.find(name);
        if (it != creators.end()) {
            return it->second();
        }
        return nullptr;
    }
    
    std::set<std::string> getOperatorNames() const {
        std::set<std::string> names;
        for (const auto& pair : creators) {
            names.insert(pair.first);
        }
        return names;
    }
    
    int getOperatorCount() const {
        return creators.size();
    }
};

// Auto-registration helper class
template<typename T>
class OperatorRegistrar {
public:
    OperatorRegistrar(const std::string& /* className */) {
        // Create a temporary instance to get the short name
        T temp;
        std::string shortName = temp.getName();
        OperatorRegistry::getInstance().registerOperator<T>(shortName);
    }
};

// Macro for easy operator registration
#define REGISTER_OPERATOR(ClassName) static OperatorRegistrar<ClassName> g_##ClassName##_registrar(#ClassName)