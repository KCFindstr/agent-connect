/**
 * Inline artifact preview helper + compact renderer shared by the Seat Inspector Artifacts tab
 * and the Whiteboard Pinned Artifacts pane.
 *
 * In Demo Sandbox mode, seeded artifacts resolve to realistic inline previews (Markdown, code,
 * or the active pack's crest image). On a live daemon connection without a blob-streaming route
 * yet, the preview honestly reports unavailable instead of showing placeholder data.
 */
import type { WhiteboardArtifact } from "@acr/shared-types";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import type { TransportMode } from "../../services";
import { DEMO_ARTIFACTS } from "../../services/demo/seedWhiteboard";
import { useGuildStore, useUiStore } from "../../stores";
import type { GuildTheme } from "../../ui";
import { MarkdownLite } from "./MarkdownLite";
import { OakConsole } from "./OakConsole";

export type ArtifactPreviewContent =
  | { kind: "markdown"; text: string }
  | { kind: "code"; text: string }
  | { kind: "image"; src: string; alt: string }
  | { kind: "unavailable" };

const PACK_DIR_BY_THEME: Readonly<Record<GuildTheme, string>> = {
  fantasy: "pack-default",
  modern: "pack-modern",
  cyberpunk: "pack-cyberpunk",
};

const DEMO_HUD_LAYOUT_MD = `## Guildhouse HUD & Corner Layout

- **Top-left**: Guild Crest, active transport badge, and quick room lighting switcher.
- **Top-right**: Activity Log, Projects Showcase, Whiteboard, Build Mode, Treasury, and Settings orbs.
- **Bottom-center**: Party strip + direct quick-prompt composer with \`@mention\` and \`/command\` routing.
- **Bottom-right**: Interactive campus minimap with click-to-pan and drag-to-scrub camera viewport.`;

const DEMO_LIGHTING_MOODS_MD = `## Campus Lighting Moods

1. **Morning** - Crisp skylight directional fill with cool birch highlights.
2. **Afternoon** - Warm honey sunbeams across the main work desks.
3. **Lantern Evening** - Low ambient sky paired with warm emissive desk lamps and paper lanterns.`;

const DEMO_COMPANION_RS = `/// Scoped Companion API routes (authenticated via signed session cookie + CSRF token).
pub fn companion_router(daemon: DaemonHandle) -> Router {
    Router::new()
        .route("/api/v1/health", get(health_handler))
        .route("/api/v1/snapshot", get(snapshot_handler))
        .route("/api/v1/activity", get(get_activity_handler))
        .route("/api/v1/operations", post(admit_operation_handler))
        .route("/api/v1/projects/{project_id}", post(update_project_handler))
        .route("/api/v1/ws", get(ws_readonly_handler))
        .with_state(daemon)
}`;

export function resolveArtifactPreview(
  artifact: WhiteboardArtifact,
  transportMode: TransportMode,
  guildTheme: GuildTheme,
): ArtifactPreviewContent {
  if (transportMode !== "demo") return { kind: "unavailable" };
  const expected = Object.values(DEMO_ARTIFACTS).find(({ artifactId }) => artifactId === artifact.artifactId);
  const provenance = artifact.provenance;
  if (!expected || artifact.projectId !== expected.projectId || artifact.sha256 !== expected.sha256 ||
    provenance?.kind !== "repository" || provenance.relPath !== expected.relPath ||
    provenance.branch !== expected.branch || provenance.commitSha !== expected.commitSha) {
    return { kind: "unavailable" };
  }
  switch (expected) {
    case DEMO_ARTIFACTS.hudLayout:
      return { kind: "markdown", text: DEMO_HUD_LAYOUT_MD };
    case DEMO_ARTIFACTS.lightingMoods:
      return { kind: "markdown", text: DEMO_LIGHTING_MOODS_MD };
    case DEMO_ARTIFACTS.companion:
      return { kind: "code", text: DEMO_COMPANION_RS };
    case DEMO_ARTIFACTS.crest:
      return {
        kind: "image",
        src: `/assets/${PACK_DIR_BY_THEME[guildTheme]}/icons/icon_shield.webp`,
        alt: artifact.title,
      };
    default:
      return { kind: "unavailable" };
  }
}

export function ArtifactPreviewBox({ artifact }: { artifact: WhiteboardArtifact }): ReactElement {
  const { t } = useI18n();
  const transportMode = useGuildStore((state) => state.transportMode);
  const guildTheme = useUiStore((state) => state.guildTheme);
  const preview = resolveArtifactPreview(artifact, transportMode, guildTheme);

  if (preview.kind === "markdown") {
    return (
      <div className="rounded-xl border border-gold/50 bg-vellum/55 px-3 py-2">
        <MarkdownLite text={preview.text} className="text-[12.5px] leading-relaxed text-ink" />
      </div>
    );
  }
  if (preview.kind === "code") {
    return <OakConsole wrap>{preview.text}</OakConsole>;
  }
  if (preview.kind === "image") {
    return (
      <div className="flex items-center justify-center rounded-xl border border-gold/50 bg-vellum/55 p-3">
        <img
          src={preview.src}
          alt={preview.alt}
          className="max-h-40 w-auto rounded-lg object-contain"
          loading="lazy"
        />
      </div>
    );
  }
  return (
    <p className="rounded-xl border border-dashed border-gold/50 bg-vellum/45 px-2.5 py-2 text-[12px] leading-snug text-ink-muted">
      {t("whiteboard.artifacts.previewUnavailable")}
    </p>
  );
}
