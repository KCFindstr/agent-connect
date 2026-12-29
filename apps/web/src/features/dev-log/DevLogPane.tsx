/**
 * The developer log: backend entries, requests and page errors, newest first and live until paused.
 * A workbench tab, or a dialog where there is no workbench. Needs desktop authority to read.
 */
import type { DevLogEntry, DevLogLevel, DevLogQuery, DevLogSource } from "@acr/shared-types";
import { Download, Pause, Play, ScrollText, Search, Trash2 } from "lucide-react";
import type { ReactElement } from "react";
import { memo, useCallback, useEffect, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { toDaemonClientError } from "../../services";
import { useGuildStore, useUiStore } from "../../stores";
import { getClient } from "../../stores/guild/support";
import type { ToneName } from "../../ui";
import { GuildButton, GuildModal, GuildSelect, GuildTextField, cx, pushToast, toneClass } from "../../ui";
import { downloadText } from "../shared/download";
import { FilterPills } from "../shared/FilterPills";
import { openWorkbenchView } from "../workbench/workbenchOpeners";
import { addNewerEntries, addOlderEntries, logFileName, readAllEntries, toJsonLines } from "./devLogModel";
import { useDevModeOn } from "./useClientLogReport";

const PAGE = 200;
const FOLLOW_MS = 2_000;
const TYPING_MS = 250;
/** What the daemon keeps in memory. */
const MAX_EXPORT = 2_000;

const LEVELS: readonly DevLogLevel[] = ["error", "warn", "info", "debug"];
const LEVEL_TONE: Readonly<Record<DevLogLevel, ToneName>> = { error: "rose", warn: "gold", info: "sky", debug: "neutral" };
const SOURCES: readonly (DevLogSource | "all")[] = ["all", "daemon", "request", "client"];

const LogRow = memo(function LogRow({ entry, open, onToggle }: { entry: DevLogEntry; open: boolean; onToggle: (seq: number) => void }): ReactElement {
  const { t, locale } = useI18n();
  const at = new Date(entry.at);
  const fields = Object.entries(entry.fields ?? {});
  return (
    <li className={cx("border-b border-gold/20 text-[12px]", toneClass(LEVEL_TONE[entry.level]))}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => onToggle(entry.seq)}
        className="flex w-full cursor-pointer items-baseline gap-2 px-2 py-1 text-start hover:bg-vellum/70 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-sky"
      >
        <time dateTime={entry.at} className="pcr-tabular flex-none font-mono text-[11px] text-ink-muted">
          {at.toLocaleTimeString(locale, { hour12: false })}
        </time>
        <span className="flex-none text-[11px] font-extrabold text-[var(--tone-deep,var(--tone))]">{t(`setting.dev.logLevel.${entry.level}`)}</span>
        <span className={cx("min-w-0 flex-1 text-ink", open ? "break-words" : "truncate")}>{entry.message}</span>
      </button>
      {open ? (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 px-2 pb-2 font-mono text-[11.5px]">
          {[["target", entry.target] as const, ["at", entry.at] as const, ...fields].map(([name, value]) => (
            <div key={name} className="contents">
              <dt className="text-ink-muted">{name}</dt>
              <dd className="min-w-0 break-all text-ink">{String(value)}</dd>
            </div>
          ))}
        </dl>
      ) : null}
    </li>
  );
});

export function DevLogView(): ReactElement {
  const { t } = useI18n();
  const canRead = useGuildStore((state) => state.capabilities.devLog);
  const epoch = useGuildStore((state) => state.confirmedEpoch);
  const sessionGen = useGuildStore((state) => state.sessionGen);
  const [source, setSource] = useState<DevLogSource | "all">("all");
  const [level, setLevel] = useState<DevLogLevel>("info");
  const [typed, setTyped] = useState("");
  const [text, setText] = useState("");
  const [following, setFollowing] = useState(true);
  const [entries, setEntries] = useState<readonly DevLogEntry[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openSeqs, setOpenSeqs] = useState<ReadonlySet<number>>(new Set());
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  /** Answers to an earlier filter or connection are dropped. */
  const runRef = useRef(0);

  useEffect(() => {
    const timer = window.setTimeout(() => setText(typed.trim()), TYPING_MS);
    return () => window.clearTimeout(timer);
  }, [typed]);

  const read = useCallback(
    (extra: Pick<DevLogQuery, "afterSeq" | "beforeSeq">, limit = PAGE) =>
      getClient().readDevLog({ level, limit, ...(source === "all" ? {} : { source }), ...(text ? { text } : {}), ...extra }),
    [level, source, text],
  );

  useEffect(() => {
    const run = ++runRef.current;
    if (!canRead || epoch === null) return;
    setLoaded(false);
    void read({}).then(
      (page) => {
        if (run !== runRef.current) return;
        setEntries(page.entries);
        setHasMore(page.hasMore);
        setOpenSeqs(new Set());
        setError(null);
        setLoaded(true);
      },
      (caught: unknown) => {
        if (run !== runRef.current) return;
        setError(toDaemonClientError(caught).message);
        setLoaded(true);
      },
    );
  }, [canRead, epoch, sessionGen, read]);

  useEffect(() => {
    if (!following || !loaded || !canRead || epoch === null) return undefined;
    let timer: number;
    const run = runRef.current;
    const next = async (): Promise<void> => {
      if (document.visibilityState === "visible") {
        try {
          const page = await read({ afterSeq: entriesRef.current.at(-1)?.seq ?? 0 });
          if (run !== runRef.current) return;
          setEntries((shown) => addNewerEntries(shown, page.entries));
          setError(null);
        } catch (caught) {
          if (run !== runRef.current) return;
          setError(toDaemonClientError(caught).message);
        }
      }
      timer = window.setTimeout(() => void next(), FOLLOW_MS);
    };
    timer = window.setTimeout(() => void next(), FOLLOW_MS);
    return () => window.clearTimeout(timer);
  }, [following, loaded, canRead, epoch, read]);

  const toggle = useCallback((seq: number) => {
    setOpenSeqs((current) => {
      const next = new Set(current);
      if (!next.delete(seq)) next.add(seq);
      return next;
    });
  }, []);

  const fail = (caught: unknown): void => {
    pushToast({ tone: "danger", message: toDaemonClientError(caught).message });
  };

  const loadOlder = async (): Promise<void> => {
    const run = runRef.current;
    try {
      const page = await read({ beforeSeq: entriesRef.current[0]?.seq });
      if (run !== runRef.current) return;
      setEntries((shown) => addOlderEntries(shown, page.entries));
      setHasMore(page.hasMore);
    } catch (caught) {
      fail(caught);
    }
  };

  const exportAll = async (): Promise<void> => {
    try {
      const all = await readAllEntries((beforeSeq) => read(beforeSeq === undefined ? {} : { beforeSeq }), MAX_EXPORT);
      downloadText(toJsonLines(all), logFileName(new Date()), "application/x-ndjson");
    } catch (caught) {
      fail(caught);
    }
  };

  const clear = async (): Promise<void> => {
    try {
      await getClient().clearDevLog();
      setEntries([]);
      setHasMore(false);
    } catch (caught) {
      fail(caught);
    }
  };

  const FollowIcon = following ? Pause : Play;
  const followLabel = t(following ? "devLog.pause" : "devLog.follow");
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <FilterPills<DevLogSource | "all">
        aria-label={t("devLog.filter")}
        value={source}
        onChange={setSource}
        items={SOURCES.map((id) => ({ id, label: t(`devLog.filter.${id}`) }))}
        className="flex-none"
      />
      <div className="flex flex-none flex-wrap items-center gap-1.5">
        <GuildTextField size="sm" type="search" value={typed} onValueChange={setTyped} aria-label={t("devLog.search")} placeholder={t("devLog.search")} leadingIcon={<Search size={13} />} className="min-w-32 flex-1" />
        <GuildSelect<DevLogLevel> size="sm" aria-label={t("devLog.level")} value={level} onChange={setLevel} options={LEVELS.map((value) => ({ value, label: t(`setting.dev.logLevel.${value}`) }))} className="flex-none" />
        <GuildButton size="xs" variant="ghost" iconOnly aria-label={followLabel} title={followLabel} onClick={() => setFollowing((value) => !value)}>
          <FollowIcon />
        </GuildButton>
        <GuildButton size="xs" variant="ghost" iconOnly aria-label={t("devLog.export")} title={t("devLog.export")} disabled={entries.length === 0} onClick={() => void exportAll()}>
          <Download />
        </GuildButton>
        <GuildButton size="xs" variant="ghost" iconOnly aria-label={t("devLog.clear")} title={t("devLog.clear")} disabled={entries.length === 0} onClick={() => void clear()}>
          <Trash2 />
        </GuildButton>
      </div>
      {error ? <p role="alert" className="flex-none text-[12px] text-rose-deep">{error}</p> : null}
      <div data-scroll-id="dev-log" className="pcr-scroll min-h-0 flex-1 overflow-y-auto rounded-xl border border-gold/40 bg-parchment-elevated">
        {entries.length === 0 ? (
          <p className="py-10 text-center text-[13px] text-ink-muted">{t(loaded ? "devLog.empty" : "common.loading")}</p>
        ) : (
          <ol aria-label={t("workbench.rail.devLog")}>
            {[...entries].reverse().map((entry) => (
              <LogRow key={entry.seq} entry={entry} open={openSeqs.has(entry.seq)} onToggle={toggle} />
            ))}
          </ol>
        )}
        {hasMore && entries.length > 0 ? (
          <div className="flex justify-center p-2">
            <GuildButton size="xs" variant="ghost" onClick={() => void loadOlder()}>{t("devLog.older")}</GuildButton>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** The workbench tab. A saved one may come back on a device that lost the right to read. */
export function DevLogPane(): ReactElement {
  const { t } = useI18n();
  const canRead = useGuildStore((state) => state.capabilities.devLog);
  if (!canRead) return <p role="status" className="p-4 text-center text-[13px] text-ink-muted">{t("workbench.pane.unavailable")}</p>;
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden px-3 py-2.5">
      <DevLogView />
    </div>
  );
}

/** The way in from the developer settings. */
export function DevLogPanel(): ReactElement | null {
  const { t } = useI18n();
  const canRead = useGuildStore((state) => state.capabilities.devLog);
  const on = useDevModeOn();
  const [open, setOpen] = useState(false);
  if (!canRead || !on) return null;
  return (
    <>
      <GuildButton
        size="sm"
        variant="gold"
        leadingIcon={<ScrollText />}
        className="self-start"
        onClick={() => {
          const ui = useUiStore.getState();
          if (ui.pocketHosted) {
            setOpen(true);
            return;
          }
          ui.setSettingsOpen(false);
          openWorkbenchView("dev_log");
        }}
      >
        {t("devLog.open")}
      </GuildButton>
      <GuildModal open={open} onClose={() => setOpen(false)} size="full" fixedHeight title={t("workbench.rail.devLog")}>
        <div className="flex h-[calc(100dvh_-_9rem)] min-h-0 flex-col">{open ? <DevLogView /> : null}</div>
      </GuildModal>
    </>
  );
}
