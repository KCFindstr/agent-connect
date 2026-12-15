# Rig film

Short clips of every character animation, drawn by the app's own `RigAnimator` from the art in
`assets/pack-fantasy`. Use it to check a rig or art change before running the whole app.

```sh
node tools/rig-film/render.mjs                    # all clips, Gemini, Claude and GPT side by side
node tools/rig-film/render.mjs claude sip         # one character, clips whose name contains "sip"
python tools/rig-film/assemble.py                 # frames to looping webp clips
```

- Frames go to `tools/rig-film/out/frames/<clip>/`, clips to `tools/rig-film/out/films/`. `out/` is not tracked.
- Cream background is the front view, blue is the back view. Furniture is not drawn, so seated characters float.
- The clip list is `clips.mjs`; the fields are described by `FilmClip` in `harness.ts`.
- Needs the web app's dependencies (`pnpm install`), Chrome (or `CHROME_PATH`) and Python with Pillow.
