/* Cliente del motor de filtros/renderizado con fallback automático en proceso (nunca se cuelga en WebView). */
import { createWorkerClient, type WorkerClient } from './rpc';
import type { ApplyFilterReq, ApplyFilterRes, RenderPageReq, RenderPageRes, ThumbReq, ThumbRes } from '../types';

let client: WorkerClient | null = null;
let workerBroken = false;

function getClient(): WorkerClient {
  if (!client) {
    client = createWorkerClient(
      () => new Worker(new URL('../workers/filters.worker.ts', import.meta.url), { type: 'module' })
    );
  }
  return client;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('Worker timeout')), ms);
    promise.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); }
    );
  });
}

async function createCanvasBlob(
  bitmap: ImageBitmap,
  w: number,
  h: number,
  quality: number,
  rotateDeg = 0
): Promise<{ blob: Blob; width: number; height: number }> {
  const rot = (((rotateDeg % 360) + 360) % 360);
  const swap = rot === 90 || rot === 270;
  const outW = swap ? h : w;
  const outH = swap ? w : h;
  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2D context unavailable');
  ctx.save();
  if (rot === 90) {
    ctx.translate(outW, 0);
    ctx.rotate(Math.PI / 2);
  } else if (rot === 180) {
    ctx.translate(outW, outH);
    ctx.rotate(Math.PI);
  } else if (rot === 270) {
    ctx.translate(0, outH);
    ctx.rotate(-Math.PI / 2);
  }
  ctx.drawImage(bitmap, 0, 0, w, h);
  ctx.restore();
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), 'image/jpeg', quality);
  });
  return { blob, width: outW, height: outH };
}

export async function makeThumb(req: ThumbReq): Promise<ThumbRes> {
  if (!workerBroken) {
    try {
      return await withTimeout(getClient().call<ThumbRes>('filters.thumb', req), 1800);
    } catch {
      workerBroken = true;
    }
  }
  const bmp = await createImageBitmap(req.blob);
  try {
    const maxDim = Math.max(200, req.maxDim ?? 1200);
    const scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height));
    const w = Math.max(16, Math.round(bmp.width * scale));
    const h = Math.max(16, Math.round(bmp.height * scale));
    return await createCanvasBlob(bmp, w, h, req.quality ?? 0.90);
  } finally {
    bmp.close();
  }
}

export async function applyFilter(req: ApplyFilterReq): Promise<ApplyFilterRes> {
  if (!workerBroken) {
    try {
      return await withTimeout(getClient().call<ApplyFilterRes>('filters.apply', req), 2500);
    } catch {
      workerBroken = true;
    }
  }
  const bmp = await createImageBitmap(req.blob);
  try {
    const maxWidth = req.maxWidth ?? Math.max(bmp.width, bmp.height);
    const scale = Math.min(1, maxWidth / Math.max(bmp.width, bmp.height));
    const w = Math.max(16, Math.round(bmp.width * scale));
    const h = Math.max(16, Math.round(bmp.height * scale));
    return await createCanvasBlob(bmp, w, h, 0.92);
  } finally {
    bmp.close();
  }
}

/* ==================== previews rápidas de filtros (franja re-editable) ==================== */

/**
 * Variante de `applyFilter` pensada para las miniaturas de la franja de
 * filtros: mismo pipeline (worker primero con fallback en proceso, nunca se
 * cuelga) pero con timeout más holgado y `maxWidth` por defecto pequeño, para
 * que regenerar las 5 tarjetas de preview sea inmediato.
 *
 * El llamador debe pasar SIEMPRE la miniatura del ORIGINAL como `blob`: cada
 * filtro se aplica de forma independiente sobre esa fuente (nunca encadenado
 * sobre otra preview) → reaplicar desde el original sin pérdida acumulada.
 */
export async function applyFilterPreview(req: ApplyFilterReq, timeoutMs = 8000): Promise<ApplyFilterRes> {
  const payload: ApplyFilterReq = { ...req, maxWidth: req.maxWidth ?? 320 };
  if (!workerBroken) {
    try {
      return await withTimeout(getClient().call<ApplyFilterRes>('filters.apply', payload), timeoutMs);
    } catch {
      workerBroken = true;
    }
  }
  const bmp = await createImageBitmap(payload.blob);
  try {
    const maxWidth = payload.maxWidth ?? Math.max(bmp.width, bmp.height);
    const scale = Math.min(1, maxWidth / Math.max(bmp.width, bmp.height));
    const w = Math.max(16, Math.round(bmp.width * scale));
    const h = Math.max(16, Math.round(bmp.height * scale));
    return await createCanvasBlob(bmp, w, h, 0.85);
  } finally {
    bmp.close();
  }
}

export async function renderPage(req: RenderPageReq): Promise<RenderPageRes> {
  if (!workerBroken) {
    try {
      return await withTimeout(getClient().call<RenderPageRes>('filters.render', req), 3000);
    } catch {
      workerBroken = true;
    }
  }
  const bmp = await createImageBitmap(req.blob);
  try {
    const maxWidth = req.maxWidth ?? Math.max(bmp.width, bmp.height);
    const scale = Math.min(1, maxWidth / Math.max(bmp.width, bmp.height));
    const w = Math.max(16, Math.round(bmp.width * scale));
    const h = Math.max(16, Math.round(bmp.height * scale));
    return await createCanvasBlob(bmp, w, h, req.quality ?? 0.94, req.rotation ?? 0);
  } finally {
    bmp.close();
  }
}
