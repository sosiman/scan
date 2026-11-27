/*
 * Worker de ensamblado PDF (pdf-lib).
 *
 * Métodos RPC:
 * - 'pdf.assemble' (AssemblePdfReq → AssemblePdfRes): ensambla el PDF real
 *   multipágina y devuelve sus bytes + tamaño real en bytes.
 * - 'pdf.estimate' (AssemblePdfReq → EstimatePdfRes): tamaño ESTIMADO rápido
 *   (sin ensamblar) en bytes y formateado KB/MB, para el nivel pedido y para
 *   los tres niveles a la vez (byLevel).
 *
 * Decisiones:
 * - Cada página se decodifica y re-encodea SIEMPRE a JPEG (OffscreenCanvas) salvo
 *   que ya sea JPEG dentro del tamaño objetivo del nivel: pdf-lib solo embebe
 *   PNG/JPEG y así evitamos recomprimir por cuarta vez.
 * - El re-encode solo reduce (nunca amplia) según el nivel de compresión.
 * - Los WordBox llegan en píxeles de la imagen FINAL que entra como `blob`
 *   (ya rotada/anotada por el llamador). OJO: si el worker reduce la imagen al
 *   re-encodear, las cajas deben mapearse con las dimensiones del bitmap
 *   ORIGINAL (srcW/srcH), no con las del JPEG re-encodeado; si no, la capa de
 *   texto queda desplazada/escalada mal respecto a la imagen.
 * - Texto invisible: Helvetica, tamaño ≈ 0.8·h de la palabra, color negro,
 *   opacity 0 (seleccionable y buscable sin pintar nada).
 * - `useObjectStreams: false`: PDFs clásicos compatibles con visores móviles
 *   antiguos (igual que en merge.worker).
 */
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { serveWorker } from '../lib/rpc';
import { formatBytes } from '../types';
import type { EstimatePdfRes } from '../lib/pdfClient';
import type {
  AssemblePdfReq,
  AssemblePdfRes,
  CompressionLevel,
  PageSizePreset,
  WordBox
} from '../types';

/* ---------- Parámetros de compresión ---------- */

const COMP: Record<CompressionLevel, { maxDim: number; quality: number }> = {
  high: { maxDim: 3000, quality: 0.94 },
  balanced: { maxDim: 2200, quality: 0.88 },
  light: { maxDim: 1600, quality: 0.76 }
};

const ALL_LEVELS: CompressionLevel[] = ['high', 'balanced', 'light'];

/* Presets de página en puntos (72 pt = 1 inch) */
const PAGE_SIZES: Record<Exclude<PageSizePreset, 'auto'>, { w: number; h: number }> = {
  a4: { w: 595.28, h: 841.89 },
  letter: { w: 612, h: 792 }
};

const MM_TO_PT = 2.834645669;

/* ---------- Normalización de entradas ---------- */

function normPreset(preset: PageSizePreset): PageSizePreset {
  return preset === 'a4' || preset === 'letter' || preset === 'auto' ? preset : 'auto';
}

function normCompression(c: CompressionLevel): CompressionLevel {
  return c === 'high' || c === 'balanced' || c === 'light' ? c : 'balanced';
}

function normMargin(marginMm: number): number {
  if (!Number.isFinite(marginMm)) return 0;
  return Math.min(50, Math.max(0, marginMm));
}

/* ---------- Utilidades de imagen en el worker ---------- */

interface Encoded {
  data: Uint8Array;
  /** dimensiones del JPEG embebido */
  width: number;
  height: number;
  /** dimensiones del bitmap ORIGINAL del blob de entrada (espacio de los WordBox) */
  srcWidth: number;
  srcHeight: number;
}

async function reencodeJpeg(blob: Blob, comp: { maxDim: number; quality: number }): Promise<Encoded> {
  const bmp = await createImageBitmap(blob);
  try {
    const srcWidth = bmp.width;
    const srcHeight = bmp.height;
    // Si ya es un JPEG dentro del tamaño objetivo (p.ej. salido de filters.render),
    // lo embebemos directamente sin recomprimir por cuarta vez para máxima nitidez.
    if (blob.type === 'image/jpeg' && Math.max(srcWidth, srcHeight) <= comp.maxDim) {
      return {
        data: new Uint8Array(await blob.arrayBuffer()),
        width: srcWidth,
        height: srcHeight,
        srcWidth,
        srcHeight
      };
    }
    const scale = Math.min(1, comp.maxDim / Math.max(srcWidth, srcHeight));
    const w = Math.max(1, Math.round(srcWidth * scale));
    const h = Math.max(1, Math.round(srcHeight * scale));
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('OffscreenCanvas 2D no disponible');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bmp, 0, 0, w, h);
    const out = await canvas.convertToBlob({ type: 'image/jpeg', quality: comp.quality });
    return { data: new Uint8Array(await out.arrayBuffer()), width: w, height: h, srcWidth, srcHeight };
  } finally {
    bmp.close();
  }
}

/* ---------- Texto sanitizado a WinAnsi (Latin-1) ---------- */

function sanitizeWinAnsi(text: string): string {
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 32;
    if (ch === '\n' || ch === '\r' || ch === '\t') {
      out += ' ';
      continue;
    }
    if (code >= 32 && code <= 126) {
      out += ch;
    } else if (code >= 160 && code <= 255) {
      out += ch; // Latin-1 supplement (á, é, ñ, …) soportado por WinAnsi
    } else if (code === 8364) {
      out += '\u20AC'; // euro: WinAnsi 0x80
    } else {
      out += '?';
    }
  }
  return out;
}

/* ---------- Capa de texto invisible ---------- */

function drawTextLayer(
  page: import('pdf-lib').PDFPage,
  words: WordBox[],
  font: import('pdf-lib').PDFFont,
  imgX: number,
  imgY: number,
  imgW: number,
  imgH: number,
  srcW: number,
  srcH: number
): void {
  const sx = imgW / srcW;
  const sy = imgH / srcH;
  for (const w of words) {
    const text = sanitizeWinAnsi(w.text).trim();
    if (!text) continue;
    const size = Math.max(1, w.h * sy * 0.8);
    const x = imgX + w.x * sx;
    const yTop = imgY + (srcH - (w.y + w.h)) * sy; // origen imagen arriba → PDF abajo
    try {
      page.drawText(text, { x, y: yTop, size, font, color: rgb(0, 0, 0), opacity: 0 });
    } catch {
      // palabra con glifos no representables: se omite individualmente
    }
  }
}

/* ---------- Handler principal: ensamblado real ---------- */

async function assemble(payload: AssemblePdfReq): Promise<AssemblePdfRes> {
  const { pages, title, textLayer } = payload;
  if (!Array.isArray(pages) || pages.length === 0) {
    throw new Error('sin páginas para el PDF');
  }
  const preset = normPreset(payload.preset);
  const compression = normCompression(payload.compression);
  const marginPt = normMargin(payload.marginMm) * MM_TO_PT;

  const pdf = await PDFDocument.create();
  // Metadatos: pdf-lib los codifica en UTF-16BE si hace falta, así que el
  // título va crudo (sanitizeWinAnsi es solo para la capa de texto WinAnsi).
  pdf.setTitle((title ?? '').trim() || 'Documento');
  pdf.setProducer('EscanPro');
  pdf.setCreator('EscanPro (100% client-side)');

  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const comp = COMP[compression];

  for (const p of pages) {
    if (!p || !p.blob) throw new Error('página sin imagen');
    const img = await reencodeJpeg(p.blob, comp);
    const embedded = await pdf.embedJpg(img.data);

    let pageW: number;
    let pageH: number;
    if (preset === 'auto') {
      // 1 px @96dpi = 0.75 pt
      pageW = img.width * 0.75 + marginPt * 2;
      pageH = img.height * 0.75 + marginPt * 2;
    } else {
      const size = PAGE_SIZES[preset];
      pageW = size.w;
      pageH = size.h;
    }
    const page = pdf.addPage([pageW, pageH]);

    // Área de contenido y encaje preservando aspecto
    const boxW = Math.max(1, pageW - marginPt * 2);
    const boxH = Math.max(1, pageH - marginPt * 2);
    const scale = Math.min(boxW / img.width, boxH / img.height);
    const drawW = img.width * scale;
    const drawH = img.height * scale;
    const drawX = (pageW - drawW) / 2;
    const drawY = (pageH - drawH) / 2;

    page.drawImage(embedded, { x: drawX, y: drawY, width: drawW, height: drawH });

    if (textLayer && p.ocr && Array.isArray(p.ocr.words) && p.ocr.words.length > 0) {
      // Las word boxes están en píxeles del blob ORIGINAL: srcWidth/srcHeight.
      drawTextLayer(page, p.ocr.words, font, drawX, drawY, drawW, drawH, img.srcWidth, img.srcHeight);
    }
  }

  const bytes = await pdf.save({ useObjectStreams: false });
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  return { bytes: buffer, sizeBytes: buffer.byteLength, pageCount: pages.length };
}

/* ---------- Estimación rápida de tamaño (sin ensamblar) ---------- */

/*
 * El peso del PDF es casi todo las imágenes JPEG embebidas + una pequeña
 * sobrecarga por página y por la capa de texto. Estimamos cada imagen
 * re-encodeando una MUESTRA reducida (≤ SAMPLE_MAX px) con la calidad del nivel
 * y extrapolando por área (el tamaño JPEG escala aprox. linealmente con los
 * píxeles a calidad fija). Así obtenemos KB/MB realistas en milisegundos sin
 * montar el documento entero.
 */
const SAMPLE_MAX = 1000;
const OVERHEAD_PAGE = 1024; // objeto de página + recursos + xref
const OVERHEAD_DOC = 1024; // catálogo, info, fuente compartida
const OVERHEAD_WORD = 42; // operadores Tf/Td/Tj por palabra de la capa OCR
const OVERHEAD_CHAR = 1.6; // bytes medios del string por carácter
const SLACK = 1.04; // margen para streams/xref

async function estimateImageBytes(
  bmp: ImageBitmap,
  blob: Blob,
  comp: { maxDim: number; quality: number }
): Promise<number> {
  const srcW = bmp.width;
  const srcH = bmp.height;
  const maxSide = Math.max(srcW, srcH);
  if (!maxSide) return 0;
  // Caso passthrough de 'assemble': JPEG ya dentro del tamaño objetivo → tal cual.
  if (blob.type === 'image/jpeg' && maxSide <= comp.maxDim) return blob.size;
  const sampleMax = Math.min(SAMPLE_MAX, comp.maxDim, maxSide);
  const s = sampleMax / maxSide;
  const sw = Math.max(1, Math.round(srcW * s));
  const sh = Math.max(1, Math.round(srcH * s));
  const canvas = new OffscreenCanvas(sw, sh);
  const ctx = canvas.getContext('2d');
  if (!ctx) return Math.max(1, Math.round(blob.size * 0.5)); // fallback conservador
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, sw, sh);
  ctx.drawImage(bmp, 0, 0, sw, sh);
  const sample = await canvas.convertToBlob({ type: 'image/jpeg', quality: comp.quality });
  const targetScale = Math.min(1, comp.maxDim / maxSide);
  const targetArea = srcW * targetScale * (srcH * targetScale);
  const sampleArea = sw * sh;
  return (sample.size * targetArea) / sampleArea;
}

async function estimate(payload: AssemblePdfReq): Promise<EstimatePdfRes> {
  const { pages, textLayer } = payload;
  if (!Array.isArray(pages) || pages.length === 0) {
    throw new Error('sin páginas para estimar');
  }
  const compression = normCompression(payload.compression);

  const byLevel: Record<CompressionLevel, number> = { high: 0, balanced: 0, light: 0 };
  let textBytes = 0;

  for (const p of pages) {
    if (!p || !p.blob) throw new Error('página sin imagen');
    const bmp = await createImageBitmap(p.blob);
    try {
      for (const lv of ALL_LEVELS) {
        byLevel[lv] += await estimateImageBytes(bmp, p.blob, COMP[lv]);
      }
      if (textLayer && p.ocr && Array.isArray(p.ocr.words)) {
        for (const w of p.ocr.words) {
          textBytes += OVERHEAD_WORD + (typeof w.text === 'string' ? w.text.length : 0) * OVERHEAD_CHAR;
        }
      }
    } finally {
      bmp.close();
    }
  }

  const n = pages.length;
  for (const lv of ALL_LEVELS) {
    byLevel[lv] = Math.max(1, Math.round((byLevel[lv] + n * OVERHEAD_PAGE + textBytes + OVERHEAD_DOC) * SLACK));
  }

  const estimatedBytes = byLevel[compression];
  return {
    estimatedBytes,
    estimatedText: formatBytes(estimatedBytes),
    pageCount: n,
    byLevel
  };
}

serveWorker({
  'pdf.assemble': async (payload: AssemblePdfReq) => assemble(payload),
  'pdf.estimate': async (payload: AssemblePdfReq) => estimate(payload)
});
