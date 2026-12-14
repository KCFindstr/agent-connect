// Runs before the app: fixed locale, theme and UI preferences for the film, picked by ?seg=.
(() => {
  "use strict";
  const params = new URLSearchParams(location.search);
  const theme = params.get("theme") || "fantasy";
  const mood = params.get("mood") || "afternoon";
  const locale = params.get("locale") || "zh-CN";
  localStorage.clear();
  localStorage.setItem("acr.locale", locale);
  localStorage.setItem(
    "acr.ui",
    JSON.stringify({
      guildTheme: theme,
      lightingMood: mood,
      lightingAuto: false,
      reduceMotionOverride: false,
      graphicsQuality: "high",
      enterToSend: true,
      idleWanderingEnabled: params.get("wander") !== "0",
      showSpeechBubbles: true,
      showNameplates: "always",
      inspectorWidthPx: 520,
      inspectorSplitWidthPx: 560,
      minimapOpen: params.get("minimap") === "1",
      hoverTipDelayMs: 300,
      interfaceScale: 100,
      devWalkOnDrop: false,
    }),
  );
  localStorage.setItem("acr.ui.guildTheme", theme);
  localStorage.setItem("acr.ui.lightingMood", mood);
})();
