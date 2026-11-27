/*
 * Motor de detección de documento + corrección de perspectiva (warp), 100% client-side.
 *
 * Pipeline de detección (detectCorners):
 *   1. La captura se reduce a una copia de análisis de como mucho ANALYSIS_MAX_SIDE (420 px)
 *      en el lado mayor; los bordes se localizan ahí con precisión sobrada y rápido.
 *   2. Se prueban estrategias en orden y se elige el mejor polígono por área + confianza:
 *      a) detector direccional de 4 bordes por salto local (inmune a sombras parciales),
 *      b) umbral adaptativo + Otsu + Canny con contornos de OpenCV.js (@techstark/opencv-js,
 *         import dinámico del paquete bundleado; solo si está disponible),
 *      c) respaldo 100% JS: máscara de Otsu + componente conexa + envolvente convexa +
 *         simplificación Douglas-Peucker (si OpenCV no está disponible o no encuentra nada).
 *   3. Se devuelven 4 esquinas ordenadas tl,tr,br,bl en píxeles de la imagen ORIGINAL
 *      y un confidence 0..1.
 *
 * warpPerspective aplica un warp de perspectiva REAL (homografía 3x3; con OpenCV si está
 * disponible o muestreo bilineal manual) que mantiene la relación de aspecto real del
 * documento (media de los lados opuestos del quads), no un mero recorte al bounding box.
 *
 * Procesado pesado en Web Worker: las funciones exportadas delegan en
 * src/workers/detect.worker.ts cuando se llaman desde el hilo principal y caen a
 * ejecución en proceso si el worker falla o tarda demasiado (la app nunca se cuelga).
 */
import type { Corners, DetectCornersReq, DetectCornersRes, Pt, WarpReq, WarpRes } from '../types';
import { getPage, touchDoc, updatePage } from './db';
import { createWorkerClient, type WorkerClient } from './rpc';

const ANALYSIS_MAX_SIDE = 420; // lado mayor de la copia de análisis (rango pedido 320-480)
const WARP_MAX_DEFAULT = 2600; // lado mayor de la salida del warp por defecto
const WARP_SOURCE_OVERSAMPLE = 1.6; // sobre-muestreo de la fuente para calidad del warp
const JPEG_QUALITY = 0.95;
const DETECT_WORKER_TIMEOUT_MS = 10000;
const WARP_WORKER_TIMEOUT_MS = 20000;
const WORKER_MAX_FAILURES = 2;

/* ==================== contexto y delegación al Web Worker ==================== */

// En un worker no hay window/document (en el hilo principal sí).
const IS_WORKER =
  typeof self !== 'undefined' &&
  typeof (self as unknown as { window?: unknown }).window === 'undefined' &&
  typeof (self as unknown as { document?: unknown }).document === 'undefined';

let workerClient: WorkerClient | null = null;
let workerFailures = 0;

function getDetectWorker(): WorkerClient | null {
  if (IS_WORKER) return null; // dentro del worker se ejecuta en proceso (sin recursión)
  if (workerClient) return workerClient;
  if (workerFailures >= WORKER_MAX_FAILURES) return null;
  try {
    workerClient = createWorkerClient(
      () => new Worker(new URL('../workers/detect.worker.ts', import.meta.url), { type: 'module' })
    );
  } catch {
    workerClient = null;
    workerFailures = WORKER_MAX_FAILURES;
  }
  return workerClient;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('detect worker timeout')), ms);
    promise.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); }
    );
  });
}

/** Llama al worker de detección; si falla/timeout, ejecuta en proceso (fallback seguro). */
function callDetectWorker<T>(method: string, payload: unknown, timeoutMs: number, local: () => Promise<T>): Promise<T> {
  const client = getDetectWorker();
  if (!client) return local();
  return withTimeout(client.call<T>(method, payload), timeoutMs).catch(() => {
    workerFailures++;
    if (workerFailures >= WORKER_MAX_FAILURES && workerClient) {
      workerClient.terminate();
      workerClient = null;
    }
    return local();
  });
}

/** Precalienta el worker (hilo principal) u OpenCV (dentro del worker). */
export function prewarmDetection(): void {
  if (IS_WORKER) {
    void loadOpenCV();
  } else {
    try {
      getDetectWorker();
    } catch {
      /* sin worker disponible: se usará el fallback en proceso */
    }
  }
}

// En el hilo principal arranca el worker en cuanto se importa este módulo (la cámara lo usa enseguida).
if (!IS_WORKER) prewarmDetection();

/* ==================== carga perezosa de OpenCV.js ==================== */

/** Runtime mínimo de OpenCV que usamos (tipado local para no depender de los .d.ts generados). */
interface CvRuntime {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [key: string]: any;
}

let cvPromise: Promise<CvRuntime | null> | null = null;

/**
 * URL del build UMD de OpenCV emitido como asset propio por Vite (100% offline, sin CDN).
 * `new URL(..., import.meta.url)` emite el archivo SIN code-splitting (vale para el worker
 * con worker.format 'iife'); a runtime se carga con import() dinámico de string (vite-ignore).
 */
const OPENCV_ASSET_URL = new URL('../../node_modules/@techstark/opencv-js/dist/opencv.js', import.meta.url).href;

function isCvRuntime(cv: unknown): cv is CvRuntime {
  return (
    !!cv &&
    typeof (cv as CvRuntime).Mat === 'function' &&
    typeof (cv as CvRuntime).findContours === 'function' &&
    typeof (cv as CvRuntime).warpPerspective === 'function'
  );
}

/**
 * Carga OpenCV.js una sola vez. El dist trae aplicado el parche `globalThis`, así que al
 * ejecutarse el UMD como módulo deja el runtime (thenable de Emscripten) en `globalThis.cv`;
 * se resuelve con await y listo. Devuelve null si no se puede cargar (entonces operan las
 * estrategias 100% JS: direccional + Otsu/envolvente).
 */
async function loadOpenCV(): Promise<CvRuntime | null> {
  if (!cvPromise) {
    cvPromise = (async () => {
      // ¿Ya cargado en globalThis (p. ej. precargado por otro módulo)?
      try {
        const g = (globalThis as unknown as { cv?: unknown }).cv;
        if (g) {
          const cv = (await g) as CvRuntime;
          if (isCvRuntime(cv)) return cv;
        }
      } catch {
        /* se intenta la carga del asset */
      }
      try {
        await import(/* @vite-ignore */ OPENCV_ASSET_URL);
        const cv = (await (globalThis as unknown as { cv?: unknown }).cv) as CvRuntime;
        if (isCvRuntime(cv)) return cv;
      } catch {
        /* sin OpenCV: valen las estrategias JS */
      }
      return null;
    })();
  }
  return cvPromise;
}

/* ==================== utilidades de lienzo ==================== */

function createCanvas2D(w: number, h: number): {
  canvas: OffscreenCanvas | HTMLCanvasElement;
  ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
} {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (ctx) return { canvas, ctx };
  }
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Contexto 2D no disponible');
  return { canvas, ctx };
}

async function canvasToBlob(
  canvas: OffscreenCanvas | HTMLCanvasElement,
  type: string,
  quality: number
): Promise<Blob> {
  if ('convertToBlob' in canvas && typeof canvas.convertToBlob === 'function') {
    return canvas.convertToBlob({ type, quality });
  }
  return new Promise<Blob>((resolve, reject) => {
    (canvas as HTMLCanvasElement).toBlob(
      (b) => (b ? resolve(b) : reject(new Error('toBlob falló'))),
      type,
      quality
    );
  });
}

/* ==================== geometría ==================== */

function dist(a: Pt, b: Pt): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function clampCoord(v: number, max: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.min(max, Math.max(0, v));
}

function cross(o: Pt, a: Pt, b: Pt): number {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}

/** Ordena 4 puntos de un quads convexo como tl,tr,br,bl (coordenadas de pantalla, y hacia abajo). */
function orderQuad(pts: [Pt, Pt, Pt, Pt] | Pt[]): Corners {
  const cx = (pts[0]!.x + pts[1]!.x + pts[2]!.x + pts[3]!.x) / 4;
  const cy = (pts[0]!.y + pts[1]!.y + pts[2]!.y + pts[3]!.y) / 4;
  // ángulo creciente alrededor del centroide = recorrido horario en pantalla: tl,tr,br,bl
  const sorted = [...pts].sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
  let start = 0;
  let best = Infinity;
  for (let i = 0; i < 4; i++) {
    const s = sorted[i]!.x + sorted[i]!.y;
    if (s < best) {
      best = s;
      start = i;
    }
  }
  return [
    sorted[start]!,
    sorted[(start + 1) % 4]!,
    sorted[(start + 2) % 4]!,
    sorted[(start + 3) % 4]!
  ] as Corners;
}

function clampQuad(c: Corners, w: number, h: number): Corners {
  return [
    { x: clampCoord(c[0]!.x, w - 1), y: clampCoord(c[0]!.y, h - 1) },
    { x: clampCoord(c[1]!.x, w - 1), y: clampCoord(c[1]!.y, h - 1) },
    { x: clampCoord(c[2]!.x, w - 1), y: clampCoord(c[2]!.y, h - 1) },
    { x: clampCoord(c[3]!.x, w - 1), y: clampCoord(c[3]!.y, h - 1) }
  ];
}

function quadAreaPx(c: Corners): number {
  let s = 0;
  for (let i = 0; i < 4; i++) {
    const a = c[i]!;
    const b = c[(i + 1) % 4]!;
    s += a.x * b.y - b.x * a.y;
  }
  return Math.abs(s) * 0.5;
}

function isConvexQuad(c: Corners): boolean {
  const s = Math.sign(cross(c[0]!, c[1]!, c[2]!)) || 1;
  for (let i = 0; i < 4; i++) {
    const cr = cross(c[i]!, c[(i + 1) % 4]!, c[(i + 2) % 4]!);
    if (cr === 0 || Math.sign(cr) !== s) return false;
  }
  return true;
}

function quadAnglesDeg(c: Corners): number[] {
  const ang: number[] = [];
  for (let i = 0; i < 4; i++) {
    const p = c[(i + 3) % 4]!;
    const q = c[i]!;
    const r = c[(i + 1) % 4]!;
    const v1x = p.x - q.x;
    const v1y = p.y - q.y;
    const v2x = r.x - q.x;
    const v2y = r.y - q.y;
    const m1 = Math.hypot(v1x, v1y);
    const m2 = Math.hypot(v2x, v2y);
    if (m1 < 1e-6 || m2 < 1e-6) {
      ang.push(0);
      continue;
    }
    const dot = v1x * v2x + v1y * v2y;
    ang.push((Math.acos(Math.min(1, Math.max(-1, dot / (m1 * m2)))) * 180) / Math.PI);
  }
  return ang;
}

/**
 * Cuenta cuántos lados del cuadrilátero van pegados al borde del encuadre (<= margin px).
 * Un rectángulo que abraza 2+ bordes del frame suele ser el propio encuadre/fondo, no un documento.
 */
function countBorderHuggingEdges(c: Corners, w: number, h: number, margin = 4): number {
  const onBorder = (p: Pt): { l: boolean; r: boolean; t: boolean; b: boolean } => ({
    l: p.x <= margin,
    r: p.x >= w - 1 - margin,
    t: p.y <= margin,
    b: p.y >= h - 1 - margin
  });
  let count = 0;
  for (let i = 0; i < 4; i++) {
    const a = onBorder(c[i]!);
    const b = onBorder(c[(i + 1) % 4]!);
    if ((a.l && b.l) || (a.r && b.r) || (a.t && b.t) || (a.b && b.b)) count++;
  }
  return count;
}

/**
 * Contraste papel-vs-fondo: el papel blanco/neutro tiene luminancia alta y baja
 * calidez/croma respecto al suelo o mesa. Devuelve la diferencia media (interior - exterior).
 */
function measurePaperContrast(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  c: Corners
): number {
  const paperVal = (x: number, y: number): number => {
    const ix = Math.min(w - 1, Math.max(0, Math.round(x)));
    const iy = Math.min(h - 1, Math.max(0, Math.round(y)));
    const p = (iy * w + ix) * 4;
    const r = rgba[p]!;
    const g = rgba[p + 1]!;
    const b = rgba[p + 2]!;
    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    const warm = Math.max(0, r - b);
    const chroma = Math.abs(r - g) + Math.abs(g - b);
    return luma - 0.65 * warm - 0.2 * chroma;
  };
  const cx = (c[0]!.x + c[1]!.x + c[2]!.x + c[3]!.x) * 0.25;
  const cy = (c[0]!.y + c[1]!.y + c[2]!.y + c[3]!.y) * 0.25;
  let inSum = 0;
  let inN = 0;
  let outSum = 0;
  let outN = 0;
  // Muestrear interior (a 35% y 70% del centro hacia cada esquina/lado)
  for (let i = 0; i < 4; i++) {
    const a = c[i]!;
    const b = c[(i + 1) % 4]!;
    const mx = (a.x + b.x) * 0.5;
    const my = (a.y + b.y) * 0.5;
    for (const f of [0.35, 0.72]) {
      inSum += paperVal(cx + (a.x - cx) * f, cy + (a.y - cy) * f);
      inSum += paperVal(cx + (mx - cx) * f, cy + (my - cy) * f);
      inN += 2;
    }
    // Muestrear justo fuera de cada borde (si queda dentro de la imagen)
    for (const t of [0.25, 0.5, 0.75]) {
      const ex = a.x + (b.x - a.x) * t;
      const ey = a.y + (b.y - a.y) * t;
      const vx = ex - cx;
      const vy = ey - cy;
      const len = Math.hypot(vx, vy) || 1;
      const ox = ex + (vx / len) * Math.max(6, Math.min(w, h) * 0.04);
      const oy = ey + (vy / len) * Math.max(6, Math.min(w, h) * 0.04);
      if (ox >= 1 && ox < w - 1 && oy >= 1 && oy < h - 1) {
        outSum += paperVal(ox, oy);
        outN++;
      }
    }
  }
  inSum += paperVal(cx, cy);
  inN++;
  if (outN === 0) return 0;
  return inSum / inN - outSum / outN;
}

/**
 * Puntuación de un candidato o null si el quad no es válido:
 * convexo, ángulos razonables (40°..140°), área dentro de la imagen, penalización
 * severa por lados pegados al borde del encuadre y bonus por contraste papel-vs-fondo.
 */
function quadScore(
  c: Corners,
  w: number,
  h: number,
  confidence: number,
  maxAreaFrac = 0.94,
  rgba?: Uint8ClampedArray
): number | null {
  const areaFrac = quadAreaPx(c) / (w * h);
  if (areaFrac < 0.1 || areaFrac > maxAreaFrac) return null;
  if (!isConvexQuad(c)) return null;
  const ang = quadAnglesDeg(c);
  for (const a of ang) if (a < 40 || a > 140) return null;
  const minEdge = 0.04 * Math.min(w, h);
  for (let i = 0; i < 4; i++) {
    if (dist(c[i]!, c[(i + 1) % 4]!) < minEdge) return null;
  }
  const hugging = countBorderHuggingEdges(c, w, h, 5);
  if (hugging >= 3 || (hugging >= 2 && areaFrac > 0.85)) return null;
  const borderFactor = hugging === 0 ? 1 : hugging === 1 ? 0.65 : 0.2;
  let contrastFactor = 1;
  if (rgba) {
    const diff = measurePaperContrast(rgba, w, h, c);
    if (diff < -4) return null; // interior más oscuro/cálido que el exterior = falso positivo
    contrastFactor = diff >= 10 ? 1 + Math.min(0.6, diff / 45) : diff >= 2 ? 0.85 : 0.45;
  }
  const areaWeight = 0.35 + 0.65 * Math.min(areaFrac, 0.78);
  return areaWeight * Math.min(1, Math.max(0.05, confidence)) * borderFactor * contrastFactor;
}

function pickBestQuad(
  cands: { corners: Corners; confidence: number }[],
  w: number,
  h: number,
  rgba?: Uint8ClampedArray
): { corners: Corners; confidence: number } | null {
  let best: { corners: Corners; confidence: number } | null = null;
  let bestScore = -1;
  for (const c of cands) {
    const s = quadScore(c.corners, w, h, c.confidence, 0.94, rgba);
    if (s !== null && s > bestScore) {
      bestScore = s;
      best = c;
    }
  }
  return best;
}

function intersectLines(
  x1: number, y1: number, x2: number, y2: number,
  x3: number, y3: number, x4: number, y4: number
): Pt {
  const denom = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4);
  if (Math.abs(denom) < 1e-6) return { x: (x1 + x3) * 0.5, y: (y1 + y3) * 0.5 };
  const px = ((x1 * y2 - y1 * x2) * (x3 - x4) - (x1 - x2) * (x3 * y4 - y3 * x4)) / denom;
  const py = ((x1 * y2 - y1 * x2) * (y3 - y4) - (y1 - y2) * (x3 * y4 - y3 * x4)) / denom;
  return { x: px, y: py };
}

function computeLumaWarm(rgba: Uint8ClampedArray, w: number, h: number): { luma: Float32Array; warm: Float32Array } {
  const n = w * h;
  const luma = new Float32Array(n);
  const warm = new Float32Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const r = rgba[p]!;
    const g = rgba[p + 1]!;
    const b = rgba[p + 2]!;
    luma[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    warm[i] = r - b;
  }
  return { luma, warm };
}

/* ==================== estrategia 1: detector direccional de 4 bordes ==================== */

/**
 * Detector direccional de 4 bordes por salto local (inmune a sombras parciales del móvil
 * sobre el papel). Busca cada borde en su mitad de la imagen permitiendo inclinación, y
 * obtiene las esquinas como intersección de las 4 rectas. Devuelve las esquinas en píxeles
 * de la rejilla de análisis [0..w, 0..h].
 */
export function detectQuadByDirectionalStep(
  luma: Float32Array,
  warm: Float32Array,
  w: number,
  h: number
): { corners: Corners; confidence: number } | null {
  const d = Math.max(4, Math.round(Math.min(w, h) * 0.022));
  const yStart = Math.max(2, Math.floor(h * 0.05));
  const yEnd = Math.min(h - 2, Math.ceil(h * 0.95));
  const xStart = Math.max(2, Math.floor(w * 0.05));
  const xEnd = Math.min(w - 2, Math.ceil(w * 0.95));
  const maxTilt = Math.max(10, Math.round(Math.min(w, h) * 0.12));

  const evalVerticalEdge = (xMin: number, xMax: number, inwardSign: 1 | -1) => {
    let bestScore = -1e9;
    let bestXMid = Math.round((xMin + xMax) * 0.5);
    let bestTilt = 0;
    const spanY = Math.max(1, yEnd - yStart);

    for (let xMid = xMin; xMid <= xMax; xMid++) {
      for (let tilt = -maxTilt; tilt <= maxTilt; tilt += 2) {
        let sum = 0;
        let count = 0;
        for (let y = yStart; y < yEnd; y += 2) {
          const t = (y - yStart) / spanY - 0.5;
          const x = Math.round(xMid + tilt * t);
          if (x - d - 1 < 1 || x + d + 1 >= w - 1) continue;
          let inside = 0;
          let outside = 0;
          for (let k = 1; k <= d; k++) {
            const xi = x + inwardSign * k;
            const xo = x - inwardSign * k;
            const idxI = y * w + xi;
            const idxO = y * w + xo;
            inside += luma[idxI]! - 0.65 * Math.max(0, warm[idxI]!);
            outside += luma[idxO]! - 0.65 * Math.max(0, warm[idxO]!);
          }
          const step = (inside - outside) / d;
          const grad =
            (luma[y * w + (x + inwardSign)]! - 0.5 * Math.max(0, warm[y * w + (x + inwardSign)]!)) -
            (luma[y * w + (x - inwardSign)]! - 0.5 * Math.max(0, warm[y * w + (x - inwardSign)]!));
          sum += step + 1.45 * Math.max(0, grad);
          count++;
        }
        if (count > 10) {
          const avg = sum / count;
          if (avg > bestScore) {
            bestScore = avg;
            bestXMid = xMid;
            bestTilt = tilt;
          }
        }
      }
    }
    return {
      score: bestScore,
      xAtTop: bestXMid - bestTilt * 0.5,
      xAtBottom: bestXMid + bestTilt * 0.5,
      yTop: yStart,
      yBottom: yEnd
    };
  };

  const evalHorizontalEdge = (yMin: number, yMax: number, inwardSign: 1 | -1) => {
    let bestScore = -1e9;
    let bestYMid = Math.round((yMin + yMax) * 0.5);
    let bestTilt = 0;
    const spanX = Math.max(1, xEnd - xStart);

    for (let yMid = yMin; yMid <= yMax; yMid++) {
      for (let tilt = -maxTilt; tilt <= maxTilt; tilt += 2) {
        let sum = 0;
        let count = 0;
        for (let x = xStart; x < xEnd; x += 2) {
          const t = (x - xStart) / spanX - 0.5;
          const y = Math.round(yMid + tilt * t);
          if (y - d - 1 < 1 || y + d + 1 >= h - 1) continue;
          let inside = 0;
          let outside = 0;
          for (let k = 1; k <= d; k++) {
            const yi = y + inwardSign * k;
            const yo = y - inwardSign * k;
            const idxI = yi * w + x;
            const idxO = yo * w + x;
            inside += luma[idxI]! - 0.65 * Math.max(0, warm[idxI]!);
            outside += luma[idxO]! - 0.65 * Math.max(0, warm[idxO]!);
          }
          const step = (inside - outside) / d;
          const grad =
            (luma[(y + inwardSign) * w + x]! - 0.5 * Math.max(0, warm[(y + inwardSign) * w + x]!)) -
            (luma[(y - inwardSign) * w + x]! - 0.5 * Math.max(0, warm[(y - inwardSign) * w + x]!));
          sum += step + 1.45 * Math.max(0, grad);
          count++;
        }
        if (count > 10) {
          const avg = sum / count;
          if (avg > bestScore) {
            bestScore = avg;
            bestYMid = yMid;
            bestTilt = tilt;
          }
        }
      }
    }
    return {
      score: bestScore,
      yAtLeft: bestYMid - bestTilt * 0.5,
      yAtRight: bestYMid + bestTilt * 0.5,
      xLeft: xStart,
      xRight: xEnd
    };
  };

  // Evitar los 4-6 px del borde del frame para no enganchar el marco de la foto.
  const padX = Math.max(d + 4, Math.floor(w * 0.03));
  const padY = Math.max(d + 4, Math.floor(h * 0.03));
  const left = evalVerticalEdge(padX, Math.floor(w * 0.48), 1);
  const right = evalVerticalEdge(Math.ceil(w * 0.52), w - padX, -1);
  const top = evalHorizontalEdge(padY, Math.floor(h * 0.48), 1);
  const bottom = evalHorizontalEdge(Math.ceil(h * 0.52), h - padY, -1);

  const minEdgeScore = Math.min(left.score, right.score, top.score, bottom.score);
  const avgEdgeScore = (left.score + right.score + top.score + bottom.score) * 0.25;
  if (minEdgeScore < 8 || avgEdgeScore < 12) return null;

  const tl = intersectLines(
    left.xAtTop, left.yTop, left.xAtBottom, left.yBottom,
    top.xLeft, top.yAtLeft, top.xRight, top.yAtRight
  );
  const tr = intersectLines(
    right.xAtTop, right.yTop, right.xAtBottom, right.yBottom,
    top.xLeft, top.yAtLeft, top.xRight, top.yAtRight
  );
  const br = intersectLines(
    right.xAtTop, right.yTop, right.xAtBottom, right.yBottom,
    bottom.xLeft, bottom.yAtLeft, bottom.xRight, bottom.yAtRight
  );
  const bl = intersectLines(
    left.xAtTop, left.yTop, left.xAtBottom, left.yBottom,
    bottom.xLeft, bottom.yAtLeft, bottom.xRight, bottom.yAtRight
  );

  const corners = clampQuad(orderQuad([tl, tr, br, bl]), w, h);
  const areaFrac = quadAreaPx(corners) / (w * h);
  if (areaFrac < 0.1 || areaFrac > 0.995) return null;

  const confidence = Math.min(0.98, Math.max(0.5, avgEdgeScore / 40));
  return { corners, confidence };
}

/* ==================== estrategia 2: contornos con OpenCV.js ==================== */

/**
 * Umbral adaptativo + Otsu + Canny → findContours → approxPolyDP (y envolvente convexa)
 * sobre la rejilla de análisis. Devuelve el mejor quads válido (en píxeles de la rejilla)
 * o null si OpenCV no encuentra ningún documento razonable.
 */
function detectQuadWithOpenCV(
  cv: CvRuntime,
  rgba: Uint8ClampedArray,
  w: number,
  h: number
): { corners: Corners; confidence: number } | null {
  const imgArea = w * h;
  const src = new cv.Mat(h, w, cv.CV_8UC4);
  src.data.set(rgba);
  const gray = new cv.Mat();
  cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
  const blur = new cv.Mat();
  cv.GaussianBlur(gray, blur, new cv.Size(5, 5), 0, 0, cv.BORDER_DEFAULT);

  const masks: unknown[] = [];
  const block = Math.max(11, Math.min(51, Math.round(Math.min(w, h) / 9) | 1));
  const m1 = new cv.Mat();
  const m2 = new cv.Mat();
  const m3 = new cv.Mat();
  const m4 = new cv.Mat();
  cv.adaptiveThreshold(blur, m1, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY, block, 10);
  cv.adaptiveThreshold(blur, m2, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY_INV, block, 10);
  cv.threshold(blur, m3, 0, 255, cv.THRESH_BINARY | cv.THRESH_OTSU);
  cv.threshold(blur, m4, 0, 255, cv.THRESH_BINARY_INV | cv.THRESH_OTSU);
  masks.push(m1, m2, m3, m4);
  // Mapa de papel neutro (separa papel blanco de suelos beige/madera incluso con poco contraste)
  const paperMat = new cv.Mat(h, w, cv.CV_8UC1);
  const paperData = paperMat.data as Uint8Array;
  for (let i = 0, p = 0; i < w * h; i++, p += 4) {
    const r = rgba[p]!;
    const g = rgba[p + 1]!;
    const b = rgba[p + 2]!;
    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    const warm = Math.max(0, r - b);
    const chroma = Math.abs(r - g) + Math.abs(g - b);
    const v = luma - 0.85 * warm - 0.35 * chroma;
    paperData[i] = v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
  }
  const paperBlur = new cv.Mat();
  cv.GaussianBlur(paperMat, paperBlur, new cv.Size(5, 5), 0, 0, cv.BORDER_DEFAULT);
  const mPaper = new cv.Mat();
  cv.threshold(paperBlur, mPaper, 0, 255, cv.THRESH_BINARY | cv.THRESH_OTSU);
  const kOpen = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5));
  const mPaperClean = new cv.Mat();
  cv.morphologyEx(mPaper, mPaperClean, cv.MORPH_OPEN, kOpen);
  cv.morphologyEx(mPaperClean, mPaperClean, cv.MORPH_CLOSE, kOpen);
  masks.push(mPaperClean);

  // Canny + dilatación para cerrar bordes débiles
  const edges = new cv.Mat();
  cv.Canny(blur, edges, 50, 140);
  const kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3));
  const dil = new cv.Mat();
  cv.dilate(edges, dil, kernel);
  masks.push(dil);

  const cands: { corners: Corners; confidence: number }[] = [];
  // Un contorno que ocupa casi toda la imagen es el fondo, no el documento: se descarta
  // (si el papel llena de verdad el encuadre, el warp a marco completo es equivalente).
  const CV_MAX_AREA_FRAC = 0.92;

  const pushQuadFromMat = (mat: unknown, contourArea: number): void => {
    const areaFrac = contourArea / imgArea;
    if (areaFrac > CV_MAX_AREA_FRAC) return;
    const peri = cv.arcLength(mat, true);
    for (const epsFrac of [0.01, 0.02, 0.035]) {
      const approx = new cv.Mat();
      cv.approxPolyDP(mat, approx, epsFrac * peri, true);
      if (approx.rows === 4) {
        const dd = approx.data32S as Int32Array;
        const pts: Pt[] = [
          { x: dd[0]!, y: dd[1]! },
          { x: dd[2]!, y: dd[3]! },
          { x: dd[4]!, y: dd[5]! },
          { x: dd[6]!, y: dd[7]! }
        ];
        const quad = clampQuad(orderQuad(pts), w, h);
        cands.push({ corners: quad, confidence: Math.min(0.97, 0.45 + 0.55 * areaFrac) });
      }
      approx.delete();
    }
  };

  for (const mask of masks) {
    const contours = new cv.MatVector();
    const hier = new cv.Mat();
    cv.findContours(mask, contours, hier, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
    const items: { area: number; mat: { delete(): void } }[] = [];
    for (let i = 0; i < contours.size(); i++) {
      const c = contours.get(i);
      const a = cv.contourArea(c);
      if (a >= 0.1 * imgArea && a <= CV_MAX_AREA_FRAC * imgArea) items.push({ area: a, mat: c });
    }
    items.sort((a, b) => b.area - a.area);
    for (const it of items.slice(0, 3)) {
      pushQuadFromMat(it.mat, it.area);
      // envolvente convexa del contorno por si approxPolyDP no da 4 puntos exactos
      const hull = new cv.Mat();
      cv.convexHull(it.mat, hull);
      pushQuadFromMat(hull, it.area);
      hull.delete();
      it.mat.delete();
    }
    contours.delete();
    hier.delete();
  }

  src.delete();
  gray.delete();
  blur.delete();
  paperMat.delete();
  paperBlur.delete();
  mPaper.delete();
  kOpen.delete();
  kernel.delete();
  edges.delete();
  for (const m of masks) (m as { delete(): void }).delete();

  return pickBestQuad(cands, w, h, rgba);
}

/* ==================== estrategia 3: respaldo 100% JS (Otsu + envolvente convexa) ==================== */

function otsuThreshold(luma: Float32Array): number {
  const hist = new Float64Array(256);
  for (let i = 0; i < luma.length; i++) {
    const v = Math.min(255, Math.max(0, Math.round(luma[i]!)));
    hist[v]!++;
  }
  const total = luma.length;
  let sum = 0;
  for (let v = 0; v < 256; v++) sum += v * hist[v]!;
  let sumB = 0;
  let wB = 0;
  let best = 128;
  let bestVar = -1;
  for (let v = 0; v < 256; v++) {
    wB += hist[v]!;
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += v * hist[v]!;
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const varBetween = wB * wF * (mB - mF) * (mB - mF);
    if (varBetween > bestVar) {
      bestVar = varBetween;
      best = v;
    }
  }
  return best;
}

/** Apertura + cierre morfológicos 3x3 (elimina ruido fino y cierra micro-huecos). */
function morphOpenClose3(mask: Uint8Array, w: number, h: number): Uint8Array<ArrayBuffer> {
  const erode = (src: Uint8Array): Uint8Array<ArrayBuffer> => {
    const dst = new Uint8Array(w * h);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        let ok = 1;
        for (let dy = -1; dy <= 1 && ok; dy++) {
          const row = (y + dy) * w;
          for (let dx = -1; dx <= 1; dx++) {
            if (!src[row + x + dx]) {
              ok = 0;
              break;
            }
          }
        }
        dst[y * w + x] = ok;
      }
    }
    return dst;
  };
  const dilate = (src: Uint8Array): Uint8Array<ArrayBuffer> => {
    const dst = new Uint8Array(w * h);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        let any = 0;
        for (let dy = -1; dy <= 1 && !any; dy++) {
          const row = (y + dy) * w;
          for (let dx = -1; dx <= 1; dx++) {
            if (src[row + x + dx]) {
              any = 1;
              break;
            }
          }
        }
        dst[y * w + x] = any;
      }
    }
    return dst;
  };
  return erode(dilate(dilate(erode(mask))));
}

/** Componente conexa más grande ponderada por cercanía al centro. */
function largestCentralComponent(
  mask: Uint8Array,
  w: number,
  h: number
): { comp: Uint8Array; area: number } | null {
  const n = w * h;
  const visited = new Uint8Array(n);
  const queue = new Int32Array(n);
  const cx = w * 0.5;
  const cy = h * 0.5;
  let best: { comp: Uint8Array; area: number } | null = null;
  let bestScore = -1;
  for (let i = 0; i < n; i++) {
    if (!mask[i] || visited[i]) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = i;
    visited[i] = 1;
    let sumX = 0;
    let sumY = 0;
    while (head < tail) {
      const cur = queue[head++]!;
      const y = Math.floor(cur / w);
      const x = cur - y * w;
      sumX += x;
      sumY += y;
      const nb = [cur - 1, cur + 1, cur - w, cur + w];
      for (let k = 0; k < 4; k++) {
        const b = nb[k]!;
        if (b >= 0 && b < n && mask[b] && !visited[b]) {
          visited[b] = 1;
          queue[tail++] = b;
        }
      }
    }
    const area = tail;
    if (area < n * 0.06) continue;
    const meanX = sumX / area;
    const meanY = sumY / area;
    const dc = Math.hypot((meanX - cx) / w, (meanY - cy) / h);
    const score = area * Math.max(0.2, 1.2 - dc * 1.5);
    if (score > bestScore) {
      bestScore = score;
      const comp = new Uint8Array(n);
      for (let k = 0; k < area; k++) comp[queue[k]!] = 1;
      best = { comp, area };
    }
  }
  return best;
}

/** Envolvente convexa (cadena monótona de Andrew). */
function convexHull(pts: Pt[]): Pt[] {
  const p = [...pts].sort((a, b) => a.x - b.x || a.y - b.y);
  if (p.length <= 2) return p;
  const lower: Pt[] = [];
  for (const q of p) {
    while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, q) <= 0) lower.pop();
    lower.push(q);
  }
  const upper: Pt[] = [];
  for (let i = p.length - 1; i >= 0; i--) {
    const q = p[i]!;
    while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, q) <= 0) upper.pop();
    upper.push(q);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

/** Douglas-Peucker sobre polilínea abierta. */
function dpOpen(pts: Pt[], eps: number): Pt[] {
  if (pts.length <= 2) return pts;
  const a = pts[0]!;
  const b = pts[pts.length - 1]!;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy) || 1e-9;
  let maxD = -1;
  let idx = -1;
  for (let i = 1; i < pts.length - 1; i++) {
    const p = pts[i]!;
    const d = Math.abs(dy * p.x - dx * p.y + b.x * a.y - b.y * a.x) / len;
    if (d > maxD) {
      maxD = d;
      idx = i;
    }
  }
  if (maxD <= eps) return [a, b];
  const left = dpOpen(pts.slice(0, idx + 1), eps);
  const right = dpOpen(pts.slice(idx), eps);
  return left.slice(0, -1).concat(right);
}

/** Douglas-Peucker sobre polígono cerrado (se parte por el punto más alejado de pts[0]). */
function simplifyClosedPolyline(pts: Pt[], eps: number): Pt[] {
  if (pts.length <= 4) return pts;
  let far = 1;
  let fd = -1;
  for (let i = 1; i < pts.length; i++) {
    const d = dist(pts[0]!, pts[i]!);
    if (d > fd) {
      fd = d;
      far = i;
    }
  }
  const a = dpOpen(pts.slice(0, far + 1), eps);
  const b = dpOpen(pts.slice(far).concat([pts[0]!]), eps);
  return a.slice(0, -1).concat(b.slice(0, -1));
}

/**
 * Respaldo sin OpenCV: máscara de Otsu (polaridad centro vs. borde) + limpieza
 * morfológica + componente conexa central + envolvente convexa + Douglas-Peucker y
 * elección del mejor cuarteto del polígono simplificado.
 */
function detectQuadContourJS(
  luma: Float32Array,
  w: number,
  h: number
): { corners: Corners; confidence: number } | null {
  const n = w * h;
  let borderSum = 0;
  let borderCount = 0;
  let centerSum = 0;
  let centerCount = 0;
  const mx = Math.max(2, Math.floor(w * 0.05));
  const my = Math.max(2, Math.floor(h * 0.05));
  for (let y = 0; y < h; y++) {
    const isBorderY = y < my || y >= h - my;
    for (let x = 0; x < w; x++) {
      const l = luma[y * w + x]!;
      if (isBorderY || x < mx || x >= w - mx) {
        borderSum += l;
        borderCount++;
      }
      if (x >= w * 0.3 && x < w * 0.7 && y >= h * 0.3 && y < h * 0.7) {
        centerSum += l;
        centerCount++;
      }
    }
  }
  const bg = borderCount > 0 ? borderSum / borderCount : 110;
  const center = centerCount > 0 ? centerSum / centerCount : 190;
  const bright = center >= bg; // ¿el documento es más claro que el fondo?
  const t0 = otsuThreshold(luma);
  const t = bright ? t0 + 2 : t0 - 2;

  let mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    mask[i] = bright ? (luma[i]! > t ? 1 : 0) : (luma[i]! < t ? 1 : 0);
  }
  mask = morphOpenClose3(mask, w, h);

  const comp = largestCentralComponent(mask, w, h);
  if (!comp) return null;
  const areaFracComp = comp.area / n;
  // componente que ocupa casi toda la imagen = fondo, no documento
  if (areaFracComp < 0.08 || areaFracComp > 0.92) return null;

  // píxeles de borde exterior de la componente
  const boundary: Pt[] = [];
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const idx = y * w + x;
      if (!comp.comp[idx]) continue;
      if (!comp.comp[idx - 1] || !comp.comp[idx + 1] || !comp.comp[idx - w] || !comp.comp[idx + w]) {
        boundary.push({ x, y });
      }
    }
  }
  if (boundary.length < 8) return null;

  const hull = convexHull(boundary);
  if (hull.length < 4) return null;
  let peri = 0;
  for (let i = 0; i < hull.length; i++) peri += dist(hull[i]!, hull[(i + 1) % hull.length]!);
  let simp = hull;
  let eps = Math.max(1.5, peri * 0.01);
  for (let it = 0; it < 9 && simp.length > 12; it++) {
    simp = simplifyClosedPolyline(simp, eps);
    eps *= 1.7;
  }
  if (simp.length < 4) return null;

  // mejor cuarteto del polígono simplificado (máx área válida)
  let bestQuad: Corners | null = null;
  let bestArea = -1;
  const m = simp.length;
  for (let a = 0; a < m - 3; a++) {
    for (let b = a + 1; b < m - 2; b++) {
      for (let c = b + 1; c < m - 1; c++) {
        for (let e = c + 1; e < m; e++) {
          const quad = orderQuad([simp[a]!, simp[b]!, simp[c]!, simp[e]!]);
          if (!isConvexQuad(quad)) continue;
          const ang = quadAnglesDeg(quad);
          let ok = true;
          for (const an of ang) {
            if (an < 40 || an > 140) {
              ok = false;
              break;
            }
          }
          if (!ok) continue;
          const area = quadAreaPx(quad);
          if (area > bestArea) {
            bestArea = area;
            bestQuad = quad;
          }
        }
      }
    }
  }
  if (!bestQuad) return null;
  const areaFrac = bestArea / n;
  if (areaFrac < 0.1 || areaFrac > 0.92) return null;
  const corners = clampQuad(bestQuad, w, h);
  const confidence = Math.min(0.92, Math.max(0.45, 0.45 + 0.5 * areaFrac));
  return { corners, confidence };
}

/* ==================== orquestador de estrategias ==================== */

/**
 * Analiza una rejilla RGBA (w×h, lado mayor ≤ ANALYSIS_MAX_SIDE) probando las estrategias
 * en orden (direccional → OpenCV → respaldo JS) y devuelve el mejor polígono por
 * área + confianza, en píxeles de esa rejilla.
 */
export async function detectQuadOnGrid(
  rgba: Uint8ClampedArray,
  w: number,
  h: number
): Promise<{ corners: Corners; confidence: number } | null> {
  const { luma, warm } = computeLumaWarm(rgba, w, h);
  const cands: { corners: Corners; confidence: number }[] = [];

  // 1) detector direccional de 4 bordes
  const dir = detectQuadByDirectionalStep(luma, warm, w, h);
  if (dir) cands.push(dir);

  // 2) contornos con OpenCV.js si está disponible
  const cv = await loadOpenCV();
  if (cv) {
    try {
      const r = detectQuadWithOpenCV(cv, rgba, w, h);
      if (r) cands.push(r);
    } catch (e) {
      console.warn('detección OpenCV falló; continúo con estrategias JS', e);
    }
  }

  let best = pickBestQuad(cands, w, h, rgba);

  // 3) respaldo 100% JS si todavía no hay ningún candidato válido
  if (!best) {
    try {
      const js = detectQuadContourJS(luma, w, h);
      if (js) {
        cands.push(js);
        best = pickBestQuad(cands, w, h, rgba);
      }
    } catch (e) {
      console.warn('contorno JS falló', e);
    }
  }
  return best;
}

/**
 * Compatibilidad hacia atrás: detección síncrona solo con la estrategia direccional
 * (la pipeline completa es detectQuadOnGrid / detectCorners, que además usa OpenCV).
 */
export function detectPaperQuadFast(
  rgba: Uint8ClampedArray,
  w: number,
  h: number
): { corners: Corners; confidence: number } | null {
  const { luma, warm } = computeLumaWarm(rgba, w, h);
  return detectQuadByDirectionalStep(luma, warm, w, h);
}

/* ==================== API exportada: detección ==================== */

async function detectCornersLocal(req: DetectCornersReq): Promise<DetectCornersRes> {
  let bmp: ImageBitmap | null = null;
  try {
    bmp = await createImageBitmap(req.blob);
    const scale = Math.min(1, ANALYSIS_MAX_SIDE / Math.max(bmp.width, bmp.height));
    const w = Math.max(48, Math.round(bmp.width * scale));
    const h = Math.max(48, Math.round(bmp.height * scale));
    const { canvas, ctx } = createCanvas2D(w, h);
    ctx.drawImage(bmp, 0, 0, w, h);
    const imgData = ctx.getImageData(0, 0, w, h);
    const best = await detectQuadOnGrid(imgData.data, w, h);
    if (!best) return { corners: null, confidence: 0 };

    // esquinas de la rejilla de análisis → píxeles de la imagen ORIGINAL
    const invX = bmp.width / w;
    const invY = bmp.height / h;
    const corners: Corners = [
      { x: clampCoord(best.corners[0]!.x * invX, bmp.width), y: clampCoord(best.corners[0]!.y * invY, bmp.height) },
      { x: clampCoord(best.corners[1]!.x * invX, bmp.width), y: clampCoord(best.corners[1]!.y * invY, bmp.height) },
      { x: clampCoord(best.corners[2]!.x * invX, bmp.width), y: clampCoord(best.corners[2]!.y * invY, bmp.height) },
      { x: clampCoord(best.corners[3]!.x * invX, bmp.width), y: clampCoord(best.corners[3]!.y * invY, bmp.height) }
    ];
    return { corners, confidence: Math.min(1, Math.max(0, best.confidence)) };
  } catch {
    return { corners: null, confidence: 0 };
  } finally {
    bmp?.close();
  }
}

/**
 * Detecta las 4 esquinas del documento en píxeles de la imagen original (orden tl,tr,br,bl)
 * con un confidence 0..1. En el hilo principal delega en el worker de detección; si el
 * worker falla, lo hace en proceso. Nunca lanza (devuelve corners: null).
 */
export async function detectCorners(req: DetectCornersReq): Promise<DetectCornersRes> {
  return callDetectWorker('detect.corners', req, DETECT_WORKER_TIMEOUT_MS, () => detectCornersLocal(req));
}

/* ==================== warp de perspectiva real ==================== */

/** Resuelve la homografía H que mapea el rectángulo destino (0..dstW-1, 0..dstH-1) al quads fuente. */
function solveInverseHomography(dstW: number, dstH: number, corners: Corners): Float64Array {
  const [tl, tr, br, bl] = corners;
  const u = [0, dstW - 1, dstW - 1, 0];
  const v = [0, 0, dstH - 1, dstH - 1];
  const x = [tl.x, tr.x, br.x, bl.x];
  const y = [tl.y, tr.y, br.y, bl.y];

  const A: number[][] = [];
  const B: number[] = [];
  for (let i = 0; i < 4; i++) {
    const ui = u[i]!;
    const vi = v[i]!;
    const xi = x[i]!;
    const yi = y[i]!;
    A.push([ui, vi, 1, 0, 0, 0, -ui * xi, -vi * xi]);
    B.push(xi);
    A.push([0, 0, 0, ui, vi, 1, -ui * yi, -vi * yi]);
    B.push(yi);
  }

  const N = 8;
  for (let col = 0; col < N; col++) {
    let pivot = col;
    let maxVal = Math.abs(A[col]![col]!);
    for (let row = col + 1; row < N; row++) {
      const val = Math.abs(A[row]![col]!);
      if (val > maxVal) {
        maxVal = val;
        pivot = row;
      }
    }
    if (pivot !== col) {
      [A[col], A[pivot]] = [A[pivot]!, A[col]!];
      [B[col], B[pivot]] = [B[pivot]!, B[col]!];
    }
    const diag = A[col]![col] || 1e-12;
    for (let row = col + 1; row < N; row++) {
      const f = A[row]![col]! / diag;
      for (let k = col; k < N; k++) A[row]![k]! -= f * A[col]![k]!;
      B[row]! -= f * B[col]!;
    }
  }

  const h = new Float64Array(9);
  for (let row = N - 1; row >= 0; row--) {
    let s = B[row]!;
    for (let k = row + 1; k < N; k++) s -= A[row]![k]! * h[k]!;
    h[row] = s / (A[row]![row] || 1e-12);
  }
  h[8] = 1;
  return h;
}

/** Warp con OpenCV (getPerspectiveTransform + warpPerspective). Devuelve RGBA destino. */
function warpPixelsWithOpenCV(
  cv: CvRuntime,
  rgba: Uint8ClampedArray,
  sw: number,
  sh: number,
  corners: Corners,
  outW: number,
  outH: number
): Uint8ClampedArray<ArrayBuffer> {
  const src = new cv.Mat(sh, sw, cv.CV_8UC4);
  src.data.set(rgba);
  const srcPts = cv.matFromArray(4, 1, cv.CV_32FC2, [
    corners[0]!.x, corners[0]!.y,
    corners[1]!.x, corners[1]!.y,
    corners[2]!.x, corners[2]!.y,
    corners[3]!.x, corners[3]!.y
  ]);
  const dstPts = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, outW - 1, 0, outW - 1, outH - 1, 0, outH - 1]);
  const M = cv.getPerspectiveTransform(srcPts, dstPts);
  const dst = new cv.Mat();
  cv.warpPerspective(
    src,
    dst,
    M,
    new cv.Size(outW, outH),
    cv.INTER_LINEAR,
    cv.BORDER_CONSTANT,
    new cv.Scalar(255, 255, 255, 255) // fuera del documento queda blanco
  );
  const out = new Uint8ClampedArray(outW * outH * 4);
  out.set(dst.data as Uint8Array);
  src.delete();
  srcPts.delete();
  dstPts.delete();
  M.delete();
  dst.delete();
  return out;
}

/** Warp manual: muestreo bilineal con la homografía inversa destino→fuente. Devuelve RGBA destino. */
function warpPixelsManual(
  rgba: Uint8ClampedArray,
  sw: number,
  sh: number,
  corners: Corners,
  outW: number,
  outH: number
): Uint8ClampedArray<ArrayBuffer> {
  const H = solveInverseHomography(outW, outH, corners);
  const out = new Uint8ClampedArray(outW * outH * 4);
  out.fill(255); // fondo blanco (JPEG no tiene alfa)
  const h0 = H[0]!, h1 = H[1]!, h2 = H[2]!;
  const h3 = H[3]!, h4 = H[4]!, h5 = H[5]!;
  const h6 = H[6]!, h7 = H[7]!, h8 = H[8]!;
  const maxX = sw - 1;
  const maxY = sh - 1;
  for (let v = 0; v < outH; v++) {
    const rowOff = v * outW * 4;
    for (let u = 0; u < outW; u++) {
      const w = h6 * u + h7 * v + h8;
      if (w === 0) continue;
      const sx = (h0 * u + h1 * v + h2) / w;
      const sy = (h3 * u + h4 * v + h5) / w;
      if (sx < 0 || sy < 0 || sx > maxX || sy > maxY) continue; // fuera: queda blanco
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const x1 = Math.min(x0 + 1, maxX);
      const y1 = Math.min(y0 + 1, maxY);
      const fx = sx - x0;
      const fy = sy - y0;
      const i00 = (y0 * sw + x0) * 4;
      const i10 = (y0 * sw + x1) * 4;
      const i01 = (y1 * sw + x0) * 4;
      const i11 = (y1 * sw + x1) * 4;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;
      const o = rowOff + u * 4;
      for (let ch = 0; ch < 4; ch++) {
        out[o + ch] =
          rgba[i00 + ch]! * w00 + rgba[i10 + ch]! * w10 + rgba[i01 + ch]! * w01 + rgba[i11 + ch]! * w11;
      }
    }
  }
  return out;
}

/**
 * Warp de perspectiva sobre píxeles RGBA: devuelve el RGBA destino (outW×outH).
 * Usa OpenCV si está disponible; si no, el muestreo bilineal manual.
 */
export async function warpPixels(
  rgba: Uint8ClampedArray,
  sw: number,
  sh: number,
  corners: Corners,
  outW: number,
  outH: number
): Promise<Uint8ClampedArray<ArrayBuffer>> {
  const cv = await loadOpenCV();
  if (cv) {
    try {
      return warpPixelsWithOpenCV(cv, rgba, sw, sh, corners, outW, outH);
    } catch (e) {
      console.warn('warp OpenCV falló; uso muestreo manual', e);
    }
  }
  return warpPixelsManual(rgba, sw, sh, corners, outW, outH);
}

async function warpPerspectiveLocal(req: WarpReq): Promise<WarpRes> {
  const maxSide = Math.max(64, req.maxWidth ?? WARP_MAX_DEFAULT);
  let bmp: ImageBitmap | null = null;
  try {
    bmp = await createImageBitmap(req.blob);
    const srcW = bmp.width;
    const srcH = bmp.height;
    const [tl, tr, br, bl] = req.corners;

    // Relación de aspecto REAL del documento: media de los lados opuestos del quads.
    const docW = (dist(tl, tr) + dist(bl, br)) / 2;
    const docH = (dist(tl, bl) + dist(tr, br)) / 2;
    let outW: number;
    let outH: number;
    if (docW >= 8 && docH >= 8) {
      // Nunca agrandar por encima del tamaño nativo del documento en la foto (evita blur bilineal).
      const f = Math.min(1, maxSide / Math.max(docW, docH));
      outW = Math.max(32, Math.round(docW * f));
      outH = Math.max(32, Math.round(docH * f));
    } else {
      // quads degenerado: bounding box como aproximación
      const minX = Math.max(0, Math.min(tl.x, bl.x));
      const maxX = Math.min(srcW, Math.max(tr.x, br.x));
      const minY = Math.max(0, Math.min(tl.y, tr.y));
      const maxY = Math.min(srcH, Math.max(bl.y, br.y));
      const bw = Math.max(8, maxX - minX);
      const bh = Math.max(8, maxY - minY);
      const f = Math.min(1, maxSide / Math.max(bw, bh));
      outW = Math.max(32, Math.round(bw * f));
      outH = Math.max(32, Math.round(bh * f));
    }

    // Fuente de muestreo sobre-muestreada (hasta 1.6× el lado mayor de salida): calidad sin pasarse.
    const sScale = Math.min(1, (maxSide * WARP_SOURCE_OVERSAMPLE) / Math.max(srcW, srcH));
    const sw = Math.max(2, Math.round(srcW * sScale));
    const sh = Math.max(2, Math.round(srcH * sScale));
    const { canvas: srcCanvas, ctx: sctx } = createCanvas2D(sw, sh);
    sctx.drawImage(bmp, 0, 0, sw, sh);
    const srcImg = sctx.getImageData(0, 0, sw, sh);
    const scorners: Corners = [
      { x: clampCoord(tl.x * sScale, sw - 1), y: clampCoord(tl.y * sScale, sh - 1) },
      { x: clampCoord(tr.x * sScale, sw - 1), y: clampCoord(tr.y * sScale, sh - 1) },
      { x: clampCoord(br.x * sScale, sw - 1), y: clampCoord(br.y * sScale, sh - 1) },
      { x: clampCoord(bl.x * sScale, sw - 1), y: clampCoord(bl.y * sScale, sh - 1) }
    ];

    const outRGBA = await warpPixels(srcImg.data, sw, sh, scorners, outW, outH);
    const { canvas: outCanvas, ctx: octx } = createCanvas2D(outW, outH);
    octx.putImageData(new ImageData(outRGBA, outW, outH), 0, 0);
    const blob = await canvasToBlob(outCanvas, 'image/jpeg', JPEG_QUALITY);
    return { blob, width: outW, height: outH };
  } finally {
    bmp?.close();
  }
}

/**
 * Recorta la perspectiva del documento: homografía real (no bbox) manteniendo la
 * relación de aspecto real del papel. En el hilo principal delega en el worker.
 */
export async function warpPerspective(req: WarpReq): Promise<WarpRes> {
  return callDetectWorker('detect.warp', req, WARP_WORKER_TIMEOUT_MS, () => warpPerspectiveLocal(req));
}

/* ==================== auto-procesado de capturas ==================== */

async function makeFastThumbInProcess(blob: Blob, maxDim = 800): Promise<Blob> {
  const bmp = await createImageBitmap(blob);
  try {
    const scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height));
    const w = Math.max(32, Math.round(bmp.width * scale));
    const h = Math.max(32, Math.round(bmp.height * scale));
    const { canvas, ctx } = createCanvas2D(w, h);
    ctx.drawImage(bmp, 0, 0, w, h);
    return await canvasToBlob(canvas, 'image/jpeg', 0.88);
  } finally {
    bmp.close();
  }
}

/**
 * Auto-procesa páginas raw tras capturar/importar: detección automática del documento +
 * warp de perspectiva + miniatura, dejando el filtro automático "Escaneo Color"
 * (Magic Color) por defecto. Guarda la original (originalBlob, intacta) y la procesada
 * (processedBlob = warp sin filtro; el filtro se aplica al renderizar vía filterId).
 */
export async function autoProcessRawPages(pageIds: string[]): Promise<void> {
  for (const id of pageIds) {
    try {
      const page = await getPage(id);
      if (!page) continue;
      if (page.status === 'ready' && page.processedBlob) continue;

      const fullCorners: Corners = [
        { x: 0, y: 0 },
        { x: page.originalWidth, y: 0 },
        { x: page.originalWidth, y: page.originalHeight },
        { x: 0, y: page.originalHeight }
      ];

      // 1) Detección automática (esquinas en píxeles de la imagen original).
      // Umbral conservador (0.55) para no recortar por error una región parcial
      // y ampliarla luego (lo que emborrona el texto).
      let chosenCorners: Corners = fullCorners;
      let hasCrop = false;
      try {
        const res = await detectCorners({ blob: page.originalBlob });
        if (res.corners && (res.confidence ?? 0) >= 0.55) {
          chosenCorners = res.corners;
          hasCrop = true;
        }
      } catch {
        /* sin detección: se usa la foto completa */
      }

      // 2) Warp de perspectiva solo si hay recorte real; si es la foto completa,
      // evitar re-muestreo bilineal innecesario (conserva toda la nitidez nativa).
      let outBlob: Blob;
      let outW: number;
      let outH: number;
      if (hasCrop) {
        const warped = await warpPerspective({
          blob: page.originalBlob,
          corners: chosenCorners,
          maxWidth: 2600
        });
        outBlob = warped.blob;
        outW = warped.width;
        outH = warped.height;
      } else {
        outBlob = page.originalBlob;
        outW = page.originalWidth;
        outH = page.originalHeight;
      }
      const thumbBlob = await makeFastThumbInProcess(outBlob, 1200);

      // 3) Guarda original + procesada, sin filtro automático ('original').
      await updatePage(page.id, {
        corners: chosenCorners,
        filterId: page.filterId && page.filterId !== 'original' ? page.filterId : 'original',
        processedBlob: outBlob,
        processedWidth: outW,
        processedHeight: outH,
        thumbBlob,
        status: 'ready'
      });
      await touchDoc(page.docId);
    } catch (err) {
      console.error('autoProcessRawPages fallback:', err);
      const page = await getPage(id);
      if (page) {
        await updatePage(page.id, {
          processedBlob: page.originalBlob,
          processedWidth: page.originalWidth,
          processedHeight: page.originalHeight,
          thumbBlob: page.thumbBlob ?? page.originalBlob,
          status: 'ready'
        });
        await touchDoc(page.docId);
      }
    }
  }
}
