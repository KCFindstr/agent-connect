/** Unit tests for update URL validation, payload sanitization, update store, HUD indicator, and About update UI. */
import type { UpdateCheckResult } from "@acr/shared-types";
import { renderToStaticMarkup } from "react-dom/server";

import { TopRightOrbCluster, UpdateAvailablePill } from "../features/hud/TopRightOrbCluster";
import { AppUpdateSectionView } from "../features/settings/AppUpdateSection";
import { translate } from "../i18n";
import type { TranslateFn } from "../i18n";
import { createDemoSandboxClient } from "./demoSandbox";
import {
  isTrustedReleaseUrl,
  normalizeTrustedReleaseUrl,
  resolveReleasePageUrl,
  resolveUpdateActionUrl,
  sanitizeUpdateCheckResult,
} from "./updater";
import { parseAutoCheckPreference, useUpdateStore } from "../stores";

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`updater test failed: ${message}`);
  }
}

export async function runUpdaterTests(): Promise<{ passed: number }> {
  let passed = 0;

  // 1. Strict GitHub Release URL origin and path validation.
  assert(
    normalizeTrustedReleaseUrl("https://github.com/KCFindstr/agent-connect/releases/tag/v0.2.0") ===
      "https://github.com/KCFindstr/agent-connect/releases/tag/v0.2.0",
    "accepts canonical GitHub release tag URL",
  );
  assert(
    isTrustedReleaseUrl(
      "https://github.com/KCFindstr/agent-connect/releases/download/v0.2.0/Agent-Connect-ReCode_0.2.0_x64-setup.exe",
    ),
    "accepts canonical GitHub release asset download URL",
  );

  for (const rejected of [
    "",
    null,
    undefined,
    42,
    "http://github.com/KCFindstr/agent-connect/releases/tag/v0.2.0",
    "https://evil.github.com/KCFindstr/agent-connect/releases/tag/v0.2.0",
    "https://github.com.evil.com/KCFindstr/agent-connect/releases/tag/v0.2.0",
    "https://github.com:444/KCFindstr/agent-connect/releases/tag/v0.2.0",
    "https://user:pass@github.com/KCFindstr/agent-connect/releases/tag/v0.2.0",
    "https://github.com/KCFindstr/agent-connect-evil/releases/tag/v0.2.0",
    "https://github.com/KCFindstr/agent-connect/issues/1",
    "https://github.com/KCFindstr/agent-connect/releases/tag/v0.2.0?next=https://evil.test",
    "https://github.com/KCFindstr/agent-connect/releases/tag/v0.2.0#top",
    "https://github.com/KCFindstr/agent-connect/releases/download/v0.2.0/../../other/repo/releases/tag/v1",
    "https://github.com\\KCFindstr/agent-connect/releases/tag/v0.2.0",
    "https://github.com/KCFindstr/agent-connect/releases/tag/v0.2.0\n",
  ]) {
    assert(!isTrustedReleaseUrl(rejected), `must reject untrusted URL: ${String(rejected)}`);
  }
  passed += 1;

  // 2. Runtime payload sanitization and fallback URL resolution.
  const cleanAvailable = sanitizeUpdateCheckResult(
    {
      status: "update_available",
      currentVersion: "0.1.0",
      latestVersion: "0.2.0",
      releaseName: "Agent Connect: Re:Code v0.2.0",
      releaseUrl: "https://github.com/KCFindstr/agent-connect/releases/tag/v0.2.0",
      downloadUrl:
        "https://github.com/KCFindstr/agent-connect/releases/download/v0.2.0/Agent-Connect-ReCode_0.2.0_x64-setup.exe",
      downloadAssetName: "Agent-Connect-ReCode_0.2.0_x64-setup.exe",
      releaseNotes: "- First highlight",
      publishedAt: "2026-12-06T12:00:00Z",
      checkedAt: "2026-12-06T13:00:00Z",
    },
    "0.1.0",
  );
  assert(cleanAvailable.status === "update_available", "keeps valid update_available payload");
  assert(
    resolveUpdateActionUrl(cleanAvailable) ===
      "https://github.com/KCFindstr/agent-connect/releases/download/v0.2.0/Agent-Connect-ReCode_0.2.0_x64-setup.exe",
    "prefers validated direct installer download URL",
  );
  assert(
    resolveReleasePageUrl(cleanAvailable) === "https://github.com/KCFindstr/agent-connect/releases/tag/v0.2.0",
    "exposes validated GitHub release page URL",
  );

  const untrustedAsset = sanitizeUpdateCheckResult(
    {
      status: "update_available",
      currentVersion: "0.1.0",
      latestVersion: "0.2.0",
      releaseUrl: "https://github.com/KCFindstr/agent-connect/releases/tag/v0.2.0",
      downloadUrl: "https://attacker.invalid/malware.exe",
      downloadAssetName: "malware.exe",
      checkedAt: "2026-12-06T13:00:00Z",
    },
    "0.1.0",
  );
  assert(untrustedAsset.status === "update_available", "preserves update when releaseUrl is valid");
  assert(untrustedAsset.downloadUrl === undefined, "strips untrusted downloadUrl");
  assert(untrustedAsset.downloadAssetName === undefined, "strips asset name when downloadUrl is rejected");
  assert(
    resolveUpdateActionUrl(untrustedAsset) === "https://github.com/KCFindstr/agent-connect/releases/tag/v0.2.0",
    "falls back to validated releaseUrl when asset URL is absent",
  );

  const untrustedRelease = sanitizeUpdateCheckResult(
    {
      status: "update_available",
      currentVersion: "0.1.0",
      latestVersion: "0.2.0",
      releaseUrl: "https://evil.example/KCFindstr/agent-connect/releases/tag/v0.2.0",
      checkedAt: "2026-12-06T13:00:00Z",
    },
    "0.1.0",
  );
  assert(untrustedRelease.status === "unavailable", "downgrades update with untrusted releaseUrl");
  assert(untrustedRelease.unavailableReason === "invalid_response", "marks untrusted releaseUrl as invalid_response");
  assert(resolveUpdateActionUrl(untrustedRelease) === null, "never returns an action URL for rejected payload");

  const malformed = sanitizeUpdateCheckResult("not-an-object", "0.1.0");
  assert(malformed.status === "unavailable" && malformed.unavailableReason === "invalid_response", "handles malformed payload");
  passed += 1;

  // 3. Store behavior: auto-check toggle parsing, concurrent deduplication, offline errors, and demo fallback.
  assert(parseAutoCheckPreference(null) === true, "auto-check defaults to true");
  assert(parseAutoCheckPreference("true") === true, "auto-check parses true");
  assert(parseAutoCheckPreference("false") === false, "auto-check parses false");
  assert(parseAutoCheckPreference("0") === false, "auto-check parses 0");

  useUpdateStore.getState().resetUpdateState();
  try {
    let calls = 0;
    let releaseResolver: ((value: UpdateCheckResult) => void) | null = null;
    const mockClient = {
      checkForUpdates: () => {
        calls += 1;
        return new Promise<UpdateCheckResult>((resolve) => {
          releaseResolver = resolve;
        });
      },
    };
    const p1 = useUpdateStore.getState().checkForUpdates({ source: "auto", client: mockClient });
    const p2 = useUpdateStore.getState().checkForUpdates({ source: "manual", client: mockClient });
    assert(useUpdateStore.getState().checking === true, "marks store checking while request is in flight");
    assert(calls === 1, "coalesces concurrent update checks into one call");
    if (releaseResolver) {
      const resolveNow: (value: UpdateCheckResult) => void = releaseResolver;
      resolveNow(cleanAvailable);
    }
    const [r1, r2] = await Promise.all([p1, p2]);
    assert(r1.status === "update_available" && r2.status === "update_available", "resolves both callers cleanly");
    assert(useUpdateStore.getState().checking === false, "clears checking flag after completion");

    const offlineResult = await useUpdateStore.getState().checkForUpdates({
      source: "auto",
      client: {
        checkForUpdates: () => Promise.reject(new Error("offline")),
      },
    });
    assert(
      offlineResult.status === "unavailable" && offlineResult.unavailableReason === "network",
      "turns thrown transport errors into graceful unavailable(network)",
    );

    const demo = createDemoSandboxClient();
    try {
      const demoRes = await demo.checkForUpdates();
      assert(demoRes.status === "up_to_date", "demo sandbox reports up_to_date locally without network calls");
    } finally {
      demo.dispose();
    }
  } finally {
    useUpdateStore.getState().resetUpdateState();
  }
  passed += 1;

  // 4. UI rendering: HUD clickable update pill + Settings -> About update section (EN and zh-CN).
  const enT: TranslateFn = (key, params) => translate("en", key, params);
  const zhT: TranslateFn = (key, params) => translate("zh-CN", key, params);
  const noop = (): void => undefined;

  const hudDefault = renderToStaticMarkup(<TopRightOrbCluster />);
  assert(!hudDefault.includes("Update v0.2.0"), "HUD hides update pill when no update is available");

  const hudPillEn = renderToStaticMarkup(<UpdateAvailablePill version="0.2.0" t={enT} onClick={noop} />);
  assert(hudPillEn.includes("Update v0.2.0"), "HUD pill renders English version label");
  assert(hudPillEn.includes("Settings &gt; About"), "HUD pill aria-label points to Settings > About");

  const hudPillZh = renderToStaticMarkup(<UpdateAvailablePill version="0.2.0" t={zhT} onClick={noop} />);
  assert(hudPillZh.includes("更新 v0.2.0"), "HUD pill renders zh-CN version label");

  const aboutUpToDate = renderToStaticMarkup(
    <AppUpdateSectionView
      currentVersion="0.1.0"
      canCheckUpdates
      autoCheckEnabled
      checking={false}
      result={{
        status: "up_to_date",
        currentVersion: "0.1.0",
        latestVersion: "0.1.0",
        releaseUrl: "https://github.com/KCFindstr/agent-connect/releases/tag/v0.1.0",
        checkedAt: "2026-12-06T13:00:00Z",
      }}
      locale="en"
      t={enT}
      onCheckForUpdates={noop}
      onToggleAutoCheck={noop}
      onOpenTrustedUrl={noop}
    />,
  );
  assert(aboutUpToDate.includes("Up to date"), "About section shows up-to-date status");
  assert(aboutUpToDate.includes("Check for updates"), "About section shows manual check button");
  assert(!aboutUpToDate.includes("Update / Download"), "About section hides download CTA when up to date");

  const aboutAvailable = renderToStaticMarkup(
    <AppUpdateSectionView
      currentVersion="0.1.0"
      canCheckUpdates
      autoCheckEnabled
      checking={false}
      result={cleanAvailable}
      locale="en"
      t={enT}
      onCheckForUpdates={noop}
      onToggleAutoCheck={noop}
      onOpenTrustedUrl={noop}
    />,
  );
  assert(aboutAvailable.includes("Update / Download v0.2.0"), "About section renders download action button");
  assert(aboutAvailable.includes("First highlight"), "About section renders sanitized release notes");
  assert(aboutAvailable.includes("Agent-Connect-ReCode_0.2.0_x64-setup.exe"), "About section shows matched installer");
  assert(aboutAvailable.includes("View release on GitHub"), "About section shows secondary GitHub release link");

  const aboutNotPublishedZh = renderToStaticMarkup(
    <AppUpdateSectionView
      currentVersion="0.1.0"
      canCheckUpdates
      autoCheckEnabled
      checking={false}
      result={{
        status: "unavailable",
        currentVersion: "0.1.0",
        unavailableReason: "not_published",
        checkedAt: "2026-12-06T13:00:00Z",
      }}
      locale="zh-CN"
      t={zhT}
      onCheckForUpdates={noop}
      onToggleAutoCheck={noop}
      onOpenTrustedUrl={noop}
    />,
  );
  assert(aboutNotPublishedZh.includes("应用更新"), "zh-CN About section renders localized heading");
  assert(aboutNotPublishedZh.includes("尚未发布"), "zh-CN About section renders unpublished repo explanation");
  assert(aboutNotPublishedZh.includes("检查更新"), "zh-CN About section renders localized check button");
  assert(aboutNotPublishedZh.includes("启动时自动检查更新"), "zh-CN About section renders auto-check toggle");
  passed += 1;

  return { passed };
}
