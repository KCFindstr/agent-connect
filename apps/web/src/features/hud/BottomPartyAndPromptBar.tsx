/** Bottom-centre stack: the collapsible quick prompt above the CrossPet party strip. */
import type { ReactElement, RefObject } from "react";

import type { CampusCanvasHandle } from "../../campus";
import { PartyStrip } from "./PartyStrip";
import { QuickPromptPill } from "./QuickPromptPill";

export function BottomPartyAndPromptBar({ canvasRef }: { canvasRef: RefObject<CampusCanvasHandle | null> }): ReactElement {
  return (
    <div className="pointer-events-none flex max-w-full flex-col items-center gap-2">
      <QuickPromptPill />
      <PartyStrip canvasRef={canvasRef} />
    </div>
  );
}
