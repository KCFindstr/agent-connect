import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App";
import { installTouchMenus } from "./hooks/touchMenu";
import "./index.css";

const PRELOAD_RELOAD_GUARD_KEY = "acr.vitePreloadReloaded";
if (typeof window !== "undefined") {
  window.addEventListener("vite:preloadError", (event) => {
    try {
      if (window.sessionStorage.getItem(PRELOAD_RELOAD_GUARD_KEY) === "1") return;
      window.sessionStorage.setItem(PRELOAD_RELOAD_GUARD_KEY, "1");
    } catch {
      // sessionStorage may be unavailable; avoid reload loop.
      return;
    }
    event.preventDefault();
    window.location.reload();
  });
}

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("Missing #root mount node");
}

installTouchMenus();

createRoot(rootElement).render(
  <StrictMode>
    <App />
  </StrictMode>
);
