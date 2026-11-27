/** Importación de imágenes y PDF a páginas raw de un documento nuevo. */
import * as pdfjsLib from 'pdfjs-dist';
import { downscaleBlob } from '../../lib/imageUtils';
import { addRawPage, createDoc } from '../../lib/db';
import type { Doc } from '../../types';
import { scanTitle } from './format';

/** Límite de lado mayor para páginas importadas. */
export const IMPORT_MAX_DIM = 2600;

/** Worker de pdfjs servido como .js desde /pdfjs/ (evita cachés .mjs corruptas en PWA móvil). */
pdfjsLib.GlobalWorkerOptions.workerSrc = '/pdfjs/pdf.worker.min.js?v=65438';

export interface PreparedPage {
  blob: Blob;
  width: number;
  height: number;
}

function isPdf(file: File): boolean {
  return file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
}

function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('No se pudo codificar la página'))),
      'image/jpeg',
      0.95
    );
  });
}

/** Rasteriza cada página del PDF a JPEG (lado mayor ≤ maxDim). */
export async function rasterizePdf(file: File, maxDim = IMPORT_MAX_DIM): Promise<PreparedPage[]> {
  const data = new Uint8Array(await file.arrayBuffer());
  const loading = pdfjsLib.getDocument({ data });
  try {
    const pdf = await loading.promise;
    const out: PreparedPage[] = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      try {
        const base = page.getViewport({ scale: 1 });
        const scale = Math.min(4, maxDim / Math.max(base.width, base.height));
        const viewport = page.getViewport({ scale });
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(viewport.width));
        canvas.height = Math.max(1, Math.round(viewport.height));
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('Canvas 2D no disponible');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        // pdfjs v6: renderiza sobre el canvas (canvasContext es solo retrocompatibilidad).
        await page.render({ canvas, viewport }).promise;
        const blob = await canvasToBlob(canvas);
        out.push({ blob, width: canvas.width, height: canvas.height });
      } finally {
        page.cleanup();
      }
    }
    return out;
  } finally {
    await loading.destroy();
  }
}

/**
 * Crea un documento y añade una página raw por cada imagen (downscale a 2600px).
 * Devuelve { docId, pageIds } para encolar el recorte.
 */
export async function importImages(
  files: File[],
  folderId: string | null
): Promise<{ docId: string; pageIds: string[] }> {
  const imgs = files.filter((f) => f.type.startsWith('image/'));
  if (imgs.length === 0) throw new Error('No se ha seleccionado ninguna imagen válida');
  const doc = await createDoc(scanTitle(), folderId);
  const pageIds: string[] = [];
  for (const file of imgs) {
    const { blob, width, height } = await downscaleBlob(file, IMPORT_MAX_DIM, 'image/jpeg', 0.95);
    const page = await addRawPage(doc.id, blob, width, height);
    pageIds.push(page.id);
  }
  return { docId: doc.id, pageIds };
}

/**
 * Crea un documento y rasteriza cada página del PDF al mismo flujo que las imágenes.
 * Lanza excepción si el PDF no se puede abrir (el llamador muestra el toast).
 */
export async function importPdf(
  file: File,
  folderId: string | null
): Promise<{ docId: string; pageIds: string[] }> {
  const pages = await rasterizePdf(file);
  if (pages.length === 0) throw new Error('El PDF no contiene páginas legibles');
  const doc = await createDoc(scanTitle(), folderId);
  const pageIds: string[] = [];
  for (const p of pages) {
    const page = await addRawPage(doc.id, p.blob, p.width, p.height);
    pageIds.push(page.id);
  }
  return { docId: doc.id, pageIds };
}

/** Crea un doc desde páginas ya preparadas (blob + dimensiones). */
export async function importPreparedPages(
  pages: PreparedPage[],
  folderId: string | null
): Promise<{ docId: string; pageIds: string[] }> {
  if (pages.length === 0) throw new Error('No hay páginas para importar');
  const doc = await createDoc(scanTitle(), folderId);
  const pageIds: string[] = [];
  for (const p of pages) {
    const page = await addRawPage(doc.id, p.blob, p.width, p.height);
    pageIds.push(page.id);
  }
  return { docId: doc.id, pageIds };
}

/**
 * Acepta una mezcla de imágenes y PDFs (p. ej. desde el selector del Escáner OCR):
 * los PDF se rasterizan página a página y todo entra como páginas del doc nuevo.
 */
export async function importMixedImagesAndPdfs(
  files: File[],
  folderId: string | null
): Promise<{ docId: string; pageIds: string[] }> {
  const prepared: PreparedPage[] = [];
  for (const f of files) {
    if (isPdf(f)) {
      prepared.push(...(await rasterizePdf(f)));
    } else if (f.type.startsWith('image/')) {
      const r = await downscaleBlob(f, IMPORT_MAX_DIM, 'image/jpeg', 0.92);
      prepared.push({ blob: r.blob, width: r.width, height: r.height });
    }
  }
  return importPreparedPages(prepared, folderId);
}

export { isPdf };
