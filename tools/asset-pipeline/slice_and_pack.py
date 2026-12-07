#!/usr/bin/env python3
"""
Agent Connect: Re:Code - Reusable 2D Asset Pipeline (slice_and_pack.py)

Capabilities:
  1. Flood-fill `#00FF00` chroma-key background removal with adaptive corner sampling,
     optional enclosed chroma-hole clearing (safe for green foliage/windows), and
     multi-pass edge despill + anti-halo alpha feathering.
  2. Connected-component sprite sheet slicer with dilation merge radius, row-major
     ordering, debug contact sheet generation, and high-quality WebP export.
  3. Vertical-strip isometric metadata generator for multi-tile furniture sorting
     (anchors each vertical strip to its tile back-corner for O(n log n) depth sort).
  4. Pack manifest generator (`manifest.json`) + checkerboard QA sheet renderer.

Usage examples:
  python slice_and_pack.py slice sheet.png out_dir --prefix batch_a --names tile_wood tile_stone rug_pod --max-dim 512
  python slice_and_pack.py single portrait.png out_dir/portrait_gemini.webp --max-dim 512
  python slice_and_pack.py strips out_dir/desk_front.webp --tiles-w 2 --tiles-h 1
  python slice_and_pack.py qa-sheet out_dir qa_contact.png --cols 4
  python slice_and_pack.py manifest pack-default/
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import sys
from collections import deque
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

from PIL import Image, ImageDraw, ImageFilter


def _green_score(r: int, g: int, b: int) -> int:
    return g - max(r, b)


def has_native_alpha_background(img: Image.Image) -> bool:
    """Return True if the image already has transparent RGBA corners (skip chroma-keying)."""
    if img.mode not in ("RGBA", "LA"):
        return False
    rgba = img.convert("RGBA")
    w, h = rgba.size
    corners = [rgba.getpixel((0, 0)), rgba.getpixel((w - 1, 0)), rgba.getpixel((0, h - 1)), rgba.getpixel((w - 1, h - 1))]
    return all(c[3] < 16 for c in corners)


def prepare_rgba(
    img: Image.Image,
    *,
    punch_interior_holes: bool = True,
    preserve_foliage: bool = False,
    despill_passes: int = 3,
    alpha_floor: int = 16,
) -> Image.Image:
    """Preserve native transparency if present, otherwise run #00FF00 flood-fill chroma keying."""
    if has_native_alpha_background(img):
        rgba = img.convert("RGBA")
        px = rgba.load()
        for y in range(rgba.height):
            for x in range(rgba.width):
                if px[x, y][3] < alpha_floor:
                    px[x, y] = (0, 0, 0, 0)
        return rgba
    return remove_chroma_green(
        img,
        punch_interior_holes=punch_interior_holes,
        preserve_foliage=preserve_foliage,
        despill_passes=despill_passes,
    )


def remove_chroma_green(
    img: Image.Image,
    *,
    punch_interior_holes: bool = True,
    preserve_foliage: bool = False,
    despill_passes: int = 3,
) -> Image.Image:
    """Remove `#00FF00` chroma-key background with border flood-fill and edge despill."""
    rgba = img.convert("RGBA")
    w, h = rgba.size
    px = rgba.load()

    # Sample the 4 corners to adapt to slight compression/shade variance in #00FF00
    corners = [
        px[min(2, w - 1), min(2, h - 1)],
        px[max(0, w - 3), min(2, h - 1)],
        px[min(2, w - 1), max(0, h - 3)],
        px[max(0, w - 3), max(0, h - 3)],
    ]
    bg_r = sum(c[0] for c in corners) / 4.0
    bg_g = sum(c[1] for c in corners) / 4.0
    bg_b = sum(c[2] for c in corners) / 4.0

    # Guard: only treat corners as chroma green if they actually look green
    corners_are_green = (bg_g - max(bg_r, bg_b)) > 40 and bg_g > 120
    if not corners_are_green:
        bg_r, bg_g, bg_b = 0.0, 255.0, 0.0

    gs_thresh = 48 if preserve_foliage else 36
    dist_thresh = 85 if preserve_foliage else 105

    def is_bg_candidate(r: int, g: int, b: int) -> bool:
        gs = _green_score(r, g, b)
        dist = abs(r - bg_r) + abs(g - bg_g) + abs(b - bg_b)
        return (gs > gs_thresh and g > 115) or dist < dist_thresh

    visited = bytearray(w * h)
    q: deque[Tuple[int, int]] = deque()

    for x in range(w):
        for y in (0, h - 1):
            idx = y * w + x
            if not visited[idx]:
                r, g, b, _ = px[x, y]
                if is_bg_candidate(r, g, b):
                    visited[idx] = 1
                    q.append((x, y))
    for y in range(h):
        for x in (0, w - 1):
            idx = y * w + x
            if not visited[idx]:
                r, g, b, _ = px[x, y]
                if is_bg_candidate(r, g, b):
                    visited[idx] = 1
                    q.append((x, y))

    while q:
        x, y = q.popleft()
        for nx, ny in ((x + 1, y), (x - 1, y), (x, y + 1), (x, y - 1)):
            if 0 <= nx < w and 0 <= ny < h:
                idx = ny * w + nx
                if not visited[idx]:
                    r, g, b, _ = px[nx, ny]
                    if is_bg_candidate(r, g, b):
                        visited[idx] = 1
                        q.append((nx, ny))

    # Punch out enclosed neon chroma holes (e.g. between easel legs, chair rungs, handles)
    # Using strict pure neon-green threshold so natural olive/emerald foliage is preserved.
    if punch_interior_holes:
        hole_gs = 115 if preserve_foliage else 85
        hole_g = 195 if preserve_foliage else 170
        hole_rb = 95 if preserve_foliage else 120
        for y in range(h):
            for x in range(w):
                idx = y * w + x
                if not visited[idx]:
                    r, g, b, _ = px[x, y]
                    if _green_score(r, g, b) > hole_gs and g > hole_g and r < hole_rb and b < hole_rb:
                        visited[idx] = 1

    for y in range(h):
        for x in range(w):
            if visited[y * w + x]:
                px[x, y] = (0, 0, 0, 0)

    # Multi-pass rim despill & anti-halo alpha feathering on pixels bordering transparency
    for _ in range(despill_passes):
        edge_pixels = []
        for y in range(1, h - 1):
            for x in range(1, w - 1):
                r, g, b, a = px[x, y]
                if a == 0:
                    continue
                if (
                    px[x - 1, y][3] == 0
                    or px[x + 1, y][3] == 0
                    or px[x, y - 1][3] == 0
                    or px[x, y + 1][3] == 0
                ):
                    gs = _green_score(r, g, b)
                    if gs > 12:
                        edge_pixels.append((x, y, r, g, b, a, gs))
        for x, y, r, g, b, a, gs in edge_pixels:
            if gs > 52:
                px[x, y] = (0, 0, 0, 0)
            else:
                new_g = min(g, max(r, b))
                fade = max(0.0, 1.0 - (gs - 8) / 50.0)
                new_a = max(0, int(a * fade))
                px[x, y] = (r, new_g, b, new_a)

    return rgba


def save_webp(
    im: Image.Image,
    out_path: str | Path,
    *,
    max_dim: Optional[int] = None,
    quality: int = 90,
) -> Tuple[int, int]:
    """Export an RGBA image as crisp WebP, optionally downscaling proportionally to max_dim."""
    rgba = im.convert("RGBA")
    bbox = rgba.getbbox()
    if bbox:
        rgba = rgba.crop(bbox)
    if max_dim and (rgba.width > max_dim or rgba.height > max_dim):
        rgba.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)
    out = Path(out_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    rgba.save(out, "WEBP", quality=quality, method=6)
    return rgba.size


def extract_components(
    rgba: Image.Image,
    out_dir: str | Path,
    prefix: str,
    *,
    min_area: int = 1200,
    merge_radius: int = 4,
    row_buckets: int = 2,
    names: Optional[Sequence[str]] = None,
    max_dim: Optional[int] = None,
    export_webp: bool = True,
) -> List[Dict[str, Any]]:
    """Connected-component slicer with debug sheet & optional WebP naming."""
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    w, h = rgba.size

    sw, sh = max(1, w // 2), max(1, h // 2)
    small = rgba.resize((sw, sh), Image.Resampling.BILINEAR)
    spx = small.load()

    visited = bytearray(sw * sh)
    boxes: List[List[int]] = []
    min_small_area = max(16, min_area // 4)
    offsets = range(-merge_radius, merge_radius + 1)

    for y in range(sh):
        for x in range(sw):
            idx = y * sw + x
            if visited[idx] or spx[x, y][3] < 24:
                continue
            q = deque([(x, y)])
            visited[idx] = 1
            minx = maxx = x
            miny = maxy = y
            area = 0
            while q:
                cx, cy = q.popleft()
                area += 1
                if cx < minx:
                    minx = cx
                if cx > maxx:
                    maxx = cx
                if cy < miny:
                    miny = cy
                if cy > maxy:
                    maxy = cy
                for dy in offsets:
                    ny = cy + dy
                    if not (0 <= ny < sh):
                        continue
                    for dx in offsets:
                        nx = cx + dx
                        if not (0 <= nx < sw):
                            continue
                        nidx = ny * sw + nx
                        if not visited[nidx] and spx[nx, ny][3] >= 24:
                            visited[nidx] = 1
                            q.append((nx, ny))
            if area >= min_small_area:
                boxes.append([
                    max(0, minx * 2 - 4),
                    max(0, miny * 2 - 4),
                    min(w, (maxx + 1) * 2 + 4),
                    min(h, (maxy + 1) * 2 + 4),
                    area * 4,
                ])

    bucket_h = max(1, h // max(1, row_buckets))
    boxes.sort(key=lambda b: ((b[1] + b[3]) // 2 // bucket_h, b[0]))

    debug = Image.new("RGBA", (w, h), (34, 38, 52, 255))
    debug.alpha_composite(rgba)
    draw = ImageDraw.Draw(debug)

    results: List[Dict[str, Any]] = []
    for i, (x0, y0, x1, y1, area) in enumerate(boxes):
        crop = rgba.crop((x0, y0, x1, y1))
        tb = crop.getbbox()
        if not tb:
            continue
        crop = crop.crop(tb)
        x0, y0, x1, y1 = x0 + tb[0], y0 + tb[1], x0 + tb[2], y0 + tb[3]

        stem = names[i] if (names and i < len(names)) else f"{prefix}_part_{i}"
        ext = "webp" if export_webp else "png"
        fname = f"{stem}.{ext}"
        fpath = out / fname

        if export_webp:
            final_size = save_webp(crop, fpath, max_dim=max_dim)
        else:
            if max_dim and (crop.width > max_dim or crop.height > max_dim):
                crop.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)
            crop.save(fpath)
            final_size = crop.size

        draw.rectangle([x0, y0, x1, y1], outline=(255, 80, 180, 255), width=3)
        draw.rectangle([x0, y0, x0 + 180, y0 + 26], fill=(255, 80, 180, 220))
        draw.text((x0 + 6, y0 + 6), f"{i}: {stem}", fill=(255, 255, 255, 255))

        results.append({
            "id": i,
            "name": stem,
            "file": fname,
            "sourceBbox": [x0, y0, x1, y1],
            "rawSize": [x1 - x0, y1 - y0],
            "size": list(final_size),
            "area": area,
        })

    debug.save(out / f"{prefix}_debug.png")
    return results


def compute_vertical_strips(
    width: int,
    height: int,
    tiles_w: int,
    tiles_h: int,
    *,
    export_dir: Optional[Path] = None,
    src_image: Optional[Image.Image] = None,
    stem: str = "sprite",
) -> List[Dict[str, Any]]:
    """
    Compute deterministic per-tile vertical strip slices for multi-tile isometric furniture.
    For a (tiles_w x tiles_h) footprint, the total horizontal span covers (tiles_w + tiles_h)
    half-tile columns; each strip is anchored at its tile back-corner for depth sorting.
    """
    strip_count = max(1, tiles_w + tiles_h - 1)
    strips: List[Dict[str, Any]] = []
    for idx in range(strip_count):
        x0 = round(idx * width / strip_count)
        x1 = round((idx + 1) * width / strip_count)
        # Map strip column to back-corner local tile coordinates (dx, dz)
        dx = max(0, idx - (tiles_h - 1))
        dz = max(0, (tiles_h - 1) - idx)
        entry: Dict[str, Any] = {
            "stripIndex": idx,
            "x": x0,
            "y": 0,
            "width": max(1, x1 - x0),
            "height": height,
            "tileAnchor": {"dx": dx, "dz": dz},
            "depthBias": round((dx + dz) * 0.5, 3),
        }
        if export_dir is not None and src_image is not None:
            strip_im = src_image.crop((x0, 0, x1, height))
            strip_file = f"{stem}_strip_{idx}.webp"
            export_dir.mkdir(parents=True, exist_ok=True)
            strip_im.save(export_dir / strip_file, "WEBP", quality=90, method=6)
            entry["file"] = strip_file
        strips.append(entry)
    return strips


def render_qa_sheet(
    image_paths: Sequence[Path],
    out_path: Path,
    *,
    cols: int = 4,
    cell: int = 280,
) -> Path:
    """Render a checkerboard-backed QA contact sheet to expose any green halos or clipped edges."""
    if not image_paths:
        raise RuntimeError("No images provided for QA sheet")
    rows = math.ceil(len(image_paths) / cols)
    pad = 16
    label_h = 28
    cw = cols * (cell + pad) + pad
    ch = rows * (cell + label_h + pad) + pad
    sheet = Image.new("RGBA", (cw, ch), (28, 30, 40, 255))
    draw = ImageDraw.Draw(sheet)

    # Prebuild checkerboard tile (dark + mid gray so both light & dark halos pop!)
    chk = Image.new("RGBA", (cell, cell), (52, 56, 68, 255))
    cdraw = ImageDraw.Draw(chk)
    sq = 16
    for cy in range(0, cell, sq):
        for cx in range(0, cell, sq):
            if ((cx // sq) + (cy // sq)) % 2 == 1:
                cdraw.rectangle([cx, cy, cx + sq - 1, cy + sq - 1], fill=(74, 78, 92, 255))

    for i, path in enumerate(image_paths):
        r, c = divmod(i, cols)
        ox = pad + c * (cell + pad)
        oy = pad + r * (cell + label_h + pad)
        sheet.paste(chk, (ox, oy))
        with Image.open(path) as im:
            rgba = im.convert("RGBA")
            w0, h0 = rgba.size
            thumb = rgba.copy()
            thumb.thumbnail((cell - 16, cell - 16), Image.Resampling.LANCZOS)
            tx = ox + (cell - thumb.width) // 2
            ty = oy + (cell - thumb.height) // 2
            sheet.alpha_composite(thumb, (tx, ty))
            label = f"{path.name} ({w0}x{h0})"
        draw.rectangle([ox, oy + cell, ox + cell, oy + cell + label_h], fill=(20, 22, 30, 255))
        draw.text((ox + 6, oy + cell + 7), label, fill=(240, 236, 225, 255))

    out_path.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(out_path)
    return out_path


def build_pack_manifest(pack_dir: Path) -> Dict[str, Any]:
    """Scan a pack directory and generate pack-default/manifest.json with dimensions & SHA-256."""
    categories = ["characters", "tiles", "furniture", "portraits", "icons"]
    assets: Dict[str, List[Dict[str, Any]]] = {}
    total_files = 0
    total_bytes = 0

    for cat in categories:
        cat_dir = pack_dir / cat
        items: List[Dict[str, Any]] = []
        if cat_dir.exists():
            for p in sorted(cat_dir.rglob("*.webp")):
                rel = p.relative_to(pack_dir).as_posix()
                data = p.read_bytes()
                sha = hashlib.sha256(data).hexdigest()[:16]
                with Image.open(p) as im:
                    w, h = im.size
                items.append({
                    "id": p.stem if cat != "characters" else f"{p.parent.name}_{p.stem}",
                    "file": rel,
                    "width": w,
                    "height": h,
                    "bytes": len(data),
                    "sha256": sha,
                })
                total_files += 1
                total_bytes += len(data)
        assets[cat] = items

    manifests: Dict[str, str] = {}
    if (pack_dir / "rigs.json").exists():
        manifests["rigs"] = "rigs.json"
    manifests["furniture"] = "furniture.json"

    manifest = {
        "schemaVersion": "1.0.0",
        "packId": pack_dir.name,
        "name": "Agent Connect: Re:Code - Default Sunlit Guildhouse Pack",
        "license": "CC BY-NC-SA 4.0",
        "style": "Princess Connect! Re:Dive–inspired sunlit anime Guildhouse (#4A3528 cel lineart)",
        "manifests": manifests,
        "stats": {
            "totalWebpCount": total_files,
            "totalBytes": total_bytes,
            "countsByCategory": {k: len(v) for k, v in assets.items()},
        },
        "assets": assets,
    }
    out = pack_dir / "manifest.json"
    out.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return manifest


def feather_alpha_edge(img: Image.Image, *, radius: float = 0.85) -> Image.Image:
    """Gently anti-alias hard binary silhouette edges without repainting interior art."""
    rgba = img.convert("RGBA")
    w, h = rgba.size
    src = rgba.load()
    alpha_ch = rgba.getchannel("A")
    blurred = alpha_ch.filter(ImageFilter.GaussianBlur(radius=radius))
    bpx = blurred.load()

    out = rgba.copy()
    dst = out.load()

    for y in range(h):
        for x in range(w):
            r, g, b, a = src[x, y]
            ba = bpx[x, y]
            if a >= 250 and ba >= 252:
                continue
            if a < 16 and ba < 20:
                dst[x, y] = (0, 0, 0, 0)
                continue
            if a >= 128:
                # Soften only the outermost stair-stepped boundary pixel; RGB stays untouched.
                new_a = max(1, min(255, round(0.32 * a + 0.68 * ba)))
                dst[x, y] = (r, g, b, new_a)
            elif ba >= 20:
                # 1px outer AA fringe: inherit average RGB of adjacent solid pixels (zero dark halo).
                sr = sg = sb = cnt = 0
                for dy in (-1, 0, 1):
                    ny = y + dy
                    if 0 <= ny < h:
                        for dx in (-1, 0, 1):
                            nx = x + dx
                            if 0 <= nx < w:
                                nr, ng, nb, na = src[nx, ny]
                                if na >= 128:
                                    sr += nr
                                    sg += ng
                                    sb += nb
                                    cnt += 1
                if cnt > 0:
                    new_a = max(1, min(230, round(ba * 0.75)))
                    dst[x, y] = (round(sr / cnt), round(sg / cnt), round(sb / cnt), new_a)
                else:
                    dst[x, y] = (0, 0, 0, 0)
    return out


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Agent Connect: Re:Code 2D Asset Pipeline")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_slice = sub.add_parser("slice", help="Chroma-key and slice a sprite sheet into WebPs")
    p_slice.add_argument("src", type=Path)
    p_slice.add_argument("out_dir", type=Path)
    p_slice.add_argument("--prefix", required=True)
    p_slice.add_argument("--names", nargs="*", default=None)
    p_slice.add_argument("--min-area", type=int, default=1200)
    p_slice.add_argument("--merge-radius", type=int, default=4)
    p_slice.add_argument("--row-buckets", type=int, default=2)
    p_slice.add_argument("--max-dim", type=int, default=512)
    p_slice.add_argument("--preserve-foliage", action="store_true")
    p_slice.add_argument("--no-interior-holes", action="store_true")

    p_single = sub.add_parser("single", help="Chroma-key and export a single sprite to WebP")
    p_single.add_argument("src", type=Path)
    p_single.add_argument("out_webp", type=Path)
    p_single.add_argument("--max-dim", type=int, default=512)
    p_single.add_argument("--preserve-foliage", action="store_true")
    p_single.add_argument("--no-interior-holes", action="store_true")

    p_strips = sub.add_parser("strips", help="Compute (and optionally export) isometric vertical strips")
    p_strips.add_argument("src", type=Path)
    p_strips.add_argument("--tiles-w", type=int, required=True)
    p_strips.add_argument("--tiles-h", type=int, required=True)
    p_strips.add_argument("--export-dir", type=Path, default=None)

    p_qa = sub.add_parser("qa-sheet", help="Render checkerboard QA sheet for all WebPs in a dir")
    p_qa.add_argument("target_dir", type=Path)
    p_qa.add_argument("out_png", type=Path)
    p_qa.add_argument("--cols", type=int, default=4)

    p_man = sub.add_parser("manifest", help="Generate manifest.json for an asset pack directory")
    p_man.add_argument("pack_dir", type=Path)

    p_feather = sub.add_parser("feather-alpha", help="Edge-only alpha anti-aliasing for stair-stepped sprite parts")
    p_feather.add_argument("files", nargs="+", type=Path)
    p_feather.add_argument("--radius", type=float, default=0.85)

    args = parser.parse_args(argv)

    if args.cmd == "slice":
        with Image.open(args.src) as im:
            keyed = prepare_rgba(
                im,
                punch_interior_holes=not args.no_interior_holes,
                preserve_foliage=args.preserve_foliage,
            )
        res = extract_components(
            keyed,
            args.out_dir,
            args.prefix,
            min_area=args.min_area,
            merge_radius=args.merge_radius,
            row_buckets=args.row_buckets,
            names=args.names,
            max_dim=args.max_dim,
        )
        print(json.dumps(res, indent=2))
        return 0

    if args.cmd == "single":
        with Image.open(args.src) as im:
            keyed = prepare_rgba(
                im,
                punch_interior_holes=not args.no_interior_holes,
                preserve_foliage=args.preserve_foliage,
            )
        size = save_webp(keyed, args.out_webp, max_dim=args.max_dim)
        print(json.dumps({"file": str(args.out_webp), "size": list(size)}, indent=2))
        return 0

    if args.cmd == "strips":
        with Image.open(args.src) as im:
            strips = compute_vertical_strips(
                im.width,
                im.height,
                args.tiles_w,
                args.tiles_h,
                export_dir=args.export_dir,
                src_image=im if args.export_dir else None,
                stem=args.src.stem,
            )
        print(json.dumps(strips, indent=2))
        return 0

    if args.cmd == "qa-sheet":
        files = sorted(args.target_dir.rglob("*.webp"))
        out = render_qa_sheet(files, args.out_png, cols=args.cols)
        print(json.dumps({"qaSheet": str(out), "count": len(files)}))
        return 0

    if args.cmd == "manifest":
        man = build_pack_manifest(args.pack_dir)
        print(json.dumps(man["stats"], indent=2))
        return 0

    if args.cmd == "feather-alpha":
        results = []
        for path in args.files:
            with Image.open(path) as im:
                feathered = feather_alpha_edge(im, radius=args.radius)
            feathered.save(path, format="WEBP", quality=94, method=6)
            px = feathered.load()
            w, h = feathered.size
            partial = opaque = 0
            for y in range(h):
                for x in range(w):
                    a = px[x, y][3]
                    if 16 <= a <= 239:
                        partial += 1
                    elif a >= 240:
                        opaque += 1
            results.append({
                "file": str(path),
                "size": [w, h],
                "bytes": path.stat().st_size,
                "partialPct": round(100.0 * partial / max(1, partial + opaque), 2),
            })
        print(json.dumps(results, indent=2))
        return 0

    return 1


if __name__ == "__main__":
    raise SystemExit(main())
