"""Grid of film stills (16:9 cells, sorted by time) for reviewing a segment at a glance.

usage: sheet.py <stills dir> <segment> <out.png> [cols] [cell width]
"""
import sys
from pathlib import Path

from PIL import Image, ImageDraw

src, seg, out = Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3])
cols = int(sys.argv[4]) if len(sys.argv) > 4 else 4
w = int(sys.argv[5]) if len(sys.argv) > 5 else 480
h = w * 9 // 16
files = sorted(src.glob(f"{seg}-*.png"), key=lambda p: float(p.stem[len(seg) + 1 :]))
rows = (len(files) + cols - 1) // cols
sheet = Image.new("RGB", (cols * w, rows * h), (20, 20, 20))
draw = ImageDraw.Draw(sheet)
for i, f in enumerate(files):
    im = Image.open(f).convert("RGB").resize((w, h), Image.LANCZOS)
    x, y = (i % cols) * w, (i // cols) * h
    sheet.paste(im, (x, y))
    label = f.stem[len(seg) + 1 :]
    draw.rectangle((x, y, x + 52, y + 18), fill=(0, 0, 0))
    draw.text((x + 4, y + 3), label, fill=(255, 255, 0))
sheet.save(out)
print(out, len(files))
