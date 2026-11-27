/*
 * Worker de filtros y render de páginas — EscanPro.
 *
 * Todo el procesado es 100% local (typed arrays + OffscreenCanvas), sin DOM ni red.
 * El worker es SIN ESTADO: cada llamada decodifica de nuevo el blob fuente que
 * recibe (original o recorte) y trabaja sobre ese ImageData. Por eso los filtros
 * son NO DESTRUCTIVOS y reeditables: siempre se reaplican desde el original,
 * nunca se acumulan sobre una salida previa.
 *
 * Métodos RPC expuestos:
 *   - filters.ping   → diagnóstico rápido (el worker vive y responde)
 *   - filters.list   → catálogo de presets + rangos de sliders (brillo/contraste/nitidez/gamma)
 *   - filters.apply  → preset + ajustes sobre un blob → { blob, width, height } (JPEG)
 *   - filters.render → rota + hornea anotaciones (firma/tachado) + marca de agua → JPEG
 *   - filters.thumb  → miniatura JPEG
 *
 * Presets de realce (todos operan sobre ImageData en el worker):
 *   - original : sin filtro (sólo re-encode + ajustes manuales)
 *   - magic    : "Magic Color" — estima el fondo con blur gaussiano grande
 *                (3 pasadas de caja), divide por él (compensación de iluminación),
 *                contraste local por desviación estándar en ventana media, curva de
 *                tono S + hombro blanco y unsharp de nitidez. Trabaja sobre la
 *                luminancia Y (BT.601) y escala R,G,B por el MISMO ratio → el croma
 *                se conserva y el papel queda blanco neutro (sin tinte verdoso).
 *   - bw       : "B&N documento" — umbral adaptativo de Sauvola sobre gris con
 *                ventana proporcional al tamaño de la imagen + limpieza de motas.
 *   - gray     : "Gris mejorado" — nivelado de iluminación (división por fondo) +
 *                ecualización de histograma + curva S suave + unsharp ligero.
 *   - lighten  : "Aclarar/Suave" — suavizado (blur r=1) + LUT de aclarado (gamma suave).
 *
 * Sliders manuales: brillo, contraste, nitidez (unsharp) y gamma (extensión local
 * de Adjustments) se aplican SIEMPRE al final, en una única LUT, sobre el preset.
 */
import { serveWorker } from '../lib/rpc';
import type {
  Adjustments,
  ApplyFilterReq,
  ApplyFilterRes,
  FilterId,
  RenderPageReq,
  RenderPageRes,
  ThumbReq,
  ThumbRes
} from '../types';

/* ==================== extensiones locales de tipos ==================== */

/** Presets normalizados que ejecuta este worker. */
type PresetId = 'original' | 'magic' | 'bw' | 'gray' | 'lighten';

/**
 * IDs aceptados en filters.apply además del FilterId de src/types.ts
 * (alias en inglés/español para que cualquier UI pueda llamar igual).
 */
type FilterIdLocal = FilterId | 'magic' | 'lighten' | 'soft' | 'aclarar' | 'suave' | 'scan' | 'gris' | 'bn' | 'documento';

/** Adjustments de types.ts ampliado con el slider gamma (definido localmente). */
interface AdjustmentsLocal extends Adjustments {
  /** 0.2..3.0, 1 = neutro. out = 255*(v/255)^(1/gamma): gamma>1 aclara, <1 oscurece. */
  gamma?: number;
}

/* ==================== constantes ==================== */

const WORKER_VERSION = 2;

const APPLY_MAX_WIDTH_DEFAULT = 2800;
/** Lado máximo interno de los presets pesados (memoria de typed arrays en móvil). */
const HEAVY_MAX_SIDE = 2400;
/** El B&N binario no necesita tanta resolución: cap más bajo para Sauvola. */
const BW_MAX_SIDE = 2000;
const RENDER_MAX_WIDTH_DEFAULT = 2800;
const RENDER_QUALITY_DEFAULT = 0.94;
const THUMB_MAX_DIM_DEFAULT = 1200;
const THUMB_QUALITY_DEFAULT = 0.9;
const JPEG_QUALITY_DEFAULT = 0.95;

/* --- Magic Color --- */
/** Radio del blur de fondo = max(w,h) / MAGIC_BG_RADIUS_DIV. */
const MAGIC_BG_RADIUS_DIV = 18;
const MAGIC_BG_RADIUS_MIN = 8;
const MAGIC_BG_RADIUS_MAX = 240;
/** Pasadas de blur caja para aproximar una gaussiana (sigma ≈ r). */
const MAGIC_BG_PASSES = 3;
/** Suelo del fondo al normalizar: Y_out = 255 * Y / max(bg, MAGIC_BG_FLOOR). */
const MAGIC_BG_FLOOR = 20;
/** Clamp de seguridad de la ganancia por píxel. */
const MAGIC_GAIN_MIN = 0.3;
const MAGIC_GAIN_MAX = 4;
/** Clamp del ratio final luminancia aplicada a RGB. */
const MAGIC_RATIO_MAX = 8;
/** Ventana del contraste local = max(w,h) / MAGIC_LC_RADIUS_DIV. */
const MAGIC_LC_RADIUS_DIV = 40;
const MAGIC_LC_RADIUS_MIN = 4;
const MAGIC_LC_RADIUS_MAX = 120;
const MAGIC_LC_PASSES = 2;
/** Fuerza del contraste local (amplificación de la desviación local). */
const MAGIC_LC_STRENGTH = 0.45;
/** Desviación estándar de referencia a partir de la cual el boost es máximo. */
const MAGIC_LC_STD_REF = 48;
/** Fuerza de la curva S suave (mezcla con la curva coseno). */
const MAGIC_S_CURVE = 0.3;
/** Punto negro suave de la curva de tono (0..1). */
const MAGIC_BLACK_POINT = 0.03;
/** Hombro blanco: empuja hacia #FFFFFF lo que ya ≥ MAGIC_WHITE_FROM. */
const MAGIC_WHITE_FROM = 240;
/** Rampa de desaturación de blancos: 0 en Y<=LO, 1 en Y>=HI. */
const MAGIC_DESAT_LO = 232;
const MAGIC_DESAT_HI = 250;
const MAGIC_UNSHARP_AMOUNT = 0.55;
const MAGIC_UNSHARP_RADIUS = 2;
/** La estimación de fondo se hace a baja resolución (lado máx. de la miniatura). */
const BG_ESTIMATE_MAX_SIDE = 512;
/** El contraste local también se calcula a resolución reducida. */
const LC_MAX_SIDE = 600;

/* --- B&N documento (Sauvola) --- */
/** Ventana = max(w,h) / BW_WINDOW_DIV (aprox. 2-3 alturas de carácter). */
const BW_WINDOW_DIV = 56;
const BW_WINDOW_MIN = 10;
const BW_WINDOW_MAX = 64;
const BW_K = 0.22;
/** Rango dinámico de la desviación (8 bits). */
const BW_DYN_RANGE = 128;

/* --- Gris mejorado --- */
const GRAY_BG_RADIUS_DIV = 16;
const GRAY_BG_RADIUS_MIN = 8;
const GRAY_BG_RADIUS_MAX = 240;
const GRAY_BG_PASSES = 3;
const GRAY_UNSHARP_AMOUNT = 0.35;
const GRAY_UNSHARP_RADIUS = 2;

/* --- Aclarar/Suave --- */
const LIGHTEN_BLUR_RADIUS = 1;
const LIGHTEN_GAMMA = 1.45;
const LIGHTEN_LINEAR_MIX = 0.3;

/* ==================== utilidades ==================== */

function clampNum(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function clamp255(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

function clampInt(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, Math.round(v)));
}

function clampIdx(v: number, hi: number): number {
  return v < 0 ? 0 : v > hi ? hi : v;
}

function smoothstep01(t: number): number {
  const c = clampNum(t, 0, 1);
  return c * c * (3 - 2 * c);
}

/** Plano de luminancia Y (BT.601) a partir de ImageData RGBA. */
function luminancePlane(data: Uint8ClampedArray, n: number): Float32Array {
  const y = new Float32Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    y[i] = 0.299 * data[j] + 0.587 * data[j + 1] + 0.114 * data[j + 2];
  }
  return y;
}

/**
 * Blur caja separable sobre un plano float, in place (bordes replicados).
 * Sumas deslizantes O(w*h). `tmp` debe ser del mismo tamaño que `plane` (w*h).
 *
 * La ventana inicial es la completa [y-r..y+r] con replicación de bordes en
 * ambas pasadas (una versión anterior arrancaba el acumulador vertical con
 * medio término y producía ~mitad de brillo en los bordes).
 */
function boxBlurPlane(plane: Float32Array, tmp: Float32Array, w: number, h: number, r: number): void {
  if (r <= 0) return;
  const norm = 1 / (2 * r + 1);
  // pasada horizontal: plane -> tmp
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let acc = 0;
    for (let i = -r; i <= r; i++) acc += plane[row + clampIdx(i, w - 1)];
    for (let x = 0; x < w; x++) {
      tmp[row + x] = acc * norm;
      acc += plane[row + clampIdx(x + r + 1, w - 1)] - plane[row + clampIdx(x - r, w - 1)];
    }
  }
  // pasada vertical: tmp -> plane (ventana inicial completa con bordes replicados)
  for (let x = 0; x < w; x++) {
    let acc = 0;
    for (let i = -r; i <= r; i++) acc += tmp[clampIdx(i, h - 1) * w + x];
    for (let y = 0; y < h; y++) {
      plane[y * w + x] = acc * norm;
      acc += tmp[clampIdx(y + r + 1, h - 1) * w + x] - tmp[clampIdx(y - r, h - 1) * w + x];
    }
  }
}

/**
 * Downscale por promedio de área (factor entero aproximado): reduce un plano
 * w×h a sw×sh promediando bloques de factor×factor. Ideal para estimar fondos
 * y medias locales a bajo coste.
 */
function downscaleArea(
  src: Float32Array,
  w: number,
  h: number,
  factor: number
): { plane: Float32Array; w: number; h: number } {
  const f = Math.max(1, Math.round(factor));
  const sw = Math.max(1, Math.floor(w / f));
  const sh = Math.max(1, Math.floor(h / f));
  const out = new Float32Array(sw * sh);
  for (let sy = 0; sy < sh; sy++) {
    const y0 = sy * f;
    const y1 = Math.min(h, y0 + f);
    for (let sx = 0; sx < sw; sx++) {
      const x0 = sx * f;
      const x1 = Math.min(w, x0 + f);
      let acc = 0;
      let cnt = 0;
      for (let y = y0; y < y1; y++) {
        const row = y * w;
        for (let x = x0; x < x1; x++) {
          acc += src[row + x];
          cnt++;
        }
      }
      out[sy * sw + sx] = acc / cnt;
    }
  }
  return { plane: out, w: sw, h: sh };
}

/** Upscale bilineal de un plano pequeño (sw×sh) al tamaño completo w×h. */
function upscaleBilinear(src: Float32Array, sw: number, sh: number, w: number, h: number): Float32Array {
  const out = new Float32Array(w * h);
  const fx = sw / w;
  const fy = sh / h;
  for (let y = 0; y < h; y++) {
    const sy = y * fy;
    const y0 = Math.min(sh - 1, Math.floor(sy));
    const y1 = Math.min(sh - 1, y0 + 1);
    const ty = sy - y0;
    for (let x = 0; x < w; x++) {
      const sx = x * fx;
      const x0 = Math.min(sw - 1, Math.floor(sx));
      const x1 = Math.min(sw - 1, x0 + 1);
      const tx = sx - x0;
      const a = src[y0 * sw + x0];
      const b = src[y0 * sw + x1];
      const c = src[y1 * sw + x0];
      const d = src[y1 * sw + x1];
      out[y * w + x] = a + (b - a) * tx + (c - a) * ty + (a - b - c + d) * tx * ty;
    }
  }
  return out;
}

/**
 * Estima el fondo iluminado de un plano a BAJA resolución (downscale por área →
 * blur gaussiano amplio → upscale bilineal) y lo devuelve a tamaño completo.
 * Mucho más barato que el blur a resolución plena y visualmente equivalente.
 */
function estimateBackground(
  src: Float32Array,
  w: number,
  h: number,
  radiusDiv: number,
  radiusMin: number,
  radiusMax: number,
  passes: number,
  targetMaxSide: number
): Float32Array {
  const factor = Math.max(1, Math.round(Math.max(w, h) / targetMaxSide));
  const small = downscaleArea(src, w, h, factor);
  const r = clampInt(Math.max(small.w, small.h) / radiusDiv, Math.max(2, Math.ceil(radiusMin / factor)), Math.ceil(radiusMax / factor));
  const tmp = new Float32Array(small.plane.length);
  for (let p = 0; p < passes; p++) boxBlurPlane(small.plane, tmp, small.w, small.h, r);
  return upscaleBilinear(small.plane, small.w, small.h, w, h);
}

/**
 * Contraste local sobre un plano float in place: amplía la desviación de cada
 * píxel respecto a la media local (ventana r) en función de la desviación
 * estándar local — las zonas con estructura (texto, bordes) ganan contraste
 * y el fondo plano queda intacto. Usa los búferes m1 (media) y m2 (media de
 * cuadrados); `tmp` es scratch del mismo tamaño.
 */
function localContrastPlane(
  plane: Float32Array,
  tmp: Float32Array,
  m1: Float32Array,
  m2: Float32Array,
  w: number,
  h: number,
  r: number,
  passes: number,
  strength: number,
  stdRef: number
): void {
  const n = w * h;
  m1.set(plane);
  for (let p = 0; p < passes; p++) boxBlurPlane(m1, tmp, w, h, r);
  for (let i = 0; i < n; i++) m2[i] = plane[i] * plane[i];
  for (let p = 0; p < passes; p++) boxBlurPlane(m2, tmp, w, h, r);
  for (let i = 0; i < n; i++) {
    const mean = m1[i];
    const std = Math.sqrt(Math.max(0, m2[i] - mean * mean));
    const boost = 1 + strength * Math.min(1, std / stdRef);
    plane[i] = mean + (plane[i] - mean) * boost;
  }
}

/**
 * Máscara de enfoque (unsharp mask) por canal con blur caja.
 * `tmpPlane` es un búfer de trabajo reutilizable del tamaño w*h (opcional);
 * si no se pasa, se reserva localmente.
 */
function unsharpMask(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  amount: number,
  radius: number,
  tmpPlane?: Float32Array
): void {
  const n = w * h;
  const plane = new Float32Array(n);
  const tmp = tmpPlane && tmpPlane.length >= n ? tmpPlane : new Float32Array(n);
  for (let ch = 0; ch < 3; ch++) {
    for (let i = 0, j = ch; i < n; i++, j += 4) plane[i] = data[j];
    boxBlurPlane(plane, tmp, w, h, radius);
    for (let i = 0, j = ch; i < n; i++, j += 4) {
      data[j] = data[j] + amount * (data[j] - plane[i]);
    }
  }
}

/**
 * Curva de tono: S suave (mezcla coseno, fuerza sCurve) + punto negro suave +
 * hombro blanco que acerca a #FFFFFF lo que ya está ≥ whiteFrom.
 * Neutro permanece neutro: un píxel R=G=B=v sale con R=G=B=lut[v].
 */
function buildToneLut(sCurve: number, blackPoint: number, whiteFrom: number): Uint8ClampedArray {
  const lut = new Uint8ClampedArray(256);
  for (let v = 0; v <= 255; v++) {
    const t = v / 255;
    let x = (1 - sCurve) * t + sCurve * (0.5 - 0.5 * Math.cos(Math.PI * t));
    x = x > blackPoint ? (x - blackPoint) / (1 - blackPoint) : 0;
    const wt = clampNum((x * 255 - whiteFrom) / (255 - whiteFrom), 0, 1);
    const ws = wt * wt * (3 - 2 * wt);
    x = x + ws * (1 - x);
    lut[v] = Math.round(clamp255(x * 255));
  }
  return lut;
}

/* ==================== presets de realce ==================== */

/** Normaliza cualquier alias de filterId a un preset interno. */
function normalizePreset(id: string | undefined | null): PresetId {
  switch ((id ?? '').toLowerCase()) {
    case 'magic':
    case 'color':
    case 'scan':
      return 'magic';
    case 'bw':
    case 'bn':
    case 'documento':
      return 'bw';
    case 'gray':
    case 'gris':
      return 'gray';
    case 'lighten':
    case 'soft':
    case 'aclarar':
    case 'suave':
      return 'lighten';
    case 'original':
    default:
      return 'original';
  }
}

/**
 * "Magic Color" (alias del preset 'color'). Pipeline sobre luminancia, sin tocar
 * el croma salvo la desaturación de blancos:
 *  1) Y = 0.299R + 0.587G + 0.114B (BT.601).
 *  2) Fondo iluminado de Y con blur caja amplio (3 pasadas, radio ≈ lado/18).
 *  3) División por fondo: ganancia f = clamp(255/max(bg,20), 0.3, 4) → fuera sombras.
 *  4) Contraste local sobre Y normalizada (ventana ≈ lado/40, boost por std local).
 *  5) Curva de tono S suave + punto negro + hombro blanco (fondo → #FFFFFF).
 *  6) La Y final se aplica a R,G,B por el MISMO ratio → conserva el color, sin tinte.
 *  7) Desaturación suave de blancos (papel crema → blanco neutro R=G=B=Y').
 *  8) Unsharp mask (radio 2) para nitidez de texto.
 */
function filterMagic(data: Uint8ClampedArray, w: number, h: number): void {
  const n = w * h;
  const yOrig = luminancePlane(data, n);

  // 1+2) fondo estimado a BAJA resolución (blur gaussiano amplio) → división por fondo
  //      = compensación de iluminación (sombras fuera)
  const bg = estimateBackground(
    yOrig,
    w,
    h,
    MAGIC_BG_RADIUS_DIV,
    MAGIC_BG_RADIUS_MIN,
    MAGIC_BG_RADIUS_MAX,
    MAGIC_BG_PASSES,
    BG_ESTIMATE_MAX_SIDE
  );
  const y = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const g = clampNum(255 / Math.max(bg[i], MAGIC_BG_FLOOR), MAGIC_GAIN_MIN, MAGIC_GAIN_MAX);
    y[i] = Math.min(255, yOrig[i] * g);
  }

  // 3) contraste local a resolución reducida (se suma sólo el delta a la Y plena,
  //    sin sobrescribir Y con un upscale borroso de 600 px)
  const lcFactor = Math.max(1, Math.round(Math.max(w, h) / LC_MAX_SIDE));
  const small = downscaleArea(y, w, h, lcFactor);
  const smallOrig = new Float32Array(small.plane);
  const rLc = clampInt(Math.max(small.w, small.h) / MAGIC_LC_RADIUS_DIV, 2, MAGIC_LC_RADIUS_MAX);
  const tmpS = new Float32Array(small.plane.length);
  const m1 = new Float32Array(small.plane.length);
  const m2 = new Float32Array(small.plane.length);
  localContrastPlane(small.plane, tmpS, m1, m2, small.w, small.h, rLc, MAGIC_LC_PASSES, MAGIC_LC_STRENGTH, MAGIC_LC_STD_REF);
  for (let i = 0; i < small.plane.length; i++) small.plane[i] -= smallOrig[i];
  const delta = upscaleBilinear(small.plane, small.w, small.h, w, h);
  for (let i = 0; i < n; i++) y[i] = clamp255(y[i] + delta[i]);

  // 4) curva de tono: S suave + punto negro + hombro blanco (papel → #FFFFFF)
  const lut = buildToneLut(MAGIC_S_CURVE, MAGIC_BLACK_POINT, MAGIC_WHITE_FROM);
  for (let i = 0; i < n; i++) y[i] = lut[clampInt(y[i], 0, 255)];

  // 5+6) ganancia de luminancia aplicada POR IGUAL a R,G,B + desaturación de blancos
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    const ratio = clampNum(y[i] / Math.max(yOrig[i], 1), 0, MAGIC_RATIO_MAX);
    const rc = data[j] * ratio;
    const gc = data[j + 1] * ratio;
    const bc = data[j + 2] * ratio;
    const t = smoothstep01((y[i] - MAGIC_DESAT_LO) / (MAGIC_DESAT_HI - MAGIC_DESAT_LO));
    data[j] = rc + t * (y[i] - rc);
    data[j + 1] = gc + t * (y[i] - gc);
    data[j + 2] = bc + t * (y[i] - bc);
  }

  // 7) nitidez de texto (unsharp a resolución plena)
  unsharpMask(data, w, h, MAGIC_UNSHARP_AMOUNT, MAGIC_UNSHARP_RADIUS);
}

/**
 * "B&N documento": umbral adaptativo de Sauvola sobre la luminancia
 * (T = media * (1 + k*(std/R - 1))) con ventana proporcional al tamaño de la
 * imagen, seguido de limpieza de motas (negro aislado fuera, hueco blanco dentro
 * de tinta relleno). Resultado binario puro 0/255.
 */
function filterBw(data: Uint8ClampedArray, w: number, h: number): void {
  const n = w * h;
  const gray = luminancePlane(data, n);
  const r = clampInt(Math.max(w, h) / BW_WINDOW_DIV, BW_WINDOW_MIN, BW_WINDOW_MAX);

  // imágenes integrales de gray y gray² (Float64: las sumas superan 2^24)
  const ii = new Float64Array((w + 1) * (h + 1));
  const ii2 = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let rs = 0;
    let rs2 = 0;
    const row = y * w;
    const irow = (y + 1) * (w + 1);
    const iprev = y * (w + 1);
    for (let x = 0; x < w; x++) {
      const g = gray[row + x];
      rs += g;
      rs2 += g * g;
      ii[irow + x + 1] = ii[iprev + x + 1] + rs;
      ii2[irow + x + 1] = ii2[iprev + x + 1] + rs2;
    }
  }

  const mask = new Uint8Array(n); // 1 = blanco, 0 = negro
  const stride = w + 1;
  for (let y = 0; y < h; y++) {
    const y1 = Math.max(0, y - r);
    const y2 = Math.min(h - 1, y + r);
    for (let x = 0; x < w; x++) {
      const x1 = Math.max(0, x - r);
      const x2 = Math.min(w - 1, x + r);
      const area = (y2 - y1 + 1) * (x2 - x1 + 1);
      const s = ii[(y2 + 1) * stride + x2 + 1] - ii[(y2 + 1) * stride + x1] - ii[y1 * stride + x2 + 1] + ii[y1 * stride + x1];
      const s2 =
        ii2[(y2 + 1) * stride + x2 + 1] -
        ii2[(y2 + 1) * stride + x1] -
        ii2[y1 * stride + x2 + 1] +
        ii2[y1 * stride + x1];
      const mean = s / area;
      const std = Math.sqrt(Math.max(0, s2 / area - mean * mean));
      const t = mean * (1 + BW_K * (std / BW_DYN_RANGE - 1));
      mask[y * w + x] = gray[y * w + x] > t ? 1 : 0;
    }
  }

  despeckle(mask, w, h);

  for (let i = 0, j = 0; i < n; i++, j += 4) {
    const v = mask[i] ? 255 : 0;
    data[j] = v;
    data[j + 1] = v;
    data[j + 2] = v;
  }
}

/** Limpia la máscara binaria: quita negros aislados y rellena huecos blancos. */
function despeckle(mask: Uint8Array, w: number, h: number): void {
  const src = mask.slice();
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      let blacks = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          if (src[yy * w + xx] === 0) blacks++;
        }
      }
      if (src[i] === 0 && blacks === 0) mask[i] = 1; // mota negra aislada → fuera
      else if (src[i] === 1 && blacks >= 8) mask[i] = 0; // hueco dentro de tinta → relleno
    }
  }
}

/**
 * "Gris mejorado": nivelado de iluminación (división por fondo estimado con blur
 * amplio) + ecualización de histograma + curva S suave con hombro blanco +
 * unsharp ligero. Salida gris R=G=B.
 */
function filterGrayEnhanced(data: Uint8ClampedArray, w: number, h: number): void {
  const n = w * h;
  const g = luminancePlane(data, n);

  // nivelado de iluminación: fondo estimado a baja resolución + división por él
  const bg = estimateBackground(g, w, h, GRAY_BG_RADIUS_DIV, GRAY_BG_RADIUS_MIN, GRAY_BG_RADIUS_MAX, GRAY_BG_PASSES, BG_ESTIMATE_MAX_SIDE);
  for (let i = 0; i < n; i++) {
    const gain = clampNum(255 / Math.max(bg[i], 20), 0.3, 4);
    g[i] = Math.min(255, g[i] * gain);
  }

  // ecualización de histograma sobre el gris ya nivelado
  const hist = new Uint32Array(256);
  for (let i = 0; i < n; i++) hist[clampInt(g[i], 0, 255)]++;
  const cdf = new Float64Array(256);
  let acc = 0;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    cdf[v] = acc;
  }
  const cdfMin = cdf[0];
  const denom = Math.max(1, n - cdfMin);
  const tone = buildToneLut(0.18, 0.02, 244);
  const lut = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v++) {
    const eq = Math.round(((cdf[v] - cdfMin) / denom) * 255);
    lut[v] = tone[clampInt(eq, 0, 255)];
  }
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    const v = lut[clampInt(g[i], 0, 255)];
    data[j] = v;
    data[j + 1] = v;
    data[j + 2] = v;
  }
  unsharpMask(data, w, h, GRAY_UNSHARP_AMOUNT, GRAY_UNSHARP_RADIUS);
}

/**
 * "Aclarar/Suave": suavizado ligero (blur caja r=1 por canal, reduce grano sin
 * matar el texto) + LUT de aclarado (mezcla lineal + gamma suave que levanta
 * sombras y medios). Conserva el color.
 */
function filterLightenSoft(data: Uint8ClampedArray, w: number, h: number): void {
  const n = w * h;
  const tmp = new Float32Array(n);
  for (let ch = 0; ch < 3; ch++) {
    const plane = new Float32Array(n);
    for (let i = 0, j = ch; i < n; i++, j += 4) plane[i] = data[j];
    boxBlurPlane(plane, tmp, w, h, LIGHTEN_BLUR_RADIUS);
    for (let i = 0, j = ch; i < n; i++, j += 4) data[j] = plane[i];
  }
  const invGamma = 1 / LIGHTEN_GAMMA;
  const lut = new Uint8ClampedArray(256);
  for (let v = 0; v <= 255; v++) {
    const t = v / 255;
    const g = Math.pow(t, invGamma);
    lut[v] = Math.round(clamp255(255 * (LIGHTEN_LINEAR_MIX * t + (1 - LIGHTEN_LINEAR_MIX) * g)));
  }
  for (let j = 0; j < data.length; j += 4) {
    data[j] = lut[data[j]];
    data[j + 1] = lut[data[j + 1]];
    data[j + 2] = lut[data[j + 2]];
  }
}

/**
 * Sliders manuales, SIEMPRE al final y sobre el resultado del preset (nunca
 * acumulados sobre otra salida): gamma → contraste (alrededor de 128) → brillo
 * en una única LUT, y nitidez con unsharp mask si sharpen > 0.
 */
function applyAdjustments(data: Uint8ClampedArray, w: number, h: number, adj?: AdjustmentsLocal): void {
  const brightness = clampNum(adj?.brightness ?? 0, -100, 100);
  const contrast = clampNum(adj?.contrast ?? 0, -100, 100);
  const sharpen = clampNum(adj?.sharpen ?? 0, 0, 100);
  const gamma = clampNum(adj?.gamma ?? 1, 0.2, 3);
  if (brightness === 0 && contrast === 0 && sharpen === 0 && gamma === 1) return;
  const cf = (100 + contrast) / 100;
  const invGamma = 1 / gamma;
  const lut = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v++) {
    const g = Math.pow(v / 255, invGamma) * 255;
    lut[v] = (g - 128) * cf + 128 + brightness * 1.28;
  }
  for (let i = 0; i < data.length; i += 4) {
    data[i] = lut[data[i]];
    data[i + 1] = lut[data[i + 1]];
    data[i + 2] = lut[data[i + 2]];
  }
  if (sharpen > 0) unsharpMask(data, w, h, (sharpen / 100) * 1.5, 2);
}

/* ==================== decodificación ==================== */

interface Decoded {
  bitmap: ImageBitmap;
  cnv: OffscreenCanvas;
  ctx: OffscreenCanvasRenderingContext2D;
  img: ImageData;
  w: number;
  h: number;
}

/** Decodifica el blob a ImageData escalado (nunca agranda) hasta maxSide. */
async function decodeScaled(blob: Blob, maxSide: number): Promise<Decoded> {
  const bitmap = await createImageBitmap(blob);
  try {
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const cnv = new OffscreenCanvas(w, h);
    const ctx = cnv.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('Canvas 2D no disponible en el worker');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bitmap, 0, 0, w, h);
    const img = ctx.getImageData(0, 0, w, h);
    return { bitmap, cnv, ctx, img, w, h };
  } catch (e) {
    bitmap.close();
    throw e;
  }
}

/* ==================== manejadores RPC ==================== */

serveWorker({
  'filters.ping': () => ({ ok: true, worker: 'filters', version: WORKER_VERSION }),

  'filters.list': () => ({
    worker: 'filters',
    version: WORKER_VERSION,
    presets: [
      { id: 'original', labelKey: 'filter.original', aliases: [] as string[] },
      { id: 'magic', labelKey: 'filter.color', aliases: ['color', 'scan'] },
      { id: 'bw', labelKey: 'filter.bw', aliases: ['bn', 'documento'] },
      { id: 'gray', labelKey: 'filter.gray', aliases: ['gris'] },
      { id: 'lighten', labelKey: 'filter.lighten', aliases: ['soft', 'aclarar', 'suave'] }
    ],
    adjustments: {
      brightness: { min: -100, max: 100, step: 1, default: 0 },
      contrast: { min: -100, max: 100, step: 1, default: 0 },
      sharpen: { min: 0, max: 100, step: 1, default: 0 },
      gamma: { min: 0.2, max: 3, step: 0.05, default: 1 }
    }
  }),

  'filters.apply': async (payload: ApplyFilterReq): Promise<ApplyFilterRes> => {
    const preset = normalizePreset(payload.filterId as FilterIdLocal);
    const maxW = payload.maxWidth ?? APPLY_MAX_WIDTH_DEFAULT;
    // los presets pesados se procesan como máximo a su cap interno (memoria móvil)
    const cap = preset === 'original' ? maxW : preset === 'bw' ? Math.min(maxW, BW_MAX_SIDE) : Math.min(maxW, HEAVY_MAX_SIDE);
    const d = await decodeScaled(payload.blob, cap);
    try {
      switch (preset) {
        case 'magic':
          filterMagic(d.img.data, d.w, d.h);
          break;
        case 'bw':
          filterBw(d.img.data, d.w, d.h);
          break;
        case 'gray':
          filterGrayEnhanced(d.img.data, d.w, d.h);
          break;
        case 'lighten':
          filterLightenSoft(d.img.data, d.w, d.h);
          break;
        case 'original':
        default:
          break;
      }
      // sliders manuales siempre al final, desde el mismo ImageData original
      applyAdjustments(d.img.data, d.w, d.h, payload.adjustments as AdjustmentsLocal | undefined);
      d.ctx.putImageData(d.img, 0, 0);
      const blob = await d.cnv.convertToBlob({ type: 'image/jpeg', quality: JPEG_QUALITY_DEFAULT });
      return { blob, width: d.w, height: d.h };
    } finally {
      d.bitmap.close();
    }
  },

  'filters.render': async (payload: RenderPageReq): Promise<RenderPageRes> => {
    // 1) Decodifica el blob (imagen procesada SIN rotación)
    const bitmap = await createImageBitmap(payload.blob);
    try {
      // 2) Escala según maxWidth; nunca agranda
      const maxW = payload.maxWidth ?? RENDER_MAX_WIDTH_DEFAULT;
      const scale = Math.min(1, maxW / Math.max(bitmap.width, bitmap.height));
      // 3) Dimensiones finales según rotación (90/270 intercambian ancho y alto)
      const swap = payload.rotation === 90 || payload.rotation === 270;
      const outW = Math.max(1, Math.round((swap ? bitmap.height : bitmap.width) * scale));
      const outH = Math.max(1, Math.round((swap ? bitmap.width : bitmap.height) * scale));

      // 4) Lienzo de salida con fondo blanco (JPEG no tiene canal alfa)
      const outCanvas = new OffscreenCanvas(outW, outH);
      const octx = outCanvas.getContext('2d');
      if (!octx) throw new Error('Canvas 2D no disponible en el worker');
      octx.fillStyle = '#ffffff';
      octx.fillRect(0, 0, outW, outH);

      // 5) Dibujar la imagen base rotada y escalada al tamaño final
      octx.save();
      octx.translate(outW / 2, outH / 2);
      octx.rotate((payload.rotation * Math.PI) / 180);
      octx.scale(scale, scale);
      octx.drawImage(bitmap, -bitmap.width / 2, -bitmap.height / 2);
      octx.restore();

      // 6) Anotaciones en espacio SIN rotar (coordenadas normalizadas 0..1 sobre la imagen original)
      for (const a of payload.annotations) {
        const rx = a.x * bitmap.width;
        const ry = a.y * bitmap.height;
        const rw = a.w * bitmap.width;
        const rh = a.h * bitmap.height;
        octx.save();
        octx.translate(outW / 2, outH / 2);
        octx.rotate((payload.rotation * Math.PI) / 180);
        octx.scale(scale, scale);
        octx.translate(-bitmap.width / 2, -bitmap.height / 2);
        if (a.type === 'redact') {
          octx.fillStyle = '#000';
          octx.fillRect(rx, ry, rw, rh);
        } else {
          const blob = payload.signatureBlobs[a.sigId];
          if (blob) {
            const sbmp = await createImageBitmap(blob);
            try {
              // Ajuste object-contain igual que en AnnotationLayer
              const sScale = Math.min(rw / Math.max(1, sbmp.width), rh / Math.max(1, sbmp.height));
              const dw = sbmp.width * sScale;
              const dh = sbmp.height * sScale;
              const dx = rx + (rw - dw) / 2;
              const dy = ry + (rh - dh) / 2;
              octx.drawImage(sbmp, dx, dy, dw, dh);
            } finally {
              sbmp.close();
            }
          }
        }
        octx.restore();
      }

      // 7) Marca de agua diagonal semitransparente centrada
      if (payload.watermark && payload.watermark.text) {
        const wm = payload.watermark;
        const fontSize = Math.max(14, Math.round(Math.max(outW, outH) / 12));
        octx.save();
        octx.globalAlpha = wm.opacity ?? 0.15;
        octx.fillStyle = '#808080';
        octx.font = `bold ${fontSize}px sans-serif`;
        octx.textAlign = 'center';
        octx.textBaseline = 'middle';
        octx.translate(outW / 2, outH / 2);
        octx.rotate(-Math.PI / 6);
        octx.fillText(wm.text, 0, 0);
        octx.restore();
      }

      // 8) Exportar a JPEG con la calidad indicada
      const out = await outCanvas.convertToBlob({
        type: 'image/jpeg',
        quality: payload.quality ?? RENDER_QUALITY_DEFAULT
      });
      return { blob: out, width: outW, height: outH };
    } finally {
      bitmap.close();
    }
  },

  'filters.thumb': async (payload: ThumbReq): Promise<ThumbRes> => {
    const bitmap = await createImageBitmap(payload.blob);
    try {
      const maxDim = payload.maxDim ?? THUMB_MAX_DIM_DEFAULT;
      const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
      const w = Math.max(1, Math.round(bitmap.width * scale));
      const h = Math.max(1, Math.round(bitmap.height * scale));
      const cnv = new OffscreenCanvas(w, h);
      const ctx = cnv.getContext('2d');
      if (!ctx) throw new Error('Canvas 2D no disponible en el worker');
      ctx.drawImage(bitmap, 0, 0, w, h);
      const blob = await cnv.convertToBlob({ type: 'image/jpeg', quality: THUMB_QUALITY_DEFAULT });
      return { blob, width: w, height: h };
    } finally {
      bitmap.close();
    }
  }
});
