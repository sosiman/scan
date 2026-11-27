/* OCR 100% offline con tesseract.js v7 + preprocesado propio en Web Worker.
 *
 * Pipeline por página:
 *   1. Preprocesado en un worker dedicado (código inline, un único worker
 *      cacheado en sesión): reescala el lado mayor a ~2200-2500 px (tope
 *      2800), pasa a gris, aplana la iluminación con la media local 2D
 *      (blur caja separable), realza el contraste global por percentiles y
 *      aplica un umbral adaptativo Sauvola SUAVE (rampa lineal) que deja el
 *      documento en B/N limpio SIN destrozar el antialias de los bordes.
 *   2. Reconocimiento con tesseract.js: el trabajo pesado corre en el worker
 *      interno de tesseract (worker.min.js servido desde /tesseract/ y core
 *      WASM embebido en el glue .wasm.js del mismo origen). OEM LSTM-only,
 *      PSM 3 (auto) y, si el texto sale pobre, reintento con PSM 6 (bloque
 *      único) quedándose con la mejor puntuación.
 *   3. Idiomas (spa, eng, spa+eng) servidos desde /tessdata/ LOCAL
 *      (public/tessdata/*.traineddata.gz, precacheados por el Service
 *      Worker). Cero peticiones externas, cero CDN, cero telemetría.
 *
 * Workers cacheados entre páginas: un worker tesseract por idioma y un único
 * worker de preprocesado para toda la sesión.
 *
 * Contrato de coordenadas: OcrResult.words se devuelve SIEMPRE en píxeles
 * del blob de entrada a runOcr (los bbox internos se reescalan al espacio
 * original), para que encajen con el resto de la app (p. ej. PDF buscable).
 *
 * Progreso: onProgress informa por página con las fases reales del motor
 * (carga de core/idioma/API) más una rampa por tiempo durante el
 * reconocimiento (tesseract.js v7 no emite sub-progreso dentro de Recognize);
 * siempre monótono 0..1.
 */
import { createWorker, OEM, PSM } from 'tesseract.js';
import type { LoggerMessage, Page, Worker as TesseractWorker } from 'tesseract.js';
import type { OcrLang, OcrResult, WordBox } from '../types';

export interface OcrProgress {
  status: string;
  progress: number; // 0..1
}

export type { OcrLang, OcrResult };

/* ---------- Rutas (todo desde el propio origen) ---------- */

/** Worker interno de tesseract.js: servido desde el propio origen, copiado a dist/tesseract/ por vite-plugin-static-copy. */
const WORKER_PATH = '/tesseract/worker.min.js';

/** Datos de idioma empaquetados en public/tessdata/ (spa y eng gz): mismo origen, precacheados por el SW. Cero CDN y cero red. */
const LANG_PATH = '/tessdata';

/* ---------- Worker de preprocesado (inline, sin imports, cacheado) ---------- */

interface PreprocessedImage {
  /** Bytes de la imagen lista para Tesseract (PNG preprocesado o la original en fallback). */
  bytes: ArrayBuffer;
  type: string;
  /** Dimensiones de la imagen preprocesada (espacio de los bbox que devuelve Tesseract). */
  width: number;
  height: number;
  /** Dimensiones del blob original (para reescalar los bbox al espacio de entrada). */
  srcWidth: number;
  srcHeight: number;
}

/**
 * Código del worker de preprocesado. Vive como string para no tocar ningún
 * otro archivo: es JS puro (OffscreenCanvas + typed arrays), sin imports.
 * Recibe { id, blob } y responde { id, ok, result: PreprocessedImage } transfiriendo
 * el ArrayBuffer. Si algo falla, devuelve la imagen original sin tocar.
 */
const PREPROCESS_WORKER_SRC = `
'use strict';

var TMP = null;

function clampi(v, lo, hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

/* Blur caja 2D separable con borde replicado, O(n) sea cual sea el radio.
 * out === src es seguro: la pasada vertical solo lee de TMP. */
function boxBlur(src, w, h, r, out) {
  var n = w * h;
  if (!TMP || TMP.length < n) TMP = new Float32Array(n);
  var tmp = TMP;
  var norm = 1 / (2 * r + 1);
  var x, y, k, acc, row;
  for (y = 0; y < h; y++) {
    row = y * w;
    acc = 0;
    for (k = -r; k <= r; k++) acc += src[row + clampi(k, 0, w - 1)];
    for (x = 0; x < w; x++) {
      tmp[row + x] = acc * norm;
      acc += src[row + clampi(x + r + 1, 0, w - 1)] - src[row + clampi(x - r, 0, w - 1)];
    }
  }
  for (x = 0; x < w; x++) {
    acc = 0;
    for (k = -r; k <= r; k++) acc += tmp[clampi(k, 0, h - 1) * w + x];
    for (y = 0; y < h; y++) {
      out[y * w + x] = acc * norm;
      acc += tmp[clampi(y + r + 1, 0, h - 1) * w + x] - tmp[clampi(y - r, 0, h - 1) * w + x];
    }
  }
  return out;
}

/* Realce de contraste global por percentiles (1%..99%); no toca imágenes ya planas. */
function stretch(g, n) {
  var hist = new Float64Array(256);
  var i;
  for (i = 0; i < n; i++) hist[(g[i] | 0) & 255]++;
  var lo = 0, hi = 255, acc = 0;
  for (i = 0; i < 256; i++) { acc += hist[i]; if (acc >= n * 0.01) { lo = i; break; } }
  acc = 0;
  for (i = 255; i >= 0; i--) { acc += hist[i]; if (acc >= n * 0.01) { hi = i; break; } }
  if (hi - lo < 24) return;
  var scale = 255 / (hi - lo);
  for (i = 0; i < n; i++) {
    var v = (g[i] - lo) * scale;
    g[i] = v < 0 ? 0 : (v > 255 ? 255 : v);
  }
}

function preprocess(blob) {
  return createImageBitmap(blob).then(function (bmp) {
    var srcW = bmp.width, srcH = bmp.height;
    var long0 = Math.max(srcW, srcH);
    var w = srcW, h = srcH;
    if (long0 < 2200) {
      var f = 2400 / long0;
      w = Math.max(1, Math.round(srcW * f));
      h = Math.max(1, Math.round(srcH * f));
    } else if (long0 > 2800) {
      var f2 = 2800 / long0;
      w = Math.max(1, Math.round(srcW * f2));
      h = Math.max(1, Math.round(srcH * f2));
    }
    var canvas = new OffscreenCanvas(w, h);
    var ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('sin contexto 2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bmp, 0, 0, w, h);
    bmp.close();
    var img = ctx.getImageData(0, 0, w, h);
    var px = img.data;
    var n = w * h;
    var i, j;
    var gray = new Float32Array(n);
    for (i = 0, j = 0; i < n; i++, j += 4) {
      gray[i] = 0.299 * px[j] + 0.587 * px[j + 1] + 0.114 * px[j + 2];
    }
    var r = Math.max(16, Math.min(220, Math.round(Math.max(w, h) / 24)));
    /* 1) media local 2D -> aplana sombras e iluminación desigual */
    var bg = new Float32Array(n);
    boxBlur(gray, w, h, r, bg);
    var g1 = new Float32Array(n);
    for (i = 0; i < n; i++) {
      var b = bg[i] < 20 ? 20 : bg[i];
      var v = (gray[i] * 255) / b;
      g1[i] = v > 255 ? 255 : v;
    }
    gray = null;
    /* 2) realce de contraste global */
    stretch(g1, n);
    /* 3) umbral adaptativo Sauvola con rampa suave (conserva el antialias) */
    var m = boxBlur(g1, w, h, r, bg);
    var sq = new Float32Array(n);
    for (i = 0; i < n; i++) sq[i] = g1[i] * g1[i];
    boxBlur(sq, w, h, r, sq);
    var K = 0.2, R = 128, W = 36;
    for (i = 0, j = 0; i < n; i++, j += 4) {
      var mm = m[i];
      var vari = sq[i] - mm * mm;
      if (vari < 0) vari = 0;
      var s = Math.sqrt(vari);
      var T = mm * (1 - K * (1 - s / R));
      var t = 0.5 + (g1[i] - T) / (2 * W);
      if (t < 0) t = 0; else if (t > 1) t = 1;
      var o = (t * 255) | 0;
      px[j] = o; px[j + 1] = o; px[j + 2] = o; px[j + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    return canvas.convertToBlob({ type: 'image/png' }).then(function (out) {
      return out.arrayBuffer().then(function (ab) {
        return { bytes: ab, type: 'image/png', width: w, height: h, srcWidth: srcW, srcHeight: srcH };
      });
    });
  });
}

self.onmessage = function (ev) {
  var d = ev.data || {};
  if (typeof d.id !== 'number' || !d.blob) return;
  preprocess(d.blob).then(function (res) {
    self.postMessage({ id: d.id, ok: true, result: res }, [res.bytes]);
  }).catch(function () {
    /* Fallback: devolver la imagen original tal cual (el OCR sigue funcionando). */
    Promise.all([d.blob.arrayBuffer(), createImageBitmap(d.blob)]).then(function (vals) {
      var ab = vals[0];
      var bmp = vals[1];
      var res = { bytes: ab, type: d.blob.type || 'image/png', width: bmp.width, height: bmp.height, srcWidth: bmp.width, srcHeight: bmp.height };
      bmp.close();
      self.postMessage({ id: d.id, ok: true, result: res }, [ab]);
    }).catch(function (e) {
      self.postMessage({ id: d.id, ok: false, error: String((e && e.message) || e) });
    });
  });
};
`;

interface PreMsg {
  id: number;
  ok: boolean;
  result?: PreprocessedImage;
  error?: string;
}

let preWorker: Worker | null = null;
let preWorkerUrl: string | null = null;
let preWorkerDead = false;
let preNextId = 1;
const prePending = new Map<number, { resolve: (v: PreprocessedImage) => void; reject: (e: Error) => void }>();

function getPreWorker(): Worker | null {
  if (preWorkerDead) return null;
  if (preWorker) return preWorker;
  try {
    const url = URL.createObjectURL(new Blob([PREPROCESS_WORKER_SRC], { type: 'application/javascript' }));
    const w = new Worker(url);
    preWorkerUrl = url;
    w.addEventListener('message', (ev: MessageEvent<PreMsg>) => {
      // El script ya se cargó al llegar el primer mensaje: se puede liberar la URL.
      if (preWorkerUrl) {
        URL.revokeObjectURL(preWorkerUrl);
        preWorkerUrl = null;
      }
      const d = ev.data;
      if (!d || typeof d.id !== 'number') return;
      const p = prePending.get(d.id);
      if (!p) return;
      prePending.delete(d.id);
      if (d.ok && d.result) p.resolve(d.result);
      else p.reject(new Error(d.error || 'preprocesado falló'));
    });
    w.addEventListener('error', () => {
      preWorkerDead = true;
      preWorker = null;
      if (preWorkerUrl) {
        URL.revokeObjectURL(preWorkerUrl);
        preWorkerUrl = null;
      }
      for (const p of prePending.values()) p.reject(new Error('worker de preprocesado no disponible'));
      prePending.clear();
    });
    preWorker = w;
    return w;
  } catch {
    preWorkerDead = true;
    return null;
  }
}

/** Preprocesa el blob en el worker cacheado. Devuelve null si el worker no está disponible. */
async function preprocessForOcr(blob: Blob): Promise<PreprocessedImage | null> {
  const w = getPreWorker();
  if (!w) return null;
  return new Promise<PreprocessedImage>((resolve, reject) => {
    const id = preNextId++;
    prePending.set(id, { resolve, reject });
    try {
      w.postMessage({ id, blob });
    } catch (e) {
      prePending.delete(id);
      reject(e instanceof Error ? e : new Error(String(e)));
    }
  });
}

/** Fallback en hilo principal (solo si el worker inline no existe): lee el blob tal cual. */
async function readRawImage(blob: Blob): Promise<PreprocessedImage> {
  const bmp = await createImageBitmap(blob);
  try {
    const bytes = await blob.arrayBuffer();
    return {
      bytes,
      type: blob.type || 'image/png',
      width: bmp.width,
      height: bmp.height,
      srcWidth: bmp.width,
      srcHeight: bmp.height
    };
  } finally {
    bmp.close();
  }
}

/* ---------- Core WASM local ---------- */

/** Sonda SIMD estándar (la misma secuencia de bytes que usa wasm-feature-detect). */
let simdSupported: boolean | null = null;

function detectSimd(): boolean {
  if (simdSupported === null) {
    try {
      simdSupported = WebAssembly.validate(
        new Uint8Array([
          0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0,
          10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11
        ])
      );
    } catch {
      simdSupported = false;
    }
  }
  return simdSupported;
}

/** Fichero glue concreto presente en dist/tesseract/ (el WASM va embebido dentro en base64). */
function corePath(): string {
  return `/tesseract/${detectSimd() ? 'tesseract-core-simd' : 'tesseract-core'}.wasm.js`;
}

/* ---------- Progreso ---------- */

/** Los 5 estados que emite el worker-script de tesseract.js v7, en español. */
const STATUS_ES: Record<string, string> = {
  'loading tesseract core': 'Cargando motor OCR…',
  'initializing tesseract': 'Inicializando motor OCR…',
  'loading language traineddata': 'Cargando idioma…',
  'initializing api': 'Preparando reconocimiento…',
  'recognizing text': 'Reconociendo texto…'
};

/**
 * Peso global (base + span·progreso) de cada fase del logger, para que el
 * progreso de una página vaya de 0 a 1 aunque el worker ya esté caliente.
 * 'recognizing text' en v7 solo se emite al compilar el WASM (progreso del
 * core), así que se le da una ventana pequeña; el reconocimiento en sí lo
 * mueve la rampa por tiempo de recognizeWith.
 */
const PHASES: Record<string, { base: number; span: number }> = {
  'loading tesseract core': { base: 0.08, span: 0.10 },
  'initializing tesseract': { base: 0.18, span: 0.07 },
  'loading language traineddata': { base: 0.25, span: 0.30 },
  'initializing api': { base: 0.55, span: 0.05 },
  'recognizing text': { base: 0.58, span: 0.02 }
};

/* ---------- Pool de workers tesseract (uno por idioma, cacheado entre páginas) ---------- */

const workers = new Map<OcrLang, Promise<TesseractWorker>>();
const sinks = new Map<OcrLang, ((m: LoggerMessage) => void) | undefined>();
const locks = new Map<OcrLang, Promise<unknown>>();

function loggerFor(lang: OcrLang): (m: LoggerMessage) => void {
  return (m: LoggerMessage) => {
    const sink = sinks.get(lang);
    if (sink) sink(m);
  };
}

async function createWorkerFor(lang: OcrLang): Promise<TesseractWorker> {
  const worker = await createWorker(lang, OEM.LSTM_ONLY, {
    workerPath: WORKER_PATH,
    corePath: corePath(),
    langPath: LANG_PATH,
    cacheMethod: 'write',
    logger: loggerFor(lang)
  });
  // Las fotos de cámara llegan sin metadatos de DPI; sin esto Tesseract asume 70 dpi.
  // PSM 3 (auto) por defecto y se conservan los espacios entre palabras.
  try {
    await worker.setParameters({
      user_defined_dpi: '300',
      tessedit_pageseg_mode: PSM.AUTO,
      preserve_interword_spaces: '1'
    });
  } catch {
    // Si algún parámetro no se pudiera fijar, el OCR sigue siendo válido.
  }
  return worker;
}

function getWorker(lang: OcrLang): Promise<TesseractWorker> {
  const cached = workers.get(lang);
  if (cached) return cached;
  const created = createWorkerFor(lang);
  workers.set(lang, created);
  created.catch(() => {
    // Si la creación falla, liberamos la entrada para reintentar desde cero.
    if (workers.get(lang) === created) workers.delete(lang);
  });
  return created;
}

/** Serializa los jobs por idioma: el logger de tesseract es global al worker y
 * su progreso va al último job, así que no deben solaparse reconocimientos. */
function withLock<T>(lang: OcrLang, job: () => Promise<T>): Promise<T> {
  const prev = locks.get(lang) ?? Promise.resolve();
  const run = prev.then(job, job);
  locks.set(lang, run);
  return run;
}

/* ---------- Extracción de palabras ---------- */

/** Page.blocks (GetJSONText v7): blocks → paragraphs → lines → words, bbox {x0,y0,x1,y1}
 * en píxeles de la imagen de entrada a Tesseract, origen arriba-izquierda. */
function extractWords(page: Page): WordBox[] {
  const words: WordBox[] = [];
  const blocks = Array.isArray(page?.blocks) ? page.blocks : [];
  for (const block of blocks) {
    const paragraphs = Array.isArray(block?.paragraphs) ? block.paragraphs : [];
    for (const para of paragraphs) {
      const lines = Array.isArray(para?.lines) ? para.lines : [];
      for (const line of lines) {
        const lineWords = Array.isArray(line?.words) ? line.words : [];
        for (const word of lineWords) {
          const text = typeof word?.text === 'string' ? word.text.trim() : '';
          const bbox = word?.bbox;
          if (!text || !bbox) continue;
          const x0 = Math.round(bbox.x0);
          const y0 = Math.round(bbox.y0);
          const x1 = Math.round(bbox.x1);
          const y1 = Math.round(bbox.y1);
          if (x1 <= x0 || y1 <= y0) continue;
          words.push({ text, x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
        }
      }
    }
  }
  return words;
}

/* ---------- Heurísticas de calidad (para el reintento con PSM 6) ---------- */

function textChars(t: string): number {
  return t.replace(/\s+/g, '').length;
}

/** Resultado pobre: sin texto, confianza muy baja o muy pocas palabras con confianza media. */
function isPoorResult(r: OcrResult): boolean {
  const chars = textChars(r.text);
  if (chars === 0) return true;
  if (r.confidence < 50) return true;
  if (r.words.length < 6 && r.confidence < 72) return true;
  return false;
}

/** Puntuación para quedarse con el mejor de los dos intentos (PSM 3 vs PSM 6). */
function scoreResult(r: OcrResult): number {
  const chars = textChars(r.text);
  const conf = Math.min(100, Math.max(0, r.confidence)) / 100;
  return chars * (0.4 + 0.6 * conf) + r.words.length * 0.5;
}

/* ---------- Reconocimiento ---------- */

async function recognizeWith(
  worker: TesseractWorker,
  img: Blob,
  psm: PSM,
  areaPx: number,
  emit: (status: string, progress: number) => void
): Promise<OcrResult> {
  await worker.setParameters({ tessedit_pageseg_mode: psm });
  // tesseract.js v7 no emite progreso dentro de Recognize: rampa por tiempo
  // estimado según el área de la imagen (tope 0.99 hasta que llegue el resultado).
  const estMs = Math.min(30_000, Math.max(2_000, (areaPx / 700_000) * 1000));
  const t0 = Date.now();
  const timer = setInterval(() => {
    const frac = Math.min(0.99, (Date.now() - t0) / estMs);
    emit('Reconociendo texto…', 0.60 + 0.39 * frac);
  }, 200);
  try {
    // En v6+ solo 'text' viene por defecto: hay que pedir 'blocks' explícitamente.
    const { data } = await worker.recognize(img, {}, { text: true, blocks: true });
    const page = (data ?? {}) as Page;
    const text = typeof page.text === 'string' ? page.text : '';
    const confidence =
      typeof page.confidence === 'number' && Number.isFinite(page.confidence) ? page.confidence : 0;
    return { text, words: extractWords(page), confidence };
  } finally {
    clearInterval(timer);
  }
}

/* ---------- API pública ---------- */

/**
 * Reconoce un blob de imagen con OCR 100% offline. Reutiliza el worker
 * tesseract del idioma (cacheado entre páginas) y el worker de preprocesado.
 * Devuelve el texto, las palabras con bbox en píxeles DEL BLOB DE ENTRADA y
 * la confianza media (0..100).
 */
export async function runOcr(
  blob: Blob,
  lang: OcrLang,
  onProgress?: (p: OcrProgress) => void
): Promise<OcrResult> {
  return withLock(lang, async () => {
    let last = 0;
    const emit = (status: string, progress: number): void => {
      const p = Math.min(1, Math.max(0, progress));
      if (p < last) return; // progreso monótono dentro de la página
      last = p;
      onProgress?.({ status, progress: p });
    };
    // El logger de tesseract se enchufa a esta página mientras dura el job.
    const sink = (m: LoggerMessage): void => {
      const raw =
        typeof m?.progress === 'number' && Number.isFinite(m.progress) ? m.progress : 0;
      const ph = PHASES[m?.status];
      if (ph) emit(STATUS_ES[m.status] ?? m.status, ph.base + ph.span * Math.min(1, Math.max(0, raw)));
    };
    sinks.set(lang, sink);
    try {
      emit('Preparando imagen…', 0.02);
      let pre: PreprocessedImage | null = null;
      try {
        pre = await preprocessForOcr(blob);
      } catch {
        pre = null; // si el worker de preprocesado falla, se OCR-iza la imagen tal cual
      }
      if (!pre) pre = await readRawImage(blob);
      emit('Imagen preparada', 0.08);

      const worker = await getWorker(lang);
      // Los bbox de Tesseract llegan en el espacio de la imagen preprocesada:
      // se reescalan al espacio del blob de entrada antes de devolverlos.
      const sx = pre.width > 0 ? pre.srcWidth / pre.width : 1;
      const sy = pre.height > 0 ? pre.srcHeight / pre.height : 1;
      const img = new Blob([pre.bytes], { type: pre.type });
      const area = Math.max(1, pre.width * pre.height);

      // PSM 3 (auto) primero; si el texto sale pobre, reintento con PSM 6.
      const first = await recognizeWith(worker, img, PSM.AUTO, area, emit);
      let best = first;
      if (isPoorResult(first)) {
        emit('Reintentando (bloque único)…', Math.max(last, 0.55));
        const second = await recognizeWith(worker, img, PSM.SINGLE_BLOCK, area, emit);
        if (scoreResult(second) > scoreResult(first)) best = second;
      }

      const words: WordBox[] = best.words.map((w) => ({
        text: w.text,
        x: Math.round(w.x * sx),
        y: Math.round(w.y * sy),
        w: Math.max(1, Math.round(w.w * sx)),
        h: Math.max(1, Math.round(w.h * sy))
      }));
      emit('OCR terminado', 1);
      return { text: best.text, words, confidence: best.confidence };
    } finally {
      if (sinks.get(lang) === sink) sinks.delete(lang);
    }
  });
}

/** Crea (o reutiliza) el worker del idioma y fuerza la descarga+caché del
 * traineddata local sin reconocer nada (para "descargar idioma" en Ajustes). */
export async function preloadLang(lang: OcrLang): Promise<void> {
  await getWorker(lang);
}

/** Libera todos los workers cacheados (tesseract + preprocesado). Los runOcr
 * en vuelo pueden quedar sin resolver: llamar solo al cerrar la app o al
 * resetear ajustes. */
export async function terminateOcr(): Promise<void> {
  const pending = [...workers.entries()];
  workers.clear();
  sinks.clear();
  locks.clear();
  if (preWorker) {
    preWorker.terminate();
    preWorker = null;
  }
  if (preWorkerUrl) {
    URL.revokeObjectURL(preWorkerUrl);
    preWorkerUrl = null;
  }
  preWorkerDead = false;
  for (const p of prePending.values()) p.reject(new Error('OCR terminado'));
  prePending.clear();
  await Promise.allSettled(
    pending.map(async ([, created]) => {
      try {
        const worker = await created;
        await worker.terminate();
      } catch {
        // El worker ya había fallado al crearse: nada que liberar.
      }
    })
  );
}
