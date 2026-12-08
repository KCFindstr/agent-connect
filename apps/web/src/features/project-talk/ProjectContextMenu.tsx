import type { ProjectPod } from "@acr/shared-types";
import { ClipboardList, GitCompareArrows, MessageSquare, Settings } from "lucide-react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement } from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { isImeComposing, useFocusScopeStore, useRegisterFocusScope } from "../../hooks";
import { useI18n } from "../../i18n";
import { usePod, useUiStore, type UiState } from "../../stores";
import { cx } from "../../ui";

const MARGIN_PX = 8;
const ENABLED_ITEM = "[role='menuitem']:not(:disabled)";
type ProjectContextRequest = NonNullable<UiState["projectContextMenu"]>;

export function ProjectContextMenu(): ReactElement | null {
  const request = useUiStore((state) => state.projectContextMenu);
  const pod = usePod(request?.projectId ?? null);

  useEffect(() => {
    if (request && !pod) useUiStore.getState().closeProjectContextMenu();
  }, [request, pod]);

  return request && pod ? <ProjectContextMenuBody request={request} pod={pod} /> : null;
}

function ProjectContextMenuBody({ request, pod }: { request: ProjectContextRequest; pod: ProjectPod }): ReactElement {
  const { t } = useI18n();
  const close = useUiStore((state) => state.closeProjectContextMenu);
  const openProjectTalk = useUiStore((state) => state.openProjectTalk);
  const openProjectShowcase = useUiStore((state) => state.openProjectShowcase);
  const openWhiteboard = useUiStore((state) => state.openWhiteboard);
  const openWorkbenchTab = useUiStore((state) => state.openWorkbenchTab);
  const menuRef = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  const modalOpen = useFocusScopeStore((state) => state.stack.some((entry) => entry.scope === "modal"));
  useRegisterFocusScope("composer", true);

  useEffect(() => {
    if (modalOpen) close();
  }, [modalOpen, close]);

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
      aria-label={t("project.contextMenu", { name: pod.name })}
      className={cx("pcr-menu w-max max-w-[min(16rem,calc(100vw-16px))]", place === null && "invisible")}
      style={{ left: place?.left ?? request.x, top: place?.top ?? request.y }}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={onMenuKeyDown}
    >
      <p className="pcr-menu-title truncate" title={pod.name}>
        {pod.name}
      </p>
      <button
        type="button"
        role="menuitem"
        className="pcr-menu-item"
        onClick={() => {
          openProjectTalk(pod.id);
          close();
        }}
      >
        <MessageSquare size={13} aria-hidden="true" className="flex-none" />
        <span className="min-w-0 truncate">{t("projectTalk.title")}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="pcr-menu-item"
        onClick={() => {
          openWorkbenchTab({ kind: "project_changes", projectId: pod.id, title: pod.id }, { preview: false });
          close();
        }}
      >
        <GitCompareArrows size={13} aria-hidden="true" className="flex-none" />
        <span className="min-w-0 truncate">{t("workbench.rail.changes")}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="pcr-menu-item"
        onClick={() => {
          openWhiteboard(pod.id);
          close();
        }}
      >
        <ClipboardList size={13} aria-hidden="true" className="flex-none" />
        <span className="min-w-0 truncate">{t("whiteboard.title")}</span>
      </button>
      <div role="separator" className="pcr-menu-separator" />
      <button
        type="button"
        role="menuitem"
        className="pcr-menu-item"
        onClick={() => {
          openProjectShowcase(pod.id);
          close();
        }}
      >
        <Settings size={13} aria-hidden="true" className="flex-none" />
        <span className="min-w-0 truncate">{t("projectTalk.openSettings")}</span>
      </button>
    </div>,
    document.body,
  );
}
