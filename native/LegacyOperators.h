#pragma once

// Retired operator types, and what loads in their place.
//
// Several small operators were folded into a bigger one (Radial Rainbow into Rainbow, Hue
// Rotate / Invert / Posterize into Color Adjust, ...). Patterns saved before that still name
// the old type, in the app's library, in the cloud and on boards' flash, so whoever loads a
// pattern maps an old node onto its replacement:
//   - the type becomes `to`;
//   - each parameter (in "p", "m" and the app's "x") named in `renames` takes its new name;
//   - every `fixed` parameter starts at that value instead of the new operator's default
//     (a stored value, after renaming, still wins). That's what selects the right mode, and
//     restores old defaults that differ from the new ones (Hue Rotate's speed 30 vs Color
//     Adjust's hue speed 0), so a node that relied on a default looks the same.
// The replacement renders a migrated node exactly as the old operator did.
//
// The app keeps the same table in src/lib/legacyOperators.ts; a test checks the two match.
// Entries are never removed: boards can hold a pattern from any app version.

#include <cstring>

struct LegacyParamValue { const char* name; float value; };
struct LegacyParamRename { const char* from; const char* to; };

struct LegacyOperator {
    const char* from;
    const char* to;
    const LegacyParamRename* renames; // terminated by { nullptr, nullptr }
    const LegacyParamValue* fixed;    // terminated by { nullptr, 0 }
};

namespace legacy_ops {
static const LegacyParamRename kNoRenames[] = { { nullptr, nullptr } };

// LEGACY radial_rainbow -> rainbow
static const LegacyParamValue kRadialRainbowFixed[] = { { "style", 1 }, { nullptr, 0 } };
// LEGACY huegray -> lumahue
static const LegacyParamValue kHueGrayFixed[] = { { "direction", 1 }, { nullptr, 0 } };
// LEGACY huerotate -> coloradjust
static const LegacyParamRename kHueRotateRenames[] = { { "speed", "hue_speed" }, { "offset", "hue" }, { nullptr, nullptr } };
static const LegacyParamValue kHueRotateFixed[] = { { "hue_speed", 30 }, { nullptr, 0 } };
// LEGACY invert -> coloradjust
static const LegacyParamRename kInvertRenames[] = { { "amount", "invert" }, { nullptr, nullptr } };
static const LegacyParamValue kInvertFixed[] = { { "invert", 1 }, { nullptr, 0 } };
// LEGACY posterize -> coloradjust
static const LegacyParamRename kPosterizeRenames[] = { { "levels", "posterize" }, { nullptr, nullptr } };
static const LegacyParamValue kPosterizeFixed[] = { { "posterize", 3 }, { nullptr, 0 } };
// LEGACY scroll -> tile
static const LegacyParamRename kScrollRenames[] = { { "speed", "scroll" }, { nullptr, nullptr } };
static const LegacyParamValue kScrollFixed[] = { { "tilesX", 1 }, { "tilesY", 1 }, { "scroll", 30 }, { nullptr, 0 } };

static const LegacyOperator kTable[] = {
    { "radial_rainbow", "rainbow",     kNoRenames,        kRadialRainbowFixed },
    { "huegray",        "lumahue",     kNoRenames,        kHueGrayFixed },
    { "huerotate",      "coloradjust", kHueRotateRenames, kHueRotateFixed },
    { "invert",         "coloradjust", kInvertRenames,    kInvertFixed },
    { "posterize",      "coloradjust", kPosterizeRenames, kPosterizeFixed },
    { "scroll",         "tile",        kScrollRenames,    kScrollFixed },
};
} // namespace legacy_ops

// The entry for a retired type, or nullptr for a current one.
inline const LegacyOperator* findLegacyOperator(const char* type) {
    for (const auto& e : legacy_ops::kTable) if (strcmp(e.from, type) == 0) return &e;
    return nullptr;
}

// A parameter's current name (unchanged when the entry doesn't rename it, or there's no entry).
inline const char* legacyParamName(const LegacyOperator* lo, const char* name) {
    if (!lo) return name;
    for (const LegacyParamRename* r = lo->renames; r->from; r++) if (strcmp(r->from, name) == 0) return r->to;
    return name;
}
