import { X } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import type { GuildButtonSize } from "./GuildButton";
import { GuildButton } from "./GuildButton";

export interface GuildCloseButtonProps {
  onClick: () => void;
  size?: GuildButtonSize;
  /** Accessible label; defaults to the localized "Close". */
  label?: string;
  className?: string;
}

/** Round parchment close button shared by modals, drawers, and toasts. */
export function GuildCloseButton({
  onClick,
  size = "sm",
  label,
  className,
}: GuildCloseButtonProps): ReactElement {
  const { t } = useI18n();
  return (
    <GuildButton
      variant="ghost"
      size={size}
      iconOnly
      aria-label={label ?? t("common.close")}
      onClick={onClick}
      className={className}
    >
      <X aria-hidden="true" strokeWidth={3} />
    </GuildButton>
  );
}
