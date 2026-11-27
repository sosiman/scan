/*
 * Worker de unión vectorial de PDFs (pdf-lib `copyPages`) + rasterizado
 * OPCIONAL de páginas con pdfjs-dist (solo para miniaturas / para crear el
 * documento resultante en la biblioteca).
 *
 * Método RPC: 'pdf.merge' (MergePdfPayload → MergePdfResult).
 *
 * La unión es 100 % vectorial: las páginas se COPIAN TAL CUAL de los PDFs de
 * origen con `copyPages` (sin recomprimir, sin rasterizar y sin volver a
 * codificar imágenes). El texto, los vectores y las imágenes incrustadas se
 * conservan (reempaquetados en el nuevo documento, que es lo que exige el
 * formato PDF).
 *
 * El rasterizado con pdfjs SÓLO ocurre cuando el llamador pide
 * `options.firstPageThumb` o `options.rasterizePages` (p. ej. para guardar el
 * doc resultante en la biblioteca con miniatura de la primera página). El PDF
 * devuelto en `data` sigue siendo 100 % vectorial en cualquier caso.
 *
 * `useObjectStreams: false` produce PDFs clásicos (sin object streams) que
 * los visores móviles antiguos abren sin problemas.
 */
import { PDFDocument, type PDFPage } from 'pdf-lib';
// Estático (no dinámico): el worker se compila como IIFE y no admite code-splitting.
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { serveWorker } from './rpc';
import type { MergePdfPayload, MergePdfResult, RasterizedPage } from './mergeClient';

// En un worker no hay `window`: pdfjs usa entonces su "fake worker" (parsea
// en este mismo hilo del worker) vía import dinámico del asset con @vite-ignore.
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

/* ---------- Unión vectorial (copyPages, sin rasterizar) ---------- */

async function merge(payload: MergePdfPayload): Promise<MergePdfResult> {
  const { pdfs, title, options } = payload;
  if (!Array.isArray(pdfs) || pdfs.length < 2) {
    throw new Error('Se necesitan al menos 2 PDFs para unir');
  }

  const out = await PDFDocument.create();
  out.setTitle(title.trim() || 'Documentos unidos');
  out.setProducer('EscanPro');
  out.setCreator('EscanPro (100% client-side)');

  const skipped: NonNullable<MergePdfResult['skippedPages']> = [];

  for (const item of pdfs) {
    let src: PDFDocument;
    try {
      // ignoreEncryption: los PDFs con cifrado de propietario (sin contraseña)
      // se copian igualmente; con contraseña de apertura fallará el load y se
      // informa del fichero concreto en el mensaje.
      // throwOnInvalidObject: false → tolerancia con objetos dañados.
      src = await PDFDocument.load(item.data, {
        ignoreEncryption: true,
        throwOnInvalidObject: false
      });
    } catch {
      throw new Error(`No se pudo abrir «${item.name}»: no parece un PDF válido`);
    }
    const indices = src.getPageIndices();
    let copied: PDFPage[];
    try {
      copied = await out.copyPages(src, indices);
    } catch {
      // Fallback página a página: si el lote completo falla (p. ej. una página
      // con anotaciones rotas), se copia una a una y se omite solo la dañada.
      copied = [];
      for (const i of indices) {
        try {
          copied.push(...(await out.copyPages(src, [i])));
        } catch {
          skipped.push({ name: item.name, page: i + 1 });
        }
      }
    }
    for (const page of copied) out.addPage(page);
  }

  if (out.getPageCount() === 0) {
    throw new Error('Los PDFs seleccionados no contienen páginas legibles');
  }

  const bytes = await out.save({ useObjectStreams: false });
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

  const result: MergePdfResult = {
    data: buffer,
    pageCount: out.getPageCount(),
    sizeBytes: buffer.byteLength
  };
  if (skipped.length > 0) result.skippedPages = skipped;

  // Rasterizado OPCIONAL (best-effort): nunca estropea la unión vectorial.
  const wantThumb = options?.firstPageThumb != null;
  const wantPages = options?.rasterizePages != null;
  if (wantThumb || wantPages) {
    try {
      // Copia: pdfjs puede "detachear" el buffer que recibe.
      const dataCopy = new Uint8Array(buffer.slice(0));
      if (wantPages) {
        const r = options!.rasterizePages!;
        result.pages = await rasterizePages(dataCopy, out.getPageCount(), r.maxDim ?? 2600, r.quality ?? 0.92);
        if (wantThumb) {
          const t = options!.firstPageThumb!;
          const first = result.pages[0];
          result.firstPageThumb = first
            ? await downscaleJpeg(first, t.maxDim ?? 900, t.quality ?? 0.85)
            : null;
        }
      } else if (wantThumb) {
        const t = options!.firstPageThumb!;
        const [first] = await rasterizePages(dataCopy, 1, t.maxDim ?? 900, t.quality ?? 0.85);
        result.firstPageThumb = first ?? null;
      }
    } catch (err) {
      // La unión vectorial ya está hecha: se devuelve igualmente y el llamador
      // crea el doc en la biblioteca solo con lo que haya disponible.
      result.rasterError = String((err as Error)?.message ?? err);
    }
  }

  return result;
}

/* ---------- Rasterizado con pdfjs-dist dentro del worker ---------- */

interface CanvasEntry {
  canvas: OffscreenCanvas | null;
  context: OffscreenCanvasRenderingContext2D | null;
}

/**
 * CanvasFactory para worker: pdfjs por defecto usa `document.createElement`,
 * que no existe en un Web Worker. Con OffscreenCanvas vale igual.
 */
class WorkerCanvasFactory {
  create(width: number, height: number): CanvasEntry {
    const canvas = new OffscreenCanvas(Math.max(1, Math.ceil(width)), Math.max(1, Math.ceil(height)));
    const context = canvas.getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D | null;
    return { canvas, context };
  }
  reset(entry: CanvasEntry, width: number, height: number): void {
    if (!entry.canvas) throw new Error('Canvas no especificado');
    entry.canvas.width = Math.max(1, Math.ceil(width));
    entry.canvas.height = Math.max(1, Math.ceil(height));
  }
  destroy(entry: CanvasEntry): void {
    if (entry.canvas) {
      entry.canvas.width = 0;
      entry.canvas.height = 0;
    }
    entry.canvas = null;
    entry.context = null;
  }
  getNoAlphaContext(canvas: OffscreenCanvas): OffscreenCanvasRenderingContext2D {
    return canvas.getContext('2d', { alpha: false, willReadFrequently: true }) as OffscreenCanvasRenderingContext2D;
  }
}

/** FilterFactory mínimo: los filtros SVG no existen en un worker ("none" = sin filtro). */
class WorkerFilterFactory {
  addFilter(): string { return 'none'; }
  addHCMFilter(): string { return 'none'; }
  addAlphaFilter(): string { return 'none'; }
  addLuminosityFilter(): string { return 'none'; }
  addKnockoutFilter(): string { return 'none'; }
  addHighlightHCMFilter(): string { return 'none'; }
  addSelectionHCMFilter(): string { return 'none'; }
  addSelectionFilter(): string { return 'none'; }
  createSelectionStyle(): null { return null; }
  destroy(): void { /* noop */ }
}

/**
 * Rasteriza las `count` primeras páginas de `data` a JPEG con fondo blanco.
 * Corre dentro de este worker sobre OffscreenCanvas: el hilo principal no se
 * bloquea ni con PDFs grandes.
 */
async function rasterizePages(
  data: Uint8Array,
  count: number,
  maxDim: number,
  quality: number
): Promise<RasterizedPage[]> {
  const loading = pdfjsLib.getDocument({
    data,
    // En worker no hay FontFace/document.fonts: los glifos se dibujan como
    // trazados vectoriales (nítido y sin dependencias de fuentes del sistema).
    disableFontFace: true,
    useSystemFonts: false,
    verbosity: 0, // solo errores
    CanvasFactory: WorkerCanvasFactory,
    FilterFactory: WorkerFilterFactory
  });
  const pdf = await loading.promise;
  try {
    const total = Math.max(1, Math.min(count, pdf.numPages));
    const out: RasterizedPage[] = [];
    for (let n = 1; n <= total; n++) {
      const page = await pdf.getPage(n);
      try {
        const base = page.getViewport({ scale: 1 });
        const scale = Math.min(4, maxDim / Math.max(base.width, base.height, 1));
        const viewport = page.getViewport({ scale });
        const width = Math.max(1, Math.round(viewport.width));
        const height = Math.max(1, Math.round(viewport.height));
        const canvas = new OffscreenCanvas(width, height);
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('OffscreenCanvas 2D no disponible');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        await page.render({ canvas: canvas as unknown as HTMLCanvasElement, viewport }).promise;
        const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
        const buf = await blob.arrayBuffer();
        out.push({ data: buf, width, height });
      } finally {
        page.cleanup();
      }
    }
    return out;
  } finally {
    await loading.destroy();
  }
}

/** Reduce un JPEG (p. ej. la primera página) a miniatura, también en el worker. */
async function downscaleJpeg(page: RasterizedPage, maxDim: number, quality: number): Promise<RasterizedPage> {
  const bmp = await createImageBitmap(new Blob([page.data], { type: 'image/jpeg' }));
  try {
    const scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height, 1));
    const width = Math.max(1, Math.round(bmp.width * scale));
    const height = Math.max(1, Math.round(bmp.height * scale));
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('OffscreenCanvas 2D no disponible');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(bmp, 0, 0, width, height);
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
    return { data: await blob.arrayBuffer(), width, height };
  } finally {
    bmp.close();
  }
}

serveWorker({
  'pdf.merge': (payload: MergePdfPayload) => merge(payload)
});
