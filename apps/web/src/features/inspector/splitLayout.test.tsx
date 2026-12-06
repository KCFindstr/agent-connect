import { renderToStaticMarkup } from "react-dom/server";

import { INSPECTOR_SPLIT_DEFAULT_WIDTH_PX, parsePersistedUi, useUiStore } from "../../stores/uiStore";
import { PanelResizeHandle, clampResizableWidth } from "../../ui";
import type { ResizeHandleProps } from "../../ui";
import {
  INSPECTOR_SPLIT_DIVIDER_PX,
  INSPECTOR_SPLIT_MIN_CHAT_PX,
  INSPECTOR_SPLIT_MIN_TABS_PX,
  inspectorSplitBounds,
} from "./splitLayout";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`splitLayout: ${message}`);
}

const noopHandle: ResizeHandleProps = {
  onPointerDown: () => undefined,
  onPointerMove: () => undefined,
  onPointerUp: () => undefined,
  onPointerCancel: () => undefined,
  onKeyDown: () => undefined,
};

export function runSplitLayoutTests(): { passed: number } {
  let passed = 0;

  // 1. Bounds clamping across wide, standard, minimum-desktop, narrow, and invalid container widths.
  const wide = inspectorSplitBounds(1920);
  assert(
    wide.min === INSPECTOR_SPLIT_MIN_TABS_PX && wide.max === 1920 - INSPECTOR_SPLIT_DIVIDER_PX - INSPECTOR_SPLIT_MIN_CHAT_PX,
    "1920px viewport keeps both panes above their minimums",
  );
  const std = inspectorSplitBounds(1440);
  assert(std.min === 340 && std.max === 1068, "1440px viewport leaves at least 360px chat and 340px tabs");
  const minDesktop = inspectorSplitBounds(1024);
  assert(minDesktop.min === 340 && minDesktop.max === 652, "1024px desktop viewport allows smooth range [340, 652]");
  const cramped = inspectorSplitBounds(600);
  assert(cramped.min === 294 && cramped.max === 294, "narrow container balances both panes without collapsing either");
  const invalid = inspectorSplitBounds(Number.NaN);
  assert(invalid.min === 0 && invalid.max === 0, "non-finite width degrades safely to zero bounds");
  passed += 1;

  // 2. Generic resize width clamping.
  assert(clampResizableWidth(200, 340, 900) === 340, "clamps below min to min");
  assert(clampResizableWidth(1200, 340, 900) === 900, "clamps above max to max");
  assert(clampResizableWidth(520, 340, 900) === 520, "passes through in-range width");
  assert(clampResizableWidth(400, 500, 300) === 500, "when max < min, min wins safely");
  passed += 1;

  // 3. Persistence parsing and store updates for inspectorSplitWidthPx.
  const defaults = parsePersistedUi(null);
  assert(defaults.inspectorSplitWidthPx === INSPECTOR_SPLIT_DEFAULT_WIDTH_PX, "default split width is 520px");
  const valid = parsePersistedUi(JSON.stringify({ inspectorSplitWidthPx: 640 }));
  assert(valid.inspectorSplitWidthPx === 640, "persisted positive split width loads cleanly");
  for (const bad of [0, -120, null, "640", true]) {
    const parsed = parsePersistedUi(JSON.stringify({ inspectorSplitWidthPx: bad }));
    assert(
      parsed.inspectorSplitWidthPx === INSPECTOR_SPLIT_DEFAULT_WIDTH_PX,
      `invalid persisted split width (${String(bad)}) falls back to default`,
    );
  }
  const previous = useUiStore.getState().inspectorSplitWidthPx;
  try {
    useUiStore.getState().setInspectorSplitWidth(612.6);
    assert(useUiStore.getState().inspectorSplitWidthPx === 613, "setInspectorSplitWidth rounds and updates store");
  } finally {
    useUiStore.setState({ inspectorSplitWidthPx: previous });
  }
  passed += 1;

  // 4. Shared PanelResizeHandle renders identical ARIA contract for drawer edge and split divider variants.
  const edgeHtml = renderToStaticMarkup(
    <PanelResizeHandle variant="edge" label="Resize panel" value={460} min={360} max={1100} handleProps={noopHandle} />,
  );
  assert(
    edgeHtml.includes('role="separator"') &&
      edgeHtml.includes('aria-orientation="vertical"') &&
      edgeHtml.includes('aria-label="Resize panel"') &&
      edgeHtml.includes('aria-valuenow="460"') &&
      edgeHtml.includes('aria-valuemin="360"') &&
      edgeHtml.includes('aria-valuemax="1100"') &&
      edgeHtml.includes('tabindex="0"') &&
      edgeHtml.includes('class="pcr-drawer-resize"'),
    "edge variant preserves drawer resize pill markup and ARIA attributes",
  );

  const dividerHtml = renderToStaticMarkup(
    <PanelResizeHandle
      variant="divider"
      label="Resize panel"
      value={520.4}
      min={340}
      max={1068}
      handleProps={{ ...noopHandle, "data-dragging": "true" }}
    />,
  );
  assert(
    dividerHtml.includes('role="separator"') &&
      dividerHtml.includes('aria-orientation="vertical"') &&
      dividerHtml.includes('aria-valuenow="520"') &&
      dividerHtml.includes('aria-valuemin="340"') &&
      dividerHtml.includes('aria-valuemax="1068"') &&
      dividerHtml.includes('data-dragging="true"') &&
      dividerHtml.includes('class="pcr-split-divider"') &&
      dividerHtml.includes('class="pcr-drawer-resize pcr-split-divider-grip"'),
    "divider variant embeds the shared pcr-drawer-resize pill with dragging state and full ARIA attributes",
  );
  passed += 1;

  return { passed };
}
