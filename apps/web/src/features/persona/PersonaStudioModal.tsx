/** Persona studio: browse this character's personas, preview her lines, and edit, import or export your own. */
import type { SeatInstance } from "@acr/shared-types";
import { AlertTriangle, Check, ClipboardCopy, Copy, Import, Pencil, RefreshCw, Trash2 } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useId, useState } from "react";

import { useI18n } from "../../i18n";
import type { CustomPersonaConflictInfo, Persona, SaveCustomOptions } from "../../persona";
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
import { CharacterPortraitFrame, GuildBadge, GuildButton, GuildModal, cx, pushToast, resolvePortraitFamily, seatVisualFamily } from "../../ui";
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

interface FrozenDraftBaseline {
  readonly scopeKey: string | null;
  readonly personaId: string;
  /** What the editor opened with. */
  readonly source: Persona;
  /** `number` when known at open time; `null` when opened from cache before first snapshot. */
  readonly baseRevision: number | null;
  readonly isNew: boolean;
}

const TEXTAREA =
  "min-h-[7rem] w-full resize-y rounded-xl border-2 border-gold bg-parchment-elevated px-2.5 py-1.5 font-mono text-[12px] text-ink outline-none placeholder:text-ink-muted focus-visible:ring-[3px] focus-visible:ring-sky/40";

export function PersonaStudioModal({ open, onClose, seat, current }: PersonaStudioModalProps): ReactElement {
  const { t, locale } = useI18n();
  const importId = useId();
  const customs = usePersonaStore((state) => state.customs);
  const activeScopeKey = usePersonaStore((state) => state.activeScopeKey);
  const hasAuthoritativeSnapshot = usePersonaStore((state) => state.hasAuthoritativeSnapshot);
  const serverRevisions = usePersonaStore((state) => state.serverRevisions);
  const conflicts = usePersonaStore((state) => state.conflicts);
  const assign = usePersonaStore((state) => state.assign);
  const saveCustom = usePersonaStore((state) => state.saveCustom);
  const removeCustom = usePersonaStore((state) => state.removeCustom);
  const discardCustomConflict = usePersonaStore((state) => state.discardCustomConflict);
  const preferredUserName = useGuildStore((state) => state.settings?.preferredUserName ?? "");
  const [selectedId, setSelectedId] = useState(current.id);
  const [draft, setDraft] = useState<Persona | null>(null);
  const [draftBaseline, setDraftBaseline] = useState<FrozenDraftBaseline | null>(null);
  /** Changes of the user's own: they stay, also when the window closes, until they are saved or discarded. */
  const edited = draft !== null && draft !== draftBaseline?.source;
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [importText, setImportText] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);

  // The seat's current look decides which built-in presets to offer; user-added personas are shared by every character.
  const seatFamily = resolvePortraitFamily(seatVisualFamily(seat)) ?? current.family;
  const familyPersonas = personasForFamily(seatFamily, customs);
  // Keep a manually chosen preset of another character visible while the seat still wears it.
  const personas = familyPersonas.some((p) => p.id === current.id) ? familyPersonas : [current, ...familyPersonas];
  const selected = personas.find((p) => p.id === selectedId) ?? current;
  const resolvedSelected = withResolvedUserTitle(selected, preferredUserName);
  const selectedConflict: CustomPersonaConflictInfo | undefined = Object.hasOwn(conflicts, selected.id)
    ? conflicts[selected.id]
    : undefined;
  const orphanedFamilyConflicts = Object.values(conflicts).filter((entry) => !personas.some((p) => p.id === entry.personaId));

  const currentRevisionFor = (personaId: string): number | null => {
    if (Object.hasOwn(serverRevisions, personaId)) return serverRevisions[personaId]!;
    return hasAuthoritativeSnapshot ? 0 : null;
  };

  useEffect(() => {
    if (!open || edited) return;
    setSelectedId(current.id);
    setDraft(null);
    setDraftBaseline(null);
    setConfirmDelete(false);
    setImportText(null);
    setImportError(null);
    // Re-seed only when the studio opens, so live edits never reset it.
  }, [open]);

  const choose = (id: string): void => {
    setSelectedId(id);
    setDraft(null);
    setDraftBaseline(null);
    setConfirmDelete(false);
    setImportText(null);
  };

  const beginEditExisting = (persona: Persona): void => {
    setDraft(persona);
    setDraftBaseline({
      scopeKey: activeScopeKey,
      personaId: persona.id,
      source: persona,
      baseRevision: currentRevisionFor(persona.id),
      isNew: false,
    });
  };

  const beginCreateDraft = (persona: Persona): void => {
    setDraft(persona);
    setDraftBaseline({
      scopeKey: activeScopeKey,
      personaId: persona.id,
      source: persona,
      baseRevision: 0,
      isNew: true,
    });
  };

  const store = (persona: Persona, options?: SaveCustomOptions): boolean => {
    const scopeMismatch =
      options?.scopeKey !== undefined &&
      options.scopeKey !== null &&
      activeScopeKey !== null &&
      options.scopeKey !== activeScopeKey;
    if (scopeMismatch) {
      // Surface the conflict toast without touching the active DB or discarding the editor draft!
      saveCustom(persona, options);
      return false;
    }
    if (!saveCustom(persona, options)) {
      pushToast({ tone: "warning", title: t("persona.studio.full", { max: PERSONA_LIMITS.customs }) });
      return false;
    }
    choose(persona.id);
    return true;
  };

  const save = (forceOverwrite = false): void => {
    const clean = draft ? parseCustomPersona(draft) : null;
    if (!clean) return;
    const options: SaveCustomOptions = forceOverwrite
      ? { scopeKey: activeScopeKey, forceOverwrite: true }
      : {
          ...(draftBaseline ? { scopeKey: draftBaseline.scopeKey, baseRevision: draftBaseline.baseRevision } : {}),
        };
    store(clean, options);
  };

  const saveDraftAsCopy = (source: Persona, discardSourceConflictId?: string): void => {
    const clean = parseCustomPersona({ ...source, id: newCustomId() });
    if (!clean) return;
    if (store(clean, { scopeKey: activeScopeKey, baseRevision: 0 }) && discardSourceConflictId) {
      discardCustomConflict(discardSourceConflictId);
    }
  };

  const reloadDraftFromServer = (): void => {
    if (!draftBaseline) return;
    const latest = customs.find((p) => p.id === draftBaseline.personaId);
    if (!latest) {
      setDraft(null);
      setDraftBaseline(null);
      return;
    }
    setDraft(latest);
    setDraftBaseline({
      scopeKey: activeScopeKey,
      personaId: latest.id,
      source: latest,
      baseRevision: currentRevisionFor(latest.id),
      isNew: false,
    });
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
    else store(parsed, { scopeKey: activeScopeKey, baseRevision: 0 });
  };

  const draftLiveServerPersona = draftBaseline ? (customs.find((p) => p.id === draftBaseline.personaId) ?? null) : null;
  const draftLiveServerRev = draftBaseline && Object.hasOwn(serverRevisions, draftBaseline.personaId)
    ? serverRevisions[draftBaseline.personaId]
    : undefined;
  const draftDrift: "scope_changed" | "updated" | "deleted" | null = (() => {
    if (!draft || !draftBaseline || draftBaseline.isNew) return null;
    if (draftBaseline.scopeKey !== null && activeScopeKey !== null && draftBaseline.scopeKey !== activeScopeKey) {
      return "scope_changed";
    }
    if (hasAuthoritativeSnapshot) {
      if (draftBaseline.baseRevision === null && draftLiveServerRev !== undefined) return "updated";
      if (draftBaseline.baseRevision !== null) {
        if (draftLiveServerRev !== undefined && draftLiveServerRev !== draftBaseline.baseRevision) return "updated";
        if (draftLiveServerRev === undefined && draftBaseline.baseRevision > 0) return "deleted";
      }
    }
    return null;
  })();

  const inUse = selected.id === current.id;
  const draftValid = draft !== null && parseCustomPersona(draft) !== null;

  const footer = draft ? (
    <div className="flex flex-wrap justify-end gap-2">
      <GuildButton size="sm" variant="ghost" onClick={() => { setDraft(null); setDraftBaseline(null); }}>
        {t("persona.studio.discard")}
      </GuildButton>
      {draftDrift === "updated" ? (
        <GuildButton size="sm" variant="sky" leadingIcon={<RefreshCw />} onClick={reloadDraftFromServer}>
          {t("persona.studio.conflictReloadServer")}
        </GuildButton>
      ) : null}
      {(draftDrift === "deleted" || draftDrift === "scope_changed") && draftValid && draft ? (
        <GuildButton size="sm" variant="gold" leadingIcon={<Copy />} onClick={() => saveDraftAsCopy(draft, draftDrift === "deleted" ? draftBaseline?.personaId : undefined)}>
          {t("persona.studio.conflictSaveAsCopy")}
        </GuildButton>
      ) : (
        <GuildButton size="sm" variant="gold" leadingIcon={<Check />} disabled={!draftValid} onClick={() => save(false)}>
          {t("common.save")}
        </GuildButton>
      )}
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
          onClick={() => beginCreateDraft(duplicatePersona(selected, newCustomId(), { en: "(copy)", zh: "（副本）" }, preferredUserName))}
        >
          {t("persona.studio.duplicate")}
        </GuildButton>
      ) : (
        <GuildButton size="sm" variant="sky" leadingIcon={<Pencil />} onClick={() => beginEditExisting(selected)}>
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
                disabled={edited}
                onClick={() => choose(persona.id)}
                style={{ borderInlineStartColor: persona.accent }}
                className={cx(
                  "flex min-w-0 flex-col items-start gap-0.5 rounded-xl border-s-4 px-3 py-2 text-start outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40 disabled:cursor-not-allowed disabled:opacity-60",
                  active ? "bg-parchment-elevated shadow-md" : "bg-vellum/50 enabled:hover:bg-vellum",
                )}
              >
                <span className="pcr-display w-full truncate text-[13.5px] text-ink">{pickText(persona.name, locale)}</span>
                <span className="flex flex-wrap gap-1">
                  {persona.id === current.id ? <GuildBadge size="sm" tone="mint">{t("persona.studio.inUse")}</GuildBadge> : null}
                  {persona.id === DEFAULT_PERSONA_ID[persona.family] ? <GuildBadge size="sm" tone="gold">{t("persona.studio.default")}</GuildBadge> : null}
                  {persona.builtIn ? null : <GuildBadge size="sm" tone="sky">{t("persona.studio.custom")}</GuildBadge>}
                  {Object.hasOwn(conflicts, persona.id) ? <GuildBadge size="sm" tone="rose">{t("persona.studio.conflictBadge")}</GuildBadge> : null}
                </span>
              </button>
            );
          })}
          <GuildButton size="xs" variant="ghost" leadingIcon={<Import />} className="self-start" disabled={edited} onClick={() => { choose(selected.id); setImportText(""); setImportError(null); }}>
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
          <div className="flex min-w-0 flex-col gap-3">
            {draftDrift !== null ? (
              <div role="alert" className="flex flex-col gap-2 rounded-2xl border-2 border-rose bg-rose/10 p-3">
                <p className="pcr-display flex items-center gap-1.5 text-[13.5px] text-rose-deep">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  {draftDrift === "deleted"
                    ? t("persona.studio.conflictDeletedTitle")
                    : draftDrift === "scope_changed"
                      ? t("persona.studio.conflictScopeChangedTitle")
                      : t("persona.studio.conflictUpdatedTitle")}
                </p>
                <p className="text-[12.5px] leading-snug text-ink-soft">
                  {draftDrift === "deleted"
                    ? t("persona.studio.conflictDeletedBody")
                    : draftDrift === "scope_changed"
                      ? t("persona.studio.conflictScopeChangedBody")
                      : t("persona.studio.conflictUpdatedBody")}
                </p>
                {draftDrift === "updated" && draftLiveServerPersona ? (
                  <p className="rounded-xl bg-parchment-elevated px-2.5 py-1.5 text-[12px] text-ink-soft">
                    <strong className="text-ink">{t("persona.studio.conflictServerPreview")}: </strong>
                    {pickText(draftLiveServerPersona.name, locale)} ({pickText(draftLiveServerPersona.voice, locale) || t("common.empty")})
                  </p>
                ) : null}
                <div className="flex flex-wrap gap-2">
                  {draftDrift === "updated" ? (
                    <>
                      <GuildButton size="xs" variant="sky" leadingIcon={<RefreshCw />} onClick={reloadDraftFromServer}>
                        {t("persona.studio.conflictReloadServer")}
                      </GuildButton>
                      <GuildButton size="xs" variant="rose" disabled={!draftValid} onClick={() => save(true)}>
                        {t("persona.studio.conflictOverwriteServer")}
                      </GuildButton>
                    </>
                  ) : null}
                  {draftValid ? (
                    <GuildButton size="xs" variant="gold" leadingIcon={<Copy />} onClick={() => saveDraftAsCopy(draft, draftDrift === "scope_changed" ? undefined : draftBaseline?.personaId)}>
                      {t("persona.studio.conflictSaveAsCopy")}
                    </GuildButton>
                  ) : null}
                </div>
              </div>
            ) : null}
            <PersonaEditor draft={draft} onChange={setDraft} />
          </div>
        ) : (
          <article className="flex min-w-0 flex-col gap-3">
            {selectedConflict ? (
              <div role="alert" className="flex flex-col gap-2 rounded-2xl border-2 border-rose bg-rose/10 p-3">
                <p className="pcr-display flex items-center gap-1.5 text-[13.5px] text-rose-deep">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  {t("persona.studio.conflictBannerTitle")}
                </p>
                <p className="text-[12.5px] leading-snug text-ink-soft">
                  {t("persona.studio.conflictBannerBody")}
                </p>
                {selectedConflict.localDraft ? (
                  <p className="rounded-xl bg-parchment-elevated px-2.5 py-1.5 text-[12px] text-ink-soft">
                    <strong className="text-ink">{t("persona.studio.conflictLocalDraft")}: </strong>
                    {pickText(selectedConflict.localDraft.name, locale)} ({pickText(selectedConflict.localDraft.voice, locale) || t("common.empty")})
                  </p>
                ) : null}
                <div className="flex flex-wrap gap-2">
                  <GuildButton size="xs" variant="sky" onClick={() => discardCustomConflict(selectedConflict.personaId)}>
                    {t("persona.studio.conflictKeepServer")}
                  </GuildButton>
                  {selectedConflict.localDraft ? (
                    <>
                      <GuildButton
                        size="xs"
                        variant="ghost"
                        leadingIcon={<Pencil />}
                        onClick={() => {
                          setDraft(selectedConflict.localDraft!);
                          setDraftBaseline({
                            scopeKey: selectedConflict.scopeKey,
                            personaId: selectedConflict.personaId,
                            source: selectedConflict.localDraft!,
                            baseRevision: selectedConflict.baseRevision ?? null,
                            isNew: false,
                          });
                        }}
                      >
                        {t("persona.studio.conflictEditDraft")}
                      </GuildButton>
                      <GuildButton
                        size="xs"
                        variant="rose"
                        onClick={() => store(selectedConflict.localDraft!, { scopeKey: activeScopeKey, forceOverwrite: true })}
                      >
                        {t("persona.studio.conflictOverwriteServer")}
                      </GuildButton>
                      <GuildButton
                        size="xs"
                        variant="gold"
                        leadingIcon={<Copy />}
                        onClick={() => saveDraftAsCopy(selectedConflict.localDraft!, selectedConflict.personaId)}
                      >
                        {t("persona.studio.conflictSaveAsCopy")}
                      </GuildButton>
                    </>
                  ) : null}
                </div>
              </div>
            ) : null}
            {orphanedFamilyConflicts.map((orphan) => (
              <div key={orphan.personaId} role="alert" className="flex flex-col gap-2 rounded-2xl border-2 border-rose bg-rose/10 p-3">
                <p className="pcr-display flex items-center gap-1.5 text-[13.5px] text-rose-deep">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  {t("persona.studio.conflictDeletedTitle")}
                </p>
                <p className="text-[12.5px] leading-snug text-ink-soft">
                  {t("persona.studio.conflictDeletedBody")}
                </p>
                {orphan.localDraft ? (
                  <p className="rounded-xl bg-parchment-elevated px-2.5 py-1.5 text-[12px] text-ink-soft">
                    <strong className="text-ink">{t("persona.studio.conflictLocalDraft")}: </strong>
                    {pickText(orphan.localDraft.name, locale)} ({pickText(orphan.localDraft.voice, locale) || t("common.empty")})
                  </p>
                ) : null}
                <div className="flex flex-wrap gap-2">
                  {orphan.localDraft ? (
                    <GuildButton size="xs" variant="gold" leadingIcon={<Copy />} onClick={() => saveDraftAsCopy(orphan.localDraft!, orphan.personaId)}>
                      {t("persona.studio.conflictSaveAsCopy")}
                    </GuildButton>
                  ) : null}
                  <GuildButton size="xs" variant="ghost" onClick={() => discardCustomConflict(orphan.personaId)}>
                    {t("persona.studio.discard")}
                  </GuildButton>
                </div>
              </div>
            ))}
            <header className="flex items-start gap-3">
              <CharacterPortraitFrame family={seatVisualFamily(seat)} name={seat.displayName} size="lg" showCrown={false} />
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
                  <GuildButton
                    size="sm"
                    variant="rose"
                    onClick={() => {
                      removeCustom(selected.id, {
                        scopeKey: activeScopeKey,
                        baseRevision: currentRevisionFor(selected.id),
                      });
                      choose(selected.id === current.id ? DEFAULT_PERSONA_ID[seatFamily] : current.id);
                    }}
                  >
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
