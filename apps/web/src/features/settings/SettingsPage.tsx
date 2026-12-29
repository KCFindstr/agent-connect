/** The rows of one page, or of every page while searching. */
import type { HarnessKind, PromptPredictionCapability, SettingSpec } from "@acr/shared-types";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useMemo, useState } from "react";

import type { TranslateFn } from "../../i18n";
import { useI18n } from "../../i18n";
import { usePromptPredictionStore, useGuildStore, useSettingSpecs } from "../../stores";
import type { SettingsTab } from "../../stores";
import type { GuildSettings } from "@acr/shared-types";
import type { TransportCapabilities } from "../../services";
import { GuildButton, cx } from "../../ui";
import { SettingItem, isSettingShown, isTile, settingSearchText } from "./SettingItem";
import { SettingsSection } from "./SettingsSection";
import { SECTION_ICONS } from "./settingLooks";
import type { SettingsPageLayout, SettingsSectionLayout } from "./settingsLayout";
import { ALL_SETTINGS_PAGES } from "./settingsLayout";
import { CliPanel, PAGE_PANELS } from "./settingsPanels";

const NO_SPECS: readonly SettingSpec[] = [];
const NO_PREDICTIONS: readonly PromptPredictionCapability[] = [];

interface Shown {
  settings: GuildSettings | null;
  specs: readonly SettingSpec[];
  predictions: readonly PromptPredictionCapability[];
  capabilities: TransportCapabilities;
}

function useShown(): Shown {
  const settings = useGuildStore((state) => state.settings);
  const capabilities = useGuildStore((state) => state.capabilities);
  const specs = useSettingSpecs((state) => state.specs) ?? NO_SPECS;
  const predictions = usePromptPredictionStore((state) => state.capabilities) ?? NO_PREDICTIONS;
  return { settings, specs, predictions, capabilities };
}

function rowsOf(section: SettingsSectionLayout, harness: HarnessKind | null, { settings, specs, predictions, capabilities }: Shown): readonly string[] {
  return section.rows.filter((name) => isSettingShown(name, { capabilities, specs, predictions, harness }, settings));
}

/** A page with nothing on it for this device is left out of the navigation. */
export function useVisiblePages(): ReadonlySet<SettingsTab> {
  const shown = useShown();
  return useMemo(() => {
    const visible = ALL_SETTINGS_PAGES.filter((page) => {
      if (page.id === "data") return shown.capabilities.diagnostics;
      return page.harness !== undefined || PAGE_PANELS[page.id] !== undefined || page.sections.some((section) => rowsOf(section, null, shown).length > 0);
    });
    return new Set(visible.map(({ id }) => id));
  }, [shown.capabilities, shown.predictions, shown.settings, shown.specs]);
}

function sectionTitle(t: TranslateFn, section: SettingsSectionLayout, page: SettingsPageLayout): string {
  return t(section.title, { name: t(page.title) });
}

function Rows({ rows, harness, specs }: { rows: readonly string[]; harness: HarnessKind | null; specs: readonly SettingSpec[] }): ReactElement {
  // Switches next to each other share a grid of tiles.
  const groups: { tiles: boolean; names: string[] }[] = [];
  for (const name of rows) {
    const tiles = isTile(name, { specs, harness });
    const last = groups.at(-1);
    if (last?.tiles === tiles) last.names.push(name);
    else groups.push({ tiles, names: [name] });
  }
  const item = (name: string): ReactElement => <SettingItem key={`${harness ?? ""}:${name}`} name={name} harness={harness} specs={specs} />;
  return (
    <>
      {groups.map(({ tiles, names }) =>
        tiles ? (
          <div key={names[0]} className="pcr-tiles my-2">
            {names.map(item)}
          </div>
        ) : (
          names.map(item)
        ),
      )}
    </>
  );
}

function SectionIcon({ section }: { section: SettingsSectionLayout }): ReactElement | null {
  const Icon = SECTION_ICONS[section.title];
  return Icon === undefined ? null : <Icon size={16} strokeWidth={2.3} aria-hidden="true" />;
}

function AdvancedSection({ title, icon, rows, harness, specs }: { title: string; icon: ReactNode; rows: readonly string[]; harness: HarnessKind | null; specs: readonly SettingSpec[] }): ReactElement {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <SettingsSection
      rows
      icon={icon}
      folded={!open}
      title={
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-start">
          <span className="min-w-0 truncate">{title}</span>
          <span className="text-[12px] font-normal opacity-80">{t("settings.head.advanced.count", { count: rows.length })}</span>
          <ChevronDown size={15} strokeWidth={2.6} aria-hidden="true" className={cx("ms-auto flex-none transition-transform", open && "rotate-180")} />
        </button>
      }
    >
      {open ? <Rows rows={rows} harness={harness} specs={specs} /> : null}
    </SettingsSection>
  );
}

export function SettingsPage({ page }: { page: SettingsPageLayout }): ReactElement {
  const { t } = useI18n();
  const shown = useShown();
  const harness = page.harness ?? null;
  const Panel = PAGE_PANELS[page.id];
  return (
    <>
      {harness === null ? null : <CliPanel harness={harness} />}
      {Panel ? <Panel /> : null}
      {page.sections.map((section) => {
        const rows = rowsOf(section, harness, shown);
        if (rows.length === 0) return null;
        const title = sectionTitle(t, section, page);
        return section.advanced ? (
          <AdvancedSection key={section.title} title={title} icon={<SectionIcon section={section} />} rows={rows} harness={harness} specs={shown.specs} />
        ) : (
          <SettingsSection key={section.title} rows icon={<SectionIcon section={section} />} title={title}>
            <Rows rows={rows} harness={harness} specs={shown.specs} />
          </SettingsSection>
        );
      })}
    </>
  );
}

const fold = (text: string): string => text.normalize("NFKC").toLowerCase();

/** Every setting whose words hold all typed words, ready to change in place. */
export function SettingsSearchResults({ query, pages, onOpen }: { query: string; pages: ReadonlySet<SettingsTab>; onOpen: (tab: SettingsTab) => void }): ReactElement {
  const { t } = useI18n();
  const shown = useShown();
  const words = fold(query).split(/\s+/).filter(Boolean);
  const matches = (text: string): boolean => {
    const folded = fold(text);
    return words.every((word) => folded.includes(word));
  };
  const results = ALL_SETTINGS_PAGES.filter(({ id }) => pages.has(id)).flatMap((page) => {
    const harness = page.harness ?? null;
    const pageTitle = t(page.title);
    const rows = page.sections.flatMap((section) => {
      const title = sectionTitle(t, section, page);
      return rowsOf(section, harness, shown).filter((name) => matches(`${pageTitle} ${title} ${settingSearchText(t, name)}`));
    });
    const finds = (page.finds ?? []).filter((key) => matches(`${pageTitle} ${t(key)}`));
    const titleOnly = rows.length === 0 && finds.length === 0 && matches(pageTitle);
    return rows.length === 0 && finds.length === 0 && !titleOnly ? [] : [{ page, harness, rows, finds, named: matches(pageTitle) }];
  }).sort((a, b) => Number(b.named) - Number(a.named));
  if (results.length === 0) return <p role="status" className="py-6 text-center text-[13px] text-ink-muted">{t("settings.search.none", { query: query.trim() })}</p>;
  return (
    <>
      {results.map(({ page, harness, rows, finds }) => (
        <SettingsSection
          key={page.id}
          rows
          folded={rows.length === 0 && finds.length === 0}
          title={t(page.title)}
          actions={
            <GuildButton size="xs" variant="ghost" trailingIcon={<ChevronRight />} onClick={() => onOpen(page.id)}>
              {t("settings.search.open")}
            </GuildButton>
          }
        >
          {finds.map((key) => (
            <button key={key} type="button" onClick={() => onOpen(page.id)} className="flex min-h-11 w-full cursor-pointer items-center justify-between gap-2 border-t border-gold/20 py-1.5 text-start text-[13px] font-bold text-ink first:border-t-0 hover:underline">
              {t(key)}
              <ChevronRight size={15} aria-hidden="true" className="flex-none text-ink-muted" />
            </button>
          ))}
          <Rows rows={rows} harness={harness} specs={shown.specs} />
        </SettingsSection>
      ))}
    </>
  );
}
