/** Command palette catalog: quick actions, seats, subagents, and Project Pods (each a runnable item). */
import type { CampusSnapshot, ProjectPod, SeatId, SeatInstance, SubagentSummary } from "@acr/shared-types";
import type { LucideIcon } from "lucide-react";
import {
  Activity,
  Archive,
  Building2,
  Camera,
  Castle,
  Cpu,
  Eye,
  EyeOff,
  FolderKanban,
  Hammer,
  Languages,
  ListTree,
  LockKeyhole,
  Map as MapIcon,
  Plus,
  ScrollText,
  Settings,
  SunMoon,
  Trophy,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useMemo } from "react";

import type { Locale, TranslateFn } from "../../i18n";
import { SUPPORTED_LOCALES, localeDescriptor, useI18n } from "../../i18n";
import { configureAmbient, getAmbientConfig, syncAmbientScene } from "../../services/ambientAudio";
import { liveSeats, selectLocale, useGuildStore, useUiStore } from "../../stores";
import { useActivityStore } from "../../stores/activityStore";
import type { GuildTheme } from "../../ui";
import { LIGHTING_MOODS } from "../../ui";
import { beginProjectCarpetPlacement } from "../build-mode";
import { fuzzyScore } from "./fuzzy";

export type PaletteGroup = "actions" | "seats" | "subagents" | "pods";

export const PALETTE_GROUPS: readonly PaletteGroup[] = ["actions", "seats", "subagents", "pods"];

export type PaletteVisual =
  | { kind: "action"; icon: LucideIcon }
  | { kind: "seat"; seat: SeatInstance }
  | { kind: "subagent"; family: string; name: string }
  | { kind: "pod"; pod: ProjectPod };

export interface PaletteItem {
  id: string;
  group: PaletteGroup;
  title: string;
  subtitle: string;
  keywords: string;
  visual: PaletteVisual;
  run: () => void;
}

/** Camera hooks the palette and roster need from the campus canvas. */
export interface CanvasActions {
  focusSeat: (seatId: SeatId) => void;
  resetCamera: () => void;
}

export const GROUP_LIMIT = 8;
/** Scattered subsequence hits below this score per query character are noise, not matches. */
const MIN_SCORE_PER_CHAR = 6;

const THEME_QUICK_ACTIONS: readonly { theme: GuildTheme; icon: LucideIcon; keywords: string }[] = [
  { theme: "modern", icon: Building2, keywords: "theme modern studio light clean 主题 现代 工作室" },
  { theme: "cyberpunk", icon: Cpu, keywords: "theme cyberpunk neon dark loft 主题 赛博 朋克 霓虹" },
  { theme: "fantasy", icon: Castle, keywords: "theme fantasy sunlit parchment 主题 幻想 奇幻 暖阳" },
];

export interface CatalogContext {
  t: TranslateFn;
  locale: Locale;
  snapshot: CampusSnapshot | null;
  canvas: CanvasActions;
}

function quickActions({ t, locale, snapshot, canvas }: CatalogContext): PaletteItem[] {
  const ui = useUiStore.getState;
  const action = (id: string, title: string, subtitle: string, icon: LucideIcon, run: () => void, keywords = ""): PaletteItem => ({
    id: `action:${id}`,
    group: "actions",
    title,
    subtitle,
    keywords,
    visual: { kind: "action", icon },
    run,
  });
  const state = ui();
  const seatPod = snapshot?.seats.find((seat) => seat.seatId === state.selectedSeatId)?.projectId;
  const boardPod = seatPod ?? snapshot?.projects.find((pod) => pod.orphanedAt === null)?.id ?? null;
  const nextMood = LIGHTING_MOODS[(LIGHTING_MOODS.indexOf(state.lightingMood) + 1) % LIGHTING_MOODS.length] ?? "morning";
  const nextLocale = SUPPORTED_LOCALES[(SUPPORTED_LOCALES.indexOf(locale) + 1) % SUPPORTED_LOCALES.length] ?? locale;
  const ambientEnabled = getAmbientConfig().enabled;
  const themeItems: PaletteItem[] = THEME_QUICK_ACTIONS.map(({ theme, icon, keywords }) => ({
    id: `theme:${theme}`,
    group: "actions",
    title: t("cmdk.action.theme", { theme: t(`settings.theme.${theme}`) }),
    subtitle: state.guildTheme === theme ? t("cmdk.action.theme.current") : t("cmdk.action.theme.switch"),
    keywords,
    visual: { kind: "action", icon },
    run: () => ui().setGuildTheme(theme),
  }));
  const zenActive = state.zenMode || state.zenBeforePalette;
  const items: PaletteItem[] = [
    action("showcase", t("hud.projects"), t("cmdk.action.showcase"), FolderKanban, () => ui().openProjectShowcase(), "projects showcase manage budgets caps repository carpet seats"),
    action(
      "activity",
      t("activity.title"),
      t("cmdk.action.activity"),
      Activity,
      () => {
        ui().setPaletteOpen(false);
        useActivityStore.getState().openDrawer();
      },
      "activity timeline feed events log history 动态 活动 时间线 日志",
    ),
    action("build", state.buildModeEnabled ? t("build.exit") : t("build.enter"), t("cmdk.action.build"), Hammer, () => ui().setBuildMode(!state.buildModeEnabled), "build furniture layout"),
    action("treasury", t("hud.treasury"), t("cmdk.action.treasury"), Trophy, () => ui().setStatsOpen(true), "stats ledgers quota usage coins"),
    action("settings", t("hud.openSettings"), t("cmdk.action.settings"), Settings, () => ui().setSettingsOpen(true), "preferences options"),
    action(
      "zen",
      zenActive ? t("cmdk.action.zen.exit") : t("cmdk.action.zen.enter"),
      t("cmdk.action.zen"),
      zenActive ? Eye : EyeOff,
      () => ui().setZenMode(!zenActive),
      "zen cinema focus hide hud 专注 沉浸 隐藏",
    ),
    action("mood", t("cmdk.action.mood", { mood: t(`settings.lightingMood.${nextMood}`) }), t("settings.lightingMood"), SunMoon, () => ui().setLightingMood(nextMood), "lighting theme morning afternoon evening"),
    ...themeItems,
    ...(state.showMinimap ? [
      action(
        "minimap",
        state.minimapOpen ? t("cmdk.action.minimap.hide") : t("cmdk.action.minimap.show"),
        t("cmdk.action.minimap"),
        MapIcon,
        () => ui().toggleMinimap(),
        "minimap radar map campus 小地图 雷达 地图",
      ),
    ] : []),
    action(
      "ambient",
      ambientEnabled ? t("cmdk.action.ambient.off") : t("cmdk.action.ambient.on"),
      t("cmdk.action.ambient", { scene: t(`settings.audio.ambient.scene.${state.guildTheme}`) }),
      ambientEnabled ? VolumeX : Volume2,
      () => {
        const nextEnabled = !getAmbientConfig().enabled;
        if (nextEnabled) {
          const current = ui();
          syncAmbientScene(current.guildTheme, current.lightingMood);
        }
        configureAmbient({ enabled: nextEnabled });
      },
      "ambient audio sound music rain hearth 氛围 音效 音乐 白噪音 雨声",
    ),
    action("roster", t("hud.roster"), t("cmdk.action.roster"), ListTree, () => ui().setRosterOpen(!state.rosterOpen), "seats list accessible"),
    action("language", t("cmdk.action.language", { language: localeDescriptor(nextLocale).nativeName }), t("settings.language"), Languages, () => selectLocale(nextLocale), "language locale english chinese 中文"),
    action("camera", t("campus.resetCamera"), t("cmdk.action.camera"), Camera, canvas.resetCamera, "camera view home"),
    action("found", t("campus.createPod"), t("cmdk.action.found"), Plus, beginProjectCarpetPlacement, "new project pod carpet rug desk"),
    action("storage", t("build.storage.title"), t("cmdk.action.storage"), Archive, () => ui().setProjectStorageOpen(true), "orphaned restore shelf"),
    action("lock", t("settings.companion.lockPreview"), t("cmdk.action.lock"), LockKeyhole, () => ui().setCompanionLockPreview(true), "companion phone unlock"),
  ];
  if (boardPod) items.unshift(action("whiteboard", t("hud.whiteboard"), t("cmdk.action.whiteboard"), ScrollText, () => ui().openWhiteboard(boardPod), "board quests posts artifacts"));
  return items;
}

/** Build the full palette catalog (quick actions, seats, subagents, Project Pods). */
export function buildPaletteCatalog(context: CatalogContext): PaletteItem[] {
  const { t, snapshot, canvas } = context;
  const ui = useUiStore.getState;
  const pods = snapshot?.projects ?? [];
  const podName = (projectId: string): string => pods.find((pod) => pod.id === projectId)?.name ?? t("common.unknown");
  const seats = liveSeats(snapshot);
  const seatItems: PaletteItem[] = seats.map((seat) => ({
    id: `seat:${seat.seatId}`,
    group: "seats",
    title: seat.displayName,
    subtitle: `${t(`seat.role.${seat.seatRole}`)} · ${podName(seat.projectId)} · ${seat.modelSlug}`,
    keywords: `${seat.harness} ${seat.canonicalModelFamily}`,
    visual: { kind: "seat", seat },
    run: () => {
      canvas.focusSeat(seat.seatId);
      ui().openInspector(seat.seatId, { childId: null, tab: "chat" });
    },
  }));
  const subagentItems: PaletteItem[] = (snapshot?.runtimes ?? []).flatMap((runtime) => {
    const parent = seats.find((seat) => seat.seatId === runtime.seatId);
    if (!parent) return [];
    return runtime.subagents.map((child: SubagentSummary) => ({
      id: `child:${parent.seatId}:${child.childId}`,
      group: "subagents" as const,
      title: child.nickname,
      subtitle: `${child.roleLabel} · ${t("inspector.childOf", { name: parent.displayName })}`,
      keywords: `${child.statusLabel} ${child.activeTool ?? ""}`,
      visual: { kind: "subagent" as const, family: parent.canonicalModelFamily, name: child.nickname },
      run: () => {
        canvas.focusSeat(parent.seatId);
        ui().openInspector(parent.seatId, { childId: child.childId, tab: "chat" });
      },
    }));
  });
  const podItems: PaletteItem[] = pods.map((pod) => ({
    id: `pod:${pod.id}`,
    group: "pods",
    title: pod.name,
    subtitle: pod.orphanedAt ? t("cmdk.pod.stored") : (pod.repoPath ?? t("projectTalk.noRepo")),
    keywords: pod.collaborationMode,
    visual: { kind: "pod", pod },
    run: () => (pod.orphanedAt ? ui().setProjectStorageOpen(true) : ui().openProjectTalk(pod.id)),
  }));
  return [...quickActions(context), ...seatItems, ...subagentItems, ...podItems];
}

/** Rank and group palette items for `query` (empty query returns up to `GROUP_LIMIT` per group). */
export function filterPaletteItems(items: readonly PaletteItem[], query: string): PaletteItem[] {
  const needle = query.trim();
  if (!needle) return PALETTE_GROUPS.flatMap((group) => items.filter((item) => item.group === group).slice(0, GROUP_LIMIT));
  const floor = Array.from(needle).length * MIN_SCORE_PER_CHAR;
  const scored = items
    .map((item) => ({ item, score: Math.max(fuzzyScore(needle, item.title) * 2, fuzzyScore(needle, `${item.title} ${item.subtitle} ${item.keywords}`)) }))
    .filter((entry) => entry.score >= floor)
    .sort((a, b) => b.score - a.score);
  // Groups follow their best match, so Enter always runs the strongest hit.
  const groups = [...new Set(scored.map((entry) => entry.item.group))];
  return groups.flatMap((group) => scored.filter((entry) => entry.item.group === group).slice(0, GROUP_LIMIT).map((entry) => entry.item));
}

/** Ranked, grouped matches for `query` (empty query → the default catalog order). */
export function usePaletteResults(query: string, canvas: CanvasActions): PaletteItem[] {
  const { t, locale } = useI18n();
  const snapshot = useGuildStore((state) => state.snapshot);
  const open = useUiStore((state) => state.paletteOpen);
  const guildTheme = useUiStore((state) => state.guildTheme);
  const lightingMood = useUiStore((state) => state.lightingMood);
  const buildModeEnabled = useUiStore((state) => state.buildModeEnabled);
  const rosterOpen = useUiStore((state) => state.rosterOpen);
  const zenMode = useUiStore((state) => state.zenMode);
  const zenBeforePalette = useUiStore((state) => state.zenBeforePalette);
  const showMinimap = useUiStore((state) => state.showMinimap);
  const minimapOpen = useUiStore((state) => state.minimapOpen);
  const selectedSeatId = useUiStore((state) => state.selectedSeatId);
  const items = useMemo(() => {
    if (!open) return [];
    void guildTheme;
    void lightingMood;
    void buildModeEnabled;
    void rosterOpen;
    void zenMode;
    void zenBeforePalette;
    void showMinimap;
    void minimapOpen;
    void selectedSeatId;
    return buildPaletteCatalog({ t, locale, snapshot, canvas });
  }, [open, guildTheme, lightingMood, buildModeEnabled, rosterOpen, zenMode, zenBeforePalette, showMinimap, minimapOpen, selectedSeatId, t, locale, snapshot, canvas]);
  return useMemo(() => filterPaletteItems(items, query), [items, query]);
}
