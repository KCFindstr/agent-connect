---
description: Isometric coordinates, drawing order, furniture, character rigs and art packs, and how to add furniture and characters.
---

# 3D Guildhouse engine

The guildhouse uses Three.js. The scene is a real three-dimensional space, seen through an orthographic camera with a fixed angle. The pictures in it are two-dimensional illustrations, so it looks like a drawing that you can walk into.

The code is in `apps/web/src/campus/`. React only creates it and puts nameplates and bubbles on top. It never sees a Three.js object.

## Parts

```mermaid
flowchart TB
  store[(guildStore)] --> model[sceneModel<br/>snapshot to scene]
  model --> engine[CampusEngine<br/>runs it all]
  input[InputRouter<br/>mouse and touch] --> engine
  engine --> parts
  engine -- Screen positions --> overlay[DOM overlay<br/>names, bubbles, buttons]
  subgraph parts [Scene]
    tiles[TileMapLayer<br/>floors, carpets, walls] ~~~ light[LightingRig<br/>light]
    furn[FurnitureLayer<br/>furniture] ~~~ cam[CameraController<br/>camera]
    chars[CharacterLayer<br/>characters, walking] --> rig[RigAnimator<br/>rig animation]
  end
```

## Coordinates

One floor tile is one unit. `gx` grows to the lower right of the screen, `gz` to the lower left, and height goes up.

```text
screen x = (gx - gz) × 64
screen y = (gx + gz) × 32 - height
```

This is the usual 2:1 isometric projection with tiles of 128 × 64 pixels. All conversions are in `IsoMath.ts`. Please do not write them again elsewhere.

There are four directions: `0 = SE`, `1 = SW`, `2 = NW`, `3 = NE`. Each turn is 90° clockwise.

## One frame

Each frame is drawn in four passes, always in this order:

1. **Background**: floors, carpets, light shafts, grid
2. **Walls**
3. **Decals**: contact shadows, highlights, rings
4. **Scene**: furniture, characters and effects. The depth buffer decides for each pixel what is in front.

The depth in the fourth pass lets furniture cover characters and characters cover furniture. Furniture on two tiles is cut into strips, and each strip has its own depth.

## Art packs

```text
assets/pack-modern/
├── manifest.json    Name and version
├── furniture.json   Definitions of floors, walls and furniture
├── furniture/       Images
├── icons/
└── tiles/
```

Characters and rigs exist only once, in `pack-fantasy`, and all three themes use them.

::: warning Assets exist twice
The app reads images from `apps/web/public/assets/`. After a change in `assets/`, copy the same files there. Both places must be equal.
:::

### Add furniture

1. Draw four directions, or two that can be mirrored. The base must have a slope of exactly 2:1. `tools/asset-pipeline/make_iso_guide.py` makes guide lines.
2. In the `furniture.json` of each theme, add the footprint, images, anchor and shadow.
3. Check the alignment with `tools/asset-pipeline/verify_iso_composite.py`.
4. Set the price in `coinEconomy.json`. Without a price, it is free.
5. Add the name in both languages (`build.item.*`).
6. If a click must do something, add it to `functionalFurniture.ts`.

## Characters

Each character has layers: head, body, two arms, two legs, and hair or a tail. For each layer, `rigs.json` has the parent, pivot, scale and kind of bend:

| Bend | For |
| :--- | :--- |
| `elbow`, `knee` | Arms and legs |
| `hair` | Hair, tails and wings, with a springy swing |

`RigAnimator` mixes movements from the state of the agent: typing, thinking, walking, drinking coffee, celebrating, napping. Movements are calculated, not drawn frame by frame, so one flows into the next.

Front and back are two sets of images. Directions toward the camera use the front, and the others the back.

### Check the animation

```bash
node tools/rig-film/render.mjs                # All movements
node tools/rig-film/render.mjs claude sip     # One movement of one character
python tools/rig-film/assemble.py             # Make looping images
```

The result is in `tools/rig-film/out/`. Look for joints that come apart, things that do not fit the hand, and the order of layers at the back.

### Add a character

1. Prepare front and back images in the same layers as the other characters.
2. Add its rig, expressions and the position of the cup to `rigs.json`.
3. Prepare a portrait and add it to `ui/lib/assets.ts`.
4. Write three personas in `persona/presets.ts`, in both languages.
5. Update the expected values of each character in `rigAnimator.test.ts`.
6. Write the source and license of the art in `NOTICE.md`.

## Performance

`framePacing.ts` decides when to draw the next frame:

| Situation | Frame rate |
| :--- | :--- |
| Camera moves, drag, animation | Highest, up to the limit in the settings |
| Idle | Lower |
| Window in the background | Much lower, or none |
| Workbench fills the screen | Nothing is drawn |

The pixel ratio depends on the graphics setting and on `maxTextureSize` of the graphics card. On tablets and phones, characters that walk by themselves do not raise the frame rate, so that the device stays cool.

## Arcade and coins

`arcade/` has three small games that load only when they are needed. A random seed decides the result of a game, so each window shows the same one, and the daemon saves only the high scores. `coins/` shows the mint, outings and treats.
