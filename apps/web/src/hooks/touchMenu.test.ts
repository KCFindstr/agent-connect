import { CameraController } from "../campus/CameraController";
import { InputRouter } from "../campus/InputRouter";
import { TOUCH_MENU_HOLD_MS, installTouchMenus, isTouchMenuRequest } from "./touchMenu";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`touchMenu: ${message}`);
}

class FakeUiEvent extends Event {
  constructor(type: string, init: MouseEventInit & PointerEventInit = {}) {
    super(type, init);
    Object.assign(this, { clientX: init.clientX, clientY: init.clientY, pointerId: init.pointerId, pointerType: init.pointerType });
  }
}

interface FakeOptions {
  /** `false`: a handler sees the request and declines it. */
  opens?: boolean;
  menu?: boolean;
  hint?: boolean;
  draggable?: boolean;
}

/** One element of a page: the marker lookups go through `closest`, and it records what it was asked. */
class FakeElement extends EventTarget {
  readonly isConnected = true;
  readonly attributes = new Set<string>();
  readonly requests: Array<{ x: number; y: number }> = [];
  cancels = 0;

  constructor(private readonly options: FakeOptions = {}) {
    super();
    this.addEventListener("contextmenu", (event) => {
      if (!isTouchMenuRequest(event)) return;
      const { clientX, clientY } = event as MouseEvent;
      this.requests.push({ x: clientX, y: clientY });
      if (this.options.opens !== false) event.preventDefault();
    });
    this.addEventListener("pointercancel", () => {
      this.cancels += 1;
    });
  }

  closest(selector: string): FakeElement | null {
    if (selector === "[data-touch-menu]") return this.options.menu === false ? null : this;
    if (selector.includes("data-touch-hover")) return this.options.hint ? this : null;
    return selector.includes("draggable") && this.options.draggable ? this : null;
  }
  setAttribute(name: string): void {
    this.attributes.add(name);
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
}

/** Runs `body` with hand-driven time and the browser event classes Node lacks. */
function withFakes(body: (advance: (ms: number) => void) => void): void {
  const saved = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, now: Date.now, mouse: globalThis.MouseEvent, pointer: globalThis.PointerEvent };
  let now = 1_000;
  let nextId = 1;
  const timers = new Map<number, { at: number; run: () => void }>();
  Object.assign(globalThis, {
    setTimeout: (run: () => void, ms = 0) => {
      timers.set(nextId, { at: now + ms, run });
      return nextId++;
    },
    clearTimeout: (id: number) => timers.delete(id),
    MouseEvent: FakeUiEvent,
    PointerEvent: FakeUiEvent,
  });
  Date.now = () => now;
  try {
    body((ms) => {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at > now) continue;
        timers.delete(id);
        timer.run();
      }
    });
  } finally {
    Object.assign(globalThis, { setTimeout: saved.setTimeout, clearTimeout: saved.clearTimeout, MouseEvent: saved.mouse, PointerEvent: saved.pointer });
    Date.now = saved.now;
  }
}

export function runTouchMenuTests(): { passed: number } {
  let passed = 0;
  const scene = (name: string, options: FakeOptions, body: (page: ReturnType<typeof makePage>, advance: (ms: number) => void) => void): void => {
    withFakes((advance) => {
      const page = makePage(options);
      try {
        body(page, advance);
        assert(page.element.attributes.size === 0 || page.held(), `${name}: the pressed marker is gone after the touch`);
      } finally {
        page.uninstall();
      }
    });
    passed += 1;
  };

  const makePage = (options: FakeOptions) => {
    const win = new EventTarget();
    const element = new FakeElement(options);
    const uninstall = installTouchMenus(win as unknown as Window);
    let down = false;
    const send = (type: string, props: Record<string, unknown> = {}): Event => {
      const event = new Event(type, { cancelable: true });
      Object.defineProperty(event, "target", { value: element });
      Object.assign(event, { pointerId: 1, pointerType: "touch", isPrimary: true, button: 0, clientX: 40, clientY: 30, ...props });
      if (type === "pointerdown") down = true;
      if (type === "pointerup" || type === "pointercancel") down = false;
      win.dispatchEvent(event);
      return event;
    };
    return { win, element, send, uninstall, held: () => down };
  };

  scene("hold", {}, ({ element, send }, advance) => {
    send("pointerdown");
    assert(element.attributes.has("data-touch-pressed"), "a pressed element refuses text selection");
    assert(send("selectstart").defaultPrevented, "no selection starts under a held menu element");
    send("pointermove", { clientX: 43, clientY: 33 });
    advance(TOUCH_MENU_HOLD_MS - 1);
    assert(element.requests.length === 0, "nothing opens before the hold time");
    advance(1);
    assert(element.requests.length === 1 && element.requests[0]?.x === 40 && element.requests[0].y === 30, "a still finger asks for the menu where it pressed");
    assert(element.cancels === 1, "the press the element had begun is cancelled, so no drag follows");
    assert(send("contextmenu").defaultPrevented && element.requests.length === 1, "a later native request does not open a second menu");
    send("pointerup");
    assert(send("touchend").defaultPrevented, "the release makes no mouse events");
    assert(send("click").defaultPrevented, "the release does not click the item");
    send("pointerdown");
    send("pointerup");
    assert(!send("touchend").defaultPrevented && !send("click").defaultPrevented, "the next tap works");
  });

  scene("tap and scroll", {}, ({ element, send }, advance) => {
    send("pointerdown");
    advance(200);
    send("pointerup");
    assert(!send("click").defaultPrevented, "a tap clicks");
    advance(1_000);
    send("pointerdown");
    send("pointermove", { clientX: 48 });
    advance(1_000);
    assert(!send("contextmenu").defaultPrevented, "a native menu request after a move is left alone");
    send("pointerup");
    send("pointerdown");
    send("pointercancel");
    advance(1_000);
    send("pointerdown");
    send("pointerdown", { pointerId: 2, isPrimary: false });
    advance(1_000);
    send("pointerdown", { pointerType: "mouse" });
    advance(1_000);
    send("pointerup", { pointerType: "mouse" });
    assert(element.requests.length === 0, "moving, scrolling, a second finger and the mouse never open the menu");
  });

  scene("native first", {}, ({ element, send }, advance) => {
    send("pointerdown");
    advance(400);
    assert(send("contextmenu").defaultPrevented && element.requests.length === 1, "an earlier native request opens the menu itself");
    advance(1_000);
    assert(element.requests.length === 1, "the hold does not open it again");
    send("pointerup");
    assert(send("click").defaultPrevented, "the release does not click the item");
  });

  scene("declined", { opens: false }, ({ element, send }, advance) => {
    send("pointerdown");
    advance(TOUCH_MENU_HOLD_MS);
    assert(element.requests.length === 1 && element.cancels === 0, "a declined request leaves the press alone");
    assert(!send("contextmenu").defaultPrevented, "the browser keeps its own menu (Copy for selected text)");
    send("pointerup");
    assert(!send("touchend").defaultPrevented && !send("click").defaultPrevented, "a slow tap still clicks");
  });

  scene("hint only", { menu: false, hint: true }, ({ element, send }, advance) => {
    send("pointerdown");
    advance(1_000);
    assert(element.requests.length === 0, "an element without a menu is never asked for one");
    assert(send("contextmenu").defaultPrevented, "the browser's image menu stays closed over a hint");
    assert(!send("contextmenu", { pointerType: "mouse" }).defaultPrevented, "a mouse right-click is unchanged");
    assert(send("dragstart").defaultPrevented, "a held image does not lift");
    send("pointerup");
    assert(!send("click").defaultPrevented, "the control still clicks");
  });

  scene("draggable tab", { draggable: true }, ({ win, element, send }, advance) => {
    let dismissals = 0;
    win.addEventListener("scroll", () => {
      dismissals += 1;
    });
    send("pointerdown");
    assert(!send("dragstart").defaultPrevented, "a tab may lift");
    advance(1_000);
    assert(element.requests.length === 0, "a drag that began first opens no menu");
    send("pointercancel");
    send("pointerdown");
    advance(TOUCH_MENU_HOLD_MS);
    send("dragstart");
    send("pointercancel");
    send("dragover", { clientX: 42 });
    assert(dismissals === 0, "holding still keeps the menu open");
    send("dragover", { clientX: 80 });
    send("dragover", { clientX: 90 });
    assert(dismissals === 1, "carrying the tab away closes the menu once");
  });

  withFakes((advance) => {
    const win = new EventTarget();
    const uninstall = installTouchMenus(win as unknown as Window);
    let placing = false;
    let building = false;
    const opened: string[] = [];
    let clicks = 0;
    let places = 0;
    const canvas = Object.assign(new EventTarget(), {
      isConnected: true,
      closest: (selector: string) => (selector === "[data-touch-menu]" ? canvas : null),
      setAttribute: () => undefined,
      removeAttribute: () => undefined,
      getBoundingClientRect: () => ({ left: 0, top: 0 }),
    });
    const router = new InputRouter(canvas as unknown as HTMLElement, new CameraController(), {
      hitTest: (x) => (x < 100 ? { kind: "seat", seatId: "seat-a" } : x < 200 ? { kind: "pod_rug", projectId: "pod-a" } : null),
      onSeatContextMenu: (seatId) => void opened.push(seatId),
      onProjectContextMenu: (projectId) => {
        if (building) return false;
        opened.push(projectId);
        return undefined;
      },
      isBuildPlacing: () => placing,
      reduceMotion: () => true,
      onHover: () => undefined,
      onClick: () => {
        clicks += 1;
      },
      onDragStart: () => false,
      onDragMove: () => undefined,
      onDragEnd: () => undefined,
      onBuildMove: () => undefined,
      onBuildCommit: () => {
        places += 1;
      },
    });
    const send = (type: string, clientX: number): Event => {
      const make = (): Event => Object.assign(new Event(type, { cancelable: true }), { pointerId: 1, pointerType: "touch", isPrimary: true, button: 0, buttons: 1, clientX, clientY: 10 });
      const outer = make();
      Object.defineProperty(outer, "target", { value: canvas });
      win.dispatchEvent(outer);
      if (outer.defaultPrevented) return outer;
      const inner = make();
      canvas.dispatchEvent(inner);
      return inner;
    };
    const holdAt = (clientX: number): void => {
      send("pointerdown", clientX);
      advance(TOUCH_MENU_HOLD_MS);
      send("pointerup", clientX);
    };
    holdAt(50);
    holdAt(150);
    assert(opened.join() === "seat-a,pod-a" && clicks === 0, "holding a character or a carpet opens its menu and selects nothing");
    holdAt(250);
    assert(Number(clicks) === 1 && opened.length === 2, "holding the empty floor stays a tap");
    send("pointerdown", 250);
    assert(send("contextmenu", 250).defaultPrevented, "the browser menu never opens over the canvas");
    send("pointerup", 250);
    building = true;
    holdAt(150);
    assert(Number(clicks) === 3 && opened.length === 2, "Build Mode keeps the carpet press for moving it");
    placing = true;
    holdAt(50);
    assert(places === 1 && opened.length === 2, "a slow tap still places furniture over a character");
    router.destroy();
    uninstall();
  });
  passed += 1;

  return { passed };
}
