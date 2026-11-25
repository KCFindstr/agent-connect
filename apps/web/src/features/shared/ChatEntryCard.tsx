/** One chat timeline entry: messages, collapsible tool calls & diffs, inter-agent cards, command results. */
import { ArrowLeftRight, ChevronDown, Terminal, Wrench } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useId, useState } from "react";

import { useI18n } from "../../i18n";
import type {
  ChatAgentExchangeEntry,
  ChatCommandResultEntry,
  ChatDiffEntry,
  ChatEntry,
  ChatMessageEntry,
  ChatTone,
  ChatToolCallEntry,
  ToolCallStatus,
} from "../../services";
import type { JewelTone } from "../../ui";
import { GuildBadge, cx, toneClass } from "../../ui";
import { DiffBlock, diffStats } from "./DiffBlock";
import { useFormatters } from "./format";
import { MarkdownLite } from "./MarkdownLite";
import { OakConsole } from "./OakConsole";

const TOOL_TONE: Readonly<Record<ToolCallStatus, JewelTone>> = { running: "sky", succeeded: "mint", failed: "rose" };
const RESULT_TONE: Readonly<Record<ChatTone, JewelTone>> = { info: "sky", success: "mint", warning: "gold", danger: "rose" };

function Collapsible({ header, children, defaultOpen = false }: { header: ReactNode; children: ReactNode; defaultOpen?: boolean }): ReactElement {
  const [open, setOpen] = useState(defaultOpen);
  const bodyId = useId();
  return (
    <div className="rounded-xl border-2 border-gold/60 bg-parchment-elevated shadow-xs">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen((value) => !value)}
        className="flex w-full min-w-0 items-center gap-2 px-3 py-2 text-left"
      >
        {header}
        <ChevronDown size={16} strokeWidth={3} aria-hidden="true" className={cx("ms-auto flex-none text-gold-deep transition-transform", open && "rotate-180")} />
      </button>
      {open ? (
        <div id={bodyId} className="flex flex-col gap-2 px-3 pb-3">
          {children}
        </div>
      ) : null}
    </div>
  );
}

function MessageView({ entry }: { entry: ChatMessageEntry }): ReactElement {
  const { t } = useI18n();
  const { relative } = useFormatters();
  if (entry.author === "system") {
    return (
      <div className="mx-auto max-w-[92%] rounded-full bg-vellum px-3 py-1 text-center text-[12px] text-ink-soft">
        <MarkdownLite text={entry.text} className="text-[12px] leading-snug" />
      </div>
    );
  }
  const human = entry.author === "human";
  return (
    <div className={cx("flex max-w-[92%] flex-col gap-1", human ? "self-end items-end" : "self-start")}>
      <span className="px-1 text-[11px] font-bold text-ink-muted">
        {human ? t("chat.guildMaster") : entry.authorLabel} · {relative(entry.createdAt)}
      </span>
      <div
        className={cx(
          "rounded-2xl border-2 px-3 py-2 shadow-xs",
          human ? "rounded-br-md border-sky/60 bg-sky/10" : "rounded-bl-md border-gold/50 bg-parchment-elevated",
        )}
      >
        <MarkdownLite text={entry.text} />
      </div>
      {human && entry.delivery ? (
        <span className={cx("px-1 text-[11px] font-bold", entry.delivery === "failed" ? "text-rose-deep" : "text-ink-muted")}>
          {t(`chat.delivery.${entry.delivery}`)}
        </span>
      ) : null}
    </div>
  );
}

function ToolCallView({ entry }: { entry: ChatToolCallEntry }): ReactElement {
  const { t } = useI18n();
  return (
    <Collapsible
      header={
        <>
          <Wrench size={15} aria-hidden="true" className="flex-none text-oak" />
          <code className="flex-none font-mono text-[12px] font-bold text-ink">{entry.toolName}</code>
          <span className="min-w-0 truncate text-[13px] text-ink-soft">{entry.title}</span>
          <GuildBadge size="sm" tone={TOOL_TONE[entry.status]} className={cx(entry.status === "running" && "animate-pulse")}>
            {t(`chat.tool.${entry.status}`)}
          </GuildBadge>
        </>
      }
    >
      <OakConsole label={t("chat.tool.input")} wrap>
        {entry.input}
      </OakConsole>
      {entry.output ? (
        <OakConsole label={t("chat.tool.output")} wrap>
          {entry.output}
        </OakConsole>
      ) : null}
    </Collapsible>
  );
}

function DiffView({ entry }: { entry: ChatDiffEntry }): ReactElement {
  const { t } = useI18n();
  const stats = diffStats(entry.unifiedDiff);
  return (
    <Collapsible
      defaultOpen
      header={
        <>
          <span className="min-w-0 truncate font-mono text-[12px] font-bold text-ink">{entry.filePath}</span>
          <span className="flex-none font-mono text-[12px] font-bold text-mint-deep">{t("chat.diff.stats", { added: stats.added, removed: stats.removed })}</span>
        </>
      }
    >
      <DiffBlock unifiedDiff={entry.unifiedDiff} />
    </Collapsible>
  );
}

function ExchangeView({ entry }: { entry: ChatAgentExchangeEntry }): ReactElement {
  const { t } = useI18n();
  return (
    <div className={cx("rounded-xl border-2 border-lavender/60 bg-lavender/10 px-3 py-2", toneClass("lavender"))}>
      <div className="mb-1 flex items-center gap-2 text-[12px] font-extrabold text-lavender-deep">
        <ArrowLeftRight size={14} aria-hidden="true" />
        {t(entry.direction === "to" ? "chat.exchange.to" : "chat.exchange.from", { name: entry.peerLabel })}
        <GuildBadge size="sm" tone="lavender" variant="outline" className="ms-auto">
          {t(`projectTalk.mode.${entry.mode}`)}
        </GuildBadge>
      </div>
      <MarkdownLite text={entry.text} />
    </div>
  );
}

function CommandResultView({ entry }: { entry: ChatCommandResultEntry }): ReactElement {
  const tone = RESULT_TONE[entry.tone];
  return (
    <div className={cx("flex items-start gap-2 rounded-xl border-2 border-[var(--tone)] bg-parchment-elevated px-3 py-2", toneClass(tone))}>
      <Terminal size={15} aria-hidden="true" className="mt-0.5 flex-none text-[var(--tone-deep)]" />
      <div className="min-w-0">
        <code className="font-mono text-[12px] font-bold text-ink">{entry.commandLabel}</code>
        <p className="text-[13px] text-ink-soft">{entry.text}</p>
      </div>
    </div>
  );
}

export function ChatEntryCard({ entry }: { entry: ChatEntry }): ReactElement {
  switch (entry.kind) {
    case "message":
      return <MessageView entry={entry} />;
    case "tool_call":
      return <ToolCallView entry={entry} />;
    case "diff":
      return <DiffView entry={entry} />;
    case "agent_exchange":
      return <ExchangeView entry={entry} />;
    case "command_result":
      return <CommandResultView entry={entry} />;
  }
}
