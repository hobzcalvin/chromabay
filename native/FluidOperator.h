#pragma once

#include "BaseOperator.h"
#include "OpUtil.h"
#include "MotionInput.h"
#include <cmath>
#include <vector>
#include <algorithm>

// Fluid - a liquid that sloshes the way the device is tipped and splashes when it's shaken.
// A small FLIP simulation (the particle/grid method behind the well-known LED fluid pendants and
// Matthias Müller's "Ten Minute Physics" FLIP demo): particles carry the water and its color, a
// coarse grid makes it incompressible. Gravity is Motion::g_features' apparent gravity.
//
// The grid is the pixel grid, capped at 32 x 32 cells (larger canvases simulate at a coarser
// resolution and are drawn smooth), or coarser still where memory is short. About two particles
// per filled cell.
//
// Rain keeps it from sitting still: each drop takes the particles at the pool's surface and
// drops them back in from the far side as a blob, along "down" (so the amount of water stays the
// same). They splash on landing: foam in Water, a new hue per drop in Rainbow.
class FluidOperator : public BaseOperator {
    struct P { float x, y, vx, vy; uint8_t hue; float age; }; // age: seconds since it last fell as rain
    static const int MAXN = 32;          // grid cells per side
    static const int MAXP = 1100;

    int _nx = 0, _ny = 0;                // grid size
    uint32_t _w = 0, _h = 0;             // canvas size
    float _scale = 1.0f;                 // canvas pixels per grid cell
    std::vector<P> _p;
    std::vector<float> _u, _v, _du, _dv, _wu, _wv, _pu, _pv; // MAC faces: u (nx+1) x ny, v nx x (ny+1)
    std::vector<float> _dens;            // particles per cell (for drift correction)
    std::vector<uint8_t> _fluid;         // cell holds water
    std::vector<uint16_t> _cellStart, _cellIdx; // particle binning for separation
    std::vector<float> _acc;             // drawing: per grid cell weight, r, g, b
    float _rest = 0.0f;                  // rest density (particles per fluid cell)
    uint32_t _rng = 0x1234567u;

    float rnd() { _rng ^= _rng << 13; _rng ^= _rng >> 17; _rng ^= _rng << 5; return (float)(_rng & 0xFFFFFF) / 16777216.0f; }
    int U(int i, int j) const { return j * (_nx + 1) + i; }
    int V(int i, int j) const { return j * _nx + i; }

    static int wanted(float amount, int cells) { // two particles per filled cell
        const int n = (int)lroundf(amount * (float)cells * 2.0f);
        return n > MAXP ? MAXP : (n < 0 ? 0 : n);
    }

    // Room for n particles (and the index lists as long as they are)?
    bool reserveParticles(int n) {
        return OpUtil::tryReserve(_p, (size_t)n) && OpUtil::tryReserve(_cellIdx, (size_t)n) &&
               OpUtil::tryReserve(_order, (size_t)n);
    }

    void release() {
        for (std::vector<float>* f : { &_u, &_v, &_du, &_dv, &_wu, &_wv, &_pu, &_pv, &_dens, &_acc }) std::vector<float>().swap(*f);
        for (std::vector<uint16_t>* i : { &_cellStart, &_cellIdx, &_cellIdxFill, &_order }) std::vector<uint16_t>().swap(*i);
        std::vector<uint8_t>().swap(_fluid);
        std::vector<P>().swap(_p);
        _w = _h = 0;
    }

    // Set up for a w x h canvas with a grid of at most `maxCells` per side. False (holding
    // nothing) when there isn't memory for all of it.
    bool setup(uint32_t w, uint32_t h, int maxCells, float amount) {
        uint32_t big = w > h ? w : h;
        _scale = big > (uint32_t)maxCells ? (float)big / (float)maxCells : 1.0f;
        _nx = (int)ceilf((float)w / _scale); _ny = (int)ceilf((float)h / _scale);
        if (_nx < 1) _nx = 1;
        if (_ny < 1) _ny = 1;
        const size_t nu = (size_t)(_nx + 1) * _ny, nv = (size_t)_nx * (_ny + 1), nc = (size_t)_nx * _ny;
        _p.clear();
        _rest = 0.0f;
        bool ok = reserveParticles(wanted(amount, (int)nc)); // the biggest block first
        ok = ok && OpUtil::tryAssign(_acc, nc * 4, 0.0f);
        for (std::vector<float>* f : { &_u, &_du, &_wu, &_pu }) ok = ok && OpUtil::tryAssign(*f, nu, 0.0f);
        for (std::vector<float>* f : { &_v, &_dv, &_wv, &_pv }) ok = ok && OpUtil::tryAssign(*f, nv, 0.0f);
        ok = ok && OpUtil::tryAssign(_dens, nc, 0.0f) && OpUtil::tryAssign(_fluid, nc, (uint8_t)0);
        ok = ok && OpUtil::tryAssign(_cellStart, nc + 1, (uint16_t)0) && OpUtil::tryAssign(_cellIdxFill, nc, (uint16_t)0);
        if (!ok) { release(); return false; }
        _w = w; _h = h;
        return true;
    }

    // A full 32 x 32 simulation takes about 85 KB, more than a classic ESP32 may have left.
    // Short of memory, simulate on a coarser grid (drawn smooth, like a big canvas).
    bool reset(uint32_t w, uint32_t h, float amount) {
        release();
        for (int cells : { MAXN + 0, 24, 16, 12, 8 }) if (setup(w, h, cells, amount)) return true;
        return false;
    }

    // Grow or shrink to `want` particles. New ones start as a block at the "bottom" (+y).
    void setCount(int want) {
        if (want > MAXP) want = MAXP;
        if (want < 0) want = 0;
        if ((int)_p.size() > want) { _p.resize((size_t)want); return; }
        // More water than was set up for, and no memory for it: keep what there is.
        if (!reserveParticles(want)) return;
        const float spacing = 0.7071f; // two per cell
        const int perRow = (int)((float)_nx / spacing);
        int k = (int)_p.size();
        while ((int)_p.size() < want) {
            P q;
            int row = k / (perRow > 0 ? perRow : 1), col = k % (perRow > 0 ? perRow : 1);
            q.x = (col + 0.5f) * spacing + (rnd() - 0.5f) * 0.1f;
            q.y = (float)_ny - (row + 0.5f) * spacing + (rnd() - 0.5f) * 0.1f;
            if (q.y < 0.3f) q.y = 0.3f + rnd() * ((float)_ny - 0.6f);
            if (q.x > (float)_nx - 0.3f) q.x = 0.3f + rnd() * ((float)_nx - 0.6f);
            q.vx = q.vy = 0.0f;
            q.age = 1e3f;
            // Hue by where it started across the display, so the rainbow begins in bands.
            q.hue = (uint8_t)(q.x / (float)_nx * 220.0f);
            _p.push_back(q);
            k++;
        }
    }

    void separate(float minDist) {
        const int nc = _nx * _ny;
        // Bin particles by cell (counting sort).
        for (int c = 0; c <= nc; c++) _cellStart[c] = 0;
        for (const P& q : _p) {
            int i = (int)q.x, j = (int)q.y;
            i = i < 0 ? 0 : (i >= _nx ? _nx - 1 : i); j = j < 0 ? 0 : (j >= _ny ? _ny - 1 : j);
            _cellStart[j * _nx + i]++;
        }
        uint16_t run = 0;
        for (int c = 0; c < nc; c++) { uint16_t n = _cellStart[c]; _cellStart[c] = run; run += n; }
        _cellStart[nc] = run;
        _cellIdx.resize(_p.size());
        std::vector<uint16_t>& fill = _cellIdxFill;
        fill.assign(_cellStart.begin(), _cellStart.end() - 1);
        for (size_t k = 0; k < _p.size(); k++) {
            int i = (int)_p[k].x, j = (int)_p[k].y;
            i = i < 0 ? 0 : (i >= _nx ? _nx - 1 : i); j = j < 0 ? 0 : (j >= _ny ? _ny - 1 : j);
            _cellIdx[fill[j * _nx + i]++] = (uint16_t)k;
        }
        const float md2 = minDist * minDist;
        for (size_t a = 0; a < _p.size(); a++) {
            P& pa = _p[a];
            int ci = (int)pa.x, cj = (int)pa.y;
            for (int j = cj - 1; j <= cj + 1; j++) {
                if (j < 0 || j >= _ny) continue;
                for (int i = ci - 1; i <= ci + 1; i++) {
                    if (i < 0 || i >= _nx) continue;
                    const int c = j * _nx + i;
                    for (int s = _cellStart[c]; s < _cellStart[c + 1]; s++) {
                        const uint16_t b = _cellIdx[s];
                        if (b <= a) continue;
                        P& pb = _p[b];
                        float dx = pb.x - pa.x, dy = pb.y - pa.y;
                        float d2 = dx * dx + dy * dy;
                        if (d2 >= md2 || d2 == 0.0f) continue;
                        float d = sqrtf(d2);
                        float push = 0.5f * (minDist - d) / d;
                        dx *= push; dy *= push;
                        pa.x -= dx; pa.y -= dy; pb.x += dx; pb.y += dy;
                    }
                }
            }
        }
    }
    std::vector<uint16_t> _cellIdxFill;

    // Splat a particle quantity onto a face grid with bilinear weights. (ox, oy) = where the
    // grid's sample (0,0) sits in cell units; gw x gh samples.
    template <typename F>
    void forCorners(float x, float y, float ox, float oy, int gw, int gh, F f) {
        float fx = x - ox, fy = y - oy;
        int i0 = (int)floorf(fx), j0 = (int)floorf(fy);
        float tx = fx - (float)i0, ty = fy - (float)j0;
        if (i0 < 0) { i0 = 0; tx = 0.0f; } else if (i0 >= gw - 1) { i0 = gw - 2; tx = 1.0f; }
        if (j0 < 0) { j0 = 0; ty = 0.0f; } else if (j0 >= gh - 1) { j0 = gh - 2; ty = 1.0f; }
        if (gw < 2) { i0 = 0; tx = 0.0f; }
        if (gh < 2) { j0 = 0; ty = 0.0f; }
        f(i0, j0, (1 - tx) * (1 - ty));
        if (gw > 1) f(i0 + 1, j0, tx * (1 - ty));
        if (gh > 1) f(i0, j0 + 1, (1 - tx) * ty);
        if (gw > 1 && gh > 1) f(i0 + 1, j0 + 1, tx * ty);
    }

    void simulate(float dt, float gx, float gy, float flip) {
        const float r = 0.3f;
        // 1. Gravity + move.
        for (P& q : _p) {
            q.vx += gx * dt; q.vy += gy * dt;
            q.x += q.vx * dt; q.y += q.vy * dt;
        }
        // 2. Keep particles apart (stops them collapsing into a few cells).
        separate(2.0f * r);
        // 3. Walls.
        const float xMax = (float)_nx - r, yMax = (float)_ny - r;
        for (P& q : _p) {
            if (q.x < r) { q.x = r; if (q.vx < 0) q.vx = 0; }
            if (q.x > xMax) { q.x = xMax; if (q.vx > 0) q.vx = 0; }
            if (q.y < r) { q.y = r; if (q.vy < 0) q.vy = 0; }
            if (q.y > yMax) { q.y = yMax; if (q.vy > 0) q.vy = 0; }
            if (_nx == 1) q.x = 0.5f;
            if (_ny == 1) q.y = 0.5f;
        }
        // 4. Particles -> grid. u lives at (i, j+0.5), v at (i+0.5, j).
        std::fill(_u.begin(), _u.end(), 0.0f); std::fill(_wu.begin(), _wu.end(), 0.0f);
        std::fill(_v.begin(), _v.end(), 0.0f); std::fill(_wv.begin(), _wv.end(), 0.0f);
        std::fill(_dens.begin(), _dens.end(), 0.0f); std::fill(_fluid.begin(), _fluid.end(), 0);
        for (const P& q : _p) {
            forCorners(q.x, q.y, 0.0f, 0.5f, _nx + 1, _ny, [&](int i, int j, float w) { _u[U(i, j)] += q.vx * w; _wu[U(i, j)] += w; });
            forCorners(q.x, q.y, 0.5f, 0.0f, _nx, _ny + 1, [&](int i, int j, float w) { _v[V(i, j)] += q.vy * w; _wv[V(i, j)] += w; });
            forCorners(q.x, q.y, 0.5f, 0.5f, _nx, _ny, [&](int i, int j, float w) { _dens[j * _nx + i] += w; });
            int ci = (int)q.x, cj = (int)q.y;
            if (ci >= 0 && ci < _nx && cj >= 0 && cj < _ny) _fluid[cj * _nx + ci] = 1;
        }
        for (size_t k = 0; k < _u.size(); k++) if (_wu[k] > 0) _u[k] /= _wu[k];
        for (size_t k = 0; k < _v.size(); k++) if (_wv[k] > 0) _v[k] /= _wv[k];
        // Walls: no flow through the outer faces.
        for (int j = 0; j < _ny; j++) { _u[U(0, j)] = 0; _u[U(_nx, j)] = 0; }
        for (int i = 0; i < _nx; i++) { _v[V(i, 0)] = 0; _v[V(i, _ny)] = 0; }
        if (_rest == 0.0f) {
            float sum = 0; int cnt = 0;
            for (int c = 0; c < _nx * _ny; c++) if (_dens[c] > 0) { sum += _dens[c]; cnt++; }
            if (cnt > 0) _rest = sum / (float)cnt;
        }
        _pu = _u; _pv = _v;
        // 5. Incompressibility (Gauss-Seidel, over-relaxed), with a push out of over-dense cells.
        const int iters = 25;
        const float over = 1.9f, kDrift = 1.0f;
        for (int it = 0; it < iters; it++) {
            for (int j = 0; j < _ny; j++) for (int i = 0; i < _nx; i++) {
                if (!_fluid[j * _nx + i]) continue;
                const float sl = i > 0 ? 1.0f : 0.0f, sr = i < _nx - 1 ? 1.0f : 0.0f;
                const float st = j > 0 ? 1.0f : 0.0f, sb = j < _ny - 1 ? 1.0f : 0.0f;
                const float s = sl + sr + st + sb;
                if (s == 0.0f) continue;
                float div = _u[U(i + 1, j)] - _u[U(i, j)] + _v[V(i, j + 1)] - _v[V(i, j)];
                if (_rest > 0.0f) {
                    const float comp = _dens[j * _nx + i] - _rest;
                    if (comp > 0.0f) div -= kDrift * comp;
                }
                const float pr = -div / s * over;
                _u[U(i, j)] -= sl * pr; _u[U(i + 1, j)] += sr * pr;
                _v[V(i, j)] -= st * pr; _v[V(i, j + 1)] += sb * pr;
            }
        }
        // 6. Grid -> particles: FLIP (add the grid's change) blended with PIC (take the grid's value).
        for (size_t k = 0; k < _u.size(); k++) _du[k] = _u[k] - _pu[k];
        for (size_t k = 0; k < _v.size(); k++) _dv[k] = _v[k] - _pv[k];
        for (P& q : _p) {
            float pic = 0, dlt = 0, ws = 0;
            forCorners(q.x, q.y, 0.0f, 0.5f, _nx + 1, _ny, [&](int i, int j, float w) {
                if (_wu[U(i, j)] <= 0) return; pic += _u[U(i, j)] * w; dlt += _du[U(i, j)] * w; ws += w; });
            if (ws > 0) { pic /= ws; dlt /= ws; q.vx = flip * (q.vx + dlt) + (1 - flip) * pic; }
            pic = 0; dlt = 0; ws = 0;
            forCorners(q.x, q.y, 0.5f, 0.0f, _nx, _ny + 1, [&](int i, int j, float w) {
                if (_wv[V(i, j)] <= 0) return; pic += _v[V(i, j)] * w; dlt += _dv[V(i, j)] * w; ws += w; });
            if (ws > 0) { pic /= ws; dlt /= ws; q.vy = flip * (q.vy + dlt) + (1 - flip) * pic; }
        }
    }

    float _rainAcc = 0.0f;               // drops owed (fractional)
    std::vector<uint16_t> _order;        // scratch: particle indices, for picking a drop's

    // One raindrop of radius `size` cells falling along (dx, dy) at `speed` cells/s: the
    // particles nearest the far side (the pool's surface) leave the pool and start again as a
    // blob at a random spot along the far side. Ones that just fell are left alone, so a drop
    // lands before it can be taken again.
    void spawnDrop(float dx, float dy, float size, float speed, bool newHue) {
        const int N = (int)_p.size();
        int n = (int)lroundf(2.0f * 3.14159f * size * size);  // two particles per cell of area
        if (n < 1) n = 1;
        if (n > N / 4) n = N / 4;
        if (n < 1) return;
        _order.resize((size_t)N);
        for (int k = 0; k < N; k++) _order[k] = (uint16_t)k;
        // Highest up = smallest projection on "down"; just-fallen particles sort last.
        auto key = [&](uint16_t k) { const P& q = _p[k]; return q.x * dx + q.y * dy + (q.age < 1.2f ? 1e4f : 0.0f); };
        std::nth_element(_order.begin(), _order.begin() + (n - 1), _order.end(),
                         [&](uint16_t a, uint16_t b) { return key(a) < key(b); });
        // Where it starts: across the far side, just inside the walls.
        const float r = 0.3f, cx = 0.5f * (float)_nx, cy = 0.5f * (float)_ny;
        const float reach = 0.5f * (fabsf(dx) * (float)_nx + fabsf(dy) * (float)_ny);
        const float span = fabsf(dy) * (float)_nx + fabsf(dx) * (float)_ny;
        const float t = (rnd() - 0.5f) * span;
        float sx = cx - dx * (reach - size - r) - dy * t, sy = cy - dy * (reach - size - r) + dx * t;
        const uint8_t hue = (uint8_t)(rnd() * 255.0f);
        for (int m = 0; m < n; m++) {
            P& q = _p[_order[m]];
            const float a = rnd() * 6.2831853f, rr = size * sqrtf(rnd());
            q.x = sx + cosf(a) * rr; q.y = sy + sinf(a) * rr;
            if (q.x < r) q.x = r; if (q.x > (float)_nx - r) q.x = (float)_nx - r;
            if (q.y < r) q.y = r; if (q.y > (float)_ny - r) q.y = (float)_ny - r;
            q.vx = dx * speed; q.vy = dy * speed;
            q.age = 0.0f;
            if (newHue) q.hue = hue;
        }
    }

public:
    void render(CRGB* /* in1 */, CRGB* /* in2 */, CRGB* out, uint32_t width, uint32_t height,
                uint32_t /* timestampMs */, uint32_t deltaTimeMs, const std::vector<ParameterValue>& p) override {
        if (width == 0 || height == 0) return;
        const float amount = OpUtil::clamp01(getFloat(p, 0, 0.45f));
        const float gravity = getFloat(p, 1, 1.0f);
        const float splash = OpUtil::clamp01(getFloat(p, 2, 0.6f));
        const int colors = getInt(p, 3, 0);
        const CRGB color = getColor(p, 4, CRGB(30, 120, 255));
        const float hueShift = getFloat(p, 5, 0.0f);
        const float rain = getFloat(p, 6, 0.0f);       // drops per second
        const float dropSize = getFloat(p, 7, 1.2f);   // radius, in cells
        const float dropSpeed = getFloat(p, 8, 0.12f);  // x the speed water falls at

        if ((width != _w || height != _h) && !reset(width, height, amount)) {
            // No memory for even the coarsest grid: dark, and try again next frame.
            for (uint32_t i = 0; i < width * height; i++) out[i] = CRGB::Black;
            return;
        }
        setCount(wanted(amount, _nx * _ny));

        float dt = (float)deltaTimeMs * 0.001f;
        if (!(dt > 0.0f) || dt > 0.1f) dt = 0.016f;
        const Motion::Features& m = Motion::get();
        // cells/s^2 per g: water falls across the display in roughly half a second.
        const float cellsPerG = 8.0f * (float)(_nx > _ny ? _nx : _ny) * gravity;
        float gx = m.ax * cellsPerG, gy = m.ay * cellsPerG;
        if (_ny == 1) gy = 0.0f;
        if (_nx == 1) gx = 0.0f;
        const float flip = 0.75f + 0.22f * splash;

        // Rain, along the steady "down" (flat on its back, the display's own bottom).
        for (P& q : _p) q.age += dt;
        if (rain > 0.0f && !_p.empty()) {
            float rdx = m.dx, rdy = m.dy;
            if (_ny == 1) rdy = 0.0f;
            if (_nx == 1) rdx = 0.0f;
            float len = sqrtf(rdx * rdx + rdy * rdy);
            if (len < 0.3f) { rdx = _ny == 1 ? 1.0f : 0.0f; rdy = _ny == 1 ? 0.0f : 1.0f; len = 1.0f; }
            rdx /= len; rdy /= len;
            const float size = dropSize < 0.3f ? 0.3f : dropSize;
            // A drop starts at about the speed water reaches falling half the display.
            const float speed = dropSpeed * sqrtf(cellsPerG > 1.0f ? cellsPerG : 1.0f) * 0.5f *
                                sqrtf((float)(_nx > _ny ? _nx : _ny));
            _rainAcc += rain * dt;
            if (_rainAcc > 4.0f) _rainAcc = 4.0f;
            while (_rainAcc >= 1.0f) { spawnDrop(rdx, rdy, size, speed, colors == 1); _rainAcc -= 1.0f; }
        }
        const int sub = 2;
        for (int s = 0; s < sub; s++) simulate(dt / (float)sub, gx, gy, flip);

        // Draw: splat each particle's color onto the grid cells around it, then sample the grid
        // smoothly per pixel (so a canvas bigger than the grid stays solid, not speckled).
        const int nc = _nx * _ny;
        if (_acc.size() != (size_t)nc * 4) _acc.assign((size_t)nc * 4, 0.0f);
        std::fill(_acc.begin(), _acc.end(), 0.0f);
        const uint8_t shift = (uint8_t)((int)hueShift & 255);
        const float vRef = (float)(_nx > _ny ? _nx : _ny) * 1.2f;
        for (const P& q : _p) {
            CRGB c;
            if (colors == 1) c = CHSV((uint8_t)(q.hue + shift), 235, 255);          // rainbow
            else if (colors == 2) c = color;                                          // one color
            else {                                                                    // water: foam where it's fast
                const float sp = sqrtf(q.vx * q.vx + q.vy * q.vy) / vRef;
                const float foam = OpUtil::clamp01(sp * sp);
                c = CRGB((uint8_t)(color.r + (255 - color.r) * foam), (uint8_t)(color.g + (255 - color.g) * foam),
                         (uint8_t)(color.b + (255 - color.b) * foam));
            }
            forCorners(q.x, q.y, 0.5f, 0.5f, _nx, _ny, [&](int i, int j, float w) {
                float* a = &_acc[((size_t)j * _nx + i) * 4];
                a[0] += w; a[1] += w * c.r; a[2] += w * c.g; a[3] += w * c.b;
            });
        }
        // A cell is full at about its share of particles (2 per cell).
        const float full = 1.3f;
        auto cellAt = [&](int i, int j, float rgb[3]) -> float {
            const float* a = &_acc[((size_t)j * _nx + i) * 4];
            if (a[0] <= 0.001f) { rgb[0] = rgb[1] = rgb[2] = 0; return 0.0f; }
            const float lvl = OpUtil::clamp01(a[0] / full);
            rgb[0] = a[1] / a[0]; rgb[1] = a[2] / a[0]; rgb[2] = a[3] / a[0];
            return lvl;
        };
        for (uint32_t y = 0; y < height; y++) for (uint32_t x = 0; x < width; x++) {
            // Pixel centre in grid cells.
            const float gx = ((float)x + 0.5f) / _scale - 0.5f, gy = ((float)y + 0.5f) / _scale - 0.5f;
            int i0 = (int)floorf(gx), j0 = (int)floorf(gy);
            float tx = gx - (float)i0, ty = gy - (float)j0;
            float lv = 0, r = 0, g = 0, b = 0, wsum = 0;
            for (int dj = 0; dj < 2; dj++) for (int di = 0; di < 2; di++) {
                int ii = i0 + di, jj = j0 + dj;
                if (ii < 0) ii = 0;
                if (jj < 0) jj = 0;
                if (ii >= _nx) ii = _nx - 1;
                if (jj >= _ny) jj = _ny - 1;
                const float w = (di ? tx : 1 - tx) * (dj ? ty : 1 - ty);
                float rgb[3];
                const float l = cellAt(ii, jj, rgb);
                lv += l * w;
                if (l > 0) { r += rgb[0] * l * w; g += rgb[1] * l * w; b += rgb[2] * l * w; wsum += l * w; }
            }
            if (wsum <= 0.0001f) { out[y * width + x] = CRGB::Black; continue; }
            const float k = lv / wsum;
            out[y * width + x] = CRGB((uint8_t)fminf(255.0f, r * k), (uint8_t)fminf(255.0f, g * k), (uint8_t)fminf(255.0f, b * k));
        }
    }

    const char* getName() const override { return "fluid"; }
    const char* getDisplayName() const override { return "Fluid"; }
    std::vector<ParameterInfo> getParameterInfo() const override {
        return {
            ParameterInfo("amount", "Amount", ParameterInfo::FLOAT, 0.45f, 0.0f, 0.9f),
            ParameterInfo("gravity", "Gravity", ParameterInfo::FLOAT, 1.0f, 0.0f, 3.0f),
            ParameterInfo("splash", "Splash", ParameterInfo::FLOAT, 0.6f, 0.0f, 1.0f),
            ParameterInfo("colors", "Colors", ParameterInfo::SELECT, 0,
                PARAM_OPTIONS( "Water", "Rainbow", "One color" )),
            ParameterInfo("color", "Color", ParameterInfo::COLOR, CRGB(30, 120, 255)),
            ParameterInfo("hue", "Hue shift", ParameterInfo::FLOAT, 0.0f, 0.0f, 255.0f),
            ParameterInfo("rain", "Rain (drops/sec)", ParameterInfo::FLOAT, 0.0f, 0.0f, 8.0f),
            ParameterInfo("drop_size", "Drop size", ParameterInfo::FLOAT, 1.2f, 0.3f, 4.0f),
            ParameterInfo("drop_speed", "Drop speed", ParameterInfo::FLOAT, 0.12f, 0.0f, 3.0f)
        };
    }
};

REGISTER_OPERATOR(FluidOperator);
