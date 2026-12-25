/**
 * Long press as the touch right-click. iOS never sends `contextmenu`, and Android sends it at its own
 * time, so holding a finger still on an element marked `data-touch-menu` sends one here, once, and every
 * ordinary `onContextMenu` handler works by touch. A handler that calls `preventDefault` has opened its
 * menu: the rest of that touch then belongs to the menu, so neither a click nor a drag of the pressed
 * item follows. Moving the finger, a scroll or a second finger ends the wait.
 *
 * Markers:
 *   - `data-touch-menu`           the element has a right-click menu
 *   - `data-touch-menu="inline"`  the same, inside running text that must stay selectable
 *   - `data-touch-hover`          holding shows a hover hint, so only the browser's own long press is off
 * `styles/base.css` turns the browser's image menu, link preview and text selection off on them.
 */

/** Before the browser's own long press (about 500 ms on iPadOS) can start a selection or a drag. */
export const TOUCH_MENU_HOLD_MS = 450;
/** The drag threshold of the campus and the party strip: past it the touch is a drag or a scroll. */
const SLOP_PX = 6;
/** How long after the finger lifts its click, or a late native `contextmenu`, can still arrive. */
const RELEASE_MS = 700;

const MENU = "[data-touch-menu]";
const HINT = "[data-touch-hover], .pcr-portrait";
const PRESSED_ATTRIBUTE = "data-touch-pressed";

interface TouchPress {
  pointerId: number;
  pointerType: string;
  x: number;
  y: number;
  target: Element;
  host: Element;
  /** Runs while the finger is held still and no menu was asked for yet. */
  timer: ReturnType<typeof setTimeout> | null;
  opened: boolean;
  releasedAt: number | null;
}

const requests = new WeakSet<Event>();

/** True for the `contextmenu` event a long press sends (never for a mouse, a keyboard or the browser). */
export function isTouchMenuRequest(event: Event): boolean {
  return requests.has(event);
}

function elementOf(target: EventTarget | null): Element | null {
  return target !== null && typeof (target as Partial<Element>).closest === "function" ? (target as Element) : null;
}

/** Installs the long press for the whole window; call once at startup. Returns the uninstaller. */
export function installTouchMenus(win: Window = window): () => void {
  /** The latest touch, kept after its release until the next press: its click and drag events come later. */
  let press: TouchPress | null = null;
  /** Where a touch that opened a menu also lifted its (draggable) item. */
  let liftedAt: { x: number; y: number } | null = null;

  const stopTimer = (): void => {
    if (press === null || press.timer === null) return;
    clearTimeout(press.timer);
    press.timer = null;
  };
  const release = (): void => {
    stopTimer();
    if (press === null || press.releasedAt !== null) return;
    press.releasedAt = Date.now();
    press.host.removeAttribute(PRESSED_ATTRIBUTE);
  };
  const forget = (): void => {
    release();
    press = null;
    liftedAt = null;
  };
  /** Whether what arrives now still belongs to a touch that opened a menu. */
  const claimed = (): boolean => press !== null && press.opened && (press.releasedAt === null || Date.now() - press.releasedAt < RELEASE_MS);

  /** Asks the pressed element for its menu; true once a handler took the request. */
  const request = (held: TouchPress): boolean => {
    stopTimer();
    // Live content may have replaced the exact node under the finger.
    const target = held.target.isConnected ? held.target : held.host;
    const menu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, composed: true, view: win, button: 2, clientX: held.x, clientY: held.y });
    requests.add(menu);
    target.dispatchEvent(menu);
    if (!menu.defaultPrevented) return false;
    held.opened = true;
    // Drop the drag or click the element had begun for this finger.
    const cancel = new PointerEvent("pointercancel", { bubbles: true, pointerId: held.pointerId, pointerType: held.pointerType, clientX: held.x, clientY: held.y });
    requests.add(cancel);
    target.dispatchEvent(cancel);
    return true;
  };

  const onPointerDown = (event: PointerEvent): void => {
    forget();
    if (event.pointerType === "mouse" || !event.isPrimary || event.button !== 0) return;
    const target = elementOf(event.target);
    const menuHost = target?.closest(MENU) ?? null;
    const host = menuHost ?? target?.closest(HINT) ?? null;
    if (!target || !host) return;
    const held: TouchPress = {
      pointerId: event.pointerId,
      pointerType: event.pointerType,
      x: event.clientX,
      y: event.clientY,
      target,
      host,
      timer: null,
      opened: false,
      releasedAt: null,
    };
    press = held;
    host.setAttribute(PRESSED_ATTRIBUTE, "");
    if (menuHost) held.timer = setTimeout(() => void request(held), TOUCH_MENU_HOLD_MS);
  };

  const onPointerMove = (event: PointerEvent): void => {
    if (press === null || press.timer === null || press.pointerId !== event.pointerId) return;
    if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > SLOP_PX) stopTimer();
  };

  const onPointerEnd = (event: PointerEvent): void => {
    if (press?.pointerId === event.pointerId && !requests.has(event)) release();
  };

  /** Stops the mouse events and the click of a claimed touch before they start. */
  const onTouchEnd = (event: TouchEvent): void => {
    if (event.cancelable && claimed()) event.preventDefault();
  };

  const onClick = (event: MouseEvent): void => {
    if (!claimed()) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  /** A browser that sends its own `contextmenu` for the same touch: the two count as one request. */
  const onNativeMenu = (event: MouseEvent): void => {
    if (requests.has(event)) return;
    if (!claimed() && !(press !== null && press.timer !== null && request(press))) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  /** Android's image menu on portraits and hinted controls (iOS follows the stylesheet). */
  const onUnclaimedMenu = (event: MouseEvent): void => {
    if ((event as Partial<PointerEvent>).pointerType === "touch" && elementOf(event.target)?.closest(HINT)) event.preventDefault();
  };

  const onSelectStart = (event: Event): void => {
    if (press !== null && press.releasedAt === null) event.preventDefault();
  };

  const onDragStart = (event: DragEvent): void => {
    if (press === null) return;
    // Links and images lift on a long press too; only what the app made draggable may.
    if (!elementOf(event.target)?.closest('[draggable="true"]')) {
      event.preventDefault();
      return;
    }
    if (press.opened) liftedAt = { x: press.x, y: press.y };
    else stopTimer();
  };

  /** Holding opened the menu and lifted the tab; carrying the tab away closes the menu, like a scroll. */
  const onDragOver = (event: DragEvent): void => {
    if (liftedAt === null || Math.hypot(event.clientX - liftedAt.x, event.clientY - liftedAt.y) <= SLOP_PX) return;
    liftedAt = null;
    win.dispatchEvent(new Event("scroll"));
  };

  const controller = new AbortController();
  const capture = { capture: true, signal: controller.signal };
  win.addEventListener("pointerdown", onPointerDown, { ...capture, passive: true });
  win.addEventListener("pointermove", onPointerMove, { ...capture, passive: true });
  win.addEventListener("pointerup", onPointerEnd, capture);
  win.addEventListener("pointercancel", onPointerEnd, capture);
  win.addEventListener("touchend", onTouchEnd, { ...capture, passive: false });
  win.addEventListener("click", onClick, capture);
  win.addEventListener("contextmenu", onNativeMenu, capture);
  win.addEventListener("contextmenu", onUnclaimedMenu, { signal: controller.signal });
  win.addEventListener("selectstart", onSelectStart, capture);
  win.addEventListener("dragstart", onDragStart, capture);
  win.addEventListener("dragover", onDragOver, { ...capture, passive: true });
  win.addEventListener("blur", forget, { signal: controller.signal });
  return () => {
    forget();
    controller.abort();
  };
}
