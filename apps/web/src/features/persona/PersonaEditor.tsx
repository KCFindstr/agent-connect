/** Editing form for one custom persona. English and Chinese text are edited side by side in two tabs. */
import type { ReactElement } from "react";
import { useId, useState } from "react";

import { useI18n } from "../../i18n";
import type { LocalizedText, Persona, PersonaLineKind } from "../../persona";
import { PERSONA_LIMITS, PERSONA_LINE_KINDS, limitText } from "../../persona";
import type { GuildTabItem } from "../../ui";
import { GuildTabPanel, GuildTabs, GuildTextField } from "../../ui";
import { handleListKey } from "../shared/listEditing";

export interface PersonaEditorProps {
  draft: Persona;
  onChange: (next: Persona) => void;
}

type EditLang = keyof LocalizedText;
type TextField = "name" | "archetype" | "selfName" | "userTitle" | "voice";

const LANG_TABS: readonly GuildTabItem<EditLang>[] = [
  { id: "en", label: "English" },
  { id: "zh", label: "简体中文" },
];

export function PersonaEditor({ draft, onChange }: PersonaEditorProps): ReactElement {
  const { t, locale } = useI18n();
  const idBase = useId();
  const voiceId = useId();
  const accentId = useId();
  const [lang, setLang] = useState<EditLang>(locale === "zh-CN" ? "zh" : "en");

  const setText = (field: TextField, max: number, value: string): void =>
    onChange({ ...draft, [field]: { ...draft[field], [lang]: limitText(value, max) } });
  const setLine = (kind: PersonaLineKind, value: string): void =>
    onChange({ ...draft, lines: { ...draft.lines, [kind]: { ...draft.lines[kind], [lang]: limitText(value, PERSONA_LIMITS.line) } } });

  const nameMissing = !draft.name.en.trim() && !draft.name.zh.trim();

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <GuildTabs idBase={idBase} items={LANG_TABS} value={lang} onChange={setLang} dense aria-label={t("persona.field.language")} />
        <label htmlFor={accentId} className="flex items-center gap-2 text-[13px] text-ink-soft">
          {t("persona.field.accent")}
          <input
            id={accentId}
            type="color"
            value={draft.accent}
            onChange={(event) => onChange({ ...draft, accent: event.target.value })}
            className="h-8 w-12 cursor-pointer rounded-lg border-2 border-gold bg-parchment-elevated"
          />
        </label>
      </div>
      <GuildTabPanel idBase={idBase} tabId={lang} active className="flex min-w-0 flex-col gap-3 outline-none">
        <div className="grid gap-3 sm:grid-cols-2">
          <GuildTextField
            label={t("persona.field.name")}
            value={draft.name[lang]}
            onValueChange={(value) => setText("name", PERSONA_LIMITS.name, value)}
            error={nameMissing ? t("persona.studio.nameRequired") : undefined}
            lang={lang === "zh" ? "zh-CN" : "en"}
          />
          <GuildTextField label={t("persona.field.archetype")} value={draft.archetype[lang]} onValueChange={(value) => setText("archetype", PERSONA_LIMITS.archetype, value)} />
          <GuildTextField label={t("persona.field.selfName")} value={draft.selfName[lang]} onValueChange={(value) => setText("selfName", PERSONA_LIMITS.address, value)} />
          <GuildTextField label={t("persona.field.userTitle")} value={draft.userTitle[lang]} onValueChange={(value) => setText("userTitle", PERSONA_LIMITS.address, value)} />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={voiceId} className="pcr-display text-[13px] text-ink-soft">
            {t("persona.field.voice")}
          </label>
          <textarea
            id={voiceId}
            rows={7}
            value={draft.voice[lang]}
            onChange={(event) => setText("voice", PERSONA_LIMITS.voice, event.target.value)}
            onKeyDown={(event) => void handleListKey(event)}
            className="resize-y rounded-xl border-2 border-gold bg-parchment-elevated px-3 py-1.5 text-[14px] text-ink outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40"
          />
        </div>
        <fieldset className="flex min-w-0 flex-col gap-2">
          <legend className="pcr-display pb-1 text-[14px] text-ink-soft">{t("persona.field.lines")}</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            {PERSONA_LINE_KINDS.map((kind) => (
              <GuildTextField
                key={kind}
                size="sm"
                label={t(`persona.line.${kind}`)}
                placeholder={t("persona.line.silent")}
                value={draft.lines[kind][lang]}
                onValueChange={(value) => setLine(kind, value)}
              />
            ))}
          </div>
        </fieldset>
      </GuildTabPanel>
    </div>
  );
}
