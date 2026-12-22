/** The one Preview / Source switch: viewer headers, full screen dialogs, artifact cards and chat HTML embeds. */
import { Code2, Eye } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { GuildIconTabs } from "../../ui";
import type { PreviewMode } from "./documentPreview";

export function PreviewModeTabs({ mode, onChange }: { mode: PreviewMode; onChange: (mode: PreviewMode) => void }): ReactElement {
  const { t } = useI18n();
  return (
    <GuildIconTabs<PreviewMode>
      aria-label={t("fileViewer.viewMode")}
      value={mode}
      onChange={onChange}
      items={[
        { id: "rendered", label: t("richOutput.html.preview"), icon: Eye },
        { id: "source", label: t("richOutput.html.source"), icon: Code2 },
      ]}
    />
  );
}
