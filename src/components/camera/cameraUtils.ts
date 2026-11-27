/* Utilidades de captura para la pantalla de cámara.
 * captureFrame: saca el fotograma a la RESOLUCIÓN NATIVA DEL TRACK (vía
 *   ImageCapture.grabFrame cuando existe; si no, dibuja el <video> escalado a
 *   los píxeles que declara track.getSettings()). Nunca se queda en el tamaño
 *   del preview si el track entrega más resolución.
 * processShot: limita el lado mayor a 3200 px, JPEG calidad 0.95 (usa downscaleBlob de src/lib/imageUtils.ts).
 * composeVertical: compone las caras del DNI en UNA página A4 vertical (proporción 1:√2):
 *   fondo blanco, márgenes, cada cara ajustada a su celda y centrada.
 * Todas las operaciones usan OffscreenCanvas cuando está disponible.
 */
import { downscaleBlob } from '../../lib/imageUtils';
import { addRawPage, createDoc } from '../../lib/db';

type CanvasLike = HTMLCanvasElement | OffscreenCanvas;

/** Codifica un canvas (HTML u Offscreen) a Blob. */
export async function canvasToBlob(
  canvas: CanvasLike,
  type = 'image/jpeg',
  quality = 0.95
): Promise<Blob> {
  if ('convertToBlob' in canvas) {
    return (canvas as OffscreenCanvas).convertToBlob({ type, quality });
  }
  return new Promise<Blob>((resolve, reject) => {
    (canvas as HTMLCanvasElement).toBlob(
      (b) => (b ? resolve(b) : reject(new Error('toBlob falló'))),
      type,
      quality
    );
  });
}

/** Vista mínima de ImageCapture (no todos los navegadores la exponen en window). */
interface ImageCaptureLike {
  grabFrame(): Promise<ImageBitmap>;
}

/** Devuelve el track de vídeo activo de un <video> (o el que se le pase). */
function resolveTrack(video: HTMLVideoElement, track?: MediaStreamTrack | null): MediaStreamTrack | null {
  if (track) return track;
  const src = video.srcObject as MediaStream | null;
  if (src && typeof src.getVideoTracks === 'function') {
    return src.getVideoTracks()[0] ?? null;
  }
  return null;
}

/**
 * Fotograma del vídeo a RESOLUCIÓN NATIVA DEL TRACK → Blob JPEG.
 * 1) ImageCapture.grabFrame() (frame real del track, no del preview).
 * 2) Fallback: canvas con las dimensiones declaradas por track.getSettings()
 *    (o videoWidth/videoHeight si no las informa) dibujando el vídeo escalado.
 */
export async function captureFrame(video: HTMLVideoElement, track?: MediaStreamTrack | null): Promise<Blob> {
  if (!video.videoWidth || !video.videoHeight) {
    throw new Error('El vídeo aún no tiene fotogramas disponibles');
  }
  const activeTrack = resolveTrack(video, track);

  // 1) Ruta nativa: ImageCapture lee el frame directamente del track.
  const IC = (window as unknown as { ImageCapture?: new (t: MediaStreamTrack) => ImageCaptureLike })
    .ImageCapture;
  if (activeTrack && IC) {
    try {
      const grabber = new IC(activeTrack);
      const bmp = await grabber.grabFrame();
      if (bmp && bmp.width > 0 && bmp.height > 0) {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = bmp.width; // resolución nativa del track
          canvas.height = bmp.height;
          const ctx = canvas.getContext('2d');
          if (!ctx) throw new Error('Canvas 2D no disponible');
          ctx.drawImage(bmp, 0, 0);
          return await canvasToBlob(canvas);
        } finally {
          bmp.close();
        }
      }
    } catch (err) {
      console.warn('[camera] ImageCapture.grabFrame falló; fallback a canvas del track:', err);
    }
  }

  // 2) Fallback: resolución declarada por el track (nativa), no la del preview.
  const settings = activeTrack?.getSettings?.() ?? {};
  const w = settings.width ?? video.videoWidth;
  const h = settings.height ?? video.videoHeight;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D no disponible');
  // Si el preview es menor que el track, drawImage escala al tamaño nativo.
  ctx.drawImage(video, 0, 0, w, h);
  return canvasToBlob(canvas);
}

export interface Shot {
  blob: Blob;
  width: number;
  height: number;
}

/** Normaliza una captura: lado mayor ≤ 3200 px, JPEG 0.95. */
export async function processShot(blob: Blob): Promise<Shot> {
  const out = await downscaleBlob(blob, 3200, 'image/jpeg', 0.95);
  return { blob: out.blob, width: out.width, height: out.height };
}

/**
 * Compone N imágenes (modo DNI: frente + reverso) en UNA página A4 vertical
 * (proporción 1:√2, ~150 dpi): fondo blanco, márgenes y cada imagen ajustada
 * a su celda conservando el aspecto y centrada horizontalmente.
 */
export async function composeVertical(blobs: Blob[]): Promise<Blob> {
  if (blobs.length === 0) throw new Error('composeVertical: sin imágenes');
  const bitmaps = await Promise.all(blobs.map((b) => createImageBitmap(b)));
  try {
    // Página A4 vertical (~200 dpi): ancho base 1654 px, alto = ancho × √2.
    const pageW = 1654;
    const pageH = Math.round(pageW * Math.SQRT2);
    const margin = Math.round(pageW * 0.05);
    const gap = blobs.length > 1 ? Math.round(pageW * 0.03) : 0;
    const usableW = pageW - margin * 2;
    const usableH = pageH - margin * 2 - gap * (blobs.length - 1);
    const cellH = Math.max(1, Math.floor(usableH / blobs.length));

    const canvas: CanvasLike =
      typeof OffscreenCanvas !== 'undefined'
        ? new OffscreenCanvas(pageW, pageH)
        : (() => {
            const c = document.createElement('canvas');
            c.width = pageW;
            c.height = pageH;
            return c;
          })();
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D no disponible');

    // Fondo blanco de página (las fotos del DNI van centradas encima).
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, pageW, pageH);

    let y = margin;
    for (const bmp of bitmaps) {
      // Escala conservando el aspecto para encajar en la celda (usableW × cellH)
      // y centra la cara dentro de su celda (horizontal y vertical): así las dos
      // caras del DNI quedan centradas en la hoja A4, sin quedar "pegadas arriba"
      // con hueco abajo ni descuadradas respecto al borde externo.
      const scale = Math.min(usableW / bmp.width, cellH / bmp.height);
      const w = Math.max(1, Math.round(bmp.width * scale));
      const h = Math.max(1, Math.round(bmp.height * scale));
      const x = Math.round((pageW - w) / 2);
      const cy = y + Math.max(0, Math.round((cellH - h) / 2));
      ctx.drawImage(bmp, x, cy, w, h);
      y += cellH + gap;
    }
    return await canvasToBlob(canvas);
  } finally {
    for (const bmp of bitmaps) bmp.close();
  }
}

export { addRawPage, createDoc };
