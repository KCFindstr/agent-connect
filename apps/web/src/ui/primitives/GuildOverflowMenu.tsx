import { MoreHorizontal } from "lucide-react";
import type { ReactElement } from "react";
import { useRef, useState } from "react";

import { GuildButton } from "./GuildButton";
import type { GuildMenuEntry } from "./GuildMenu";
import { GuildMenu } from "./GuildMenu";

/** The `⋯` button for the actions a header, card or toolbar has no room for. Renders nothing without any. */
export function GuildOverflowMenu({ label, items }: { label: string; items: readonly GuildMenuEntry[] }): ReactElement | null {
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  if (items.length === 0) return null;
  return (
    <>
      <GuildButton
        ref={anchorRef}
        size="xs"
        variant="ghost"
        iconOnly
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <MoreHorizontal />
      </GuildButton>
      <GuildMenu open={open} onClose={() => setOpen(false)} anchorRef={anchorRef} align="end" label={label} items={items} restoreFocusOnSelect />
    </>
  );
}
