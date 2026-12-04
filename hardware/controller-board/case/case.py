#!/usr/bin/env python3
"""Parametric 3D-printable clamshell case for the ChromaBay controller (CadQuery).

    python3 case/case.py [variant ...]   variants: external, slim, thick, 18650, brick (default: all)

The shell follows the board outline (tools/outline.py): the rounded business-end nose and the
battery notch. Variants differ in the battery bay under the board:
  external  no cell inside; battery leads leave through the left-side notch
  slim      603450 pouch (~1.1 Ah) under the board
  thick     103450 pouch (~2 Ah) under the board
Every variant has the OUT1 push-in window (wires go in from outside) and the button/USB/switch/LED/
mic openings on the business end. The board's end tab is flush with the case face, so the button
and switch stick out past it with no extra parts.

Writes case/out/<variant>-bottom.stl, <variant>-lid.stl and <variant>-cell.stl (assembled position, for
viewing), and case/print/<variant>.3mf: bottom floor-down and lid roof-down, ready to slice. Each run
also checks that the battery placeholder clears the case and picks the M2 screw length.
Built in board coordinates (x across, y along with 0 = business end, z up from the board's
underside) and mirrored to a right-handed frame on export (y_model = -y_board).
"""
import os
import sys

import cadquery as cq

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "tools"))
import outline  # noqa: E402

OUT = os.path.join(HERE, "out")
PRINT = os.path.join(HERE, "print")      # print-ready 3MF per variant (bottom floor-down, lid roof-down)

# ---------------------------------------------------------------- general
PCB_T = 1.6
ANT_OVERHANG = 5.2      # ESP32-S3-MINI-1 antenna hangs past the far edge
COMP_H = 5.6            # tallest part above the PCB (JST-PH, 5.5 mm)
WALL, FLOOR, ROOF = 1.6, 1.2, 1.2
GAP = 0.3               # board-to-wall clearance
LID_CLEAR = 0.4
TOP = PCB_T

CYL_D, CYL_L, PCM_T = 18.6, 65.0, 3.0   # 18650 cell, and the protection board at its nose end
VARIANTS = {
    "external": dict(bay=1.0, cell=None),
    "slim": dict(bay=6.6, cell=(34.0, 50.0, 6.0)),     # 603450 pouch: 6 x 34 x 50 mm, ~1.1 Ah
    "thick": dict(bay=10.6, cell=(34.0, 50.0, 10.0)),  # 103450 pouch: 10 x 34 x 50 mm, ~2 Ah
    # 18650 cells lie lengthwise, centred, under the board, with the same outline as every other
    # variant. Two side by side would need ~68 mm of full 37 mm width, but the tapered nose leaves
    # only ~58 mm, so the 2-cell pack is stacked instead.
    "18650": dict(bay=CYL_D + 2.2, cell=None, cyl=1),          # 1 cell, ~3.4 Ah
    "brick": dict(bay=2 * CYL_D + 2.4, cell=None, cyl=2),      # 2 cells stacked (1S2P), ~6.8 Ah
}
BOSS_R = 2.6            # screw boss radius (M2 pilot 1.6 mm in the bottom, 2.4 clearance + head counterbore in the lid)
LIP_H = 1.6             # depth of the board lip
BOSS_X = (2.6, 36.0 - 2.6)
BOSS_Y = 66.0 + 5.2 - 2.4  # board H + ANT_OVERHANG - 2.4
SCREWS = (6, 8, 10, 12, 16, 20, 25)   # stock M2 lengths (pan or countersunk head)
CELL_Y0 = 11.0          # the strip under the nose stays solid (mic channel)

# ---------------------------------------------------------------- features (match gen_pcb.py)
# The board's end tab runs through the end wall, so the board edge is flush with the case face.
# The button and switch overhang the board edge and stick out past the case on their own.
# One window spans the button, USB-C, status LED and switch (x 6.07..29.98 on the board). Separate
# holes left 1 mm and 0.02 mm webs between them that no 0.4 mm nozzle can print. The window stays
# 1 mm inside the straight part of the end wall (x 5..31) and is cut only through the wall, so the
# rounded nose corners stay whole.
END_WIN = (6.0, 30.0, TOP + 3.6)   # x0, x1, top (the bottom edge is the seam)
MIC_X, MIC_Y = 9.0, 6.7           # bottom-port mic -> channel under the board -> end face
SIDE_NOTCHES = [  # (side, y_centre, width): U-notches at the seam for laid-in wires
    ("left", 20.8, 4.0),          # battery lead, external-battery builds (two <=1.5 mm OD wires side by side)
]
# One opening in the right wall covers the OUT1 push-in entries and all ten LED wire pads.
WAGO_WINDOW = (14.1, 55.5, 4.8)   # y0, y1, height above the PCB top
WAGO_SLOT = (26.6, 14.5, 30.0, 30.0)  # lid slot over the WAGO release buttons (x 27.2..29.4 on the board)


def write_3mf(path, parts):
    """Minimal 3MF: one mesh object per part, placed on the bed (z min = 0), each part separate in the slicer."""
    import zipfile
    objs, items = [], []
    x_off = 0.0
    for i, (pname, wp) in enumerate(parts, 1):
        shape = wp.val() if hasattr(wp, "val") else wp
        verts, tris = shape.tessellate(0.02, 0.15)
        bb = shape.BoundingBox()
        dx, dy, dz = -bb.xmin + x_off, -bb.ymin, -bb.zmin
        x_off += bb.xlen + 8
        # OCC tessellates face by face, so shared edges come out as duplicate vertices. Weld them,
        # or the slicer sees an open mesh and has to guess (dropped or doubled walls).
        index, pts, remap = {}, [], []
        for p in verts:
            key = (round(p.x + dx, 4), round(p.y + dy, 4), round(p.z + dz, 4))
            if key not in index:
                index[key] = len(pts)
                pts.append(key)
            remap.append(index[key])
        tris = [(remap[a], remap[b], remap[c]) for a, b, c in tris]
        tris = [t for t in tris if len(set(t)) == 3]
        # OCC leaves a few zero-area slivers where faces meet, as back-to-back triangle pairs: drop both
        from collections import Counter
        seen = Counter(tuple(sorted(t)) for t in tris)
        tris = [t for t in tris if seen[tuple(sorted(t))] == 1]
        v = "".join(f'<vertex x="{x:.4f}" y="{y:.4f}" z="{z:.4f}"/>' for x, y, z in pts)
        t = "".join(f'<triangle v1="{a}" v2="{b}" v3="{c}"/>' for a, b, c in tris)
        objs.append(f'<object id="{i}" name="{pname}" type="model"><mesh><vertices>{v}</vertices>'
                    f'<triangles>{t}</triangles></mesh></object>')
        items.append(f'<item objectid="{i}"/>')
    model = ('<?xml version="1.0" encoding="UTF-8"?><model unit="millimeter" '
             'xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">'
             f'<resources>{"".join(objs)}</resources><build>{"".join(items)}</build></model>')
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.'
                   'openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/'
                   'vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/'
                   'vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>')
        z.writestr("_rels/.rels", '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.'
                   'openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" '
                   'Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>')
        z.writestr("3D/3dmodel.model", model)


def prism(pts, z0, z1, offset=0.0):
    wp = cq.Workplane("XY").workplane(offset=z0).polyline(pts).close()
    if offset:
        wp = wp.offset2D(offset, "arc")
    return wp.extrude(z1 - z0)


def build(name, bay, cell, cyl=0):
    z0 = -(bay + FLOOR)
    z1 = TOP + COMP_H + LID_CLEAR + ROOF
    case_pts = outline.points(notch=False, far_extend=ANT_OVERHANG, tab=False)
    body = prism(case_pts, z0, z1, GAP + WALL)
    body = body.cut(prism(case_pts, z0 + FLOOR, z1 - ROOF, GAP))
    # 1.2 mm lip the board rests on, open under the battery notch so the lead can drop through.
    # Only LIP_H deep, with a 45 deg underside so it prints without supports; below it the bay is the
    # full inner width (a full-depth ring here narrowed the bay to 33.6 mm, too tight for 34 mm pouches).
    board_pts = outline.points(notch=False, tab=False)
    lip_h = min(LIP_H, bay)
    ledge = prism(board_pts, -lip_h, 0, GAP).cut(prism(board_pts, -lip_h - 1, 1, -1.2))
    if bay > LIP_H + 0.1:
        ch = min(1.5, bay - LIP_H)
        cone = (cq.Workplane("XY").workplane(offset=-LIP_H - ch).polyline(board_pts).close()
                .offset2D(GAP, "arc").extrude(ch, taper=45))
        ledge = ledge.union(prism(board_pts, -LIP_H - ch, -LIP_H, GAP).cut(cone))
    if cyl:    # the cells run past the board's far edge, under the far lip: no chamfer over them there
        ledge = ledge.cut(cq.Workplane("XY").box(CYL_D + 1.0, 12, bay + 1, centered=False)
                          .translate((outline.W / 2 - (CYL_D + 1.0) / 2, outline.H - 6, -bay - 1 - LIP_H)))
    if cell:   # pouch builds: the 34 mm pouch runs within 1 mm of the board edge, so no side lip along it;
        #        the board rests on the nose block and the far-end lip instead
        ledge = ledge.cut(cq.Workplane("XY").box(80, cell[1] + 1.0, bay + 2, centered=False)
                          .translate((-20, CELL_Y0 - 0.5, -bay - 1)))
    nx0, ny0, nx1, ny1 = outline.NOTCH
    ledge = ledge.cut(cq.Workplane("XY").box(nx1 + GAP + 1, ny1 - ny0, bay + 2, centered=False)
                      .translate((-GAP - 1, ny0, -bay - 1)))
    body = body.union(ledge)
    # solid strip under the nose (keeps the cell out of it); the mic channel is cut through it
    nose = prism(board_pts, -bay, 0, GAP).intersect(
        cq.Workplane("XY").box(60, CELL_Y0 + GAP - 0.5, bay, centered=False).translate((-10, -GAP, -bay))
        if not cyl else   # cylinder builds: just a 1.6 mm shelf (the PCM sits under the nose)
        cq.Workplane("XY").box(60, CELL_Y0 + GAP - 0.5, 1.6, centered=False).translate((-10, -GAP, -1.6)))
    body = body.union(nose)
    body = body.cut(cq.Workplane("XY").box(1.4, MIC_Y + 1.2, 1.0, centered=False)
                    .translate((MIC_X - 0.7, -0.5, -1.0)))
    # slot for the board's end tab (the tab rests on the bottom half's end wall)
    tx0, tx1 = outline.NOSE_RX - GAP, outline.W - outline.NOSE_RX + GAP
    body = body.cut(cq.Workplane("XY").box(tx1 - tx0, outline.TAB + 1, TOP + 0.05, centered=False)
                    .translate((tx0, -1, 0)))
    # business-end openings
    ex0, ex1, ez1 = END_WIN
    y_in = outline.TAB - GAP            # inner face of the end wall (its outer face is y = 0)
    win = (cq.Workplane("XY").box(ex1 - ex0, y_in + 1.0 + 0.05, ez1 - TOP + 1.0, centered=False)
           .translate((ex0, -1.0, TOP - 1.0)).edges("|Y and >Z").fillet(1.0))
    body = body.cut(win.intersect(cq.Workplane("XY").box(ex1 - ex0 + 2, 10, ez1 - TOP + 2, centered=False)
                                  .translate((ex0 - 1, -2, TOP))))
    # OUT1 push-in window (right wall) + release-button slot (lid)
    wy0, wy1, wh = WAGO_WINDOW
    body = body.cut(cq.Workplane("XY").box(WALL + 1.2, wy1 - wy0, wh, centered=False)
                    .translate((outline.W + GAP - 0.2, wy0, TOP)))
    sx0, sy0, sx1, sy1 = WAGO_SLOT
    body = body.cut(cq.Workplane("XY").box(sx1 - sx0, sy1 - sy0, ROOF + 2, centered=False)
                    .translate((sx0, sy0, z1 - ROOF - 1)).edges("|Z").fillet(0.8))
    # side U-notches at the seam
    for side, y, w in SIDE_NOTCHES:
        xw = -(GAP + WALL) - 0.5 if side == "left" else outline.W + GAP + WALL + 0.5
        n = cq.Workplane("YZ").center(y, TOP + 0.4).rect(w, 2.0).extrude(3 if side == "left" else -3)
        body = body.cut(n.edges("|X").fillet(0.9).translate((xw, 0, 0)))
    # two M2 screw bosses past the antenna end, filled out to the side and end walls: a free-standing
    # boss left 0.1-0.3 mm slivers between it and the walls, which print as loose strands
    y_far = outline.H + ANT_OVERHANG + GAP          # inner face of the far wall
    for bx in BOSS_X:
        x_side = -GAP - 0.2 if bx < outline.W / 2 else outline.W + GAP + 0.2
        corner = (cq.Workplane("XY").circle(BOSS_R).extrude(z1 - ROOF - z0 - FLOOR).translate((bx, BOSS_Y, 0))
                  .union(cq.Workplane("XY").box(abs(bx - x_side), y_far + 0.2 - BOSS_Y, z1 - ROOF - z0 - FLOOR,
                                                centered=False).translate((min(bx, x_side), BOSS_Y, 0)))
                  .union(cq.Workplane("XY").box(BOSS_R * 2, y_far + 0.2 - BOSS_Y, z1 - ROOF - z0 - FLOOR,
                                                centered=False).translate((bx - BOSS_R, BOSS_Y, 0))))
        body = body.union(corner.translate((0, 0, z0 + FLOOR)))
        # blind pilot: stops 0.6 mm above the outside of the floor, so the bottom stays closed
        body = body.cut(cq.Workplane("XY").circle(0.8).extrude(z1 - z0).translate((bx, BOSS_Y, z0 + 0.6)))

    big = 300
    bottom = body.intersect(cq.Workplane("XY").box(big, big, big, centered=(True, True, False))
                            .translate((0, 0, TOP - big)))
    lid = body.intersect(cq.Workplane("XY").box(big, big, big, centered=(True, True, False))
                         .translate((0, 0, TOP)))
    bottom, lid = bottom.mirror("XZ"), lid.mirror("XZ")
    # Screw: the head sits in a recess in the lid sized so the tip ends 0.2 mm above the pilot's end.
    # The recess ends in a 45 deg cone, not a flat step: the lid prints roof-down, and a flat step
    # is an unsupported ring that prints as loose strands over the hole.
    screw = max(L for L in SCREWS if z1 - z0 - L >= 1.8)
    recess = min(z1 - z0 - screw, z1 - TOP - 2.0)
    for bx in BOSS_X:
        by = -BOSS_Y                                     # mirrored frame
        lid = lid.cut(cq.Workplane("XY").circle(1.2).extrude(z1 - TOP + 2).translate((bx, by, TOP - 1)))
        cone = cq.Solid.makeCone(1.2, 2.2, 1.0, cq.Vector(bx, by, z1 - recess), cq.Vector(0, 0, 1))
        lid = lid.cut(cq.Workplane("XY").add(cone)).cut(
            cq.Workplane("XY").circle(2.2).extrude(recess + 1.0).translate((bx, by, z1 - recess + 1.0 - 0.01)))
    # Logo engraved 0.6 mm into the outside of the left wall. On the roof it was on the bed face,
    # where a shallow engraving all but vanishes. On a wall it prints as clean vertical detail.
    logo_plane = cq.Plane(origin=(-(GAP + WALL) + 0.6, -(outline.H * 0.5 + 8.5), (TOP + z1 - ROOF) / 2 + 0.3),
                          xDir=(0, -1, 0), normal=(-1, 0, 0))
    lid = lid.cut(cq.Workplane(logo_plane).text("ChromaBay", 4.6, 1.2, combine=False, halign="center",
                                                valign="center", kind="bold"))
    os.makedirs(OUT, exist_ok=True)
    cq.exporters.export(bottom, os.path.join(OUT, f"{name}-bottom.stl"), tolerance=0.05)
    cq.exporters.export(lid, os.path.join(OUT, f"{name}-lid.stl"), tolerance=0.05)
    if cyl:
        # cells end 0.4 mm short of the far wall; the PCM sits in front of them, under the nose
        y1 = outline.H + ANT_OVERHANG - 0.1
        y0 = y1 - CYL_L
        r = CYL_D / 2
        cells = None
        for k in range(cyl):
            zc = -1.8 - r - k * (CYL_D + 0.2)
            c = cq.Workplane("XZ").center(outline.W / 2, zc).circle(r).extrude(-CYL_L).translate((0, y0, 0))
            cells = c if cells is None else cells.union(c)
        pcm = cq.Workplane("XY").box(CYL_D - 1, PCM_T, cyl * CYL_D - 2, centered=False).translate(
            (outline.W / 2 - (CYL_D - 1) / 2, y0 - PCM_T - 0.2, -1.8 - cyl * CYL_D + 1))
        cq.exporters.export(cells.union(pcm).mirror("XZ"), os.path.join(OUT, f"{name}-cell.stl"), tolerance=0.05)
    if cell:
        cw, cl, ch = cell
        c = (cq.Workplane("XY").box(cw, cl, ch, centered=False)
             .translate(((outline.W - cw) / 2, -CELL_Y0 - cl, -0.4 - ch)).edges("|Y").fillet(1.0))
        cq.exporters.export(c, os.path.join(OUT, f"{name}-cell.stl"), tolerance=0.05)
    bb = body.val().BoundingBox()
    write_3mf(os.path.join(PRINT, f"{name}.3mf"), [
        ("bottom", bottom),
        ("lid", lid.rotate((0, 0, 0), (1, 0, 0), 180).translate((outline.W + 2 * (GAP + WALL) + 6, 0, 0))),
    ])
    if cell or cyl:
        cav = bottom.intersect(cells.mirror("XZ") if cyl else c)
        hit = cav.val().Volume() if cav.vals() else 0.0
        fit = "cell fits" if hit < 0.01 else f"CELL COLLIDES ({hit:.1f} mm3)"
    else:
        fit = ""
    print(f"{name:10} outer {bb.xlen:.1f} x {bb.ylen:.1f} x {bb.zlen:.1f} mm, 2 x M2x{screw}  {fit}")


if __name__ == "__main__":
    for n in sys.argv[1:] or list(VARIANTS):
        build(n, **VARIANTS[n])
