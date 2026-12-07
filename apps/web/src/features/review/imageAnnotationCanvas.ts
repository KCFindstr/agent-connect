import type { DraftImageAnnotation, NormalizedImagePoint, NormalizedImageRect } from "../inspector/composer/drafts";

export const ANNOTATABLE_RASTER_MIMES: ReadonlySet<string> = new Set([
  "image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp",
]);
export const OVERVIEW_MAX_EDGE_PX = 1600;
export const CROP_MAX_EDGE_PX = 1280;
export const MAX_IMAGE_CROPS = 4;
export const MAX_RENDERED_IMAGE_BYTES = 2.5 * 1024 * 1024;
export const JPEG_FALLBACK_QUALITY = 0.85;

interface ImageRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function isAnnotatableRasterMime(mimeType: string): boolean {
  const normalized = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return ANNOTATABLE_RASTER_MIMES.has(normalized);
}

export function computeContainedImageRect(
  containerWidth: number, containerHeight: number, naturalWidth: number, naturalHeight: number,
): { x: number; y: number; width: number; height: number } {
  if (naturalWidth <= 0 || naturalHeight <= 0) return { x: 0, y: 0, width: 0, height: 0 };
  const scale = Math.min(containerWidth / naturalWidth, containerHeight / naturalHeight);
  const width = naturalWidth * scale;
  const height = naturalHeight * scale;
  return { x: (containerWidth - width) / 2, y: (containerHeight - height) / 2, width, height };
}

function clampUnit(value: number): number {
  return Math.min(1, Math.max(0, value));
}

export function clientPointToNormalized(clientX: number, clientY: number, imageRect: ImageRect): NormalizedImagePoint | null {
  if (imageRect.width <= 0 || imageRect.height <= 0) return null;
  return { x: clampUnit((clientX - imageRect.left) / imageRect.width), y: clampUnit((clientY - imageRect.top) / imageRect.height) };
}

export function normalizeBoxDrag(
  startPx: NormalizedImagePoint, endPx: NormalizedImagePoint, imageRect: ImageRect, minDragPx = 8,
): NormalizedImageRect | null {
  const start = clientPointToNormalized(startPx.x, startPx.y, imageRect);
  const end = clientPointToNormalized(endPx.x, endPx.y, imageRect);
  if (!start || !end) return null;
  const width = Math.abs(start.x - end.x);
  const height = Math.abs(start.y - end.y);
  if (width * imageRect.width + 1e-9 < minDragPx || height * imageRect.height + 1e-9 < minDragPx || !width || !height) return null;
  return { x: Math.min(start.x, end.x), y: Math.min(start.y, end.y), width, height };
}

export function normalizedRectToNaturalPixels(
  rect: NormalizedImageRect, naturalWidth: number, naturalHeight: number,
): { x: number; y: number; width: number; height: number } {
  // Keep partial edge pixels without expanding an edge that lands on a pixel boundary.
  const x = Math.floor(clampUnit(rect.x) * naturalWidth + 1e-9);
  const y = Math.floor(clampUnit(rect.y) * naturalHeight + 1e-9);
  const right = Math.ceil(clampUnit(rect.x + rect.width) * naturalWidth - 1e-9);
  const bottom = Math.ceil(clampUnit(rect.y + rect.height) * naturalHeight - 1e-9);
  return { x, y, width: rect.width > 0 ? Math.max(0, right - x) : 0, height: rect.height > 0 ? Math.max(0, bottom - y) : 0 };
}

function drawImage(bitmap: ImageBitmap, rect: NormalizedImageRect, maxEdge: number): CanvasRenderingContext2D | null {
  const { x, y, width, height } = normalizedRectToNaturalPixels(rect, bitmap.width, bitmap.height);
  if (!width || !height) return null;
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, x, y, width, height, 0, 0, canvas.width, canvas.height);
  return ctx;
}

function drawLabel(ctx: CanvasRenderingContext2D, index: number, x: number, y: number): void {
  const label = `#${index + 1}`;
  ctx.font = "bold 16px sans-serif";
  ctx.textBaseline = "middle";
  const width = Math.ceil(ctx.measureText(label).width) + 12;
  const height = 22;
  const left = Math.max(0, Math.min(x, ctx.canvas.width - width));
  const top = Math.max(0, Math.min(y, ctx.canvas.height - height));
  ctx.fillStyle = "#161616";
  ctx.fillRect(left, top, width, height);
  ctx.fillStyle = "#fff";
  ctx.fillText(label, left + 6, top + height / 2);
}

function drawAnnotation(ctx: CanvasRenderingContext2D, annotation: DraftImageAnnotation, index: number): void {
  const { width, height } = ctx.canvas;
  if (annotation.shape === "box" && annotation.rect) {
    const box = normalizedRectToNaturalPixels(annotation.rect, width, height);
    ctx.strokeStyle = "#161616";
    ctx.lineWidth = 6;
    ctx.strokeRect(box.x, box.y, box.width, box.height);
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 3;
    ctx.strokeRect(box.x, box.y, box.width, box.height);
    drawLabel(ctx, index, box.x, box.y - 22);
  } else if (annotation.shape === "pin") {
    for (const point of annotation.points ?? []) {
      const x = point.x * width;
      const y = point.y * height;
      ctx.beginPath();
      ctx.arc(x, y, 6, 0, Math.PI * 2);
      ctx.fillStyle = "#fff";
      ctx.fill();
      ctx.strokeStyle = "#161616";
      ctx.lineWidth = 2;
      ctx.stroke();
      drawLabel(ctx, index, x + 8, y - 11);
    }
  }
}

function cropRect(annotation: DraftImageAnnotation): NormalizedImageRect | null {
  const { rect, points, shape } = annotation;
  if (shape === "box" && rect && rect.width > 0 && rect.height > 0) {
    const padX = rect.width * 0.08;
    const padY = rect.height * 0.08;
    return { x: rect.x - padX, y: rect.y - padY, width: rect.width + 2 * padX, height: rect.height + 2 * padY };
  }
  const pin = points?.[0];
  if (shape !== "pin" || !pin) return null;
  return { x: pin.x - 0.08, y: pin.y - 0.08, width: 0.16, height: 0.16 };
}

async function encodeCanvas(canvas: HTMLCanvasElement, name: string): Promise<File | null> {
  const encode = (type: string, quality?: number) =>
    new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));
  const png = await encode("image/png");
  if (png && png.size <= MAX_RENDERED_IMAGE_BYTES) return new File([png], `${name}.png`, { type: png.type });
  const jpeg = await encode("image/jpeg", JPEG_FALLBACK_QUALITY);
  if (!jpeg || jpeg.size > MAX_RENDERED_IMAGE_BYTES || jpeg.type !== "image/jpeg") return null;
  return new File([jpeg], `${name}.jpg`, { type: jpeg.type });
}

export async function renderAnnotatedImageFiles(
  source: { bytes: Uint8Array; mimeType: string; title: string },
  annotations: readonly DraftImageAnnotation[],
): Promise<File[]> {
  if (typeof document === "undefined" || typeof createImageBitmap !== "function" ||
    !isAnnotatableRasterMime(source.mimeType) || annotations.length === 0) return [];
  let bitmap: ImageBitmap | undefined;
  try {
    bitmap = await createImageBitmap(new Blob([new Uint8Array(source.bytes)], { type: source.mimeType }));
    const overview = drawImage(bitmap, { x: 0, y: 0, width: 1, height: 1 }, OVERVIEW_MAX_EDGE_PX);
    if (!overview) return [];
    const title = source.title.replace(/[^\p{L}\p{N}._ -]/gu, "_").trim().slice(0, 48) || "image";
    const files: File[] = [];
    annotations.forEach((annotation, index) => drawAnnotation(overview, annotation, index));
    const overviewFile = await encodeCanvas(overview.canvas, `${title}-overview`);
    if (overviewFile) files.push(overviewFile);

    let crops = 0;
    for (const [index, annotation] of annotations.entries()) {
      if (crops === MAX_IMAGE_CROPS) break;
      const rect = cropRect(annotation);
      if (!rect) continue;
      const crop = drawImage(bitmap, rect, CROP_MAX_EDGE_PX);
      if (!crop) continue;
      crops++;
      const file = await encodeCanvas(crop.canvas, `${title}-region-${index + 1}`);
      if (file) files.push(file);
    }
    return files;
  } catch {
    return [];
  } finally {
    bitmap?.close();
  }
}
