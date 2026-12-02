/**
 * Inter-agent communication choreography in the 2.5D Guildhouse:
 * - `@mention` live spotlight: pulsing golden/jewel floor rings (decal pass) + a glowing dashed tether
 *   arcing through the air from the origin (a seat's head, or the composer caret on screen).
 * - Nearby peer exchange (≤ 5 tiles): soft glowing link arc between the two heads.
 * - Distant exchange (> 5 tiles): a folded 3D paper airplane on a parabolic arc with stardust trail.
 * Reduced motion swaps every flourish for calm glow fades.
 */
import type { SeatId } from "@acr/shared-types";
import {
  AdditiveBlending,
  BufferGeometry,
  DoubleSide,
  Float32BufferAttribute,
  Group,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
  RingGeometry,
  Sprite,
  SpriteMaterial,
  Vector3,
  type Texture,
} from "three";

import { PEER_EXCHANGE_MAX_TILES } from "./constants";
import { quadraticPoint3, sampleQuadratic3 } from "./graphicsUtils";
import { gridDistance } from "./IsoMath";
import type { CampusPalette } from "./palette";
import { clamp } from "./SpringPhysics";
import type { GridPoint, MentionSpotlightTarget, PaperAirplaneFlight, Vec3 } from "./types";
import { DashedTube, disposeObject3D, floorMaterial, FLOOR_ORDER, ROOM_HEIGHTS, setTransparentSortKey, TRANSPARENT_BAND } from "./world3d";

export interface FxSeatLocator {
  /** World-space head-top / feet of a seat's character. */
  anchor(seatId: SeatId): { feet: Vec3; headTop: Vec3 } | null;
  gridPoint(seatId: SeatId): GridPoint | null;
}

export interface FxFrameContext {
  reduceMotion: boolean;
  locate: FxSeatLocator;
  /** Canvas-local CSS px → a world point hovering above the floor (composer-origin tethers). */
  screenToWorld: (x: number, y: number) => Vec3;
}

export interface FxTextures {
  glow: Texture;
  dash: Texture;
  sparkle: Texture;
}

interface ActiveFlight extends PaperAirplaneFlight {
  plane: Group | null;
  link: DashedTube | null;
  sparkleAccumulator: number;
}

interface Stardust {
  sprite: Sprite;
  velocity: Vector3;
  age: number;
  life: number;
  size: number;
}

const PEER_LINK_DURATION_S = 1.8;
const CALM_PULSE_DURATION_S = 1.4;
const MAX_STARDUST = 96;

let flightCounter = 0;

function easeInOutSine(t: number): number {
  return -(Math.cos(Math.PI * t) - 1) / 2;
}

/** 0 → 1 → 0 envelope with soft in/out edges. */
function envelope(elapsed: number, duration: number, fade = 0.25): number {
  if (elapsed <= 0 || elapsed >= duration) return 0;
  return clamp(Math.min(elapsed / fade, (duration - elapsed) / fade), 0, 1);
}

export class PaperAirplaneFx {
  /** Tethers, links, airplanes and stardust (world pass). */
  readonly root = new Group();
  /** Mention spotlight rings and calm pulse glows on the floor (decal pass). */
  readonly groundRoot = new Group();
  private readonly spotlight = new Group();
  private readonly spotGlow: Mesh<PlaneGeometry, MeshBasicMaterial>;
  private readonly spotRing: Mesh<RingGeometry, MeshBasicMaterial>;
  private readonly spotRingOuter: Mesh<RingGeometry, MeshBasicMaterial>;
  private readonly tether: DashedTube;
  private readonly pulseGlows: Array<Mesh<PlaneGeometry, MeshBasicMaterial>> = [];
  private readonly calmLinks: DashedTube[] = [];
  private mention: MentionSpotlightTarget | null = null;
  private mentionAge = 0;
  private flights: ActiveFlight[] = [];
  private stardust: Stardust[] = [];
  private readonly dustPool: Sprite[] = [];
  private time = 0;

  constructor(
    private readonly palette: CampusPalette,
    private readonly textures: FxTextures,
  ) {
    this.root.name = "campus:fx";
    this.spotGlow = this.makeGlow(palette.goldHi);
    this.spotRing = this.floorRing(0.5, 0.56, palette.goldHi);
    this.spotRingOuter = this.floorRing(0.62, 0.66, palette.lavender);
    this.spotlight.add(this.spotGlow, this.spotRing, this.spotRingOuter);
    this.spotlight.visible = false;
    this.tether = new DashedTube({
      radius: 0.022,
      color: palette.goldHi,
      opacity: 0.95,
      dashTexture: textures.dash,
      dashLength: 0.22,
      halo: { color: palette.goldHi, opacity: 0.16, radiusScale: 3 },
      smooth: true,
      renderOrder: 7,
      sortBand: TRANSPARENT_BAND.worldFx,
    });
    this.tether.setVisible(false);
    this.groundRoot.name = "campus:fx-floor";
    this.groundRoot.add(this.spotlight);
    this.root.add(this.tether.root);
  }

  setMentionTarget(target: MentionSpotlightTarget | null): void {
    const changed = target?.seatId !== this.mention?.seatId;
    this.mention = target;
    if (changed) this.mentionAge = 0;
  }

  get mentionTarget(): MentionSpotlightTarget | null {
    return this.mention;
  }

  /** Queue an exchange between two seats; style is picked from their tile distance. */
  launch(fromSeatId: SeatId, toSeatId: SeatId, locate: FxSeatLocator): PaperAirplaneFlight | null {
    const a = locate.gridPoint(fromSeatId);
    const b = locate.gridPoint(toSeatId);
    if (!a || !b || fromSeatId === toSeatId) return null;
    const distanceTiles = gridDistance(a, b);
    const style = distanceTiles <= PEER_EXCHANGE_MAX_TILES ? "peer_link" : "paper_airplane";
    flightCounter += 1;
    const flight: ActiveFlight = {
      id: `flight-${flightCounter}`,
      fromSeatId,
      toSeatId,
      style,
      distanceTiles,
      durationS: style === "peer_link" ? PEER_LINK_DURATION_S : clamp(0.9 + distanceTiles * 0.12, 1.2, 2.6),
      elapsedS: 0,
      plane: null,
      link: null,
      sparkleAccumulator: 0,
    };
    this.flights.push(flight);
    return { id: flight.id, fromSeatId, toSeatId, style, distanceTiles, durationS: flight.durationS, elapsedS: 0 };
  }

  /** True while any flight, calm reduce-motion pulse, stardust particle, or mention fade-in is still active. */
  hasActiveFx(): boolean {
    return this.flights.length > 0 || this.stardust.length > 0 || (this.mention !== null && this.mentionAge < 0.35);
  }

  update(dt: number, ctx: FxFrameContext): void {
    this.time += dt;
    this.mentionAge += dt;
    this.drawMention(ctx);
    this.drawFlights(dt, ctx);
    this.drawStardust(dt);
  }

  destroy(): void {
    for (const flight of this.flights) this.disposeFlight(flight);
    this.flights = [];
    this.tether.dispose();
    for (const link of this.calmLinks) link.dispose();
    for (const sprite of [...this.dustPool, ...this.stardust.map((p) => p.sprite)]) sprite.material.dispose();
    this.dustPool.length = 0;
    this.stardust = [];
    disposeObject3D(this.root);
    disposeObject3D(this.groundRoot);
  }

  // ── mention ───────────────────────────────────────────────────────────────

  private drawMention(ctx: FxFrameContext): void {
    const target = this.mention ? ctx.locate.anchor(this.mention.seatId) : null;
    this.spotlight.visible = target !== null;
    if (!this.mention || !target) {
      this.tether.setVisible(false);
      return;
    }
    const fadeIn = clamp(this.mentionAge / 0.35, 0, 1);
    const pulse = ctx.reduceMotion ? 0.85 : 0.6 + 0.4 * Math.sin(this.time * 4);
    const { feet, headTop } = target;
    this.spotlight.position.set(feet.x, ROOM_HEIGHTS.decal * 3, feet.z);
    this.spotGlow.material.opacity = 0.55 * fadeIn * pulse;
    const ring = ctx.reduceMotion ? 1 : 1 + 0.08 * Math.sin(this.time * 4);
    this.spotRing.scale.setScalar(ring);
    this.spotRingOuter.scale.setScalar(ring);
    this.spotRing.material.opacity = 0.95 * fadeIn;
    this.spotRingOuter.material.opacity = 0.55 * fadeIn * pulse;

    const origin = this.mention.origin;
    let from: Vec3 | null = null;
    if (origin?.kind === "seat") from = ctx.locate.anchor(origin.seatId)?.headTop ?? null;
    else if (origin?.kind === "screen") from = ctx.screenToWorld(origin.x, origin.y);
    if (!from) {
      this.tether.setVisible(false);
      return;
    }
    const to = { x: headTop.x, y: headTop.y + 0.1, z: headTop.z };
    const span = Math.hypot(to.x - from.x, to.z - from.z);
    const control = { x: (from.x + to.x) / 2, y: Math.max(from.y, to.y) + 0.7 + span * 0.12, z: (from.z + to.z) / 2 };
    this.tether.setPath(sampleQuadratic3(from, control, to, 20));
    this.tether.setVisible(true);
    this.tether.setOpacity(fadeIn);
    this.tether.setFlow(ctx.reduceMotion ? 0 : -this.time * 0.8);
  }

  // ── exchanges ─────────────────────────────────────────────────────────────

  private drawFlights(dt: number, ctx: FxFrameContext): void {
    const finished: ActiveFlight[] = [];
    let calmIndex = 0;
    let glowIndex = 0;
    for (const flight of this.flights) {
      flight.elapsedS += dt;
      const a = ctx.locate.anchor(flight.fromSeatId);
      const b = ctx.locate.anchor(flight.toSeatId);
      const duration = ctx.reduceMotion ? CALM_PULSE_DURATION_S : flight.durationS;
      if (!a || !b || flight.elapsedS >= duration) {
        finished.push(flight);
        continue;
      }
      const from = { x: a.headTop.x, y: a.headTop.y + 0.08, z: a.headTop.z };
      const to = { x: b.headTop.x, y: b.headTop.y + 0.08, z: b.headTop.z };

      if (ctx.reduceMotion) {
        const env = envelope(flight.elapsedS, duration, 0.4);
        if (flight.plane) flight.plane.visible = false;
        for (const feet of [a.feet, b.feet]) {
          const glow = this.pulseGlow(glowIndex);
          glowIndex += 1;
          glow.visible = true;
          glow.position.set(feet.x, ROOM_HEIGHTS.decal * 3, feet.z);
          glow.material.opacity = 0.5 * env;
        }
        const link = this.calmLink(calmIndex);
        calmIndex += 1;
        link.setPath([from, to]);
        link.setVisible(true);
        link.setOpacity(0.3 * env);
        continue;
      }

      const span = Math.hypot(to.x - from.x, to.z - from.z);
      if (flight.style === "peer_link") {
        const env = envelope(flight.elapsedS, duration);
        flight.link ??= this.makeLink(this.palette.skyHi, this.palette.sky);
        const control = { x: (from.x + to.x) / 2, y: Math.max(from.y, to.y) + 0.45 + span * 0.08, z: (from.z + to.z) / 2 };
        flight.link.setPath(sampleQuadratic3(from, control, to, 18));
        flight.link.setOpacity(env);
        flight.link.setFlow(-this.time * 0.6);
        continue;
      }

      const t = easeInOutSine(clamp(flight.elapsedS / duration, 0, 1));
      const control = { x: (from.x + to.x) / 2, y: Math.max(from.y, to.y) + 0.9 + flight.distanceTiles * 0.14, z: (from.z + to.z) / 2 };
      const p = quadraticPoint3(from, control, to, t);
      const ahead = quadraticPoint3(from, control, to, Math.min(1, t + 0.02));
      const plane = (flight.plane ??= this.makePlane());
      plane.visible = true;
      plane.position.set(p.x, p.y, p.z);
      if (Math.hypot(ahead.x - p.x, ahead.y - p.y, ahead.z - p.z) > 1e-5) plane.lookAt(ahead.x, ahead.y, ahead.z);
      plane.rotateZ(Math.sin(this.time * 9) * 0.12);
      const alpha = envelope(flight.elapsedS, duration, 0.15);
      plane.traverse((node) => {
        const material = (node as Partial<Mesh>).material;
        if (material instanceof MeshBasicMaterial) material.opacity = alpha;
      });
      flight.sparkleAccumulator += dt;
      while (flight.sparkleAccumulator > 0.028) {
        flight.sparkleAccumulator -= 0.028;
        this.emitStardust(p, Math.random() < 0.3 ? this.palette.rose : this.palette.goldHi);
      }
    }
    for (const flight of finished) this.disposeFlight(flight);
    if (finished.length > 0) this.flights = this.flights.filter((f) => !finished.includes(f));
    for (let i = glowIndex; i < this.pulseGlows.length; i += 1) {
      const glow = this.pulseGlows[i];
      if (glow) glow.visible = false;
    }
    for (let i = calmIndex; i < this.calmLinks.length; i += 1) this.calmLinks[i]?.setVisible(false);
  }

  private disposeFlight(flight: ActiveFlight): void {
    if (flight.plane) disposeObject3D(flight.plane);
    flight.link?.dispose();
    flight.plane = null;
    flight.link = null;
  }

  private emitStardust(at: Vec3, color: number): void {
    if (this.stardust.length >= MAX_STARDUST) return;
    const sprite =
      this.dustPool.pop() ??
      new Sprite(
        new SpriteMaterial({ map: this.textures.sparkle, transparent: true, depthWrite: false, blending: AdditiveBlending, toneMapped: false }),
      );
    sprite.material.color.setHex(color);
    sprite.position.set(at.x + (Math.random() - 0.5) * 0.08, at.y, at.z + (Math.random() - 0.5) * 0.08);
    sprite.visible = true;
    sprite.renderOrder = 9;
    setTransparentSortKey(sprite, TRANSPARENT_BAND.worldFx, 9, 0);
    this.root.add(sprite);
    this.stardust.push({
      sprite,
      velocity: new Vector3((Math.random() - 0.5) * 0.25, -0.15 - Math.random() * 0.2, (Math.random() - 0.5) * 0.25),
      age: 0,
      life: 0.55 + Math.random() * 0.35,
      size: 0.06 + Math.random() * 0.06,
    });
  }

  private drawStardust(dt: number): void {
    this.stardust = this.stardust.filter((p) => {
      p.age += dt;
      if (p.age >= p.life) {
        p.sprite.visible = false;
        p.sprite.removeFromParent();
        this.dustPool.push(p.sprite);
        return false;
      }
      p.sprite.position.addScaledVector(p.velocity, dt);
      p.sprite.material.opacity = 1 - p.age / p.life;
      p.sprite.material.rotation = p.age * 4;
      p.sprite.scale.setScalar(p.size);
      return true;
    });
  }

  // ── builders ──────────────────────────────────────────────────────────────

  private makeGlow(color: number): Mesh<PlaneGeometry, MeshBasicMaterial> {
    const glow = new Mesh(
      new PlaneGeometry(1.5, 1.5),
      floorMaterial({ map: this.textures.glow, color, opacity: 0, blending: AdditiveBlending }),
    );
    glow.rotation.x = -Math.PI / 2;
    glow.renderOrder = FLOOR_ORDER.fx;
    glow.raycast = () => undefined;
    return glow;
  }

  private floorRing(inner: number, outer: number, color: number): Mesh<RingGeometry, MeshBasicMaterial> {
    const ring = new Mesh(new RingGeometry(inner, outer, 48), floorMaterial({ color, opacity: 0 }));
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.002;
    ring.renderOrder = FLOOR_ORDER.fx + 0.5;
    ring.raycast = () => undefined;
    return ring;
  }

  private pulseGlow(index: number): Mesh<PlaneGeometry, MeshBasicMaterial> {
    let glow = this.pulseGlows[index];
    if (!glow) {
      glow = this.makeGlow(this.palette.goldHi);
      this.pulseGlows.push(glow);
      this.groundRoot.add(glow);
    }
    return glow;
  }

  private calmLink(index: number): DashedTube {
    let link = this.calmLinks[index];
    if (!link) {
      link = this.makeLink(this.palette.goldHi, this.palette.goldHi);
      this.calmLinks.push(link);
    }
    return link;
  }

  private makeLink(color: number, haloColor: number): DashedTube {
    const link = new DashedTube({
      radius: 0.018,
      color,
      opacity: 0.9,
      dashTexture: this.textures.dash,
      dashLength: 0.14,
      halo: { color: haloColor, opacity: 0.18, radiusScale: 3.2 },
      smooth: true,
      renderOrder: 7,
      sortBand: TRANSPARENT_BAND.worldFx,
    });
    this.root.add(link.root);
    return link;
  }

  /**
   * Folded paper airplane pointing down its local `+Z` (so `lookAt` aims the nose along the arc),
   * flat cel-shaded like the anime art: a bright and a shaded wing plus a gold keel.
   */
  private makePlane(): Group {
    const { palette } = this;
    const group = new Group();
    const unlit = (color: number): MeshBasicMaterial =>
      new MeshBasicMaterial({ color, side: DoubleSide, transparent: true, opacity: 0, depthWrite: true, toneMapped: false });
    const wing = (side: 1 | -1, color: number): Mesh => {
      const geometry = new BufferGeometry();
      // Nose (0,0,0.2), tail root (0,-0.03,-0.14), wing tip (±0.13, 0.02, -0.14).
      geometry.setAttribute("position", new Float32BufferAttribute([0, 0, 0.2, 0, -0.035, -0.14, side * 0.13, 0.02, -0.14], 3));
      return new Mesh(geometry, unlit(color));
    };
    const keel = new BufferGeometry();
    keel.setAttribute("position", new Float32BufferAttribute([0, 0, 0.2, 0, -0.035, -0.14, 0, -0.08, -0.1], 3));
    group.add(wing(1, palette.parchmentElevated), wing(-1, palette.vellum), new Mesh(keel, unlit(palette.goldHi)));
    group.traverse((node) => {
      node.raycast = () => undefined;
      setTransparentSortKey(node, TRANSPARENT_BAND.worldFx, 8, 0);
    });
    this.root.add(group);
    return group;
  }
}
