import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const server = await createServer({
  root: webRoot,
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
  logLevel: "error",
});

try {
  const portraitMod = await server.ssrLoadModule("/src/ui/primitives/CharacterPortraitFrame.test.tsx");
  const portraitRes = portraitMod.runCharacterPortraitFrameTests();
  console.log(`PASS CharacterPortraitFrame.test.tsx (${portraitRes.passed} groups)`);

  const themeMod = await server.ssrLoadModule("/src/ui/lib/theme.test.ts");
  const themeRes = themeMod.runThemeTests();
  console.log(`PASS theme.test.ts (${themeRes.passed} groups)`);

  const hoverMod = await server.ssrLoadModule("/src/campus/hoverTiming.test.ts");
  const hoverRes = hoverMod.runHoverTimingTests();
  console.log(`PASS hoverTiming.test.ts (${hoverRes.passed} groups)`);

  const landingMod = await server.ssrLoadModule("/src/campus/dragLanding.test.ts");
  const landingRes = landingMod.runDragLandingTests();
  console.log(`PASS dragLanding.test.ts (${landingRes.passed} groups)`);

  const cameraMod = await server.ssrLoadModule("/src/campus/CameraController.test.ts");
  const cameraRes = cameraMod.runCameraControllerTests();
  console.log(`PASS CameraController.test.ts (${cameraRes.passed} groups)`);

  const depthMod = await server.ssrLoadModule("/src/campus/depthOrdering3d.test.ts");
  const depthRes = depthMod.runDepthOrdering3dTests();
  console.log(`PASS depthOrdering3d.test.ts (${depthRes.passed} groups)`);

  const { en, zhCN } = await server.ssrLoadModule("/src/i18n/index.ts");
  const enKeys = Object.keys(en);
  const zhKeys = Object.keys(zhCN);
  if (enKeys.length !== zhKeys.length) {
    throw new Error(`i18n key count mismatch: en=${enKeys.length} zhCN=${zhKeys.length}`);
  }
  const placeholders = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(",");
  for (const key of enKeys) {
    if (!(key in zhCN)) throw new Error(`Missing zhCN key: ${key}`);
    if (placeholders(en[key]) !== placeholders(zhCN[key])) {
      throw new Error(`Placeholder mismatch for ${key}: en=${placeholders(en[key])} zhCN=${placeholders(zhCN[key])}`);
    }
  }
  console.log(`PASS i18n parity (${enKeys.length}/${zhKeys.length} keys & placeholders)`);
} finally {
  await server.close();
}
