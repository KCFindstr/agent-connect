/**
 * Repository folder input with keyboard-friendly local path autocomplete.
 * Combines instant known/recent project paths with optional host directory completions.
 */
import { Folder, FolderGit2, FolderOpen } from "lucide-react";
import type { KeyboardEvent, ReactElement } from "react";
import { useEffect, useId, useMemo, useState } from "react";

import { useImeGuard } from "../../hooks";
import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { GuildButton, GuildTextField, cx } from "../../ui";
import { buildLocalPathSuggestions, readRecentRepoPaths, recordRecentRepoPath } from "./localPathSuggestions";

export interface RepoPathInputProps {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  label?: string;
  placeholder?: string;
  error?: string | null;
  onBlur?: () => void;
}

export function RepoPathInput({ value, onChange, disabled = false, label, placeholder, error = null, onBlur }: RepoPathInputProps): ReactElement {
  const { t } = useI18n();
  const listboxId = useId();
  const ime = useImeGuard();
  const demo = useGuildStore((state) => state.transportMode === "demo");
  const sessionGen = useGuildStore((state) => state.sessionGen);
  const projects = useGuildStore((state) => state.snapshot?.projects);
  const completeLocalPath = useGuildStore((state) => state.completeLocalPath);
  const canBrowse = useGuildStore((state) => state.capabilities.folderPicker);
  const pickDirectory = useGuildStore((state) => state.pickDirectory);
  const [browsing, setBrowsing] = useState(false);
  const [focused, setFocused] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [completion, setCompletion] = useState<{ sessionGen: number; query: string; matches: string[] } | null>(null);
  const liveMatches = completion?.sessionGen === sessionGen && completion.query === value ? completion.matches : undefined;

  const knownPaths = useMemo(() => {
    const fromProjects = (projects ?? []).map((pod) => pod.repoPath).filter((path): path is string => Boolean(path));
    return [...fromProjects, ...readRecentRepoPaths(demo)];
  }, [projects, demo]);

  useEffect(() => {
    if (!focused || disabled) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void completeLocalPath(value).then((matches) => {
        if (!cancelled) setCompletion({ sessionGen, query: value, matches });
      });
    }, 90);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [focused, disabled, value, completeLocalPath, sessionGen]);

  const suggestions = useMemo(
    () => buildLocalPathSuggestions(value, knownPaths, liveMatches),
    [value, knownPaths, liveMatches],
  );
  const showMenu = focused && !disabled && suggestions.length > 0;
  const boundedActive = activeIndex >= 0 && activeIndex < suggestions.length ? activeIndex : -1;

  const pick = (candidate: string): void => {
    onChange(candidate);
    recordRecentRepoPath(candidate, demo);
    setActiveIndex(-1);
    if (!/[\\/]$/.test(candidate)) setFocused(false);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (!showMenu || ime.isComposing(event)) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((current) => (current + 1) % suggestions.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((current) => (current <= 0 ? suggestions.length - 1 : current - 1));
    } else if (event.key === "Tab" && !event.shiftKey) {
      const target = suggestions[boundedActive >= 0 ? boundedActive : 0];
      if (target) {
        event.preventDefault();
        pick(target);
      }
    } else if (event.key === "Enter" && boundedActive >= 0) {
      const target = suggestions[boundedActive];
      if (target) {
        event.preventDefault();
        pick(target);
      }
    } else if (event.key === "Escape") {
      event.preventDefault();
      setFocused(false);
      setActiveIndex(-1);
    }
  };

  const browse = async (): Promise<void> => {
    setBrowsing(true);
    const path = await pickDirectory();
    setBrowsing(false);
    if (path) pick(path);
  };

  return (
    <div className="relative">
      <GuildTextField
        trailing={canBrowse ? (
          <GuildButton size="xs" variant="ghost" iconOnly aria-label={t("workspace.path.browse")} title={t("workspace.path.browse")} disabled={disabled || browsing} onClick={() => void browse()}>
            <FolderOpen />
          </GuildButton>
        ) : undefined}
        mono
        disabled={disabled}
        label={label ?? t("projectSetup.repo")}
        placeholder={placeholder ?? t("projectSetup.repoPlaceholder")}
        leadingIcon={<FolderGit2 size={15} />}
        value={value}
        error={error}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={showMenu}
        aria-controls={showMenu ? listboxId : undefined}
        aria-activedescendant={showMenu && boundedActive >= 0 ? `${listboxId}-${boundedActive}` : undefined}
        onFocus={() => {
          setFocused(true);
          setActiveIndex(-1);
        }}
        onBlur={() => {
          setFocused(false);
          setActiveIndex(-1);
          onBlur?.();
        }}
        {...ime.compositionHandlers}
        onKeyDown={handleKeyDown}
        onValueChange={(next) => {
          onChange(next);
          setFocused(true);
          setActiveIndex(-1);
        }}
      />
      {showMenu ? (
        <ul
          id={listboxId}
          role="listbox"
          aria-label={t("workspace.path.suggestions")}
          className="pcr-scroll absolute inset-x-0 top-full z-30 mt-1 max-h-44 overflow-y-auto rounded-xl border-2 border-gold bg-parchment-elevated p-1 shadow-lg"
        >
          {suggestions.map((candidate, index) => {
            const active = index === boundedActive;
            return (
              <li
                key={candidate}
                id={`${listboxId}-${index}`}
                role="option"
                aria-selected={active}
                onMouseDown={(event) => {
                  event.preventDefault();
                  pick(candidate);
                }}
                onMouseEnter={() => setActiveIndex(index)}
                className={cx(
                  "flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 font-mono text-[12px] text-ink",
                  active ? "bg-sky/18 font-bold text-ink" : "hover:bg-vellum/80",
                )}
              >
                <Folder size={13} aria-hidden="true" className="flex-none text-oak" />
                <span className="min-w-0 flex-1 truncate">{candidate}</span>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
