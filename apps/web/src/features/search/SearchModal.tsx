/** Search over chats, turns, the whiteboard and messages between agents, with the conversation around a hit beside the list. */
import { SEARCH_KINDS, SEARCH_MAX_LENGTH } from "@acr/shared-types";
import type { ProjectId, SearchHit, SearchKind } from "@acr/shared-types";
import { ArrowLeftRight, ArrowUpRight, ClipboardList, MessageSquare, Play, RefreshCw, ScrollText, Search } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { KeyboardEvent, ReactElement } from "react";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { findPod, findSeat, useGuildStore, useUiStore } from "../../stores";
import { GuildButton, GuildModal, GuildSelect, GuildTextField, cx } from "../../ui";
import type { ProjectShowcaseNavigator } from "../project-showcase";
import { ChatEntryCard } from "../shared/ChatEntryCard";
import { FilterPills } from "../shared/FilterPills";
import { useFormatters } from "../shared/format";
import { useClientQuery } from "../shared/useClientQuery";
import type { PagedQuery } from "../shared/usePagedQuery";
import { usePagedQuery } from "../shared/usePagedQuery";
import { snippetParts } from "./snippet";

const TYPING_PAUSE_MS = 250;
const PAGE = 30;
const AROUND = 8;
const ALL = "all";
type KindFilter = SearchKind | typeof ALL;
const KIND_FILTERS: readonly KindFilter[] = [ALL, ...SEARCH_KINDS];

const KIND_ICON: Readonly<Record<SearchKind, LucideIcon>> = { chat: MessageSquare, turn: Play, whiteboard: ScrollText, quest: ClipboardList, message: ArrowLeftRight };

function Snippet({ hit, className }: { hit: SearchHit; className?: string }): ReactElement {
  return (
    <span className={cx("text-[12.5px] leading-snug text-ink-soft", className)}>
      {snippetParts(hit.snippet, hit.ranges).map((part, index) =>
        part.hit ? (
          <mark key={index} className="rounded-sm bg-amber-hi/60 px-px font-bold text-ink">
            {part.text}
          </mark>
        ) : (
          part.text
        ),
      )}
    </span>
  );
}

function HitPreview({ hit, navigator, onDone }: { hit: SearchHit; navigator: ProjectShowcaseNavigator; onDone: () => void }): ReactElement {
  const { t } = useI18n();
  const snapshot = useGuildStore((state) => state.snapshot);
  const seat = findSeat(snapshot, hit.seatId);
  const pod = findPod(snapshot, hit.projectId);
  const targetRef = useRef<HTMLDivElement>(null);
  const { threadKey, entryId } = hit;
  const around = useClientQuery(`around:${threadKey ?? ""}:${entryId ?? ""}`, threadKey !== null && entryId !== null, (client) =>
    client.chatHistoryAround({ threadKey: threadKey ?? "", entryId: entryId ?? "", before: AROUND, after: AROUND }),
  );
  const entries = around.data?.entries ?? [];
  useEffect(() => {
    targetRef.current?.scrollIntoView({ block: "center" });
  }, [around.data]);

  const board = hit.kind === "whiteboard" || hit.kind === "quest";
  const open =
    board && pod
      ? () => useUiStore.getState().openWhiteboard(pod.id)
      : seat && seat.lifecycleState !== "retired"
        ? () => navigator.openSeat(seat.seatId)
        : pod
          ? () => navigator.openProjectTalk(pod.id)
          : null;
  const name = board ? t("hud.whiteboard") : (seat?.displayName ?? pod?.name ?? "");

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-w-0 items-center gap-2 border-b border-gold/30 pb-2">
        <span className="pcr-display min-w-0 flex-1 truncate text-[14px] text-ink">{hit.title}</span>
        {open ? (
          <GuildButton
            size="xs"
            variant="sky"
            trailingIcon={<ArrowUpRight />}
            onClick={() => {
              onDone();
              open();
            }}
          >
            {t("search.open", { name })}
          </GuildButton>
        ) : null}
      </div>
      <div className="pcr-scroll flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto py-2 pe-1 ps-0.5">
        {entries.length === 0 ? (
          <p className="whitespace-pre-wrap">
            <Snippet hit={hit} className="text-[13.5px] text-ink" />
          </p>
        ) : (
          entries.map((entry) => {
            const target = entry.id === entryId;
            return (
              <div key={entry.id} ref={target ? targetRef : undefined} className={cx("flex flex-col rounded-2xl", target ? "bg-amber-hi/20 p-1.5 ring-2 ring-gold" : "opacity-85")}>
                <ChatEntryCard entry={entry} />
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

export function searchEmptyNote(pages: Pick<PagedQuery<SearchHit>, "items" | "hasMore" | "incomplete" | "loading">) {
  if (pages.items.length > 0 || (pages.incomplete && pages.hasMore)) return null;
  return pages.loading ? "common.loading" : "search.none";
}

export function SearchContinuation({ pages }: { pages: Pick<PagedQuery<SearchHit>, "hasMore" | "incomplete" | "loading" | "loadMore"> }): ReactElement {
  const { t } = useI18n();
  return (
    <>
      {pages.hasMore ? (
        <li className="pt-1 text-center">
          <GuildButton size="xs" variant="ghost" loading={pages.loading} onClick={pages.loadMore}>
            {t("history.more")}
          </GuildButton>
        </li>
      ) : null}
      {pages.incomplete ? <li className="px-2.5 py-1 text-[11.5px] text-ink-muted">{t("search.incomplete")}</li> : null}
    </>
  );
}

function SearchBody({ navigator, onDone }: { navigator: ProjectShowcaseNavigator; onDone: () => void }): ReactElement {
  const { t } = useI18n();
  const { relative } = useFormatters();
  const listId = useId();
  const snapshot = useGuildStore((state) => state.snapshot);
  const supported = useGuildStore((state) => state.capabilities.historySearch);
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<KindFilter>(ALL);
  const [projectId, setProjectId] = useState<ProjectId | typeof ALL>(ALL);
  const [chosen, setChosen] = useState<string | null>(null);
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(text.trim()), TYPING_PAUSE_MS);
    return () => window.clearTimeout(timer);
  }, [text]);

  const pages = usePagedQuery<SearchHit>(`search:${kind}:${projectId}:${query}`, supported && query !== "", (client, cursor) =>
    client.searchHistory({
      query,
      ...(projectId === ALL ? {} : { projectId }),
      ...(kind === ALL ? {} : { kinds: [kind] }),
      ...(cursor === undefined ? {} : { cursor }),
      limit: PAGE,
    }),
  );
  const hits = pages.items;
  const selected = hits.find(({ id }) => id === chosen) ?? hits[0] ?? null;
  const selectedRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: "nearest" });
  }, [selected?.id]);

  const step = (event: KeyboardEvent): void => {
    const delta = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (delta === 0 || hits.length === 0) return;
    event.preventDefault();
    const next = hits[Math.min(hits.length - 1, Math.max(0, hits.findIndex(({ id }) => id === selected?.id) + delta))];
    if (next) setChosen(next.id);
  };

  const projects = useMemo(() => (snapshot?.projects ?? []).filter((pod) => pod.orphanedAt === null), [snapshot]);
  const emptyNote = searchEmptyNote(pages);
  const note = query === "" ? null : pages.error ?? (emptyNote === null ? null : t(emptyNote));

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <GuildTextField
          autoFocus
          className="min-w-[16rem] flex-1"
          aria-label={t("search.title")}
          placeholder={t("search.placeholder")}
          leadingIcon={<Search size={16} />}
          value={text}
          maxLength={SEARCH_MAX_LENGTH}
          autoComplete="off"
          spellCheck={false}
          role="combobox"
          aria-expanded={hits.length > 0}
          aria-controls={listId}
          onValueChange={setText}
          onKeyDown={step}
        />
        {projects.length > 1 ? (
          <GuildSelect<string>
            size="sm"
            className="w-48"
            aria-label={t("search.project")}
            value={projectId}
            options={[{ value: ALL, label: t("search.project.all") }, ...projects.map((pod) => ({ value: pod.id, label: pod.name }))]}
            onChange={setProjectId}
          />
        ) : null}
        <FilterPills<KindFilter> aria-label={t("search.kind")} value={kind} onChange={setKind} items={KIND_FILTERS.map((id) => ({ id, label: t(`search.kind.${id}`) }))} />
      </div>
      <div className="grid min-h-0 flex-1 gap-3 md:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]">
        <div className="flex min-h-0 min-w-0 flex-col">
          {note === null ? (
            <ul id={listId} aria-label={t("search.results")} className="pcr-scroll flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto pe-1">
              {hits.map((hit) => {
                const Icon = KIND_ICON[hit.kind];
                const current = hit.id === selected?.id;
                const where = [findSeat(snapshot, hit.seatId)?.displayName, findPod(snapshot, hit.projectId)?.name].filter(Boolean).join(" · ");
                return (
                  <li key={hit.id}>
                    <button
                      ref={current ? selectedRef : undefined}
                      type="button"
                      aria-current={current || undefined}
                      onClick={() => setChosen(hit.id)}
                      className={cx(
                        "flex w-full min-w-0 flex-col gap-0.5 rounded-xl border-[1.5px] px-2.5 py-1.5 text-start focus-visible:outline-2 focus-visible:outline-sky in-data-[guild-theme=cyberpunk]:rounded-none",
                        current ? "border-gold-deep bg-vellum" : "border-transparent hover:bg-vellum/60",
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-ink-muted">
                        <Icon size={13} aria-hidden="true" className="flex-none" />
                        <span className="min-w-0 flex-1 truncate font-bold">{where === "" ? hit.title : where}</span>
                        <span className="flex-none">{relative(hit.at)}</span>
                      </span>
                      <Snippet hit={hit} className="line-clamp-2" />
                    </button>
                  </li>
                );
              })}
              <SearchContinuation pages={pages} />
            </ul>
          ) : (
            <div className="flex flex-col items-center gap-2 py-8 text-center text-[13px] text-ink-muted">
              <p>{note}</p>
              {pages.error !== null ? (
                <GuildButton size="xs" variant="ghost" leadingIcon={<RefreshCw />} onClick={pages.reload}>
                  {t("common.retry")}
                </GuildButton>
              ) : null}
            </div>
          )}
        </div>
        <div className="hidden min-h-0 min-w-0 flex-col border-gold/30 md:flex md:border-s md:ps-3">
          {selected ? <HitPreview key={selected.id} hit={selected} navigator={navigator} onDone={onDone} /> : null}
        </div>
      </div>
    </div>
  );
}

export default function SearchModal({ navigator }: { navigator: ProjectShowcaseNavigator }): ReactElement {
  const { t } = useI18n();
  const open = useUiStore((state) => state.searchOpen);
  const setSearchOpen = useUiStore((state) => state.setSearchOpen);
  const close = (): void => setSearchOpen(false);
  return (
    <GuildModal open={open} onClose={close} size="xl" fixedHeight title={t("search.title")} emblem={<Search size={22} aria-hidden="true" />} bodyClassName="flex h-full min-h-0 flex-col">
      <SearchBody navigator={navigator} onDone={close} />
    </GuildModal>
  );
}
