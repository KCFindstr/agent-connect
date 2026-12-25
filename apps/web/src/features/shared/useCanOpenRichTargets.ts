/** Whether links, chips and file cards have somewhere to open: a workbench tab, or the phone's viewer sheet. */
import { useUiStore } from "../../stores";

export function useCanOpenRichTargets(): boolean {
  return useUiStore((state) => state.workbenchHosted || state.pocketHosted);
}
