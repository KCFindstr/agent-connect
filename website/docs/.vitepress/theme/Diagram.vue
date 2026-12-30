<script lang="ts">
let count = 0;
</script>

<script setup lang="ts">
/** A ```mermaid block. The library loads only on pages that have one; without JavaScript the source stays readable. */
import { useData } from "vitepress";
import { nextTick, onMounted, ref, useTemplateRef, watch } from "vue";

const props = defineProps<{ code: string }>();
const source = decodeURIComponent(props.code);
const { isDark } = useData();
const svg = ref("");
const natural = ref(0);
const figure = useTemplateRef("figure");
const id = `diagram-${++count}`;

const LIGHT = {
  background: "#ffffff", primaryColor: "#e8f1fd", primaryBorderColor: "#2f6fc0", primaryTextColor: "#2b2420", lineColor: "#6b5a4c",
  secondaryColor: "#fdf0d2", secondaryBorderColor: "#c98f26", tertiaryColor: "#fbf7ee", tertiaryBorderColor: "#d9c7a5",
  noteBkgColor: "#fdf0d2", noteBorderColor: "#c98f26", noteTextColor: "#2b2420", clusterBkg: "#fbf7ee", clusterBorder: "#d9c7a5", edgeLabelBackground: "#fffdf8",
};
const DARK = {
  background: "#1b1d29", primaryColor: "#22365c", primaryBorderColor: "#6ea8ee", primaryTextColor: "#ece7df", lineColor: "#b3a89a",
  secondaryColor: "#4a3a1c", secondaryBorderColor: "#e0ad4f", tertiaryColor: "#232636", tertiaryBorderColor: "#4a4f66",
  noteBkgColor: "#4a3a1c", noteBorderColor: "#e0ad4f", noteTextColor: "#ece7df", clusterBkg: "#232636", clusterBorder: "#4a4f66", edgeLabelBackground: "#1b1d29",
};

let turn = 0;
async function draw(): Promise<void> {
  const mine = ++turn;
  const { default: mermaid } = await import("mermaid");
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: "base",
    fontFamily: "system-ui, 'PingFang SC', 'Microsoft YaHei', 'Noto Sans SC', sans-serif",
    flowchart: { nodeSpacing: 32, rankSpacing: 38, padding: 12, wrappingWidth: 280, subGraphTitleMargin: { top: 6, bottom: 12 } },
    sequence: { width: 112, actorMargin: 22, messageMargin: 30 },
    themeVariables: { darkMode: isDark.value, fontSize: "15px", ...(isDark.value ? DARK : LIGHT) },
  });
  const result = await mermaid.render(`${id}-${mine}`, source);
  if (mine !== turn) return;
  natural.value = Math.ceil(Number(/viewBox="\S+ \S+ (\S+)/.exec(result.svg)?.[1] ?? 0));
  svg.value = result.svg;
  await nextTick();
  // Group titles start at the left and lie above the lines that enter the group.
  for (const group of figure.value?.querySelectorAll<SVGGElement>(".cluster") ?? []) {
    const box = group.querySelector("rect");
    const title = group.querySelector("text.cluster-label");
    if (!box || !title) continue;
    title.setAttribute("x", String(box.x.baseVal.value + 14));
    title.setAttribute("text-anchor", "start");
    title.style.cssText = "paint-order: stroke; stroke: var(--_cb); stroke-width: 8px";
    group.ownerSVGElement?.append(title);
  }
  // On a narrow screen, a diagram that runs from top to bottom starts at its middle.
  if (figure.value && /^(flowchart T|stateDiagram)/.test(source)) figure.value.scrollLeft = (figure.value.scrollWidth - figure.value.clientWidth) / 2;
}

onMounted(draw);
watch(isDark, draw);
</script>

<template>
  <figure ref="figure" class="diagram">
    <div v-if="svg" class="diagram-art" :style="{ '--natural': `${natural}px` }" v-html="svg" />
    <pre v-else class="diagram-source"><code>{{ source }}</code></pre>
  </figure>
</template>
