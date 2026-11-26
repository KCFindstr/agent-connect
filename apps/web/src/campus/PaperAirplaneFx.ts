/**
 * Inter-agent communication choreography:
 * - `@mention` live spotlight: pulsing golden/jewel ring + glowing dashed tether from the origin.
 * - Nearby peer exchange (≤ 5 tiles): soft glowing link arc.
 * - Distant exchange (> 5 tiles): folded paper airplane on a parabolic arc with stardust trail.
 * Reduced motion swaps every flourish for calm glow fades.
 */
import type { SeatId } from "@acr/shared-types";
import { Container, Graphics, Sprite, type Texture } from "pixi.js";

import { PEER_EXCHANGE_MAX_TILES } from "./constants";
import { dashPolyline, polyline, sampleQuadratic } from "./graphicsUtils";
import { gridDistance } from "./IsoMath";
import type { CampusPalette } from "./palette";
import { clamp } from "./SpringPhysics";
import type { GridPoint, MentionSpotlightTarget, PaperAirplaneFlight, Vec2 } from "./types";

export interface FxSeatLocator {
  /** World-space head-top / feet of a seat's character. */
  anchor(seatId: SeatId): { feet: Vec2; headTop: Vec2 } | null;
  gridPoint(seatId: SeatId): GridPoint | null;
}

export interface FxFrameContext {
  reduceMotion: boolean;
  locate: FxSeatLocator;
  /** Canvas-local CSS px → world px (for composer-origin tethers). */
  screenToWorld: (x: number, y: number) => Vec2;
}

interface ActiveFlight extends PaperAirplaneFlight {
  plane: Graphics;
  sparkleAccumulator: number;
}

interface Stardust {
  x: number;
  y: number;
  vx: number;
  vy: number;
  age: number;
  life: number;
  size: number;
  rose: boolean;
}

const PEER_LINK_DURATION_S = 1.8;
const CALM_PULSE_DURATION_S = 1.4;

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
  readonly root = new Container({ label: "campus:fx" });
  private readonly floorGlow = new Container({ label: "fx-glow" });
  private readonly lines = new Graphics({ label: "fx-lines" });
  private readonly dust = new Graphics({ label: "fx-stardust" });
  private readonly planes = new Container({ label: "fx-planes" });
  private readonly spotlightGlow: Sprite;
  private readonly pulseGlows: Sprite[] = [];
  private mention: MentionSpotlightTarget | null = null;
  private mentionAge = 0;
  private flights: ActiveFlight[] = [];
  private stardust: Stardust[] = [];
  private time = 0;

  constructor(
    private readonly palette: CampusPalette,
    private readonly glowTexture: Texture,
  ) {
    this.spotlightGlow = this.makeGlow(palette.goldHi);
    this.root.addChild(this.floorGlow, this.lines, this.planes, this.dust);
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
      plane: this.makePlane(),
      sparkleAccumulator: 0,
    };
    flight.plane.visible = false;
    this.planes.addChild(flight.plane);
    this.flights.push(flight);
    return { ...flight };
  }

  update(dt: number, ctx: FxFrameContext): void {
    this.time += dt;
    this.mentionAge += dt;
    this.lines.clear();
    this.dust.clear();
    this.drawMention(ctx);
    this.drawFlights(dt, ctx);
    this.drawStardust(dt);
  }

  destroy(): void {
    this.root.destroy({ children: true });
  }

  // ── mention ───────────────────────────────────────────────────────────────

  private drawMention(ctx: FxFrameContext): void {
    const target = this.mention ? ctx.locate.anchor(this.mention.seatId) : null;
    this.spotlightGlow.visible = target !== null;
    if (!this.mention || !target) return;
    const { palette } = this;
    const fadeIn = clamp(this.mentionAge / 0.35, 0, 1);
    const pulse = ctx.reduceMotion ? 0.85 : 0.6 + 0.4 * Math.sin(this.time * 4);
    const { feet, headTop } = target;

    this.spotlightGlow.position.set(feet.x, feet.y);
    this.spotlightGlow.scale.set(1.4, 0.62);
    this.spotlightGlow.alpha = 0.55 * fadeIn * pulse;

    const ring = ctx.reduceMotion ? 1 : 1 + 0.08 * Math.sin(this.time * 4);
    this.lines.ellipse(feet.x, feet.y + 2, 48 * ring, 19 * ring).stroke({ width: 3, color: palette.goldHi, alpha: 0.95 * fadeIn });
    this.lines.ellipse(feet.x, feet.y + 2, 58 * ring, 24 * ring).stroke({ width: 2, color: palette.lavender, alpha: 0.55 * fadeIn * pulse });

    const origin = this.mention.origin;
    let from: Vec2 | null = null;
    if (origin?.kind === "seat") from = ctx.locate.anchor(origin.seatId)?.headTop ?? null;
    else if (origin?.kind === "screen") from = ctx.screenToWorld(origin.x, origin.y);
    if (!from) return;
    const to = { x: headTop.x, y: headTop.y - 8 };
    const control = { x: (from.x + to.x) / 2, y: Math.min(from.y, to.y) - 60 - Math.abs(from.x - to.x) * 0.12 };
    const path = sampleQuadratic(from, control, to, 28);
    polyline(this.lines, path).stroke({ width: 9, color: palette.goldHi, alpha: 0.16 * fadeIn, cap: "round", join: "round" });
    const offset = ctx.reduceMotion ? 0 : -this.time * 70;
    dashPolyline(this.lines, path, 12, 9, offset).stroke({ width: 3, color: palette.goldHi, alpha: 0.95 * fadeIn, cap: "round" });
  }

  // ── exchanges ─────────────────────────────────────────────────────────────

  private drawFlights(dt: number, ctx: FxFrameContext): void {
    const { palette } = this;
    const finished: ActiveFlight[] = [];
    for (const flight of this.flights) {
      flight.elapsedS += dt;
      const a = ctx.locate.anchor(flight.fromSeatId);
      const b = ctx.locate.anchor(flight.toSeatId);
      const duration = ctx.reduceMotion ? CALM_PULSE_DURATION_S : flight.durationS;
      if (!a || !b || flight.elapsedS >= duration) {
        finished.push(flight);
        continue;
      }
      const from = { x: a.headTop.x, y: a.headTop.y - 6 };
      const to = { x: b.headTop.x, y: b.headTop.y - 6 };

      if (ctx.reduceMotion) {
        const env = envelope(flight.elapsedS, duration, 0.4);
        flight.plane.visible = false;
        this.lines.circle(from.x, from.y + 20, 22).fill({ color: palette.goldHi, alpha: 0.22 * env });
        this.lines.circle(to.x, to.y + 20, 22).fill({ color: palette.goldHi, alpha: 0.22 * env });
        polyline(this.lines, [from, to]).stroke({ width: 2, color: palette.goldHi, alpha: 0.25 * env });
        continue;
      }

      if (flight.style === "peer_link") {
        const env = envelope(flight.elapsedS, duration);
        const control = { x: (from.x + to.x) / 2, y: Math.min(from.y, to.y) - 42 };
        const path = sampleQuadratic(from, control, to, 24);
        polyline(this.lines, path).stroke({ width: 8, color: palette.sky, alpha: 0.18 * env, cap: "round", join: "round" });
        dashPolyline(this.lines, path, 6, 6, -this.time * 40).stroke({ width: 2.5, color: palette.skyHi, alpha: 0.9 * env, cap: "round" });
        continue;
      }

      const t = easeInOutSine(clamp(flight.elapsedS / duration, 0, 1));
      const control = { x: (from.x + to.x) / 2, y: Math.min(from.y, to.y) - 80 - flight.distanceTiles * 12 };
      const mt = 1 - t;
      const x = mt * mt * from.x + 2 * mt * t * control.x + t * t * to.x;
      const y = mt * mt * from.y + 2 * mt * t * control.y + t * t * to.y;
      const tx = 2 * mt * (control.x - from.x) + 2 * t * (to.x - control.x);
      const ty = 2 * mt * (control.y - from.y) + 2 * t * (to.y - control.y);
      flight.plane.visible = true;
      flight.plane.position.set(x, y);
      flight.plane.rotation = Math.atan2(ty, tx) + Math.sin(this.time * 9) * 0.06;
      flight.plane.alpha = envelope(flight.elapsedS, duration, 0.15);
      flight.sparkleAccumulator += dt;
      while (flight.sparkleAccumulator > 0.028) {
        flight.sparkleAccumulator -= 0.028;
        this.stardust.push({
          x: x - Math.cos(flight.plane.rotation) * 12,
          y: y - Math.sin(flight.plane.rotation) * 12,
          vx: (Math.random() - 0.5) * 18,
          vy: 10 + Math.random() * 14,
          age: 0,
          life: 0.55 + Math.random() * 0.35,
          size: 2.2 + Math.random() * 2.4,
          rose: Math.random() < 0.3,
        });
      }
    }
    for (const flight of finished) {
      flight.plane.destroy();
      this.flights = this.flights.filter((f) => f !== flight);
    }
    this.syncPulseGlows(ctx);
  }

  /** Reduced-motion arrival glows (one per active flight endpoint). */
  private syncPulseGlows(ctx: FxFrameContext): void {
    const wanted = ctx.reduceMotion ? this.flights.length * 2 : 0;
    while (this.pulseGlows.length < wanted) this.pulseGlows.push(this.makeGlow(this.palette.goldHi));
    this.pulseGlows.forEach((glow, i) => {
      const flight = this.flights[Math.floor(i / 2)];
      const anchor = flight ? ctx.locate.anchor(i % 2 === 0 ? flight.fromSeatId : flight.toSeatId) : null;
      glow.visible = i < wanted && anchor !== null;
      if (!flight || !anchor) return;
      glow.position.set(anchor.feet.x, anchor.feet.y);
      glow.scale.set(1.1, 0.5);
      glow.alpha = 0.5 * envelope(flight.elapsedS, CALM_PULSE_DURATION_S, 0.45);
    });
  }

  private drawStardust(dt: number): void {
    const { palette } = this;
    this.stardust = this.stardust.filter((p) => {
      p.age += dt;
      if (p.age >= p.life) return false;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      const alpha = 1 - p.age / p.life;
      this.dust.star(p.x, p.y, 4, p.size, p.size * 0.42, p.age * 4).fill({ color: p.rose ? palette.rose : palette.goldHi, alpha });
      return true;
    });
  }

  private makeGlow(tint: number): Sprite {
    const glow = new Sprite(this.glowTexture);
    glow.anchor.set(0.5);
    glow.tint = tint;
    glow.blendMode = "add";
    glow.visible = false;
    this.floorGlow.addChild(glow);
    return glow;
  }

  private makePlane(): Graphics {
    const { palette } = this;
    const g = new Graphics({ label: "paper-airplane" });
    g.poly([16, 0, -11, -9, -5, 0], true).fill({ color: palette.parchmentElevated }).stroke({ width: 1.5, color: palette.ink, join: "round" });
    g.poly([16, 0, -5, 0, -11, 9], true).fill({ color: palette.vellum }).stroke({ width: 1.5, color: palette.ink, join: "round" });
    g.moveTo(16, 0).lineTo(-8, 3).stroke({ width: 1, color: palette.goldDeep, alpha: 0.8 });
    return g;
  }
}
