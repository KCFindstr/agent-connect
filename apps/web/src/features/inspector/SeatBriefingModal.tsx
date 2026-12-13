/** Everything the app hands to one agent when it starts its CLI: instructions, tools, command line, model and project files. */
import type { BriefingText, RejectionCode, SeatBriefingSnapshot, SeatInstance } from "@acr/shared-types";
import { ClipboardCopy, FileText, FolderTree, RefreshCw, ScrollText, Terminal, Wrench } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useId, useState } from "react";

import type { TranslateFn } from "../../i18n";
import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import type { GuildTabItem } from "../../ui";
import { GuildBadge, GuildButton, GuildModal, GuildTabPanel, GuildTabs, pushToast } from "../../ui";
import { writeClipboardText } from "../shared/clipboard";
import { formatBytes } from "../shared/format";
import { useClientQuery } from "../shared/useClientQuery";

type Which = "current" | "next";

function Block({ title, icon, actions, children }: { title: string; icon: ReactNode; actions?: ReactNode; children: ReactNode }): ReactElement {
  return (
    <section className="flex min-w-0 flex-col gap-1.5 rounded-2xl border-2 border-gold/40 bg-parchment-elevated px-3 py-2.5">
      <div className="flex min-w-0 items-center gap-2">
        <span aria-hidden="true" className="flex-none text-sky-deep">{icon}</span>
        <h3 className="pcr-display min-w-0 flex-1 text-[13.5px] text-ink">{title}</h3>
        {actions}
      </div>
      {children}
    </section>
  );
}

function TextBlock({ title, value, empty }: { title: string; value: BriefingText | null; empty: string }): ReactElement {
  const { t } = useI18n();
  const copy = async (text: string): Promise<void> => {
    try {
      await writeClipboardText(text);
      pushToast({ tone: "success", title: t("data.copied") });
    } catch {
      pushToast({ tone: "danger", title: t("data.copyFailed") });
    }
  };
  return (
    <Block
      title={title}
      icon={<ScrollText size={15} />}
      actions={value === null ? null : <GuildButton size="xs" variant="ghost" leadingIcon={<ClipboardCopy />} onClick={() => void copy(value.text)}>{t("briefing.copy")}</GuildButton>}
    >
      {value === null ? (
        <p className="text-[12.5px] text-ink-muted">{empty}</p>
      ) : (
        <>
          <pre tabIndex={0} aria-label={title} className="max-h-72 min-w-0 overflow-auto whitespace-pre-wrap rounded-xl bg-vellum/70 px-2.5 py-2 font-mono text-[12px] leading-relaxed text-ink [overflow-wrap:anywhere] focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40">{value.text}</pre>
          {value.truncated ? <p className="text-[12px] text-ink-muted">{t("briefing.truncated")}</p> : null}
        </>
      )}
    </Block>
  );
}

function Fact({ label, value, mono = false }: { label: string; value: string | null; mono?: boolean }): ReactElement | null {
  if (value === null || value === "") return null;
  return (
    <div className="grid min-w-0 gap-x-3 sm:grid-cols-[9.5rem_minmax(0,1fr)]">
      <dt className="text-[12px] font-bold text-ink-muted">{label}</dt>
      <dd className={mono ? "min-w-0 font-mono text-[12px] text-ink [overflow-wrap:anywhere]" : "min-w-0 text-[12.5px] text-ink"}>{value}</dd>
    </div>
  );
}

function Pairs({ label, values }: { label: string; values: Record<string, string> }): ReactElement | null {
  const entries = Object.entries(values);
  if (entries.length === 0) return null;
  return (
    <div className="grid min-w-0 gap-x-3 sm:grid-cols-[9.5rem_minmax(0,1fr)]">
      <dt className="text-[12px] font-bold text-ink-muted">{label}</dt>
      <dd className="flex min-w-0 flex-col font-mono text-[12px] text-ink [overflow-wrap:anywhere]">
        {entries.map(([name, value]) => <span key={name}>{name}: {value}</span>)}
      </dd>
    </div>
  );
}

/** Quotes an argument that would not read as one word. */
function shown(argument: string): string {
  return argument === "" || /\s/.test(argument) ? JSON.stringify(argument) : argument;
}

function blockedReason(t: TranslateFn, code: RejectionCode): string {
  if (code === "CONFLICT") return t("briefing.blocked.conflict");
  return t("briefing.blocked.other", { code });
}

/** How the agent's questions reach you: the CLI's own prompt, this app's `world_ask_user`, or neither. */
function questionsText(t: TranslateFn, briefing: SeatBriefingSnapshot): string {
  if (briefing.asksQuestions === "native") return t("briefing.questions.native");
  const viaApp = briefing.tools.some((tool) => tool.name === "world_ask_user");
  if (briefing.asksQuestions === "plan_only") return t(viaApp ? "briefing.questions.planOrApp" : "briefing.questions.planOnly");
  return t(viaApp ? "briefing.questions.app" : "briefing.questions.unsupported");
}

function Snapshot({ briefing, harness }: { briefing: SeatBriefingSnapshot; harness: SeatInstance["harness"] }): ReactElement {
  const { t, locale } = useI18n();
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {briefing.blockedCode === null ? null : <p role="alert" className="rounded-xl border-2 border-rose/50 bg-rose/8 px-2.5 py-2 text-[12.5px] text-ink">{t("briefing.blocked", { reason: blockedReason(t, briefing.blockedCode) })}</p>}
      <TextBlock title={t("briefing.persona")} value={briefing.personaSection} empty={t("briefing.persona.none")} />
      <TextBlock title={t("briefing.world")} value={briefing.worldPrompt} empty={t("briefing.world.none")} />
      <Block title={t("briefing.tools")} icon={<Wrench size={15} />}>
        {briefing.tools.length === 0 ? (
          <p className="text-[12.5px] text-ink-muted">{t("briefing.tools.none")}</p>
        ) : (
          <ul className="flex min-w-0 flex-col">
            {briefing.tools.map((tool) => (
              <li key={tool.name} className="flex min-w-0 flex-col gap-0.5 border-t border-dashed border-gold/40 py-1.5 first:border-t-0">
                <span className="flex min-w-0 flex-wrap items-center gap-2">
                  <code className="font-mono text-[12.5px] font-bold text-ink">{tool.name}</code>
                  <GuildBadge size="sm" tone={tool.needsApproval ? "gold" : "mint"}>{t(tool.needsApproval ? "briefing.tools.asks" : "briefing.tools.free")}</GuildBadge>
                </span>
                <span className="text-[12px] leading-snug text-ink-soft">{tool.description}</span>
              </li>
            ))}
          </ul>
        )}
      </Block>
      <Block title={t("briefing.start")} icon={<Terminal size={15} />}>
        <dl className="flex min-w-0 flex-col gap-1.5">
          <Fact label={t("briefing.folder")} value={briefing.workingFolder ?? t("briefing.folder.later")} mono={briefing.workingFolder !== null} />
          <Fact label={t("briefing.program")} value={briefing.executableDisplayPath} mono />
          <Fact label={t("briefing.arguments")} value={briefing.arguments.map(shown).join(" ")} mono />
          <Fact label={t("briefing.environment")} value={briefing.environmentNames.join(", ")} mono />
          <Fact label={t("approvalMode.label")} value={t(`approvalMode.${briefing.approvalMode}`)} />
          <Pairs label={t("briefing.approvalSettings")} values={briefing.approvalSettings} />
          <Fact label={t("autonomyMode.label")} value={t(`autonomyMode.${briefing.autonomyMode}`)} />
          <Pairs label={t("briefing.autonomySettings")} values={briefing.autonomySettings} />
          <Fact label={t("briefing.sandbox")} value={briefing.sandbox} mono />
          {harness === "codex" && briefing.approvalMode !== "full_control" ? (
            <Fact label={t("briefing.shellNetwork")} value={t("briefing.shellNetwork.off")} />
          ) : null}
          <Fact label={t("briefing.trust")} value={t(`briefing.trust.${briefing.trustProfile}`)} />
          <Fact label={t("briefing.questions")} value={questionsText(t, briefing)} />
          <Fact label={t("briefing.codexMcp")} value={briefing.userCodexMcpServers.join(", ")} mono />
          {briefing.userClaudeMcpServers.length > 0 ? (
            <Fact label={t("briefing.claudeMcp")} value={briefing.userClaudeMcpServers.join(", ")} mono />
          ) : null}
          <Fact label={t("briefing.model")} value={briefing.requestedModel || t("agents.field.model.default")} mono />
          <Fact label={t("briefing.actualModel")} value={briefing.actualModel} mono />
          <Fact label={t("briefing.effort")} value={briefing.effort} />
          {briefing.actualEffort || briefing.effort ? (
            <Fact label={t("briefing.actualEffort")} value={briefing.actualEffort ?? t("briefing.unreported")} />
          ) : null}
          <Fact label={t("briefing.session")} value={briefing.nativeSessionId} mono />
        </dl>
        <p className="text-[12px] leading-snug text-ink-muted">{t("briefing.redacted")}</p>
      </Block>
      <Block title={t("briefing.files")} icon={<FolderTree size={15} />}>
        {briefing.projectInstructionFiles.length === 0 ? (
          <p className="text-[12.5px] text-ink-muted">{t(briefing.workingFolder === null ? "briefing.files.later" : "briefing.files.none")}</p>
        ) : (
          <ul className="flex min-w-0 flex-col">
            {briefing.projectInstructionFiles.map((file) => (
              <li key={file.relativePath} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 border-t border-dashed border-gold/40 py-1.5 first:border-t-0">
                <FileText size={13} aria-hidden="true" className="flex-none text-ink-muted" />
                <code className="min-w-0 font-mono text-[12.5px] text-ink [overflow-wrap:anywhere]">{file.relativePath}</code>
                <span className="text-[12px] text-ink-muted">{formatBytes(locale, file.bytes)}</span>
                {file.loaded ? null : <GuildBadge size="sm" tone="neutral">{t("briefing.files.notLoaded")}</GuildBadge>}
              </li>
            ))}
          </ul>
        )}
      </Block>
    </div>
  );
}

/** Mounted only while open. */
function Body({ seat }: { seat: SeatInstance }): ReactElement {
  const { t } = useI18n();
  const idBase = useId();
  const [which, setWhich] = useState<Which | null>(null);
  const query = useClientQuery(`briefing:${seat.seatId}`, true, (client) => client.getSeatBriefing(seat.seatId));
  const data = query.data;
  const tab: Which = which ?? (data !== null && data.current !== null ? "current" : "next");
  const items: GuildTabItem<Which>[] = [
    { id: "current", label: t("briefing.tab.current") },
    { id: "next", label: t("briefing.tab.next") },
  ];
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <GuildTabs idBase={idBase} items={items} value={tab} onChange={setWhich} aria-label={t("briefing.tabs")} className="min-w-0 flex-1" />
        <GuildButton size="xs" variant="ghost" iconOnly loading={query.loading} aria-label={t("common.refresh")} title={t("common.refresh")} onClick={query.reload}><RefreshCw /></GuildButton>
      </div>
      {query.error !== null ? <p role="alert" className="text-[12.5px] text-rose-deep">{query.error}</p> : null}
      {data === null && query.loading ? <p role="status" className="text-[12.5px] text-ink-muted">{t("data.reading")}</p> : null}
      <GuildTabPanel idBase={idBase} tabId="current" active={tab === "current"}>
        {data === null ? null : data.current === null ? <p className="text-[12.5px] text-ink-muted">{t("briefing.notRunning")}</p> : <Snapshot harness={seat.harness} briefing={data.current} />}
      </GuildTabPanel>
      <GuildTabPanel idBase={idBase} tabId="next" active={tab === "next"}>
        {data === null ? null : <Snapshot harness={seat.harness} briefing={data.nextLaunch} />}
      </GuildTabPanel>
    </div>
  );
}

/** The button that opens the page, hidden where the daemon does not offer it. */
export function SeatBriefingButton({ seat }: { seat: SeatInstance }): ReactElement | null {
  const { t } = useI18n();
  const supported = useGuildStore((state) => state.capabilities.seatBriefing);
  const [open, setOpen] = useState(false);
  if (!supported) return null;
  return (
    <>
      <GuildButton size="sm" variant="ghost" leadingIcon={<ScrollText />} className="self-start" onClick={() => setOpen(true)}>
        {t("briefing.open")}
      </GuildButton>
      <GuildModal open={open} onClose={() => setOpen(false)} size="lg" fixedHeight title={t("briefing.title", { name: seat.displayName })}>
        {open ? <Body seat={seat} /> : null}
      </GuildModal>
    </>
  );
}
