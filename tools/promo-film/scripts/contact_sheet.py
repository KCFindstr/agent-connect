"""Contact sheet of a folder of images, with file names, for picking references."""
import sys
from pathlib import Path

from PIL import Image, ImageDraw

src = Path(sys.argv[1])
out = Path(sys.argv[2])
cell = int(sys.argv[3]) if len(sys.argv) > 3 else 160
files = sorted(p for p in src.iterdir() if p.suffix.lower() in {".webp", ".png", ".jpg"})
cols = 10
rows = (len(files) + cols - 1) // cols
sheet = Image.new("RGB", (cols * cell, rows * (cell + 16)), (236, 230, 220))
draw = ImageDraw.Draw(sheet)
for i, f in enumerate(files):
    im = Image.open(f).convert("RGBA")
    im.thumbnail((cell, cell))
    x, y = (i % cols) * cell, (i // cols) * (cell + 16)
    sheet.paste(im, (x + (cell - im.width) // 2, y + (cell - im.height) // 2), im)
    draw.text((x + 3, y + cell + 2), f.stem[:24], fill=(40, 30, 20))
sheet.save(out)
print(out, len(files))
