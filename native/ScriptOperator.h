#pragma once
#include "BaseOperator.h"
#include "OpUtil.h"
#include "ScriptVM.h"
#include "MotionInput.h"
#include "WallClock.h"

// Code - a node programmed in ChromaScript (documentation/CHROMASCRIPT.md).
//
// The app compiles the source to bytecode and stores both on the node: `code` (the bytecode,
// base64) is what runs, here and on the device; `src` (the source) only matters to the app and
// is stripped before a pattern is sent to a device. The program's own controls (`param` lines)
// live in the generic slots p1..p8 (sliders as 0..1, toggles 0/1, choices as an index; the
// compiled code maps them onto the declared range) and c1..c4 (colours), so automation,
// Interact knobs and saving all work exactly as they do for any other node.
class ScriptOperator : public BaseOperator {
    ChromaScript::Machine _vm;
    std::string _loaded;             // the code string _vm was loaded from
    bool _haveFrame = false;
    uint32_t _lastTs = 0;
    std::vector<CRGB> _prev;         // last output, for `prev` (feedback)
    uint32_t _prevW = 0, _prevH = 0;
    std::vector<uint8_t> _pixIds, _pixRegs; // pixel builtins this program reads
    uint32_t _overPixels = 0;        // pixels that ran out of budget this frame
    uint32_t _frameBudget = ChromaScript::Machine::kFrameBudget, _prepBudget = ChromaScript::Machine::kFrameBudget;

    void load(const std::string& code) {
        std::vector<uint8_t> bytes;
        // The text, its bytes and the parsed program are all held at once while loading.
        if (!OpUtil::hasRoom(code.size() * 3)) {
            _vm.load(bytes); _loaded.clear(); // dark, and try again next frame
            return;
        }
        _loaded = code;
        if (code.empty()) { _vm.load(bytes); }
        else if (!ChromaScript::base64Decode(code, bytes)) { _vm.load(std::vector<uint8_t>()); _vm.status = ChromaScript::ST_BAD_CODE; }
        else _vm.load(bytes);
        _haveFrame = false;
        _overPixels = 0;
        _frameBudget = _prepBudget = ChromaScript::Machine::kFrameBudget;
        _prev.clear(); _prevW = _prevH = 0;
        _pixIds.clear(); _pixRegs.clear();
        for (size_t i = 0; i < _vm.prog.builtinId.size(); i++) {
            if (_vm.prog.builtinId[i] < ChromaScript::BI_T) {
                _pixIds.push_back(_vm.prog.builtinId[i]);
                _pixRegs.push_back(_vm.prog.builtinReg[i]);
            }
        }
    }

    static float clockPart(int which) {
        uint32_t e = WallClock::get();
        if (!e) return 0.0f;
        int64_t s = (int64_t)e + (int64_t)WallClock::getTzOffsetMin() * 60;
        int64_t day = ((s % 86400) + 86400) % 86400;
        if (which == 0) return (float)(day / 3600);
        if (which == 1) return (float)((day / 60) % 60);
        return (float)(day % 60);
    }

public:
    int getStatus() const override { return _vm.status; }

    void render(CRGB* in1, CRGB* in2, CRGB* out, uint32_t width, uint32_t height,
                uint32_t timestampMs, uint32_t deltaTimeMs, const std::vector<ParameterValue>& p) override {
        using namespace ChromaScript;
        const uint32_t n = width * height;
        static const std::string kEmpty;
        const std::string& code = (!p.empty() && p[0].type == ParameterValue::STRING) ? p[0].stringVal : kEmpty;
        if (code != _loaded) load(code);
        if (!_vm.prog.ok || n == 0) { OpUtil::fillBlack(out, n); return; }
        _vm.status &= ~ST_BUDGET;

        float slots[8];
        for (int i = 0; i < 8; i++) slots[i] = getFloat(p, 2 + i, 0.0f);
        uint8_t colors[4][3];
        for (int i = 0; i < 4; i++) { CRGB c = getColor(p, 10 + i, CRGB::White); colors[i][0] = c.r; colors[i][1] = c.g; colors[i][2] = c.b; }
        _vm.setParams(slots, colors);

        // Per-render inputs. Several strips render the same frame at different sizes, so only
        // the size-dependent ones change between those calls.
        _vm.setBuiltin(BI_WIDTH, (float)width);
        _vm.setBuiltin(BI_HEIGHT, (float)height);
        _vm.setBuiltin(BI_COUNT, (float)n);
        _vm.layout(width, height);

        OpUtil::Frame fr(width, height);
        Env env;
        env.in1 = in1 ? (const uint8_t*)in1 : nullptr;
        env.in2 = in2 ? (const uint8_t*)in2 : nullptr;
        bool usePrev = (_vm.prog.flags & FLAG_PREV) != 0;
        if (usePrev) {
            if (_prevW != width || _prevH != height) {
                const bool ok = OpUtil::tryAssign(_prev, n, CRGB(0, 0, 0));
                _prevW = ok ? width : 0; _prevH = ok ? height : 0;
            }
            env.prev = _prev.size() == n ? (const uint8_t*)_prev.data() : nullptr; // no memory: reads black
        }
        env.width = width; env.height = height;
        env.cx = fr.cx; env.cy = fr.cy; env.inv = fr.inv;

        // The frame section is stateful (`var`s, arrays): run it once per frame even when the
        // graph is rendered once per strip.
        if (!_haveFrame || timestampMs != _lastTs) {
            float dt = (float)deltaTimeMs * 0.001f;
            if (dt < 0.0f || dt > 0.5f) dt = 0.016f;
            _vm.setBuiltin(BI_T, (float)timestampMs * 0.001f);
            _vm.setBuiltin(BI_DT, dt);
            _vm.setBuiltin(BI_FRAMES, (float)_vm.frames);
            if (_vm.prog.flags & FLAG_AUDIO) {
                const Audio::Features& f = Audio::get();
                _vm.setBuiltin(BI_VOLUME, f.volume); _vm.setBuiltin(BI_BASS, f.bass);
                _vm.setBuiltin(BI_MID, f.mid); _vm.setBuiltin(BI_TREBLE, f.treble);
                _vm.setBuiltin(BI_BEAT, f.beat); _vm.setBuiltin(BI_BEATPHASE, f.beatPhase);
                _vm.setBuiltin(BI_BPM, f.bpm);
            }
            if (_vm.prog.flags & FLAG_MOTION) {
                const Motion::Features& m = Motion::get();
                _vm.setBuiltin(BI_GRAVX, m.dx); _vm.setBuiltin(BI_GRAVY, m.dy); _vm.setBuiltin(BI_GRAVZ, m.dz);
                _vm.setBuiltin(BI_ACCX, m.ax); _vm.setBuiltin(BI_ACCY, m.ay); _vm.setBuiltin(BI_ACCZ, m.az);
                _vm.setBuiltin(BI_TURN, m.angle); _vm.setBuiltin(BI_SHAKING, m.motion);
                _vm.setBuiltin(BI_SPIN, m.spin); _vm.setBuiltin(BI_TAP, m.tap); _vm.setBuiltin(BI_SHAKE, m.shake);
            }
            if (_vm.prog.flags & FLAG_CLOCK) {
                _vm.setBuiltin(BI_HOUR, clockPart(0)); _vm.setBuiltin(BI_MINUTE, clockPart(1)); _vm.setBuiltin(BI_SECOND, clockPart(2));
            }
            if (!_haveFrame) _vm.run(SEC_INIT, &env); // `var` starting values, once per load
            _frameBudget = Machine::nextFrameBudget(_frameBudget, _vm.run(SEC_FRAME, &env, _frameBudget));
            _overPixels = 0;
            _vm.frames++;
            _haveFrame = true;
            _lastTs = timestampMs;
        }

        _prepBudget = Machine::nextFrameBudget(_prepBudget, _vm.run(SEC_PREP, &env, _prepBudget));

        const size_t nb = _pixIds.size();
        const float invW = width > 1 ? 1.0f / (float)(width - 1) : 0.0f;
        const float invH = height > 1 ? 1.0f / (float)(height - 1) : 0.0f;
        uint32_t i = 0;
        uint32_t limit = Machine::pixelBudget(_overPixels, n);
        for (uint32_t y = 0; y < height; y++) {
            const float v = fr.v(y);
            for (uint32_t x = 0; x < width; x++, i++) {
                const float u = fr.u(x);
                for (size_t b = 0; b < nb; b++) {
                    float val;
                    switch (_pixIds[b]) {
                        case BI_X: val = width > 1 ? (float)x * invW : 0.5f; break;
                        case BI_Y: val = height > 1 ? (float)y * invH : 0.5f; break;
                        case BI_U: val = u; break;
                        case BI_V: val = v; break;
                        case BI_I: val = (float)i; break;
                        case BI_PX: val = (float)x; break;
                        case BI_PY: val = (float)y; break;
                        case BI_STX: val = u * 0.5f + 0.5f; break;
                        case BI_STY: val = v * 0.5f + 0.5f; break;
                        default: val = 0.0f;
                    }
                    _vm.R[_pixRegs[b]] = val;
                }
                _vm.out[0] = _vm.out[1] = _vm.out[2] = 0.0f;
                if (!_vm.run(SEC_PIXEL, &env, limit)) {
                    _vm.out[0] = _vm.out[1] = _vm.out[2] = 0.0f;
                    limit = Machine::pixelBudget(++_overPixels, n);
                }
                out[i] = CRGB(OpUtil::to8(_vm.out[0]), OpUtil::to8(_vm.out[1]), OpUtil::to8(_vm.out[2]));
            }
        }
        if (usePrev && _prev.size() == n) for (uint32_t k = 0; k < n; k++) _prev[k] = out[k];
    }

    const char* getName() const override { return "script"; }
    const char* getDisplayName() const override { return "Code"; }
    std::vector<ParameterInfo> getParameterInfo() const override {
        std::vector<ParameterInfo> v;
        v.push_back(ParameterInfo("code", "Code", ParameterInfo::STRING, ""));
        v.push_back(ParameterInfo("src", "Source", ParameterInfo::STRING, ""));
        static const char* pn[8] = { "p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8" };
        static const char* pl[8] = { "Param 1", "Param 2", "Param 3", "Param 4", "Param 5", "Param 6", "Param 7", "Param 8" };
        for (int i = 0; i < 8; i++) v.push_back(ParameterInfo(pn[i], pl[i], ParameterInfo::FLOAT, 0.0f, 0.0f, 1.0f));
        static const char* cn[4] = { "c1", "c2", "c3", "c4" };
        static const char* cl[4] = { "Color 1", "Color 2", "Color 3", "Color 4" };
        for (int i = 0; i < 4; i++) v.push_back(ParameterInfo(cn[i], cl[i], ParameterInfo::COLOR, CRGB(255, 255, 255)));
        return v;
    }
};
REGISTER_OPERATOR(ScriptOperator);
