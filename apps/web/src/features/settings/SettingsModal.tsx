/** Guildhouse Settings: pages on the left, one line per setting on the right, and a search over all of them. */
import type { LucideIcon } from "lucide-react";
import {
  Bot,
  Bug,
  ChevronLeft,
  ChevronRight,
  Code,
  Database,
  Gauge,
  Info,
  Keyboard,
  MessageSquare,
  Monitor,
  Palette,
  Play,
  Search,
  ShieldCheck,
  Smartphone,
  TentTree,
  Users,
  Volume2,
  X,
} from "lucide-react";
import type { KeyboardEvent, ReactElement, ReactNode } from "react";
import { useEffect, useRef, useState } from "react";

import { useViewport } from "../../hooks";
import { useI18n } from "../../i18n";
import type { CliSettingsTab, SettingsTab } from "../../stores";
import { usePromptPredictionStore, useSettingSpecs, useUiStore, useUpdateStore } from "../../stores";
import { CliLogo, CountBubble, GuildAssetIcon, GuildButton, GuildModal, GuildTextField, cx } from "../../ui";
import { SettingsPage, SettingsSearchResults, useVisiblePages } from "./SettingsPage";
import { ALL_SETTINGS_PAGES, SETTINGS_PAGES } from "./settingsLayout";

const PAGE_ICON: Readonly<Record<Exclude<SettingsTab, CliSettingsTab>, LucideIcon>> = {
  defaults: Bot,
  teamwork: Users,
  quota: Gauge,
  trust: ShieldCheck,
  appearance: Palette,
  guild: TentTree,
  chat: MessageSquare,
  code: Code,
  sound: Volume2,
  shortcuts: Keyboard,
  computer: Monitor,
  companion: Smartphone,
  data: Database,
  runtime: Play,
  developer: Bug,
  about: Info,
};

function PageIcon({ tab }: { tab: SettingsTab }): ReactElement {
  if (tab === "claude_code" || tab === "codex" || tab === "acp" || tab === "grok") return <CliLogo harness={tab} />;
  const Icon = PAGE_ICON[tab];
  return <Icon strokeWidth={2.2} aria-hidden="true" />;
}

function SearchField({ query, onChange }: { query: string; onChange: (query: string) => void }): ReactElement {
  const { t } = useI18n();
  return (
    <GuildTextField
      size="sm"
      role="searchbox"
      aria-label={t("settings.search")}
      placeholder={t("settings.search")}
      leadingIcon={<Search size={14} />}
      value={query}
      onValueChange={onChange}
      onKeyDown={(event) => {
        // The first Escape clears the search, the next one closes Settings.
        if (event.key !== "Escape" || query === "") return;
        event.preventDefault();
        event.stopPropagation();
        onChange("");
      }}
      trailing={
        query === "" ? undefined : (
          <GuildButton size="xs" variant="ghost" iconOnly aria-label={t("settings.search.clear")} title={t("settings.search.clear")} onClick={() => onChange("")}>
            <X />
          </GuildButton>
        )
      }
    />
  );
}

function PageList({ current, pages, large, onOpen }: { current: SettingsTab | null; pages: ReadonlySet<SettingsTab>; large: boolean; onOpen: (tab: SettingsTab) => void }): ReactElement {
  const { t } = useI18n();
  const hasUpdate = useUpdateStore((state) => state.result?.status === "update_available");
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [current]);
  const move = (event: KeyboardEvent<HTMLDivElement>): void => {
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    const tabs = [...(listRef.current?.querySelectorAll<HTMLButtonElement>("[role=tab]") ?? [])];
    const at = tabs.findIndex((tab) => tab === document.activeElement);
    if (step === 0 || at < 0) return;
    event.preventDefault();
    const next = tabs[(at + step + tabs.length) % tabs.length];
    next?.focus();
    if (!large) next?.click();
  };
  return (
    <div ref={listRef} role="tablist" aria-orientation="vertical" aria-label={t("settings.tabs")} onKeyDown={move} className="flex min-w-0 flex-col gap-3">
      {SETTINGS_PAGES.map((group) => {
        const shown = group.pages.filter(({ id }) => pages.has(id));
        if (shown.length === 0) return null;
        return (
          <div key={group.id} role="presentation" className="flex min-w-0 flex-col gap-1">
            <p className="px-2.5 text-[11.5px] font-bold text-ink-muted">{t(`settings.group.${group.id}`)}</p>
            <div role="presentation" className={cx("pcr-tabs pcr-tone-gold pcr-tabs--rail", large && "pcr-tabs--large")}>
              {shown.map(({ id, title }) => (
                <button key={id} type="button" role="tab" aria-selected={id === current} tabIndex={large || id === current || current === null ? 0 : -1} onClick={() => onOpen(id)} className="pcr-tab">
                  <PageIcon tab={id} />
                  <span className="min-w-0 flex-1 truncate">{t(title)}</span>
                  {id === "about" && hasUpdate ? <CountBubble count={1} /> : null}
                  {large ? <ChevronRight aria-hidden="true" className="opacity-60" /> : null}
                </button>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function Scroller({ resetKey, children }: { resetKey: string; children: ReactNode }): ReactElement {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.scrollTo({ top: 0 });
  }, [resetKey]);
  return (
    <div ref={ref} role="tabpanel" className="pcr-scroll min-h-0 min-w-0 flex-1 overflow-y-auto px-4 py-3.5 sm:px-5">
      <div className="flex min-w-0 flex-col gap-3">{children}</div>
    </div>
  );
}

function SpecsProblem(): ReactElement | null {
  const { t } = useI18n();
  const error = useSettingSpecs((state) => state.error);
  const loadSpecs = useSettingSpecs((state) => state.loadSpecs);
  if (error === null) return null;
  return (
    <p role="alert" className="flex flex-wrap items-center gap-2 text-[12.5px] text-rose-deep">
      {t("settings.specs.failed", { message: error })}
      <GuildButton size="xs" variant="ghost" onClick={() => void loadSpecs()}>
        {t("common.refresh")}
      </GuildButton>
    </p>
  );
}

function SettingsBody(): ReactElement {
  const { t } = useI18n();
  const { isPhone } = useViewport();
  const requested = useUiStore((state) => state.settingsTab);
  const listFirst = useUiStore((state) => state.settingsListFirst);
  const setSettingsOpen = useUiStore((state) => state.setSettingsOpen);
  const specs = useSettingSpecs((state) => state.specs);
  const loadSpecs = useSettingSpecs((state) => state.loadSpecs);
  const predictions = usePromptPredictionStore((state) => state.capabilities);
  const loadPredictions = usePromptPredictionStore((state) => state.loadCapabilities);
  const pages = useVisiblePages();
  const [query, setQuery] = useState("");
  const page = ALL_SETTINGS_PAGES.find(({ id }) => id === requested && pages.has(id)) ?? ALL_SETTINGS_PAGES[0];
  useEffect(() => {
    if (specs === null) void loadSpecs();
  }, [specs, loadSpecs]);
  useEffect(() => {
    if (predictions === null) void loadPredictions();
  }, [predictions, loadPredictions]);
  const openPage = (tab: SettingsTab): void => {
    setQuery("");
    setSettingsOpen(true, tab);
  };
  const searching = query.trim() !== "";
  const results = <SettingsSearchResults query={query} pages={pages} onOpen={openPage} />;

  if (isPhone) {
    if (!listFirst && page) {
      return (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="flex flex-none items-center gap-2 px-4 pt-2">
            <GuildButton size="sm" variant="ghost" leadingIcon={<ChevronLeft />} onClick={() => setSettingsOpen(true)}>
              {t("settings.back")}
            </GuildButton>
            <h2 className="pcr-display min-w-0 flex-1 truncate text-end text-[15px] text-ink">{t(page.title)}</h2>
          </div>
          <Scroller resetKey={page.id}>
            <SpecsProblem />
            <SettingsPage key={page.id} page={page} />
          </Scroller>
        </div>
      );
    }
    return (
      <Scroller resetKey={searching ? "search" : "list"}>
        <SearchField query={query} onChange={setQuery} />
        {searching ? results : <PageList current={null} pages={pages} large onOpen={openPage} />}
      </Scroller>
    );
  }
  return (
    <>
      <div className="flex w-52 flex-none flex-col gap-3 border-e-2 border-gold/30 py-3.5">
        <div className="flex-none px-3">
          <SearchField query={query} onChange={setQuery} />
        </div>
        <div className="pcr-scroll min-h-0 flex-1 overflow-y-auto px-3">
          <PageList current={searching ? null : (page?.id ?? null)} pages={pages} large={false} onOpen={openPage} />
        </div>
      </div>
      <Scroller resetKey={searching ? "search" : (page?.id ?? "")}>
        <SpecsProblem />
        {searching ? results : page ? <SettingsPage key={page.id} page={page} /> : null}
      </Scroller>
    </>
  );
}

export function SettingsModal(): ReactElement {
  const { t } = useI18n();
  const open = useUiStore((state) => state.settingsOpen);
  const setSettingsOpen = useUiStore((state) => state.setSettingsOpen);
  return (
    <GuildModal open={open} onClose={() => setSettingsOpen(false)} size="xl" fixedHeight flush title={t("settings.title")} emblem={<GuildAssetIcon name="shield" size={30} />} tone="sky">
      <SettingsBody />
    </GuildModal>
  );
}

export default SettingsModal;
