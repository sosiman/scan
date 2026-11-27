/*
 * Cliente RPC del worker de unión vectorial de PDFs.
 *
 * Unión 100 % vectorial con pdf-lib (`copyPages`): las páginas se copian tal
 * cual, SIN recomprimir ni rasterizar. Corre en un Web Worker para no
 * congelar la UI móvil con PDFs grandes.
 *
 * API pública:
 * - mergePdfBuffers / mergePdfFiles / mergePdfBlobs: unen N PDFs (bytes,
 *   File o Blob) en uno vectorial descargable. Compatibles con Library y
 *   batchActions (unionSelectedDocsPdf).
 * - mergePdfBuffersToLibraryDoc / mergePdfFilesToLibraryDoc /
 *   mergePdfBlobsToLibraryDoc: además de devolver el PDF vectorial unido,
 *   crean el documento resultante en la biblioteca (Dexie) con una página por
 *   página del PDF y miniatura de la PRIMERA página como portada.
 */
import { createWorkerClient, type WorkerClient } from './rpc';
import { createDoc, db, getDoc } from './db';
import { NEUTRAL_ADJUSTMENTS, uid, type Doc, type DocPage } from '../types';

export interface MergePdfInput {
  /** nombre (solo para mensajes de error) */
  name: string;
  data: ArrayBuffer;
}

/** Opciones de rasterizado opcional (sólo si se piden miniatura/páginas). */
export interface ThumbOptions {
  /** lado mayor en píxeles de la imagen resultante */
  maxDim?: number;
  /** calidad JPEG 0..1 */
  quality?: number;
}

export interface MergePdfOptions {
  /** Miniatura JPEG de la PRIMERA página del PDF resultante. */
  firstPageThumb?: ThumbOptions;
  /** Rasteriza TODAS las páginas del PDF resultante (para crear un doc en la biblioteca). */
  rasterizePages?: ThumbOptions;
}

export interface MergePdfPayload {
  pdfs: MergePdfInput[];
  title: string;
  options?: MergePdfOptions;
}

/** Página rasterizada por el worker (JPEG en `data`). */
export interface RasterizedPage {
  data: ArrayBuffer;
  width: number;
  height: number;
}

/** Página omitida durante la copia vectorial (página dañada de origen). */
export interface SkippedPage {
  name: string;
  page: number;
}

export interface MergePdfResult {
  data: ArrayBuffer;
  pageCount: number;
  sizeBytes: number;
  skippedPages?: SkippedPage[];
  firstPageThumb?: RasterizedPage | null;
  pages?: RasterizedPage[] | null;
  /** si el rasterizado opcional falló, la unión vectorial sigue siendo válida */
  rasterError?: string;
}

/** Resultado alto nivel: Blob descargable + metadatos para el toast. */
export interface MergeResult {
  blob: Blob;
  pageCount: number;
  sizeBytes: number;
  skippedPages?: SkippedPage[];
  firstPageThumb?: Blob | null;
  pages?: Array<{ blob: Blob; width: number; height: number }> | null;
  rasterError?: string;
}

let client: WorkerClient | null = null;

function getClient(): WorkerClient {
  if (!client) {
    client = createWorkerClient(
      () => new Worker(new URL('./merge.worker.ts', import.meta.url), { type: 'module' })
    );
  }
  return client;
}

function toBlobPage(p: RasterizedPage): { blob: Blob; width: number; height: number } {
  return { blob: new Blob([p.data], { type: 'image/jpeg' }), width: p.width, height: p.height };
}

/** Une PDFs ya en memoria (bytes) en un único documento vectorial. */
export async function mergePdfBuffers(
  pdfs: MergePdfInput[],
  title: string,
  options?: MergePdfOptions
): Promise<MergeResult> {
  const payload: MergePdfPayload = { pdfs, title, options };
  const transfer: Transferable[] = pdfs.map((p) => p.data);
  const res = await getClient().call<MergePdfResult>('pdf.merge', payload, transfer);
  return {
    blob: new Blob([res.data], { type: 'application/pdf' }),
    pageCount: res.pageCount,
    sizeBytes: res.sizeBytes,
    skippedPages: res.skippedPages,
    firstPageThumb: res.firstPageThumb ? toBlobPage(res.firstPageThumb).blob : null,
    pages: res.pages ? res.pages.map(toBlobPage) : null,
    rasterError: res.rasterError
  };
}

/** Une los archivos PDF elegidos por el usuario (input multiple). */
export async function mergePdfFiles(
  files: File[],
  title = 'Documentos unidos',
  options?: MergePdfOptions
): Promise<MergeResult> {
  const valid = files.filter((f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name));
  if (valid.length < 2) throw new Error('Selecciona al menos 2 PDFs para unir');
  const pdfs: MergePdfInput[] = [];
  for (const f of valid) {
    pdfs.push({ name: f.name, data: await f.arrayBuffer() });
  }
  return mergePdfBuffers(pdfs, title, options);
}

/** Une PDFs ya generados (por ejemplo, el exportable de cada documento). */
export async function mergePdfBlobs(
  blobs: Blob[],
  title = 'Documentos unidos',
  options?: MergePdfOptions
): Promise<MergeResult> {
  if (blobs.length < 2) throw new Error('Se necesitan al menos 2 PDFs para unir');
  const pdfs: MergePdfInput[] = [];
  for (let i = 0; i < blobs.length; i++) {
    pdfs.push({ name: `documento-${i + 1}.pdf`, data: await blobs[i].arrayBuffer() });
  }
  return mergePdfBuffers(pdfs, title, options);
}

/* ---------- Creación del doc resultante en la biblioteca ---------- */

/** Resultado de crear el PDF unido como documento nuevo de la biblioteca. */
export interface MergedLibraryDoc {
  doc: Doc;
  /** PDF vectorial unido (listo para descargar/compartir). */
  blob: Blob;
  pageCount: number;
  sizeBytes: number;
  skippedPages?: SkippedPage[];
}

export interface MergeToLibraryOptions {
  /** título del documento nuevo (por defecto «PDFs unidos · <fecha>») */
  title?: string;
  /** carpeta destino (null = sin carpeta) */
  folderId?: string | null;
  /** lado mayor de las páginas rasterizadas del doc (defecto 2600, como importar PDF) */
  pageMaxDim?: number;
  /** lado mayor de la miniatura de portada (defecto 800) */
  thumbMaxDim?: number;
}

/** Lado mayor de las páginas del doc creado en la biblioteca (igual que importar PDF). */
const LIB_PAGE_MAX_DIM = 2600;
/** Lado mayor de la miniatura de la primera página (igual que autoProcessRawPages). */
const LIB_THUMB_MAX_DIM = 800;

function defaultMergeTitle(): string {
  const fecha = new Date().toLocaleDateString('es-ES', {
    day: 'numeric',
    month: 'short',
    year: 'numeric'
  });
  return `PDFs unidos · ${fecha}`;
}

/**
 * Une los PDFs y crea el documento resultante en la biblioteca: una página
 * `ready` por cada página del PDF unido (rasterizadas en el worker, el PDF en
 * sí sigue vectorial) y miniatura de la PRIMERA página como portada
 * (`thumbBlob` + `coverPageId`).
 */
async function mergeToLibraryDoc(
  pdfs: MergePdfInput[],
  opts: MergeToLibraryOptions = {}
): Promise<MergedLibraryDoc> {
  const title = (opts.title ?? '').trim() || defaultMergeTitle();
  const res = await mergePdfBuffers(pdfs, title, {
    rasterizePages: { maxDim: opts.pageMaxDim ?? LIB_PAGE_MAX_DIM, quality: 0.92 },
    firstPageThumb: { maxDim: opts.thumbMaxDim ?? LIB_THUMB_MAX_DIM, quality: 0.85 }
  });

  // Páginas del doc: todas las rasterizadas; si sólo salió la miniatura, una
  // única página con ella.
  const pages =
    res.pages && res.pages.length > 0
      ? res.pages
      : res.firstPageThumb
        ? [{ blob: res.firstPageThumb, width: 0, height: 0 }]
        : null;
  if (!pages) {
    throw new Error(
      'No se pudo crear el documento en la biblioteca' + (res.rasterError ? `: ${res.rasterError}` : '')
    );
  }

  const doc = await createDoc(title, opts.folderId ?? null);
  const now = Date.now();
  const pageIds: string[] = [];
  await db.transaction('rw', db.pages, db.docs, async () => {
    for (let i = 0; i < pages.length; i++) {
      const p = pages[i]!;
      const id = uid();
      pageIds.push(id);
      // width/height desconocidos sólo en el fallback de miniatura: se leen del blob.
      let w = p.width;
      let h = p.height;
      if (w <= 0 || h <= 0) {
        try {
          const bmp = await createImageBitmap(p.blob);
          w = bmp.width;
          h = bmp.height;
          bmp.close();
        } catch {
          w = 1;
          h = 1;
        }
      }
      const page: DocPage = {
        id,
        docId: doc.id,
        index: i,
        status: 'ready',
        createdAt: now,
        originalBlob: p.blob,
        originalWidth: w,
        originalHeight: h,
        // Página ya limpia de un PDF: no hay nada que recortar.
        corners: null,
        processedBlob: p.blob,
        processedWidth: w,
        processedHeight: h,
        filterId: 'original',
        adjustments: { ...NEUTRAL_ADJUSTMENTS },
        rotation: 0,
        annotations: [],
        ocrText: '',
        ocrWords: [],
        ocrLang: null,
        ocrConfidence: 0,
        // Miniatura de la primera página como portada del documento.
        thumbBlob: i === 0 && res.firstPageThumb ? res.firstPageThumb : null
      };
      await db.pages.add(page);
    }
    await db.docs.update(doc.id, {
      pageCount: pages.length,
      coverPageId: pageIds[0] ?? null,
      updatedAt: now
    });
  });

  const created = (await getDoc(doc.id)) ?? doc;
  return {
    doc: created,
    blob: res.blob,
    pageCount: res.pageCount,
    sizeBytes: res.sizeBytes,
    skippedPages: res.skippedPages
  };
}

/** Une PDFs en memoria y crea el doc resultante en la biblioteca. */
export async function mergePdfBuffersToLibraryDoc(
  pdfs: MergePdfInput[],
  opts?: MergeToLibraryOptions
): Promise<MergedLibraryDoc> {
  if (pdfs.length < 2) throw new Error('Se necesitan al menos 2 PDFs para unir');
  return mergeToLibraryDoc(pdfs, opts);
}

/** Une los archivos PDF elegidos por el usuario y crea el doc en la biblioteca. */
export async function mergePdfFilesToLibraryDoc(
  files: File[],
  opts?: MergeToLibraryOptions
): Promise<MergedLibraryDoc> {
  const valid = files.filter((f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name));
  if (valid.length < 2) throw new Error('Selecciona al menos 2 PDFs para unir');
  const pdfs: MergePdfInput[] = [];
  for (const f of valid) {
    pdfs.push({ name: f.name, data: await f.arrayBuffer() });
  }
  return mergeToLibraryDoc(pdfs, opts);
}

/** Une PDFs ya generados (blobs internos ya exportados) y crea el doc en la biblioteca. */
export async function mergePdfBlobsToLibraryDoc(
  blobs: Blob[],
  opts?: MergeToLibraryOptions
): Promise<MergedLibraryDoc> {
  if (blobs.length < 2) throw new Error('Se necesitan al menos 2 PDFs para unir');
  const pdfs: MergePdfInput[] = [];
  for (let i = 0; i < blobs.length; i++) {
    pdfs.push({ name: `documento-${i + 1}.pdf`, data: await blobs[i].arrayBuffer() });
  }
  return mergeToLibraryDoc(pdfs, opts);
}
