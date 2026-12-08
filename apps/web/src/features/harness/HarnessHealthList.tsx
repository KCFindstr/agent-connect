/** One row per coding CLI: does it work, who is signed in, how much quota is left, and what to do if it does not work. */
import type { HarnessHealth, HarnessKind, HarnessSignInCommand } from "@acr/shared-types";
import { ClipboardCopy, FolderOpen, RefreshCw, TriangleAlert } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useEffect, useState } from "react";

import { useI18n } from "../../i18n";
import { toDaemonClientError } from "../../services";
import { healthFor, probeHarnesses, useGuildStore, useHarnessHealth } from "../../stores";
import { captureScopeOrigin, getClient, isScopeOriginActive, settle } from "../../stores/guild/support";
import { CharacterPortraitFrame, GuildBadge, GuildButton, GuildGaugeBar, cx, toneClass } from "../../ui";
import { copyToClipboard } from "../shared/clipboard";
import { useFormatters } from "../shared/format";
import { HARNESS_FAMILY, HEALTH_TONE, MANAGED_HARNESSES, healthAdvice, quotaWindowLabel, signInCommand } from "./harnessModel";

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

function HarnessRow({ harness, health, footer }: { harness: HarnessKind; health: HarnessHealth | null; footer: ReactNode }): ReactElement {
  const { t } = useI18n();
  const { relative } = useFormatters();
  const family = HARNESS_FAMILY[harness];
  const name = t(`settings.harness.name.${harness}`);
  const advice = health ? healthAdvice(health) : null;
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
        {harness === "codex" && health?.windowsSandbox === "missing" ? (
          <p className="text-[12.5px] font-bold leading-snug text-amber-deep">{t("harness.windowsSandbox.missing")}</p>
        ) : null}
        {advice?.signIn ? <SignInCommand harness={harness} executable={health?.executableOverride} /> : null}
        {path ? (
          <p dir="auto" className="truncate font-mono text-[11.5px] text-ink-muted" title={path}>
            {path}
          </p>
        ) : null}
        {footer}
      </div>
      {health && health.quota.length > 0 ? (
        <div className="flex min-w-0 flex-1 basis-48 flex-col gap-2">
          {health.quota.map((quota) => {
            const label = quotaWindowLabel(quota);
            const used = quota.usedPercent === null ? null : t("ledgers.quotaUsed", { value: Math.round(quota.usedPercent) });
            return (
              <GuildGaugeBar
                key={`${quota.label}:${quota.windowMinutes ?? ""}`}
                size="sm"
                segments={10}
                label={"text" in label ? label.text : t(label.key, { count: label.count })}
                value={quota.usedPercent === null ? null : quota.usedPercent / 100}
                valueText={used === null ? undefined : quota.resetsAt ? `${used} · ${t("harness.quota.resets", { time: relative(quota.resetsAt) })}` : used}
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
  const canChoose = useGuildStore((state) => state.capabilities.folderPicker && state.transportMode === "tauri");
  const problems = useGuildStore((state) => state.snapshot?.healthProblems);
  const health = useHarnessHealth((state) => state.health);
  const checking = useHarnessHealth((state) => state.checking);
  const error = useHarnessHealth((state) => state.error);
  const [changing, setChanging] = useState<{ harness: HarnessKind; autoDetect: boolean } | null>(null);
  const [pathError, setPathError] = useState<{ harness: HarnessKind; message: string } | null>(null);

  useEffect(() => {
    if (useHarnessHealth.getState().health === null) void probeHarnesses(false);
  }, [supported]);

  async function changePath(harness: HarnessKind, autoDetect: boolean): Promise<void> {
    const get = useGuildStore.getState;
    setChanging({ harness, autoDetect });
    setPathError(null);
    try {
      const origin = captureScopeOrigin(get);
      const result = await origin.client.changeHarnessExecutable?.(harness, autoDetect);
      if (result && isScopeOriginActive(get, origin)) useHarnessHealth.getState().apply(result);
    } catch (err) {
      setPathError({ harness, message: toDaemonClientError(err).message });
    } finally {
      setChanging(null);
    }
  }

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
                {canChoose && harness !== "byok" ? (
                  <div className="flex flex-wrap gap-1.5">
                    <GuildButton size="xs" variant="ghost" leadingIcon={<FolderOpen />} disabled={checking || changing !== null}
                      loading={changing?.harness === harness && !changing.autoDetect} onClick={() => void changePath(harness, false)}>
                      {t(item?.executableOverride ? "harness.executable.change" : "harness.executable.choose")}
                    </GuildButton>
                    {item?.executableOverride ? (
                      <GuildButton size="xs" variant="ghost" disabled={checking || changing !== null}
                        loading={changing?.harness === harness && changing.autoDetect} onClick={() => void changePath(harness, true)}>
                        {t("harness.executable.auto")}
                      </GuildButton>
                    ) : null}
                  </div>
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
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {supported ? (
          <GuildButton size="sm" variant="sky" leadingIcon={<RefreshCw />} loading={checking} disabled={changing !== null} onClick={() => void probeHarnesses(true)}>
            {t("harness.check")}
          </GuildButton>
        ) : null}
        <p role="status" className={cx("min-w-0 flex-1 text-[12.5px] leading-snug", error ? "font-bold text-rose-deep" : "text-ink-muted")}>
          {!supported ? t("harness.unavailable") : checking ? t("harness.checking") : error ? t("harness.checkFailed", { message: error }) : null}
        </p>
      </div>
    </div>
  );
}
