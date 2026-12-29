/** Pinning an artifact to the top of the project's list, or taking it off. An unpinned one stays readable. */
import type { WhiteboardArtifact } from "@acr/shared-types";
import { Pin, PinOff } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import type { GuildMenuItem } from "../../ui";
import { GuildButton } from "../../ui";

export function isArtifactPinned({ pinned }: Pick<WhiteboardArtifact, "pinned">): boolean {
  return pinned ?? true;
}

export function ArtifactPinButton({ artifact }: { artifact: WhiteboardArtifact }): ReactElement | null {
  const { t } = useI18n();
  const canPin = useGuildStore((state) => state.capabilities.artifactPinning);
  const setArtifactPinned = useGuildStore((state) => state.setArtifactPinned);
  if (!canPin) return null;
  const pinned = isArtifactPinned(artifact);
  const label = t(pinned ? "whiteboard.artifacts.unpin" : "whiteboard.artifacts.pin");
  return (
    <GuildButton
      size="xs"
      variant="ghost"
      iconOnly
      aria-label={label}
      aria-pressed={pinned}
      title={label}
      onClick={() => void setArtifactPinned(artifact, !pinned)}
      className="flex-none"
    >
      <Pin className={pinned ? "fill-current" : undefined} />
    </GuildButton>
  );
}

/** The same action as a menu entry, or none where it is not available. */
export function useArtifactPinMenuItem(artifact: WhiteboardArtifact): GuildMenuItem | null {
  const { t } = useI18n();
  const canPin = useGuildStore((state) => state.capabilities.artifactPinning);
  const setArtifactPinned = useGuildStore((state) => state.setArtifactPinned);
  if (!canPin) return null;
  const pinned = isArtifactPinned(artifact);
  const Icon = pinned ? PinOff : Pin;
  return {
    id: "pin",
    label: t(pinned ? "whiteboard.artifacts.unpin" : "whiteboard.artifacts.pin"),
    icon: <Icon size={13} className="text-oak" />,
    onSelect: () => void setArtifactPinned(artifact, !pinned),
  };
}
