/** What the demo's pinned artifacts contain, served as bytes the way the daemon serves a pinned blob. */
import type { Locale } from "../../i18n";
import { DaemonClientError } from "../errors";
import { DEMO_ARTIFACTS } from "./seedWhiteboard";

const DEMO_SPRINT_TELEMETRY_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Guildhouse Core: Sprint Telemetry Report</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #fbf6eb;
      --card: #fffdf7;
      --border: #dfcaa0;
      --ink: #35281c;
      --muted: #76634f;
      --sky: #2c7be5;
      --mint: #21966b;
      --gold: #c9861f;
      --rose: #c74b68;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 20px;
      font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
      background: linear-gradient(180deg, #fbf6eb 0%, #f5ebd8 100%);
      color: var(--ink);
      line-height: 1.45;
    }
    .shell { max-width: 920px; margin: 0 auto; display: grid; gap: 16px; }
    .hero {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;
      padding: 16px 20px; border-radius: 16px; border: 2px solid var(--border); background: var(--card);
    }
    .hero h1 { margin: 0; font-size: 20px; letter-spacing: -0.01em; }
    .hero p { margin: 4px 0 0; font-size: 13px; color: var(--muted); }
    .pill {
      display: inline-flex; align-items: center; gap: 6px; padding: 5px 11px; border-radius: 999px;
      font-size: 12px; font-weight: 700; border: 1.5px solid #9ad3ba; background: #eaf8f1; color: var(--mint);
    }
    .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; }
    .kpi {
      padding: 14px 16px; border-radius: 14px; border: 1.5px solid var(--border); background: var(--card);
    }
    .kpi-label { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
    .kpi-value { margin-top: 6px; font-size: 24px; font-weight: 800; }
    .kpi-sub { margin-top: 2px; font-size: 12px; color: var(--muted); }
    .panel {
      padding: 16px 18px; border-radius: 16px; border: 1.5px solid var(--border); background: var(--card);
    }
    .panel-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 12px; }
    .panel-head h2 { margin: 0; font-size: 15px; }
    .filters { display: flex; flex-wrap: wrap; gap: 6px; }
    .filters button {
      border: 1.5px solid var(--border); background: #fbf6eb; color: var(--ink);
      border-radius: 999px; padding: 4px 12px; font-size: 12px; font-weight: 700; cursor: pointer;
    }
    .filters button[aria-pressed="true"] {
      border-color: var(--sky); background: var(--sky); color: #fff;
    }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 9px 10px; border-bottom: 1px solid #efe3cc; }
    th { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
    tr:last-child td { border-bottom: 0; }
    .status { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 700; }
    .status.ok { background: #eaf8f1; color: var(--mint); }
    .status.review { background: #eef4ff; color: var(--sky); }
    .chart-wrap { width: 100%; overflow-x: auto; }
    svg { display: block; width: 100%; height: auto; }
  </style>
</head>
<body>
  <main class="shell">
    <header class="hero">
      <div>
        <h1>Guildhouse Core: Sprint Telemetry Report</h1>
        <p>Pinned snapshot from branch <code>feat/campus-hud</code> (commit <code>a94f2c10</code>)</p>
      </div>
      <span id="sandbox-pill" class="pill">Isolated HTML Artifact</span>
    </header>

    <section class="kpis" aria-label="Key sprint metrics">
      <article class="kpi">
        <div class="kpi-label">Completed Turns</div>
        <div class="kpi-value" style="color: var(--sky)">48</div>
        <div class="kpi-sub">+12 vs prior sprint</div>
      </article>
      <article class="kpi">
        <div class="kpi-label">Checks Passing</div>
        <div class="kpi-value" style="color: var(--mint)">100%</div>
        <div class="kpi-sub">cargo test + web suite</div>
      </article>
      <article class="kpi">
        <div class="kpi-label">Median Turn Time</div>
        <div class="kpi-value" style="color: var(--gold)">18.4s</div>
        <div class="kpi-sub">across 3 active seats</div>
      </article>
      <article class="kpi">
        <div class="kpi-label">Blocked Approvals</div>
        <div class="kpi-value" style="color: var(--rose)">1</div>
        <div class="kpi-sub">awaiting full payload</div>
      </article>
    </section>

    <section class="panel">
      <div class="panel-head">
        <h2>Turns by Companion (Last 5 Days)</h2>
      </div>
      <div class="chart-wrap">
        <svg viewBox="0 0 640 165" role="img" aria-label="Bar chart of turns completed per day">
          <line x1="36" y1="132" x2="620" y2="132" stroke="#dfcaa0" stroke-width="1.5" />
          <g font-size="11" fill="#76634f" text-anchor="middle">
            <rect x="64" y="72" width="22" height="60" rx="5" fill="#2c7be5" />
            <rect x="90" y="88" width="22" height="44" rx="5" fill="#21966b" />
            <rect x="116" y="62" width="22" height="70" rx="5" fill="#c9861f" />
            <text x="101" y="150">Mon</text>

            <rect x="184" y="54" width="22" height="78" rx="5" fill="#2c7be5" />
            <rect x="210" y="70" width="22" height="62" rx="5" fill="#21966b" />
            <rect x="236" y="82" width="22" height="50" rx="5" fill="#c9861f" />
            <text x="221" y="150">Tue</text>

            <rect x="304" y="42" width="22" height="90" rx="5" fill="#2c7be5" />
            <rect x="330" y="64" width="22" height="68" rx="5" fill="#21966b" />
            <rect x="356" y="50" width="22" height="82" rx="5" fill="#c9861f" />
            <text x="341" y="150">Wed</text>

            <rect x="424" y="60" width="22" height="72" rx="5" fill="#2c7be5" />
            <rect x="450" y="48" width="22" height="84" rx="5" fill="#21966b" />
            <rect x="476" y="66" width="22" height="66" rx="5" fill="#c9861f" />
            <text x="461" y="150">Thu</text>

            <rect x="544" y="34" width="22" height="98" rx="5" fill="#2c7be5" />
            <rect x="570" y="52" width="22" height="80" rx="5" fill="#21966b" />
            <rect x="596" y="44" width="22" height="88" rx="5" fill="#c9861f" />
            <text x="581" y="150">Fri</text>
          </g>
        </svg>
      </div>
    </section>

    <section class="panel">
      <div class="panel-head">
        <h2>Workstream Breakdown</h2>
        <div class="filters" role="group" aria-label="Filter by seat">
          <button type="button" data-seat="all" aria-pressed="true">All</button>
          <button type="button" data-seat="Claude" aria-pressed="false">Claude</button>
          <button type="button" data-seat="GPT" aria-pressed="false">GPT</button>
          <button type="button" data-seat="Gemini" aria-pressed="false">Gemini</button>
        </div>
      </div>
      <table>
        <thead>
          <tr><th>Workstream</th><th>Seat</th><th>Tokens</th><th>Status</th></tr>
        </thead>
        <tbody id="rows">
          <tr data-seat="Gemini"><td>Unified Artifact Card &amp; HTML Sandbox</td><td>Gemini</td><td>42.1K</td><td><span class="status ok">Verified</span></td></tr>
          <tr data-seat="Claude"><td>Companion CSRF &amp; Payload Gate</td><td>Claude</td><td>68.4K</td><td><span class="status review">In Review</span></td></tr>
          <tr data-seat="GPT"><td>Workspace Verification Pipeline</td><td>GPT</td><td>51.8K</td><td><span class="status ok">Verified</span></td></tr>
          <tr data-seat="Gemini"><td>Campus Minimap Viewport Sync</td><td>Gemini</td><td>29.3K</td><td><span class="status ok">Verified</span></td></tr>
        </tbody>
      </table>
    </section>
  </main>
  <script>
    (function () {
      var pill = document.getElementById("sandbox-pill");
      if (pill) {
        var isolated = typeof window.__TAURI__ === "undefined" && typeof window.__TAURI_INTERNALS__ === "undefined";
        try { void window.localStorage; isolated = false; } catch (e) {}
        pill.textContent = isolated ? "Sandbox Verified: Isolated" : "Sandbox Check Warning";
      }
      var buttons = document.querySelectorAll(".filters button");
      var rows = document.querySelectorAll("#rows tr");
      buttons.forEach(function (btn) {
        btn.addEventListener("click", function () {
          var target = btn.getAttribute("data-seat");
          buttons.forEach(function (other) {
            other.setAttribute("aria-pressed", other === btn ? "true" : "false");
          });
          rows.forEach(function (row) {
            row.hidden = target !== "all" && row.getAttribute("data-seat") !== target;
          });
        });
      });
    })();
  </script>
</body>
</html>`;

const DEMO_HUD_LAYOUT_MD = `## Guildhouse HUD & Corner Layout

- **Top-left**: Guild Crest, active transport badge, and quick room lighting switcher.
- **Top-right**: Activity Log, Projects Showcase, Whiteboard, Build Mode, Search, Settings, and the More menu.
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

const DEMO_HUD_LAYOUT_MD_ZH = `## 公会小屋 HUD 与四角布局

- **左上角**：公会徽章、当前连接状态与快捷光线切换。
- **右上角**：动态日志、项目总览、共享白板、建造模式、搜索、设置与「更多」菜单。
- **底部居中**：伙伴队列条与快捷提示输入框，支持 \`@提及\` 与 \`/命令\` 路由。
- **右下角**：交互式小屋小地图，支持点击平移与拖动视口。`;

const DEMO_LIGHTING_MOODS_MD_ZH = `## 小屋光线氛围

1. **晨光** - 清透天光主照搭配微凉白桦高光。
2. **午后** - 柔和暖阳洒满主工作桌区域。
3. **暖灯之夜** - 低环境天光搭配柔和台灯与纸灯笼暖光。`;

const DEMO_PALETTE_NOTES_MD = `## Palette scratch notes

- Dusk rooms lean on the lavender ramp; keep the gold accent for rewards only.
- Try a cooler shadow tint under the rug before the next lighting pass.
- Not pinned: kept here so links to it keep working.`;

const TEXT_BY_ID: ReadonlyMap<string, string> = new Map([
  [DEMO_ARTIFACTS.telemetryReport.artifactId, DEMO_SPRINT_TELEMETRY_HTML],
  [DEMO_ARTIFACTS.hudLayout.artifactId, DEMO_HUD_LAYOUT_MD],
  [DEMO_ARTIFACTS.lightingMoods.artifactId, DEMO_LIGHTING_MOODS_MD],
  [DEMO_ARTIFACTS.companion.artifactId, DEMO_COMPANION_RS],
  [DEMO_ARTIFACTS.paletteNotes.artifactId, DEMO_PALETTE_NOTES_MD],
]);

const TEXT_BY_ID_ZH: ReadonlyMap<string, string> = new Map([
  [DEMO_ARTIFACTS.hudLayout.artifactId, DEMO_HUD_LAYOUT_MD_ZH],
  [DEMO_ARTIFACTS.lightingMoods.artifactId, DEMO_LIGHTING_MOODS_MD_ZH],
]);

export async function readDemoArtifact(
  artifactId: string,
  locale: Locale = "en",
): Promise<{ mime: string; bytes: Uint8Array }> {
  const entry = Object.values(DEMO_ARTIFACTS).find((artifact) => artifact.artifactId === artifactId);
  if (!entry) throw new DaemonClientError("NOT_FOUND", "Artifact not found");
  const text = (locale === "zh-CN" ? TEXT_BY_ID_ZH.get(artifactId) : undefined) ?? TEXT_BY_ID.get(artifactId);
  if (text !== undefined) return { mime: entry.mimeType, bytes: new TextEncoder().encode(text) };
  const response = await fetch("/assets/pack-fantasy/icons/icon_shield.webp");
  if (!response.ok) throw new DaemonClientError("NOT_FOUND", "Artifact not found");
  return { mime: entry.mimeType, bytes: new Uint8Array(await response.arrayBuffer()) };
}
