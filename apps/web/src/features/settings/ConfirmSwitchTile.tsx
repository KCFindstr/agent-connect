/** A switch that explains what it costs before it is turned on. Turning it off never asks. */
import type { ReactElement } from "react";
import { useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { GuildButton, GuildPopover } from "../../ui";
import type { SwitchTileProps } from "./SettingRow";
import { SwitchTile } from "./SettingRow";

export interface SwitchConfirm {
  title: string;
  body: string;
  action: string;
}

export function ConfirmSwitchTile({ confirm, onChange, ...tile }: SwitchTileProps & { /** Null turns it on at once. */ confirm: SwitchConfirm | null }): ReactElement {
  const { t } = useI18n();
  const anchorRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [asking, setAsking] = useState(false);
  return (
    <div ref={anchorRef} className="grid min-w-0">
      <SwitchTile {...tile} onChange={(enabled) => (enabled && confirm !== null ? setAsking(true) : onChange(enabled))} />
      {confirm === null ? null : (
        <GuildPopover open={asking} onClose={() => setAsking(false)} anchorRef={anchorRef} initialFocusRef={cancelRef} align="end" label={confirm.title} className="w-[19rem] max-w-[calc(100vw-1rem)]">
          <div className="flex flex-col gap-2.5 p-3">
            <div className="flex flex-col gap-1">
              <p className="pcr-display text-[13px] leading-snug text-ink">{confirm.title}</p>
              <p className="text-[12px] leading-snug text-ink-soft">{confirm.body}</p>
            </div>
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              <GuildButton ref={cancelRef} size="xs" variant="ghost" onClick={() => setAsking(false)}>
                {t("common.cancel")}
              </GuildButton>
              <GuildButton
                size="xs"
                variant="gold"
                onClick={() => {
                  setAsking(false);
                  onChange(true);
                }}
              >
                {confirm.action}
              </GuildButton>
            </div>
          </div>
        </GuildPopover>
      )}
    </div>
  );
}
