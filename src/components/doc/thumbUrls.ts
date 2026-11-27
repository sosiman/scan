/* URLs de miniaturas de página con caché de sesión y liberación determinista.
 * Prioridad: thumbBlob → processedBlob → original reducido en el Web Worker de
 * filtros (filters.thumb); solo si el worker falla se degrada a main thread.
 *
 * Ciclo de vida: cada object URL se crea con URL.createObjectURL y se libera con
 * URL.revokeObjectURL cuando el ÚLTIMO componente que la usa se desmonta o cuando
 * cambia el contenido de la página (nueva key). Las entradas sin consumidores se
 * barren por evicción FIFO (nunca se revoca una URL que esté en uso).
 */
import { useEffect, useState } from 'react';
import type { DocPage } from '../../types';
import { makeThumb } from '../../lib/filtersClient';
import { downscaleBlob } from '../../lib/imageUtils';

interface Entry {
  key: string;
  url: string;
  /** componentes que están usando ahora mismo esta URL */
  refs: number;
}

/** Caché de sesión: pageId → { clave de contenido, objectURL, consumidores }. */
const cache = new Map<string, Entry>();
/** Reducciones en curso para no lanzar trabajo duplicado por página. */
const inflight = new Map<string, Promise<Blob | null>>();
const MAX_ENTRIES = 400;
/** Miniatura grande y con poca compresión: la tarjeta se ve nítida en retina. */
const THUMB_MAX_DIM = 1200;
const THUMB_QUALITY = 0.92;

/** Clave de contenido: si cambia (nueva thumb/procesada/original), se regenera la URL. */
function sourceKey(page: DocPage): string {
  const th = page.thumbBlob ? String(page.thumbBlob.size) : '-';
  const pr = page.processedBlob ? String(page.processedBlob.size) : '-';
  return `${th}|${pr}|${page.originalBlob.size}`;
}

/** URL ya calculada para el contenido actual de la página (o null). */
export function peekThumbUrl(page: DocPage): string | null {
  const entry = cache.get(page.id);
  return entry && entry.key === sourceKey(page) ? entry.url : null;
}

/** Inserta una URL nueva (revocando la anterior de esa página) y barre sin consumidores. */
function store(pageId: string, key: string, blob: Blob): string {
  const prev = cache.get(pageId);
  const url = URL.createObjectURL(blob);
  if (prev && prev.url !== url) URL.revokeObjectURL(prev.url);
  // Los consumidores activos se conservan aunque cambie el contenido.
  cache.set(pageId, { key, url, refs: prev?.refs ?? 0 });
  evict();
  return url;
}

/** Evicción FIFO solo de entradas sin consumidores (refs === 0). */
function evict(): void {
  while (cache.size > MAX_ENTRIES) {
    let evicted = false;
    for (const [id, entry] of cache) {
      if (entry.refs === 0) {
        URL.revokeObjectURL(entry.url);
        cache.delete(id);
        evicted = true;
        break;
      }
    }
    if (!evicted) break; // todas en uso: no se revoca nada a la fuerza
  }
}

/**
 * Libera una URL concreta de una página: decrementa su contador de consumidores
 * y, al llegar a 0, la revoca y la saca de la caché. Si la URL ya no es la vigente
 * (contenido cambiado mientras se calculaba), no hace nada.
 */
function releaseUrl(pageId: string, url: string): void {
  const entry = cache.get(pageId);
  if (!entry || entry.url !== url) return;
  entry.refs = Math.max(0, entry.refs - 1);
  if (entry.refs === 0) {
    URL.revokeObjectURL(entry.url);
    cache.delete(pageId);
  }
}

/** Devuelve (calculando si hace falta) la URL de miniatura de una página. */
export async function ensureThumbUrl(page: DocPage): Promise<string | null> {
  const key = sourceKey(page);
  const cached = peekThumbUrl(page);
  if (cached) return cached;

  const direct = page.thumbBlob ?? page.processedBlob;
  if (direct) return store(page.id, key, direct);

  // Sin thumbBlob ni processedBlob: reducir el original en el worker.
  let pending = inflight.get(page.id);
  if (!pending) {
    pending = reduceOriginal(page.originalBlob);
    inflight.set(page.id, pending);
    void pending.finally(() => {
      inflight.delete(page.id);
    });
  }
  const reduced = await pending;
  const blob = reduced && reduced.size > 0 ? reduced : page.originalBlob;
  return store(page.id, key, blob);
}

async function reduceOriginal(blob: Blob): Promise<Blob | null> {
  try {
    const res = await makeThumb({ blob, maxDim: THUMB_MAX_DIM, quality: THUMB_QUALITY });
    if (res.width > 0 && res.height > 0 && res.blob && res.blob.size > 0) return res.blob;
  } catch {
    /* worker no disponible: fallback abajo */
  }
  return downscaleOnMainThread(blob);
}

async function downscaleOnMainThread(blob: Blob): Promise<Blob | null> {
  try {
    const out = await downscaleBlob(blob, THUMB_MAX_DIM, 'image/jpeg', THUMB_QUALITY);
    return out.blob;
  } catch {
    return canvasFallback(blob);
  }
}

/** Último recurso (navegadores sin OffscreenCanvas 2D): <img> + <canvas>. */
function canvasFallback(blob: Blob): Promise<Blob | null> {
  return new Promise((resolve) => {
    const img = new Image();
    const objectUrl = URL.createObjectURL(blob);
    img.onload = () => {
      try {
        const scale = Math.min(1, THUMB_MAX_DIM / Math.max(img.naturalWidth, img.naturalHeight));
        const w = Math.max(1, Math.round(img.naturalWidth * scale));
        const h = Math.max(1, Math.round(img.naturalHeight * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          URL.revokeObjectURL(objectUrl);
          resolve(null);
          return;
        }
        ctx.drawImage(img, 0, 0, w, h);
        canvas.toBlob(
          (out) => {
            URL.revokeObjectURL(objectUrl);
            resolve(out);
          },
          'image/jpeg',
          THUMB_QUALITY
        );
      } catch {
        URL.revokeObjectURL(objectUrl);
        resolve(null);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(null);
    };
    img.src = objectUrl;
  });
}

/**
 * Hook: URL de miniatura lista para <img>, o null mientras se calcula.
 * Al desmontar (o al cambiar el contenido de la página) se libera la URL que este
 * componente adoptó: cuando el último consumidor suelta la página, se hace
 * URL.revokeObjectURL y se elimina de la caché.
 */
export function useThumbUrl(page: DocPage): string | null {
  const [url, setUrl] = useState<string | null>(() => peekThumbUrl(page));
  const key = sourceKey(page);

  useEffect(() => {
    let alive = true;
    let adopted: string | null = null;

    const existing = cache.get(page.id);
    if (existing && existing.key === key) {
      // Ya está calculada: la adoptamos sumando un consumidor.
      existing.refs += 1;
      adopted = existing.url;
      setUrl(adopted);
    } else {
      setUrl(null);
      void ensureThumbUrl(page)
        .then((u) => {
          if (!u || !alive) return;
          const entry = cache.get(page.id);
          if (entry && entry.key === key && entry.url === u) {
            entry.refs += 1;
            adopted = u;
            setUrl(u);
          }
          // Si !alive no liberamos aquí: una entrada sin consumidores se barre por
          // evicción, y así nunca se revoca una URL que otro consumidor acaba de adoptar.
        })
        .catch(() => undefined);
    }

    return () => {
      alive = false;
      if (adopted) releaseUrl(page.id, adopted);
    };
    // `page.id` + `key` (huella de los blobs) determinan la miniatura; la identidad
    // del objeto page cambia en cada emisión de useLiveQuery y no debe relanzar el efecto.
  }, [page.id, key]);

  return url;
}

/** Libera TODAS las miniaturas en caché (revoca cada object URL). Útil al salir del documento. */
export function releaseAllThumbUrls(): void {
  for (const entry of cache.values()) URL.revokeObjectURL(entry.url);
  cache.clear();
}
