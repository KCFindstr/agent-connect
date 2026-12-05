"""Turn the frames render.mjs wrote into looping webp clips, 240 px wide per character.

    python tools/rig-film/assemble.py            # every rendered clip
    python tools/rig-film/assemble.py sip yawn   # just these

Writes tools/rig-film/out/films/<clip>.webp. Needs Pillow.
"""
import json
import pathlib
import sys

from PIL import Image

OUT = pathlib.Path(__file__).resolve().parent / "out"
CELL_W, CELL_H = 240, 280


def main() -> None:
    index = json.loads((OUT / "clips.json").read_text(encoding="utf-8"))
    names = sys.argv[1:] or sorted(index)
    films = OUT / "films"
    films.mkdir(exist_ok=True)
    total = 0
    for name in names:
        frames = sorted((OUT / "frames" / name).glob("*.webp"))
        if name not in index or not frames:
            print("not rendered:", name)
            continue
        size = (CELL_W * index[name]["characters"], CELL_H)
        images = [Image.open(f).convert("RGB").resize(size, Image.LANCZOS) for f in frames]
        target = films / f"{name}.webp"
        images[0].save(target, save_all=True, append_images=images[1:], duration=index[name]["frameMs"], loop=0, quality=80, method=4)
        total += target.stat().st_size
        print(name, len(images))
    print(f"{total // 1024} KB")


if __name__ == "__main__":
    main()
