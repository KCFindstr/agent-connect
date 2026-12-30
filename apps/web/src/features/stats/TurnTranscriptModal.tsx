/** Everything one turn did, read from the CLI's own session, or from what this app recorded. */
import type { SeatInstance, TranscriptItem, TurnRow, TurnTranscript } from "@acr/shared-types";
import { Brain, FileDiff, RefreshCw, ShieldCheck, Wrench } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { GuildBadge, GuildButton, GuildModal, cx } from "../../ui";
import { IsolatedLabel } from "../shared/bidiSafe";
import { Collapsible } from "../shared/Collapsible";
import { DiffBlock, DiffStatCounts, diffStats } from "../shared/DiffBlock";
import { MarkdownLite } from "../shared/MarkdownLite";
import { OakConsole } from "../shared/OakConsole";
import { useClientQuery } from "../shared/useClientQuery";
import { RISK_TONE } from "./riskTone";

const ONE_LINE = 160;

function firstLine(text: string): string {
  const line = text.trimStart().split("\n", 1)[0] ?? "";
  return line.length > ONE_LINE ? `${line.slice(0, ONE_LINE)}…` : line;
}

/** Reasoning and tool names come from the CLI, so they are shown as plain text. */
function Item({ item, agent }: { item: TranscriptItem; agent: string }): ReactElement {
  const { t } = useI18n();
  switch (item.kind) {
    case "user":
    case "agent_message": {
      const prompt = item.kind === "user";
      return (
        <div className={cx("flex max-w-[92%] flex-col gap-1", prompt ? "items-end self-end" : "self-start")}>
          <span className="px-1 text-[11px] font-bold leading-none text-ink-muted">{prompt ? t("transcript.prompt") : <IsolatedLabel text={agent} />}</span>
          <div className={cx("min-w-0 rounded-2xl border-2 px-2.5 py-1.5 shadow-xs [overflow-wrap:anywhere]", prompt ? "rounded-br-md border-sky/60 bg-sky/10" : "rounded-bl-md border-gold/50 bg-parchment-elevated")}>
            <MarkdownLite text={item.text} {...(prompt ? { typed: {} } : {})} />
          </div>
        </div>
      );
    }
    case "reasoning_summary":
      return (
        <Collapsible
          header={
            <>
              <Brain size={13} aria-hidden="true" className="flex-none text-lavender-deep" />
              <span className="flex-none text-[12.5px] font-bold text-ink">{t("transcript.reasoning")}</span>
              <span className="min-w-0 truncate text-[12.5px] text-ink-muted"><IsolatedLabel text={firstLine(item.text)} /></span>
            </>
          }
        >
          <MarkdownLite text={item.text} />
        </Collapsible>
      );
    case "tool_call":
      return (
        <Collapsible
          header={
            <>
              <Wrench size={13} aria-hidden="true" className="flex-none text-oak" />
              <code className="max-w-[45%] flex-none truncate font-mono text-[12px] font-bold text-ink"><IsolatedLabel text={item.name} /></code>
              {item.input === null ? null : <span className="min-w-0 truncate font-mono text-[11.5px] text-ink-muted"><IsolatedLabel text={firstLine(item.input)} /></span>}
            </>
          }
        >
          {item.input === null ? null : <OakConsole label={t("chat.tool.input")} wrap>{item.input}</OakConsole>}
          {item.output === null ? <p className="text-[12.5px] text-ink-muted">{t("transcript.noOutput")}</p> : <OakConsole label={t("chat.tool.output")} wrap>{item.output}</OakConsole>}
        </Collapsible>
      );
    case "file_change": {
      const diffSource = item.diff ?? item.summary;
      const stats = diffSource !== null ? diffStats(diffSource) : null;
      const title = item.path ?? t("chat.diff.changes");
      const fileCountLabel =
        stats !== null && stats.files !== null && (item.path === null || stats.files > 1)
          ? t(stats.files === 1 ? "changes.files.one" : "changes.files", { count: stats.files })
          : null;
      if (stats?.isSummaryOnly) {
        return (
          <div className="flex w-fit max-w-full flex-wrap items-center gap-x-2 gap-y-1 self-start rounded-xl border-[1.5px] border-gold/60 bg-parchment-elevated px-2 py-0.5 shadow-xs">
            <FileDiff size={13} aria-hidden="true" className="flex-none text-mint-deep" />
            <span className="min-w-0 truncate font-mono text-[12px] font-bold text-ink"><IsolatedLabel text={title} /></span>
            {fileCountLabel ? (
              <span className="flex-none text-[11.5px] font-semibold text-ink-muted">· {fileCountLabel}</span>
            ) : null}
            <DiffStatCounts added={stats.added} removed={stats.removed} className="flex-none" />
          </div>
        );
      }
      const summaryStats = item.summary !== null ? diffStats(item.summary) : null;
      const showSummaryNote = item.summary !== null && !summaryStats?.isSummaryOnly;
      return (
        <Collapsible
          header={
            <>
              <FileDiff size={13} aria-hidden="true" className="flex-none text-mint-deep" />
              <span className="min-w-0 truncate font-mono text-[12px] font-bold text-ink"><IsolatedLabel text={item.path ?? t("transcript.files")} /></span>
              {fileCountLabel ? (
                <span className="flex-none text-[11.5px] font-semibold text-ink-muted">· {fileCountLabel}</span>
              ) : null}
              {stats !== null && (item.diff !== null || summaryStats?.isSummaryOnly) ? (
                <DiffStatCounts added={stats.added} removed={stats.removed} className="flex-none" />
              ) : null}
              {showSummaryNote ? <span className="min-w-0 truncate text-[12.5px] text-ink-muted"><IsolatedLabel text={firstLine(item.summary!)} /></span> : null}
            </>
          }
        >
          {item.diff === null ? <p className="text-[12.5px] text-ink-muted">{t("transcript.noDiff")}</p> : <DiffBlock unifiedDiff={item.diff} />}
        </Collapsible>
      );
    }
    case "approval":
      return (
        <div className="flex w-fit max-w-full min-w-0 flex-wrap items-center gap-2 self-start rounded-xl border-[1.5px] border-gold/60 bg-gold/8 px-2 py-1">
          <ShieldCheck size={14} aria-hidden="true" className="flex-none text-gold-deep" />
          <span className="min-w-0 text-[12.5px] text-ink [overflow-wrap:anywhere]"><IsolatedLabel text={item.title} /></span>
          {item.risk === null ? null : <GuildBadge size="sm" tone={RISK_TONE[item.risk]} variant="outline" className="min-h-0 px-1.5 py-0.5 text-[10px]">{t(`approvals.risk.${item.risk}`)}</GuildBadge>}
          <span className="text-[12px] font-bold text-ink-soft">{item.chosen === null ? t("transcript.unanswered") : t(`history.chosen.${item.chosen}`)}</span>
        </div>
      );
  }
}

function Transcript({ transcript, agent }: { transcript: TurnTranscript; agent: string }): ReactElement {
  const { t } = useI18n();
  return (
    <>
      <p className="text-[12px] leading-snug text-ink-muted">
        {transcript.source === "app" ? t("transcript.source.app") : t("transcript.source.cli", { cli: t(`settings.harness.name.${transcript.source}`) })}
        {transcript.truncated ? ` ${t("transcript.truncated")}` : ""}
      </p>
      {transcript.items.length === 0 ? (
        <p className="py-6 text-center text-[13px] text-ink-muted">{t("transcript.empty")}</p>
      ) : (
        <ol className="flex min-w-0 flex-col gap-2">
          {transcript.items.map((item, index) => (
            <li key={index} className="flex min-w-0 flex-col"><Item item={item} agent={agent} /></li>
          ))}
        </ol>
      )}
    </>
  );
}

function Body({ turn, agent }: { turn: TurnRow; agent: string }): ReactElement {
  const { t } = useI18n();
  const query = useClientQuery(`transcript:${turn.opId}`, true, (client) => client.readTurnTranscript({ opId: turn.opId }));
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {query.error === null ? null : (
        <p role="alert" className="flex flex-wrap items-center gap-2 text-[12.5px] text-rose-deep">
          <span className="min-w-0">{query.error}</span>
          <GuildButton size="xs" variant="ghost" leadingIcon={<RefreshCw />} onClick={query.reload}>{t("common.refresh")}</GuildButton>
        </p>
      )}
      {query.data === null ? query.loading ? <p role="status" className="text-[12.5px] text-ink-muted">{t("data.reading")}</p> : null : <Transcript transcript={query.data} agent={agent} />}
    </div>
  );
}

export interface TurnTranscriptModalProps {
  /** The turn to read, null while closed. */
  turn: TurnRow | null;
  seat: SeatInstance | null;
  onClose: () => void;
}

export function TurnTranscriptModal({ turn, seat, onClose }: TurnTranscriptModalProps): ReactElement {
  const { t } = useI18n();
  const agent = seat?.displayName ?? t("history.by.gone");
  return (
    <GuildModal open={turn !== null} onClose={onClose} size="lg" fixedHeight title={t("transcript.title", { name: agent })}>
      {turn === null ? null : <Body turn={turn} agent={agent} />}
    </GuildModal>
  );
}
