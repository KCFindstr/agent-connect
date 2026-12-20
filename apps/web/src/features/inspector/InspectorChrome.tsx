/**
 * Inspector header with seat identity, section shortcuts, and Back-to-Lead / Stop actions. The seat controls honour
 * `capabilities` exactly like the Profile tab (`useSeatControls`).
 */
import type { SeatInstance, SeatRuntimeSnapshot, SubagentSummary } from "@acr/shared-types";
import { ArrowLeft, Copy, Download, GitFork, MoreHorizontal, OctagonX } from "lucide-react";
import type { FormEvent, ReactElement } from "react";
import { useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { childThreadKey, seatThreadKey, type ChatEntry } from "../../services";
import { findPod, useGuildStore, useUiStore, type InspectorTab } from "../../stores";
import { captureScopeOrigin, isScopeOriginActive, reportError, type ScopeOrigin } from "../../stores/guild/support";
import { INSPECTOR_TAB_KIND } from "../../stores/uiStore";
import { CharacterPortraitFrame, GuildBadge, GuildButton, GuildMenu, GuildModal, cx, pushToast, seatVisualFamily } from "../../ui";
import type { GuildMenuEntry } from "../../ui";
import { SeatModelButton } from "../agents";
import {
  ConversationExportError,
  buildExportFilename,
  downloadMarkdownFile,
  formatConversationMarkdown,
  loadFullConversationEntries,
  mergeConversationEntries,
} from "../shared/exportConversation";
import { showManualCopy, writeClipboardText } from "../shared/clipboard";
import { SEAT_LIVE_STATE_DOT, SEAT_LIVE_STATE_LABEL, seatLiveState } from "../shared/seatLiveState";
import type { WorkbenchTabKind } from "../workbench/workbenchTypes";
import { INSPECTOR_NAVIGATION } from "./inspectorNavigation";
import { useSeatControls } from "./useSeatControls";

export interface InspectorChromeProps {
  seat: SeatInstance;
  runtime: SeatRuntimeSnapshot | null;
  child: SubagentSummary | null;
}

export function InspectorChromeTitle({
  seat,
  runtime,
  child,
  onSelectTab,
}: InspectorChromeProps & { onSelectTab?: (tab: InspectorTab) => void }): ReactElement {
  const { t } = useI18n();
  const openInspector = useUiStore((state) => state.openInspector);
  const fullDetail = useGuildStore((state) => state.capabilities.runtimeDetail === "full");
  const state = seatLiveState(seat, runtime, child, fullDetail);
  const stateLabel = t(SEAT_LIVE_STATE_LABEL[state]);
  const chipTitle = child ? t("inspector.childOf", { name: seat.displayName }) : `${t(`seat.role.${seat.seatRole}`)} · ${t(`harness.${seat.harness}`)}`;

  const name = child?.nickname ?? seat.displayName;
  const profileLabel = t("inspector.openProfile", { name: seat.displayName });

  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <button
        type="button"
        className={cx(
          "group flex min-w-0 items-center gap-1.5 rounded-lg py-0.5 pe-1 text-start outline-none transition-colors",
          "hover:bg-vellum/70 focus-visible:ring-[3px] focus-visible:ring-sky/40",
        )}
        aria-label={profileLabel}
        title={profileLabel}
        onClick={() => (onSelectTab ? onSelectTab("profile") : openInspector(seat.seatId, { childId: null, tab: "profile" }))}
      >
        <CharacterPortraitFrame as="span" family={seatVisualFamily(seat)} name={name} seatRole={child ? "worker" : seat.seatRole} size={26} showCrown={false} framed={false} className="flex-none" />
        <span className="min-w-0 truncate leading-tight decoration-gold-deep/60 underline-offset-2 group-hover:underline">{name}</span>
      </button>
      <span
        role="img"
        aria-label={stateLabel}
        title={stateLabel}
        className={cx("size-2 flex-none rounded-full ring-[1.5px] ring-parchment-elevated/85", SEAT_LIVE_STATE_DOT[state])}
      />
      {child ? (
        <GuildBadge size="sm" tone="lavender" title={chipTitle} className="min-w-0 max-w-[10rem] shrink @max-md:hidden">
          <span className="min-w-0 truncate">{child.roleLabel}</span>
        </GuildBadge>
      ) : (
        <SeatModelButton
          key={seat.seatId}
          seat={seat}
          size="sm"
          tone={seat.seatRole === "lead" ? "gold" : "sky"}
          variant="soft"
          showIcon={false}
          title={chipTitle}
          className="max-w-[10rem] shrink @max-md:hidden"
        />
      )}
    </span>
  );
}

const QUICK_JUMP_TABS = ["chat", "profile", "subagents", "artifacts", "reward"] as const;

/** Icon-only section shortcuts (segmented) so the seat header always fits on one row. */
export function InspectorQuickJumps({
  seat,
  runtime,
  paneKind,
  onSelectTab,
}: Pick<InspectorChromeProps, "seat" | "runtime"> & {
  paneKind?: WorkbenchTabKind;
  onSelectTab?: (tab: InspectorTab) => void;
}): ReactElement {
  const { t } = useI18n();
  const openInspector = useUiStore((state) => state.openInspector);
  const inspectorTab = useUiStore((state) => state.inspectorTab);
  const activeKind = paneKind ?? INSPECTOR_TAB_KIND[inspectorTab];
  const subagentCount = runtime?.subagents.length ?? 0;

  return (
    <div role="group" aria-label={t("inspector.tabs")} className="flex flex-none items-center gap-px rounded-lg border border-gold/45 bg-vellum/50 p-0.5">
      {QUICK_JUMP_TABS.map((tab) => {
        const { label, icon: Icon } = INSPECTOR_NAVIGATION[tab];
        const active = activeKind === INSPECTOR_TAB_KIND[tab];
        const name =
          tab === "subagents"
            ? subagentCount > 0
              ? t("inspector.subagentsActive", { count: subagentCount })
              : t(label)
            : t(label);
        return (
          <button
            key={tab}
            type="button"
            aria-label={name}
            title={name}
            aria-current={active ? "page" : undefined}
            onClick={() => (onSelectTab ? onSelectTab(tab) : openInspector(seat.seatId, { childId: null, tab }))}
            className={cx(
              "relative inline-flex size-6.5 flex-none items-center justify-center rounded-md outline-none transition-colors",
              "focus-visible:ring-2 focus-visible:ring-sky/50",
              active
                ? "bg-parchment-elevated text-gold-deep shadow-xs ring-1 ring-gold/70"
                : "text-ink-muted hover:bg-parchment-elevated/70 hover:text-ink",
            )}
          >
            <Icon size={14} aria-hidden="true" strokeWidth={active ? 2.4 : 2} />
            {tab === "subagents" && subagentCount > 0 ? (
              <span
                aria-hidden="true"
                className="pcr-pill-sky pointer-events-none absolute -end-1 -top-1 inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-full px-[3px] text-[9px] leading-none font-extrabold ring-1 ring-parchment-elevated"
              >
                {subagentCount > 9 ? "9+" : subagentCount}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

export function InspectorQuickActions({ seat, runtime, child }: InspectorChromeProps): ReactElement {
  const { t } = useI18n();
  const selectChild = useUiStore((state) => state.selectChild);
  const openInspector = useUiStore((state) => state.openInspector);
  const controls = useSeatControls(seat, runtime, child);
  const canFork = useGuildStore((state) => state.capabilities.seatLifecycle) && !child;
  const forkSeat = useGuildStore((state) => state.forkSeat);
  const pod = useGuildStore((state) => findPod(state.snapshot, seat.projectId));
  const threadKey = child ? childThreadKey(seat.seatId, child.childId) : seatThreadKey(seat.seatId);
  const moreAnchorRef = useRef<HTMLButtonElement>(null);
  const exportInFlightRef = useRef(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [forkOpen, setForkOpen] = useState(false);
  const [forkName, setForkName] = useState("");
  const [forking, setForking] = useState(false);

  const unsupported = t("inspector.controls.unsupported");
  const backLabel = t("inspector.backToLead", { name: seat.displayName });
  const exportTitle = child ? `${seat.displayName} / ${child.nickname}` : seat.displayName;
  const exportSubtitle = pod ? `${pod.name} · ${t(`harness.${seat.harness}`)}` : t(`harness.${seat.harness}`);

  const buildFullMarkdown = async (
    action: "copy" | "export",
    targetThreadKey: string,
    title: string,
    subtitle: string,
  ): Promise<string | null> => {
    const state = useGuildStore.getState();
    let origin: ScopeOrigin | null = null;
    let fullEntries: ChatEntry[];
    try {
      if (state.capabilities.chatHistory) {
        origin = captureScopeOrigin(useGuildStore.getState);
        const scopedOrigin = origin;
        fullEntries = await loadFullConversationEntries({
          threadKey: targetThreadKey,
          fetchPage: (query) => scopedOrigin.client.getChatHistoryPage(query),
          getLiveEntries: () => useGuildStore.getState().chatByThread[targetThreadKey] ?? [],
          isScopeActive: () => isScopeOriginActive(useGuildStore.getState, scopedOrigin),
        });
      } else {
        if (state.chatCursorByThread[targetThreadKey] != null) {
          throw new ConversationExportError("history_unavailable");
        }
        fullEntries = mergeConversationEntries([], state.chatByThread[targetThreadKey] ?? []);
      }
    } catch (error) {
      const failTitle = t(action === "copy" ? "chat.menu.copyFailed" : "chat.menu.exportFailed");
      if (error instanceof ConversationExportError) {
        if (error.code === "scope_changed") {
          pushToast({ tone: "warning", title: failTitle, message: t("chat.menu.exportScopeChanged") });
          return null;
        }
        pushToast({ tone: "danger", title: failTitle, message: t("chat.menu.exportIncomplete") });
        return null;
      }
      if (origin && !isScopeOriginActive(useGuildStore.getState, origin)) {
        pushToast({ tone: "warning", title: failTitle, message: t("chat.menu.exportScopeChanged") });
        return null;
      }
      reportError(error);
      return null;
    }
    const visible = fullEntries.filter((entry) => entry.kind !== "status");
    if (visible.length === 0) {
      pushToast({ tone: "info", title: t("chat.menu.emptyExport") });
      return null;
    }
    return formatConversationMarkdown({ title, subtitle, entries: visible });
  };

  const handleExportMarkdown = async (): Promise<void> => {
    setMenuOpen(false);
    if (exportInFlightRef.current) return;
    exportInFlightRef.current = true;
    setExporting(true);
    const targetThreadKey = threadKey;
    const title = exportTitle;
    const subtitle = exportSubtitle;
    try {
      const md = await buildFullMarkdown("export", targetThreadKey, title, subtitle);
      if (!md) return;
      downloadMarkdownFile(buildExportFilename(title), md);
      pushToast({ tone: "success", title: t("chat.menu.exported") });
    } finally {
      exportInFlightRef.current = false;
      setExporting(false);
    }
  };

  const handleCopyMarkdown = async (): Promise<void> => {
    setMenuOpen(false);
    if (exportInFlightRef.current) return;
    exportInFlightRef.current = true;
    setExporting(true);
    const targetThreadKey = threadKey;
    const title = exportTitle;
    const subtitle = exportSubtitle;
    try {
      const md = await buildFullMarkdown("copy", targetThreadKey, title, subtitle);
      if (!md) return;
      try {
        await writeClipboardText(md);
        pushToast({ tone: "success", title: t("chat.menu.copied") });
      } catch {
        showManualCopy(md);
      }
    } finally {
      exportInFlightRef.current = false;
      setExporting(false);
    }
  };

  const openForkModal = (): void => {
    setMenuOpen(false);
    setForkName(t("chat.fork.namePlaceholder", { name: seat.displayName }));
    setForkOpen(true);
  };

  const handleConfirmFork = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (forking) return;
    setForking(true);
    try {
      const created = await forkSeat(seat.seatId, forkName.trim() || undefined);
      if (created) {
        setForkOpen(false);
        openInspector(created.seatId, { childId: null, tab: "chat" });
      }
    } finally {
      setForking(false);
    }
  };

  return (
    <div role="group" aria-label={t("inspector.controls")} className="flex flex-none items-center gap-1">
      {child ? (
        <GuildButton size="xs" variant="ghost" iconOnly aria-label={backLabel} title={backLabel} onClick={() => selectChild(null, seat.seatId)}>
          <ArrowLeft />
        </GuildButton>
      ) : null}
      <GuildButton
        ref={moreAnchorRef}
        size="xs"
        variant="ghost"
        iconOnly
        aria-label={t("chat.menu.more")}
        title={t("chat.menu.more")}
        aria-expanded={menuOpen}
        aria-haspopup="menu"
        onClick={() => setMenuOpen((v) => !v)}
      >
        <MoreHorizontal />
      </GuildButton>
      {(!child || controls.interruptible) && <GuildButton
        size="xs"
        variant="rose"
        iconOnly
        aria-label={t("inspector.interrupt")}
        title={controls.interruptSupported ? t("inspector.interrupt") : unsupported}
        disabled={!controls.interruptible}
        onClick={controls.interrupt}
      >
        <OctagonX />
      </GuildButton>}
      <GuildMenu
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        anchorRef={moreAnchorRef}
        align="end"
        label={t("chat.menu.more")}
        items={[
          {
            id: "export-md",
            label: t("chat.menu.exportMarkdown"),
            icon: <Download size={13} className="text-oak" />,
            disabled: exporting,
            onSelect: () => void handleExportMarkdown(),
          },
          {
            id: "copy-md",
            label: t("chat.menu.copyMarkdown"),
            icon: <Copy size={13} className="text-oak" />,
            disabled: exporting,
            onSelect: () => void handleCopyMarkdown(),
          },
          ...(canFork
            ? ([
                { kind: "separator", id: "sep-fork" },
                {
                  id: "fork-agent",
                  label: t("chat.menu.forkAgent"),
                  icon: <GitFork size={13} className="text-sky-deep" />,
                  onSelect: openForkModal,
                },
              ] satisfies GuildMenuEntry[])
            : []),
        ]}
      />
      <GuildModal
        open={forkOpen}
        onClose={() => { if (!forking) setForkOpen(false); }}
        size="sm"
        tone="sky"
        title={t("chat.fork.title")}
        footer={
          <div className="flex justify-end gap-2">
            <GuildButton size="sm" variant="ghost" disabled={forking} onClick={() => setForkOpen(false)}>
              {t("chat.fork.cancel")}
            </GuildButton>
            <GuildButton size="sm" variant="gold" disabled={forking} onClick={(e) => void handleConfirmFork(e)}>
              {forking ? t("chat.fork.forking") : t("chat.fork.confirm")}
            </GuildButton>
          </div>
        }
      >
        <form onSubmit={(e) => void handleConfirmFork(e)} className="flex flex-col gap-3">
          <p className="text-[13px] leading-relaxed text-ink-soft">
            {t("chat.fork.description", { name: seat.displayName, project: pod?.name ?? seat.projectId })}
          </p>
          <label className="flex flex-col gap-1">
            <span className="text-[12px] font-bold text-ink">{t("chat.fork.nameLabel")}</span>
            <input
              type="text"
              value={forkName}
              disabled={forking}
              onChange={(e) => setForkName(e.target.value)}
              placeholder={t("chat.fork.namePlaceholder", { name: seat.displayName })}
              className="rounded-xl border-2 border-gold/60 bg-parchment px-3 py-1.5 text-[13px] text-ink placeholder:text-ink-muted focus:border-sky focus:outline-none"
            />
          </label>
        </form>
      </GuildModal>
    </div>
  );
}
