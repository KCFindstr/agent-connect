/**
 * Floating Build Mode toolbar: Project Carpet + art-pack furniture & prop catalog, Rotate (R, with the
 * live axial facing badge) / Undo (Ctrl+Z) / Redo (Ctrl+Y), Remove / send-to-storage for a picked-up
 * object, Creative Mode, Project Storage, and Done Building. Only mounted while
 * `uiStore.buildModeEnabled`. The `R` hotkey itself lives in `CampusEngine` (→ `onBuildRotate`).
 * Every edit control follows `capabilities.buildEdit` (P1-09): a transport that cannot commit layout
 * edits shows why instead.
 */
import { Archive, Ban, Check, LockKeyhole, Redo2, RotateCw, Sparkles, Trash2, Undo2 } from "lucide-react";
import type { ReactElement } from "react";

import { nextRot } from "../../campus";
import { useI18n } from "../../i18n";
import { isProjectAnchorKind } from "../../services";
import { useGuildCoins, useGuildStore, useUiStore } from "../../stores";
import { CountBubble, GuildAssetIcon, GuildBadge, GuildButton, GuildPanel, GuildToggle, GuildTooltip, cx } from "../../ui";
import type { BuildCatalogItem } from "./buildCatalog";
import { BUILD_CATALOG, catalogItemFor } from "./buildCatalog";
import { facingLabelKey, facingNameKey } from "./projectFounding";
import { useBuildHotkeys } from "./useBuildHotkeys";

function CatalogButton({ item, selected, locked, onPick }: { item: BuildCatalogItem; selected: boolean; locked: boolean; onPick: () => void }): ReactElement {
  const { t } = useI18n();
  const label = t(item.labelKey);
  const lockedHint = t("build.lockedHint", { coins: item.unlockCoins });
  return (
    <GuildTooltip content={locked ? lockedHint : label} side="top">
      <button
        type="button"
        aria-pressed={selected}
        aria-label={locked ? `${label}: ${lockedHint}` : label}
        disabled={locked}
        onClick={onPick}
        className={cx(
          "relative grid size-16 flex-none place-items-center rounded-2xl border-2 bg-parchment-elevated p-1 transition-transform",
          selected ? "scale-105 border-sky bg-sky/15 shadow-md" : "border-gold/50 hover:-translate-y-0.5 hover:border-gold",
          locked && "cursor-not-allowed opacity-55 grayscale",
        )}
      >
        <img src={item.thumbnail} alt="" draggable={false} decoding="async" className="size-14 object-contain" />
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

export function BuildModeDock(): ReactElement {
  const { t } = useI18n();
  const coins = useGuildCoins();
  const draft = useUiStore((state) => state.buildDraft);
  const creative = useUiStore((state) => state.creativeModeUnlocked);
  const snapshot = useGuildStore((state) => state.snapshot);
  const canUndo = useGuildStore((state) => state.buildHistory.length > 0);
  const canRedo = useGuildStore((state) => state.redoStack.length > 0);
  const orphanCount = useGuildStore((state) => state.orphanedProjects.length);
  const editable = useGuildStore((state) => state.capabilities.buildEdit);
  useBuildHotkeys(editable);

  const ui = useUiStore.getState;
  const guild = useGuildStore.getState;
  const moving = draft?.movingObjectId ? (snapshot?.objects.find((object) => object.id === draft.movingObjectId) ?? null) : null;
  const movingLabel = moving ? t(catalogItemFor(moving.assetId)?.labelKey ?? `campus.station.${moving.kind}`) : null;
  const sendsToStorage = moving !== null && isProjectAnchorKind(moving.kind) && moving.projectId !== null;

  const pick = (item: BuildCatalogItem): void => {
    const selected = draft?.assetId === item.assetId && !draft.movingObjectId;
    ui().setBuildDraft(selected ? null : { assetId: item.assetId, stationKind: item.stationKind, rot: draft?.rot ?? 0, movingObjectId: null });
  };

  const rotate = (): void => {
    if (draft) ui().setBuildDraft({ ...draft, rot: nextRot(draft.rot) });
  };

  const remove = (): void => {
    if (!moving) return;
    void guild().orphanDesk(moving.id).then(() => ui().setBuildDraft(null));
  };

  const setCreative = (enabled: boolean): void => {
    ui().setCreativeModeUnlocked(enabled);
    void guild().updateSettings({ creativeUnlockAll: enabled });
  };

  return (
    <GuildPanel
      as="div"
      variant="glass"
      padding="none"
      flourishes={false}
      role="toolbar"
      aria-label={t("build.title")}
      className="pointer-events-auto max-w-[calc(100vw_-_1.5rem)] shadow-xl"
      bodyClassName="flex flex-col gap-2 px-3 py-2.5"
    >
      <div className="flex items-center gap-2">
        <GuildAssetIcon name="build" size={22} />
        <span className="pcr-display text-[14px] text-ink">{t("build.title")}</span>
        <span className="hidden min-w-0 flex-1 truncate text-[12px] text-ink-muted sm:inline">
          {moving ? t("build.movingHint", { item: movingLabel ?? "" }) : t("build.hint")}
        </span>
        <span className="ms-auto inline-flex items-center gap-1 text-[12px] font-extrabold text-ink-soft">
          <GuildAssetIcon name="coin" size={16} />
          <span className="pcr-tabular">{coins}</span>
        </span>
      </div>
      {editable ? null : (
        <p role="note" className="flex items-center gap-1.5 rounded-xl border-2 border-dashed border-rose/60 bg-rose/8 px-2.5 py-1 text-[12px] font-bold text-rose-deep">
          <Ban size={14} aria-hidden="true" />
          {t("build.unavailable")}
        </p>
      )}
      <div role="group" aria-label={t("build.catalog")} className="pcr-no-scrollbar flex flex-none gap-2 overflow-x-auto px-0.5 pt-2 pb-1">
        {BUILD_CATALOG.map((item) => (
          <CatalogButton
            key={item.assetId}
            item={item}
            selected={draft?.assetId === item.assetId && !draft.movingObjectId}
            locked={!editable || (!creative && coins < item.unlockCoins)}
            onPick={() => pick(item)}
          />
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <GuildButton
          size="sm"
          variant="ghost"
          leadingIcon={<RotateCw />}
          disabled={!draft || !editable}
          onClick={rotate}
          aria-keyshortcuts="R"
          aria-label={draft ? t("build.rotate.aria", { facing: t(facingNameKey(draft.rot)) }) : undefined}
        >
          {t("build.rotate")}
          {draft ? (
            <GuildBadge size="sm" tone="sky" variant="solid" aria-hidden="true" className="min-w-[2.25rem] justify-center font-mono">
              {t(facingLabelKey(draft.rot))}
            </GuildBadge>
          ) : null}
          <kbd className="font-mono text-[10px] opacity-70">R</kbd>
        </GuildButton>
        <GuildButton size="sm" variant="ghost" iconOnly aria-label={`${t("build.undo")} (Ctrl+Z)`} aria-keyshortcuts="Control+Z" disabled={!canUndo || !editable} onClick={() => void guild().undoBuild()}>
          <Undo2 />
        </GuildButton>
        <GuildButton size="sm" variant="ghost" iconOnly aria-label={`${t("build.redo")} (Ctrl+Y)`} aria-keyshortcuts="Control+Y" disabled={!canRedo || !editable} onClick={() => void guild().redoBuild()}>
          <Redo2 />
        </GuildButton>
        {moving ? (
          <GuildButton size="sm" variant="rose" leadingIcon={sendsToStorage ? <Archive /> : <Trash2 />} disabled={!editable} onClick={remove}>
            {sendsToStorage ? t("build.sendToStorage") : t("build.remove")}
          </GuildButton>
        ) : null}
        <span className="mx-1 h-6 w-px bg-gold/50" aria-hidden="true" />
        <GuildToggle size="sm" tone="lavender" checked={creative} onChange={setCreative} label={<span className="inline-flex items-center gap-1"><Sparkles size={13} aria-hidden="true" />{t("build.creative")}</span>} />
        <GuildButton size="sm" variant="wood" leadingIcon={<Archive />} onClick={() => ui().setProjectStorageOpen(true)} className="relative overflow-visible">
          {t("build.storage.title")}
          {orphanCount > 0 ? <CountBubble count={orphanCount} className="absolute -top-1.5 -right-1.5" /> : null}
        </GuildButton>
        <GuildButton size="sm" variant="mint" leadingIcon={<Check />} onClick={() => ui().setBuildMode(false)} className="ms-auto">
          {t("build.done")}
        </GuildButton>
      </div>
    </GuildPanel>
  );
}
