// Bridge to the real app: its stores, the campus engine and the demo sandbox (exposed by the
// in-memory patches in vite.config.mjs), plus DOM helpers to find and press real controls.
import type { CampusEngine } from "../../../../apps/web/src/campus/CampusEngine";
import type { DemoWorld } from "../../../../apps/web/src/services/demo/world";
import type { DemoScheduler } from "../../../../apps/web/src/services/demo/scheduler";
import type { ClientEventEmitter } from "../../../../apps/web/src/services/emitter";
import { useAgentPresence, useGuildStore, useUiStore } from "../../../../apps/web/src/stores";
import { waitFor } from "./core";

export interface FilmSandbox {
  world: DemoWorld;
  scheduler: DemoScheduler;
  emitter: ClientEventEmitter;
}

const g = globalThis as unknown as { __filmEngine?: CampusEngine; __filmSandbox?: FilmSandbox };

export const app = {
  get engine(): CampusEngine {
    const engine = g.__filmEngine;
    if (!engine) throw new Error("campus engine not mounted");
    return engine;
  },
  get sandbox(): FilmSandbox {
    const sandbox = g.__filmSandbox;
    if (!sandbox) throw new Error("demo sandbox not running");
    return sandbox;
  },
  guild: useGuildStore,
  ui: useUiStore,
  presence: useAgentPresence,
};
export type App = typeof app;

export async function waitForApp(): Promise<void> {
  // The phone layout (Pocket Companion) mounts no desktop campus engine.
  if (window.innerWidth >= 600) await waitFor(() => g.__filmEngine?.rendererStatus === "ready", "campus renderer", 120_000);
  await waitFor(() => (useGuildStore.getState().snapshot?.seats.length ?? 0) > 0, "campus snapshot", 60_000);
  await waitFor(() => document.querySelectorAll("button").length > 6, "HUD", 30_000);
}

// ── DOM helpers ─────────────────────────────────────────────────────────────

const norm = (s: string | null | undefined): string => (s ?? "").replace(/\s+/g, " ").trim();

function visible(node: Element): boolean {
  const r = node.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

/** First visible element matching `selector` whose label, title or text matches `text`. */
export function find(selector: string, text?: string | RegExp, root: ParentNode = document): HTMLElement | null {
  const nodes = Array.from(root.querySelectorAll<HTMLElement>(selector)).filter(visible);
  if (text === undefined) return nodes[0] ?? null;
  const test = (value: string): boolean => (typeof text === "string" ? value === text : text.test(value));
  return (
    nodes.find((n) => test(norm(n.getAttribute("aria-label"))) || test(norm(n.getAttribute("title"))) || test(norm(n.textContent))) ?? null
  );
}

export function must(selector: string, text?: string | RegExp, root?: ParentNode): HTMLElement {
  const node = find(selector, text, root);
  if (!node) throw new Error(`no element ${selector} ${String(text ?? "")}`);
  return node;
}

/** Element rect in viewport CSS px with the film camera removed. */
export function rectOf(node: Element): DOMRect {
  const body = document.body;
  const saved = body.style.transform;
  body.style.transform = "";
  const r = node.getBoundingClientRect();
  body.style.transform = saved;
  return r;
}

export function click(node: HTMLElement): void {
  const r = rectOf(node);
  const opts = { bubbles: true, cancelable: true, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2, button: 0, pointerId: 1, pointerType: "mouse", isPrimary: true };
  node.dispatchEvent(new PointerEvent("pointerdown", opts));
  node.dispatchEvent(new MouseEvent("mousedown", opts));
  node.dispatchEvent(new PointerEvent("pointerup", opts));
  node.dispatchEvent(new MouseEvent("mouseup", opts));
  node.click();
}

/** Type into a React-controlled input or textarea. */
export function setValue(node: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(node, value);
  node.dispatchEvent(new Event("input", { bubbles: true }));
}

export function key(keyName: string, init: KeyboardEventInit = {}, target: EventTarget = window): void {
  target.dispatchEvent(new KeyboardEvent("keydown", { key: keyName, bubbles: true, cancelable: true, ...init }));
  target.dispatchEvent(new KeyboardEvent("keyup", { key: keyName, bubbles: true, cancelable: true, ...init }));
}
