/** Persona studio: browse this character's personas, preview her lines, and edit, import or export your own. */
import type { SeatInstance } from "@acr/shared-types";
import { Check, ClipboardCopy, Copy, Import, Pencil, Trash2 } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useId, useState } from "react";

import { useI18n } from "../../i18n";
import type { Persona } from "../../persona";
import {
  DEFAULT_PERSONA_ID,
  PERSONA_LIMITS,
  PERSONA_LINE_KINDS,
  duplicatePersona,
  parseCustomPersona,
  personasForFamily,
  pickText,
  usePersonaStore,
  withResolvedUserTitle,
} from "../../persona";
import { useGuildStore } from "../../stores";
import { CharacterPortraitFrame, GuildBadge, GuildButton, GuildModal, cx, pushToast } from "../../ui";
import { copyToClipboard } from "../shared/clipboard";
import { PersonaEditor } from "./PersonaEditor";

export interface PersonaStudioModalProps {
  open: boolean;
  onClose: () => void;
  seat: SeatInstance;
  current: Persona;
}

function newCustomId(): string {
  return `custom.${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

const TEXTAREA =
  "min-h-[7rem] w-full resize-y rounded-xl border-2 border-gold bg-parchment-elevated px-2.5 py-1.5 font-mono text-[12px] text-ink outline-none placeholder:text-ink-muted focus-visible:ring-[3px] focus-visible:ring-sky/40";

export function PersonaStudioModal({ open, onClose, seat, current }: PersonaStudioModalProps): ReactElement {
  const { t, locale } = useI18n();
  const importId = useId();
  const customs = usePersonaStore((state) => state.customs);
  const assign = usePersonaStore((state) => state.assign);
  const saveCustom = usePersonaStore((state) => state.saveCustom);
  const removeCustom = usePersonaStore((state) => state.removeCustom);
  const preferredUserName = useGuildStore((state) => state.settings?.preferredUserName ?? "");
  const [selectedId, setSelectedId] = useState(current.id);
  const [draft, setDraft] = useState<Persona | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [importText, setImportText] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);

  const personas = personasForFamily(current.family, customs);
  const selected = personas.find((p) => p.id === selectedId) ?? current;
  const resolvedSelected = withResolvedUserTitle(selected, preferredUserName);

  useEffect(() => {
    if (!open) return;
    setSelectedId(current.id);
    setDraft(null);
    setConfirmDelete(false);
    setImportText(null);
    setImportError(null);
    // Re-seed only when the studio opens, so live edits never reset it.
  }, [open]);

  const choose = (id: string): void => {
    setSelectedId(id);
    setDraft(null);
    setConfirmDelete(false);
    setImportText(null);
  };

  const store = (persona: Persona): boolean => {
    if (!saveCustom(persona)) {
      pushToast({ tone: "warning", title: t("persona.studio.full", { max: PERSONA_LIMITS.customs }) });
      return false;
    }
    choose(persona.id);
    return true;
  };

  const save = (): void => {
    const clean = draft ? parseCustomPersona(draft) : null;
    if (clean && store(clean)) pushToast({ tone: "success", title: t("persona.studio.saved") });
  };

  const applyImport = (): void => {
    let raw: unknown = null;
    try {
      raw = JSON.parse(importText ?? "");
    } catch {
      raw = null;
    }
    const parsed = typeof raw === "object" && raw !== null ? parseCustomPersona({ ...raw, id: newCustomId() }) : null;
    if (!parsed) setImportError(t("persona.studio.importError"));
    else if (parsed.family !== current.family) setImportError(t("persona.studio.importFamily"));
    else store(parsed);
  };

  const inUse = selected.id === current.id;
  const draftValid = draft !== null && parseCustomPersona(draft) !== null;

  const footer = draft ? (
    <div className="flex flex-wrap justify-end gap-2">
      <GuildButton size="sm" variant="ghost" onClick={() => setDraft(null)}>
        {t("persona.studio.discard")}
      </GuildButton>
      <GuildButton size="sm" variant="gold" leadingIcon={<Check />} disabled={!draftValid} onClick={save}>
        {t("common.save")}
      </GuildButton>
    </div>
  ) : (
    <div className="flex flex-wrap justify-end gap-2">
      <GuildButton size="sm" variant="ghost" leadingIcon={<ClipboardCopy />} onClick={() => copyToClipboard(JSON.stringify(resolvedSelected, null, 2))}>
        {t("persona.studio.export")}
      </GuildButton>
      {selected.builtIn ? (
        <GuildButton
          size="sm"
          variant="sky"
          leadingIcon={<Copy />}
          onClick={() => setDraft(duplicatePersona(selected, newCustomId(), { en: "(copy)", zh: "（副本）" }, preferredUserName))}
        >
          {t("persona.studio.duplicate")}
        </GuildButton>
      ) : (
        <GuildButton size="sm" variant="sky" leadingIcon={<Pencil />} onClick={() => setDraft(selected)}>
          {t("persona.studio.edit")}
        </GuildButton>
      )}
      <GuildButton
        size="sm"
        variant="gold"
        leadingIcon={<Check />}
        disabled={inUse}
        onClick={() => assign(seat.seatId, { personaId: selected.id })}
      >
        {inUse ? t("persona.studio.inUse") : t("persona.studio.use")}
      </GuildButton>
    </div>
  );

  return (
    <GuildModal open={open} onClose={onClose} size="xl" fixedHeight tone="lavender" title={t("persona.studio.title", { name: seat.displayName })} footer={footer}>
      <div className="grid min-w-0 gap-4 md:grid-cols-[14rem_minmax(0,1fr)]">
        <nav aria-label={t("persona.studio.list")} className="flex min-w-0 flex-col gap-1.5">
          {personas.map((persona) => {
            const active = persona.id === selected.id;
            return (
              <button
                key={persona.id}
                type="button"
                aria-current={active ? "true" : undefined}
                onClick={() => choose(persona.id)}
                style={{ borderInlineStartColor: persona.accent }}
                className={cx(
                  "flex min-w-0 flex-col items-start gap-0.5 rounded-xl border-s-4 px-3 py-2 text-start outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40",
                  active ? "bg-parchment-elevated shadow-md" : "bg-vellum/50 hover:bg-vellum",
                )}
              >
                <span className="pcr-display w-full truncate text-[13.5px] text-ink">{pickText(persona.name, locale)}</span>
                <span className="flex flex-wrap gap-1">
                  {persona.id === current.id ? <GuildBadge size="sm" tone="mint">{t("persona.studio.inUse")}</GuildBadge> : null}
                  {persona.id === DEFAULT_PERSONA_ID[persona.family] ? <GuildBadge size="sm" tone="gold">{t("persona.studio.default")}</GuildBadge> : null}
                  {persona.builtIn ? null : <GuildBadge size="sm" tone="sky">{t("persona.studio.custom")}</GuildBadge>}
                </span>
              </button>
            );
          })}
          <GuildButton size="xs" variant="ghost" leadingIcon={<Import />} className="self-start" onClick={() => { choose(selected.id); setImportText(""); setImportError(null); }}>
            {t("persona.studio.import")}
          </GuildButton>
          {importText === null ? null : (
            <div className="flex flex-col gap-1.5">
              <label htmlFor={importId} className="pcr-display text-[12.5px] text-ink-soft">
                {t("persona.studio.importLabel")}
              </label>
              <textarea id={importId} value={importText} maxLength={20_000} spellCheck={false} onChange={(event) => setImportText(event.target.value)} className={TEXTAREA} />
              {importError ? <p role="alert" className="text-[12px] font-bold text-rose-deep">{importError}</p> : null}
              <div className="flex flex-wrap gap-1.5">
                <GuildButton size="xs" variant="sky" disabled={importText.trim() === ""} onClick={applyImport}>
                  {t("persona.studio.importApply")}
                </GuildButton>
                <GuildButton size="xs" variant="ghost" onClick={() => setImportText(null)}>
                  {t("common.cancel")}
                </GuildButton>
              </div>
            </div>
          )}
        </nav>

        {draft ? (
          <PersonaEditor draft={draft} onChange={setDraft} />
        ) : (
          <article className="flex min-w-0 flex-col gap-3">
            <header className="flex items-start gap-3">
              <CharacterPortraitFrame family={seat.canonicalModelFamily} name={seat.displayName} size="lg" showCrown={false} />
              <div className="flex min-w-0 flex-col gap-1">
                <h3 className="pcr-display text-[20px] leading-tight text-ink">{pickText(selected.name, locale)}</h3>
                <p className="text-[13.5px] leading-snug text-ink-soft">{pickText(selected.archetype, locale)}</p>
                <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-[13px]">
                  <dt className="text-ink-muted">{t("persona.field.selfName")}</dt>
                  <dd className="text-ink">{pickText(selected.selfName, locale) || t("common.empty")}</dd>
                  <dt className="text-ink-muted">{t("persona.field.userTitle")}</dt>
                  <dd className="text-ink">{pickText(resolvedSelected.userTitle, locale) || t("common.empty")}</dd>
                </dl>
              </div>
            </header>
            <section className="flex flex-col gap-2">
              <h4 className="pcr-display text-[14px] text-ink-soft">{t("persona.field.lines")}</h4>
              <dl className="grid gap-x-4 gap-y-1.5 sm:grid-cols-[9.5rem_minmax(0,1fr)]">
                {PERSONA_LINE_KINDS.map((kind) => (
                  <div key={kind} className="contents">
                    <dt className="pt-1.5 text-[12.5px] text-ink-muted">{t(`persona.line.${kind}`)}</dt>
                    <dd className="rounded-xl border-s-4 bg-vellum/60 px-3 py-1.5 text-[13.5px] leading-snug text-ink" style={{ borderInlineStartColor: selected.accent }}>
                      {pickText(resolvedSelected.lines[kind], locale) || <span className="text-ink-muted">{t("persona.line.silent")}</span>}
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
            <section className="flex flex-col gap-1.5">
              <h4 className="pcr-display text-[14px] text-ink-soft">{t("persona.field.voice")}</h4>
              <p className="max-w-[72ch] text-[13.5px] leading-relaxed text-ink">{pickText(resolvedSelected.voice, locale) || t("common.empty")}</p>
            </section>
            {selected.builtIn ? (
              <p className="text-[12px] text-ink-muted">{t("persona.studio.readOnly")}</p>
            ) : confirmDelete ? (
              <div role="alertdialog" aria-label={t("persona.studio.deleteConfirm", { name: pickText(selected.name, locale) })} className="rounded-2xl border-2 border-rose bg-rose/10 p-3">
                <p className="pcr-display text-[14px] text-rose-deep">{t("persona.studio.deleteConfirm", { name: pickText(selected.name, locale) })}</p>
                <p className="mt-1 text-[12.5px] text-ink-soft">{t("persona.studio.deleteBody")}</p>
                <div className="mt-2 flex flex-wrap gap-2">
                  <GuildButton size="sm" variant="rose" onClick={() => { removeCustom(selected.id); choose(selected.id === current.id ? DEFAULT_PERSONA_ID[current.family] : current.id); }}>
                    {t("persona.studio.delete")}
                  </GuildButton>
                  <GuildButton size="sm" variant="ghost" onClick={() => setConfirmDelete(false)}>
                    {t("common.cancel")}
                  </GuildButton>
                </div>
              </div>
            ) : (
              <GuildButton size="xs" variant="ghost" leadingIcon={<Trash2 />} className="self-start" onClick={() => setConfirmDelete(true)}>
                {t("persona.studio.delete")}
              </GuildButton>
            )}
          </article>
        )}
      </div>
    </GuildModal>
  );
}
