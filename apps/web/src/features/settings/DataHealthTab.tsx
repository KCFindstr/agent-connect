/** Where the app keeps its data, how much there is, and whether everything it needs works. */
import type { AppDiagnostics, CheckStatus, DiagnosticCheck, GrowingTable } from "@acr/shared-types";
import { ClipboardCopy, Database, HeartPulse, RefreshCw } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useState } from "react";

import type { TranslationKey } from "../../i18n";
import { en, useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { GuildBadge, GuildButton, pushToast } from "../../ui";
import type { ToneName } from "../../ui";
import { writeClipboardText } from "../shared/clipboard";
import { formatBytes, useFormatters } from "../shared/format";
import { useClientQuery } from "../shared/useClientQuery";
import { SettingsSection } from "./SettingsSection";

const STATUS_TONE: Readonly<Record<CheckStatus, ToneName>> = { ok: "mint", warning: "gold", failed: "rose", unavailable: "neutral" };
/** A name from the string table, or the daemon's own word when there is none. */
function useKnownName(): (key: string, fallback: string) => string {
  const { t } = useI18n();
  return (key, fallback) => (key in en ? t(key as TranslationKey) : fallback);
}

function Fact({ label, children, mono = false }: { label: string; children: ReactNode; mono?: boolean }): ReactElement {
  return (
    <div className="grid min-w-0 gap-x-3 sm:grid-cols-[10rem_minmax(0,1fr)]">
      <dt className="text-[12px] font-bold text-ink-muted">{label}</dt>
      <dd className={mono ? "min-w-0 font-mono text-[12px] text-ink [overflow-wrap:anywhere]" : "min-w-0 text-[12.5px] text-ink"}>{children}</dd>
    </div>
  );
}

function CheckRow({ check }: { check: DiagnosticCheck }): ReactElement {
  const { t } = useI18n();
  const known = useKnownName();
  const [scope, name = ""] = check.id.split(":");
  const label = name === "" ? known(`data.check.${check.id}`, check.id) : scope === "harness" ? known(`settings.harness.name.${name}`, name) : name;
  const detail = check.id === "data_directory" && check.status === "ok" ? null : check.detail;
  return (
    <li className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 border-t border-dashed border-gold/40 py-1.5 first:border-t-0">
      <GuildBadge size="sm" tone={STATUS_TONE[check.status]}>{t(`data.status.${check.status}`)}</GuildBadge>
      <span className="text-[12.5px] font-bold text-ink">{label}</span>
      {detail === null ? null : <span className="min-w-0 flex-1 basis-40 truncate font-mono text-[11.5px] text-ink-muted" title={detail}>{detail}</span>}
    </li>
  );
}

/** Folders the user's own Codex settings trust while this app still treats them as untrusted. */
export function CodexTrustRow({ folders }: { folders: readonly string[] }): ReactElement {
  const { t } = useI18n();
  return (
    <li className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 border-t border-dashed border-gold/40 py-1.5 first:border-t-0">
      <GuildBadge size="sm" tone={STATUS_TONE.warning}>{t("data.status.warning")}</GuildBadge>
      <span className="text-[12.5px] font-bold text-ink" title={t("data.codexTrust.hint")}>{t("data.codexTrust", { count: folders.length })}</span>
      <span className="min-w-0 flex-1 basis-40 truncate font-mono text-[11.5px] text-ink-muted" title={folders.join("\n")}>{folders.join(", ")}</span>
    </li>
  );
}

function TableRows({ tables }: { tables: readonly GrowingTable[] }): ReactElement {
  const { t, locale } = useI18n();
  const { relative } = useFormatters();
  const known = useKnownName();
  const count = new Intl.NumberFormat(locale);
  const rows = tables.filter(({ rows: n }) => n > 0).sort((a, b) => b.rows - a.rows);
  return (
    <div className="min-w-0 overflow-x-auto">
      <table className="w-full text-[12.5px] text-ink">
        <thead>
          <tr className="text-start text-[11.5px] text-ink-muted">
            <th scope="col" className="py-1 pe-3 text-start font-bold">{t("data.tables.what")}</th>
            <th scope="col" className="py-1 pe-3 text-end font-bold">{t("data.tables.rows")}</th>
            <th scope="col" className="py-1 text-end font-bold">{t("data.tables.oldest")}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ table, rows: n, oldestAt }) => (
            <tr key={table} className="border-t border-dashed border-gold/40">
              <th scope="row" className="py-1 pe-3 text-start font-normal">{known(`data.table.${table}`, table)}</th>
              <td className="pcr-tabular py-1 pe-3 text-end">{count.format(n)}</td>
              <td className="whitespace-nowrap py-1 text-end text-ink-muted">{relative(oldestAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Report({ report, loading, onReload }: { report: AppDiagnostics; loading: boolean; onReload: () => void }): ReactElement {
  const { t, locale } = useI18n();
  const [tablesOpen, setTablesOpen] = useState(false);
  const copy = async (): Promise<void> => {
    try {
      await writeClipboardText(JSON.stringify(report, null, 2));
      pushToast({ tone: "success", title: t("data.copied") });
    } catch {
      pushToast({ tone: "danger", title: t("data.copyFailed") });
    }
  };
  const size = (bytes: number | null): string => (bytes === null ? t("data.unknown") : formatBytes(locale, bytes));
  return (
    <>
      <SettingsSection
        title={t("data.health.title")}
        icon={<HeartPulse size={16} />}
        actions={
          <>
            <GuildButton size="xs" variant="ghost" leadingIcon={<ClipboardCopy />} onClick={() => void copy()}>{t("data.copy")}</GuildButton>
            <GuildButton size="xs" variant="ghost" iconOnly loading={loading} aria-label={t("common.refresh")} title={t("common.refresh")} onClick={onReload}><RefreshCw /></GuildButton>
          </>
        }
      >
        <ul className="flex min-w-0 flex-col">
          {report.checks.map((check) => <CheckRow key={check.id} check={check} />)}
          {report.codexTrustMismatch.count > 0 ? <CodexTrustRow folders={report.codexTrustMismatch.folders} /> : null}
        </ul>
      </SettingsSection>
      <SettingsSection title={t("data.storage.title")} icon={<Database size={16} />}>
        <dl className="flex min-w-0 flex-col gap-1.5">
          <Fact label={t("data.version")}>{report.appVersion === report.daemonVersion ? report.appVersion : t("data.version.both", { app: report.appVersion, daemon: report.daemonVersion })}</Fact>
          <Fact label={t("data.folder")} mono>{report.dataDir}</Fact>
          <Fact label={t("data.database")} mono>{report.databasePath}</Fact>
          <Fact label={t("data.size")}>{report.walBytes === null || report.walBytes === 0 ? size(report.databaseBytes) : t("data.size.wal", { size: size(report.databaseBytes), wal: size(report.walBytes) })}</Fact>
          {report.logPaths.length > 0 ? <Fact label={t("data.logs")} mono>{report.logPaths.join("\n")}</Fact> : null}
        </dl>
        <GuildButton size="xs" variant="ghost" className="self-start" aria-expanded={tablesOpen} onClick={() => setTablesOpen((value) => !value)}>
          {t(tablesOpen ? "data.tables.hide" : "data.tables.show")}
        </GuildButton>
        {tablesOpen ? <TableRows tables={report.growingTables} /> : null}
      </SettingsSection>
    </>
  );
}

export function DataHealthTab(): ReactElement {
  const { t } = useI18n();
  const supported = useGuildStore((state) => state.capabilities.diagnostics);
  const query = useClientQuery("diagnostics", supported, (client) => client.getDiagnostics());
  return (
    <>
      {query.error !== null ? (
        <p role="alert" className="flex flex-wrap items-center gap-2 text-[12.5px] text-rose-deep">
          {query.error}
          <GuildButton size="xs" variant="ghost" leadingIcon={<RefreshCw />} onClick={query.reload}>{t("common.refresh")}</GuildButton>
        </p>
      ) : null}
      {query.data === null ? query.loading ? <p role="status" className="text-[12.5px] text-ink-muted">{t("data.reading")}</p> : null : <Report report={query.data} loading={query.loading} onReload={query.reload} />}
    </>
  );
}
