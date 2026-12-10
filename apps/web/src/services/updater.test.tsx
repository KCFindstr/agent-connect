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
import { parseAutoCheckPreference, parseCheckIntervalHours, useUpdateStore } from "../stores";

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

    // Auto-download triggers automatically when enabled and canAutoInstall is true.
    useUpdateStore.getState().resetUpdateState();
    let downloadCalls = 0;
    await useUpdateStore.getState().checkForUpdates({
      source: "auto",
      client: {
        checkForUpdates: () => Promise.resolve({ ...cleanAvailable, canAutoInstall: true }),
        downloadUpdate: () => {
          downloadCalls += 1;
          return Promise.resolve({
            version: "0.2.0",
            phase: "ready",
            downloadedBytes: 1024,
            totalBytes: 1024,
          });
        },
      },
    });
    await new Promise((r) => setTimeout(r, 0));
    assert(downloadCalls === 1, "auto-download starts in background when enabled");
    assert(useUpdateStore.getState().downloadPhase === "ready", "store transitions to ready after download");

    // Turning off auto-download skips automatic background download on check.
    useUpdateStore.getState().resetUpdateState();
    useUpdateStore.getState().setAutoDownloadEnabled(false);
    let skippedCalls = 0;
    await useUpdateStore.getState().checkForUpdates({
      source: "auto",
      client: {
        checkForUpdates: () => Promise.resolve({ ...cleanAvailable, canAutoInstall: true }),
        downloadUpdate: () => {
          skippedCalls += 1;
          return Promise.resolve({
            version: "0.2.0",
            phase: "ready",
            downloadedBytes: 1024,
            totalBytes: 1024,
          });
        },
      },
    });
    await new Promise((r) => setTimeout(r, 0));
    assert(skippedCalls === 0, "auto-download stays idle when user disables auto-download toggle");

    // Overlapping checkForUpdates during an in-flight download must NOT wedge future download retries.
    useUpdateStore.getState().resetUpdateState();
    useUpdateStore.getState().setAutoDownloadEnabled(false);
    await useUpdateStore.getState().checkForUpdates({
      source: "manual",
      client: { checkForUpdates: () => Promise.resolve({ ...cleanAvailable, canAutoInstall: true }) },
    });
    let releaseFirstDownload: (() => void) | null = null;
    const firstDownload = useUpdateStore.getState().downloadUpdate({
      client: {
        downloadUpdate: () =>
          new Promise((_, reject) => {
            releaseFirstDownload = () => reject(new Error("transient network error"));
          }),
      },
    });
    // Start an overlapping check that increments checkGeneration while firstDownload is in flight.
    await useUpdateStore.getState().checkForUpdates({
      source: "manual",
      client: { checkForUpdates: () => Promise.resolve({ ...cleanAvailable, canAutoInstall: true }) },
    });
    if (releaseFirstDownload) (releaseFirstDownload as () => void)();
    await firstDownload;
    let retryCalls = 0;
    const retryRes = await useUpdateStore.getState().downloadUpdate({
      client: {
        downloadUpdate: () => {
          retryCalls += 1;
          return Promise.resolve({
            version: "0.2.0",
            phase: "ready",
            downloadedBytes: 2048,
            totalBytes: 2048,
          });
        },
      },
    });
    assert(retryCalls === 1 && retryRes?.phase === "ready", "download retry succeeds after overlapping check");

    // Overlapping checkForUpdates while installUpdate is active must NOT reset installing phase or trigger re-download.
    let releaseInstall: (() => void) | null = null;
    const installingPromise = useUpdateStore.getState().installUpdate({
      client: {
        installUpdate: () =>
          new Promise<void>((resolve) => {
            releaseInstall = resolve;
          }),
      },
    });
    assert(useUpdateStore.getState().downloadPhase === "installing", "store enters installing phase");
    let redownloadCalls = 0;
    await useUpdateStore.getState().checkForUpdates({
      source: "auto",
      client: {
        checkForUpdates: () => Promise.resolve({ ...cleanAvailable, canAutoInstall: true }),
        downloadUpdate: () => {
          redownloadCalls += 1;
          return Promise.resolve({ version: "0.2.0", phase: "ready", downloadedBytes: 1, totalBytes: 1 });
        },
      },
    });
    assert(useUpdateStore.getState().downloadPhase === "installing", "overlapping check preserves active installing phase");
    assert(redownloadCalls === 0, "overlapping check does not restart download during install");
    if (releaseInstall) (releaseInstall as () => void)();
    await installingPromise;

    // A transient failed recheck after an update is downloaded must preserve Ready state + Restart CTA.
    useUpdateStore.getState().resetUpdateState();
    await useUpdateStore.getState().checkForUpdates({
      source: "auto",
      client: {
        checkForUpdates: () => Promise.resolve({ ...cleanAvailable, canAutoInstall: true }),
        downloadUpdate: () =>
          Promise.resolve({ version: "0.2.0", phase: "ready", downloadedBytes: 4096, totalBytes: 4096 }),
      },
    });
    await new Promise((r) => setTimeout(r, 0));
    assert(useUpdateStore.getState().downloadPhase === "ready", "update is downloaded and ready");
    await useUpdateStore.getState().checkForUpdates({
      source: "auto",
      client: {
        checkForUpdates: () =>
          Promise.resolve({
            status: "unavailable",
            currentVersion: "0.1.0",
            unavailableReason: "network",
            checkedAt: "2026-12-10T12:00:00Z",
          }),
      },
    });
    assert(useUpdateStore.getState().downloadPhase === "ready", "ready state survives unavailable recheck");
    assert(useUpdateStore.getState().result?.status === "update_available", "ready update metadata stays visible");
    assert(useUpdateStore.getState().recheckError === "network", "transient recheck error is recorded separately");

    await useUpdateStore.getState().checkForUpdates({
      client: {
        checkForUpdates: async () => ({
          status: "unavailable",
          currentVersion: "0.1.0",
          unavailableReason: "invalid_response",
          cachedUpdateInvalidated: true,
          checkedAt: "2026-12-10T12:05:00Z",
        }),
      },
    });
    const invalidatedUpdate = useUpdateStore.getState();
    assert(invalidatedUpdate.downloadPhase === "idle", "cache invalidation clears the ready state");
    assert(invalidatedUpdate.downloadedVersion === null, "cache invalidation clears the downloaded version");
    assert(invalidatedUpdate.result?.status === "unavailable", "cache invalidation exposes the failed check");
    assert(invalidatedUpdate.result?.cachedUpdateInvalidated === true, "sanitizer preserves native cache invalidation");
    assert(invalidatedUpdate.recheckError === null, "cache invalidation clears the earlier transient error");

    assert(parseCheckIntervalHours("0") === 0, "parses startup-only interval");
    assert(parseCheckIntervalHours("12") === 12, "parses 12-hour interval");
    assert(parseCheckIntervalHours("invalid") === 6, "falls back to default 6-hour interval");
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

  const hudPillReadyEn = renderToStaticMarkup(<UpdateAvailablePill version="0.2.0" ready t={enT} onClick={noop} />);
  assert(hudPillReadyEn.includes("Restart for v0.2.0"), "HUD pill switches to restart label once downloaded");

  const aboutReadyAuto = renderToStaticMarkup(
    <AppUpdateSectionView
      currentVersion="0.1.0"
      canCheckUpdates
      autoCheckEnabled
      autoDownloadEnabled
      checking={false}
      result={{ ...cleanAvailable, canAutoInstall: true }}
      downloadPhase="ready"
      downloadedVersion="0.2.0"
      downloadedBytes={1024}
      totalBytes={1024}
      recheckError="network"
      busyAgentCount={2}
      locale="en"
      t={enT}
      onCheckForUpdates={noop}
      onToggleAutoCheck={noop}
      onToggleAutoDownload={noop}
      onChangeCheckInterval={noop}
      onDownloadUpdate={noop}
      onInstallUpdate={noop}
      onOpenTrustedUrl={noop}
    />,
  );
  assert(aboutReadyAuto.includes("Restart to update v0.2.0"), "About section shows Restart to update button when ready");
  assert(aboutReadyAuto.includes("Could not reach GitHub Releases"), "About section surfaces transient recheck error while keeping Restart button");
  assert(aboutReadyAuto.includes("2 agent(s) are currently working"), "About section warns when agents are active");
  assert(aboutReadyAuto.includes("Download updates automatically"), "About section renders auto-download toggle");
  assert(aboutReadyAuto.includes("Periodic background checks"), "About section renders check interval selector");
  assert(aboutReadyAuto.includes("Every 6 hours"), "About section renders interval options");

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
