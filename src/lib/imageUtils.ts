/* Utilidades generales de imagen compartidas por UI y workers (sin dependencias):
 * - Conversión blob ↔ ImageBitmap ↔ canvas (OffscreenCanvas, válido en main y workers).
 * - Resize por lado mayor (sin upscale) con aspect ratio preservado.
 * - Codificación a Blob JPEG/PNG/WebP con calidad configurable.
 * - Conversión color hex ↔ rgb.
 */

export function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

/* ------------------------------ color ------------------------------ */

/** Parsea '#rgb', 'rgb', '#rrggbb' o 'rrggbb' → { r, g, b } (0-255). null si no es válido. */
export function hexToRgb(hex: string): { r: number; g: number; b: number } | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  let h = m[1];
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const n = parseInt(h, 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

/** Convierte componentes r, g, b (0-255, se redondean y limitan) a '#rrggbb'. */
export function rgbToHex(r: number, g: number, b: number): string {
  const to = (v: number): string => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0');
  return `#${to(r)}${to(g)}${to(b)}`;
}

/* --------------------------- conversiones -------------------------- */

/** Carga un Blob como ImageBitmap (disponible en main y workers). */
export async function blobToBitmap(blob: Blob): Promise<ImageBitmap> {
  return createImageBitmap(blob);
}

/** Dibuja un ImageBitmap sobre un OffscreenCanvas nuevo y lo devuelve. */
export function bitmapToCanvas(bmp: ImageBitmap): OffscreenCanvas {
  const canvas = new OffscreenCanvas(bmp.width, bmp.height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('OffscreenCanvas 2D no disponible');
  ctx.drawImage(bmp, 0, 0);
  return canvas;
}

/** Carga un Blob, lo dibuja sobre un OffscreenCanvas nuevo y devuelve el canvas. */
export async function blobToCanvas(blob: Blob): Promise<OffscreenCanvas> {
  const bmp = await blobToBitmap(blob);
  try {
    return bitmapToCanvas(bmp);
  } finally {
    bmp.close();
  }
}

/** Convierte un canvas (HTML u Offscreen) a ImageBitmap. */
export async function canvasToBitmap(canvas: HTMLCanvasElement | OffscreenCanvas): Promise<ImageBitmap> {
  return createImageBitmap(canvas);
}

/**
 * Codifica un canvas (HTMLCanvasElement en main u OffscreenCanvas en workers)
 * a Blob. Usa convertToBlob si existe; si no, el toBlob con callback.
 */
export function canvasToBlob(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  type: 'image/jpeg' | 'image/png' | 'image/webp' = 'image/jpeg',
  quality = 0.92
): Promise<Blob> {
  if (typeof (canvas as OffscreenCanvas).convertToBlob === 'function') {
    return (canvas as OffscreenCanvas).convertToBlob({ type, quality });
  }
  return new Promise<Blob>((resolve, reject) => {
    (canvas as HTMLCanvasElement).toBlob(
      (b) => (b ? resolve(b) : reject(new Error('toBlob devolvió null'))),
      type,
      quality
    );
  });
}

/** Codifica un ImageBitmap a Blob (JPEG por defecto) usando OffscreenCanvas. */
export async function bitmapToBlob(bmp: ImageBitmap, type = 'image/jpeg', quality = 0.92): Promise<Blob> {
  const canvas = bitmapToCanvas(bmp);
  return canvasToBlob(canvas, type as 'image/jpeg' | 'image/png' | 'image/webp', quality);
}

/**
 * Codifica cualquier fuente de imagen (ImageBitmap, HTMLCanvasElement u
 * OffscreenCanvas) a Blob JPEG/PNG/WebP con la calidad indicada.
 * Nota: PNG ignora el parámetro quality (compresión sin pérdida).
 */
export async function encodeImage(
  source: ImageBitmap | HTMLCanvasElement | OffscreenCanvas,
  type: 'image/jpeg' | 'image/png' | 'image/webp' = 'image/jpeg',
  quality = 0.92
): Promise<Blob> {
  if (typeof (source as ImageBitmap).close === 'function') {
    // Es un ImageBitmap (los canvas no tienen .close)
    return bitmapToBlob(source as ImageBitmap, type, quality);
  }
  return canvasToBlob(source as HTMLCanvasElement | OffscreenCanvas, type, quality);
}

/** Convierte un Blob a data URL (FileReader, válido también en workers). */
export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('FileReader falló'));
    reader.readAsDataURL(blob);
  });
}

/* ------------------------------ resize ------------------------------ */

/**
 * Calcula dimensiones ajustadas dentro de un lado mayor máximo SIN hacer
 * upscale (scale <= 1) y preservando el aspect ratio. Mínimo 1 px por lado.
 */
export function fitWithin(width: number, height: number, maxDim: number): { width: number; height: number } {
  const scale = Math.min(1, maxDim / Math.max(1, Math.max(width, height)));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale))
  };
}

/**
 * Redimensiona un ImageBitmap por lado mayor máximo (sin upscale) usando
 * OffscreenCanvas con suavizado de alta calidad. Si no hace falta reducir,
 * devuelve el bitmap original tal cual (sin copiar ni cerrarlo).
 */
export async function resizeBitmap(
  bmp: ImageBitmap,
  maxDim: number
): Promise<{ bitmap: ImageBitmap; width: number; height: number }> {
  const { width, height } = fitWithin(bmp.width, bmp.height, maxDim);
  if (width === bmp.width && height === bmp.height) {
    return { bitmap: bmp, width, height };
  }
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('OffscreenCanvas 2D no disponible');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, 0, 0, width, height);
  const out = canvas.transferToImageBitmap();
  return { bitmap: out, width, height };
}

/** Reduce un blob de imagen a un lado mayor máximo. Devuelve blob + dimensiones finales. */
export async function downscaleBlob(
  blob: Blob,
  maxDim: number,
  type = 'image/jpeg',
  quality = 0.92
): Promise<{ blob: Blob; width: number; height: number }> {
  const bmp = await blobToBitmap(blob);
  try {
    const resized = await resizeBitmap(bmp, maxDim);
    try {
      const out = await encodeImage(resized.bitmap, type as 'image/jpeg' | 'image/png' | 'image/webp', quality);
      return { blob: out, width: resized.width, height: resized.height };
    } finally {
      if (resized.bitmap !== bmp) resized.bitmap.close();
    }
  } finally {
    bmp.close();
  }
}

/** Dimensiones de una imagen sin decodificar entera en el llamador (usa bitmap rápido). */
export async function imageDims(blob: Blob): Promise<{ width: number; height: number }> {
  const bmp = await blobToBitmap(blob);
  const dims = { width: bmp.width, height: bmp.height };
  bmp.close();
  return dims;
}

/* ----------------------------- rotación ----------------------------- */

/** Dibuja un bitmap rotado 0/90/180/270 sobre un canvas de salida. */
export function drawRotated(
  ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D,
  bmp: ImageBitmap | HTMLCanvasElement,
  rotation: 0 | 90 | 180 | 270
): { w: number; h: number } {
  const sw = bmp.width;
  const sh = bmp.height;
  const swap = rotation === 90 || rotation === 270;
  const w = swap ? sh : sw;
  const h = swap ? sw : sh;
  ctx.save();
  switch (rotation) {
    case 90:
      ctx.translate(w, 0);
      ctx.rotate(Math.PI / 2);
      break;
    case 180:
      ctx.translate(w, h);
      ctx.rotate(Math.PI);
      break;
    case 270:
      ctx.translate(0, h);
      ctx.rotate(-Math.PI / 2);
      break;
    default:
      break;
  }
  ctx.drawImage(bmp as CanvasImageSource, 0, 0);
  ctx.restore();
  return { w, h };
}

/* ------------------------------ nombres ----------------------------- */

export function fileNameSafe(name: string): string {
  return (
    name
      .normalize('NFC')
      .replace(/[\\/:*?"<>|]+/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120) || 'documento'
  );
}
