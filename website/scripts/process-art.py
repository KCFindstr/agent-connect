"""Crops, resizes and encodes source art into src/assets as WebP. Run by hand; needs Pillow.

usage: python scripts/process-art.py <generated-art-dir> <scene-capture-dir>
The app repo is only read here (../assets, ../docs/images). The site build never touches it.
"""
import sys
from pathlib import Path

from PIL import Image

SITE = Path(__file__).resolve().parent.parent
REPO = SITE.parent
OUT = SITE / "src" / "assets"
GEN, SCENES = Path(sys.argv[1]), Path(sys.argv[2])


def save(img, rel, q=82, width=None):
    if width and img.width > width:
        img = img.resize((width, round(img.height * width / img.width)), Image.LANCZOS)
    dst = OUT / rel
    dst.parent.mkdir(parents=True, exist_ok=True)
    img.save(dst, "WEBP", quality=q, method=6, alpha_quality=90)
    print(f"{rel} {img.size} {dst.stat().st_size // 1024} KB")


def trim(img, pad=4):
    box = img.getchannel("A").point(lambda a: 255 if a > 12 else 0).getbbox()
    l, t, r, b = box
    return img.crop((max(0, l - pad), max(0, t - pad), min(img.width, r + pad), min(img.height, b + pad)))


(OUT / "scenes").mkdir(parents=True, exist_ok=True)
for old in (OUT / "scenes").glob("*.webp"):
    old.unlink()

for name in ("sky", "hall"):
    f = GEN / name / f"{name}.png"
    if f.exists():
        img = Image.open(f)
        save(img if name == "hall" else img.convert("RGB"), f"kv/{name}.webp", 80)

for name in ("claude", "gpt", "gemini", "grok", "deepseek"):
    f = GEN / name / f"{name}.png"
    if f.exists():
        img = trim(Image.open(f).convert("RGBA"))
        save(img, f"chars/{name}.webp", 84)
        save(img, f"chars/{name}-sm.webp", 80, 520)
    portrait = Image.open(REPO / f"assets/pack-fantasy/portraits/portrait_{name}.webp").convert("RGBA")
    if name == "grok":  # Her twin-tails need more room, so her face is smaller: zoom in as much as the app does (portrait.css).
        side = round(portrait.width * 1.14 / 1.36)
        left, top = (portrait.width - side) // 2, round(portrait.height * 0.05)
        portrait = portrait.crop((left, top, left + side, top + side))
    save(portrait, f"portraits/{name}.webp", 82, 256)

# English captures live next to the Chinese ones, in "<scene-capture-dir>-en".
for lang, folder in (("zh", SCENES), ("en", SCENES.with_name(SCENES.name + "-en"))):
    for theme in ("fantasy", "modern", "cyberpunk"):
        for mood, key in (("morning", "day"), ("lantern-evening", "night")):
            f = folder / f"{theme}-{mood}.png"
            if f.exists():
                img = Image.open(f).convert("RGBA")
                # The capture keeps a faint glow where a HUD chip was hidden (top right): clear it.
                img.paste((0, 0, 0, 0), (2200, 0, img.width, 120))
                save(img.crop((60, 60, 2820, 1690)), f"scenes/{theme}-{key}-{lang}.webp", 78, 1840)

SPRITES = {
    "whiteboard": "pack-fantasy/furniture/whiteboard.webp",
    "desk": "pack-fantasy/furniture/browser_bay.webp",
    "easel": "pack-fantasy/furniture/drawing_corner.webp",
    "mint": "pack-fantasy/furniture/coin_mint_se.webp",
    "mint-modern": "pack-modern/furniture/coin_mint_se.webp",
    "mint-cyberpunk": "pack-cyberpunk/furniture/coin_mint_se.webp",
    "arcade": "pack-modern/furniture/prop_arcade_se.webp",
    "arcade-fantasy": "pack-fantasy/furniture/prop_arcade_se.webp",
    "arcade-cyberpunk": "pack-cyberpunk/furniture/prop_arcade_se.webp",
    "bell": "pack-fantasy/furniture/quest_bell.webp",
    "bar": "pack-fantasy/furniture/prop_coffee_bar_se.webp",
    "cafe": "pack-fantasy/furniture/prop_cafe.webp",
    "portal": "pack-fantasy/furniture/prop_portal_arch_se.webp",
    "server": "pack-fantasy/furniture/prop_server_rack_se.webp",
    "plant": "pack-fantasy/furniture/prop_plant.webp",
    "cat": "pack-fantasy/furniture/prop_cat_tree.webp",
    "tile-wood": "pack-fantasy/tiles/tile_wood.webp",
    "tile-stone": "pack-fantasy/tiles/tile_stone.webp",
    "tile-accent": "pack-fantasy/tiles/tile_accent.webp",
}
for name, src in SPRITES.items():
    save(trim(Image.open(REPO / "assets" / src).convert("RGBA"), 1), f"sprites/{name}.webp", 84, 360)

for f in sorted((REPO / "assets/pack-fantasy/icons").glob("icon_*.webp")):
    save(trim(Image.open(f).convert("RGBA"), 1), f"icons/{f.stem.removeprefix('icon_')}.webp", 84, 160)

for lang, key in (("zh-CN", "zh"), ("en", "en")):
    for n in ("phone", "phone2"):
        f = SCENES.parent / f"{n}-{lang}.png"
        if f.exists():
            save(Image.open(f).convert("RGB"), f"shots/{n}-{key}.webp", 78, 520)
