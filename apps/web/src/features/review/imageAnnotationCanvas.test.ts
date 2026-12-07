import type { DraftImageAnnotation } from "../inspector/composer/drafts";
import {
  MAX_RENDERED_IMAGE_BYTES, clientPointToNormalized, computeContainedImageRect, isAnnotatableRasterMime,
  normalizeBoxDrag, normalizedRectToNaturalPixels, renderAnnotatedImageFiles,
} from "./imageAnnotationCanvas";

function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(`imageAnnotationCanvas: ${message}`);
}

async function verifyRendering(annotations: DraftImageAnnotation[]): Promise<void> {
  const canvases: { width: number; height: number }[] = [];
  const labels: string[] = [];
  const attempts: { index: number; type: string; quality?: number }[] = [];
  let closed = false;
  const noop = () => undefined;
  const documentMock = {
    createElement: () => {
      const index = canvases.length;
      const canvas = {
        width: 0, height: 0,
        getContext: () => ({
          canvas, fillRect: noop, drawImage: noop, strokeRect: noop, beginPath: noop, arc: noop, fill: noop, stroke: noop,
          measureText: () => ({ width: 18 }),
          fillText: (label: string) => labels.push(label),
        }),
        toBlob: (callback: (blob: Blob) => void, type: string, quality?: number) => {
          attempts.push({ index, type, quality });
          const blob = new Blob(["test"], { type });
          if ((index === 0 && type === "image/png") || index === 2) {
            Object.defineProperty(blob, "size", { value: MAX_RENDERED_IMAGE_BYTES + 1 });
          }
          callback(blob);
        },
      };
      canvases.push(canvas);
      return canvas;
    },
  };
  const mocks = {
    document: documentMock,
    createImageBitmap: async () => ({ width: 4000, height: 2000, close: () => { closed = true; } }),
  };
  const originals = Object.entries(mocks).map(([key, value]) => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    return { key, descriptor };
  });
  try {
    const files = await renderAnnotatedImageFiles({ bytes: new Uint8Array([1]), mimeType: "image/png", title: "Chart" }, annotations);
    assert(labels.join() === "#1,#2,#3,#4,#5" && canvases.length === 5 && closed, "the overview marks every region and limits crops to four");
    assert(canvases[0]?.width === 1600 && canvases[0].height === 800 && canvases[1]?.width === 1280 &&
      canvases[2]?.width === 640, "overview, padded box and pin use the expected raster dimensions");
    assert(attempts[1]?.type === "image/jpeg" && attempts[1].quality === 0.85 && files[0]?.name === "Chart-overview.jpg" &&
      files.map((file) => file.name).slice(1).join() === "Chart-region-1.png,Chart-region-3.png,Chart-region-4.png",
    "the encoder retries oversized PNG and skips a region when both encodings exceed the limit");
  } finally {
    for (const { key, descriptor } of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

export async function runImageAnnotationCanvasTests(): Promise<{ passed: number }> {
  assert(["png", "jpeg", "gif", "webp", "bmp"].every((type) => isAnnotatableRasterMime(`image/${type}`)) &&
    isAnnotatableRasterMime("IMAGE/PNG; charset=binary") &&
    ["image/svg+xml", "image/svg+xml; charset=utf-8", "image/avif", "text/plain"].every((type) => !isAnnotatableRasterMime(type)), "strict raster MIME list");

  const contained = computeContainedImageRect(400, 300, 800, 400);
  assert(contained.x === 0 && contained.y === 50 && contained.width === 400 && contained.height === 200, "contain centers a wide image");
  const viewport = { left: 100 + contained.x, top: 30 + contained.y, width: contained.width, height: contained.height };
  const clamped = clientPointToNormalized(600, 30, viewport);
  assert(clamped?.x === 1 && clamped.y === 0 && clientPointToNormalized(0, 0, { ...viewport, width: 0 }) === null,
    "viewport coordinates clamp to the displayed image");
  const box = normalizeBoxDrag({ x: 400, y: 230 }, { x: 200, y: 130 }, viewport);
  const crop = box && normalizedRectToNaturalPixels(box, 800, 400);
  assert(crop?.x === 200 && crop.y === 100 && crop.width === 400 && crop.height === 200, "reverse CSS-pixel drags map to source pixels");
  assert(normalizeBoxDrag({ x: 199, y: 198 }, { x: 206, y: 207 }, viewport) === null &&
    normalizeBoxDrag({ x: 199, y: 198 }, { x: 207, y: 207 }, viewport) !== null, "minimum box size uses CSS pixels");
  const clipped = normalizedRectToNaturalPixels({ x: -0.1, y: 0.8, width: 0.2, height: 0.4 }, 100, 100);
  assert(clipped.x === 0 && clipped.y === 80 && clipped.width === 10 && clipped.height === 20, "padding clips to source image bounds");

  const pin: DraftImageAnnotation = { id: "pin", artifactId: "chart", title: "Chart", shape: "pin", points: [{ x: 0.5, y: 0.5 }], body: "Check" };
  const files = await renderAnnotatedImageFiles({ bytes: new Uint8Array(), mimeType: "image/png", title: "Chart" }, [pin]);
  assert(files.length === 0, "no DOM falls back to text context");
  await verifyRendering([
    { ...pin, id: "box", shape: "box", points: undefined, rect: { x: 0.2, y: 0.2, width: 0.6, height: 0.6 } },
    pin, { ...pin, id: "pin-2" }, { ...pin, id: "pin-3" }, { ...pin, id: "pin-4" },
  ]);
  return { passed: 4 };
}
