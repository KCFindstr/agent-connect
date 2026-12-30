/** Lists and paths: words become tags, folders get a line each, and every path is completed or picked. */
import { Folder, Plus, X } from "lucide-react";
import type { ReactElement } from "react";
import { useState } from "react";

import { isImeComposing } from "../../hooks";
import { useI18n } from "../../i18n";
import { GuildButton } from "../../ui";
import { RepoPathInput } from "../shared/RepoPathInput";
import type { ControlProps } from "./settingControls";
import { noneText } from "./settingText";
import { useDraft, useSaveOnLeave } from "./useSettled";

/** One entry with a way to take it out. */
export function SettingTag({ name, disabled, onRemove }: { name: string; disabled: boolean; onRemove: () => void }): ReactElement {
  const { t } = useI18n();
  const remove = t("setting.list.remove", { name });
  return (
    <span className="pcr-tag">
      <span className="min-w-0 truncate" title={name}>{name}</span>
      <button type="button" disabled={disabled} aria-label={remove} title={remove} onClick={onRemove} className="pcr-tag-remove">
        <X size={12} strokeWidth={2.8} aria-hidden="true" />
      </button>
    </span>
  );
}

function entriesOf({ value }: ControlProps["binding"]): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

/** Words such as arguments and names. Enter turns what is typed into a tag. */
export function TagsControl({ id, binding }: ControlProps): ReactElement {
  const { t } = useI18n();
  const { disabled, set } = binding;
  const items = entriesOf(binding);
  const [draft, setDraft] = useState("");
  const add = useSaveOnLeave(draft, () => {
    const text = draft.trim();
    setDraft("");
    if (text !== "" && !items.includes(text)) set([...items, text]);
  });
  return (
    <div className="pcr-tags" data-disabled={disabled || undefined}>
      {items.map((item) => (
        <SettingTag key={item} name={item} disabled={disabled} onRemove={() => set(items.filter((other) => other !== item))} />
      ))}
      <input
        id={id}
        value={draft}
        disabled={disabled}
        placeholder={t("setting.list.add")}
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || isImeComposing(event)) return;
          event.preventDefault();
          add();
        }}
        onBlur={add}
      />
    </div>
  );
}

/** The last folder of a path, and what leads to it. */
function splitPath(path: string): [lead: string, name: string] {
  const end = path.replace(/[\\/]+$/, "").length;
  const cut = Math.max(path.lastIndexOf("/", end - 1), path.lastIndexOf("\\", end - 1)) + 1;
  return [path.slice(0, cut), path.slice(cut)];
}

export function FoldersControl({ id, binding }: ControlProps): ReactElement {
  const { t } = useI18n();
  const { disabled, set } = binding;
  const items = entriesOf(binding);
  const [draft, setDraft] = useState("");
  const add = (path: string): void => {
    setDraft("");
    if (path !== "" && !items.includes(path)) set([...items, path]);
  };
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      {items.length > 0 ? (
        <ul className="pcr-folders">
          {items.map((path) => {
            const [lead, name] = splitPath(path);
            const remove = t("setting.list.remove", { name: path });
            return (
              <li key={path}>
                <Folder size={15} aria-hidden="true" className="flex-none text-gold-deep" />
                <span className="flex min-w-0 flex-1 font-mono text-[12.5px]" title={path}>
                  <span className="min-w-0 truncate text-ink-muted">{lead}</span>
                  <span className="max-w-full flex-none truncate font-bold text-ink">{name}</span>
                </span>
                <GuildButton size="xs" variant="ghost" iconOnly disabled={disabled} aria-label={remove} title={remove} onClick={() => set(items.filter((other) => other !== path))}>
                  <X />
                </GuildButton>
              </li>
            );
          })}
        </ul>
      ) : null}
      <div className="flex min-w-0 items-start gap-1.5">
        <div className="min-w-0 flex-1">
          <RepoPathInput inputId={id} value={draft} disabled={disabled} placeholder={t("setting.list.addFolder")} onChange={setDraft} onChoose={add} />
        </div>
        {draft.trim() === "" ? null : (
          <GuildButton size="sm" variant="gold" iconOnly disabled={disabled} aria-label={t("setting.list.addFolder")} onClick={() => add(draft.trim())}>
            <Plus />
          </GuildButton>
        )}
      </div>
    </div>
  );
}

export function FolderControl({ id, binding }: ControlProps): ReactElement {
  const { t } = useI18n();
  const { spec, value, disabled, set } = binding;
  const stored = typeof value === "string" ? value : "";
  const [draft, setDraft] = useDraft(stored);
  const save = (path: string): void => {
    if (path !== stored) set(path === "" ? null : path);
  };
  const leave = useSaveOnLeave(draft, () => save(draft.trim()));
  return (
    <RepoPathInput
      inputId={id}
      value={draft}
      disabled={disabled}
      placeholder={noneText(t, spec.key)}
      onChange={setDraft}
      onChoose={save}
      onBlur={leave}
    />
  );
}

const COMMAND_EXAMPLES: Readonly<Record<string, string>> = {
  "open.editorCommand": "code {path}",
  "open.terminalCommand": "wezterm start --cwd {path}",
};

/** The program, quoted when it holds spaces, followed by the arguments already there. */
export function withProgram(command: string, program: string): string {
  const rest = /^\s*(?:"[^"]*"|\S+)(\s.*)?$/s.exec(command)?.[1] ?? "";
  return `${/\s/.test(program) ? `"${program}"` : program}${rest.trimEnd()}`;
}

/** A command line. Picking a program replaces the program and leaves the arguments. */
export function CommandControl({ id, binding }: ControlProps): ReactElement {
  const { spec, value, disabled, set } = binding;
  const stored = typeof value === "string" ? value : "";
  const [draft, setDraft] = useDraft(stored);
  const save = (command: string): void => {
    setDraft(command);
    if (command !== stored) set(command);
  };
  const leave = useSaveOnLeave(draft, () => save(draft.trim()));
  return (
    <RepoPathInput
      mode="files"
      inputId={id}
      value={draft}
      disabled={disabled}
      placeholder={COMMAND_EXAMPLES[spec.key]}
      onChange={setDraft}
      onChoose={(path, picked) => save(picked ? withProgram(stored, path) : path)}
      onBlur={leave}
    />
  );
}
