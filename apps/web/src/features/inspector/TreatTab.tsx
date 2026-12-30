/** Treats for one agent (docs/design/guild-coin-economy.md, Treats): the tile is the tier and one click sends it. */
import type { SeatInstance, TreatKind, TreatRecord } from "@acr/shared-types";
import { TREAT_KINDS, treatPrice } from "@acr/shared-types";
import { Undo2 } from "lucide-react";
import type { ReactElement } from "react";
import { useCallback, useEffect, useState } from "react";

import { useKeptText } from "../../hooks";
import { useI18n } from "../../i18n";
import { toDaemonClientError } from "../../services";
import { playSound, useCoinBalance, useCoinStore, usePurseCoins } from "../../stores";
import { reportError } from "../../stores/guild/support";
import { GuildAssetIcon, GuildButton, TREAT_VISUALS, cx, pushToast, toneClass, treatShortfall } from "../../ui";
import { useFormatters } from "../shared/format";

const RECENT_LIMIT = 4;

/** One treat tier: icon, name, and its price, or how many coins are missing. */
export function TreatTile({
  treat,
  balance,
  busy,
  compact = false,
  onSend,
}: {
  treat: TreatKind;
  balance: number;
  busy: boolean;
  compact?: boolean;
  onSend: (treat: TreatKind) => void;
}): ReactElement {
  const { t, locale } = useI18n();
  const visual = TREAT_VISUALS[treat];
  const price = treatPrice(treat);
  const short = treatShortfall(treat, balance);
  const name = t(visual.labelKey);
  const cost = short > 0 ? t("treat.short", { coins: short }) : price > 0 ? price.toLocaleString(locale) : t("build.price.free");
  return (
    <button
      type="button"
      title={t(visual.whenKey)}
      aria-label={`${name}: ${short > 0 ? cost : price > 0 ? t("coins.amount", { coins: price }) : cost}`}
      disabled={short > 0 || busy}
      onClick={() => onSend(treat)}
      className={cx(
        "flex h-full flex-col items-center justify-center rounded-2xl border-2 border-gold/40 bg-parchment-elevated font-bold text-ink-soft transition-transform",
        compact ? "gap-1 px-1 py-1.5 text-[11px]" : "gap-1.5 px-1.5 py-2.5 text-[11.5px]",
        toneClass(visual.tone),
        short > 0 ? "cursor-not-allowed opacity-60" : "hover:-translate-y-0.5 hover:border-[var(--tone)] hover:bg-[var(--tone)]/12 active:scale-95",
      )}
    >
      <GuildAssetIcon name={visual.icon} size={compact ? 26 : 34} />
      <span className="text-center leading-[1.2] text-ink">{name}</span>
      <span className={cx("inline-flex items-center gap-0.5 text-[11px] font-extrabold", short > 0 ? "text-rose" : "text-ink-muted")}>
        {price > 0 && short === 0 ? <GuildAssetIcon name="coin" size={12} /> : null}
        <span className="pcr-tabular">{cost}</span>
      </span>
    </button>
  );
}

/** The daemon refuses a headpat sent inside its cooldown with `CONFLICT`; that is not a failure. */
export function isHeadpatCooldown(treat: TreatKind, error: unknown): boolean {
  return treat === "headpat" && toDaemonClientError(error).code === "CONFLICT";
}

/** Sends a treat with the store's optimistic total; returns the record, or null after reporting a refusal. */
export function useSendTreat(seat: SeatInstance): {
  busy: TreatKind | null;
  send: (treat: TreatKind, note?: string) => Promise<TreatRecord | null>;
} {
  const giveTreat = useCoinStore((state) => state.giveTreat);
  const [busy, setBusy] = useState<TreatKind | null>(null);
  const send = useCallback(
    async (treat: TreatKind, note?: string): Promise<TreatRecord | null> => {
      setBusy(treat);
      try {
        const record = await giveTreat({ seatId: seat.seatId, treat, note: note?.trim() || null });
        playSound("reward");
        return record;
      } catch (error) {
        // A headpat inside the daemon's cooldown is refused with CONFLICT: nothing to report, the hearts simply do not repeat.
        if (!isHeadpatCooldown(treat, error)) reportError(error, seat.displayName);
        return null;
      } finally {
        setBusy(null);
      }
    },
    [giveTreat, seat.seatId, seat.displayName],
  );
  return { busy, send };
}

/** "Honey Scone for Claude" with a short Undo while the 60 s window lasts. */
function SentNote({ record, seat, onDone }: { record: TreatRecord; seat: SeatInstance; onDone: () => void }): ReactElement {
  const { t } = useI18n();
  const undoTreat = useCoinStore((state) => state.undoTreat);
  const clockSkewMs = useCoinStore((state) => state.clockSkewMs);
  const [undoing, setUndoing] = useState(false);

  useEffect(() => {
    const leftMs = (record.undoUntilMs ?? 0) - clockSkewMs - Date.now();
    const timer = setTimeout(onDone, Math.max(0, leftMs));
    return () => clearTimeout(timer);
  }, [record, clockSkewMs, onDone]);

  const undo = async (): Promise<void> => {
    setUndoing(true);
    try {
      await undoTreat(record.treatId);
      pushToast({ tone: "info", title: t("treat.undone") });
      onDone();
    } catch (error) {
      reportError(error, seat.displayName);
      setUndoing(false);
    }
  };

  return (
    <div role="status" className={cx("flex items-center gap-2 rounded-xl border-2 border-[var(--tone)]/50 bg-[var(--tone)]/10 px-2.5 py-1.5 text-[12.5px] font-bold text-ink", toneClass("mint"))}>
      <GuildAssetIcon name={TREAT_VISUALS[record.treat].icon} size={18} />
      <span className="min-w-0 flex-1 truncate">{t("treat.sent", { treat: t(TREAT_VISUALS[record.treat].labelKey), name: seat.displayName })}</span>
      {record.undoUntilMs !== null ? (
        <GuildButton size="xs" variant="ghost" leadingIcon={<Undo2 />} loading={undoing} onClick={() => void undo()}>
          {t("treat.undo")}
        </GuildButton>
      ) : null}
    </div>
  );
}

export function TreatTab({ seat }: { seat: SeatInstance }): ReactElement {
  const { t, locale } = useI18n();
  const { relative } = useFormatters();
  const balance = useCoinBalance();
  const purse = usePurseCoins(seat.seatId);
  const listTreats = useCoinStore((state) => state.listTreats);
  const { busy, send } = useSendTreat(seat);
  const [note, setNote] = useKeptText(`treat:${seat.seatId}`);
  const [sent, setSent] = useState<TreatRecord | null>(null);
  const [recent, setRecent] = useState<readonly TreatRecord[]>([]);

  const loadRecent = useCallback(() => {
    void listTreats(seat.seatId, RECENT_LIMIT).then(setRecent, () => undefined);
  }, [listTreats, seat.seatId]);
  useEffect(() => {
    setSent(null);
    setRecent([]);
    loadRecent();
  }, [loadRecent]);

  const clearSent = useCallback(() => {
    setSent(null);
    loadRecent();
  }, [loadRecent]);

  const onSend = async (treat: TreatKind): Promise<void> => {
    const record = await send(treat, note);
    if (!record) return;
    setNote("");
    setSent(record);
    loadRecent();
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-end gap-1.5 text-[12.5px] font-bold text-ink-soft">
        <span>{t("treat.purse")}</span>
        <GuildAssetIcon name="coin" size={16} />
        <span className="pcr-tabular text-ink">{purse.toLocaleString(locale)}</span>
      </div>
      <label className="flex flex-col gap-1">
        <span className="pcr-display text-[13px] text-ink-soft">{t("treat.note")}</span>
        <textarea
          rows={2}
          value={note}
          maxLength={280}
          placeholder={t("treat.notePlaceholder")}
          onChange={(event) => setNote(event.target.value)}
          className="resize-none rounded-xl border-2 border-gold bg-parchment-elevated px-2.5 py-1.5 text-[13px] text-ink outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40"
        />
      </label>
      <div role="group" aria-label={t("inspector.tab.treats")} className="grid grid-cols-2 gap-2 @sm:grid-cols-4">
        {TREAT_KINDS.map((treat) => (
          <TreatTile key={treat} treat={treat} balance={balance} busy={busy !== null} onSend={(kind) => void onSend(kind)} />
        ))}
      </div>
      {sent ? <SentNote key={sent.treatId} record={sent} seat={seat} onDone={clearSent} /> : null}
      {recent.length > 0 ? (
        <section className="flex flex-col gap-1.5">
          <h4 className="pcr-display text-[12.5px] text-ink-soft">{t("treat.recent")}</h4>
          <ul className="flex flex-col gap-1">
            {recent.map((record) => (
              <li key={record.treatId} className="flex items-center gap-2 text-[12.5px] text-ink-soft">
                <GuildAssetIcon name={TREAT_VISUALS[record.treat].icon} size={18} />
                <span className="min-w-0 flex-1 truncate">{record.note ?? t(TREAT_VISUALS[record.treat].labelKey)}</span>
                <span className="text-[11px] text-ink-muted">{relative(record.createdAt)}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
