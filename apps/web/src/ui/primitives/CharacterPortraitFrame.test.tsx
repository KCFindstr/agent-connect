/**
 * Unit tests for `CharacterPortraitFrame` framed (default medallion) vs plain (`framed={false}`).
 */
import { renderToStaticMarkup } from "react-dom/server";

import { CharacterPortraitFrame } from "./CharacterPortraitFrame";

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`CharacterPortraitFrame test failed: ${message}`);
  }
}

export function runCharacterPortraitFrameTests(): { passed: number } {
  let passed = 0;

  // 1. Default framed={true} renders the full PCR medallion layers.
  const framedHtml = renderToStaticMarkup(
    <CharacterPortraitFrame family="claude" name="Claude" seatRole="lead" size={44} />,
  );
  assert(framedHtml.includes('role="img"'), "framed portrait must preserve role=img");
  assert(framedHtml.includes('aria-label="Claude"'), "framed portrait must preserve aria-label");
  assert(!framedHtml.includes("pcr-portrait--plain"), "framed portrait must not set plain class");
  assert(framedHtml.includes("pcr-portrait-halo"), "framed portrait must render halo");
  assert(framedHtml.includes("pcr-portrait-edge"), "framed portrait must render edge layer");
  assert(framedHtml.includes("pcr-portrait-ring"), "framed portrait must render ring layer");
  assert(framedHtml.includes("pcr-portrait-bevel"), "framed portrait must render bevel layer");
  assert(framedHtml.includes("pcr-portrait-well"), "framed portrait must render portrait well");
  assert(framedHtml.includes("portrait_claude.webp"), "framed portrait must render family artwork");
  passed += 1;

  // 2. Plain framed={false} omits all thick medallion layers and idle halo.
  const plainHtml = renderToStaticMarkup(
    <CharacterPortraitFrame
      family="gpt"
      name="GPT"
      seatRole="worker"
      size={28}
      showCrown={false}
      framed={false}
    />,
  );
  assert(plainHtml.includes('role="img"'), "plain portrait must preserve role=img");
  assert(plainHtml.includes('aria-label="GPT"'), "plain portrait must preserve aria-label");
  assert(plainHtml.includes("pcr-portrait--plain"), "plain portrait must apply pcr-portrait--plain");
  assert(!plainHtml.includes("pcr-portrait-edge"), "plain portrait must omit edge layer");
  assert(!plainHtml.includes("pcr-portrait-ring"), "plain portrait must omit ring layer");
  assert(!plainHtml.includes("pcr-portrait-bevel"), "plain portrait must omit bevel layer");
  assert(!plainHtml.includes("pcr-portrait-halo"), "plain portrait without animationState must omit halo");
  assert(plainHtml.includes("pcr-portrait-well"), "plain portrait must keep portrait well");
  assert(plainHtml.includes("portrait_gpt.webp"), "plain portrait must keep family artwork");
  passed += 1;

  // 3. Plain framed={false} with live animationState keeps halo, data-state, and state label.
  const animatedPlainHtml = renderToStaticMarkup(
    <CharacterPortraitFrame
      family="gemini"
      name="Gemini"
      seatRole="lead"
      animationState="running_turn"
      size={34}
      showCrown={false}
      framed={false}
    />,
  );
  assert(animatedPlainHtml.includes("pcr-portrait--plain"), "animated plain portrait must keep plain class");
  assert(animatedPlainHtml.includes('data-state="running_turn"'), "animated plain portrait must keep data-state");
  assert(animatedPlainHtml.includes("pcr-portrait-halo"), "animated plain portrait must render halo");
  assert(!animatedPlainHtml.includes("pcr-portrait-edge"), "animated plain portrait must omit edge layer");
  assert(!animatedPlainHtml.includes("pcr-portrait-ring"), "animated plain portrait must omit ring layer");
  assert(!animatedPlainHtml.includes("pcr-portrait-bevel"), "animated plain portrait must omit bevel layer");
  assert(animatedPlainHtml.includes('aria-label="Gemini'), "animated plain portrait must include name in label");
  passed += 1;

  // 4. Plain framed={false} with unknown family renders fallback monogram cleanly.
  const fallbackPlainHtml = renderToStaticMarkup(
    <CharacterPortraitFrame
      family="unknown-custom-model"
      name="Guild Scout"
      size={26}
      showCrown={false}
      framed={false}
    />,
  );
  assert(fallbackPlainHtml.includes("pcr-portrait--plain"), "fallback plain portrait must keep plain class");
  assert(fallbackPlainHtml.includes('aria-label="Guild Scout"'), "fallback plain portrait must keep aria-label");
  assert(fallbackPlainHtml.includes("pcr-portrait-fallback"), "fallback plain portrait must render monogram fallback");
  assert(!fallbackPlainHtml.includes("<img"), "fallback plain portrait must not render img");
  assert(!fallbackPlainHtml.includes("pcr-portrait-ring"), "fallback plain portrait must omit ring layer");
  passed += 1;

  for (const [ratio, band, fill] of [
    [null, "cool", "0%"],
    [0.64, "cool", "64%"],
    [0.7, "warm", "70%"],
    [0.9, "alert", "90%"],
    [1.2, "alert", "100%"],
  ] as const) {
    const usage = renderToStaticMarkup(
      <CharacterPortraitFrame family="gpt" name="GPT" utilization={{ ratio, label: "Live usage" }} />,
    );
    assert(usage.includes('data-usage="' + band + '"'), "usage ring selects the correct load band");
    assert(usage.includes("--pf-usage-fill:" + fill), "usage ring preserves the filled arc");
    assert(usage.includes("Live usage"), "usage source is included in the accessible name");
  }
  passed += 1;

  return { passed };
}
