/**
 * Pure monotonic state machine for campus hover cards (Character Stats Card & Project Carpet
 * Dossier Card): configurable open delay on mouse hover, instant open on keyboard focus or
 * `delayMs === 0`, grace period while crossing rig <-> card / carpet <-> tag, and immediate
 * dismissal on user actions (pointerdown, drag, camera pan, Escape).
 */
export const DEFAULT_HOVER_TIP_DELAY_MS = 300;
export const MIN_HOVER_TIP_DELAY_MS = 0;
export const MAX_HOVER_TIP_DELAY_MS = 1000;

export function clampHoverTipDelayMs(ms: number): number {
  if (!Number.isFinite(ms)) return DEFAULT_HOVER_TIP_DELAY_MS;
  return Math.round(Math.min(MAX_HOVER_TIP_DELAY_MS, Math.max(MIN_HOVER_TIP_DELAY_MS, ms)));
}

export class HoverCardController<T extends string> {
  private active: T | null = null;
  private pending: T | null = null;
  private openAtMs = 0;
  private releaseAtMs = 0;

  get activeId(): T | null {
    return this.active;
  }

  get pendingId(): T | null {
    return this.pending;
  }

  get hasWork(): boolean {
    return this.active !== null || this.pending !== null || this.releaseAtMs > 0;
  }

  /** Reconcile current hover & immediate (e.g. keyboard focus) targets against monotonic time. */
  sync(
    hoverId: T | null,
    immediateId: T | null,
    delayMs: number,
    graceMs: number,
    nowMs: number,
  ): T | null {
    const clampedDelay = clampHoverTipDelayMs(delayMs);

    if (immediateId !== null) {
      this.active = immediateId;
      this.pending = null;
      this.openAtMs = 0;
      this.releaseAtMs = 0;
      return this.active;
    }

    if (hoverId !== null) {
      if (this.active === hoverId) {
        this.pending = null;
        this.openAtMs = 0;
        this.releaseAtMs = 0;
        return this.active;
      }
      if (clampedDelay <= 0) {
        this.active = hoverId;
        this.pending = null;
        this.openAtMs = 0;
        this.releaseAtMs = 0;
        return this.active;
      }
      // Hovering a different target closes any previously active card and arms the delay for the new target.
      if (this.active !== null && this.active !== hoverId) {
        this.active = null;
        this.releaseAtMs = 0;
      }
      if (this.pending !== hoverId) {
        this.pending = hoverId;
        this.openAtMs = nowMs + clampedDelay;
      }
      return this.active;
    }

    // Neither pointer hover nor immediate focus is active: cancel any pending open and arm grace on active card.
    this.pending = null;
    this.openAtMs = 0;
    if (this.active !== null && this.releaseAtMs <= 0) {
      this.releaseAtMs = nowMs + Math.max(0, graceMs);
    }
    return this.active;
  }

  /** Advance open-delay and release-grace timers on each animation tick. */
  tick(hoverId: T | null, immediateId: T | null, nowMs: number): T | null {
    if (this.pending !== null && nowMs >= this.openAtMs) {
      if (hoverId === this.pending) {
        this.active = this.pending;
        this.releaseAtMs = 0;
      }
      this.pending = null;
      this.openAtMs = 0;
    }
    if (this.releaseAtMs > 0 && nowMs >= this.releaseAtMs) {
      this.releaseAtMs = 0;
      if (immediateId !== null) {
        this.active = immediateId;
      } else if (hoverId === null || hoverId !== this.active) {
        this.active = null;
      }
    }
    return this.active;
  }

  /** Cancel pending release grace (e.g. while pointer crosses an open-floor corridor toward a card). */
  keepOpen(): void {
    this.releaseAtMs = 0;
  }

  /** Arm release grace explicitly if active and no release timer is pending. */
  armRelease(graceMs: number, nowMs: number): void {
    if (this.active !== null && this.releaseAtMs <= 0) {
      this.releaseAtMs = nowMs + Math.max(0, graceMs);
    }
  }

  /** Update delay live while a hover open timer may already be armed. */
  updateDelay(delayMs: number, hoverId: T | null, nowMs: number): T | null {
    const clampedDelay = clampHoverTipDelayMs(delayMs);
    if (this.pending !== null) {
      if (clampedDelay <= 0 && hoverId === this.pending) {
        this.active = this.pending;
        this.pending = null;
        this.openAtMs = 0;
        this.releaseAtMs = 0;
      } else {
        this.openAtMs = Math.min(this.openAtMs, nowMs + clampedDelay);
      }
    }
    return this.active;
  }

  /** Immediately clear active card, pending open timer, and release grace. */
  clear(): T | null {
    this.active = null;
    this.pending = null;
    this.openAtMs = 0;
    this.releaseAtMs = 0;
    return null;
  }
}
