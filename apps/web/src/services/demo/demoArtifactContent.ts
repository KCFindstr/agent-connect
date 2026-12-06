/** What the demo's pinned artifacts contain, served as bytes the way the daemon serves a pinned blob. */
import { DaemonClientError } from "../errors";
import { DEMO_ARTIFACTS } from "./seedWhiteboard";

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

const TEXT_BY_ID: ReadonlyMap<string, string> = new Map([
  [DEMO_ARTIFACTS.hudLayout.artifactId, DEMO_HUD_LAYOUT_MD],
  [DEMO_ARTIFACTS.lightingMoods.artifactId, DEMO_LIGHTING_MOODS_MD],
  [DEMO_ARTIFACTS.companion.artifactId, DEMO_COMPANION_RS],
]);

export async function readDemoArtifact(artifactId: string): Promise<{ mime: string; bytes: Uint8Array }> {
  const entry = Object.values(DEMO_ARTIFACTS).find((artifact) => artifact.artifactId === artifactId);
  if (!entry) throw new DaemonClientError("NOT_FOUND", "Artifact not found");
  const text = TEXT_BY_ID.get(artifactId);
  if (text !== undefined) return { mime: entry.mimeType, bytes: new TextEncoder().encode(text) };
  const response = await fetch("/assets/pack-default/icons/icon_shield.webp");
  if (!response.ok) throw new DaemonClientError("NOT_FOUND", "Artifact not found");
  return { mime: entry.mimeType, bytes: new Uint8Array(await response.arrayBuffer()) };
}
