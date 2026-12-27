/** Focused regression tests for `ContextFillPill` confirmation, touchMenu long-press hover, and Grok portrait marker. */
import { renderToStaticMarkup } from "react-dom/server";

import { TOUCH_MENU_HOLD_MS, installTouchMenus, isTouchMenuRequest } from "../../../hooks/touchMenu";
import { CharacterPortraitFrame } from "../../../ui";
import { ContextFillPillView, resolveContextChipClick } from "./ContextFillPill";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`contextFillPill: ${message}`);
}

export function runContextFillPillTests(): { passed: number } {
  let passed = 0;

  // 1. Draft confirmation rule & chip markup (uses data-touch-menu so touchMenu.ts owns long-press).
  {
    assert(resolveContextChipClick(true, false) === "prefill", "empty composer prefills /compact immediately");
    assert(resolveContextChipClick(true, true) === "confirm", "non-empty composer requires confirmation");
    assert(resolveContextChipClick(false, true) === "none", "non-compactable chip never opens confirm");

    const noop = (): void => {};
    const emptyHtml = renderToStaticMarkup(
      <ContextFillPillView resetKey="seat-1" usedTokens={84_000} limitTokens={200_000} fillRatio={0.42} canCompact hasInput={false} onPrefillCompact={noop} />,
    );
    assert(emptyHtml.includes('data-touch-menu=""') && !emptyHtml.includes('aria-haspopup="dialog"') && !emptyHtml.includes(" title="), "empty chip uses touch-menu long press without dialog popup");

    const dirtyHtml = renderToStaticMarkup(
      <ContextFillPillView resetKey="seat-1" usedTokens={84_000} limitTokens={200_000} fillRatio={0.42} canCompact hasInput onPrefillCompact={noop} />,
    );
    assert(dirtyHtml.includes('aria-haspopup="dialog"') && dirtyHtml.includes('aria-expanded="false"'), "non-empty chip exposes confirmation dialog trigger");

    const readonlyHtml = renderToStaticMarkup(
      <ContextFillPillView resetKey="seat-1" usedTokens={84_000} limitTokens={200_000} fillRatio={0.42} canCompact={false} hasInput onPrefillCompact={noop} />,
    );
    assert(readonlyHtml.includes('data-touch-menu=""') && !readonlyHtml.includes("<button"), "read-only chip still supports touch long press");
    passed += 1;
  }

  // 2. Real `installTouchMenus` integration: short tap clicks through; long press claims hover and blocks click.
  {
    const saved = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, now: Date.now, mouse: globalThis.MouseEvent, pointer: globalThis.PointerEvent };
    let now = 1_000;
    let nextId = 1;
    const timers = new Map<number, { at: number; run: () => void }>();
    class FakeUiEvent extends Event {
      constructor(type: string, init: MouseEventInit & PointerEventInit = {}) {
        super(type, init);
        Object.assign(this, { clientX: init.clientX, clientY: init.clientY, pointerId: init.pointerId, pointerType: init.pointerType });
      }
    }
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
    const advance = (ms: number): void => {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at > now) continue;
        timers.delete(id);
        timer.run();
      }
    };

    const win = new EventTarget();
    let hoverOpensCount = 0;
    const hoverOpens = (): number => hoverOpensCount;
    const chip = Object.assign(new EventTarget(), {
      isConnected: true,
      closest: (selector: string) => (selector === "[data-touch-menu]" ? chip : null),
      setAttribute: () => {},
      removeAttribute: () => {},
    });
    chip.addEventListener("contextmenu", (event) => {
      if (!isTouchMenuRequest(event)) return;
      event.preventDefault();
      hoverOpensCount += 1;
    });

    const uninstall = installTouchMenus(win as unknown as Window);
    const send = (type: string, props: Record<string, unknown> = {}): Event => {
      const event = new Event(type, { cancelable: true });
      Object.defineProperty(event, "target", { value: chip });
      Object.assign(event, { pointerId: 1, pointerType: "touch", isPrimary: true, button: 0, clientX: 24, clientY: 24, ...props });
      win.dispatchEvent(event);
      return event;
    };

    try {
      // Short tap: does not open hover, follow-up click is NOT blocked.
      send("pointerdown");
      advance(100);
      send("pointerup");
      const tapClick = send("click");
      assert(hoverOpens() === 0 && !tapClick.defaultPrevented, "short tap passes click through");

      // Long press: opens hover and suppresses touchend + click on lift.
      send("pointerdown");
      advance(TOUCH_MENU_HOLD_MS);
      const liftTouch = send("touchend");
      send("pointerup");
      const holdClick = send("click");
      assert(hoverOpens() === 1 && liftTouch.defaultPrevented && holdClick.defaultPrevented, "long press opens hover and blocks accidental click");
    } finally {
      uninstall();
      Object.assign(globalThis, { setTimeout: saved.setTimeout, clearTimeout: saved.clearTimeout, MouseEvent: saved.mouse, PointerEvent: saved.pointer });
      Date.now = saved.now;
    }
    passed += 1;
  }

  // 3. Grok portrait scale marker (`f729c092`).
  {
    const grokHtml = renderToStaticMarkup(<CharacterPortraitFrame family="grok" name="Grok" />);
    assert(grokHtml.includes('data-portrait-family="grok"'), "Grok portrait emits data-portrait-family=grok");
    passed += 1;
  }

  return { passed };
}
