// Browser side of the rig film: Gemini, Claude and GPT side by side, drawn by the app's own
// RigAnimator from the pack's art. Bundled and driven by render.mjs.
import {
  CanvasTexture,
  Color,
  LinearFilter,
  LinearMipmapLinearFilter,
  NoToneMapping,
  OrthographicCamera,
  SRGBColorSpace,
  Scene,
  TextureLoader,
  WebGLRenderer,
  type Texture,
} from "three";
import type { DerivedAnimationState } from "@acr/shared-types";
import type { UtilityTextureKey } from "../../apps/web/src/campus/AssetPackLoader";
import type { WorkStyle } from "../../apps/web/src/campus/furnitureGeometry";
import { LightingRig } from "../../apps/web/src/campus/LightingRig";
import { createNeutralLightSample, type GuildTheme, type LightingMood } from "../../apps/web/src/campus/types";
import { DEFAULT_ISO } from "../../apps/web/src/campus/IsoMath";
import { BUNDLED_RIGS } from "../../apps/web/src/campus/assetPacks";
import { resolveCampusPalette } from "../../apps/web/src/campus/palette";
import { RigAnimator, type RigFrameInput, type RigTextureSource } from "../../apps/web/src/campus/RigAnimator";
import type { IdleGestureId, RigEmote, RigVisitKind } from "../../apps/web/src/campus/RigChoreography";
import { configureCharacterArtTexture, pxPerUnit } from "../../apps/web/src/campus/world3d";

/** One clip, as listed in clips.mjs. */
export interface FilmClip {
  n: string;
  frames: number;
  /** Rig ticks (1/60 s) between frames. */
  step?: number;
  /** Ticks run before the first frame. */
  settle?: number;
  back?: boolean;
  facing?: 1 | -1;
  moving?: boolean;
  speedRamp?: boolean;
  theme?: GuildTheme;
  light?: LightingMood;
  /** Turn around every 16 frames. */
  turn?: boolean;
  station?: { seatedPose: boolean; workStyle: WorkStyle } | null;
  mood?: DerivedAnimationState;
  visit?: RigVisitKind | null;
  gesture?: IdleGestureId;
  emote?: RigEmote;
  cheer?: boolean;
  hop?: boolean;
  drag?: boolean;
  /** Subagent scale and arms. */
  sub?: boolean;
}

declare const ART: Record<string, string>;
declare global {
  interface Window {
    filmReady?: Promise<boolean>;
    runClip?: (clip: FilmClip) => Promise<string[]>;
  }
}

const TICK = 1 / 60;
const CELL_W = 360;
const CELL_H = 420;
const ZOOM = 2.15;
const manifest = BUNDLED_RIGS;
const ppu = pxPerUnit(DEFAULT_ISO);
const palette = resolveCampusPalette();
const ids = (location.hash.slice(1) || "gemini,claude,gpt").split(",");
const textures = new Map<string, Texture>();

function utilityTexture(key: UtilityTextureKey): Texture {
  const cacheKey = `utility:${key}`;
  const cached = textures.get(cacheKey);
  if (cached) return cached;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 64;
  const g = canvas.getContext("2d");
  if (g) {
    g.fillStyle = "#ffffff";
    g.strokeStyle = "#8fb4ff";
    if (key === "zzz") {
      g.font = "bold 46px sans-serif";
      g.lineWidth = 6;
      g.strokeText("Z", 14, 50);
      g.fillText("Z", 14, 50);
    } else {
      g.beginPath();
      for (let i = 0; i < 8; i += 1) {
        const a = (i * Math.PI) / 4;
        const r = i % 2 ? 9 : 30;
        g.lineTo(32 + Math.cos(a) * r, 32 + Math.sin(a) * r);
      }
      g.fill();
    }
  }
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  textures.set(cacheKey, texture);
  return texture;
}

const loader: RigTextureSource = {
  getTexture(file: string): Texture {
    const texture = textures.get(file);
    if (!texture) throw new Error(`missing art ${file}`);
    return texture;
  },
  utilityTexture,
  isFallback: (file: string) => !textures.has(file),
};

async function loadArt(): Promise<void> {
  const textureLoader = new TextureLoader();
  for (const [file, url] of Object.entries(ART)) {
    const texture = await textureLoader.loadAsync(url);
    configureCharacterArtTexture(texture);
    texture.minFilter = LinearMipmapLinearFilter;
    texture.magFilter = LinearFilter;
    texture.generateMipmaps = true;
    texture.anisotropy = 8;
    textures.set(file, texture);
  }
}

async function start(): Promise<boolean> {
  await loadArt();
  const renderer = new WebGLRenderer({ antialias: true, preserveDrawingBuffer: true, alpha: false });
  renderer.setPixelRatio(1);
  renderer.setSize(CELL_W * ids.length, CELL_H);
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.toneMapping = NoToneMapping;
  document.body.appendChild(renderer.domElement);
  const viewW = (CELL_W * ids.length) / ppu / ZOOM;
  const viewH = CELL_H / ppu / ZOOM;
  const camera = new OrthographicCamera(-viewW / 2, viewW / 2, viewH * 0.93, -viewH * 0.07, -50, 50);
  camera.position.set(0, 0, 10);

  window.runClip = async (clip: FilmClip): Promise<string[]> => {
    const scene = new Scene();
    scene.background = new Color(clip.back ? 0xdfe6f5 : 0xf6efe2);
    const facing = clip.facing ?? 1;
    const rigs = ids.map((id, i) => {
      const spec = manifest.characters[id];
      if (!spec) throw new Error(`no rig for ${id}`);
      const scale = clip.sub ? manifest.kinematics.scales.subagent : manifest.kinematics.scales.lead;
      const rig = new RigAnimator(spec, manifest.kinematics, loader, scale, palette, ppu, {
        seed: `gallery-${id}`,
        idleGestures: clip.gesture !== undefined,
        compactArms: !!clip.sub,
      });
      rig.root.position.x = ((i - (ids.length - 1) / 2) * CELL_W) / ppu / ZOOM;
      scene.add(rig.root);
      rig.setView(!!clip.back);
      rig.setFacing(facing);
      if (clip.gesture) rig.playGestureForCalibration(null);
      return rig;
    });
    if (clip.theme && clip.light) {
      // Use the app's real near-lamp shader inputs against a dark background to catch pale fringes.
      scene.background = new Color(0x242537);
      const lighting = new LightingRig(utilityTexture("glow"), clip.theme);
      lighting.setMood(clip.light, true);
      lighting.update(0, true);
      lighting.setGlowPoints([{ position: { x: 2, y: 1.2, z: 0 }, radius: 1.2, hue: "primary" }]);
      const sample = lighting.sampleCharacterLight({ x: 1.6, y: 0, z: 0.2 }, createNeutralLightSample());
      for (const rig of rigs) rig.applyLighting(sample);
      lighting.destroy();
    }
    const input: RigFrameInput = {
      dt: TICK,
      moving: !!clip.moving,
      screenVx: clip.moving ? 110 * facing : 0,
      screenSpeed: clip.moving ? 110 : 0,
      station: clip.station ?? null,
      mood: clip.mood ?? "ready_hot",
      dragging: !!clip.drag,
      reduceMotion: false,
      freezeSprings: false,
      visit: clip.visit ?? null,
    };
    for (let k = 0; k < (clip.settle ?? 90); k += 1) for (const rig of rigs) rig.update(input);
    for (const rig of rigs) {
      if (clip.cheer) rig.triggerCelebration();
      if (clip.hop) rig.triggerHop();
      if (clip.gesture) rig.playGestureForCalibration(clip.gesture);
      if (clip.emote) rig.playEmote(clip.emote);
    }
    const step = clip.step ?? 4;
    const frames: string[] = [];
    // A moving ruler makes foot sliding visible while the camera follows the rigs.
    const strip = document.createElement("canvas");
    strip.width = renderer.domElement.width;
    strip.height = renderer.domElement.height;
    const ctx = clip.speedRamp ? strip.getContext("2d") : null;
    let distance = 0;
    for (let f = 0; f < clip.frames; f += 1) {
      for (let s = 0; s < step; s += 1) {
        if (clip.speedRamp) {
          const time = (f * step + s) * TICK;
          input.screenSpeed = Math.min(1, time / 1.6, Math.max(0, (2.6 - time) / 0.45)) * 145;
          input.screenVx = input.screenSpeed * facing;
          input.moving = input.screenSpeed > 0;
          distance += input.screenVx * TICK;
        }
        for (const rig of rigs) {
          if (clip.drag && s === 0 && f % 14 === 0) rig.nudgeDrag(f % 28 === 0 ? 700 : -700);
          if (clip.turn && s === 0 && f % 16 === 8) rig.setFacing(f % 32 === 8 ? -1 : 1);
          rig.update(input);
          rig.setDepthOrder(0);
        }
      }
      scene.updateMatrixWorld(true);
      renderer.render(scene, camera);
      if (ctx) {
        ctx.drawImage(renderer.domElement, 0, 0);
        ctx.fillStyle = "#967b64";
        const spacing = 20 * ZOOM;
        for (let x = -(distance * ZOOM % spacing); x < strip.width; x += spacing) {
          ctx.fillRect(x, strip.height * 0.94, 2, 9);
        }
      }
      frames.push((ctx ? strip : renderer.domElement).toDataURL("image/webp", 0.92));
    }
    for (const rig of rigs) rig.destroy();
    return frames;
  };
  return true;
}

window.filmReady = start();
