/** Every keyboard shortcut the app has, grouped by where it works. */
import { Keyboard } from "lucide-react";
import type { ReactElement } from "react";
import { Fragment } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore, useUiStore } from "../../stores";
import { SettingsSection } from "./SettingsSection";

type ShortcutId =
  | "palette" | "search" | "close" | "hud"
  | "settings" | "inspector" | "seat" | "activity" | "quickPrompt" | "buildMode" | "scale" | "scaleReset" | "fullscreen"
  | "pan" | "zoom" | "drag" | "prompt"
  | "rotate" | "undo" | "redo" | "cancel"
  | "send" | "newline" | "pick" | "dismiss";

interface Shortcut {
  id: ShortcutId;
  /** Alternatives; each one is a set of keys pressed together. */
  keys: ReadonlyArray<readonly string[]>;
}

const IS_MAC = typeof navigator !== "undefined" && /mac/i.test(navigator.userAgent);
const MOD = IS_MAC ? "⌘" : "Ctrl";

function groups(enterToSend: boolean, canFullscreen: boolean): ReadonlyArray<{ id: "everywhere" | "campus" | "build" | "chat"; shortcuts: readonly Shortcut[] }> {
  return [
    {
      id: "everywhere",
      shortcuts: [
        { id: "palette", keys: [[MOD, "K"], [MOD, "Shift", "P"], [MOD, "P"], ["F1"]] },
        { id: "search", keys: [[MOD, "Shift", "F"], [MOD, "F"]] },
        { id: "settings", keys: [[MOD, ","]] },
        { id: "inspector", keys: [[MOD, "B"]] },
        { id: "seat", keys: [[MOD, "1-9"]] },
        { id: "activity", keys: [[MOD, "J"]] },
        { id: "quickPrompt", keys: [[MOD, "`"]] },
        { id: "buildMode", keys: [[MOD, "Shift", "B"]] },
        { id: "scale", keys: [[MOD, "="], [MOD, "-"]] },
        { id: "scaleReset", keys: [[MOD, "0"]] },
        ...(canFullscreen ? [{ id: "fullscreen" as const, keys: [IS_MAC ? ["Ctrl", "⌘", "F"] : ["F11"]] }] : []),
        { id: "close", keys: [["Esc"]] },
      ],
    },
    {
      id: "campus",
      shortcuts: [
        { id: "prompt", keys: [["/"]] },
        { id: "hud", keys: [["H"]] },
        { id: "pan", keys: [["W"], ["A"], ["S"], ["D"], ["↑"], ["←"], ["↓"], ["→"]] },
        { id: "zoom", keys: [["+"], ["-"]] },
        { id: "drag", keys: [["Space"]] },
      ],
    },
    {
      id: "build",
      shortcuts: [
        { id: "rotate", keys: [["R"]] },
        { id: "undo", keys: [[MOD, "Z"]] },
        { id: "redo", keys: [[MOD, "Y"], [MOD, "Shift", "Z"]] },
        { id: "cancel", keys: [["Esc"]] },
      ],
    },
    {
      id: "chat",
      shortcuts: [
        { id: "send", keys: enterToSend ? [["Enter"]] : [[MOD, "Enter"]] },
        { id: "newline", keys: enterToSend ? [["Shift", "Enter"]] : [["Enter"]] },
        { id: "pick", keys: [["↑"], ["↓"], ["Enter"]] },
        { id: "dismiss", keys: [["Esc"]] },
      ],
    },
  ];
}

function Keys({ keys }: { keys: Shortcut["keys"] }): ReactElement {
  const { t } = useI18n();
  const alternatives = keys.some((chord) => chord.length > 1);
  return (
    <span className="flex flex-none flex-wrap items-center justify-end gap-1">
      {keys.map((chord, position) => (
        <span key={chord.join("+")} className="flex items-center gap-0.5">
          {alternatives && position > 0 ? <span className="px-1 text-[12px] text-ink-muted">{t("shortcuts.or")}</span> : null}
          {chord.map((key, index) => (
            <Fragment key={key}>
              {index > 0 ? <span className="text-[11px] text-ink-muted">+</span> : null}
              <kbd className="min-w-6 rounded-md border-2 border-gold/60 bg-parchment-elevated px-1.5 py-0.5 text-center font-mono text-[12px] font-bold text-ink">{key}</kbd>
            </Fragment>
          ))}
        </span>
      ))}
    </span>
  );
}

export function ShortcutsTab(): ReactElement {
  const { t } = useI18n();
  const enterToSend = useUiStore((state) => state.enterToSend);
  const canFullscreen = useGuildStore((state) => state.capabilities.windowFullscreen);
  return (
    <div className="grid min-w-0 gap-3 lg:grid-cols-2">
      {groups(enterToSend, canFullscreen).map(({ id, shortcuts }) => (
        <SettingsSection key={id} title={t(`shortcuts.group.${id}`)} icon={<Keyboard size={16} />}>
          <dl className="flex flex-col">
            {shortcuts.map((shortcut) => (
              <div key={shortcut.id} className="flex items-center justify-between gap-3 border-b border-gold/20 py-1.5 last:border-b-0">
                <dt className="min-w-0 text-[13px] text-ink">{t(`shortcuts.${shortcut.id}`)}</dt>
                <dd className="max-w-[60%]">
                  <Keys keys={shortcut.keys} />
                </dd>
              </div>
            ))}
          </dl>
        </SettingsSection>
      ))}
    </div>
  );
}
