/**
 * Remote approval policy (what a phone may approve) + passkey step-up for high-risk actions.
 * The policy is daemon-enforced and editable only where settings can be written (not from a phone).
 * Passkeys / step-up are shown as switches only in the Demo Sandbox (simulated, badged); elsewhere
 * they stay off with a note until the daemon enforces them — a browser-only toggle would be a lie.
 */
import type { RemoteApprovalPolicy } from "@acr/shared-types";
import { Fingerprint, ShieldHalf } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../../i18n";
import { useCompanionConfigStore, useGuildStore, useRemoteApprovalPolicy } from "../../../stores";
import type { ShapeKind, ToneName } from "../../../ui";
import { GuildBadge, GuildToggle, ShapeGlyph, cx, toneClass } from "../../../ui";
import { SettingsSection } from "../SettingsSection";
import { CompanionAdminBadge, useCompanionAdminMode } from "./adminMode";

const POLICIES: ReadonlyArray<{ policy: RemoteApprovalPolicy; tone: ToneName; shape: ShapeKind }> = [
  { policy: "low_and_medium_only", tone: "mint", shape: "diamond" },
  { policy: "allow_all", tone: "rose", shape: "triangle" },
  { policy: "read_and_stop_only", tone: "sky", shape: "square" },
];

export function ApprovalPolicyCard(): ReactElement {
  const { t } = useI18n();
  const policy = useRemoteApprovalPolicy();
  const stepUp = useCompanionConfigStore((state) => state.config.requireStepUpForHighRisk);
  const webauthn = useCompanionConfigStore((state) => state.config.webauthnEnabled);
  const setRemoteApprovalPolicy = useCompanionConfigStore((state) => state.setRemoteApprovalPolicy);
  const setRequireStepUp = useCompanionConfigStore((state) => state.setRequireStepUp);
  const setWebauthnEnabled = useCompanionConfigStore((state) => state.setWebauthnEnabled);
  const transportMode = useGuildStore((state) => state.transportMode);
  const mode = useCompanionAdminMode();
  const policyEditable = transportMode !== "companion";
  const stepUpSimulated = mode === "demo";

  return (
    <SettingsSection
      title={t("companion.remotePolicy")}
      description={t("settings.companion.policy.subtitle")}
      icon={<ShieldHalf size={16} />}
      actions={<CompanionAdminBadge mode={mode} />}
    >
      <div role="radiogroup" aria-label={t("companion.remotePolicy")} className="flex flex-col gap-1.5">
        {POLICIES.map((entry) => {
          const selected = entry.policy === policy;
          return (
            <button
              key={entry.policy}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={!policyEditable}
              onClick={() => setRemoteApprovalPolicy(entry.policy)}
              className={cx(
                "flex items-start gap-2.5 rounded-2xl border-2 px-3 py-2 text-left",
                toneClass(entry.tone),
                selected ? "border-[var(--tone)] bg-[var(--tone)]/12" : "border-gold/40 bg-parchment-elevated hover:bg-vellum",
              )}
            >
              <ShapeGlyph shape={entry.shape} size={16} className="mt-0.5 flex-none" />
              <span className="min-w-0 flex-1">
                <span className="pcr-display flex flex-wrap items-center gap-1.5 text-[13px] text-ink">
                  {t(`companion.remotePolicy.${entry.policy}`)}
                  {entry.policy === "low_and_medium_only" ? <GuildBadge size="sm" tone="mint" variant="solid">{t("settings.companion.policy.recommended")}</GuildBadge> : null}
                </span>
                <span className="block text-[11.5px] leading-snug text-ink-muted">{t(`settings.companion.policy.${entry.policy}.description`)}</span>
              </span>
            </button>
          );
        })}
      </div>
      {stepUpSimulated ? (
        <>
          <GuildToggle size="sm" tone="mint" checked={webauthn} onChange={setWebauthnEnabled} label={t("companion.passkeys")} description={t("settings.companion.passkeys.description")} />
          <GuildToggle
            size="sm"
            tone="rose"
            checked={stepUp}
            onChange={setRequireStepUp}
            label={<span className="inline-flex items-center gap-1"><Fingerprint size={13} aria-hidden="true" />{t("companion.stepUp")}</span>}
            description={webauthn ? t("settings.companion.stepUp.description") : t("settings.companion.stepUp.needsPasskey")}
          />
        </>
      ) : (
        <p role="note" className="flex items-start gap-1.5 rounded-2xl border-2 border-dashed border-gold/60 px-3 py-2 text-[12px] leading-snug text-ink-muted">
          <Fingerprint size={14} aria-hidden="true" className="mt-0.5 flex-none" />
          {t("settings.companion.stepUp.pending")}
        </p>
      )}
    </SettingsSection>
  );
}
