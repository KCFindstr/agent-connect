#!/usr/bin/env python3
"""
Agent Connect: Re:Code - 2:1 Isometric Blueprint Guide Generator (make_iso_guide.py)

Generates crisp 2:1 isometric (atan(0.5) = 26.565 deg) orthographic wireframe guides
matching the Guildhouse Campus projection (tileWidthPx=128, tileHeightPx=64):
  +gx -> SE (down-right, slope +0.5, +26.565 deg)
  +gz -> SW (down-left,  slope -0.5, +153.435 deg)
  -gx -> NW (up-left)
  -gz -> NE (up-right)
  +y  -> vertical elevation (straight up)

These blueprint PNGs are passed alongside the PCR sunlit style reference to
`gpt-6.2-sol (xhigh)` so every regenerated tile/station aligns strictly to the
2:1 diamond floor grid and pairs chairs cleanly with desk knee-wells.

Usage:
  python make_iso_guide.py --out-dir <dir> [--targets all | rug_pod desk_se ...]
"""

from __future__ import annotations

import argparse
from pathlib import Path
from typing import Any, Dict, List, Sequence, Tuple

from PIL import Image, ImageDraw, ImageFont

# 2:1 isometric basis in guide-canvas pixels (1024x1024 default canvas)
# 1 grid unit along +gx (SE) = (+tile_hw, +tile_hh)
# 1 grid unit along +gz (SW) = (-tile_hw, +tile_hh)
# Vertical 1 unit = tile_hw (proportional to 1 tile diagonal scale)


def iso_pt(
    gx: float,
    gz: float,
    elev: float,
    origin: Tuple[float, float],
    tile_hw: float,
    tile_hh: float,
    elev_unit: float,
) -> Tuple[float, float]:
    ox, oy = origin
    x = ox + (gx - gz) * tile_hw
    y = oy + (gx + gz) * tile_hh - elev * elev_unit
    return (x, y)


def draw_grid(
    draw: ImageDraw.ImageDraw,
    origin: Tuple[float, float],
    tile_hw: float,
    tile_hh: float,
    gmin: int = -3,
    gmax: int = 4,
    line_color: Tuple[int, int, int, int] = (200, 212, 224, 255),
    axis_color: Tuple[int, int, int, int] = (145, 165, 190, 255),
) -> None:
    for i in range(gmin, gmax + 1):
        p0 = iso_pt(i, gmin, 0, origin, tile_hw, tile_hh, 1.0)
        p1 = iso_pt(i, gmax, 0, origin, tile_hw, tile_hh, 1.0)
        draw.line([p0, p1], fill=axis_color if i == 0 else line_color, width=2 if i == 0 else 1)

        q0 = iso_pt(gmin, i, 0, origin, tile_hw, tile_hh, 1.0)
        q1 = iso_pt(gmax, i, 0, origin, tile_hw, tile_hh, 1.0)
        draw.line([q0, q1], fill=axis_color if i == 0 else line_color, width=2 if i == 0 else 1)


def draw_iso_box(
    draw: ImageDraw.ImageDraw,
    gx0: float,
    gx1: float,
    gz0: float,
    gz1: float,
    z0: float,
    z1: float,
    origin: Tuple[float, float],
    tile_hw: float,
    tile_hh: float,
    elev_unit: float,
    *,
    stroke: Tuple[int, int, int, int] = (30, 80, 200, 255),
    top_fill: Tuple[int, int, int, int] | None = None,
    se_fill: Tuple[int, int, int, int] | None = None,
    sw_fill: Tuple[int, int, int, int] | None = None,
    width: int = 3,
    dashed_hidden: bool = True,
) -> None:
    """Draw a 3D orthographic 2:1 isometric prism [gx0,gx1] x [gz0,gz1] x [z0,z1]."""
    def p(gx: float, gz: float, z: float) -> Tuple[float, float]:
        return iso_pt(gx, gz, z, origin, tile_hw, tile_hh, elev_unit)

    # 8 corners: bottom (b) and top (t)
    b00 = p(gx0, gz0, z0)  # N (back-most)
    b10 = p(gx1, gz0, z0)  # E
    b11 = p(gx1, gz1, z0)  # S (front-most)
    b01 = p(gx0, gz1, z0)  # W

    t00 = p(gx0, gz0, z1)
    t10 = p(gx1, gz0, z1)
    t11 = p(gx1, gz1, z1)
    t01 = p(gx0, gz1, z1)

    # Visible faces in standard SE/SW camera (viewer looks from +gx, +gz toward -gx, -gz):
    # - Top face: t00-t10-t11-t01
    # - +gx (SE) face: b10-b11-t11-t10
    # - +gz (SW) face: b01-b11-t11-t01
    if se_fill:
        draw.polygon([b10, b11, t11, t10], fill=se_fill)
    if sw_fill:
        draw.polygon([b01, b11, t11, t01], fill=sw_fill)
    if top_fill:
        draw.polygon([t00, t10, t11, t01], fill=top_fill)

    # Hidden back edges (light)
    if dashed_hidden:
        hcol = (stroke[0], stroke[1], stroke[2], 95)
        for a, b in ((b00, b10), (b00, b01), (b00, t00)):
            draw.line([a, b], fill=hcol, width=max(1, width - 1))

    # Visible wireframe edges
    visible_edges = [
        (b10, b11), (b11, b01),
        (b10, t10), (b11, t11), (b01, t01),
        (t00, t10), (t10, t11), (t11, t01), (t01, t00),
    ]
    for a, b in visible_edges:
        draw.line([a, b], fill=stroke, width=width)


def draw_footprint_diamond(
    draw: ImageDraw.ImageDraw,
    gx0: float,
    gx1: float,
    gz0: float,
    gz1: float,
    origin: Tuple[float, float],
    tile_hw: float,
    tile_hh: float,
    *,
    fill: Tuple[int, int, int, int],
    outline: Tuple[int, int, int, int],
    width: int = 3,
) -> None:
    pts = [
        iso_pt(gx0, gz0, 0, origin, tile_hw, tile_hh, 1.0),
        iso_pt(gx1, gz0, 0, origin, tile_hw, tile_hh, 1.0),
        iso_pt(gx1, gz1, 0, origin, tile_hw, tile_hh, 1.0),
        iso_pt(gx0, gz1, 0, origin, tile_hw, tile_hh, 1.0),
    ]
    draw.polygon(pts, fill=fill, outline=outline)
    draw.line(pts + [pts[0]], fill=outline, width=width)


def draw_direction_arrow(
    draw: ImageDraw.ImageDraw,
    gx0: float,
    gz0: float,
    gx1: float,
    gz1: float,
    elev: float,
    origin: Tuple[float, float],
    tile_hw: float,
    tile_hh: float,
    elev_unit: float,
    color: Tuple[int, int, int, int] = (220, 45, 45, 255),
) -> None:
    a = iso_pt(gx0, gz0, elev, origin, tile_hw, tile_hh, elev_unit)
    b = iso_pt(gx1, gz1, elev, origin, tile_hw, tile_hh, elev_unit)
    draw.line([a, b], fill=color, width=5)
    # Arrowhead
    dx, dy = b[0] - a[0], b[1] - a[1]
    length = max(1.0, (dx * dx + dy * dy) ** 0.5)
    ux, uy = dx / length, dy / length
    px, py = -uy, ux
    head = 18.0
    p1 = (b[0] - ux * head + px * head * 0.55, b[1] - uy * head + py * head * 0.55)
    p2 = (b[0] - ux * head - px * head * 0.55, b[1] - uy * head - py * head * 0.55)
    draw.polygon([b, p1, p2], fill=color)


def new_canvas(size: Tuple[int, int] = (1024, 1024)) -> Tuple[Image.Image, ImageDraw.ImageDraw]:
    img = Image.new("RGBA", size, (248, 250, 253, 255))
    return img, ImageDraw.Draw(img, "RGBA")


def draw_header(draw: ImageDraw.ImageDraw, title: str, subtitle: str) -> None:
    font = ImageFont.load_default()
    draw.rectangle([0, 0, 1024, 68], fill=(28, 36, 52, 255))
    draw.text((20, 14), title, fill=(255, 245, 220, 255), font=font)
    draw.text((20, 38), subtitle, fill=(185, 210, 240, 255), font=font)


def guide_rug_pod() -> Image.Image:
    img, draw = new_canvas((1024, 640))
    origin = (512.0, 140.0)
    tile_hw, tile_hh = 210.0, 105.0
    draw_grid(draw, origin, tile_hw, tile_hh, -1, 3)
    # Exact 2x2 diamond rug [0,2] x [0,2] -> 840 x 420 exact 2:1 diamond!
    draw_footprint_diamond(
        draw, 0.0, 2.0, 0.0, 2.0, origin, tile_hw, tile_hh,
        fill=(255, 240, 200, 180),
        outline=(210, 50, 50, 255),
        width=5,
    )
    # Inner decorative border frame (parallel 2:1 edges)
    draw_footprint_diamond(
        draw, 0.16, 1.84, 0.16, 1.84, origin, tile_hw, tile_hh,
        fill=(255, 248, 228, 120),
        outline=(195, 145, 50, 255),
        width=3,
    )
    draw_header(
        draw,
        "2:1 ISOMETRIC RUG BLUEPRINT (EXACT 26.565 DEG DIAMOND - ZERO TASSELS)",
        "Strict 2:1 diamond outer boundary (840x420). NO corner balls, NO tassels, NO fringe outside red border.",
    )
    return img


def guide_desk_se() -> Image.Image:
    """Coding Desk facing SE (+gx) on tile [0,1]x[0,1], with knee-well & laptop centered at gz=0.50."""
    img, draw = new_canvas((1024, 1024))
    origin = (512.0, 520.0)
    tile_hw, tile_hh, elev = 185.0, 92.5, 185.0
    draw_grid(draw, origin, tile_hw, tile_hh, -2, 3)

    # Tile footprints
    draw_footprint_diamond(draw, 0, 1, 0, 1, origin, tile_hw, tile_hh, fill=(255, 232, 185, 130), outline=(180, 110, 30, 255), width=3)
    draw_footprint_diamond(draw, 1, 2, 0, 1, origin, tile_hw, tile_hh, fill=(215, 240, 255, 110), outline=(60, 130, 210, 255), width=2)

    # Desk body: depth gx=[0.12, 0.88] (along NW-SE), width gz=[-0.12, 1.06] (along NE-SW)
    # Right drawer pedestal on NE end: gz=[-0.10, 0.22] (matches original desk_front drawer side!)
    draw_iso_box(draw, 0.14, 0.84, -0.10, 0.22, 0.0, 0.72, origin, tile_hw, tile_hh, elev,
                 stroke=(35, 90, 200, 255), top_fill=(210, 225, 250, 140), se_fill=(170, 200, 245, 155), sw_fill=(145, 180, 235, 155))
    # Left leg frame on SW end: gz=[0.84, 1.02]
    draw_iso_box(draw, 0.14, 0.84, 0.84, 1.02, 0.0, 0.72, origin, tile_hw, tile_hh, elev,
                 stroke=(35, 90, 200, 255), se_fill=(170, 200, 245, 145), sw_fill=(145, 180, 235, 145))
    # Centered KNEE-WELL opening on SE (+gx) face: gz=[0.22, 0.84], centered near gz=0.52!
    draw_footprint_diamond(draw, 0.14, 0.84, 0.22, 0.84, origin, tile_hw, tile_hh, fill=(80, 210, 120, 95), outline=(25, 155, 65, 255), width=2)
    # Desktop slab
    draw_iso_box(draw, 0.10, 0.90, -0.14, 1.06, 0.72, 0.80, origin, tile_hw, tile_hh, elev,
                 stroke=(20, 65, 175, 255), top_fill=(255, 220, 155, 195), se_fill=(235, 180, 105, 185), sw_fill=(210, 155, 85, 185), width=4)
    # Laptop centered directly over knee-well (gz=[0.30, 0.72], facing SE +gx)
    draw_iso_box(draw, 0.36, 0.68, 0.30, 0.72, 0.80, 0.84, origin, tile_hw, tile_hh, elev,
                 stroke=(140, 40, 180, 255), top_fill=(220, 200, 250, 195), width=3)
    draw_iso_box(draw, 0.24, 0.36, 0.30, 0.72, 0.84, 1.18, origin, tile_hw, tile_hh, elev,
                 stroke=(140, 40, 180, 255), se_fill=(190, 225, 255, 215), width=3)
    # Brass desk lamp on SW/NW corner & books on NE/NW corner
    draw_iso_box(draw, 0.16, 0.36, 0.80, 1.00, 0.80, 1.32, origin, tile_hw, tile_hh, elev,
                 stroke=(195, 130, 20, 255), se_fill=(255, 230, 130, 165), width=2)
    draw_iso_box(draw, 0.16, 0.40, -0.08, 0.14, 0.80, 1.15, origin, tile_hw, tile_hh, elev,
                 stroke=(130, 85, 170, 255), se_fill=(210, 190, 245, 165), width=2)

    # Dashed reference indicator for centered chair on seat tile [1,2]x[0,1] (DO NOT DRAW CHAIR)
    draw_footprint_diamond(draw, 1.14, 1.62, 0.26, 0.74, origin, tile_hw, tile_hh, fill=(255, 120, 120, 55), outline=(220, 60, 60, 180), width=2)
    draw_direction_arrow(draw, 0.52, 0.50, 1.32, 0.50, 0.38, origin, tile_hw, tile_hh, elev)

    draw_header(
        draw,
        "CODING DESK SE (+gx) BLUEPRINT - 2:1 ISOMETRIC (26.565 DEG AXES)",
        "Render ONLY the desk. Front knee-well & laptop centered at gz=0.5 facing SE (red arrow). Do NOT draw chair.",
    )
    return img


def guide_desk_nw() -> Image.Image:
    """Coding Desk facing NW (-gx): viewer sees BACK of desk & laptop lid toward SE (+gx)."""
    img, draw = new_canvas((1024, 1024))
    origin = (512.0, 560.0)
    tile_hw, tile_hh, elev = 185.0, 92.5, 185.0
    draw_grid(draw, origin, tile_hw, tile_hh, -2, 3)

    draw_footprint_diamond(draw, 0, 1, 0, 1, origin, tile_hw, tile_hh, fill=(255, 232, 185, 130), outline=(180, 110, 30, 255), width=3)
    draw_footprint_diamond(draw, -1, 0, 0, 1, origin, tile_hw, tile_hh, fill=(215, 240, 255, 110), outline=(60, 130, 210, 255), width=2)

    # Solid oak BACK modesty panel facing SE (+gx) toward viewer!
    draw_iso_box(draw, 0.14, 0.86, -0.06, 1.12, 0.0, 0.72, origin, tile_hw, tile_hh, elev,
                 stroke=(35, 90, 200, 255), se_fill=(195, 155, 105, 175), sw_fill=(165, 125, 80, 175), width=3)
    # Desktop slab
    draw_iso_box(draw, 0.10, 0.90, -0.08, 1.14, 0.72, 0.80, origin, tile_hw, tile_hh, elev,
                 stroke=(20, 65, 175, 255), top_fill=(255, 220, 155, 195), se_fill=(235, 180, 105, 185), sw_fill=(210, 155, 85, 185), width=4)
    # Laptop BACK lid centered at gz=[0.28, 0.70] facing viewer (SE +gx), keyboard on NW side
    draw_iso_box(draw, 0.34, 0.64, 0.28, 0.70, 0.80, 0.84, origin, tile_hw, tile_hh, elev,
                 stroke=(140, 40, 180, 255), top_fill=(210, 205, 225, 190), width=3)
    draw_iso_box(draw, 0.64, 0.74, 0.28, 0.70, 0.84, 1.18, origin, tile_hw, tile_hh, elev,
                 stroke=(140, 40, 180, 255), se_fill=(235, 225, 210, 220), sw_fill=(210, 200, 185, 210), width=3)
    # Lamp on NE/SE corner & books on SW/SE corner (180-deg rotation of SE desk!)
    draw_iso_box(draw, 0.64, 0.84, -0.02, 0.18, 0.80, 1.32, origin, tile_hw, tile_hh, elev,
                 stroke=(195, 130, 20, 255), se_fill=(255, 230, 130, 165), width=2)
    draw_iso_box(draw, 0.60, 0.84, 0.84, 1.06, 0.80, 1.15, origin, tile_hw, tile_hh, elev,
                 stroke=(130, 85, 170, 255), se_fill=(210, 190, 245, 165), width=2)

    draw_direction_arrow(draw, 0.45, 0.50, -0.35, 0.50, 0.90, origin, tile_hw, tile_hh, elev)

    draw_header(
        draw,
        "CODING DESK NW (-gx) BACK-3/4 BLUEPRINT - 2:1 ISOMETRIC (26.565 DEG)",
        "Viewer sees BACK oak panel & BACK of laptop lid facing SE. Front & knee-well face NW (red arrow). NO chair.",
    )
    return img


def guide_chair_back_se() -> Image.Image:
    """Chair sitting SE of desk, facing NW (-gx, up-left) straight into the desk knee-well."""
    img, draw = new_canvas((1024, 1024))
    origin = (512.0, 610.0)
    tile_hw, tile_hh, elev = 280.0, 140.0, 280.0
    draw_grid(draw, origin, tile_hw, tile_hh, -1, 2)

    draw_footprint_diamond(draw, 0.20, 0.80, 0.20, 0.80, origin, tile_hw, tile_hh, fill=(255, 235, 195, 140), outline=(180, 110, 30, 255), width=3)

    # 4 legs along exact 26.565 deg corners
    for gx, gz in ((0.24, 0.24), (0.70, 0.24), (0.70, 0.70), (0.24, 0.70)):
        draw_iso_box(draw, gx, gx + 0.08, gz, gz + 0.08, 0.0, 0.44, origin, tile_hw, tile_hh, elev,
                     stroke=(40, 90, 195, 255), se_fill=(200, 155, 95, 180), sw_fill=(175, 130, 75, 180), width=2)
    # Seat cushion [0.22, 0.78] x [0.22, 0.78], z=[0.44, 0.56]
    draw_iso_box(draw, 0.22, 0.78, 0.22, 0.78, 0.44, 0.56, origin, tile_hw, tile_hh, elev,
                 stroke=(25, 70, 185, 255), top_fill=(255, 244, 225, 210), se_fill=(235, 215, 190, 200), sw_fill=(220, 200, 180, 200), width=3)
    # BACKREST on the SE (+gx) edge: gx=[0.70, 0.80], gz=[0.22, 0.78], z=[0.56, 1.15]
    # So the viewer sees the BACK of the backrest facing SE, and the seat opens NW (-gx)!
    draw_iso_box(draw, 0.70, 0.80, 0.22, 0.78, 0.56, 1.15, origin, tile_hw, tile_hh, elev,
                 stroke=(190, 45, 45, 255), top_fill=(245, 190, 120, 200), se_fill=(225, 150, 75, 215), sw_fill=(195, 125, 60, 215), width=4)

    # Red arrow shows facing direction of someone sitting on this chair: NW (-gx, up-left!)
    draw_direction_arrow(draw, 0.58, 0.50, -0.05, 0.50, 0.72, origin, tile_hw, tile_hh, elev)

    draw_header(
        draw,
        "CHAIR BACK-3/4 BLUEPRINT (FACING NW / UP-LEFT INTO SE DESK)",
        "Backrest (red prism) sits along SE edge closest to viewer. Cushion opens NW (red arrow). Exact 26.565 deg axes.",
    )
    return img


def guide_chair_front_nw() -> Image.Image:
    """Chair sitting NW of desk, facing SE (+gx, down-right toward desk & viewer)."""
    img, draw = new_canvas((1024, 1024))
    origin = (512.0, 610.0)
    tile_hw, tile_hh, elev = 280.0, 140.0, 280.0
    draw_grid(draw, origin, tile_hw, tile_hh, -1, 2)

    draw_footprint_diamond(draw, 0.20, 0.80, 0.20, 0.80, origin, tile_hw, tile_hh, fill=(255, 235, 195, 140), outline=(180, 110, 30, 255), width=3)

    # 4 legs
    for gx, gz in ((0.24, 0.24), (0.70, 0.24), (0.70, 0.70), (0.24, 0.70)):
        draw_iso_box(draw, gx, gx + 0.08, gz, gz + 0.08, 0.0, 0.44, origin, tile_hw, tile_hh, elev,
                     stroke=(40, 90, 195, 255), se_fill=(200, 155, 95, 180), sw_fill=(175, 130, 75, 180), width=2)
    # BACKREST on the NW (-gx) edge: gx=[0.20, 0.30], gz=[0.22, 0.78], z=[0.56, 1.15]
    # Drawn BEFORE seat cushion so front cushion & backrest inner face are visible toward SE!
    draw_iso_box(draw, 0.20, 0.30, 0.22, 0.78, 0.56, 1.15, origin, tile_hw, tile_hh, elev,
                 stroke=(190, 45, 45, 255), top_fill=(245, 190, 120, 200), se_fill=(225, 150, 75, 215), sw_fill=(195, 125, 60, 215), width=4)
    # Seat cushion [0.22, 0.78] x [0.22, 0.78], z=[0.44, 0.56]
    draw_iso_box(draw, 0.22, 0.78, 0.22, 0.78, 0.44, 0.56, origin, tile_hw, tile_hh, elev,
                 stroke=(25, 70, 185, 255), top_fill=(255, 244, 225, 215), se_fill=(235, 215, 190, 205), sw_fill=(220, 200, 180, 205), width=3)

    # Red arrow shows facing direction: SE (+gx, down-right toward viewer!)
    draw_direction_arrow(draw, 0.40, 0.50, 1.05, 0.50, 0.70, origin, tile_hw, tile_hh, elev)

    draw_header(
        draw,
        "CHAIR FRONT-3/4 BLUEPRINT (FACING SE / DOWN-RIGHT TOWARD VIEWER)",
        "Backrest (red prism) sits at NW rear edge. Cushion opens SE (red arrow) toward viewer. Exact 26.565 deg axes.",
    )
    return img


def guide_browser_bay_se() -> Image.Image:
    """Browser / CUA Dual-Monitor Bay facing SE (+gx)."""
    img, draw = new_canvas((1024, 1024))
    origin = (512.0, 540.0)
    tile_hw, tile_hh, elev = 185.0, 92.5, 185.0
    draw_grid(draw, origin, tile_hw, tile_hh, -2, 3)
    draw_footprint_diamond(draw, 0, 1, 0, 1, origin, tile_hw, tile_hh, fill=(255, 232, 185, 130), outline=(180, 110, 30, 255), width=3)

    # Left cabinet (SW side gz=[0.74, 1.04]) & right drawers (NE side gz=[-0.04, 0.24])
    draw_iso_box(draw, 0.14, 0.86, 0.74, 1.04, 0.0, 0.70, origin, tile_hw, tile_hh, elev,
                 stroke=(35, 90, 200, 255), se_fill=(170, 200, 245, 160), sw_fill=(145, 180, 235, 160))
    draw_iso_box(draw, 0.14, 0.86, -0.04, 0.24, 0.0, 0.70, origin, tile_hw, tile_hh, elev,
                 stroke=(35, 90, 200, 255), se_fill=(170, 200, 245, 160), sw_fill=(145, 180, 235, 160))
    # Centered KNEE-WELL gz=[0.24, 0.74] facing SE (+gx)
    draw_footprint_diamond(draw, 0.14, 0.86, 0.24, 0.74, origin, tile_hw, tile_hh, fill=(80, 210, 120, 95), outline=(25, 155, 65, 255), width=2)
    # Desktop
    draw_iso_box(draw, 0.10, 0.90, -0.08, 1.08, 0.70, 0.78, origin, tile_hw, tile_hh, elev,
                 stroke=(20, 65, 175, 255), top_fill=(255, 220, 155, 195), se_fill=(235, 180, 105, 185), sw_fill=(210, 155, 85, 185), width=4)
    # Monitor riser shelf along NW back
    draw_iso_box(draw, 0.12, 0.42, 0.00, 1.00, 0.78, 0.92, origin, tile_hw, tile_hh, elev,
                 stroke=(25, 80, 185, 255), top_fill=(245, 210, 145, 190), se_fill=(220, 170, 95, 185), width=3)
    # Dual curved monitors facing SE (+gx)
    draw_iso_box(draw, 0.22, 0.30, 0.04, 0.48, 0.96, 1.48, origin, tile_hw, tile_hh, elev,
                 stroke=(20, 140, 145, 255), se_fill=(145, 228, 220, 215), width=3)
    draw_iso_box(draw, 0.22, 0.30, 0.52, 0.96, 0.96, 1.48, origin, tile_hw, tile_hh, elev,
                 stroke=(20, 140, 145, 255), se_fill=(145, 228, 220, 215), width=3)
    # Keyboard centered over knee-well
    draw_iso_box(draw, 0.52, 0.74, 0.30, 0.70, 0.78, 0.84, origin, tile_hw, tile_hh, elev,
                 stroke=(140, 60, 175, 255), top_fill=(250, 240, 225, 210), width=2)

    draw_direction_arrow(draw, 0.52, 0.50, 1.32, 0.50, 0.38, origin, tile_hw, tile_hh, elev)

    draw_header(
        draw,
        "BROWSER BAY SE (+gx) BLUEPRINT - 2:1 ISOMETRIC (26.565 DEG AXES)",
        "Dual monitors, riser, keyboard & centered knee-well face SE (red arrow). NO chair.",
    )
    return img


def guide_browser_bay_nw() -> Image.Image:
    """Browser / CUA Dual-Monitor Bay facing NW (-gx): viewer sees BACK of dual monitors & oak rear."""
    img, draw = new_canvas((1024, 1024))
    origin = (512.0, 560.0)
    tile_hw, tile_hh, elev = 185.0, 92.5, 185.0
    draw_grid(draw, origin, tile_hw, tile_hh, -2, 3)
    draw_footprint_diamond(draw, 0, 1, 0, 1, origin, tile_hw, tile_hh, fill=(255, 232, 185, 130), outline=(180, 110, 30, 255), width=3)

    # Solid oak back panel facing SE (+gx) toward viewer
    draw_iso_box(draw, 0.14, 0.86, -0.04, 1.04, 0.0, 0.70, origin, tile_hw, tile_hh, elev,
                 stroke=(35, 90, 200, 255), se_fill=(195, 155, 105, 175), sw_fill=(165, 125, 80, 175), width=3)
    # Desktop
    draw_iso_box(draw, 0.10, 0.90, -0.08, 1.08, 0.70, 0.78, origin, tile_hw, tile_hh, elev,
                 stroke=(20, 65, 175, 255), top_fill=(255, 220, 155, 195), se_fill=(235, 180, 105, 185), sw_fill=(210, 155, 85, 185), width=4)
    # Riser along SE (+gx) edge (back of desk facing viewer)
    draw_iso_box(draw, 0.58, 0.88, 0.00, 1.00, 0.78, 0.92, origin, tile_hw, tile_hh, elev,
                 stroke=(25, 80, 185, 255), top_fill=(245, 210, 145, 190), se_fill=(220, 170, 95, 185), width=3)
    # BACKS of dual curved monitors facing SE (+gx) toward viewer
    draw_iso_box(draw, 0.70, 0.78, 0.04, 0.48, 0.96, 1.48, origin, tile_hw, tile_hh, elev,
                 stroke=(145, 110, 60, 255), se_fill=(238, 224, 195, 225), sw_fill=(215, 200, 170, 215), width=3)
    draw_iso_box(draw, 0.70, 0.78, 0.52, 0.96, 0.96, 1.48, origin, tile_hw, tile_hh, elev,
                 stroke=(145, 110, 60, 255), se_fill=(238, 224, 195, 225), sw_fill=(215, 200, 170, 215), width=3)

    draw_direction_arrow(draw, 0.45, 0.50, -0.35, 0.50, 0.92, origin, tile_hw, tile_hh, elev)

    draw_header(
        draw,
        "BROWSER BAY NW (-gx) BACK-3/4 BLUEPRINT - 2:1 ISOMETRIC (26.565 DEG)",
        "Viewer sees BACK oak panel & cream/gold BACKS of dual monitors. Screens & knee-well face NW (red arrow). NO chair.",
    )
    return img


def guide_whiteboard(facing: str) -> Image.Image:
    """Guild Quest Whiteboard aligned along NE-SW (gz), facing SE (+gx) or NW (-gx)."""
    img, draw = new_canvas((1024, 1024))
    origin = (512.0, 640.0)
    tile_hw, tile_hh, elev = 215.0, 107.5, 215.0
    draw_grid(draw, origin, tile_hw, tile_hh, -1, 2)
    draw_footprint_diamond(draw, 0, 1, 0, 1, origin, tile_hw, tile_hh, fill=(255, 232, 185, 130), outline=(180, 110, 30, 255), width=3)

    # A-frame legs footprint
    draw_iso_box(draw, 0.25, 0.75, 0.08, 0.92, 0.0, 0.35, origin, tile_hw, tile_hh, elev,
                 stroke=(160, 110, 50, 200), width=2)
    # Main board slab along NE-SW (gz=[0.08, 0.92])
    board_fill = (242, 195, 130, 215) if facing == "se" else (195, 145, 90, 215)
    gx0, gx1 = (0.42, 0.56) if facing == "se" else (0.44, 0.58)
    draw_iso_box(draw, gx0, gx1, 0.08, 0.92, 0.35, 1.55, origin, tile_hw, tile_hh, elev,
                 stroke=(30, 80, 200, 255), top_fill=(245, 210, 145, 200), se_fill=board_fill, sw_fill=(185, 135, 80, 200), width=4)

    if facing == "se":
        draw_direction_arrow(draw, 0.56, 0.50, 1.25, 0.50, 0.95, origin, tile_hw, tile_hh, elev)
        title = "WHITEBOARD SE (+gx) BLUEPRINT - 2:1 ISOMETRIC (26.565 DEG)"
        sub = "Corkboard front with pinned notes & blue ribbons faces SE (red arrow). Frame parallel to NE-SW axis."
    else:
        draw_direction_arrow(draw, 0.44, 0.50, -0.25, 0.50, 0.95, origin, tile_hw, tile_hh, elev)
        title = "WHITEBOARD NW (-gx) BACK-3/4 BLUEPRINT - 2:1 ISOMETRIC (26.565 DEG)"
        sub = "Viewer sees neat oak A-frame back panel & rear brace. Corkboard front faces NW (red arrow)."
    draw_header(draw, title, sub)
    return img


def guide_research_nook(facing: str) -> Image.Image:
    """Tall Bookshelf aligned along NE-SW (gz), facing SE (+gx) or NW (-gx)."""
    img, draw = new_canvas((1024, 1024))
    origin = (512.0, 660.0)
    tile_hw, tile_hh, elev = 200.0, 100.0, 200.0
    draw_grid(draw, origin, tile_hw, tile_hh, -1, 2)
    draw_footprint_diamond(draw, 0, 1, 0, 1, origin, tile_hw, tile_hh, fill=(255, 232, 185, 130), outline=(180, 110, 30, 255), width=3)

    # Tall bookshelf cabinet [0.22, 0.72] x [0.02, 0.98], z=[0.0, 1.65]
    se_col = (235, 205, 155, 205) if facing == "se" else (190, 140, 85, 215)
    draw_iso_box(draw, 0.22, 0.72, 0.02, 0.98, 0.0, 1.65, origin, tile_hw, tile_hh, elev,
                 stroke=(30, 80, 200, 255), top_fill=(245, 205, 135, 205), se_fill=se_col, sw_fill=(170, 125, 75, 205), width=4)
    # Shelf dividers on SE face when facing SE
    if facing == "se":
        for z_div in (0.48, 0.88, 1.26):
            p0 = iso_pt(0.72, 0.04, z_div, origin, tile_hw, tile_hh, elev)
            p1 = iso_pt(0.72, 0.96, z_div, origin, tile_hw, tile_hh, elev)
            draw.line([p0, p1], fill=(150, 85, 30, 255), width=3)
    # Banker's lamp on top
    draw_iso_box(draw, 0.34, 0.60, 0.22, 0.62, 1.65, 2.10, origin, tile_hw, tile_hh, elev,
                 stroke=(195, 130, 20, 255), se_fill=(255, 225, 115, 190), width=3)

    if facing == "se":
        draw_direction_arrow(draw, 0.72, 0.50, 1.35, 0.50, 0.95, origin, tile_hw, tile_hh, elev)
        title = "RESEARCH NOOK BOOKSHELF SE (+gx) BLUEPRINT - 2:1 ISOMETRIC"
        sub = "Open shelves, colorful books, scrolls & lower doors face SE (red arrow). Strict 26.565 deg axes."
    else:
        draw_direction_arrow(draw, 0.22, 0.50, -0.40, 0.50, 0.95, origin, tile_hw, tile_hh, elev)
        title = "RESEARCH NOOK BOOKSHELF NW (-gx) BACK-3/4 BLUEPRINT - 2:1 ISOMETRIC"
        sub = "Viewer sees paneled oak rear of bookcase + golden lamp on top. Shelves face NW (red arrow)."
    draw_header(draw, title, sub)
    return img


def guide_drawing_corner(facing: str) -> Image.Image:
    """Wooden Easel aligned along NE-SW (gz), canvas facing SE (+gx) or NW (-gx)."""
    img, draw = new_canvas((1024, 1024))
    origin = (512.0, 660.0)
    tile_hw, tile_hh, elev = 215.0, 107.5, 215.0
    draw_grid(draw, origin, tile_hw, tile_hh, -1, 2)
    draw_footprint_diamond(draw, 0, 1, 0, 1, origin, tile_hw, tile_hh, fill=(255, 232, 185, 130), outline=(180, 110, 30, 255), width=3)

    # Easel base frame
    draw_iso_box(draw, 0.22, 0.78, 0.16, 0.84, 0.0, 0.58, origin, tile_hw, tile_hh, elev,
                 stroke=(160, 105, 45, 210), width=2)
    # Canvas slab along NE-SW (gz=[0.18, 0.82])
    se_col = (245, 225, 240, 220) if facing == "se" else (215, 185, 145, 220)
    draw_iso_box(draw, 0.44, 0.56, 0.18, 0.82, 0.58, 1.62, origin, tile_hw, tile_hh, elev,
                 stroke=(30, 80, 200, 255), top_fill=(245, 215, 165, 200), se_fill=se_col, sw_fill=(195, 155, 105, 200), width=4)
    # Top wooden clamp mast
    draw_iso_box(draw, 0.44, 0.54, 0.44, 0.56, 1.62, 1.98, origin, tile_hw, tile_hh, elev,
                 stroke=(160, 100, 30, 255), se_fill=(235, 175, 90, 210), width=3)

    if facing == "se":
        draw_direction_arrow(draw, 0.56, 0.50, 1.25, 0.50, 1.05, origin, tile_hw, tile_hh, elev)
        title = "DRAWING CORNER EASEL SE (+gx) BLUEPRINT - 2:1 ISOMETRIC"
        sub = "Pastel sunrise canvas, brush cup & palette face SE (red arrow). Base & canvas aligned to 26.565 deg axes."
    else:
        draw_direction_arrow(draw, 0.44, 0.50, -0.25, 0.50, 1.05, origin, tile_hw, tile_hh, elev)
        title = "DRAWING CORNER EASEL NW (-gx) BACK-3/4 BLUEPRINT - 2:1 ISOMETRIC"
        sub = "Viewer sees wooden stretcher back of canvas & rear tripod leg. Painted front faces NW (red arrow)."
    draw_header(draw, title, sub)
    return img


def guide_quest_bell(facing: str) -> Image.Image:
    """Golden Quest Bell Podium aligned along NE-SW (gz), facing SE (+gx) or NW (-gx)."""
    img, draw = new_canvas((1024, 1024))
    origin = (512.0, 650.0)
    tile_hw, tile_hh, elev = 225.0, 112.5, 225.0
    draw_grid(draw, origin, tile_hw, tile_hh, -1, 2)
    draw_footprint_diamond(draw, 0, 1, 0, 1, origin, tile_hw, tile_hh, fill=(255, 232, 185, 130), outline=(180, 110, 30, 255), width=3)

    # Honey-oak podium base [0.24, 0.76] x [0.10, 0.90], z=[0.0, 0.50]
    se_col = (245, 215, 165, 215) if facing == "se" else (200, 150, 95, 215)
    draw_iso_box(draw, 0.24, 0.76, 0.10, 0.90, 0.0, 0.50, origin, tile_hw, tile_hh, elev,
                 stroke=(30, 80, 200, 255), top_fill=(255, 220, 155, 210), se_fill=se_col, sw_fill=(195, 145, 85, 205), width=4)
    # Two golden columns at NE & SW ends of podium
    draw_iso_box(draw, 0.42, 0.58, 0.16, 0.30, 0.50, 1.40, origin, tile_hw, tile_hh, elev,
                 stroke=(195, 135, 20, 255), se_fill=(255, 220, 100, 200), width=3)
    draw_iso_box(draw, 0.42, 0.58, 0.70, 0.84, 0.50, 1.40, origin, tile_hw, tile_hh, elev,
                 stroke=(195, 135, 20, 255), se_fill=(255, 220, 100, 200), width=3)
    # Arch & hanging bell centered between pillars
    draw_iso_box(draw, 0.38, 0.62, 0.34, 0.66, 0.88, 1.56, origin, tile_hw, tile_hh, elev,
                 stroke=(205, 135, 20, 255), se_fill=(255, 225, 115, 205), width=3)

    if facing == "se":
        draw_direction_arrow(draw, 0.76, 0.50, 1.32, 0.50, 0.35, origin, tile_hw, tile_hh, elev)
        title = "QUEST BELL PODIUM SE (+gx) BLUEPRINT - 2:1 ISOMETRIC"
        sub = "Podium diamond emblem & golden arch plane aligned to NE-SW, facing SE (red arrow)."
    else:
        draw_direction_arrow(draw, 0.24, 0.50, -0.32, 0.50, 0.35, origin, tile_hw, tile_hh, elev)
        title = "QUEST BELL PODIUM NW (-gx) BACK-3/4 BLUEPRINT - 2:1 ISOMETRIC"
        sub = "Viewer sees paneled wood back of podium & rear of golden arch/bell. Front emblem faces NW (red arrow)."
    draw_header(draw, title, sub)
    return img


BUILDERS: Dict[str, Any] = {
    "rug_pod": guide_rug_pod,
    "desk_front_se": guide_desk_se,
    "desk_front_nw": guide_desk_nw,
    "chair_back_se": guide_chair_back_se,
    "chair_front_nw": guide_chair_front_nw,
    "browser_bay_se": guide_browser_bay_se,
    "browser_bay_nw": guide_browser_bay_nw,
    "whiteboard_se": lambda: guide_whiteboard("se"),
    "whiteboard_nw": lambda: guide_whiteboard("nw"),
    "research_nook_se": lambda: guide_research_nook("se"),
    "research_nook_nw": lambda: guide_research_nook("nw"),
    "drawing_corner_se": lambda: guide_drawing_corner("se"),
    "drawing_corner_nw": lambda: guide_drawing_corner("nw"),
    "quest_bell_se": lambda: guide_quest_bell("se"),
    "quest_bell_nw": lambda: guide_quest_bell("nw"),
}


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Generate 2:1 isometric blueprint guide PNGs")
    parser.add_argument("--out-dir", type=Path, required=True)
    parser.add_argument("--targets", nargs="*", default=["all"])
    args = parser.parse_args(argv)

    args.out_dir.mkdir(parents=True, exist_ok=True)
    chosen: List[str] = list(BUILDERS.keys()) if ("all" in args.targets) else list(args.targets)
    for name in chosen:
        if name not in BUILDERS:
            raise SystemExit(f"Unknown guide target: {name} (choices: {', '.join(BUILDERS)})")
        im = BUILDERS[name]()
        out_path = args.out_dir / f"guide_{name}.png"
        im.save(out_path)
        print(f"Wrote {out_path} ({im.width}x{im.height})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
