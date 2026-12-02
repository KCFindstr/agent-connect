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

  const rigMod = await server.ssrLoadModule("/src/campus/rigAnimator.test.ts");
  const rigRes = rigMod.runRigAnimatorTests();
  console.log(`PASS rigAnimator.test.ts (${rigRes.passed} groups)`);

  const presetsMod = await server.ssrLoadModule("/src/features/build-mode/roomPresets.test.ts");
  const presetsRes = await presetsMod.runRoomPresetsTests();
  console.log(`PASS roomPresets.test.ts (${presetsRes.passed} groups)`);

  const expandMod = await server.ssrLoadModule("/src/features/build-mode/roomExpand.test.ts");
  const expandRes = await expandMod.runRoomExpansionTests();
  console.log(`PASS roomExpand.test.ts (${expandRes.passed} groups)`);

  const idleMod = await server.ssrLoadModule("/src/campus/idleLife.test.ts");
  const idleRes = idleMod.runIdleLifeTests();
  console.log(`PASS idleLife.test.ts (${idleRes.passed} groups)`);

  const activityMod = await server.ssrLoadModule("/src/features/activity/activityUtils.test.ts");
  const activityRes = await activityMod.runActivityUtilsTests();
  console.log(`PASS activityUtils.test.ts (${activityRes.passed} groups)`);

  const minimapMod = await server.ssrLoadModule("/src/features/hud/minimapMath.test.ts");
  const minimapRes = minimapMod.runMinimapMathTests();
  console.log(`PASS minimapMath.test.ts (${minimapRes.passed} groups)`);

  const ambientMod = await server.ssrLoadModule("/src/services/ambientAudio.test.ts");
  const ambientRes = ambientMod.runAmbientAudioTests();
  console.log(`PASS ambientAudio.test.ts (${ambientRes.passed} groups)`);

  const paletteMod = await server.ssrLoadModule("/src/features/palette/paletteItems.test.ts");
  const paletteRes = paletteMod.runPaletteItemsTests();
  console.log(`PASS paletteItems.test.ts (${paletteRes.passed} groups)`);

  const pacingMod = await server.ssrLoadModule("/src/campus/framePacing.test.ts");
  const pacingRes = await pacingMod.runFramePacingTests();
  console.log(`PASS framePacing.test.ts (${pacingRes.passed} groups)`);

  const tileMapMod = await server.ssrLoadModule("/src/campus/tileMapLayer.test.ts");
  const tileMapRes = tileMapMod.runTileMapLayerTests();
  console.log(`PASS tileMapLayer.test.ts (${tileMapRes.passed} groups)`);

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
