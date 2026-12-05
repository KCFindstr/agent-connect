#!/usr/bin/env python3
"""
Agent Connect: Re:Code - Programmatic 2:1 Isometric Composite Visual QA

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
  python verify_iso_composite.py --pack assets/pack-default --out sheet.webp --pose-sheet
    (Phase 0-4 rig calibration sheet: 3 characters x 7 poses incl. back arms and the open-palm wave,
     the 26-patch eye-expression strip, and numeric gates; exits 1 if any gate fails)
"""

from __future__ import annotations

import argparse
import colorsys
import json
import math
from pathlib import Path
from typing import Any, Dict, List, Tuple

from PIL import Image, ImageChops, ImageDraw, ImageFont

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

        bx, by = bones.get(p["parent"], bones["torso"])
        ox = p["offset"]["x"]
        oy = p["offset"]["y"]
        if p["parent"] in view["parts"] and p.get("socket"):
            parent_p = view["parts"][p["parent"]]
            pbx, pby = bones.get(parent_p["parent"], bones["torso"])
            sx = (p["socket"]["x"] - parent_p["pivot"]["x"]) * parent_p["width"] * parent_p["scale"]
            sy = (p["socket"]["y"] - parent_p["pivot"]["y"]) * parent_p["height"] * parent_p["scale"]
            bx = pbx + parent_p["offset"]["x"] + sx
            by = pby + parent_p["offset"]["y"] + sy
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


def _affine_mul(m1: Tuple[float, ...], m2: Tuple[float, ...]) -> Tuple[float, ...]:
    a1, b1, c1, d1, tx1, ty1 = m1
    a2, b2, c2, d2, tx2, ty2 = m2
    return (
        a1 * a2 + c1 * b2,
        b1 * a2 + d1 * b2,
        a1 * c2 + c1 * d2,
        b1 * c2 + d1 * d2,
        a1 * tx2 + c1 * ty2 + tx1,
        b1 * tx2 + d1 * ty2 + ty1,
    )


def _affine_tr(tx: float, ty: float) -> Tuple[float, ...]:
    return (1.0, 0.0, 0.0, 1.0, tx, ty)


def _affine_rot(rad: float) -> Tuple[float, ...]:
    cs, sn = math.cos(rad), math.sin(rad)
    return (cs, sn, -sn, cs, 0.0, 0.0)


def _affine_sc(sx: float, sy: float) -> Tuple[float, ...]:
    return (sx, 0.0, 0.0, sy, 0.0, 0.0)


def _affine_apply(m: Tuple[float, ...], x: float, y: float) -> Tuple[float, float]:
    a, b, c, d, tx, ty = m
    return (a * x + c * y + tx, b * x + d * y + ty)


def _affine_inv(m: Tuple[float, ...]) -> Tuple[float, ...]:
    a, b, c, d, tx, ty = m
    det = a * d - b * c
    if abs(det) < 1e-9:
        return (1.0, 0.0, 0.0, 1.0, 0.0, 0.0)
    ia, ib, ic, id_ = d / det, -b / det, -c / det, a / det
    return (ia, ib, ic, id_, -(ia * tx + ic * ty), -(ib * tx + id_ * ty))


def _bend_knee_image(im: Image.Image, root_uv: Tuple[float, float], fold_deg: float) -> Image.Image:
    """Apply a smooth 2-bone knee fold in image space matching RigDeform.ts."""
    if abs(fold_deg) < 0.5:
        return im
    w, h = im.size
    pad = 80
    out = Image.new("RGBA", (w + pad * 2, h + pad * 2), (0, 0, 0, 0))
    rx, ry = root_uv[0] * w, root_uv[1] * h
    angle = math.radians(fold_deg)
    blend_half = 0.16 * max(1.0, h - ry)
    src = im.load()
    dst = out.load()
    for oy in range(out.height):
        ty = oy - pad
        # Approximate inverse mapping by iterating destination near source range
        dy = ty - ry
        for ox in range(out.width):
            tx = ox - pad
            dx = tx - rx
            # For inverse: estimate axial weight from distance below knee
            t = max(0.0, min(1.0, (dy + blend_half) / max(1.0, 2.0 * blend_half)))
            wgt = t * t * (3.0 - 2.0 * t)
            th = -angle * wgt
            cs, sn = math.cos(th), math.sin(th)
            sx = rx + dx * cs - dy * sn
            sy = ry + dx * sn + dy * cs
            ix, iy = round(sx), round(sy)
            if 0 <= ix < w and 0 <= iy < h:
                px = src[ix, iy]
                if px[3] > 0:
                    dst[ox, oy] = px
    return out



# Calibration poses (RigAnimator targets, deg). `open` = the raised near hand uses `openArmNear`
# (and a prop socketed in that hand is faded out, matching RigAnimator's open-palm hand-off).
POSES: List[Tuple[str, str, Dict[str, Any]]] = [
    ("front_rest", "Front Rest + Pivots", {"pivots": True}),
    ("back_rest", "Back (backArmNear/Far) + Pivots", {"pivots": True, "back": True}),
    ("seated", "Seated Knee Fold + Focused", {"expr": "focused"}),
    ("walk", "Walk Stride", {}),
    ("reading", "Reading (Hand Socket) + Focused", {"expr": "focused"}),
    ("wave", "Approval Wave (openArmNear) + Alert", {"expr": "alert", "open": True}),
    ("cheer", "Cheer (openArmNear) + Happy", {"expr": "happy", "open": True}),
]
EXPRESSION_KEYS = ["blink", "sleep", "happy", "alert", "focused"]
# RigAnimator raised near-hand target (deg, canvas sense): `openArmNear.raiseDeg` per art, else
# `RAISE_NEAR_DEG`; the cheer uses `raise + CHEER_RAISE_OFFSET_DEG`. The forearm art already points
# forward, so a small forward turn lifts the open palm in front of the chest (a larger one hides it behind
# the big chibi head, a backward one puts it behind the back); the arm keeps its zOrder slot behind the head.
RAISE_NEAR_DEG = -40.0
CHEER_RAISE_OFFSET_DEG = -7.0
# Near-palm sway amplitudes (deg) around those targets (approval +-7, cheer 0.75 x +-12 in RigAnimator).
RAISE_SWAY_DEG = 7.0
# How far (rig px) a shoulder pivot may sit from the torso: inside the radius of the round shoulder itself.
SHOULDER_REACH_PX = 14.0
CHEER_SWAY_DEG = 9.0


def _active_part(spec: Dict[str, Any], view_name: str, pname: str, use_open: bool) -> Dict[str, Any]:
    """Part spec with the Phase 4 arm variant swapped in exactly like `RigAnimator.buildView`."""
    p = dict(spec[view_name]["parts"][pname])
    variants = spec.get("armVariants", {})
    var = None
    if view_name == "back" and pname == "armNear":
        var = variants.get("backArmNear")
    elif view_name == "back" and pname == "armFar":
        var = variants.get("backArmFar")
    elif view_name == "front" and pname == "armNear" and use_open:
        var = variants.get("openArmNear")
    if var:
        p.update({"file": var["file"], "width": var["width"], "height": var["height"], "pivot": var["pivot"]})
        if var.get("scale") is not None:
            p["scale"] = var["scale"]
        p["_variant"] = True
    return p


def _raise_deg(spec: Dict[str, Any]) -> float:
    """Calibrated approval raise angle of a character's open-palm arm (RigAnimator `raiseNear`)."""
    open_var = spec.get("armVariants", {}).get("openArmNear") or {}
    value = open_var.get("raiseDeg")
    return float(value) if value is not None else RAISE_NEAR_DEG


def _alpha_at(im: Image.Image, x: float, y: float) -> int:
    ix, iy = round(x), round(y)
    if 0 <= ix < im.width and 0 <= iy < im.height:
        return im.getpixel((ix, iy))[3]
    return 0


def _solid_within(im: Image.Image, x: float, y: float, radius: float) -> int:
    """Strongest alpha within `radius` px: round chibi shoulders sit against the torso's edge, not inside it."""
    best = 0
    steps = max(1, int(radius))
    for dy in range(-steps, steps + 1):
        for dx in range(-steps, steps + 1):
            if dx * dx + dy * dy <= radius * radius:
                best = max(best, _alpha_at(im, x + dx, y + dy))
    return best


def _compose_posed_rig(
    pack_dir: Path,
    rigs: Dict[str, Any],
    char_id: str,
    pose_name: str,
    scale: float = 0.72,
    draw_pivots: bool = False,
    pose_opts: Dict[str, Any] | None = None,
) -> Tuple[Image.Image, Dict[str, Any]]:
    """Render one CrossPet rig in a named calibration pose using exact RigAnimator transforms."""
    opts = pose_opts or {}
    spec = rigs["characters"][char_id]
    kin = rigs["kinematics"]
    is_back = bool(opts.get("back"))
    view_name = "back" if is_back else "front"
    view = spec[view_name]
    use_open = bool(opts.get("open")) and "openArmNear" in spec.get("armVariants", {})
    parts = {name: _active_part(spec, view_name, name, use_open) for name in view["parts"]}
    z_order = view["zOrder"]

    W, H = 260, 290
    buf = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    feet_x, feet_y = W * 0.52, H - 36.0

    torso_rot = 0.0
    head_rot = 0.0
    leg_near_rot = 0.0
    leg_far_rot = 0.0
    leg_sy = 1.0
    leg_shift_x = 0.0
    knee_deg = 0.0
    arm_near_rot = 0.0
    arm_far_rot = 0.0
    tail_rot = 0.0
    wing_rot = 0.0
    hide_book = False
    lift = _raise_deg(spec) / RAISE_NEAR_DEG

    if pose_name == "seated":
        adj = kin["seatedAdjustments"]["front"]
        leg_near_rot = adj["legRotDeg"]
        leg_far_rot = adj["legRotDeg"]
        leg_sy = adj["legScaleY"]
        leg_shift_x = adj["legShiftX"]
        knee_deg = adj.get("kneeFoldDeg", 55.0)
        arm_near_rot = -34.0 * lift
        arm_far_rot = -34.0 * lift
    elif pose_name == "walk":
        torso_rot = 5.5
        head_rot = -3.5
        leg_near_rot = 24.0
        leg_far_rot = -21.0
        arm_near_rot = -22.0
        arm_far_rot = 20.0
        tail_rot = 8.0
        hide_book = True
    elif pose_name == "reading":
        arm_near_rot = -32.0 * lift
        arm_far_rot = -32.0 * lift
        head_rot = 5.0
    elif pose_name == "wave":
        torso_rot = -2.0
        head_rot = -4.0
        arm_near_rot = float(opts.get("nearDeg", _raise_deg(spec)))
    elif pose_name == "cheer":
        torso_rot = -3.0
        arm_near_rot = float(opts.get("nearDeg", _raise_deg(spec) + CHEER_RAISE_OFFSET_DEG))
        arm_far_rot = -46.0 * lift
        wing_rot = 16.0
        tail_rot = 12.0

    m_pelvis = _affine_tr(0.0, spec["hipY"])
    m_torso = _affine_mul(_affine_mul(m_pelvis, _affine_tr(0.0, spec["torsoPivotY"])), _affine_rot(math.radians(torso_rot)))
    m_neck = _affine_mul(m_torso, _affine_tr(spec["neckOffset"]["x"], spec["neckOffset"]["y"]))
    bones = {"pelvis": m_pelvis, "torso": m_torso, "neck": m_neck}

    posed_mats: Dict[str, Tuple[float, ...]] = {}
    own_rots: Dict[str, float] = {}
    eval_order: List[str] = []
    placed = set()

    def visit(name: str) -> None:
        if name in placed or name not in parts:
            return
        parent_ref = parts[name]["parent"]
        if parent_ref in parts and parent_ref not in bones:
            visit(parent_ref)
        placed.add(name)
        eval_order.append(name)

    for pname in z_order:
        visit(pname)

    hidden: set = set()
    for pname in eval_order:
        p = parts[pname]
        parent_ref = p["parent"]
        own = 0.0
        if parent_ref in parts and parent_ref not in bones and p.get("socket"):
            pp = parts[parent_ref]
            if pp.get("_variant") and pname != "armNear" and use_open and parent_ref == "armNear":
                # Open palm cannot hold the prop: RigAnimator fades it out before the swap.
                hidden.add(pname)
            sock = p["socket"]
            sx = (sock["x"] - pp["pivot"]["x"]) * pp["width"]
            sy = (sock["y"] - pp["pivot"]["y"]) * pp["height"]
            follow = p.get("followRotation", 1.0)
            unfollow = (1.0 - follow) * own_rots.get(parent_ref, 0.0)
            m = _affine_mul(posed_mats[parent_ref], _affine_tr(sx, sy))
            m = _affine_mul(m, _affine_sc(1.0 / pp["scale"], 1.0 / pp["scale"]))
            m = _affine_mul(m, _affine_rot(-unfollow))
            m = _affine_mul(m, _affine_tr(p["offset"]["x"], p["offset"]["y"]))
        else:
            m = bones.get(parent_ref, m_torso)
            if parent_ref == "neck":
                m = _affine_mul(m, _affine_rot(math.radians(head_rot)))
            if pname in ("legNear", "legFar"):
                own = math.radians(leg_near_rot if pname == "legNear" else leg_far_rot)
                m = _affine_mul(m, _affine_tr(p["offset"]["x"] + leg_shift_x, p["offset"]["y"]))
                m = _affine_mul(m, _affine_rot(own))
                m = _affine_mul(m, _affine_sc(1.0, leg_sy))
            elif pname in ("armNear", "armFar"):
                own = math.radians(arm_near_rot if pname == "armNear" else arm_far_rot)
                m = _affine_mul(m, _affine_tr(p["offset"]["x"], p["offset"]["y"]))
                m = _affine_mul(m, _affine_rot(own))
            elif pname == "tail":
                own = math.radians(tail_rot)
                m = _affine_mul(m, _affine_tr(p["offset"]["x"], p["offset"]["y"]))
                m = _affine_mul(m, _affine_rot(own))
            elif pname in ("wingNear", "wingFar"):
                own = math.radians(-wing_rot * 0.8 if pname == "wingFar" else wing_rot)
                m = _affine_mul(m, _affine_tr(p["offset"]["x"], p["offset"]["y"]))
                m = _affine_mul(m, _affine_rot(own))
            else:
                m = _affine_mul(m, _affine_tr(p["offset"]["x"], p["offset"]["y"]))
        m = _affine_mul(m, _affine_sc(p["scale"], p["scale"]))
        posed_mats[pname] = m
        own_rots[pname] = own
    if hide_book:
        hidden.update(n for n in parts if parts[n].get("socket"))

    screen_xform = _affine_mul(_affine_tr(feet_x, feet_y), _affine_sc(scale, scale))
    pivot_points: List[Tuple[str, float, float, int]] = []
    part_metrics: Dict[str, Any] = {}
    images: Dict[str, Image.Image] = {}

    for pname in z_order:
        p = parts[pname]
        im = Image.open(pack_dir / p["file"]).convert("RGBA")
        images[pname] = im
        pw, ph = im.size
        piv_alpha = _alpha_at(im, p["pivot"]["x"] * pw, p["pivot"]["y"] * ph)
        part_metrics[pname] = {"pivotAlpha": piv_alpha, "file": p["file"], "hidden": pname in hidden}
        if pname in hidden:
            continue

        pad = 0
        if pname in ("legNear", "legFar") and abs(knee_deg) > 0.5 and (p.get("deform") or {}).get("kind") == "knee":
            im = _bend_knee_image(im, (p["deform"]["root"]["x"], p["deform"]["root"]["y"]), knee_deg)
            pad = 80

        if p.get("farTint"):
            r_ch, g_ch, b_ch, a_ch = im.split()
            r_ch = r_ch.point(lambda v: round(v * 0.85))
            g_ch = g_ch.point(lambda v: round(v * 0.83))
            b_ch = b_ch.point(lambda v: round(v * 0.90))
            im = Image.merge("RGBA", (r_ch, g_ch, b_ch, a_ch))

        m_total = _affine_mul(screen_xform, posed_mats[pname])
        m_img = _affine_mul(m_total, _affine_tr(-p["pivot"]["x"] * pw - pad, -p["pivot"]["y"] * ph - pad))
        inv = _affine_inv(m_img)
        warped = im.transform(
            (W, H),
            Image.Transform.AFFINE,
            (inv[0], inv[2], inv[4], inv[1], inv[3], inv[5]),
            resample=Image.Resampling.BICUBIC,
        )
        buf.alpha_composite(warped)
        px_s, py_s = _affine_apply(m_total, 0.0, 0.0)
        pivot_points.append((pname, px_s, py_s, piv_alpha))

        # Phase 4 eye patch rides the posed head exactly like `RigAnimator.layoutOverlays`.
        expr_key = opts.get("expr")
        if pname == "head" and not is_back and expr_key and expr_key in spec.get("expressions", {}):
            e = spec["expressions"][expr_key]
            patch = Image.open(pack_dir / e["src"]).convert("RGBA")
            rect, off = e["rect"], e.get("offset", {"x": 0, "y": 0})
            m_patch = _affine_mul(
                m_total,
                _affine_tr(rect["x"] + off["x"] - p["pivot"]["x"] * p["width"], rect["y"] + off["y"] - p["pivot"]["y"] * p["height"]),
            )
            pinv = _affine_inv(m_patch)
            buf.alpha_composite(
                patch.transform((W, H), Image.Transform.AFFINE, (pinv[0], pinv[2], pinv[4], pinv[1], pinv[3], pinv[5]), resample=Image.Resampling.BICUBIC)
            )

    # Shoulder attachment: the torso's solid silhouette (alpha >= 128) must reach under each arm's shoulder.
    # Seen from behind, long hair over the shoulder hides the joint as well.
    if "torso" in posed_mats:
        t = parts["torso"]
        tinv = _affine_inv(posed_mats["torso"])
        for arm in ("armNear", "armFar"):
            if arm not in posed_mats or arm not in part_metrics:
                continue
            ax, ay = _affine_apply(posed_mats[arm], 0.0, 0.0)
            lx, ly = _affine_apply(tinv, ax, ay)
            part_metrics[arm]["shoulderOnTorsoAlpha"] = _solid_within(
                images["torso"], lx + t["pivot"]["x"] * images["torso"].width, ly + t["pivot"]["y"] * images["torso"].height, SHOULDER_REACH_PX / t["scale"]
            )
            if is_back and "head" in posed_mats:
                h = parts["head"]
                hx, hy = _affine_apply(_affine_inv(posed_mats["head"]), ax, ay)
                hair = _alpha_at(images["head"], hx + h["pivot"]["x"] * images["head"].width, hy + h["pivot"]["y"] * images["head"].height)
                part_metrics[arm]["shoulderOnTorsoAlpha"] = max(part_metrics[arm]["shoulderOnTorsoAlpha"], hair)

    # Raised open palm: share of its hand texels not hidden by the head. Every arm sprite is a bent
    # forearm pointing right with the sleeve hanging on the left, so the hand region is the opaque art at
    # x > 0.6 w, 0.2 h < y < 0.8 h (colour tests fail on cream sleeves).
    if use_open and "armNear" in posed_mats and "head" in posed_mats and "armNear" in images:
        arm_p, arm_im = parts["armNear"], images["armNear"]
        head_p, head_im = parts["head"], images["head"]
        hinv = _affine_inv(posed_mats["head"])
        apx = arm_im.load()
        total = shown = 0
        for ty in range(int(arm_im.height * 0.2), int(arm_im.height * 0.8), 2):
            for tx in range(int(arm_im.width * 0.6), arm_im.width, 2):
                if apx[tx, ty][3] < 128:
                    continue
                total += 1
                rx, ry = _affine_apply(posed_mats["armNear"], tx - arm_p["pivot"]["x"] * arm_im.width, ty - arm_p["pivot"]["y"] * arm_im.height)
                hx, hy = _affine_apply(hinv, rx, ry)
                if _alpha_at(head_im, hx + head_p["pivot"]["x"] * head_im.width, hy + head_p["pivot"]["y"] * head_im.height) < 128:
                    shown += 1
        part_metrics["armNear"]["palmVisible"] = shown / max(1, total)
        part_metrics["armNear"]["palmTexels"] = total

    if draw_pivots:
        draw = ImageDraw.Draw(buf, "RGBA")
        for pname, px_s, py_s, pa in pivot_points:
            col = (60, 255, 160, 235) if pa >= 128 else (255, 80, 90, 240)
            draw.line([(px_s - 5, py_s), (px_s + 5, py_s)], fill=col, width=1)
            draw.line([(px_s, py_s - 5), (px_s, py_s + 5)], fill=col, width=1)
            draw.ellipse([px_s - 2, py_s - 2, px_s + 2, py_s + 2], outline=col, width=1)

    return buf, part_metrics


def _patch_drift(head: Image.Image, patch: Image.Image, rect: Dict[str, int], search: int = 4) -> Tuple[int, int, float]:
    """Best integer shift of an eye patch against its head over the patch's own opaque border band.

    The outer ~12 px of every patch copies the head art (only the eyes inside change), so the shift that
    minimizes the colour error there is the patch's registration drift. Returns `(dx, dy, mae)`.
    """
    pw, ph = patch.size
    P = patch.load()
    Hd = head.load()
    pts = [(x, y) for y in range(ph) for x in range(pw) if min(x, y, pw - 1 - x, ph - 1 - y) < 12 and P[x, y][3] > 150]
    best = (0, 0, float("inf"))
    for dy in range(-search, search + 1):
        for dx in range(-search, search + 1):
            err = 0.0
            n = 0
            for x, y in pts:
                hx, hy = rect["x"] + dx + x, rect["y"] + dy + y
                if not (0 <= hx < head.width and 0 <= hy < head.height):
                    continue
                hp = Hd[hx, hy]
                if hp[3] < 200:
                    continue
                pp = P[x, y]
                err += abs(hp[0] - pp[0]) + abs(hp[1] - pp[1]) + abs(hp[2] - pp[2])
                n += 1
            if n > 50 and err / n / 3.0 < best[2]:
                best = (dx, dy, err / n / 3.0)
    return best


def _iris_centres(im: Image.Image) -> Tuple[Tuple[float, int], Tuple[float, int]]:
    """Mean x (0..1) and texel count of the saturated rose-pink and golden-yellow iris texels."""
    w, h = im.size
    px = im.load()
    sums = {"pink": [0.0, 0], "gold": [0.0, 0]}
    for y in range(h):
        for x in range(w):
            r, g, b, a = px[x, y]
            if a < 200:
                continue
            hh, ll, ss = colorsys.rgb_to_hls(r / 255.0, g / 255.0, b / 255.0)
            if ss <= 0.6 or not 0.25 < ll < 0.65:
                continue
            hd = hh * 360.0
            key = "pink" if 325.0 < hd < 350.0 else "gold" if 25.0 < hd < 50.0 else None
            if key:
                sums[key][0] += x / w
                sums[key][1] += 1
    return tuple((total / n if n else -1.0, n) for total, n in sums.values())  # type: ignore[return-value]


def _upper_arm_shift(base: Image.Image, var: Image.Image, frac: float = 0.32, rng: Tuple[int, int] = (30, 14)) -> Tuple[int, int, float]:
    """Translation `(dx, dy)` that best overlays the variant's upper arm onto the base arm (mask IoU)."""
    # The same slice of both arms: an open hand makes its art taller, which must not move the shoulder.
    top = int(min(base.height, var.height) * frac)

    def top_mask(im: Image.Image) -> Image.Image:
        a = im.getchannel("A").point(lambda v: 255 if v >= 128 else 0)
        return a.crop((0, 0, im.width, top))

    bm, vm = top_mask(base), top_mask(var)
    Wc = max(bm.width, vm.width) + 2 * rng[0]
    Hc = max(bm.height, vm.height) + 2 * rng[1]
    cb = Image.new("L", (Wc, Hc), 0)
    cb.paste(bm, (rng[0], rng[1]))
    best = (0, 0, -1.0)
    for dy in range(-rng[1], rng[1] + 1):
        for dx in range(-rng[0], rng[0] + 1):
            cv = Image.new("L", (Wc, Hc), 0)
            cv.paste(vm, (rng[0] + dx, rng[1] + dy))
            inter = ImageChops.multiply(cb, cv).point(lambda v: 255 if v else 0).histogram()[255]
            union = ImageChops.lighter(cb, cv).histogram()[255]
            iou = inter / max(1, union)
            if iou > best[2]:
                best = (dx, dy, iou)
    return best


def _head_expression_cell(pack_dir: Path, spec: Dict[str, Any], key: str | None, left: bool, cell: Tuple[int, int]) -> Image.Image:
    """Head art with one eye patch composited at its rect (left = Gemini `head_left`, mirrored on screen)."""
    head_spec = spec["front"]["parts"]["head"]
    head_file = head_spec["leftFile"] if left and head_spec.get("leftFile") else head_spec["file"]
    head = Image.open(pack_dir / head_file).convert("RGBA")
    if key:
        e = spec["expressions"][key]
        src = e["leftSrc"] if left and e.get("leftSrc") else e["src"]
        rect = (e.get("leftRect") if left and e.get("leftRect") else None) or e["rect"]
        off = e.get("offset", {"x": 0, "y": 0})
        head.alpha_composite(Image.open(pack_dir / src).convert("RGBA"), (rect["x"] + off["x"], rect["y"] + off["y"]))
    if left:
        head = head.transpose(Image.Transpose.FLIP_LEFT_RIGHT)
    k = min((cell[0] - 16) / head.width, (cell[1] - 22) / head.height)
    return head.resize((max(1, round(head.width * k)), max(1, round(head.height * k))), Image.Resampling.LANCZOS)


def run_pose_sheet_checks(pack_dir: Path, rigs: Dict[str, Any], pose_metrics: Dict[str, Dict[str, Any]]) -> List[Tuple[bool, str]]:
    """Numeric Phase 0-4 calibration gates printed on the sheet and to stdout."""
    checks: List[Tuple[bool, str]] = []
    max_drift = 0
    worst = ""
    invalid_patches: List[str] = []
    for cid, spec in rigs["characters"].items():
        head_spec = spec["front"]["parts"]["head"]
        head = Image.open(pack_dir / head_spec["file"]).convert("RGBA")
        head_left = Image.open(pack_dir / head_spec["leftFile"]).convert("RGBA") if head_spec.get("leftFile") else None
        for key in EXPRESSION_KEYS:
            e = spec.get("expressions", {}).get(key)
            if not e:
                checks.append((False, f"{cid}.{key}: eye patch missing"))
                continue
            for left in (False, True):
                if left and not (e.get("leftSrc") and head_left is not None):
                    continue
                patch = Image.open(pack_dir / (e["leftSrc"] if left else e["src"])).convert("RGBA")
                rect = (e.get("leftRect") if left else None) or e["rect"]
                patch_name = f"{cid}.{key}{'_left' if left else ''}"
                if patch.size != (rect["w"], rect["h"]):
                    checks.append((False, f"{patch_name}: patch {patch.size} != rect {rect['w']}x{rect['h']}"))
                dx, dy, err = _patch_drift(head_left if left else head, patch, rect)
                if not math.isfinite(err):
                    invalid_patches.append(patch_name)
                    checks.append((False, f"{patch_name}: blank/non-overlapping eye patch (non-finite drift error)"))
                    continue
                d = max(abs(dx), abs(dy))
                if d >= max_drift:
                    max_drift, worst = d, patch_name
        hetero = spec.get("heterochromia", {})
        if hetero.get("enabled"):
            for key in ("alert", "focused"):
                e = spec["expressions"][key]
                mir = Image.open(pack_dir / e["leftSrc"]).convert("RGBA").transpose(Image.Transpose.FLIP_LEFT_RIGHT)
                views = [_iris_centres(im) for im in (Image.open(pack_dir / e["src"]).convert("RGBA"), mir)]
                ok = all(pink[1] >= 60 and gold[1] >= 60 and gold[0] - pink[0] > 0.2 for pink, gold in views)
                text = ", ".join(f"pink {pink[1]} px at {pink[0]:.2f}, gold {gold[1]} px at {gold[0]:.2f}" for pink, gold in views)
                checks.append((ok, f"{cid}.{key} heterochromia: {text} of the patch width (head / head_left mirrored), gold right of pink"))
    checks.append((not invalid_patches and max_drift <= 1, f"eye-patch registration: max drift {max_drift} px over 26 patches (worst {worst}, invalid {len(invalid_patches)}), gate <= 1 px"))

    for cid, spec in rigs["characters"].items():
        variants = spec.get("armVariants", {})
        base = spec["front"]["parts"]["armNear"]
        open_var = variants.get("openArmNear")
        if open_var:
            b_im = Image.open(pack_dir / base["file"]).convert("RGBA")
            v_im = Image.open(pack_dir / open_var["file"]).convert("RGBA")
            dx, dy, iou = _upper_arm_shift(b_im, v_im)
            # Base pivot texel expressed in the variant's texel space after the best overlay.
            want_x = base["pivot"]["x"] * b_im.width - dx
            want_y = base["pivot"]["y"] * b_im.height - dy
            ex = open_var["pivot"]["x"] * v_im.width - want_x
            ey = open_var["pivot"]["y"] * v_im.height - want_y
            err = math.hypot(ex, ey)
            checks.append((err <= 1.5, f"{cid}.openArmNear shoulder continuity vs armNear: pivot error {err:.2f} tex px (IoU {iou:.3f}), gate <= 1.5"))
        low = []
        off_torso = []
        for pose_id, pm in pose_metrics.get(cid, {}).items():
            for pname, m in pm.items():
                # The neck joint sits under the chin on the torso by design (head and back hair rotate about the neck).
                if m["pivotAlpha"] < 128 and pname not in ("head", "backHair"):
                    low.append(f"{pose_id}.{pname}")
                if "shoulderOnTorsoAlpha" in m and m["shoulderOnTorsoAlpha"] < 128:
                    off_torso.append(f"{pose_id}.{pname}={m['shoulderOnTorsoAlpha']}")
        checks.append((not low, f"{cid}: solid-pixel limb/tail/wing/prop pivots in every pose incl. variants (low-alpha: {low or 'none'})"))
        checks.append((not off_torso, f"{cid}: every arm shoulder lands on the (back)torso silhouette (off: {off_torso or 'none'})"))
        back = spec["back"]["zOrder"]
        order_ok = back.index("armFar") < back.index("torso") < back.index("armNear") < back.index("head")
        order_ok = order_ok and all(back.index(n) < back.index("torso") for n in ("tail", "wingFar") if n in back)
        # The near wing grows from the back that faces the viewer.
        order_ok = order_ok and ("wingNear" not in back or back.index("torso") < back.index("wingNear") < back.index("head"))
        checks.append((order_ok, f"{cid}: back z-order armFar < backTorso < backArmNear < backHead (tail and far wing behind torso)"))
        for pose_id in ("wave", "cheer"):
            # With overhead art a cheer never shows the open palm.
            if pose_id == "cheer" and variants.get("raisedArmNear"):
                continue
            pm = pose_metrics.get(cid, {}).get(pose_id, {})
            arm = pm.get("armNear", {})
            props = [n for n, m in pm.items() if spec["front"]["parts"].get(n, {}).get("socket")]
            if open_var:
                ok = arm.get("file") == open_var["file"] and all(pm[n]["hidden"] for n in props)
                checks.append((ok, f"{cid}.{pose_id}: openArmNear active, held props hidden ({props or 'none'})"))
                # Palm visibility across the whole wave sway (centre and both extremes).
                raise_deg = _raise_deg(spec)
                centre, sway = (raise_deg, RAISE_SWAY_DEG) if pose_id == "wave" else (raise_deg + CHEER_RAISE_OFFSET_DEG, CHEER_SWAY_DEG)
                opts = dict(next(o for k, _, o in POSES if k == pose_id))
                seen = []
                for deg in (centre - sway, centre, centre + sway):
                    _, sm = _compose_posed_rig(pack_dir, rigs, cid, pose_id, pose_opts={**opts, "nearDeg": deg})
                    seen.append(sm["armNear"].get("palmVisible", 0.0))
                checks.append((min(seen) >= 0.5, f"{cid}.{pose_id}: open palm visible in front of the chest {min(seen) * 100:.0f}-{max(seen) * 100:.0f}% over {centre:.0f}+-{sway:.0f} deg sway, gate >= 50%"))
    return checks


def render_pose_calibration_sheet(pack_dir: Path, rigs: Dict[str, Any], out_path: Path, max_bytes: int = 550_000) -> List[Tuple[bool, str]]:
    """Render the Phase 0-4 sheet: 3 characters x 7 poses, the 26-patch expression strip and numeric gates."""
    chars = ["gemini", "claude", "gpt"]
    cell_w, cell_h = 252, 292
    header_h = 62
    left_w = 96
    pose_w = left_w + len(POSES) * cell_w
    expr_cell = (176, 168)
    expr_rows = [("gemini", False), ("gemini", True), ("claude", False), ("gpt", False)]
    expr_cols: List[str | None] = [None, *EXPRESSION_KEYS]
    strip_y = header_h + len(chars) * cell_h + 8
    strip_h = 26 + len(expr_rows) * expr_cell[1]
    W = pose_w
    H = strip_y + strip_h + 8
    canvas = Image.new("RGBA", (W, H), (22, 24, 34, 255))
    draw = ImageDraw.Draw(canvas, "RGBA")
    font = ImageFont.load_default()

    draw.rectangle([0, 0, W, header_h], fill=(16, 18, 28, 255))
    draw.text(
        (16, 10),
        "CROSSPET RIG CALIBRATION SHEET (PHASE 0-4): PIVOTS, BACK ARMS, OPEN-PALM WAVE, HAND-SOCKETED BOOK, KNEE FOLD, EYE PATCHES",
        fill=(255, 238, 195, 255),
        font=font,
    )
    draw.text(
        (16, 28),
        "Green crosshair = solid-pixel pivot (alpha >= 128), red = transparent. Eye patches + arm variants composited with the exact RigAnimator affines; book fades out while the open palm waves.",
        fill=(165, 215, 245, 255),
        font=font,
    )
    for col_i, (_, title, _) in enumerate(POSES):
        x0 = left_w + col_i * cell_w
        draw.rectangle([x0, header_h - 18, x0 + cell_w - 2, header_h], fill=(32, 36, 52, 255))
        draw.text((x0 + 8, header_h - 14), title, fill=(225, 235, 255, 255), font=font)

    pose_metrics: Dict[str, Dict[str, Any]] = {}
    for row_i, cid in enumerate(chars):
        y0 = header_h + row_i * cell_h
        draw.rectangle([0, y0, left_w - 2, y0 + cell_h - 2], fill=(28, 30, 44, 255))
        draw.text((14, y0 + cell_h // 2 - 10), cid.upper(), fill=(255, 230, 175, 255), font=font)
        pose_metrics[cid] = {}
        for col_i, (pose_id, _, opts) in enumerate(POSES):
            x0 = left_w + col_i * cell_w
            bg = (34, 38, 52, 255) if (row_i + col_i) % 2 == 0 else (30, 34, 46, 255)
            draw.rectangle([x0, y0, x0 + cell_w - 2, y0 + cell_h - 2], fill=bg)
            gy = y0 + cell_h - 40
            draw.line([(x0 + 18, gy), (x0 + cell_w - 18, gy)], fill=(90, 105, 135, 140), width=1)
            pose_im, metrics = _compose_posed_rig(pack_dir, rigs, cid, pose_id, scale=0.72, draw_pivots=bool(opts.get("pivots")), pose_opts=opts)
            canvas.alpha_composite(pose_im, (x0 - 4, y0))
            pose_metrics[cid][pose_id] = metrics

    # Expression strip: base + 5 patches per head (Gemini also left-facing, mirrored like the rig).
    draw.rectangle([0, strip_y, W, strip_y + 22], fill=(16, 18, 28, 255))
    draw.text((16, strip_y + 5), "PHASE 4 EYE PATCHES ON THEIR HEADS (base | blink | sleep | happy | alert | focused); gemini L = head_left + *_left patches, mirrored on screen", fill=(255, 238, 195, 255), font=font)
    for r_i, (cid, left) in enumerate(expr_rows):
        spec = rigs["characters"][cid]
        y0 = strip_y + 26 + r_i * expr_cell[1]
        draw.rectangle([0, y0, left_w - 2, y0 + expr_cell[1] - 2], fill=(28, 30, 44, 255))
        draw.text((14, y0 + expr_cell[1] // 2 - 6), f"{cid.upper()}{' L' if left else ''}", fill=(255, 230, 175, 255), font=font)
        for c_i, key in enumerate(expr_cols):
            x0 = left_w + c_i * expr_cell[0]
            draw.rectangle([x0, y0, x0 + expr_cell[0] - 2, y0 + expr_cell[1] - 2], fill=(244, 238, 226, 255))
            draw.text((x0 + 6, y0 + 4), key or "base", fill=(60, 52, 70, 255), font=font)
            im = _head_expression_cell(pack_dir, spec, key, left, expr_cell)
            canvas.alpha_composite(im, (x0 + (expr_cell[0] - im.width) // 2, y0 + 18))

    checks = run_pose_sheet_checks(pack_dir, rigs, pose_metrics)
    rx = left_w + len(expr_cols) * expr_cell[0] + 14
    ry = strip_y + 30
    draw.text((rx, ry), "NUMERIC GATES", fill=(255, 238, 195, 255), font=font)
    for i, (ok, text) in enumerate(checks):
        line = ("PASS " if ok else "FAIL ") + text
        if len(line) > 118:
            line = line[:115] + "..."
        draw.text((rx, ry + 16 + i * 13), line, fill=(120, 240, 170, 255) if ok else (255, 110, 110, 255), font=font)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    rgb = canvas.convert("RGB")
    if out_path.suffix.lower() == ".webp":
        quality = 90
        while True:
            rgb.save(out_path, format="WEBP", quality=quality, method=6)
            if out_path.stat().st_size < max_bytes or quality <= 60:
                break
            quality -= 4
    else:
        rgb.save(out_path)
    checks.append((out_path.stat().st_size < max_bytes, f"sheet size {out_path.stat().st_size} bytes < {max_bytes}"))
    return checks


def main() -> int:
    ap = argparse.ArgumentParser(description="Render 2:1 isometric alignment composite QA PNG or rig pose sheet")
    ap.add_argument("--pack", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--pose-sheet", action="store_true", help="Render the Phase 0-4 CrossPet rig calibration sheet (3 x 7 poses + eye-patch strip + numeric gates)")
    args = ap.parse_args()

    rigs = json.loads((args.pack / "rigs.json").read_text(encoding="utf-8"))
    if args.pose_sheet:
        checks = render_pose_calibration_sheet(args.pack, rigs, args.out)
        print(f"Wrote pose calibration sheet -> {args.out} ({args.out.stat().st_size} bytes)")
        for ok, text in checks:
            print(f"  {'PASS' if ok else 'FAIL'} {text}")
        failed = sum(1 for ok, _ in checks if not ok)
        print(f"  {len(checks) - failed}/{len(checks)} calibration gates passed")
        return 1 if failed else 0

    furniture = json.loads((args.pack / "furniture.json").read_text(encoding="utf-8"))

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
