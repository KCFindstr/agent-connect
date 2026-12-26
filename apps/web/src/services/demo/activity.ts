/**
 * Seeded and live-recorded Guildhouse activity timeline entries for the Demo Sandbox.
 * Capped at `DEMO_ACTIVITY_LIMIT` (200) entries, newest first, and re-localized in-place
 * whenever the user switches UI locale.
 */
import type { ActivityWireEntry, ActivityWireKind, ProjectId, SeatId } from "@acr/shared-types";

import type { Locale } from "../../i18n";
import type { ClientEventEmitter } from "../emitter";
import { randomId } from "../requestId";
import type { ListActivityOptions } from "../types";
import {
  DEMO_SEAT_NOTICES,
  MINUTE_MS,
  POD_ART,
  POD_CORE,
  SEAT_ARCHIVIST,
  SEAT_CLAUDE,
  SEAT_GEMINI,
  SEAT_GPT,
  isoAgo,
  nowIso,
} from "./constants";

export const DEMO_ACTIVITY_LIMIT = 200;
const DEFAULT_RETENTION = 20_000;

interface SeedSpec {
  id: string;
  kind: ActivityWireKind;
  agoMinutes: number;
  projectId: ProjectId | null;
  seatId: SeatId | null;
  en: { title: string; detail: string | null };
  zhCN: { title: string; detail: string | null };
}

const SEED_SPECS: readonly SeedSpec[] = [
  {
    id: "seed-act-speech-1",
    kind: "room_spoke",
    agoMinutes: 1,
    projectId: POD_CORE,
    seatId: SEAT_GEMINI,
    en: {
      title: "Room speech",
      detail: "Just finished aligning the HUD tokens across all three themes — come take a look before I kick off the visual check!",
    },
    zhCN: {
      title: "Room speech",
      detail: "三套主题的 HUD 样式 Token 已经对齐完毕，准备跑一轮浏览器实测截图啦，大家有空可以过来瞅瞅！",
    },
  },
  {
    id: "seed-act-1",
    kind: "turn_started",
    agoMinutes: 2,
    projectId: POD_CORE,
    seatId: SEAT_GEMINI,
    en: {
      title: "Gemini started a UI polish turn",
      detail: "Applying theme-aware surface tokens to the Guildhouse HUD",
    },
    zhCN: {
      title: "Gemini 开始了界面打磨轮次",
      detail: "正在为公会小屋 HUD 接入主题自适应样式 Token",
    },
  },
  {
    id: "seed-act-speech-2",
    kind: "room_spoke",
    agoMinutes: 4,
    projectId: POD_CORE,
    seatId: SEAT_CLAUDE,
    en: {
      title: "Room speech",
      detail: "Grabbing a quick coffee before reviewing the subagent dock changes.",
    },
    zhCN: {
      title: "Room speech",
      detail: "去咖啡角端杯咖啡，回来马上复查子代理折叠列表的改动。",
    },
  },
  {
    id: "seed-act-2",
    kind: "approval_requested",
    agoMinutes: 5,
    projectId: POD_CORE,
    seatId: SEAT_GPT,
    en: {
      title: "GPT requested approval to run the test suite",
      detail: "Command: cargo test --workspace --locked",
    },
    zhCN: {
      title: "GPT 请求批准运行测试套件",
      detail: "命令：cargo test --workspace --locked",
    },
  },
  {
    id: "seed-act-3",
    kind: "subagent_finished",
    agoMinutes: 9,
    projectId: POD_CORE,
    seatId: SEAT_CLAUDE,
    en: {
      title: "Explore Scout completed architecture audit",
      detail: "Verified IPC event guards and snapshot epoch fencing",
    },
    zhCN: {
      title: "侦察队员完成了架构巡检",
      detail: "已核对 IPC 事件守卫与快照 Epoch 隔离标识",
    },
  },
  {
    id: "seed-act-4",
    kind: "whiteboard_updated",
    agoMinutes: 14,
    projectId: POD_CORE,
    seatId: SEAT_CLAUDE,
    en: {
      title: "Claude posted a sprint note on Core Whiteboard",
      detail: "Outlined Wave 3 checklist for Timeline, Zen Mode, and Audio",
    },
    zhCN: {
      title: "Claude 在核心白板发布了阶段笔记",
      detail: "整理了第 3 阶段动态流、沉浸模式与环境音清单",
    },
  },
  {
    id: "seed-act-5",
    kind: "turn_completed",
    agoMinutes: 21,
    projectId: POD_CORE,
    seatId: SEAT_CLAUDE,
    en: {
      title: "Claude finished reviewing approval payload guards",
      detail: "All 9 ActivityWireKind variants validated with zero warnings",
    },
    zhCN: {
      title: "Claude 完成了审批负载守卫审查",
      detail: "9 种动态类型已全部校验通过，无告警",
    },
  },
  {
    id: "seed-act-6",
    kind: "subagent_spawned",
    agoMinutes: 27,
    projectId: POD_CORE,
    seatId: SEAT_GPT,
    en: {
      title: "GPT dispatched Test Runner subagent",
      detail: "Running regression checks across companion snapshot adapters",
    },
    zhCN: {
      title: "GPT 派发了测试运行子代理",
      detail: "正在执行远程随行快照适配器的回归测试",
    },
  },
  {
    id: "seed-act-7",
    kind: "treat_given",
    agoMinutes: 35,
    projectId: POD_CORE,
    seatId: SEAT_GEMINI,
    en: { title: "Treat given", detail: "Mana Parfait (+1200 coins)" },
    zhCN: { title: "Treat given", detail: "Mana Parfait (+1200 coins)" },
  },
  {
    id: "seed-act-8",
    kind: "build_edited",
    agoMinutes: 46,
    projectId: POD_ART,
    seatId: SEAT_ARCHIVIST,
    en: {
      title: "Updated Guildhouse lounge layout",
      detail: "Placed Coffee Bar and Cat Tree beside the Art & Research terrace",
    },
    zhCN: {
      title: "调整了公会小屋休憩区布局",
      detail: "在美术与研究露台旁摆放了咖啡吧与猫爬架",
    },
  },
];

export function seedDemoActivity(locale: Locale = "en"): ActivityWireEntry[] {
  const notices: ActivityWireEntry[] = DEMO_SEAT_NOTICES.map(({ code }, index) => ({
    id: "seed-act-" + code, kind: "seat_notice", createdAt: isoAgo((3 - index) * 15_000),
    projectId: POD_CORE, seatId: SEAT_GPT, title: code, detail: code,
  }));
  return [...notices, ...SEED_SPECS.map((spec): ActivityWireEntry => {
    const copy = locale === "zh-CN" ? spec.zhCN : spec.en;
    return {
      id: spec.id,
      kind: spec.kind,
      createdAt: isoAgo(spec.agoMinutes * MINUTE_MS),
      projectId: spec.projectId,
      seatId: spec.seatId,
      title: copy.title,
      detail: copy.detail,
    };
  })];
}

export function relocalizeDemoActivity(entries: readonly ActivityWireEntry[], locale: Locale): ActivityWireEntry[] {
  const byId = new Map(SEED_SPECS.map((spec) => [spec.id, spec]));
  return entries.map((entry) => {
    const spec = byId.get(entry.id);
    if (!spec) return entry;
    const copy = locale === "zh-CN" ? spec.zhCN : spec.en;
    return {
      ...entry,
      title: copy.title,
      detail: copy.detail,
    };
  });
}

export interface RecordDemoActivityInput {
  kind: ActivityWireKind;
  projectId: ProjectId | null;
  seatId: SeatId | null;
  title: string;
  detail: string | null;
  id?: string;
  createdAt?: string;
}

/**
 * Append a live activity entry to the demo ring (newest first, bounded by retention) and broadcast
 * `DaemonClientEvent { kind: "activity_logged", entry }` to every subscriber.
 */
export function recordDemoActivity(
  activity: ActivityWireEntry[],
  emitter: ClientEventEmitter,
  input: RecordDemoActivityInput,
  retention = DEFAULT_RETENTION,
): { next: ActivityWireEntry[]; entry: ActivityWireEntry } {
  const entry: ActivityWireEntry = {
    id: input.id ?? randomId("act"),
    kind: input.kind,
    createdAt: input.createdAt ?? nowIso(),
    projectId: input.projectId,
    seatId: input.seatId,
    title: input.title,
    detail: input.detail,
  };
  const next = [entry, ...activity.filter((existing) => existing.id !== entry.id)].slice(0, retention);
  emitter.emit({ kind: "activity_logged", entry: structuredClone(entry) });
  return { next, entry };
}

export function queryDemoActivity(
  activity: readonly ActivityWireEntry[],
  options?: ListActivityOptions,
): ActivityWireEntry[] {
  const filtered = options?.projectId
    ? activity.filter((entry) => entry.projectId === options.projectId)
    : activity;
  const limit =
    options?.limit !== undefined && Number.isFinite(options.limit) && options.limit > 0
      ? Math.min(Math.floor(options.limit), DEMO_ACTIVITY_LIMIT)
      : DEMO_ACTIVITY_LIMIT;
  return filtered.slice(0, limit);
}
