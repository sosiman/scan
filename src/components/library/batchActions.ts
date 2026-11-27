/*
 * Acciones de lote del modo selección de la Biblioteca:
 *
 * - buildDocPdf(docId): genera el PDF exportable de un documento con el
 *   pipeline existente (renderPage por página → assemblePdf), igual que la
 *   pantalla de Exportar con sus ajustes por defecto.
 * - unionSelectedDocsPdf(docIds): genera el PDF de cada documento y los une
 *   vectorialmente (pdf-lib copyPages, sin recomprimir ni rasterizar) en un
 *   único PDF descargable.
 * - combineDocsIntoOne(docIds): crea un documento nuevo de EscanPro copiando
 *   los registros de página de cada documento seleccionado, en orden de
 *   selección y respetando el índice de las páginas de cada uno.
 */

import { db, createDoc, getDoc, getPages, getSetting, listSignatures, updateDoc } from '../../lib/db';
import { applyFilter, renderPage } from '../../lib/filtersClient';
import { assemblePdf } from '../../lib/pdfClient';
import { mergePdfBlobs } from '../../lib/mergeClient';
import { uid } from '../../types';
import type { Corners, Doc, DocPage, PdfPageInput, Rotation, WordBox } from '../../types';

/** Calidad del lote: mismos parámetros que el nivel «Equilibrado» de Exportar. */
const BATCH_RENDER = { maxWidth: 1700, quality: 0.82 } as const;

interface WatermarkSetting {
  enabled: boolean;
  text: string;
}

/**
 * Reexpresa las cajas OCR (definidas sobre la imagen procesada SIN rotar)
 * al sistema de la imagen YA rotada, igual que hace ExportScreen antes de
 * llamar al ensamblador.
 */
function rotateWordBoxes(words: WordBox[], rotation: Rotation, srcW: number, srcH: number): WordBox[] {
  if (rotation === 0) return words;
  return words.map((wd) => {
    switch (rotation) {
      case 90:
        return { ...wd, x: srcH - (wd.y + wd.h), y: wd.x, w: wd.h, h: wd.w };
      case 180:
        return { ...wd, x: srcW - (wd.x + wd.w), y: srcH - (wd.y + wd.h) };
      case 270:
        return { ...wd, x: wd.y, y: srcW - (wd.x + wd.w), w: wd.h, h: wd.w };
    }
  });
}

/** Genera el PDF exportable de un documento (renderPage → assemblePdf). */
export async function buildDocPdf(docId: string): Promise<Blob> {
  const [doc, pages] = await Promise.all([getDoc(docId), getPages(docId)]);
  if (!doc) throw new Error('Documento no encontrado');

  const ready = pages.filter((p) => p.status === 'ready' && p.processedBlob);
  if (ready.length === 0) {
    throw new Error(`«${doc.title || 'Sin título'}» no tiene páginas listas para exportar`);
  }

  const wm = await getSetting<WatermarkSetting>('watermark', { enabled: false, text: '' });
  const watermark =
    wm.enabled && wm.text.trim() ? { text: wm.text.trim(), opacity: 0.15 } : null;

  // Firmas necesarias para hornear las anotaciones de tipo firma.
  const sigIds = new Set<string>();
  for (const p of ready) {
    for (const a of p.annotations) {
      if (a.type === 'signature') sigIds.add(a.sigId);
    }
  }
  const signatureBlobs: Record<string, Blob> = {};
  if (sigIds.size > 0) {
    for (const s of await listSignatures()) {
      if (sigIds.has(s.id)) signatureBlobs[s.id] = s.blob;
    }
  }

  const inputs: PdfPageInput[] = [];
  for (const p of ready) {
    if (!p.processedBlob) continue;
    // 1) filtro no destructivo horneado (igual que en Exportar)
    const filtered = await applyFilter({
      blob: p.processedBlob,
      filterId: p.filterId,
      adjustments: p.adjustments,
      maxWidth: BATCH_RENDER.maxWidth
    });
    // 2) rotación + anotaciones + marca de agua
    const res = await renderPage({
      blob: filtered.blob,
      rotation: p.rotation,
      annotations: p.annotations,
      signatureBlobs,
      watermark,
      maxWidth: BATCH_RENDER.maxWidth,
      quality: BATCH_RENDER.quality
    });
    const swap = p.rotation === 90 || p.rotation === 270;
    inputs.push({
      blob: res.blob,
      width: res.width > 0 ? res.width : swap ? p.processedHeight : p.processedWidth,
      height: res.height > 0 ? res.height : swap ? p.processedWidth : p.processedHeight,
      ocr: p.ocrWords.length > 0
        ? { words: rotateWordBoxes(p.ocrWords, p.rotation, p.processedWidth, p.processedHeight) }
        : null
    });
  }

  const pdf = await assemblePdf({
    pages: inputs,
    preset: 'auto',
    marginMm: 10,
    compression: 'balanced',
    textLayer: true,
    title: doc.title || 'Documento'
  });
  return new Blob([pdf.bytes], { type: 'application/pdf' });
}

/**
 * Une los PDFs exportables de los documentos seleccionados en un único PDF
 * vectorial listo para descargar. `onProgress` informa de cuántos documentos
 * se han generado ya (para el indicador de la barra de selección).
 */
export async function unionSelectedDocsPdf(
  docIds: string[],
  onProgress?: (done: number, total: number) => void
): Promise<{ blob: Blob; pageCount: number; sizeBytes: number }> {
  if (docIds.length < 2) throw new Error('Selecciona al menos 2 documentos para unir');
  const blobs: Blob[] = [];
  for (let i = 0; i < docIds.length; i++) {
    blobs.push(await buildDocPdf(docIds[i]));
    onProgress?.(i + 1, docIds.length);
  }
  return mergePdfBlobs(blobs, 'Documentos unidos');
}

/** Copia profunda del registro de página apuntando al nuevo documento. */
function clonePageRecord(page: DocPage, newDocId: string, index: number): DocPage {
  return {
    id: uid(),
    docId: newDocId,
    index,
    status: page.status,
    createdAt: Date.now(),
    originalBlob: page.originalBlob,
    originalWidth: page.originalWidth,
    originalHeight: page.originalHeight,
    corners: page.corners ? (structuredClone(page.corners) as Corners) : null,
    processedBlob: page.processedBlob,
    processedWidth: page.processedWidth,
    processedHeight: page.processedHeight,
    filterId: page.filterId,
    adjustments: { ...page.adjustments },
    rotation: page.rotation,
    annotations: structuredClone(page.annotations),
    ocrText: page.ocrText,
    ocrWords: page.ocrWords.map((w) => ({ ...w })),
    ocrLang: page.ocrLang,
    ocrConfidence: page.ocrConfidence,
    thumbBlob: page.thumbBlob
  };
}

/**
 * Crea un documento nuevo que contiene TODAS las páginas de los documentos
 * seleccionados: primero las páginas de cada documento en su índice interno,
 * y los documentos en el orden en que fueron seleccionados.
 */
export async function combineDocsIntoOne(
  docIds: string[],
  folderId: string | null,
  onProgress?: (done: number, total: number) => void
): Promise<Doc> {
  if (docIds.length < 2) throw new Error('Selecciona al menos 2 documentos para combinar');

  const fecha = new Date().toLocaleDateString('es-ES', {
    day: 'numeric',
    month: 'short',
    year: 'numeric'
  });
  const doc = await createDoc(`Combinado · ${fecha}`, folderId);

  let index = 0;
  for (let i = 0; i < docIds.length; i++) {
    const pages = await getPages(docIds[i]); // ordenadas por índice
    for (const p of pages) {
      await db.pages.add(clonePageRecord(p, doc.id, index));
      index++;
    }
    onProgress?.(i + 1, docIds.length);
  }

  if (index === 0) {
    await db.docs.delete(doc.id);
    throw new Error('Los documentos seleccionados no contienen páginas');
  }

  const cover = await db.pages.where('[docId+index]').equals([doc.id, 0]).first();
  await updateDoc(doc.id, { pageCount: index, coverPageId: cover?.id ?? null });
  const created = await getDoc(doc.id);
  return created ?? doc;
}
