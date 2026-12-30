/** How a setting is drawn when a plain field would say too little: which control, and which picture. */
import type { ApprovalMode, SettingSpec } from "@acr/shared-types";
import type { LucideIcon } from "lucide-react";
import {
  Activity,
  AlarmClock,
  AppWindow,
  Archive,
  AtSign,
  Ban,
  BatteryCharging,
  Bell,
  BellRing,
  Box,
  Boxes,
  Brain,
  BrushCleaning,
  Bug,
  Camera,
  CircleAlert,
  CircleCheck,
  CircleX,
  Coffee,
  CornerDownLeft,
  Download,
  Eye,
  EyeOff,
  Fence,
  FileDiff,
  FileType,
  Focus,
  FolderOpen,
  FolderSearch,
  Footprints,
  Gauge,
  GitBranch,
  GitFork,
  Globe,
  HardDriveDownload,
  History,
  Hourglass,
  Infinity as InfinityIcon,
  Keyboard,
  Layers,
  Leaf,
  Link,
  MapPinned,
  Maximize,
  MemoryStick,
  MessageCircle,
  MessageCircleQuestion,
  MessagesSquare,
  Monitor,
  Moon,
  MousePointerClick,
  Music,
  PackageCheck,
  Palette,
  PanelBottom,
  PanelBottomClose,
  Power,
  Puzzle,
  RefreshCw,
  Repeat,
  Reply,
  SatelliteDish,
  Scale,
  Scaling,
  ScrollText,
  Shuffle,
  Space,
  Sparkles,
  SquareTerminal,
  Tag,
  Target,
  TextCursorInput,
  TimerReset,
  TriangleAlert,
  Unplug,
  UserPlus,
  Users,
  Volume2,
  VolumeX,
  Webhook,
  WrapText,
  Wrench,
} from "lucide-react";
import type { ReactNode } from "react";

import type { TranslationKey } from "../../i18n";
import type { NoticeKind } from "../../stores/noticeChoices";
import type { GuildZone, ToneName } from "../../ui";
import { APPROVAL_MODE_VISUALS, COLLABORATION_MODE_VISUALS, ShapeGlyph, toneClass } from "../../ui";
import { EffortGlyph } from "../agents/EffortGlyph";
import { MOOD_PREVIEW } from "./AppearanceChoices";

/** The default is by kind: short choices side by side, long ones in a menu, numbers with − and +. */
export type SettingLook = "cards" | "chips" | "ladder" | "slider" | "zones" | "folders" | "command" | "plain";

const LOOKS: Readonly<Record<string, SettingLook>> = {
  "guild.approvalMode": "chips",
  "seat.approvalMode": "chips",
  "persona.intensity": "chips",
  "dev.logLevel": "chips",
  "guild.autonomyMode": "cards",
  "guild.collaborationMode": "cards",
  "ui.graphics": "cards",
  "diff.layout": "cards",
  "ui.scale": "ladder",
  "guild.wakeDebounce": "slider",
  "campus.maxSubagents": "slider",
  "ui.hoverDelay": "slider",
  "diff.contextLines": "slider",
  "sound.volume": "slider",
  "sound.ambientVolume": "slider",
  "sound.minGapSeconds": "slider",
  "quota.warnPercents": "zones",
  "context.warnPercents": "zones",
  "appearance.moodHours": "zones",
  "cli.searchDirs": "folders",
  "codex.writableRoots": "folders",
  "open.editorCommand": "command",
  "open.terminalCommand": "command",
  // A port is a name, not an amount.
  "remote.port": "plain",
  "runtime.portStart": "plain",
};

export function lookOf(key: string): SettingLook | null {
  return LOOKS[key] ?? null;
}

/** Settings whose control goes below the name and takes the whole width. */
export function isWideSetting({ key, kind }: SettingSpec): boolean {
  const look = lookOf(key);
  return ["long_text", "list", "folder", "effort"].includes(kind) || look === "cards" || look === "zones" || look === "command" || key.endsWith("approvalMode");
}

/** A switch on its own tile. One that can also follow the guild has three states and is not one. */
export function isTileSetting({ kind, inherits }: SettingSpec): boolean {
  return kind === "switch" && inherits === undefined;
}

const LEVELS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "persona.intensity": { off: "none", subtle: "low", normal: "high", full: "max" },
  "dev.logLevel": { error: "low", warn: "medium", info: "high", debug: "xhigh" },
};

/** The glyph and tone of a badge. */
export function chipFace(key: string, choice: string): { tone?: ToneName; glyph?: (selected: boolean) => ReactNode } {
  if (key.endsWith("approvalMode")) {
    const visual = APPROVAL_MODE_VISUALS[choice as ApprovalMode];
    return { tone: visual.tone, glyph: (selected) => <ShapeGlyph shape={visual.shape} size={12} fill={selected ? "currentColor" : undefined} /> };
  }
  const level = LEVELS[key]?.[choice];
  return level === undefined ? {} : { glyph: (selected) => (selected ? null : <EffortGlyph level={level} size={12} />) };
}

function Line({ kind }: { kind: "same" | "old" | "new" | "gap" }): ReactNode {
  return <span className={`pcr-sketch-line pcr-sketch-line--${kind}`} />;
}
const UNIFIED = (
  <span className="pcr-sketch-pane">
    <Line kind="same" />
    <Line kind="old" />
    <Line kind="new" />
    <Line kind="new" />
    <Line kind="same" />
  </span>
);
const SPLIT = (
  <>
    <span className="pcr-sketch-pane">
      <Line kind="same" />
      <Line kind="old" />
      <Line kind="gap" />
      <Line kind="same" />
    </span>
    <span className="pcr-sketch-pane">
      <Line kind="same" />
      <Line kind="new" />
      <Line kind="new" />
      <Line kind="same" />
    </span>
  </>
);
/** The layouts as they look: wide windows side by side, narrow ones in one column. */
const DIFF_SKETCH: Readonly<Record<string, ReactNode>> = {
  auto: (
    <>
      <span className="pcr-sketch-page pcr-sketch-page--wide">{SPLIT}</span>
      <span className="pcr-sketch-page pcr-sketch-page--narrow">{UNIFIED}</span>
    </>
  ),
  split: <span className="pcr-sketch-page pcr-sketch-page--wide">{SPLIT}</span>,
  unified: <span className="pcr-sketch-page pcr-sketch-page--wide">{UNIFIED}</span>,
};

const CARD_ICONS: Readonly<Record<string, Readonly<Record<string, LucideIcon>>>> = {
  "guild.autonomyMode": { living: Coffee, work_focused: Target, silent: VolumeX },
  "ui.graphics": { high: Sparkles, balanced: Gauge, eco: Leaf },
};

/** The picture on a card. */
export function cardFace(key: string, choice: string): { icon?: ReactNode; preview?: ReactNode } {
  if (key === "diff.layout") return { preview: <span aria-hidden="true" className="pcr-sketch">{DIFF_SKETCH[choice]}</span> };
  const shape = key === "guild.collaborationMode" ? COLLABORATION_MODE_VISUALS[choice as keyof typeof COLLABORATION_MODE_VISUALS] : undefined;
  if (shape) return { icon: <span className={toneClass(shape.tone)}><ShapeGlyph shape={shape.shape} size={15} /></span> };
  const Icon = CARD_ICONS[key]?.[choice];
  return Icon === undefined ? {} : { icon: <Icon size={15} strokeWidth={2.3} /> };
}

function moodZone(mood: keyof typeof MOOD_PREVIEW): GuildZone {
  const { bg, icon: Icon, badgeStyle } = MOOD_PREVIEW[mood];
  return { paint: { ...bg, color: badgeStyle.color }, icon: <Icon size={14} strokeWidth={2.4} /> };
}

/** What each stretch of a bar means, lowest first. */
export const ZONES: Readonly<Record<string, readonly GuildZone[]>> = {
  "quota.warnPercents": [{ tone: "rose" }, { tone: "gold" }, { tone: "mint" }],
  "context.warnPercents": [{ tone: "mint" }, { tone: "gold" }, { tone: "rose" }],
  // Opens in the app, can only be saved, too large for both.
  "limits.files": [{ tone: "mint", icon: <Eye size={14} strokeWidth={2.4} /> }, { tone: "sky", icon: <Download size={14} strokeWidth={2.4} /> }, { tone: "neutral", icon: <Ban size={14} strokeWidth={2.4} /> }],
  "appearance.moodHours": [moodZone("lantern-evening"), moodZone("morning"), moodZone("afternoon"), moodZone("lantern-evening")],
};

/** Every switch tile has one. */
export const TILE_ICONS: Readonly<Record<string, LucideIcon>> = {
  "cli.prediction": TextCursorInput,
  "cli.openBrowserOnSignIn": Globe,
  "claude.showThinking": Brain,
  "claude.disableHooks": Webhook,
  "claude.skipOwnMcp": Unplug,
  "claude.fileCheckpoints": History,
  "codex.showHiddenModels": Eye,
  "agy.telemetry": SatelliteDish,
  "agy.defaultPlugins": Puzzle,
  "agy.sandboxInFullAccess": Box,
  "grok.sharedProcess": Layers,
  "persona.quieterInFocus": Focus,
  "newProject.worktree": GitFork,
  "newProject.worktreeCleanup": BrushCleaning,
  "collab.peerWake": BellRing,
  "guild.scopeAgents": Fence,
  "guild.worldLook": Camera,
  "peer.readWorkspace": FolderOpen,
  "peer.readSession": MessagesSquare,
  "autoWake.jitter": Shuffle,
  "quota.autoContinue": Repeat,
  "ui.idleWandering": Footprints,
  "world.autoOutings": MapPinned,
  "campus.toolWalk": Wrench,
  "campus.showIdleSubagents": Moon,
  "ui.speechBubbles": MessageCircle,
  "ui.enterToSend": CornerDownLeft,
  "chat.quickPromptCloses": PanelBottomClose,
  "chat.expandThinking": Brain,
  "chat.expandTools": Wrench,
  "chat.expandDiffs": FileDiff,
  "diff.wrap": WrapText,
  "diff.ignoreWhitespace": Space,
  "files.includeHidden": FolderSearch,
  "git.pushTags": Tag,
  "git.worktreeLfs": HardDriveDownload,
  "git.worktreeSubmodules": Boxes,
  "sound.on": Bell,
  "sound.ambient": Music,
  "sound.ambientHidden": EyeOff,
  "notice.replyAlerts": Reply,
  "notice.foreground": AppWindow,
  "toast.keepErrors": CircleAlert,
  "desktop.autostart": Power,
  "desktop.startInTray": PanelBottom,
  "desktop.rememberPreviewSize": Scaling,
  "desktop.installOnQuit": PackageCheck,
  "ui.fullscreen": Maximize,
  "guild.keepAwake": BatteryCharging,
  "update.autoCheck": RefreshCw,
  "update.autoDownload": Download,
  "runtime.memorySaver": MemoryStick,
  "runtime.pythonUtf8": FileType,
  "dev.enabled": Bug,
  "ui.walkOnDrop": MousePointerClick,
};

export const NOTICE_ICONS: Readonly<Record<NoticeKind, LucideIcon>> = {
  approval: TriangleAlert,
  question: MessageCircleQuestion,
  turn_finished: CircleCheck,
  turn_failed: CircleX,
  cli_limit: Gauge,
  long_chain: InfinityIcon,
  mention: AtSign,
};

export const SECTION_ICONS: Readonly<Partial<Record<TranslationKey, LucideIcon>>> = {
  "settings.head.newAgent": UserPlus,
  "settings.head.newProject": FolderOpen,
  "settings.head.automatic": Repeat,
  "settings.head.btw": MessageCircleQuestion,
  "settings.head.own": Sparkles,
  "settings.head.program": SquareTerminal,
  "settings.head.advanced": Wrench,
  "settings.head.between": MessagesSquare,
  "settings.head.peers": Eye,
  "settings.head.autoWake": AlarmClock,
  "settings.head.afterLimit": TimerReset,
  "settings.head.warnings": TriangleAlert,
  "settings.head.look": Palette,
  "settings.head.graphics": Monitor,
  "settings.head.characters": Users,
  "settings.head.bubbles": MessageCircle,
  "settings.head.input": Keyboard,
  "settings.head.display": Eye,
  "settings.head.changes": FileDiff,
  "settings.head.openWith": AppWindow,
  "settings.head.fileSearch": FolderSearch,
  "settings.head.git": GitBranch,
  "settings.head.sound": Volume2,
  "settings.head.notices": Bell,
  "settings.head.startStop": Power,
  "settings.head.windowPower": Maximize,
  "settings.head.updates": Download,
  "settings.head.connection": Link,
  "settings.head.keep": Archive,
  "settings.head.limits": Scale,
  "settings.head.session": Hourglass,
  "settings.head.devMode": Bug,
  "settings.head.log": ScrollText,
  "settings.head.devBuild": Activity,
};
