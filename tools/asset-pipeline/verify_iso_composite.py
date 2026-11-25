#!/usr/bin/env python3
"""
Agent Connect: Re:Code — Programmatic 2:1 Isometric Composite Visual QA

Composites actual packed assets from `assets/pack-default/` using the exact
Guildhouse Campus 2:1 projection math (tileWidthPx=128, tileHeightPx=64,
artScale=128/416) and `furniture.json` + `rigs.json` metadata onto a single
high-resolution verification PNG:
  - Honey-oak `tile_wood` floor grid with crisp 26.565 deg wireframe overlay
  - Regenerated tassel-free `rug_pod` mapped across a 4x4 project pod
  - All 4 axial rotations (0=SE, 1=SW, 2=NW, 3=NE) of `coding_desk` + matched
    chairs (`chair_back_se` / `chair_front_nw`) with seated `gemini`, `claude`,
    and `gpt` CrossPet character rigs
  - `browser_bay` (SE + NW), `whiteboard` (SE + NW), `research_nook` (SE + NW),
    `drawing_corner` (SE + NW), and `quest_bell` (SE + NW) on the 2:1 grid

Usage:
  python verify_iso_composite.py --pack assets/pack-default --out qa_iso_composite.png
"""

from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
from typing import Any, Dict, List, Tuple

from PIL import Image, ImageDraw, ImageFont

TILE_W = 128.0
TILE_H = 64.0
FLOOR_ART_W = 416.0
ART_SCALE = TILE_W / FLOOR_ART_W


def g2w(gx: float, gz: float, origin: Tuple[float, float]) -> Tuple[float, float]:
    return (
        origin[0] + (gx - gz) * (TILE_W / 2.0),
        origin[1] + (gx + gz) * (TILE_H / 2.0),
    )


def composite_sprite(
    canvas: Image.Image,
    im: Image.Image,
    world_xy: Tuple[float, float],
    pivot_px: Tuple[float, float],
    offset_px: Tuple[float, float],
    scale: float,
    flip_x: bool = False,
) -> None:
    w = max(1, round(im.width * scale))
    h = max(1, round(im.height * scale))
    spr = im.resize((w, h), Image.Resampling.LANCZOS)
    px, py = pivot_px
    dx, dy = offset_px
    if flip_x:
        spr = spr.transpose(Image.Transpose.FLIP_LEFT_RIGHT)
        px = 1.0 - px
        dx = -dx
    x0 = round(world_xy[0] + dx - px * w)
    y0 = round(world_xy[1] + dy - py * h)
    canvas.alpha_composite(spr, (x0, y0))


def render_character_rig(
    pack_dir: Path,
    rigs: Dict[str, Any],
    char_id: str,
    *,
    is_back: bool,
    facing: int,
    lead_scale: float = 0.49,
) -> Tuple[Image.Image, Tuple[int, int]]:
    """Render a seated CrossPet rig into an offscreen RGBA buffer, returning (img, feet_xy)."""
    spec = rigs["characters"][char_id]
    view_key = "back" if is_back else "front"
    view = spec[view_key]
    buf_w, buf_h = 340, 380
    buf = Image.new("RGBA", (buf_w, buf_h), (0, 0, 0, 0))
    feet_x, feet_y = buf_w // 2, buf_h - 48

    # Seated bone positions in rig units (matches RigAnimator.ts seated pose)
    hip_y = spec["hipY"]
    torso_py = spec["torsoPivotY"]
    neck_ox = spec["neckOffset"]["x"]
    neck_oy = spec["neckOffset"]["y"]
    bones = {
        "pelvis": (0.0, hip_y + 10.0),
        "torso": (0.0, hip_y + 10.0 + torso_py),
        "neck": (neck_ox, hip_y + 10.0 + torso_py + neck_oy),
    }

    for part_name in view["zOrder"]:
        p = view["parts"][part_name]
        fpath = p["file"]
        if (not is_back) and facing < 0 and p.get("leftFile"):
            fpath = p["leftFile"]
        im = Image.open(pack_dir / fpath).convert("RGBA")
        # Mirror rig when facing left (except Gemini heterochromia leftFile head which is pre-flipped)
        use_flip = facing < 0 and not (p.get("leftFile") and not is_back)
        if use_flip:
            im = im.transpose(Image.Transpose.FLIP_LEFT_RIGHT)

        pscale = p["scale"] * lead_scale
        # Slightly shorten legs for seated pose
        sy = pscale * (0.82 if "leg" in part_name.lower() else 1.0)
        sw = max(1, round(im.width * pscale))
        sh = max(1, round(im.height * sy))
        im_r = im.resize((sw, sh), Image.Resampling.LANCZOS)

        bx, by = bones[p["parent"]]
        ox = p["offset"]["x"]
        oy = p["offset"]["y"]
        piv_x = p["pivot"]["x"]
        piv_y = p["pivot"]["y"]
        if facing < 0:
            bx = -bx
            ox = -ox
            if use_flip:
                piv_x = 1.0 - piv_x

        wx = feet_x + (bx + ox) * lead_scale
        wy = feet_y + (by + oy) * lead_scale
        x0 = round(wx - piv_x * sw)
        y0 = round(wy - piv_y * sh)
        buf.alpha_composite(im_r, (x0, y0))

    return buf, (feet_x, feet_y)


def paste_rug_exact_2to1(
    canvas: Image.Image,
    rug_im: Image.Image,
    min_gx: int,
    min_gz: int,
    w_tiles: int,
    h_tiles: int,
    origin: Tuple[float, float],
) -> None:
    """Place a 2:1 diamond rug spanning [min_gx, min_gx+w) x [min_gz, min_gz+h) (square w==h)."""
    # For w==h, an exact 2:1 diamond rug simply scales to (w*128, h*64) anchored at top vertex (min_gx, min_gz)
    rw = round(w_tiles * TILE_W)
    rh = round(h_tiles * TILE_H)
    scaled = rug_im.resize((rw, rh), Image.Resampling.LANCZOS)
    top_x, top_y = g2w(min_gx, min_gz, origin)
    canvas.alpha_composite(scaled, (round(top_x - rw / 2.0), round(top_y)))


def main() -> int:
    ap = argparse.ArgumentParser(description="Render 2:1 isometric alignment composite QA PNG")
    ap.add_argument("--pack", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    args = ap.parse_args()

    furniture = json.loads((args.pack / "furniture.json").read_text(encoding="utf-8"))
    rigs = json.loads((args.pack / "rigs.json").read_text(encoding="utf-8"))

    tile_wood = Image.open(args.pack / "tiles/tile_wood.webp").convert("RGBA")
    rug_pod = Image.open(args.pack / "tiles/rug_pod.webp").convert("RGBA")

    W, H = 1920, 1440
    canvas = Image.new("RGBA", (W, H), (34, 29, 27, 255))
    origin = (W / 2.0, 120.0)

    # 1. Floor tiles (14 x 14 for spacious unobstructed showcase)
    grid_n = 14
    for gx in range(grid_n):
        for gz in range(grid_n):
            cx, cy = g2w(gx + 0.5, gz + 0.5, origin)
            composite_sprite(canvas, tile_wood, (cx, cy), (0.5, 0.48), (0, 0), ART_SCALE)

    # 2. Project pod rugs (4x4 under coding desks, 4x4 under browser bays)
    paste_rug_exact_2to1(canvas, rug_pod, 1, 1, 5, 5, origin)
    paste_rug_exact_2to1(canvas, rug_pod, 7, 1, 5, 5, origin)

    # 3. Crisp 26.565 deg 2:1 grid overlay (semi-transparent cyan lines so alignment pops!)
    overlay = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    odraw = ImageDraw.Draw(overlay, "RGBA")
    for i in range(grid_n + 1):
        odraw.line([g2w(i, 0, origin), g2w(i, grid_n, origin)], fill=(40, 220, 255, 110), width=2)
        odraw.line([g2w(0, i, origin), g2w(grid_n, i, origin)], fill=(40, 220, 255, 110), width=2)
    canvas.alpha_composite(overlay)

    # 4. Build depth-sorted draw list of stations + seated characters (spacious, zero overlap!)
    placements: List[Dict[str, Any]] = [
        # Pod 1: Coding Desk in ALL 4 axial rotations with seated CrossPets!
        {"item": "coding_desk", "gx": 2, "gz": 2, "rot": 0, "char": "gemini", "label": "desk rot=0 (SE) + Gemini"},
        {"item": "coding_desk", "gx": 2, "gz": 5, "rot": 1, "char": "claude", "label": "desk rot=1 (SW) + Claude"},
        {"item": "coding_desk", "gx": 5, "gz": 2, "rot": 2, "char": "gpt", "label": "desk rot=2 (NW) + GPT"},
        {"item": "coding_desk", "gx": 5, "gz": 5, "rot": 3, "char": "gemini", "label": "desk rot=3 (NE) + Gemini"},
        # Pod 2: Browser Bay SE & NW + seated chars
        {"item": "browser_bay", "gx": 8, "gz": 2, "rot": 0, "char": "claude", "label": "browser SE + Claude"},
        {"item": "browser_bay", "gx": 10, "gz": 4, "rot": 2, "char": "gpt", "label": "browser NW + GPT"},
        # Lower showcase: Whiteboard, Research Nook, Drawing Corner, Quest Bell (SE & NW pairs!)
        {"item": "whiteboard", "gx": 2, "gz": 8, "rot": 0, "char": None, "label": "whiteboard SE"},
        {"item": "whiteboard", "gx": 4, "gz": 8, "rot": 2, "char": None, "label": "whiteboard NW"},
        {"item": "research_nook", "gx": 7, "gz": 8, "rot": 0, "char": None, "label": "research SE"},
        {"item": "research_nook", "gx": 9, "gz": 8, "rot": 2, "char": None, "label": "research NW"},
        {"item": "drawing_corner", "gx": 2, "gz": 11, "rot": 0, "char": None, "label": "easel SE"},
        {"item": "drawing_corner", "gx": 4, "gz": 11, "rot": 2, "char": None, "label": "easel NW"},
        {"item": "quest_bell", "gx": 7, "gz": 11, "rot": 0, "char": None, "label": "bell SE"},
        {"item": "quest_bell", "gx": 9, "gz": 11, "rot": 2, "char": None, "label": "bell NW"},
    ]

    draw_ops: List[Tuple[Tuple[float, float, int], Any]] = []
    img_cache: Dict[str, Image.Image] = {}

    def load_img(rel: str) -> Image.Image:
        if rel not in img_cache:
            img_cache[rel] = Image.open(args.pack / rel).convert("RGBA")
        return img_cache[rel]

    for pl in placements:
        spec = furniture["items"][pl["item"]]
        rot_key = str(pl["rot"])
        rspec = spec["rotations"][rot_key]
        gx, gz = pl["gx"], pl["gz"]
        anchor_gx, anchor_gz = gx + 0.5, gz + 0.5
        anchor_w = g2w(anchor_gx, anchor_gz, origin)
        flip_x = bool(rspec["flipX"])

        # Front (main furniture body)
        front = rspec["frontLayer"]
        if front:
            fim = load_img(front["file"])
            depth = (anchor_gx + anchor_gz + front.get("depthOffset", 0.0), anchor_gz, 6)
            draw_ops.append((
                depth,
                lambda im=fim, xy=anchor_w, piv=(front["pivot"]["px"], front["pivot"]["py"]),
                       off=(front["offset"]["dx"], front["offset"]["dy"]), fx=flip_x:
                    composite_sprite(canvas, im, xy, piv, off, ART_SCALE, fx),
            ))

        # Back (chair) + seated character
        seat_g = rspec.get("seatAnchorGrid")
        back = rspec.get("backLayer")
        if seat_g:
            sgx = anchor_gx + seat_g["dx"]
            sgz = anchor_gz + seat_g["dz"]
            seat_w = g2w(sgx, sgz, origin)
            sit_off = rspec.get("sitOffsetPx", {"dx": 0, "dy": 0})
            sit_facing = rspec.get("sitFacing", {"isBack": True, "facing": -1})

            if back:
                bim = load_img(back["file"])
                # SE/SW chair backrest is closer to camera than seated character; NW/NE chair is behind character!
                chair_layer = 7 if rspec.get("chairDrawOrder") == "in_front_of_character" else 3
                cdepth = (sgx + sgz + back.get("depthOffset", 0.0), sgz, chair_layer)
                draw_ops.append((
                    cdepth,
                    lambda im=bim, xy=seat_w, piv=(back["pivot"]["px"], back["pivot"]["py"]),
                           off=(back["offset"]["dx"], back["offset"]["dy"]), fx=flip_x:
                        composite_sprite(canvas, im, xy, piv, off, ART_SCALE, fx),
                ))

            if pl["char"]:
                char_buf, (fx_c, fy_c) = render_character_rig(
                    args.pack, rigs, pl["char"],
                    is_back=bool(sit_facing["isBack"]),
                    facing=int(sit_facing["facing"]),
                )
                cxy = (seat_w[0] + sit_off["dx"], seat_w[1] + sit_off["dy"])
                ch_depth = (sgx + sgz, sgz, 5)
                draw_ops.append((
                    ch_depth,
                    lambda im=char_buf, xy=cxy, px=fx_c, py=fy_c:
                        canvas.alpha_composite(im, (round(xy[0] - px), round(xy[1] - py))),
                ))

    draw_ops.sort(key=lambda item: item[0])
    for _, fn in draw_ops:
        fn()

    # Title banner & labels
    draw = ImageDraw.Draw(canvas, "RGBA")
    font = ImageFont.load_default()
    draw.rectangle([0, 0, W, 56], fill=(22, 20, 26, 235))
    draw.text(
        (20, 12),
        "AGENT CONNECT: RE:CODE - 2:1 ISOMETRIC GRID-LOCK & 4-DIR ROTATION COMPOSITE QA",
        fill=(255, 238, 195, 255),
        font=font,
    )
    draw.text(
        (20, 32),
        "Cyan lines = exact 26.565 deg floor tile grid (128x64). Pod 1: Coding Desk rot 0/1/2/3 + seated Gemini/Claude/GPT. Pod 2: Browser Bay SE/NW. Lower: All stations SE/NW.",
        fill=(185, 225, 245, 255),
        font=font,
    )

    for pl in placements:
        wx, wy = g2w(pl["gx"] + 0.5, pl["gz"] + 0.5, origin)
        lbl = pl["label"]
        tw = len(lbl) * 6 + 10
        draw.rectangle([wx - tw / 2, wy + 22, wx + tw / 2, wy + 38], fill=(20, 18, 24, 200))
        draw.text((wx - tw / 2 + 5, wy + 25), lbl, fill=(255, 245, 215, 255), font=font)

    args.out.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(args.out)
    print(f"Wrote composite QA image -> {args.out} ({W}x{H})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
