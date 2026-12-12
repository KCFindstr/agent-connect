// The clips render.mjs films. Fields are described by `FilmClip` in harness.ts; `step` is rig ticks
// (1/60 s) per frame, so a clip lasts frames * step / 60 seconds.
const sit = (workStyle) => ({ seatedPose: true, workStyle });
const stand = (workStyle) => ({ seatedPose: false, workStyle });

export const clips = [
  { n: "idle", frames: 36, step: 5 },
  { n: "turn", turn: true, frames: 32, step: 4 },
  { n: "idle_back", back: true, frames: 36, step: 5 },
  ...["modern", "fantasy", "cyberpunk"].flatMap((theme) =>
    ["morning", "afternoon", "lantern-evening"].map((light) =>
      ({ n: "rim_" + theme + "_" + light, theme, light, frames: 1 }))),
  { n: "gait_check", speedRamp: true, frames: 48, step: 4 },
  { n: "walk", moving: true, frames: 24, step: 4 },
  { n: "walk_left", moving: true, facing: -1, frames: 24, step: 4 },
  { n: "walk_back", moving: true, back: true, frames: 24, step: 4 },
  { n: "typing", station: sit("typing"), mood: "running_turn", frames: 30, step: 4 },
  { n: "typing_back", station: sit("typing"), mood: "running_turn", back: true, frames: 30, step: 4 },
  { n: "reading", station: sit("reading"), mood: "running_turn", frames: 30, step: 5 },
  { n: "sketch", station: stand("sketching"), mood: "running_turn", frames: 30, step: 4 },
  { n: "writing", station: stand("writing"), mood: "running_turn", frames: 30, step: 4 },
  { n: "approval", mood: "awaiting_approval", frames: 30, step: 4 },
  { n: "approval_seat", station: sit("typing"), mood: "awaiting_approval", frames: 30, step: 4 },
  { n: "cheer", cheer: true, frames: 34, step: 4 },
  { n: "cheer_back", cheer: true, back: true, frames: 34, step: 4 },
  { n: "hop", hop: true, frames: 20, step: 4 },
  { n: "stretch", gesture: "stretch", frames: 40, step: 5 },
  { n: "stretch_back", gesture: "stretch", back: true, frames: 40, step: 5 },
  { n: "yawn", gesture: "yawn", frames: 40, step: 6 },
  { n: "glance", gesture: "glance", frames: 34, step: 5 },
  { n: "tailFlick", gesture: "tailFlick", frames: 34, step: 4 },
  { n: "sip", visit: "sip", frames: 84, step: 6 },
  { n: "coffee", emote: "coffee", frames: 50, step: 6 },
  { n: "lounge", visit: "lounge", frames: 36, step: 6 },
  { n: "play", visit: "play", frames: 36, step: 5 },
  { n: "admire", visit: "admire", frames: 36, step: 6 },
  { n: "sleep", mood: "idle_sleeping", frames: 36, step: 6 },
  { n: "drag", drag: true, frames: 42, step: 3 },
  { n: "sub", sub: true, moving: true, frames: 24, step: 4 },
];
