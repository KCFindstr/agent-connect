/**
 * Floating Build Mode toolbar: categorized catalog (All / Stations / Lounge & Decor / Carpets /
 * Floors / Walls), Rotate (R, with live axial facing badge) / Undo (Ctrl+Z) / Redo (Ctrl+Y), Layouts
 * popover (3 curated Room Presets + Layout JSON Export/Import), Remove / send-to-storage for a
 * picked-up object, Creative Mode, Project Storage, and Done Building. Only mounted while
 * `uiStore.buildModeEnabled`. Every edit control gates on both `capabilities.buildEdit` and
 * `campusReady`. The Layouts popover floats 12px ABOVE the whole dock (never over its category
 * tabs or thumbnails), horizontally aligned to the Layouts button and clamped inside the dock.
 */
import {
  Archive,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Ban,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  Expand,
  Focus,
  Gamepad2,
  LayoutGrid,
  LockKeyhole,
  Maximize2,
  Minimize2,
  Package,
  Redo2,
  RotateCw,
  Sofa,
  Sparkles,
  Trash2,
  Undo2,
  Upload,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ChangeEvent, ReactElement } from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { furnitureActionFor } from "../../campus/functionalFurniture";
import { rotateBuildDraft } from "../../campus/furnitureGeometry";
import { useI18n } from "../../i18n";
import { isLastProjectAnchor } from "../../services";
import { useGuildCoins, useGuildStore, useUiStore } from "../../stores";
import type { GuildTheme } from "../../ui";
import { CountBubble, GuildAssetIcon, GuildBadge, GuildButton, GuildPanel, GuildToggle, GuildTooltip, cx, packIdForTheme, pushToast, useImageFallback } from "../../ui";
import type { BuildCatalogCategory, BuildCatalogItem } from "./buildCatalog";
import {
  BUILD_CATALOG_CATEGORIES,
  catalogItemFor,
  catalogLabelKey,
  catalogItemsForCategory,
  catalogThumbnailUrl,
} from "./buildCatalog";
import {
  MAX_IMPORT_BYTES,
  downloadLayoutJson,
  parseLayoutImportText,
  tryExportLayoutSnapshot,
} from "./layoutTransfer";
import { getDesktopCampusLayoutContext, isDesktopCampusReady } from "./campusReadiness";
import { facingLabelKey, facingNameKey } from "./projectFounding";
import type { RoomPresetId } from "./roomPresets";
import { ROOM_PRESETS, collectProtectedStationCells, planRoomPreset } from "./roomPresets";
import type { ExpandDirection, ExpandStep } from "./roomExpand";
import { EXPAND_STEPS, computeRoomSummary, planRoomExpansion, planRoomShrink } from "./roomExpand";
import { useBuildHotkeys } from "./useBuildHotkeys";

/** Gap between the dock's top edge and the floating Layouts popover. */
const LAYOUTS_MENU_GAP_PX = 12;

/** Per-preset glyph + jewel tone so each Room Preset reads at a glance in every theme. */
const PRESET_ICON: Readonly<Record<RoomPresetId, { icon: LucideIcon; toneClass: string }>> = {
  cozy_studio: { icon: Sofa, toneClass: "pcr-tone-gold" },
  focus_atelier: { icon: Focus, toneClass: "pcr-tone-sky" },
  arcade_cafe: { icon: Gamepad2, toneClass: "pcr-tone-lavender" },
};

function CatalogThumbnail({ item, theme }: { item: BuildCatalogItem; theme: GuildTheme }): ReactElement {
  const src = catalogThumbnailUrl(item, theme);
  const { failed, onError } = useImageFallback(src);

  if (failed) {
    return (
      <span
        aria-hidden="true"
        className="grid size-10 place-items-center rounded-xl border border-gold/40 bg-vellum text-ink-soft"
      >
        <Package size={20} strokeWidth={2.2} />
      </span>
    );
  }

  return (
    <img
      src={src}
      alt=""
      draggable={false}
      decoding="async"
      onError={onError}
      className="size-11 object-contain"
    />
  );
}

function CatalogButton({
  item,
  theme,
  selected,
  locked,
  disabled = false,
  onPick,
}: {
  item: BuildCatalogItem;
  theme: GuildTheme;
  selected: boolean;
  locked: boolean;
  disabled?: boolean;
  onPick: () => void;
}): ReactElement {
  const { t } = useI18n();
  const name = t(catalogLabelKey(item, packIdForTheme(theme)));
  const action = furnitureActionFor(item.assetId);
  const label = action ? `${name} · ${t(`campus.furnitureAction.${action}`)}` : name;
  const lockedHint = t("build.lockedHint", { coins: item.unlockCoins });
  const isDisabled = locked || disabled;

  return (
    <GuildTooltip content={locked ? lockedHint : label} side="top">
      <button
        type="button"
        aria-pressed={selected}
        aria-label={locked ? `${label}: ${lockedHint}` : label}
        disabled={isDisabled}
        onClick={onPick}
        className={cx(
          "pcr-catalog-tile relative grid size-13 flex-none place-items-center p-1",
          isDisabled && "cursor-not-allowed opacity-55 grayscale",
        )}
      >
        <CatalogThumbnail key={`${item.assetId}:${theme}`} item={item} theme={theme} />
        {locked ? (
          <span className="absolute -top-1.5 -right-1.5 inline-flex items-center gap-0.5 rounded-full border-2 border-parchment-elevated bg-oak px-1 py-0.5 text-[10px] font-extrabold text-white">
            <LockKeyhole size={10} strokeWidth={3} aria-hidden="true" />
            {item.unlockCoins}
          </span>
        ) : null}
      </button>
    </GuildTooltip>
  );
}

export interface BuildModeDockProps {
  /** True only while the owning desktop campus renderer is `"ready"` (gates layout mutations during context loss). */
  campusReady?: boolean;
}

export function BuildModeDock({ campusReady = true }: BuildModeDockProps): ReactElement {
  const { t } = useI18n();
  const coins = useGuildCoins();
  const guildTheme = useUiStore((state) => state.guildTheme);
  const draft = useUiStore((state) => state.buildDraft);
  const creative = useUiStore((state) => state.creativeModeUnlocked);
  const snapshot = useGuildStore((state) => state.snapshot);
  const canUndo = useGuildStore((state) => state.buildHistory.length > 0);
  const canRedo = useGuildStore((state) => state.redoStack.length > 0);
  const orphanCount = useGuildStore((state) => state.orphanedProjects.length);
  const editable = useGuildStore((state) => state.capabilities.buildEdit);
  const canMutate = editable && campusReady;
  useBuildHotkeys(canMutate);

  const [category, setCategory] = useState<BuildCatalogCategory>("all");
  const [layoutsOpen, setLayoutsOpen] = useState(false);
  const [expandOpen, setExpandOpen] = useState(false);
  const [expandStep, setExpandStep] = useState<ExpandStep>(4);
  const [shrinking, setShrinking] = useState(false);
  const [busyLayout, setBusyLayout] = useState(false);
  const [layoutsLeftPx, setLayoutsLeftPx] = useState(0);
  const [expandLeftPx, setExpandLeftPx] = useState(0);
  const layoutsWrapRef = useRef<HTMLDivElement>(null);
  const layoutsTriggerRef = useRef<HTMLButtonElement>(null);
  const layoutsMenuRef = useRef<HTMLDivElement>(null);
  const expandWrapRef = useRef<HTMLDivElement>(null);
  const expandTriggerRef = useRef<HTMLButtonElement>(null);
  const expandMenuRef = useRef<HTMLDivElement>(null);
  const importInputRef = useRef<HTMLInputElement>(null);
  const campusReadyRef = useRef(campusReady);
  campusReadyRef.current = campusReady;
  const mountedRef = useRef(true);

  useEffect(() => {
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!canMutate) {
      setLayoutsOpen(false);
      setExpandOpen(false);
    }
  }, [canMutate]);

  // Anchor the popover above the whole dock: vertical offset is pure CSS (`bottom: calc(100% + gap)`
  // against the dock body), while the horizontal offset tracks the Layouts button and is clamped so
  // the menu never spills past either dock edge. Runs before paint, so the menu never flashes.
  useLayoutEffect(() => {
    if (!layoutsOpen) return undefined;
    const place = (): void => {
      const menu = layoutsMenuRef.current;
      const trigger = layoutsTriggerRef.current;
      const host = menu?.offsetParent;
      if (!menu || !trigger || !(host instanceof HTMLElement)) return;
      const hostRect = host.getBoundingClientRect();
      const triggerRect = trigger.getBoundingClientRect();
      const maxLeft = Math.max(0, hostRect.width - menu.offsetWidth);
      const desired = triggerRect.left - hostRect.left;
      setLayoutsLeftPx(Math.round(Math.min(Math.max(desired, 0), maxLeft)));
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [layoutsOpen]);

  useEffect(() => {
    if (!layoutsOpen) return undefined;
    const firstFocusable = layoutsMenuRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)");
    firstFocusable?.focus();
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (target && layoutsWrapRef.current && !layoutsWrapRef.current.contains(target)) {
        setLayoutsOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setLayoutsOpen(false);
        layoutsTriggerRef.current?.focus();
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [layoutsOpen]);

  useLayoutEffect(() => {
    if (!expandOpen) return undefined;
    const place = (): void => {
      const menu = expandMenuRef.current;
      const trigger = expandTriggerRef.current;
      const host = menu?.offsetParent;
      if (!menu || !trigger || !(host instanceof HTMLElement)) return;
      const hostRect = host.getBoundingClientRect();
      const triggerRect = trigger.getBoundingClientRect();
      const maxLeft = Math.max(0, hostRect.width - menu.offsetWidth);
      const desired = triggerRect.left - hostRect.left;
      setExpandLeftPx(Math.round(Math.min(Math.max(desired, 0), maxLeft)));
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [expandOpen]);

  useEffect(() => {
    if (!expandOpen) return undefined;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (target && expandWrapRef.current && !expandWrapRef.current.contains(target)) {
        setExpandOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setExpandOpen(false);
        expandTriggerRef.current?.focus();
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [expandOpen]);

  const roomSummary = computeRoomSummary(snapshot?.tiles ?? []);

  const shrinkRoom = async (direction: ExpandDirection): Promise<void> => {
    if (!canMutate || !guild().snapshot || busyLayout) return;
    setBusyLayout(true);
    try {
      const planned: { value: ReturnType<typeof planRoomShrink> | null } = { value: null };
      const result = await guild().applyPlannedBuildChunks((liveSnapshot) => {
        const { manualFloorPoints, furnitureManifest } = getDesktopCampusLayoutContext();
        const protectedCells = collectProtectedStationCells(liveSnapshot, manualFloorPoints, furnitureManifest);
        const nextPlan = planRoomShrink(liveSnapshot.tiles, liveSnapshot.objects, direction, expandStep, protectedCells);
        planned.value = nextPlan;
        return nextPlan.ok ? { label: t("build.shrink.batchLabel", { step: expandStep }), chunks: nextPlan.chunks } : null;
      });
      const plan = planned.value;
      if (!plan) return;
      if (!plan.ok) {
        pushToast({ tone: "warning", title: t(plan.errorKey) });
        return;
      }
      if (result.stopped) {
        pushToast({ tone: "warning", title: t("build.shrink.stopped") });
      }
    } finally {
      setBusyLayout(false);
    }
  };

  const resizeRoom = (direction: ExpandDirection): void => void (shrinking ? shrinkRoom(direction) : expandRoom(direction));

  const expandRoom = async (direction: ExpandDirection): Promise<void> => {
    if (!canMutate || !guild().snapshot || busyLayout) return;
    setBusyLayout(true);
    try {
      const label = t("build.expand.batchLabel", { step: expandStep });
      const planned: { value: ReturnType<typeof planRoomExpansion> | null } = { value: null };
      const result = await guild().applyPlannedBuildChunks((liveSnapshot) => {
        const nextPlan = planRoomExpansion(liveSnapshot.tiles, direction, expandStep);
        planned.value = nextPlan;
        if (!nextPlan.ok) return null;
        return { label, chunks: nextPlan.chunks };
      });
      const plan = planned.value;
      if (!plan) return;
      if (!plan.ok) {
        pushToast({ tone: "warning", title: t(plan.errorKey) });
        return;
      }
      const committedTiles = plan.chunks
        .slice(0, result.committedChunks)
        .reduce((sum, chunk) => sum + chunk.length, 0);
      if (result.stopped) {
        pushToast({
          tone: "warning",
          title: t("build.expand.stopped"),
          message: t("build.expand.committed", { tiles: committedTiles, chunks: result.committedChunks }),
        });
      }
    } finally {
      setBusyLayout(false);
    }
  };

  const ui = useUiStore.getState;
  const guild = useGuildStore.getState;
  const visibleItems = catalogItemsForCategory(category);
  const moving = draft?.movingObjectId ? (snapshot?.objects.find((object) => object.id === draft.movingObjectId) ?? null) : null;
  const movingItem = moving && catalogItemFor(moving.assetId);
  const movingLabel = moving
    ? t(movingItem ? catalogLabelKey(movingItem, packIdForTheme(guildTheme)) : `campus.station.${moving.kind}`)
    : null;
  const sendsToStorage = moving !== null && snapshot !== null && isLastProjectAnchor(snapshot.objects, moving);
  const isWallBrush = draft?.mode === "wall";
  const isTileBrush = draft?.mode === "tile" || isWallBrush;
  const isCarpet = !isTileBrush && draft?.stationKind === "rug_pod";

  const pick = (item: BuildCatalogItem): void => {
    if (!canMutate) return;
    const selected = draft?.assetId === item.assetId && !draft.movingObjectId && (draft.mode ?? "object") === item.mode;
    ui().setBuildDraft(
      selected
        ? null
        : {
            assetId: item.assetId,
            stationKind: item.stationKind,
            rot: item.mode === "object" ? (draft?.rot ?? 0) : 0,
            movingObjectId: null,
            mode: item.mode,
          },
    );
  };

  const rotate = (): void => {
    if (!canMutate || !draft || isTileBrush) return;
    ui().setBuildDraft(rotateBuildDraft(draft));
  };

  const undo = (): void => {
    if (!canMutate || !canUndo) return;
    void guild().undoBuild();
  };

  const redo = (): void => {
    if (!canMutate || !canRedo) return;
    void guild().redoBuild();
  };

  const remove = (): void => {
    if (!canMutate || !moving) return;
    void guild().orphanDesk(moving.id).then(() => ui().setBuildDraft(null));
  };

  const setCreative = (enabled: boolean): void => {
    if (!canMutate) return;
    ui().setCreativeModeUnlocked(enabled);
    void guild().updateSettings({ creativeUnlockAll: enabled });
  };

  const restoreLayoutsTriggerFocus = (): void => {
    const btn = layoutsTriggerRef.current;
    if (btn && !btn.disabled) {
      btn.focus();
      return;
    }
    window.requestAnimationFrame(() => {
      const nextBtn = layoutsTriggerRef.current;
      if (nextBtn && !nextBtn.disabled) nextBtn.focus();
    });
  };

  const applyPreset = async (presetId: RoomPresetId, title: string): Promise<void> => {
    if (!canMutate || !guild().snapshot || busyLayout) return;
    setBusyLayout(true);
    setLayoutsOpen(false);
    restoreLayoutsTriggerFocus();
    try {
      const planned: { value: ReturnType<typeof planRoomPreset> | null } = { value: null };
      const result = await guild().applyPlannedBuildChunks((liveSnapshot) => {
        const { manualFloorPoints, furnitureManifest } = getDesktopCampusLayoutContext();
        const nextPlan = planRoomPreset(presetId, liveSnapshot, title, undefined, manualFloorPoints, furnitureManifest);
        planned.value = nextPlan;
        if (nextPlan.exceedsBatchLimit) return null;
        if (nextPlan.edits.length === 0) return { label: nextPlan.label, chunks: [] };
        return { label: nextPlan.label, chunks: [nextPlan.edits] };
      });
      const plan = planned.value;
      if (!plan) return;
      if (plan.exceedsBatchLimit) {
        pushToast({ tone: "danger", title: t("build.layout.importFailed"), message: t("build.layout.importTooLarge") });
        return;
      }
      if (plan.edits.length === 0) {
        if (plan.skippedDecorCount > 0) {
          pushToast({
            tone: "warning",
            title: t("build.layout.presetApplied", { name: title }),
            message: t("build.layout.skippedCollision", { count: plan.skippedDecorCount }),
          });
        }
        return;
      }
      if (result.stopped === null && result.committedChunks === result.totalChunks && result.committedChunks > 0) {
        ui().setBuildDraft(null);
        if (plan.skippedDecorCount > 0) {
          pushToast({
            tone: "warning",
            title: t("build.layout.presetApplied", { name: title }),
            message: t("build.layout.skippedCollision", { count: plan.skippedDecorCount }),
          });
        }
      }
    } finally {
      setBusyLayout(false);
    }
  };

  const handleExport = (): void => {
    const live = guild().snapshot;
    if (!canMutate || !live || busyLayout) return;
    const exported = tryExportLayoutSnapshot(live);
    setLayoutsOpen(false);
    restoreLayoutsTriggerFocus();
    if (!exported.ok) {
      pushToast({ tone: "danger", title: t("build.layout.importFailed"), message: t(exported.errorKey) });
      return;
    }
    downloadLayoutJson(exported.layout);
    pushToast({
      tone: "success",
      title: t("build.layout.exported"),
      message: t("build.layout.exportedDetail", {
        tiles: exported.layout.tiles.length,
        decor: exported.layout.decor.length,
      }),
    });
  };

  const triggerImport = (): void => {
    if (!canMutate || !snapshot || busyLayout) return;
    setLayoutsOpen(false);
    restoreLayoutsTriggerFocus();
    importInputRef.current?.click();
  };

  const handleImportFile = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const input = event.target;
    const file = input.files?.[0];
    input.value = "";
    if (!file || !canMutate) return;
    if (!guild().snapshot) return;
    if (file.size > MAX_IMPORT_BYTES) {
      pushToast({ tone: "danger", title: t("build.layout.importFailed"), message: t("build.layout.importTooLarge") });
      return;
    }
    setBusyLayout(true);
    try {
      const text = await file.text();
      if (!mountedRef.current) return;
      const liveReady = campusReadyRef.current && isDesktopCampusReady();
      if (!liveReady || !ui().buildModeEnabled || !guild().capabilities.buildEdit || !guild().snapshot) {
        pushToast({ tone: "warning", title: t("build.layout.importFailed"), message: t("build.unavailable") });
        return;
      }
      const { manualFloorPoints, furnitureManifest } = getDesktopCampusLayoutContext();
      let validationErrorKey: Parameters<typeof t>[0] | null = null;
      let skippedDecorCount = 0;
      const result = await guild().applyPlannedBuildChunks((liveSnapshot) => {
        const validated = parseLayoutImportText(
          text,
          liveSnapshot,
          t("build.layout.importBatchLabel"),
          undefined,
          manualFloorPoints,
          furnitureManifest,
        );
        if (!validated.ok) {
          validationErrorKey = validated.errorKey;
          return null;
        }
        skippedDecorCount = validated.plan.skippedDecorCount;
        return { label: validated.plan.label, chunks: validated.plan.chunks };
      });
      if (!mountedRef.current || result.stopped === "scope_changed") return;
      if (validationErrorKey !== null) {
        pushToast({ tone: "danger", title: t("build.layout.importFailed"), message: t(validationErrorKey) });
        return;
      }
      if (result.totalChunks === 0 && result.stopped === null) {
        if (skippedDecorCount > 0) {
          pushToast({
            tone: "warning",
            title: t("build.layout.imported"),
            message: t("build.layout.skippedCollision", { count: skippedDecorCount }),
          });
        }
        return;
      }
      if (result.stopped) {
        pushToast({
          tone: "warning",
          title: t("build.layout.importFailed"),
          message: t("build.layout.importPartial", { committed: result.committedChunks, total: result.totalChunks }),
        });
      } else {
        ui().setBuildDraft(null);
        if (skippedDecorCount > 0) {
          pushToast({
            tone: "warning",
            title: t("build.layout.imported"),
            message: t("build.layout.skippedCollision", { count: skippedDecorCount }),
          });
        }
      }
    } catch {
      if (mountedRef.current) {
        pushToast({ tone: "danger", title: t("build.layout.importFailed"), message: t("build.layout.importInvalid") });
      }
    } finally {
      if (mountedRef.current) setBusyLayout(false);
    }
  };

  const hintText = moving
    ? isCarpet
      ? t("build.carpetMovingHint")
      : t("build.movingHint", { item: movingLabel ?? "" })
    : isTileBrush
      ? t(isWallBrush ? "build.wallHint" : "build.tileHint")
      : isCarpet
        ? t("build.carpetHint")
        : draft
          ? t("build.hint")
          : t("build.idleHint");

  return (
    <GuildPanel
      as="div"
      variant="glass"
      padding="none"
      flourishes={false}
      role="toolbar"
      aria-label={t("build.title")}
      className="pointer-events-auto min-w-0 max-w-full overflow-visible shadow-xl"
      bodyClassName="flex min-w-0 flex-col gap-1 px-2.5 py-1.5"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <GuildAssetIcon name="build" size={20} />
        <span className="pcr-display text-[13px] text-ink">{t("build.title")}</span>
        <div
          role="tablist"
          aria-label={t("build.categories")}
          className="pcr-tabs pcr-tabs--dense pcr-build-cats pcr-tone-gold"
        >
          {BUILD_CATALOG_CATEGORIES.map((tab) => {
            const active = category === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                disabled={!campusReady}
                onClick={() => setCategory(tab.id)}
                className="pcr-tab"
              >
                {t(tab.labelKey)}
              </button>
            );
          })}
        </div>
        <span className="hidden min-w-0 flex-1 truncate text-[11px] text-ink-muted xl:inline">
          {hintText}
        </span>
        <span className="ms-auto inline-flex items-center gap-1 text-[12px] font-extrabold text-ink-soft">
          <GuildAssetIcon name="coin" size={16} />
          <span className="pcr-tabular">{coins}</span>
        </span>
      </div>
      {draft ? (
        <p className="truncate px-0.5 text-[11px] text-ink-muted xl:hidden">
          {hintText}
        </p>
      ) : null}
      {editable ? null : (
        <p role="note" className="flex items-center gap-1.5 rounded-xl border-2 border-dashed border-rose/75 bg-rose/12 px-2.5 py-1 text-[12px] font-bold text-ink">
          <span className="inline-flex size-4.5 flex-none items-center justify-center rounded-full bg-rose/25 text-ink" aria-hidden="true">
            <Ban size={12} strokeWidth={2.5} />
          </span>
          {t("build.unavailable")}
        </p>
      )}
      <div role="group" aria-label={t("build.catalog")} className="pcr-no-scrollbar flex min-w-0 flex-none gap-1.5 overflow-x-auto px-0.5 py-1">
        {visibleItems.map((item) => (
          <CatalogButton
            key={item.assetId}
            item={item}
            theme={guildTheme}
            selected={draft?.assetId === item.assetId && !draft.movingObjectId && (draft.mode ?? "object") === item.mode}
            locked={!editable || (!creative && coins < item.unlockCoins)}
            disabled={!campusReady}
            onPick={() => pick(item)}
          />
        ))}
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-1">
        <GuildButton
          size="xs"
          variant="ghost"
          leadingIcon={<RotateCw />}
          disabled={!draft || isTileBrush || !canMutate}
          onClick={rotate}
          aria-keyshortcuts="R"
          aria-label={draft && !isTileBrush ? t("build.rotate.aria", { facing: t(facingNameKey(draft.rot)) }) : undefined}
        >
          {t("build.rotate")}
          {draft && !isTileBrush ? (
            <GuildBadge size="sm" tone="sky" variant="solid" aria-hidden="true" className="min-w-[2.1rem] justify-center font-mono">
              {t(facingLabelKey(draft.rot))}
            </GuildBadge>
          ) : null}
          <kbd className="font-mono text-[10px] opacity-70">R</kbd>
        </GuildButton>
        <GuildButton size="xs" variant="ghost" iconOnly aria-label={`${t("build.undo")} (Ctrl+Z)`} aria-keyshortcuts="Control+Z" disabled={!canUndo || !canMutate} onClick={undo}>
          <Undo2 />
        </GuildButton>
        <GuildButton size="xs" variant="ghost" iconOnly aria-label={`${t("build.redo")} (Ctrl+Y)`} aria-keyshortcuts="Control+Y" disabled={!canRedo || !canMutate} onClick={redo}>
          <Redo2 />
        </GuildButton>
        {moving ? (
          <GuildButton size="xs" variant="rose" leadingIcon={sendsToStorage ? <Archive /> : <Trash2 />} disabled={!canMutate} onClick={remove}>
            {sendsToStorage ? t("build.sendToStorage") : t("build.remove")}
          </GuildButton>
        ) : null}
        {/* Deliberately NOT `relative`: the popover anchors to the dock body so it floats above the whole dock. */}
        <div ref={layoutsWrapRef}>
          <GuildButton
            ref={layoutsTriggerRef}
            size="xs"
            variant="ghost"
            leadingIcon={<LayoutGrid />}
            trailingIcon={<ChevronDown size={13} className={cx("transition-transform duration-200", layoutsOpen && "rotate-180")} />}
            disabled={!canMutate || !snapshot}
            aria-disabled={busyLayout || undefined}
            aria-haspopup="dialog"
            aria-expanded={layoutsOpen}
            aria-controls={layoutsOpen ? "build-layouts-popover" : undefined}
            className={cx(busyLayout && "cursor-wait opacity-65")}
            onClick={() => {
              if (busyLayout) return;
              setExpandOpen(false);
              setLayoutsOpen((open) => !open);
            }}
          >
            {t("build.layouts")}
          </GuildButton>
          {layoutsOpen && canMutate && snapshot ? (
            <div
              id="build-layouts-popover"
              ref={layoutsMenuRef}
              role="dialog"
              aria-label={t("build.layouts")}
              className="pcr-layouts-menu absolute z-50 w-80 max-w-[calc(100vw_-_1.5rem)]"
              style={{ left: layoutsLeftPx, bottom: `calc(100% + ${LAYOUTS_MENU_GAP_PX}px)` }}
            >
              <div className="pcr-layouts-menu-head">
                <span className="pcr-layouts-menu-glyph" aria-hidden="true">
                  <LayoutGrid size={13} strokeWidth={2.4} />
                </span>
                <span className="pcr-layouts-menu-title">{t("build.layout.presetsTitle")}</span>
              </div>
              <div className="flex flex-col gap-1">
                {ROOM_PRESETS.map((preset) => {
                  const title = t(preset.titleKey);
                  const meta = PRESET_ICON[preset.id];
                  const PresetIcon = meta.icon;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      disabled={!canMutate || busyLayout}
                      onClick={() => void applyPreset(preset.id, title)}
                      className="pcr-layouts-item group"
                    >
                      <span className={cx("pcr-layouts-item-icon", meta.toneClass)} aria-hidden="true">
                        <PresetIcon size={17} strokeWidth={2.2} />
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="pcr-display text-[12.5px] leading-tight text-ink">{title}</span>
                        <span className="text-[11px] leading-snug text-ink-muted">{t(preset.subtitleKey)}</span>
                      </span>
                      <ChevronRight size={15} strokeWidth={2.4} aria-hidden="true" className="pcr-layouts-item-chevron" />
                    </button>
                  );
                })}
              </div>
              <div className="pcr-layouts-menu-sep" aria-hidden="true" />
              <div className="pcr-layouts-menu-foot">
                <GuildButton
                  size="sm"
                  variant="ghost"
                  leadingIcon={<Download />}
                  disabled={!canMutate || busyLayout}
                  onClick={handleExport}
                  className="flex-1 justify-center"
                >
                  {t("build.layout.export")}
                </GuildButton>
                <GuildButton
                  size="sm"
                  variant="ghost"
                  leadingIcon={<Upload />}
                  disabled={!canMutate || busyLayout}
                  onClick={triggerImport}
                  className="flex-1 justify-center"
                >
                  {t("build.layout.import")}
                </GuildButton>
              </div>
            </div>
          ) : null}
          <input
            ref={importInputRef}
            type="file"
            accept="application/json,.json"
            tabIndex={-1}
            aria-hidden="true"
            className="hidden"
            onChange={(event) => void handleImportFile(event)}
          />
        </div>
        {/* Batch room expansion popover (anchors above the dock, matching Layouts). */}
        <div ref={expandWrapRef}>
          <GuildButton
            ref={expandTriggerRef}
            size="xs"
            variant="ghost"
            leadingIcon={<Expand />}
            trailingIcon={<ChevronDown size={13} className={cx("transition-transform duration-200", expandOpen && "rotate-180")} />}
            disabled={!canMutate || !snapshot}
            aria-disabled={busyLayout || undefined}
            aria-haspopup="dialog"
            aria-expanded={expandOpen}
            aria-controls={expandOpen ? "build-expand-popover" : undefined}
            className={cx(busyLayout && "cursor-wait opacity-65")}
            onClick={() => {
              if (busyLayout) return;
              setLayoutsOpen(false);
              setExpandOpen((open) => !open);
            }}
          >
            {t("build.expand")}
          </GuildButton>
          {expandOpen && canMutate && snapshot ? (
            <div
              id="build-expand-popover"
              ref={expandMenuRef}
              role="dialog"
              aria-label={t("build.expand.title")}
              className="pcr-layouts-menu absolute z-50 w-72 max-w-[calc(100vw_-_1.5rem)]"
              style={{ left: expandLeftPx, bottom: `calc(100% + ${LAYOUTS_MENU_GAP_PX}px)` }}
            >
              <div className="pcr-layouts-menu-head">
                <span className="pcr-layouts-menu-glyph" aria-hidden="true">
                  <Maximize2 size={13} strokeWidth={2.4} />
                </span>
                <span className="pcr-layouts-menu-title">{t("build.expand.title")}</span>
                <span className="ms-auto font-mono text-[11px] font-bold text-ink-muted">
                  {t("build.expand.size", { width: roomSummary.width, height: roomSummary.height, count: roomSummary.tileCount })}
                </span>
              </div>
              <div className="flex items-center gap-1 px-1 py-1" role="group" aria-label={t("build.expand.title")}>
                <GuildButton size="xs" variant={shrinking ? "ghost" : "sky"} aria-pressed={!shrinking} leadingIcon={<Maximize2 />} onClick={() => setShrinking(false)} className="flex-1 justify-center">
                  {t("build.resize.grow")}
                </GuildButton>
                <GuildButton size="xs" variant={shrinking ? "sky" : "ghost"} aria-pressed={shrinking} leadingIcon={<Minimize2 />} onClick={() => setShrinking(true)} className="flex-1 justify-center">
                  {t("build.resize.shrink")}
                </GuildButton>
              </div>
              <div className="flex items-center justify-between gap-2 px-1 py-1">
                <span className="text-[11.5px] font-bold text-ink-muted">{t("build.expand.step")}</span>
                <div className="flex items-center gap-1" role="group" aria-label={t("build.expand.step")}>
                  {EXPAND_STEPS.map((step) => (
                    <GuildButton
                      key={step}
                      size="xs"
                      variant={expandStep === step ? "sky" : "ghost"}
                      aria-pressed={expandStep === step}
                      onClick={() => setExpandStep(step)}
                    >
                      {shrinking ? "-" : "+"}{step}
                    </GuildButton>
                  ))}
                </div>
              </div>
              <div className="grid grid-cols-2 gap-1.5 px-0.5 py-1">
                <GuildButton size="xs" variant="ghost" leadingIcon={<ArrowUp />} disabled={busyLayout} onClick={() => resizeRoom("north")}>
                  {t("build.expand.north")}
                </GuildButton>
                <GuildButton size="xs" variant="ghost" leadingIcon={<ArrowRight />} disabled={busyLayout} onClick={() => resizeRoom("east")}>
                  {t("build.expand.east")}
                </GuildButton>
                <GuildButton size="xs" variant="ghost" leadingIcon={<ArrowLeft />} disabled={busyLayout} onClick={() => resizeRoom("west")}>
                  {t("build.expand.west")}
                </GuildButton>
                <GuildButton size="xs" variant="ghost" leadingIcon={<ArrowDown />} disabled={busyLayout} onClick={() => resizeRoom("south")}>
                  {t("build.expand.south")}
                </GuildButton>
              </div>
              <div className="pcr-layouts-menu-sep" aria-hidden="true" />
              <div className="pcr-layouts-menu-foot">
                <GuildButton
                  size="sm"
                  variant="gold"
                  leadingIcon={shrinking ? <Minimize2 /> : <Maximize2 />}
                  loading={busyLayout}
                  disabled={!canMutate || busyLayout}
                  onClick={() => resizeRoom("all")}
                  className="flex-1 justify-center"
                >
                  {t("build.expand.all", { step: `${shrinking ? "-" : "+"}${expandStep}` })}
                </GuildButton>
              </div>
            </div>
          ) : null}
        </div>
        <span className="mx-0.5 h-5 w-px bg-gold/50" aria-hidden="true" />
        <GuildTooltip content={t("build.creativeHint")} side="top">
          <span>
            <GuildToggle size="sm" tone="lavender" checked={creative} disabled={!canMutate} onChange={setCreative} label={<span className="inline-flex items-center gap-1"><Sparkles size={13} aria-hidden="true" />{t("build.creative")}</span>} />
          </span>
        </GuildTooltip>
        <GuildButton size="xs" variant="wood" leadingIcon={<Archive />} onClick={() => ui().setProjectStorageOpen(true)} className="relative overflow-visible">
          {t("build.storage.title")}
          {orphanCount > 0 ? <CountBubble count={orphanCount} className="absolute -top-1.5 -right-1.5" /> : null}
        </GuildButton>
        <GuildButton size="xs" variant="mint" leadingIcon={<Check />} onClick={() => ui().setBuildMode(false)} className="ms-auto">
          {t("build.done")}
        </GuildButton>
      </div>
    </GuildPanel>
  );
}
