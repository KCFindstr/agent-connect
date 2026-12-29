/**
 * Host path input with Agy-style keyboard-friendly dropdown autocomplete.
 * Combines instant known/recent project paths with live host directory/file completions,
 * empty-input root/home bootstrap, `..` parent navigation, Git repo indicators, and folder drill-down.
 */
import type { HostPathCompletionResponse, HostPathMode } from "@acr/shared-types";
import { ChevronRight, CornerLeftUp, File, Folder, FolderGit2, FolderOpen } from "lucide-react";
import type { KeyboardEvent, ReactElement } from "react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useImeGuard } from "../../hooks";
import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { getClient } from "../../stores/guild/support";
import { GuildButton, GuildTextField, cx } from "../../ui";
import { buildLocalPathSuggestions, matchKeyOf, readRecentRepoPaths, recordRecentRepoPath } from "./localPathSuggestions";

export interface RepoPathInputProps {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  label?: string;
  placeholder?: string;
  error?: string | null;
  onBlur?: () => void;
  /** A path was settled on: picked from the list or the system dialog, or typed and entered. */
  onChoose?: (path: string, picked: boolean) => void;
  /** `"directories"` for project folders (default) or `"files"` for selecting a host executable. */
  mode?: HostPathMode;
  /** The label sits elsewhere and points at this id: a compact field without one of its own. */
  inputId?: string;
}

interface PathOption {
  path: string;
  kind: "dir" | "file" | "parent";
  isGitRepo?: boolean;
}

function parentPathOf(raw: string): string | null {
  const trimmed = raw.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return null;
  const idx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (idx < 0) return null;
  if (idx === 0) return "/";
  const parent = trimmed.slice(0, idx + 1);
  if (matchKeyOf(parent) === matchKeyOf(raw)) return null;
  return parent;
}

function inferSeparator(path: string, fallback: string): string {
  if (path.includes("\\")) return "\\";
  if (path.includes("/")) return "/";
  return fallback;
}

function withTrailingSeparator(path: string, separator: string): string {
  if (!path) return path;
  return /[\\/]$/.test(path) ? path : `${path}${inferSeparator(path, separator)}`;
}

export function RepoPathInput({
  value,
  onChange,
  disabled = false,
  label,
  placeholder,
  error = null,
  onBlur,
  onChoose,
  mode = "directories",
  inputId,
}: RepoPathInputProps): ReactElement {
  const { t } = useI18n();
  const listboxId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const [menuRect, setMenuRect] = useState<{ left: number; top: number; width: number } | null>(null);
  const ime = useImeGuard();
  const demo = useGuildStore((state) => state.transportMode === "demo");
  const sessionGen = useGuildStore((state) => state.sessionGen);
  const projects = useGuildStore((state) => state.snapshot?.projects);
  const canBrowse = useGuildStore((state) => state.capabilities.folderPicker);
  const pickHostPath = useGuildStore((state) => state.pickHostPath);
  const browseLabel = t(mode === "files" ? "workspace.path.browseFile" : "workspace.path.browse");
  const [browsing, setBrowsing] = useState(false);
  const [focused, setFocused] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [completion, setCompletion] = useState<(Pick<HostPathCompletionResponse, "separator" | "entries"> & { sessionGen: number; query: string }) | null>(null);

  const liveResult = completion?.sessionGen === sessionGen && completion.query === value ? completion : null;
  const hostSeparator = liveResult?.separator ?? completion?.separator ?? (value.includes("\\") ? "\\" : "/");

  const knownPaths = useMemo(() => {
    if (mode === "files") return [];
    const fromProjects = (projects ?? []).map((pod) => pod.repoPath).filter((path): path is string => Boolean(path));
    return [...fromProjects, ...readRecentRepoPaths(demo)];
  }, [projects, demo, mode]);

  useEffect(() => {
    if (!focused || disabled) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void getClient()
        .completeHostPath(value, mode)
        .then(({ separator, entries }) => {
          if (!cancelled) setCompletion({ sessionGen, query: value, separator: separator || "/", entries });
        })
        .catch(() => {
          if (!cancelled) setCompletion({ sessionGen, query: value, separator: "/", entries: [] });
        });
    }, 90);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [focused, disabled, value, sessionGen, mode]);

  const options = useMemo<PathOption[]>(() => {
    const richByKey = new Map<string, HostPathCompletionResponse["entries"][number]>();
    for (const entry of liveResult?.entries ?? []) {
      richByKey.set(matchKeyOf(entry.path), entry);
    }
    const mergedPaths =
      mode === "files"
        ? (liveResult?.entries ?? []).map((entry) => entry.path)
        : buildLocalPathSuggestions(
            value,
            knownPaths,
            (liveResult?.entries ?? []).map((entry) => entry.path),
            12,
          );
    const items: PathOption[] = [];
    const parent = parentPathOf(value);
    if (parent && (liveResult !== null || value.trim().length > 3)) {
      items.push({ path: parent, kind: "parent" });
    }
    for (const path of mergedPaths) {
      const rich = richByKey.get(matchKeyOf(path));
      items.push({
        path,
        kind: rich?.kind ?? "dir",
        ...(rich?.isGitRepo ? { isGitRepo: true } : {}),
      });
    }
    return items;
  }, [value, knownPaths, liveResult, mode]);

  const showMenu = focused && !disabled && options.length > 0;
  const boundedActive = activeIndex >= 0 && activeIndex < options.length ? activeIndex : -1;

  useLayoutEffect(() => {
    if (!showMenu) {
      setMenuRect(null);
      return;
    }
    const update = (): void => {
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect) return;
      setMenuRect({ left: rect.left, top: rect.bottom + 4, width: rect.width });
    };
    update();
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [showMenu, options.length, value]);

  /** Goes into the folder with `drill`, on the way up, and on the way to a file; settles on it otherwise. */
  const pick = (option: PathOption, drill = false): void => {
    const onTheWay = drill || option.kind === "parent" || (mode === "files" && option.kind === "dir");
    const nextValue = onTheWay ? withTrailingSeparator(option.path, hostSeparator) : option.path;
    onChange(nextValue);
    setActiveIndex(-1);
    setFocused(onTheWay || /[\\/]$/.test(nextValue));
    if (onTheWay) return;
    // Recent folders are for finding projects again; a field that settles on its own is not one.
    if (onChoose) onChoose(nextValue, true);
    else if (option.kind === "dir") recordRecentRepoPath(option.path, demo);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (ime.isComposing(event)) return;
    if (event.key === "Enter" && onChoose && (!showMenu || boundedActive < 0)) {
      event.preventDefault();
      setFocused(false);
      onChoose(value.trim(), false);
      return;
    }
    if (!showMenu) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((current) => (current + 1) % options.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((current) => (current <= 0 ? options.length - 1 : current - 1));
    } else if (event.key === "Tab" && !event.shiftKey) {
      const target = options[boundedActive >= 0 ? boundedActive : 0];
      if (target) {
        event.preventDefault();
        pick(target, target.kind === "dir");
      }
    } else if (event.key === "Enter" && boundedActive >= 0) {
      const target = options[boundedActive];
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
    const path = await pickHostPath(mode);
    setBrowsing(false);
    if (path) pick({ path, kind: mode === "files" ? "file" : "dir" });
  };

  return (
    <div ref={containerRef} className="relative">
      <GuildTextField
        trailing={canBrowse ? (
          <GuildButton size="xs" variant="ghost" iconOnly aria-label={browseLabel} title={browseLabel} disabled={disabled || browsing} onClick={() => void browse()}>
            <FolderOpen />
          </GuildButton>
        ) : undefined}
        mono
        disabled={disabled}
        id={inputId}
        size={inputId === undefined ? "md" : "sm"}
        label={inputId === undefined ? (label ?? t("projectSetup.repo")) : undefined}
        placeholder={placeholder ?? t("projectSetup.repoPlaceholder")}
        leadingIcon={mode === "files" ? <File size={15} /> : inputId === undefined ? <FolderGit2 size={15} /> : <Folder size={15} />}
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
      {showMenu && menuRect && typeof document !== "undefined"
        ? createPortal(
            <ul
              id={listboxId}
              role="listbox"
              aria-label={t("workspace.path.suggestions")}
              style={{ left: menuRect.left, top: menuRect.top, width: menuRect.width }}
              className="pcr-scroll fixed z-[90] max-h-56 overflow-y-auto rounded-xl border-2 border-gold bg-parchment-elevated p-1 shadow-xl"
            >
              {options.map((option, index) => {
                const active = index === boundedActive;
                const Icon =
                  option.kind === "parent"
                    ? CornerLeftUp
                    : option.kind === "file"
                      ? File
                      : option.isGitRepo
                        ? FolderGit2
                        : Folder;
                return (
                  <li
                    key={`${option.kind}:${option.path}`}
                    id={`${listboxId}-${index}`}
                    role="option"
                    aria-selected={active}
                    onMouseDown={(event) => {
                      event.preventDefault();
                      pick(option);
                    }}
                    onMouseEnter={() => setActiveIndex(index)}
                    className={cx(
                      "flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 font-mono text-[12px] text-ink",
                      active ? "bg-sky/18 font-bold text-ink" : "hover:bg-vellum/80",
                    )}
                  >
                    <Icon size={13} aria-hidden="true" className={cx("flex-none", option.isGitRepo ? "text-mint-deep" : "text-oak")} />
                    <span className="min-w-0 flex-1 truncate">
                      {option.kind === "parent" ? `.. (${option.path})` : option.path}
                    </span>
                    {option.kind === "dir" ? (
                      <button
                        type="button"
                        tabIndex={-1}
                        aria-label={t("workspace.path.drillInto", { path: option.path })}
                        title={t("workspace.path.drillInto", { path: option.path })}
                        onMouseDown={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          pick(option, true);
                        }}
                        className="grid size-5 flex-none place-items-center rounded-md text-ink-soft hover:bg-gold/30 hover:text-ink"
                      >
                        <ChevronRight size={13} aria-hidden="true" />
                      </button>
                    ) : null}
                  </li>
                );
              })}
            </ul>,
            document.body,
          )
        : null}
    </div>
  );
}
