/** One row per coding CLI: does it work, who is signed in, how much quota is left, and what to do if it does not work. */
import type { HarnessHealth, HarnessKind, HarnessSignInCommand } from "@acr/shared-types";
import { ClipboardCopy, ExternalLink, FolderOpen, LogIn, RefreshCw, TriangleAlert, X } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useEffect, useMemo, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { toDaemonClientError } from "../../services";
import { openExternalUrl } from "../../services/externalLinks";
import {
  cancelHarnessSignIn,
  healthFor,
  probeHarnesses,
  startHarnessSignIn,
  submitHarnessSignInInput,
  useGuildStore,
  useHarnessHealth,
  useQuotaRead,
} from "../../stores";
import { captureScopeOrigin, getClient, isScopeOriginActive, settle } from "../../stores/guild/support";
import { CharacterPortraitFrame, GuildBadge, GuildButton, GuildGaugeBar, GuildTextField, cx, toneClass } from "../../ui";
import { copyToClipboard } from "../shared/clipboard";
import { useFormatters } from "../shared/format";
import { useQuotaWarnLevels } from "../shared/warnLevels";
import { RepoPathInput } from "../shared/RepoPathInput";
import { formatQuotaPercent, quotaLeft } from "../stats/quotaMath";
import { HARNESS_FAMILY, HEALTH_TONE, MANAGED_HARNESSES, currentQuotaWindows, formatQuotaWindowLabel, harnessAdvisory, healthAdvice, isUsable, signInCommand } from "./harnessModel";

function SignInCommand({ harness, executable }: { harness: HarnessKind; executable?: string }): ReactElement | null {
  const { t } = useI18n();
  const [command, setCommand] = useState<HarnessSignInCommand | null>(null);
  useEffect(() => {
    let cancelled = false;
    void settle(getClient().getHarnessSignInCommand(harness), null).then((value) => {
      if (!cancelled) setCommand(value);
    });
    return () => {
      cancelled = true;
    };
  }, [harness]);
  if (command === null) return null;
  const text = signInCommand(command, executable);
  return (
    <span className="flex min-w-0 max-w-full items-center gap-1 self-start rounded-xl bg-parchment-elevated py-0.5 pe-0.5 ps-2.5">
      <code className="min-w-0 truncate font-mono text-[12.5px] text-ink" title={text}>{text}</code>
      <GuildButton size="xs" variant="ghost" iconOnly aria-label={t("harness.copyCommand")} title={t("harness.copyCommand")} onClick={() => copyToClipboard(text)}>
        <ClipboardCopy />
      </GuildButton>
    </span>
  );
}

/** One-click in-app CLI sign-in control (Claude, Codex, Antigravity) with auto-opened browser link, code paste, and cancel. */
export function HarnessSignInControls({
  harness,
  prominent = true,
  labelKey,
}: {
  harness: HarnessKind;
  prominent?: boolean;
  labelKey?: "harness.signIn.action" | "harness.signIn.again";
}): ReactElement | null {
  const { t } = useI18n();
  const progress = useHarnessHealth((state) => state.signIns[harness] ?? null);
  const canSignIn = useGuildStore((state) => state.capabilities.harnessSignIn);
  const [codeInput, setCodeInput] = useState("");
  const busy = progress !== null && progress.phase !== "finished";

  useEffect(() => {
    if (!busy) setCodeInput("");
  }, [busy]);

  if (!canSignIn || harness === "byok" || typeof getClient().startHarnessSignIn !== "function") return null;

  const openUrl = (url: string): void => {
    void openExternalUrl(url);
  };
  const verifyingCode = Boolean(progress?.submittingInput || progress?.inputSubmitted);
  const canSubmitCode =
    busy &&
    progress.phase === "waiting_for_browser" &&
    progress.acceptsCodeInput &&
    (progress.needsInput || verifyingCode) &&
    typeof getClient().submitHarnessSignInInput === "function";

  const handleSubmitCode = async (): Promise<void> => {
    const trimmed = codeInput.trim();
    if (!trimmed || verifyingCode) return;
    const submitted = await submitHarnessSignInInput(harness, trimmed);
    if (submitted) setCodeInput("");
  };

  return (
    <div className="flex min-w-0 flex-col items-start gap-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        {busy ? (
          <>
            <GuildButton size="xs" variant="sky" loading disabled>
              {t(
                verifyingCode
                  ? "harness.signIn.verifying"
                  : progress.phase === "starting"
                    ? "harness.signIn.starting"
                    : "harness.signIn.waiting",
              )}
            </GuildButton>
            {progress.authUrl ? (
              <GuildButton size="xs" variant="ghost" leadingIcon={<ExternalLink />} onClick={() => openUrl(progress.authUrl!)}>
                {t("harness.signIn.openLink")}
              </GuildButton>
            ) : null}
            <GuildButton size="xs" variant="ghost" leadingIcon={<X />} onClick={() => void cancelHarnessSignIn(harness)}>
              {t("harness.signIn.cancel")}
            </GuildButton>
          </>
        ) : (
          <GuildButton
            size="xs"
            variant={prominent ? "gold" : "ghost"}
            leadingIcon={<LogIn />}
            onClick={() => void startHarnessSignIn(harness)}
          >
            {t(labelKey ?? (prominent ? "harness.signIn.action" : "harness.signIn.again"))}
          </GuildButton>
        )}
      </div>
      {busy && progress.userCode ? (
        <span className="flex min-w-0 max-w-full items-center gap-1 rounded-xl bg-parchment-elevated py-0.5 pe-0.5 ps-2.5">
          <code className="font-mono text-[12.5px] font-semibold text-ink">
            {t("harness.signIn.userCode", { code: progress.userCode })}
          </code>
          <GuildButton
            size="xs"
            variant="ghost"
            iconOnly
            aria-label={t("harness.copyCommand")}
            title={t("harness.copyCommand")}
            onClick={() => copyToClipboard(progress.userCode!)}
          >
            <ClipboardCopy />
          </GuildButton>
        </span>
      ) : null}
      {canSubmitCode ? (
        <form
          className="flex w-full max-w-[46ch] flex-wrap items-center gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSubmitCode();
          }}
        >
          <GuildTextField
            size="sm"
            mono
            className="min-w-[180px] flex-1"
            value={codeInput}
            onValueChange={setCodeInput}
            onEnter={() => void handleSubmitCode()}
            placeholder={t("harness.signIn.codePlaceholder")}
            aria-label={t("harness.signIn.codeLabel")}
            disabled={verifyingCode}
            autoComplete="off"
            spellCheck={false}
          />
          <GuildButton
            size="xs"
            variant="gold"
            type="submit"
            loading={verifyingCode}
            disabled={verifyingCode || codeInput.trim().length === 0}
          >
            {t("harness.signIn.submitCode")}
          </GuildButton>
        </form>
      ) : null}
      {busy && progress.inputError ? (
        <p role="alert" className="break-words text-[12px] text-rose-deep">{progress.inputError}</p>
      ) : canSubmitCode && !verifyingCode ? (
        <p className="break-words text-[12px] text-ink-soft">{t("harness.signIn.codeHint")}</p>
      ) : null}
      {progress?.phase === "finished" && progress.message ? (
        <p role="alert" className="break-words text-[12px] text-rose-deep">{progress.message}</p>
      ) : null}
    </div>
  );
}

function HarnessRow({ harness, health, footer }: { harness: HarnessKind; health: HarnessHealth | null; footer: ReactNode }): ReactElement {
  const { t, locale } = useI18n();
  const { relative } = useFormatters();
  const records = useGuildStore((state) => state.ledgers?.accountQuotas);
  const quotas = useMemo(() => (health ? currentQuotaWindows(health, records ?? []) : []), [health, records]);
  useQuotaRead(harness);
  const levels = useQuotaWarnLevels();
  const family = HARNESS_FAMILY[harness];
  const name = t(`settings.harness.name.${harness}`);
  const advice = health ? healthAdvice(health) : null;
  const advisory = harnessAdvisory(health);
  const tone = health ? HEALTH_TONE[health.state] : "neutral";
  const path = health?.executableOverride ?? health?.displayPath;
  const account = health === null ? null : (health.accountLabel ?? (health.auth === "signed_in" ? t("harness.account.signedIn") : null));
  return (
    <li className={cx("flex min-w-0 flex-wrap items-start gap-x-4 gap-y-3 rounded-2xl border-s-4 border-[var(--tone)] bg-vellum/55 p-3", toneClass(tone))}>
      {family ? <CharacterPortraitFrame family={family} name={name} size={56} showCrown={false} /> : null}
      <div className="flex min-w-0 flex-1 basis-56 flex-col gap-1.5">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="pcr-display text-[15px] text-ink">{name}</span>
          <GuildBadge size="sm" tone={tone} shape={tone === "mint" || tone === "sky" ? "circle" : tone === "neutral" ? "square" : "triangle"}>
            {t(`harness.state.${health?.state ?? "unchecked"}`)}
          </GuildBadge>
          {health?.version ? <span className="font-mono text-[12px] text-ink-muted">{health.version}</span> : null}
        </div>
        {account ? <p className="text-[13px] leading-snug text-ink-soft">{account}</p> : null}
        {advice ? <p className="max-w-[60ch] text-[13px] leading-snug text-ink">{t(advice.key, advice.params)}</p> : null}
        {advisory ? (
          <p className="flex max-w-[60ch] items-start gap-1.5 text-[12.5px] font-bold leading-snug text-amber-deep">
            <TriangleAlert size={14} aria-hidden="true" className="mt-px flex-none" />
            <span className="min-w-0">{t(advisory)}</span>
          </p>
        ) : null}
        {harness === "codex" && health?.windowsSandbox === "missing" ? (
          <p className="text-[12.5px] font-bold leading-snug text-amber-deep">{t("harness.windowsSandbox.missing")}</p>
        ) : null}
        {advice?.signIn ? (
          <div className="flex min-w-0 flex-wrap items-start gap-2">
            <HarnessSignInControls harness={harness} prominent />
            <SignInCommand harness={harness} executable={health?.executableOverride} />
          </div>
        ) : null}
        {path ? (
          <p dir="auto" className="truncate font-mono text-[11.5px] text-ink-muted" title={path}>
            {path}
          </p>
        ) : null}
        {footer}
      </div>
      {quotas.length > 0 ? (
        <div className="flex min-w-0 flex-1 basis-48 flex-col gap-2">
          {quotas.map((quota) => {
            const label = formatQuotaWindowLabel(t, quota);
            const left = quota.usedPercent === null ? null : quotaLeft(quota.usedPercent / 100);
            const leftText = left === null ? null : t("ledgers.quotaLeft", { value: formatQuotaPercent(left, locale) });
            return (
              <GuildGaugeBar
                key={`${quota.label}:${quota.windowMinutes ?? ""}`}
                size="sm"
                segments={10}
                label={label}
                tone="mint"
                lowIsBad
                thresholds={levels}
                value={left}
                valueText={leftText === null ? undefined : quota.resetsAt ? `${leftText} · ${t("harness.quota.resets", { time: relative(quota.resetsAt) })}` : leftText}
              />
            );
          })}
        </div>
      ) : null}
    </li>
  );
}

export interface HarnessHealthListProps {
  harnesses?: readonly HarnessKind[];
  /** Adds a line under a CLI's details. */
  footerFor?: (harness: HarnessKind) => ReactNode;
}

/** Asks once when first shown; after that the button does. */
export function HarnessHealthList({ harnesses = MANAGED_HARNESSES, footerFor }: HarnessHealthListProps): ReactElement {
  const { t } = useI18n();
  const supported = useGuildStore((state) => state.capabilities.harnessHealth);
  const canPickNative = useGuildStore((state) => state.capabilities.folderPicker && state.transportMode === "tauri");
  const canEditPath = useGuildStore((state) => state.capabilities.harnessExecutablePath);
  const canSignIn = useGuildStore((state) => state.capabilities.harnessSignIn);
  const problems = useGuildStore((state) => state.snapshot?.healthProblems);
  const health = useHarnessHealth((state) => state.health);
  const checking = useHarnessHealth((state) => state.checking);
  const error = useHarnessHealth((state) => state.error);
  const signIns = useHarnessHealth((state) => state.signIns);
  const [changing, setChanging] = useState<{ harness: HarnessKind; autoDetect: boolean } | null>(null);
  const [editingPath, setEditingPath] = useState<{ harness: HarnessKind; value: string } | null>(null);
  const [pathError, setPathError] = useState<{ harness: HarnessKind; message: string } | null>(null);
  const prevHealthRef = useRef(health);

  useEffect(() => {
    if (useHarnessHealth.getState().health === null) void probeHarnesses(false);
  }, [supported]);

  useEffect(() => {
    if (pathError === null) return;
    const activeSignIn = signIns[pathError.harness];
    if (checking || (activeSignIn !== undefined && activeSignIn.phase !== "finished")) {
      setPathError(null);
    }
  }, [checking, pathError, signIns]);

  useEffect(() => {
    if (prevHealthRef.current !== health) {
      prevHealthRef.current = health;
      setPathError(null);
    }
  }, [health]);

  async function changePath(harness: HarnessKind, autoDetect: boolean): Promise<void> {
    const get = useGuildStore.getState;
    setChanging({ harness, autoDetect });
    setPathError(null);
    try {
      const origin = captureScopeOrigin(get);
      const result = autoDetect && !canPickNative
        ? await origin.client.setHarnessExecutablePath?.(harness, null)
        : await origin.client.changeHarnessExecutable?.(harness, autoDetect);
      if (result && isScopeOriginActive(get, origin)) useHarnessHealth.getState().apply(result);
    } catch (err) {
      setPathError({ harness, message: toDaemonClientError(err).message });
    } finally {
      setChanging(null);
    }
  }

  async function saveRemotePath(harness: HarnessKind, rawPath: string): Promise<void> {
    const trimmed = rawPath.trim();
    if (!trimmed) return;
    const get = useGuildStore.getState;
    setChanging({ harness, autoDetect: false });
    setPathError(null);
    try {
      const origin = captureScopeOrigin(get);
      const result = await origin.client.setHarnessExecutablePath?.(harness, trimmed);
      if (result && isScopeOriginActive(get, origin)) {
        useHarnessHealth.getState().apply(result);
        setEditingPath(null);
      }
    } catch (err) {
      setPathError({ harness, message: toDaemonClientError(err).message });
    } finally {
      setChanging(null);
    }
  }

  // A CLI shown alone has the button among its own; a list has one for all of them.
  const alone = harnesses.length === 1;
  const recheck = supported ? (
    <GuildButton
      size={alone ? "xs" : "sm"}
      variant={alone ? "ghost" : "sky"}
      leadingIcon={<RefreshCw />}
      loading={checking}
      disabled={changing !== null}
      onClick={() => {
        setPathError(null);
        void probeHarnesses(true);
      }}
    >
      {t("harness.check")}
    </GuildButton>
  ) : null;
  const status = !supported ? t("harness.unavailable") : checking ? t("harness.checking") : error ? t("harness.checkFailed", { message: error }) : null;

  return (
    <div className="flex min-w-0 flex-col gap-2.5">
      {problems?.map((problem) => (
        <p key={problem} role="alert" className="flex items-start gap-2 rounded-2xl border-2 border-rose/50 bg-rose/8 px-3 py-2 text-[13px] leading-snug text-ink">
          <TriangleAlert size={17} aria-hidden="true" className="mt-px flex-none text-rose-deep" />
          <span className="min-w-0">{t(`harness.problem.${problem}`)}</span>
        </p>
      ))}
      <ul className="flex min-w-0 flex-col gap-2.5">
        {harnesses.map((harness) => {
          const item = healthFor(health, harness);
          return (
            <HarnessRow key={harness} harness={harness} health={item} footer={(
              <>
                {(alone || canPickNative || canEditPath || canSignIn) && harness !== "byok" ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {alone ? recheck : null}
                    {canSignIn && isUsable(item) ? (
                      <HarnessSignInControls harness={harness} prominent={false} labelKey="harness.signIn.again" />
                    ) : null}
                    {canPickNative ? (
                      <GuildButton size="xs" variant="ghost" leadingIcon={<FolderOpen />} disabled={checking || changing !== null}
                        loading={changing?.harness === harness && !changing.autoDetect} onClick={() => void changePath(harness, false)}>
                        {t(item?.executableOverride ? "harness.executable.change" : "harness.executable.choose")}
                      </GuildButton>
                    ) : canEditPath ? (
                      <GuildButton
                        size="xs"
                        variant="ghost"
                        leadingIcon={<FolderOpen />}
                        disabled={checking || changing !== null}
                        onClick={() => {
                          setPathError(null);
                          setEditingPath((current) =>
                            current?.harness === harness
                              ? null
                              : { harness, value: item?.executableOverride ?? item?.displayPath ?? "" },
                          );
                        }}
                      >
                        {t(item?.executableOverride ? "harness.executable.change" : "harness.executable.choose")}
                      </GuildButton>
                    ) : null}
                    {(canPickNative || canEditPath) && item?.executableOverride ? (
                      <GuildButton size="xs" variant="ghost" disabled={checking || changing !== null}
                        loading={changing?.harness === harness && changing.autoDetect} onClick={() => void changePath(harness, true)}>
                        {t("harness.executable.auto")}
                      </GuildButton>
                    ) : null}
                  </div>
                ) : null}
                {!canPickNative && canEditPath && editingPath?.harness === harness ? (
                  <form
                    className="flex w-full max-w-[52ch] flex-col gap-1.5 pt-1"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void saveRemotePath(harness, editingPath.value);
                    }}
                  >
                    <RepoPathInput
                      mode="files"
                      value={editingPath.value}
                      onChange={(value) => setEditingPath({ harness, value })}
                      label={t("harness.executable.pathLabel")}
                      placeholder={t("harness.executable.pathPlaceholder")}
                      disabled={changing !== null}
                    />
                    <div className="flex flex-wrap items-center gap-1.5">
                      <GuildButton
                        size="xs"
                        variant="gold"
                        type="submit"
                        loading={changing?.harness === harness && !changing.autoDetect}
                        disabled={changing !== null || editingPath.value.trim().length === 0}
                      >
                        {t("common.save")}
                      </GuildButton>
                      <GuildButton
                        size="xs"
                        variant="ghost"
                        type="button"
                        disabled={changing !== null}
                        onClick={() => setEditingPath(null)}
                      >
                        {t("common.cancel")}
                      </GuildButton>
                    </div>
                  </form>
                ) : null}
                {pathError?.harness === harness ? (
                  <p role="alert" className="break-words text-[12.5px] text-rose-deep">
                    {t("harness.executable.error", { message: pathError.message })}
                  </p>
                ) : null}
                {footerFor?.(harness)}
              </>
            )} />
          );
        })}
      </ul>
      <div className={alone ? "contents" : "flex min-w-0 flex-wrap items-center gap-2"}>
        {alone ? null : recheck}
        <p role="status" className={cx("min-w-0 flex-1 text-[12.5px] leading-snug", alone && (checking || status === null) && "sr-only", error ? "font-bold text-rose-deep" : "text-ink-muted")}>
          {status}
        </p>
      </div>
    </div>
  );
}
