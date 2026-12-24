/**
 * Larger view of an arcade machine: the running match on a crisp 4x canvas (same 96x72 frame, scaled
 * up with pixelated rendering), or the machine's five best scores while it is idle.
 */
import type { ArcadeScore, ObjectId } from "@acr/shared-types";
import { useEffect, useRef, useState, type ReactElement } from "react";

import { useI18n } from "../../i18n";
import { useArcadeBoard, useCoinStore, useOutings } from "../../stores/coinStore";
import { GuildModal } from "../../ui";
import type { GraphicsQuality, GuildTheme } from "../../ui/lib/theme";
import { arcadeFpsFor, arcadeGameForTheme } from "./arcadeBudget";
import { loadArcadeRuntime, type ArcadeRuntime } from "./arcadeLoader";
import { ARCADE_H, ARCADE_W, matchSeconds } from "./arcadeMatch";

export interface ArcadeViewModalProps {
  objectId: ObjectId | null;
  onClose: () => void;
  guildTheme: GuildTheme;
  graphicsQuality: GraphicsQuality;
  reduceMotion: boolean;
  nameOf: (seatId: string) => string | null;
}

const VIEW_SCALE = 4;

export function ArcadeViewModal({ objectId, onClose, guildTheme, graphicsQuality, reduceMotion, nameOf }: ArcadeViewModalProps): ReactElement {
  const { t } = useI18n();
  const outings = useOutings();
  const outing = objectId ? outings.find((entry) => entry.kind === "arcade" && entry.objectId === objectId && entry.match) ?? null : null;
  const game = arcadeGameForTheme(guildTheme);
  return (
    <GuildModal open={objectId !== null} onClose={onClose} size="sm" title={t(`campus.arcade.game.${game}`)}>
      {objectId === null ? null : outing?.match ? (
        <div className="flex flex-col items-center gap-2 p-1">
          <ArcadeLiveCanvas
            key={outing.match.matchId}
            game={game}
            script={outing.match}
            fps={arcadeFpsFor(graphicsQuality)}
            reduceMotion={reduceMotion}
          />
          <p className="font-display text-[12.5px] font-extrabold text-ink">
            {t("campus.arcade.playing", { name: nameOf(outing.seatId) ?? t("campus.arcade.someone") })}
          </p>
        </div>
      ) : (
        <ArcadeBestScores objectId={objectId} nameOf={nameOf} />
      )}
    </GuildModal>
  );
}

function ArcadeLiveCanvas({
  game,
  script,
  fps,
  reduceMotion,
}: {
  game: ReturnType<typeof arcadeGameForTheme>;
  script: NonNullable<ReturnType<typeof useOutings>[number]["match"]>;
  fps: number;
  reduceMotion: boolean;
}): ReactElement {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [runtime, setRuntime] = useState<ArcadeRuntime | null>(null);

  useEffect(() => {
    let live = true;
    void loadArcadeRuntime().then((mod) => {
      if (live) setRuntime(mod);
    });
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d", { alpha: false }) ?? null;
    if (!runtime || !ctx) return undefined;
    ctx.imageSmoothingEnabled = false;
    if (reduceMotion) {
      runtime.drawArcade(ctx, game, script, runtime.finalStillSeconds(script));
      return undefined;
    }
    let frame = 0;
    let next = 0;
    const interval = 1000 / fps;
    const loop = (time: number): void => {
      frame = requestAnimationFrame(loop);
      if (time < next) return;
      next = time + interval - 2;
      runtime.drawArcade(ctx, game, script, matchSeconds(script, Date.now(), useCoinStore.getState().clockSkewMs));
    };
    frame = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(frame);
  }, [runtime, game, script, fps, reduceMotion]);

  return (
    <canvas
      ref={canvasRef}
      width={ARCADE_W}
      height={ARCADE_H}
      className="block rounded-[6px] border-[3px] border-[#2b2350] bg-[#0b0d1c]"
      style={{ width: ARCADE_W * VIEW_SCALE, maxWidth: "100%", aspectRatio: `${ARCADE_W} / ${ARCADE_H}`, imageRendering: "pixelated" }}
    />
  );
}

function ArcadeBestScores({ objectId, nameOf }: { objectId: ObjectId; nameOf: (seatId: string) => string | null }): ReactElement {
  const { t } = useI18n();
  const best: readonly ArcadeScore[] = useArcadeBoard(objectId)?.best ?? [];
  return (
    <div className="flex flex-col gap-2 p-1">
      <h3 className="font-display text-[13px] font-extrabold text-ink">{t("campus.arcade.bestScores")}</h3>
      {best.length === 0 ? (
        <p className="text-[12.5px] text-ink-soft">{t("campus.arcade.noScores")}</p>
      ) : (
        <ol className="flex flex-col gap-1">
          {best.slice(0, 5).map((score, index) => (
            <li
              key={`${score.seatId}:${score.at}`}
              className="flex items-center gap-2 rounded-xl border border-gold/50 bg-parchment-elevated px-2.5 py-1.5 text-[12.5px]"
            >
              <span className="w-5 font-display font-extrabold text-gold-deep">{index + 1}</span>
              <span className="min-w-0 flex-1 truncate font-bold text-ink">{nameOf(score.seatId) ?? t("campus.arcade.someone")}</span>
              <span className="text-[11px] text-ink-soft">
                {t(`campus.arcade.style.${score.style}`)}
                {score.cleared ? ` · ${t("campus.arcade.cleared")}` : ""}
              </span>
              <span className="font-display font-extrabold tabular-nums text-ink">{t("campus.arcade.score", { score: score.score })}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
