/**
 * Coin effects in the world pass: the Coin Mint (window glow, coins tumbling inside and dropping into
 * the tray, the tray heap in 3 stages with sparkles on the last) and treat particles (headpat hearts,
 * Mana Parfait sparkles).
 *
 * Everything is a small pooled `Sprite`; nothing is allocated per frame. Reduce Motion keeps static
 * states: a steady glow, no falling coins, still sparkles, and no particles.
 */
import {
  AdditiveBlending,
  Group,
  NormalBlending,
  Sprite,
  SpriteMaterial,
  type Texture,
} from "three";

import type { FurnitureArtFrame } from "../FurnitureLayer";
import { pxPerUnit, setTransparentSortKey, TRANSPARENT_BAND } from "../world3d";
import type { IsoProjection } from "../IsoMath";
import type { Vec3 } from "../types";
import { createCoinTexture, createHeartTexture, createTrayHeapTexture } from "./coinTextures";
import { mintAnchorsFor, mintDropsPerSecond, mintFallSpeed } from "./mintModel";

const COIN_POOL = 8;
const PARTICLE_POOL = 24;
/** Seconds a coin tumbles inside the window, then falls to the tray. */
const TUMBLE_S = 0.42;
const FALL_S = 0.5;
const GLOW_COLOR = 0xffc94a;
const DIM_COLOR = 0x241a3a;

interface FallingCoin {
  sprite: Sprite;
  age: number;
  life: number;
  phase: number;
  jitter: number;
}

interface Particle {
  sprite: Sprite;
  age: number;
  life: number;
  vx: number;
  vy: number;
  size: number;
}

interface MintGeometry {
  window: Vec3;
  windowR: number;
  tray: Vec3;
  trayW: number;
  depth: number;
}

function spriteOf(map: Texture, additive: boolean): Sprite {
  const sprite = new Sprite(
    new SpriteMaterial({
      map,
      transparent: true,
      depthWrite: false,
      blending: additive ? AdditiveBlending : NormalBlending,
      toneMapped: false,
    }),
  );
  sprite.visible = false;
  sprite.raycast = () => undefined;
  return sprite;
}

export class CoinCampusFx {
  /** World-pass group (re-added whenever the engine rebuilds its passes). */
  readonly root = new Group();
  private readonly coinTexture = createCoinTexture();
  private readonly heartTexture = createHeartTexture();
  private readonly heapTextures = [createTrayHeapTexture(1), createTrayHeapTexture(2), createTrayHeapTexture(3)] as const;
  private readonly glow: Sprite;
  private readonly dim: Sprite;
  private readonly heap: Sprite;
  private readonly heapSparkles: Sprite[] = [];
  private readonly coins: FallingCoin[] = [];
  private readonly particles: Particle[] = [];
  private readonly particlePool: Sprite[] = [];
  private geometry: MintGeometry | null = null;
  private ratePerSec = 0;
  private stage: 0 | 1 | 2 | 3 = 0;
  private dropTimer = 0;
  private time = 0;
  private ppu = 90.5;

  constructor(private readonly sparkleTexture: Texture, glowTexture: Texture) {
    this.root.name = "campus:coins";
    this.glow = spriteOf(glowTexture, true);
    this.glow.material.color.setHex(GLOW_COLOR);
    this.dim = spriteOf(glowTexture, false);
    this.dim.material.color.setHex(DIM_COLOR);
    this.dim.material.opacity = 0.32;
    this.heap = spriteOf(this.heapTextures[0], false);
    this.heap.center.set(0.5, 0);
    this.root.add(this.dim, this.glow, this.heap);
    for (let i = 0; i < 3; i += 1) {
      const sparkle = spriteOf(sparkleTexture, true);
      sparkle.material.color.setHex(0xfff3b0);
      this.heapSparkles.push(sparkle);
      this.root.add(sparkle);
    }
    for (let i = 0; i < COIN_POOL; i += 1) {
      const sprite = spriteOf(this.coinTexture, false);
      this.root.add(sprite);
      this.coins.push({ sprite, age: 0, life: 0, phase: 0, jitter: 0 });
    }
  }

  setProjection(proj: IsoProjection): void {
    this.ppu = pxPerUnit(proj);
  }

  /** Place the Mint effects on its front art (`null` hides them while the Mint is missing). */
  setMintFrame(frame: FurnitureArtFrame | null, packId: string): void {
    if (!frame) {
      this.geometry = null;
      this.applyVisibility();
      return;
    }
    const anchors = mintAnchorsFor(packId, frame.file);
    if (!anchors) {
      this.geometry = null;
      this.applyVisibility();
      return;
    }
    this.geometry = {
      window: frame.point(anchors.window.u, anchors.window.v),
      windowR: (anchors.window.radius * frame.widthPx) / this.ppu,
      tray: frame.point(anchors.tray.u, anchors.tray.v),
      trayW: (anchors.tray.width * frame.widthPx) / this.ppu,
      depth: frame.depth,
    };
    const g = this.geometry;
    this.glow.position.set(g.window.x, g.window.y, g.window.z);
    this.glow.scale.setScalar(g.windowR * 3.4);
    this.dim.position.copy(this.glow.position);
    this.dim.scale.setScalar(g.windowR * 2.1);
    this.heap.position.set(g.tray.x, g.tray.y, g.tray.z);
    this.heap.scale.set(g.trayW, g.trayW * 0.5, 1);
    for (const sprite of [this.glow, this.dim, this.heap, ...this.heapSparkles]) {
      setTransparentSortKey(sprite, TRANSPARENT_BAND.worldFx, g.depth, sprite === this.heap ? 0 : 1);
    }
    this.coins.forEach((coin, i) => setTransparentSortKey(coin.sprite, TRANSPARENT_BAND.worldFx, g.depth, 2 + i * 0.01));
    this.applyVisibility();
  }

  setMintState(ratePerSec: number, stage: 0 | 1 | 2 | 3): void {
    if (stage !== this.stage && stage > 0) this.heap.material.map = this.heapTextures[stage - 1] ?? null;
    this.ratePerSec = ratePerSec;
    this.stage = stage;
    this.applyVisibility();
  }

  /** Hearts (headpat) or sparkles (Mana Parfait) rising from a head point. */
  emitTreatParticles(at: Vec3, kind: "hearts" | "sparkles", reduceMotion: boolean): void {
    if (reduceMotion) return;
    const count = kind === "hearts" ? 6 : 9;
    for (let i = 0; i < count; i += 1) {
      if (this.particles.length >= PARTICLE_POOL) return;
      const sprite = this.particlePool.pop() ?? spriteOf(this.heartTexture, false);
      const hearts = kind === "hearts";
      sprite.material.map = hearts ? this.heartTexture : this.sparkleTexture;
      sprite.material.blending = hearts ? NormalBlending : AdditiveBlending;
      sprite.material.color.setHex(hearts ? 0xffffff : i % 2 ? 0xfff3b0 : 0xd9b8ff);
      sprite.material.needsUpdate = true;
      const spread = (i / Math.max(1, count - 1) - 0.5) * 0.7;
      sprite.position.set(at.x + spread * 0.7, at.y + 0.05 + (i % 3) * 0.05, at.z - spread * 0.7);
      sprite.visible = true;
      setTransparentSortKey(sprite, TRANSPARENT_BAND.worldFx, at.x + at.z + 0.2, 3);
      this.root.add(sprite);
      this.particles.push({
        sprite,
        age: -i * 0.09,
        life: hearts ? 1.6 : 1.2,
        vx: spread * 0.35,
        vy: hearts ? 0.55 : 0.75,
        size: hearts ? 0.2 + (i % 2) * 0.05 : 0.14 + (i % 3) * 0.04,
      });
    }
  }

  /** Scene point of the Mint's tray (collected coins fly from here), `null` when not drawn. */
  get trayPoint(): Vec3 | null {
    return this.geometry?.tray ?? null;
  }

  /** True while coins fall or particles fly (keeps the room rendering). */
  get hasActiveFx(): boolean {
    if (this.particles.length > 0) return true;
    for (const coin of this.coins) if (coin.sprite.visible) return true;
    return false;
  }

  update(dt: number, reduceMotion: boolean): void {
    if (!reduceMotion) this.time += dt;
    this.updateMint(dt, reduceMotion);
    this.updateParticles(dt);
  }

  destroy(): void {
    for (const sprite of [this.glow, this.dim, this.heap, ...this.heapSparkles, ...this.coins.map((c) => c.sprite), ...this.particlePool, ...this.particles.map((p) => p.sprite)]) {
      sprite.material.dispose();
    }
    this.coinTexture.dispose();
    this.heartTexture.dispose();
    for (const texture of this.heapTextures) texture.dispose();
    this.particles.length = 0;
    this.particlePool.length = 0;
    this.root.clear();
    this.root.removeFromParent();
  }

  private applyVisibility(): void {
    const placed = this.geometry !== null;
    const minting = placed && this.ratePerSec > 0;
    this.glow.visible = minting;
    this.dim.visible = placed && !minting;
    this.heap.visible = placed && this.stage > 0;
    for (const sparkle of this.heapSparkles) sparkle.visible = placed && this.stage === 3;
    if (!minting) for (const coin of this.coins) coin.sprite.visible = false;
  }

  private updateMint(dt: number, reduceMotion: boolean): void {
    const g = this.geometry;
    if (!g) return;
    const minting = this.ratePerSec > 0;
    if (minting) {
      this.glow.material.opacity = reduceMotion ? 0.62 : 0.55 + 0.12 * Math.sin(this.time * 3.1);
    }
    if (this.stage === 3) {
      for (let i = 0; i < this.heapSparkles.length; i += 1) {
        const sparkle = this.heapSparkles[i]!;
        const tw = reduceMotion ? 0.7 : Math.max(0, Math.sin(this.time * 2.3 + i * 2.1));
        const ox = (i - 1) * g.trayW * 0.28;
        const oy = g.trayW * (0.12 + 0.1 * ((i + 1) % 2));
        sparkle.position.set(g.tray.x + ox * 0.7071, g.tray.y + oy, g.tray.z - ox * 0.7071);
        sparkle.scale.setScalar(g.trayW * (0.22 + 0.12 * tw));
        sparkle.material.opacity = 0.35 + 0.65 * tw;
        sparkle.material.rotation = reduceMotion ? 0 : this.time * 0.8 + i;
      }
    }
    if (!minting || reduceMotion) {
      for (const coin of this.coins) coin.sprite.visible = false;
      return;
    }
    const speed = mintFallSpeed(this.ratePerSec);
    this.dropTimer -= dt;
    if (this.dropTimer <= 0) {
      this.dropTimer += 1 / mintDropsPerSecond(this.ratePerSec);
      if (this.dropTimer < 0) this.dropTimer = 0;
      const free = this.coins.find((coin) => !coin.sprite.visible);
      if (free) {
        free.age = 0;
        free.life = (TUMBLE_S + FALL_S) / speed;
        free.phase = (this.time * 7.3) % (Math.PI * 2);
        free.jitter = Math.sin(this.time * 13.7) * 0.25;
        free.sprite.visible = true;
      }
    }
    const coinSize = g.windowR * 0.42;
    for (const coin of this.coins) {
      if (!coin.sprite.visible) continue;
      coin.age += dt;
      if (coin.age >= coin.life) {
        coin.sprite.visible = false;
        continue;
      }
      const p = coin.age / coin.life;
      const tumbleEnd = TUMBLE_S / (TUMBLE_S + FALL_S);
      let x: number;
      let y: number;
      let z: number;
      if (p < tumbleEnd) {
        // Round the window once, ending at its bottom.
        const u = p / tumbleEnd;
        const a = coin.phase + u * Math.PI * 2;
        const r = g.windowR * 0.45 * (1 - 0.35 * u);
        const side = Math.cos(a) * r;
        x = g.window.x + side * 0.7071;
        z = g.window.z - side * 0.7071;
        y = g.window.y + Math.sin(a) * r - u * g.windowR * 0.4;
      } else {
        const u = (p - tumbleEnd) / (1 - tumbleEnd);
        const e = u * u;
        const startY = g.window.y - g.windowR * 0.4;
        const endY = g.tray.y + g.trayW * 0.12;
        const side = coin.jitter * g.trayW * 0.4 * u;
        x = g.window.x + (g.tray.x - g.window.x) * u + side * 0.7071;
        z = g.window.z + (g.tray.z - g.window.z) * u - side * 0.7071;
        y = startY + (endY - startY) * e;
      }
      coin.sprite.position.set(x, y, z);
      const flip = Math.abs(Math.cos(coin.phase + coin.age * 14));
      coin.sprite.scale.set(coinSize * (0.25 + 0.75 * flip), coinSize, 1);
      coin.sprite.material.opacity = p > 0.92 ? (1 - p) / 0.08 : 1;
    }
  }

  private updateParticles(dt: number): void {
    if (this.particles.length === 0) return;
    let write = 0;
    for (let i = 0; i < this.particles.length; i += 1) {
      const particle = this.particles[i]!;
      particle.age += dt;
      if (particle.age >= particle.life) {
        particle.sprite.visible = false;
        particle.sprite.removeFromParent();
        this.particlePool.push(particle.sprite);
        continue;
      }
      const sprite = particle.sprite;
      if (particle.age < 0) {
        sprite.visible = false;
      } else {
        sprite.visible = true;
        sprite.position.x += particle.vx * dt * 0.7071;
        sprite.position.z -= particle.vx * dt * 0.7071;
        sprite.position.y += particle.vy * dt;
        const k = particle.age / particle.life;
        sprite.scale.setScalar(particle.size * (0.6 + 0.6 * Math.min(1, k * 4)));
        sprite.material.opacity = k < 0.7 ? 1 : (1 - k) / 0.3;
      }
      this.particles[write] = particle;
      write += 1;
    }
    this.particles.length = write;
  }
}
