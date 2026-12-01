/* Pre-paint theme, lighting mood, motion preference, and meta bootstrap (CSP-safe external script). */
(function () {
  "use strict";
  var LEGACY_KEY = "acr.ui";
  var THEME_KEY = "acr.ui.guildTheme";
  var MOOD_KEY = "acr.ui.lightingMood";
  var MOTION_KEY = "acr.ui.motion";
  var hasOwn = Object.prototype.hasOwnProperty;

  var META = {
    modern: {
      morning: { themeColor: "#F5F8FD", colorScheme: "light" },
      afternoon: { themeColor: "#F7F3EA", colorScheme: "light" },
      "lantern-evening": { themeColor: "#0F1624", colorScheme: "dark" },
    },
    fantasy: {
      morning: { themeColor: "#FFF4DE", colorScheme: "light" },
      afternoon: { themeColor: "#FBE2B4", colorScheme: "light" },
      "lantern-evening": { themeColor: "#4B3340", colorScheme: "light" },
    },
    cyberpunk: {
      morning: { themeColor: "#0B0F20", colorScheme: "dark" },
      afternoon: { themeColor: "#120C22", colorScheme: "dark" },
      "lantern-evening": { themeColor: "#070A18", colorScheme: "dark" },
    },
  };

  function isValidTheme(value) {
    return value === "modern" || value === "fantasy" || value === "cyberpunk";
  }

  function isValidMood(value) {
    return value === "morning" || value === "afternoon" || value === "lantern-evening";
  }

  function parseMotionKey(value) {
    if (value === "reduce") return "reduce";
    if (value === "full") return "full";
    return "system";
  }

  function safeGet(key) {
    try {
      return window.localStorage.getItem(key);
    } catch (_) {
      return null;
    }
  }

  function readLegacy() {
    var raw = safeGet(LEGACY_KEY);
    if (!raw) return null;
    try {
      var parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch (_) {
      return null;
    }
  }

  try {
    var root = document.documentElement;
    if (!root) return;

    var rawTheme = safeGet(THEME_KEY);
    var rawMood = safeGet(MOOD_KEY);
    var rawMotion = safeGet(MOTION_KEY);

    var legacy = null;
    if (rawTheme === null || rawMood === null || rawMotion === null) {
      legacy = readLegacy();
    }

    if (rawTheme === null && rawMood === null && rawMotion === null && legacy === null) {
      return;
    }

    var themeSource =
      rawTheme !== null
        ? rawTheme
        : legacy && hasOwn.call(legacy, "guildTheme")
          ? legacy.guildTheme
          : null;
    var moodSource =
      rawMood !== null
        ? rawMood
        : legacy && hasOwn.call(legacy, "lightingMood")
          ? legacy.lightingMood
          : null;

    var theme = isValidTheme(themeSource) ? themeSource : "modern";
    var mood = isValidMood(moodSource) ? moodSource : "morning";

    var motion = "system";
    if (rawMotion !== null) {
      motion = parseMotionKey(rawMotion);
    } else if (legacy && hasOwn.call(legacy, "reduceMotionOverride") && typeof legacy.reduceMotionOverride === "boolean") {
      motion = legacy.reduceMotionOverride ? "reduce" : "full";
    }

    root.dataset.guildTheme = theme;
    root.dataset.lightingMood = mood;

    if (motion === "reduce") {
      root.dataset.reduceMotion = "true";
    } else if (motion === "full") {
      root.dataset.reduceMotion = "false";
    } else {
      delete root.dataset.reduceMotion;
    }

    if (hasOwn.call(META, theme) && hasOwn.call(META[theme], mood)) {
      var meta = META[theme][mood];
      var themeColorMeta = document.querySelector('meta[name="theme-color"]');
      if (themeColorMeta) themeColorMeta.setAttribute("content", meta.themeColor);
      var colorSchemeMeta = document.querySelector('meta[name="color-scheme"]');
      if (colorSchemeMeta) colorSchemeMeta.setAttribute("content", meta.colorScheme);
    }
  } catch (_) {
    // Restricted environment: keep the default attributes from index.html.
  }
})();
