/** A project's artifacts: the pinned ones, or all of them. Shared by the Whiteboard and the workbench. */
import type { WhiteboardArtifact } from "@acr/shared-types";
import type { ReactElement } from "react";
import { useMemo, useState } from "react";

import { useI18n } from "../../i18n";
import { ArtifactList } from "./ArtifactCard";
import { isArtifactPinned } from "./artifactPin";
import { FilterPills } from "./FilterPills";

type ArtifactFilter = "pinned" | "all";

export function ArtifactBrowser({ artifacts }: { artifacts: readonly WhiteboardArtifact[] }): ReactElement {
  const { t } = useI18n();
  const [filter, setFilter] = useState<ArtifactFilter>("pinned");
  const pinned = useMemo(() => artifacts.filter(isArtifactPinned), [artifacts]);
  // Both lists are the same while everything is pinned.
  const canFilter = pinned.length < artifacts.length;
  return (
    <div className="flex flex-col gap-2">
      {canFilter ? (
        <FilterPills<ArtifactFilter>
          aria-label={t("whiteboard.artifacts.filter")}
          value={filter}
          onChange={setFilter}
          items={[
            { id: "pinned", label: t("whiteboard.artifacts.filter.pinned"), count: pinned.length },
            { id: "all", label: t("whiteboard.artifacts.filter.all"), count: artifacts.length },
          ]}
        />
      ) : null}
      <ArtifactList
        artifacts={canFilter && filter === "all" ? artifacts : pinned}
        emptyMessage={t(artifacts.length === 0 ? "whiteboard.artifacts.none" : "whiteboard.artifacts.empty")}
        ariaLabel={t("whiteboard.pane.artifacts")}
      />
    </div>
  );
}
