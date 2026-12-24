import type { SeatInstance, TreatKind } from "@acr/shared-types";
import { TREAT_KINDS } from "@acr/shared-types";
import { OctagonX } from "lucide-react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement } from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { isImeComposing, useFocusScopeStore, useRegisterFocusScope } from "../../hooks";
import { useI18n } from "../../i18n";
import { useCoinBalance, useCoinStore, useRuntime, useSeat, useUiStore, type UiState } from "../../stores";
import { reportError } from "../../stores/guild/support";
import { INSPECTOR_TABS } from "../../stores/uiStore";
import { GuildAssetIcon, TREAT_VISUALS, cx, pushToast, treatShortfall } from "../../ui";
import { INSPECTOR_NAVIGATION } from "./inspectorNavigation";
import { useSendTreat } from "./TreatTab";
import { useSeatControls } from "./useSeatControls";

const MARGIN_PX = 8;
const ENABLED_ITEM = "[role='menuitem']:not(:disabled)";
type SeatContextRequest = NonNullable<UiState["seatContextMenu"]>;

export function SeatContextMenu(): ReactElement | null {
  const request = useUiStore((state) => state.seatContextMenu);
  const seat = useSeat(request?.seatId ?? null);

  useEffect(() => {
    if (request && !seat) useUiStore.getState().closeSeatContextMenu();
  }, [request, seat]);

  return request && seat ? <SeatContextMenuBody request={request} seat={seat} /> : null;
}

function SeatContextMenuBody({ request, seat }: { request: SeatContextRequest; seat: SeatInstance }): ReactElement {
  const { t } = useI18n();
  const runtime = useRuntime(seat.seatId);
  const controls = useSeatControls(seat, runtime);
  const close = useUiStore((state) => state.closeSeatContextMenu);
  const openInspector = useUiStore((state) => state.openInspector);
  const currentTab = useUiStore((state) => (state.selectedSeatId === seat.seatId ? state.inspectorTab : null));
  const balance = useCoinBalance();
  const { busy, send } = useSendTreat(seat);
  const menuRef = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  const modalOpen = useFocusScopeStore((state) => state.stack.some((entry) => entry.scope === "modal"));
  useRegisterFocusScope("composer", true);

  // A modal taking focus owns the screen; never float the menu above it.
  useEffect(() => {
    if (modalOpen) close();
  }, [modalOpen, close]);

  // Measure, then clamp inside the viewport so a right-click near an edge never clips the menu.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    const viewport = document.documentElement;
    const width = menu?.offsetWidth ?? 0;
    const height = menu?.offsetHeight ?? 0;
    setPlace({
      left: Math.max(MARGIN_PX, Math.min(request.x, viewport.clientWidth - width - MARGIN_PX)),
      top: Math.max(MARGIN_PX, Math.min(request.y, viewport.clientHeight - height - MARGIN_PX)),
    });
  }, [request]);

  useEffect(() => {
    const opener = document.activeElement;
    menuRef.current?.querySelector<HTMLButtonElement>(ENABLED_ITEM)?.focus({ preventScroll: true });
    const dismissOutside = (event: Event): void => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      close();
    };
    const onEscape = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || isImeComposing(event)) return;
      event.preventDefault();
      event.stopPropagation();
      close();
      if (opener instanceof HTMLElement) opener.focus({ preventScroll: true });
    };
    document.addEventListener("pointerdown", dismissOutside, true);
    document.addEventListener("keydown", onEscape, true);
    window.addEventListener("scroll", dismissOutside, true);
    window.addEventListener("wheel", dismissOutside, { capture: true, passive: true });
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside, true);
      document.removeEventListener("keydown", onEscape, true);
      window.removeEventListener("scroll", dismissOutside, true);
      window.removeEventListener("wheel", dismissOutside, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
    };
  }, [request, close]);

  // One click sends; the toast carries the short Undo.
  const sendTreat = async (treat: TreatKind): Promise<void> => {
    close();
    const record = await send(treat);
    if (!record) return;
    const text = t("treat.sent", { treat: t(TREAT_VISUALS[treat].labelKey), name: seat.displayName });
    pushToast({
      tone: "success",
      title: text,
      replaceKey: `treat:${record.treatId}`,
      actionLabel: t("treat.undo"),
      onClick: () => void useCoinStore.getState().undoTreat(record.treatId).catch((error: unknown) => reportError(error, seat.displayName)),
    });
  };

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "Tab") {
      close();
      return;
    }

    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(ENABLED_ITEM)];
    const index = items.findIndex((item) => item === document.activeElement);
    let next: number;
    switch (event.key) {
      case "ArrowDown": next = (index + 1) % items.length; break;
      case "ArrowUp": next = index <= 0 ? items.length - 1 : index - 1; break;
      case "Home": next = 0; break;
      case "End": next = items.length - 1; break;
      default: return;
    }
    event.preventDefault();
    items[next]?.focus();
  };

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={t("inspector.seatMenu", { name: seat.displayName })}
      className={cx("pcr-menu w-max max-w-[min(16rem,calc(100vw-16px))]", place === null && "invisible")}
      style={{ left: place?.left ?? request.x, top: place?.top ?? request.y }}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={onMenuKeyDown}
    >
      <p className="pcr-menu-title truncate" title={seat.displayName}>
        {seat.displayName}
      </p>
      {INSPECTOR_TABS.map((tab) => {
        const { icon: Icon, label } = INSPECTOR_NAVIGATION[tab];
        return (
          <button
            key={tab}
            type="button"
            role="menuitem"
            aria-current={currentTab === tab || undefined}
            className="pcr-menu-item"
            onClick={() => {
              openInspector(seat.seatId, { childId: null, tab });
              close();
            }}
          >
            <Icon size={13} aria-hidden="true" className="flex-none" />
            <span className="min-w-0 truncate">{t(label)}</span>
          </button>
        );
      })}
      <div role="separator" className="pcr-menu-separator" />
      <div role="group" aria-label={t("treat.give")} className="flex items-center justify-between gap-1 px-1.5 py-0.5">
        {TREAT_KINDS.map((treat) => {
          const short = treatShortfall(treat, balance);
          const name = t(TREAT_VISUALS[treat].labelKey);
          const hint = short > 0 ? `${name}: ${t("treat.short", { coins: short })}` : name;
          return (
            <button
              key={treat}
              type="button"
              role="menuitem"
              aria-label={hint}
              title={hint}
              disabled={short > 0 || busy !== null}
              className="pcr-menu-item grid flex-1 place-items-center px-1 py-1 disabled:opacity-45"
              onClick={() => void sendTreat(treat)}
            >
              <GuildAssetIcon name={TREAT_VISUALS[treat].icon} size={20} />
            </button>
          );
        })}
      </div>
      <div role="separator" className="pcr-menu-separator" />
      <button
        type="button"
        role="menuitem"
        className="pcr-menu-item pcr-menu-item--danger"
        disabled={!controls.interruptible}
        title={controls.interruptSupported ? undefined : t("inspector.controls.unsupported")}
        onClick={() => {
          controls.interrupt();
          close();
        }}
      >
        <OctagonX size={13} aria-hidden="true" className="flex-none" />
        <span className="min-w-0 truncate">{t("inspector.interrupt")}</span>
      </button>
    </div>,
    document.body,
  );
}
