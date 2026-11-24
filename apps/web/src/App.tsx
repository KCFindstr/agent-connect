import { Sparkles } from "lucide-react";
import { VERSION as PIXI_VERSION } from "pixi.js";

import { useCampusStore } from "./store/campusStore";

export function App() {
  const snapshot = useCampusStore((state) => state.snapshot);

  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4 p-8">
      <div className="flex items-center gap-2 text-amber-700">
        <Sparkles className="h-6 w-6" />
        <h1 className="text-2xl font-semibold tracking-tight">
          Agent Connect: Re:Code
        </h1>
      </div>
      <p className="text-sm text-stone-600">
        Workspace shell ready · PixiJS v{PIXI_VERSION} · Daemon Epoch{" "}
        {snapshot?.daemonEpoch ?? 0}
      </p>
    </main>
  );
}
