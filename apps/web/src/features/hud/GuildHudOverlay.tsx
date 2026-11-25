/**
 * Game-first minimal edge HUD. The wrapper never intercepts pointer input — only the small pills
 * hugging the edges opt back in — so the sunlit Guildhouse canvas stays wide open. In Build Mode the
 * Build dock takes the bottom edge and the party bar / minimap step aside.
 */
import type { ReactElement, RefObject } from "react";

import type { CampusCanvasHandle } from "../../campus";
import { useViewport } from "../../hooks";
import { useCanvasRightInset, useUiStore } from "../../stores";
import { BuildModeDock } from "../build-mode";
import { ApprovalAlertSeal } from "./ApprovalAlertSeal";
import { BottomPartyAndPromptBar } from "./BottomPartyAndPromptBar";
import { CampusMinimap } from "./CampusMinimap";
import { TopLeftGuildCrest } from "./TopLeftGuildCrest";
import { TopRightOrbCluster } from "./TopRightOrbCluster";
import { useCampusEffectsBridge } from "./useCampusEffectsBridge";

const EDGE_PX = 12;

export interface GuildHudOverlayProps {
  canvasRef: RefObject<CampusCanvasHandle | null>;
}

export function GuildHudOverlay({ canvasRef }: GuildHudOverlayProps): ReactElement {
  const { isDesktop } = useViewport();
  const rightInset = useCanvasRightInset(isDesktop);
  const building = useUiStore((state) => state.buildModeEnabled);
  useCampusEffectsBridge(canvasRef);

  return (
    <div className="pointer-events-none absolute inset-0 z-30 select-none" style={{ right: rightInset }}>
      <div className="absolute flex max-w-[60%] items-start" style={{ top: EDGE_PX, left: EDGE_PX }}>
        <TopLeftGuildCrest />
      </div>
      <div className="absolute flex max-w-[48%] justify-end" style={{ top: EDGE_PX, right: EDGE_PX }}>
        <TopRightOrbCluster />
      </div>
      <div
        className="absolute inset-x-0 flex justify-center"
        style={{ top: isDesktop && rightInset === 0 ? EDGE_PX + 2 : EDGE_PX + 54 }}
      >
        <ApprovalAlertSeal canvasRef={canvasRef} />
      </div>
      {building ? null : (
        <div className="absolute" style={{ left: EDGE_PX, bottom: EDGE_PX + 80 }}>
          <CampusMinimap canvasRef={canvasRef} />
        </div>
      )}
      <div className="absolute inset-x-0 flex justify-center px-3" style={{ bottom: EDGE_PX }}>
        {building ? <BuildModeDock /> : <BottomPartyAndPromptBar canvasRef={canvasRef} />}
      </div>
    </div>
  );
}
