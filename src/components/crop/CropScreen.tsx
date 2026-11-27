/* Editor de recorte "Ajustar Bordes" — restyling fiel al mockup Stitch
 * (stitch-designs/03-recorte): cabecera con X + título display, chips font-mono
 * (página de la cola + resultado de la detección automática + Reajustar/Guía),
 * polígono neón cian con glow y esquinas en disco, lupa 2.5× con etiqueta,
 * franja "Mejora y filtro óptico" (FilterStrip) y botonera inferior grande de
 * colores (Reescanear / Rotar 90° / Original) + CTA verde "Aplicar recorte".
 *
 * Recorte automático (PROMPT_MISTRAL §2): al abrir una captura SIN esquinas
 * guardadas se lanza la detección UNA vez (misma tubería que el botón
 * Reescanear, en silencio); si no hay confianza, el marco queda en la foto
 * completa para ajuste manual.
 *
 * Funcionalidad (contratos preservados): procesa SIEMPRE la primera página de
 * la cola (store.cropQueue) sobre el blob original (raw o re-recorte de una
 * página ready); al aplicar hace warp de perspectiva REAL + miniatura y guarda
 * en la BD junto con el filterId elegido y la rotación. Corner points en px de
 * la imagen ORIGINAL (fac.x/y), Pointer Events con captura y radio de golpe
 * táctil ≥ 44 px.
 *
 * ARREGLOS de esta sesión (fallos reportados):
 * - "no escanea nada": la detección corría EN EL HILO PRINCIPAL y se
 *   descartaba con una carrera a 1,2 s que el decode del JPEG en móvil siempre
 *   perdía → ahora detecta en detect.worker vía RPC (sin carrera; fallback en
 *   proceso sólo si el worker falla) y el warp es una homografía inversa real
 *   (no un simple recorte de caja) ejecutada en un worker Blob autocontenido.
 * - Botonera inferior grande y de colores: Reescanear / Rotar 90° / Original
 *   (h-14) + CTA "Aplicar recorte" (h-16) con gradiente y glow. */
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Button, EmptyState, Spinner } from '../common/ui';
import { useStore } from '../../lib/store';
import { getPage, updatePage } from '../../lib/db';
import { detectCorners, warpPerspective } from '../../lib/detectClient';
import { makeThumb } from '../../lib/filtersClient';
import { createWorkerClient, type WorkerClient } from '../../lib/rpc';
import { t } from '../../lib/i18n';
import { FilterStrip } from './FilterStrip';
import type { Corners, DetectCornersRes, DocPage, FilterId, Pt, Rotation, WarpRes } from '../../types';

/** Radio de captura de un asa en px CSS (diámetro táctil ≥ 68 px ≥ 44 px exigidos). */
const HANDLE_HIT_R = 34;
/** Diámetro CSS de la lupa. */
const MAG_SIZE = 132;
/** Aumento de la lupa respecto a la vista ajustada a la pantalla (etiqueta "2.5×"). */
const MAG_ZOOM = 2.5;

/* Etiquetas locales de la botonera (i18n.ts tiene agente dueño: los textos
 * nuevos se definen aquí). */
const LBL_RESCAN = 'Reescanear';
const LBL_ROTATE = 'Rotar 90°';
const LBL_ORIGINAL = 'Original';

/**
 * Código autocontenido del worker de warp de perspectiva REAL (homografía
 * inversa dst→src + muestreo bilineal), servido desde un Blob porque no se
 * pueden añadir ficheros de worker nuevos. Recibe { id, payload: { blob,
 * corners (tl,tr,br,bl en px de la imagen), maxWidth } } y responde
 * { id, ok, result: { blob, width, height } } con el documento rectificado.
 */
const WARP_WORKER_SRC = `
'use strict';
self.onmessage = function (ev) {
  var msg = ev.data || {};
  var p = msg.payload || msg;
  function fail(e) { self.postMessage({ id: msg.id, ok: false, error: String((e && e.message) || e) }); }
  createImageBitmap(p.blob).then(function (bmp) {
    try {
      var srcW = bmp.width, srcH = bmp.height;
      var c = p.corners;
      var maxW = p.maxWidth || 2400;
      function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }
      // Tamaño de salida = longitudes reales de los lados del cuadrilátero (aspecto del papel).
      var outW = Math.max(32, Math.round(Math.max(dist(c[0], c[1]), dist(c[3], c[2]))));
      var outH = Math.max(32, Math.round(Math.max(dist(c[0], c[3]), dist(c[1], c[2]))));
      var longSide = Math.max(outW, outH);
      if (longSide > maxW) { var f = maxW / longSide; outW = Math.max(32, Math.round(outW * f)); outH = Math.max(32, Math.round(outH * f)); }
      // Homografía dst→src: cada píxel (u,v) de salida se proyecta a la foto.
      var u = [0, outW - 1, outW - 1, 0], v = [0, 0, outH - 1, outH - 1];
      var x = [c[0].x, c[1].x, c[2].x, c[3].x], y = [c[0].y, c[1].y, c[2].y, c[3].y];
      var A = [], B = [];
      for (var i = 0; i < 4; i++) {
        A.push([u[i], v[i], 1, 0, 0, 0, -u[i] * x[i], -v[i] * x[i]]); B.push(x[i]);
        A.push([0, 0, 0, u[i], v[i], 1, -u[i] * y[i], -v[i] * y[i]]); B.push(y[i]);
      }
      var N = 8;
      for (var col = 0; col < N; col++) {
        var piv = col, mx = Math.abs(A[col][col]);
        for (var r = col + 1; r < N; r++) { var val = Math.abs(A[r][col]); if (val > mx) { mx = val; piv = r; } }
        if (piv !== col) { var t = A[col]; A[col] = A[piv]; A[piv] = t; var tb = B[col]; B[col] = B[piv]; B[piv] = tb; }
        var dg = A[col][col] || 1e-12;
        for (var r2 = col + 1; r2 < N; r2++) { var f2 = A[r2][col] / dg; for (var k = col; k < N; k++) A[r2][k] -= f2 * A[col][k]; B[r2] -= f2 * B[col]; }
      }
      var h = new Float64Array(9);
      for (var row = N - 1; row >= 0; row--) { var s = B[row]; for (var k2 = row + 1; k2 < N; k2++) s -= A[row][k2] * h[k2]; h[row] = s / (A[row][row] || 1e-12); }
      h[8] = 1;
      var sc = new OffscreenCanvas(srcW, srcH);
      var sctx = sc.getContext('2d');
      sctx.drawImage(bmp, 0, 0);
      var src = sctx.getImageData(0, 0, srcW, srcH).data;
      var oc = new OffscreenCanvas(outW, outH);
      var octx = oc.getContext('2d');
      var out = octx.createImageData(outW, outH);
      var od = out.data;
      var h0 = h[0], h1 = h[1], h2 = h[2], h3 = h[3], h4 = h[4], h5 = h[5], h6 = h[6], h7 = h[7], h8 = h[8];
      for (var v2 = 0; v2 < outH; v2++) {
        for (var u2 = 0; u2 < outW; u2++) {
          var w = h6 * u2 + h7 * v2 + h8;
          var sx = (h0 * u2 + h1 * v2 + h2) / w;
          var sy = (h3 * u2 + h4 * v2 + h5) / w;
          var di = (v2 * outW + u2) * 4;
          if (sx < 0 || sy < 0 || sx >= srcW - 1 || sy >= srcH - 1) {
            // fuera de la foto (borde por redondeo): papel blanco
            od[di] = 255; od[di + 1] = 255; od[di + 2] = 255; od[di + 3] = 255;
            continue;
          }
          var x0 = Math.floor(sx), y0 = Math.floor(sy);
          var fx = sx - x0, fy = sy - y0;
          var i00 = (y0 * srcW + x0) * 4;
          var i10 = i00 + 4;
          var i01 = i00 + srcW * 4;
          var i11 = i01 + 4;
          for (var ch = 0; ch < 3; ch++) {
            var top = src[i00 + ch] * (1 - fx) + src[i10 + ch] * fx;
            var bot = src[i01 + ch] * (1 - fx) + src[i11 + ch] * fx;
            od[di + ch] = top * (1 - fy) + bot * fy;
          }
          od[di + 3] = 255;
        }
      }
      octx.putImageData(out, 0, 0);
      oc.convertToBlob({ type: 'image/jpeg', quality: 0.94 }).then(function (ob) {
        bmp.close();
        self.postMessage({ id: msg.id, ok: true, result: { blob: ob, width: outW, height: outH } }, [ob]);
      }, fail);
    } catch (e) { fail(e); }
  }, fail);
};
`;

/** Timeout de seguridad para llamadas RPC a workers (la UI nunca se cuelga). */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error('Worker timeout')), ms);
    promise.then(
      (v) => {
        window.clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        window.clearTimeout(timer);
        reject(e as Error);
      }
    );
  });
}

let detectWorkerClient: WorkerClient | null = null;
/** Cliente RPC al worker de detección (src/workers/detect.worker.ts vía Vite). */
function getDetectWorker(): WorkerClient {
  if (!detectWorkerClient) {
    detectWorkerClient = createWorkerClient(
      () => new Worker(new URL('../../workers/detect.worker.ts', import.meta.url), { type: 'module' })
    );
  }
  return detectWorkerClient;
}

let warpWorkerClient: WorkerClient | null = null;
/** Cliente RPC al worker de warp REAL (código inline servido desde un Blob). */
function getWarpWorker(): WorkerClient {
  if (!warpWorkerClient) {
    const url = URL.createObjectURL(new Blob([WARP_WORKER_SRC], { type: 'text/javascript' }));
    warpWorkerClient = createWorkerClient(() => new Worker(url));
  }
  return warpWorkerClient;
}

/**
 * Detección de esquinas SIEMPRE fuera del hilo principal (detect.worker vía
 * RPC). Antes se lanzaba en proceso y se descartaba con una carrera a 1,2 s:
 * en móvil el decode del JPEG tardaba más y la detección siempre perdía →
 * "no detecta el documento ni recorta". Si el worker falla, último recurso en
 * proceso (detectClient), también SIN carrera.
 */
async function detectCornersOffMain(blob: Blob): Promise<DetectCornersRes> {
  try {
    return await withTimeout(getDetectWorker().call<DetectCornersRes>('detect.corners', { blob }), 20000);
  } catch {
    return detectCorners({ blob });
  }
}

/**
 * Warp de perspectiva REAL (rectifica el documento, no sólo recorta la caja
 * envolvente como hacía detectClient.warpPerspective) ejecutado en un worker.
 * Fallback al warp bbox de detectClient si el worker blob no arranca: la app
 * nunca se bloquea.
 */
async function warpPerspectiveReal(blob: Blob, corners: Corners, maxWidth: number): Promise<WarpRes> {
  try {
    return await withTimeout(getWarpWorker().call<WarpRes>('warp', { blob, corners, maxWidth }), 45000);
  } catch {
    return warpPerspective({ blob, corners, maxWidth });
  }
}

type Phase = 'loading' | 'edit' | 'empty';

/**
 * Vista del lienzo: escala imagen→pantalla, centro del letterbox, rotación
 * aplicada a la previsualización y dimensiones del bitmap.
 */
interface View {
  cx: number;
  cy: number;
  scale: number;
  rot: Rotation;
  iw: number;
  ih: number;
}

const EMPTY_VIEW: View = { cx: 0, cy: 0, scale: 0, rot: 0, iw: 1, ih: 1 };

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

/** Rota un vector (relativo al centro de la imagen) `rot` grados en sentido horario. */
function rotVec(dx: number, dy: number, rot: Rotation): [number, number] {
  switch (rot) {
    case 90:
      return [-dy, dx];
    case 180:
      return [-dx, -dy];
    case 270:
      return [dy, -dx];
    default:
      return [dx, dy];
  }
}

/** Convierte un punto del espacio de imagen al del lienzo (CSS px). */
function imgToCanvas(p: Pt, v: View): Pt {
  const [dx, dy] = rotVec(p.x - v.iw / 2, p.y - v.ih / 2, v.rot);
  return { x: v.cx + dx * v.scale, y: v.cy + dy * v.scale };
}

/** Inversa de imgToCanvas: punto del lienzo → espacio de imagen (null si sin vista). */
function canvasToImg(x: number, y: number, v: View): Pt | null {
  if (v.scale <= 0) return null;
  const inv: Rotation = v.rot === 90 ? 270 : v.rot === 270 ? 90 : v.rot;
  const [rx, ry] = rotVec((x - v.cx) / v.scale, (y - v.cy) / v.scale, inv);
  return { x: v.iw / 2 + rx, y: v.ih / 2 + ry };
}

/** Esquinas por defecto cuando no hay borde externo detectado: foto completa sin cortar nada. */
function defaultCorners(w: number, h: number): Corners {
  return [
    { x: 0, y: 0 },
    { x: w, y: 0 },
    { x: w, y: h },
    { x: 0, y: h }
  ];
}

export default function CropScreen() {
  const queue = useStore((s) => s.cropQueue);
  const pageId = queue[0] ?? null;

  const [phase, setPhase] = useState<Phase>('loading');
  const [page, setPage] = useState<DocPage | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [tick, setTick] = useState(0);
  /** rotación de la página (se guarda con el recorte; PageView la aplica al render) */
  const [rot, setRot] = useState<Rotation>(0);
  /** cuadrícula guía sobre el papel (toggle "Guía") */
  const [guideOn, setGuideOn] = useState(true);
  /** filtro que se guardará junto al recorte (franja inferior): 'original' por defecto para máxima nitidez natural */
  const [filterSel, setFilterSel] = useState<FilterId>('original');
  /** resultado de la última detección automática (null = ajuste manual) */
  const [detection, setDetection] = useState<{ confidence: number | null } | null>(null);
  /** páginas ya aplicadas en esta sesión de lote (chip "Pág. n de m") */
  const processedRef = useRef(0);
  /** id de la página cuya auto-detección ya se lanzó (UNA vez por captura) */
  const autoDetectedRef = useRef<string | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const magRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<ImageBitmap | null>(null);
  const cornersRef = useRef<Corners | null>(null);
  const viewRef = useRef<View>(EMPTY_VIEW);
  const facRef = useRef({ x: 1, y: 1 });
  const baseRef = useRef<{ img: ImageBitmap; key: string; canvas: HTMLCanvasElement } | null>(null);
  const dragRef = useRef<number | null>(null);
  const dragIdRef = useRef<number | null>(null);
  const rafRef = useRef(0);
  /** id de la página cargada en el lienzo (descarta resultados tardíos). */
  const pageIdRef = useRef<string | null>(null);
  /** secuencia para descartar detecciones supersadas por una más reciente. */
  const detectSeqRef = useRef(0);

  /* ---------- carga: procesa SIEMPRE la cabeza de la cola ---------- */

  useEffect(() => {
    let cancelled = false;
    let localBmp: ImageBitmap | null = null;
    setPhase('loading');
    setPage(null);
    imgRef.current = null;
    cornersRef.current = null;
    baseRef.current = null;
    (async () => {
      try {
        pageIdRef.current = pageId;
        if (!pageId) {
          setPhase('empty');
          return;
        }
        const p = await getPage(pageId);
        if (cancelled) return;
        if (!p) {
          // página eliminada fuera de esta pantalla: se salta y continúa el lote
          const st = useStore.getState();
          if (st.cropQueue[0] === pageId) {
            processedRef.current += 1;
            st.popCropQueue();
          }
          setPhase('empty');
          return;
        }
        const bmp = await createImageBitmap(p.originalBlob);
        if (cancelled) {
          bmp.close();
          return;
        }
        // trabajo en px del bitmap; el contrato de Corners usa px de la imagen original
        const fx = p.originalWidth > 0 ? bmp.width / p.originalWidth : 1;
        const fy = p.originalHeight > 0 ? bmp.height / p.originalHeight : 1;
        facRef.current = { x: fx, y: fy };
        cornersRef.current = p.corners
          ? (p.corners.map((c) => ({ x: c.x * fx, y: c.y * fy })) as Corners)
          : defaultCorners(bmp.width, bmp.height);
        localBmp = bmp;
        imgRef.current = bmp;
        setRot(p.rotation);
        setFilterSel(p.filterId);
        setDetection(null);
        setPage(p);
        setPhase('edit');
      } catch (err) {
        console.error('CropScreen: no se pudo cargar la página', err);
        setPhase('empty');
      }
    })();
    return () => {
      cancelled = true;
      if (pageIdRef.current === pageId) pageIdRef.current = null;
      if (localBmp) localBmp.close();
    };
  }, [pageId]);

  /* ---------- dibujo del lienzo (papel rotado + guía + polígono neón + asas) ---------- */

  const drawScene = useCallback(() => {
    try {
      const canvas = canvasRef.current;
      const bmp = imgRef.current;
      const cs = cornersRef.current;
      if (!canvas || !bmp || !cs) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const dpr = Math.max(1, window.devicePixelRatio || 1);
      const cw = canvas.clientWidth;
      const ch = canvas.clientHeight;
      if (cw < 2 || ch < 2) return;
      if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
        canvas.width = Math.round(cw * dpr);
        canvas.height = Math.round(ch * dpr);
      }
      // letterbox de la imagen (rotada si procede) al lienzo
      const rw = rot % 180 === 0 ? bmp.width : bmp.height;
      const rh = rot % 180 === 0 ? bmp.height : bmp.width;
      const s = Math.min(cw / rw, ch / rh);
      viewRef.current = { cx: cw / 2, cy: ch / 2, scale: s, rot, iw: bmp.width, ih: bmp.height };
      // imagen pre-escalada en caché (se reconstruye si cambia imagen/tamaño/rotación)
      const key = `${bmp.width}x${bmp.height}|${cw}x${ch}|${dpr}|${rot}`;
      let base = baseRef.current;
      if (!base || base.img !== bmp || base.key !== key) {
        const bc = document.createElement('canvas');
        bc.width = Math.round(cw * dpr);
        bc.height = Math.round(ch * dpr);
        const bctx = bc.getContext('2d');
        if (!bctx) return;
        bctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        // fondo estudio oscuro + backlight cian sutil (mockup)
        bctx.fillStyle = '#070b12';
        bctx.fillRect(0, 0, cw, ch);
        const glow = bctx.createRadialGradient(cw / 2, ch * 0.45, 0, cw / 2, ch * 0.45, Math.max(cw, ch) * 0.62);
        glow.addColorStop(0, 'rgba(0,210,255,0.07)');
        glow.addColorStop(1, 'rgba(0,210,255,0)');
        bctx.fillStyle = glow;
        bctx.fillRect(0, 0, cw, ch);
        bctx.save();
        bctx.translate(cw / 2, ch / 2);
        bctx.rotate((rot * Math.PI) / 180);
        bctx.drawImage(bmp, -(bmp.width * s) / 2, -(bmp.height * s) / 2, bmp.width * s, bmp.height * s);
        bctx.restore();
        base = { img: bmp, key, canvas: bc };
        baseRef.current = base;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cw, ch);
      ctx.drawImage(base.canvas, 0, 0, cw, ch);
      // zona semi-transparente fuera del polígono
      const v = viewRef.current;
      const pts = cs.map((c) => imgToCanvas(c, v));
      ctx.beginPath();
      ctx.rect(0, 0, cw, ch);
      for (let i = 0; i < pts.length; i++) {
        if (i === 0) ctx.moveTo(pts[i].x, pts[i].y);
        else ctx.lineTo(pts[i].x, pts[i].y);
      }
      ctx.closePath();
      ctx.fillStyle = 'rgba(0,0,0,0.55)';
      ctx.fill('evenodd');
      // cuadrícula guía (toggle "Guía"): rejilla 6×6 sutil sobre todo el visor
      if (guideOn) {
        ctx.save();
        ctx.strokeStyle = 'rgba(255,255,255,0.09)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (let i = 1; i < 6; i++) {
          const gx = (cw * i) / 6;
          const gy = (ch * i) / 6;
          ctx.moveTo(gx, 0);
          ctx.lineTo(gx, ch);
          ctx.moveTo(0, gy);
          ctx.lineTo(cw, gy);
        }
        ctx.stroke();
        ctx.restore();
      }
      // borde del polígono: neón cian con glow + tinte interior (mockup)
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
      ctx.closePath();
      ctx.fillStyle = 'rgba(0,210,255,0.07)';
      ctx.fill();
      ctx.save();
      ctx.shadowColor = 'rgba(0,210,255,0.9)';
      ctx.shadowBlur = 10;
      ctx.strokeStyle = '#00d2ff';
      ctx.lineWidth = 2.5;
      ctx.stroke();
      ctx.restore();
      // asas en disco cian con punto blanco central (captura ≥ 44 px por HANDLE_HIT_R)
      for (let i = 0; i < pts.length; i++) {
        const R = dragIdx === i ? 19 : 16;
        const active = dragIdx === i;
        ctx.save();
        ctx.shadowColor = 'rgba(0,210,255,0.85)';
        ctx.shadowBlur = active ? 22 : 14;
        ctx.beginPath();
        ctx.arc(pts[i].x, pts[i].y, R, 0, Math.PI * 2);
        ctx.fillStyle = '#00d2ff';
        ctx.fill();
        ctx.restore();
        ctx.beginPath();
        ctx.arc(pts[i].x, pts[i].y, R * 0.52, 0, Math.PI * 2);
        ctx.fillStyle = '#0b0f17';
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = 'rgba(0,210,255,0.9)';
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(pts[i].x, pts[i].y, R * 0.2, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
      }
    } catch {
      /* el bitmap pudo cerrarse entre render y limpieza: se ignora el fotograma */
    }
  }, [dragIdx, guideOn, rot]);

  const scheduleDraw = useCallback(() => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      drawScene();
    });
  }, [drawScene]);

  useEffect(
    () => () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    },
    []
  );

  /* ---------- lupa: canvas secundario arriba a la derecha (2.5×) ---------- */

  const drawMagnifier = useCallback((pos: Pt) => {
    try {
      const mag = magRef.current;
      const bmp = imgRef.current;
      const v = viewRef.current;
      if (!mag || !bmp || v.scale <= 0) return;
      const dpr = Math.max(1, window.devicePixelRatio || 1);
      if (mag.width !== Math.round(MAG_SIZE * dpr)) {
        mag.width = Math.round(MAG_SIZE * dpr);
        mag.height = Math.round(MAG_SIZE * dpr);
      }
      const ctx = mag.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, MAG_SIZE, MAG_SIZE);
      // radio de la región fuente en px de imagen → aumento efectivo MAG_ZOOM ×
      const srcR = MAG_SIZE / (MAG_ZOOM * 2 * v.scale);
      const sx = clamp(pos.x - srcR, 0, Math.max(0, bmp.width - srcR * 2));
      const sy = clamp(pos.y - srcR, 0, Math.max(0, bmp.height - srcR * 2));
      ctx.save();
      ctx.beginPath();
      ctx.arc(MAG_SIZE / 2, MAG_SIZE / 2, MAG_SIZE / 2 - 2, 0, Math.PI * 2);
      ctx.clip();
      ctx.fillStyle = '#0b0f17';
      ctx.fillRect(0, 0, MAG_SIZE, MAG_SIZE);
      // mismo giro que la previsualización para que el papel "cuadre" con el lienzo
      ctx.translate(MAG_SIZE / 2, MAG_SIZE / 2);
      ctx.rotate((v.rot * Math.PI) / 180);
      ctx.drawImage(bmp, sx, sy, srcR * 2, srcR * 2, -MAG_SIZE / 2, -MAG_SIZE / 2, MAG_SIZE, MAG_SIZE);
      ctx.restore();
      // retícula central: cruz + anillo, cian con glow (mockup)
      ctx.save();
      ctx.shadowColor = 'rgba(0,210,255,0.8)';
      ctx.shadowBlur = 4;
      ctx.strokeStyle = 'rgba(0,210,255,0.9)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(MAG_SIZE / 2 - 12, MAG_SIZE / 2);
      ctx.lineTo(MAG_SIZE / 2 + 12, MAG_SIZE / 2);
      ctx.moveTo(MAG_SIZE / 2, MAG_SIZE / 2 - 12);
      ctx.lineTo(MAG_SIZE / 2, MAG_SIZE / 2 + 12);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(MAG_SIZE / 2, MAG_SIZE / 2, 8, 0, Math.PI * 2);
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.restore();
    } catch {
      /* ignorar */
    }
  }, []);

  /* ---------- interacción con las asas (Pointer Events + capture) ---------- */

  const onPointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (busy || dragRef.current !== null) return;
    const cs = cornersRef.current;
    const v = viewRef.current;
    if (!cs || v.scale <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    let best = -1;
    let bestDist = HANDLE_HIT_R;
    for (let i = 0; i < cs.length; i++) {
      const p = imgToCanvas(cs[i], v);
      const d = Math.hypot(p.x - px, p.y - py);
      if (d < bestDist) {
        bestDist = d;
        best = i;
      }
    }
    if (best < 0) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* sin captura: el arrastre sigue funcionando dentro del lienzo */
    }
    dragIdRef.current = e.pointerId;
    dragRef.current = best;
    setDragIdx(best);
    drawMagnifier(cs[best]);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const idx = dragRef.current;
    if (idx === null) return;
    const cs = cornersRef.current;
    const v = viewRef.current;
    const bmp = imgRef.current;
    if (!cs || !bmp || v.scale <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const p = canvasToImg(e.clientX - rect.left, e.clientY - rect.top, v);
    if (!p) return;
    const next = [...cs] as Corners;
    next[idx] = { x: clamp(p.x, 0, bmp.width), y: clamp(p.y, 0, bmp.height) };
    cornersRef.current = next;
    drawMagnifier(next[idx]);
    scheduleDraw();
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (dragIdRef.current !== e.pointerId) return;
    dragIdRef.current = null;
    dragRef.current = null;
    setDragIdx(null);
  };

  /* ---------- redibujado por tamaño / cambios programáticos ---------- */

  useEffect(() => {
    drawScene();
  }, [phase, size, tick, dragIdx, drawScene]);

  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect;
      if (!r) return;
      setSize((prev) =>
        Math.abs(prev.w - r.width) < 1 && Math.abs(prev.h - r.height) < 1
          ? prev
          : { w: r.width, h: r.height }
      );
    });
    ro.observe(wrap);
    return () => ro.disconnect();
  }, []);

  /* ---------- acciones ---------- */

  /** Detección automática compartida (botón "Auto" y auto-detección al abrir).
   * Es la MISMA tubería: detecta esquinas sobre el blob original y coloca el
   * marco; con `silent` (apertura automática) no lanza toasts. Marca el ref
   * `autoDetectedRef` para que el intento sea UNA sola vez por página. */
  const runAutoDetect = useCallback(
    async (target: DocPage, opts?: { silent?: boolean }) => {
      const bmp = imgRef.current;
      if (!bmp || busy) return;
      autoDetectedRef.current = target.id;
      if (!opts?.silent) setBusy(t('crop.detecting'));
      const runId = ++detectSeqRef.current;
      try {
        // Detección en el WORKER vía RPC: antes corría en el hilo principal y
        // una carrera a 1,2 s la descartaba siempre en móvil (el decode del
        // JPEG tarda más) → el marco quedaba en la foto completa.
        const res = await detectCornersOffMain(target.originalBlob);
        // resultado tardío/supersado o página ya cambiada: se ignora
        if (runId !== detectSeqRef.current || pageIdRef.current !== target.id) return;
        if (res.corners) {
          const f = facRef.current;
          const c = res.corners;
          cornersRef.current = [
            { x: clamp(c[0].x * f.x, 0, bmp.width), y: clamp(c[0].y * f.y, 0, bmp.height) },
            { x: clamp(c[1].x * f.x, 0, bmp.width), y: clamp(c[1].y * f.y, 0, bmp.height) },
            { x: clamp(c[2].x * f.x, 0, bmp.width), y: clamp(c[2].y * f.y, 0, bmp.height) },
            { x: clamp(c[3].x * f.x, 0, bmp.width), y: clamp(c[3].y * f.y, 0, bmp.height) }
          ];
          const conf =
            'confidence' in res && typeof res.confidence === 'number' && Number.isFinite(res.confidence)
              ? res.confidence
              : null;
          setDetection({ confidence: conf });
          setTick((n) => n + 1);
        } else {
          // sin borde externo claro: deja la foto completa (0..w, 0..h) lista para aplicar con 1 toque sin ajustar líneas
          cornersRef.current = defaultCorners(bmp.width, bmp.height);
          setDetection(null);
          setTick((n) => n + 1);
          if (!opts?.silent) {
            useStore.getState().toast('Foto completa seleccionada (puedes arrastrar las esquinas si quieres recortar)');
          }
        }
      } catch (err) {
        if (!opts?.silent) {
          useStore.getState().toast(String((err as Error).message ?? err), 'error');
        }
      } finally {
        if (!opts?.silent) setBusy(null);
      }
    },
    [busy]
  );

  const handleAuto = useCallback(() => {
    if (page) void runAutoDetect(page);
  }, [page, runAutoDetect]);

  /* PROMPT_MISTRAL §2 — recorte automático al abrir: si la captura aún no
   * tiene esquinas guardadas (raw) se lanza la auto-detección UNA vez. Las
   * páginas de re-crop SÍ tienen `corners` y no se re-detectan. */
  useEffect(() => {
    if (phase !== 'edit' || !page || page.corners) return;
    if (autoDetectedRef.current === page.id) return;
    void runAutoDetect(page, { silent: true });
  }, [phase, page, runAutoDetect]);

  const handleReset = useCallback(() => {
    const bmp = imgRef.current;
    if (!bmp) return;
    cornersRef.current = [
      { x: 0, y: 0 },
      { x: bmp.width, y: 0 },
      { x: bmp.width, y: bmp.height },
      { x: 0, y: bmp.height }
    ];
    setTick((n) => n + 1);
  }, []);

  const handleRotate = useCallback(() => {
    if (busy) return;
    setRot((r) => ((r + 90) % 360) as Rotation);
  }, [busy]);

  const handleApply = useCallback(async () => {
    const p = page;
    const cs = cornersRef.current;
    const bmp = imgRef.current;
    if (!p || !cs || !bmp || busy) return;
    setBusy(t('common.processing'));
    try {
      // el contrato de Corners es en px de la imagen ORIGINAL (independiente de la rotación)
      const f = facRef.current;
      const out: Corners = [
        { x: Math.round(cs[0].x / f.x), y: Math.round(cs[0].y / f.y) },
        { x: Math.round(cs[1].x / f.x), y: Math.round(cs[1].y / f.y) },
        { x: Math.round(cs[2].x / f.x), y: Math.round(cs[2].y / f.y) },
        { x: Math.round(cs[3].x / f.x), y: Math.round(cs[3].y / f.y) }
      ];
      // Warp de perspectiva REAL en worker (homografía inversa + bilinear):
      // la página resultante sale rectificada, no con la caja envolvente.
      const res = await warpPerspectiveReal(p.originalBlob, out, 2400);
      // se guarda el recorte JUNTO con el filtro elegido y la rotación de la página
      await updatePage(p.id, {
        processedBlob: res.blob,
        processedWidth: res.width,
        processedHeight: res.height,
        corners: out,
        filterId: filterSel,
        rotation: rot,
        status: 'ready'
      });
      try {
        const thumb = await makeThumb({ blob: res.blob, maxDim: 1200, quality: 0.9 });
        await updatePage(p.id, { thumbBlob: thumb.blob });
      } catch {
        /* la miniatura es opcional: la página ya está guardada como ready */
      }
      const st = useStore.getState();
      if (st.cropQueue.length > 1) {
        processedRef.current += 1;
        st.popCropQueue(); // Siguiente página: el efecto de carga toma la nueva cabeza
      } else {
        st.navigate({ name: 'doc', docId: p.docId }); // Finalizar lote → documento
      }
    } catch (err) {
      useStore.getState().toast(String((err as Error).message ?? err), 'error');
    } finally {
      setBusy(null);
    }
  }, [page, busy, filterSel, rot]);

  /* ---------- render ---------- */

  const remaining = queue.length;
  // CTA honesta con la cola de lote: mientras queden páginas avanza ("Siguiente
  // página"), en la última de un lote finaliza y con una página suelta aplica.
  const ctaLabel =
    remaining > 1
      ? t('crop.nextPage', { n: remaining - 1 })
      : processedRef.current > 0
        ? t('crop.finishBatch')
        : t('crop.apply');

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-surface text-[#dde2f5]">
      {/* Cabecera: cerrar (X) + título display (mockup) */}
      <header className="z-30 shrink-0 bg-[#080e1b]/95 pt-safe shadow-[0_1px_8px_rgba(0,0,0,0.45)] backdrop-blur">
        <div className="flex h-14 items-center gap-1 px-2">
          <button
            type="button"
            aria-label={t('common.close')}
            onClick={() => useStore.getState().back()}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-zinc-100 transition-colors hover:bg-zinc-800/70 active:bg-zinc-700"
          >
            <svg viewBox="0 0 24 24" className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <path d="M6 6l12 12M18 6L6 18" strokeLinecap="round" />
            </svg>
          </button>
          <h1 className="min-w-0 flex-1 truncate px-1 text-center font-display text-xl font-bold tracking-tight">
            {t('crop.title')}
          </h1>
          <span aria-hidden="true" className="h-11 w-11 shrink-0" />
        </div>
      </header>

      <div ref={wrapRef} className="flex min-h-0 flex-1 flex-col">
        {phase === 'edit' && page ? (
          <>
            {/* Chips de estado + Reajustar/Guía (font-mono, mockup) */}
            <div className="z-20 flex shrink-0 items-center justify-between gap-2 bg-[#080e1b] px-4 pb-2 pt-1">
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="shrink-0 rounded-full bg-[#1a202d] px-2 py-1 font-mono text-[10px] font-semibold uppercase tracking-wider text-accent">
                  Pág. {processedRef.current + 1} de {processedRef.current + remaining}
                </span>
                <span className="flex min-w-0 items-center gap-1.5 font-mono text-[10px] tracking-wide text-zinc-400">
                  {detection ? (
                    <>
                      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-neon-green shadow-[0_0_6px_rgba(125,255,162,0.8)]" />
                      <span className="truncate">
                        {detection.confidence != null
                          ? `Detección auto: ${(detection.confidence * 100).toFixed(1)}%`
                          : 'Detección auto'}
                      </span>
                    </>
                  ) : (
                    <>
                      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-neon-amber" />
                      <span className="truncate">Ajuste manual</span>
                    </>
                  )}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setGuideOn((g) => !g)}
                  disabled={!!busy}
                  aria-pressed={guideOn}
                  className={`flex items-center gap-1 rounded-lg px-2.5 py-1.5 font-mono text-[11px] font-semibold transition-colors active:scale-95 disabled:opacity-40 ${
                    guideOn
                      ? 'bg-accent-soft text-accent ring-1 ring-accent/40'
                      : 'bg-[#242a38] text-zinc-200 hover:bg-[#333947]'
                  }`}
                >
                  <svg
                    viewBox="0 0 24 24"
                    className="h-4 w-4"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    aria-hidden="true"
                  >
                    <rect x="3.5" y="3.5" width="17" height="17" rx="1.5" />
                    <path d="M9.2 3.5v17M14.8 3.5v17M3.5 9.2h17M3.5 14.8h17" />
                  </svg>
                  {t('camera.grid')}
                </button>
              </div>
            </div>

            {/* Lienzo de precisión (estudio oscuro + backlight) */}
            <div className="relative min-h-0 flex-1 bg-[#070b12]">
              <canvas
                ref={canvasRef}
                className="absolute inset-0 h-full w-full cursor-crosshair touch-none select-none"
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={onPointerUp}
              />
              <p className="pointer-events-none absolute bottom-2 left-1/2 z-10 -translate-x-1/2 whitespace-nowrap rounded-full bg-black/55 px-3 py-1 font-mono text-[10px] tracking-wide text-zinc-400">
                {t('crop.hint')}
              </p>
              {/* Lupa circular con borde cian y etiqueta de aumento */}
              <div
                className={`pointer-events-none absolute right-3 top-3 z-10 transition-opacity duration-150 ${
                  dragIdx !== null ? 'opacity-100' : 'opacity-0'
                }`}
              >
                <canvas
                  ref={magRef}
                  width={MAG_SIZE}
                  height={MAG_SIZE}
                  className="h-[132px] w-[132px] rounded-full border-2 border-accent bg-[#0b0f17] shadow-neon"
                />
                <span className="absolute bottom-1 left-1/2 -translate-x-1/2 rounded bg-[#080e1b]/90 px-1.5 py-0.5 font-mono text-[9px] font-semibold tracking-widest text-accent">
                  2.5×
                </span>
              </div>
              {busy && (
                <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-black/65 backdrop-blur-sm">
                  <Spinner className="h-8 w-8" />
                  <p className="font-mono text-xs uppercase tracking-wider text-zinc-200">{busy}</p>
                </div>
              )}
            </div>

            {/* Franja de filtros: fija el filterId que se guarda con el recorte */}
            <FilterStrip value={filterSel} onChange={setFilterSel} disabled={!!busy} />

            {/* Botonera GORDA y de colores (táctil ≥ 56 px): fila de 3 acciones
                (Reescanear / Rotar 90° / Original) + CTA "Aplicar recorte" a
                todo ancho con gradiente esmeralda y glow. */}
            <div className="z-20 w-full shrink-0 border-t border-zinc-800/70 bg-[#080e1b] px-4 pt-3 pb-safe shadow-[0_-8px_24px_rgba(0,0,0,0.5)]">
              <div className="mb-2.5 grid grid-cols-3 gap-2.5">
                {/* Reescanear: vuelve a detectar el documento (mismo pipeline que la auto-detección) */}
                <button
                  type="button"
                  onClick={handleAuto}
                  disabled={!!busy}
                  aria-label={`${LBL_RESCAN} (${t('crop.auto')})`}
                  className="flex h-14 flex-col items-center justify-center gap-0.5 rounded-2xl bg-gradient-to-b from-neon-amber to-amber-600 font-display text-[13px] font-extrabold text-neutral-950 shadow-[0_4px_16px_rgba(251,191,36,0.4)] transition-all hover:brightness-110 active:scale-95 disabled:opacity-40"
                >
                  <svg viewBox="0 0 24 24" className="h-5 w-5" fill="currentColor" aria-hidden="true">
                    <path d="M10.5 3.5l1.7 4.3 4.3 1.7-4.3 1.7-1.7 4.3-1.7-4.3L4.5 9.5l4.3-1.7z" />
                    <path d="M18.5 12.5l1 2.5 2.5 1-2.5 1-1 2.5-1-2.5-2.5-1 2.5-1z" />
                  </svg>
                  <span className="truncate">{LBL_RESCAN}</span>
                </button>
                {/* Rotar 90° */}
                <button
                  type="button"
                  onClick={handleRotate}
                  disabled={!!busy}
                  aria-label={LBL_ROTATE}
                  className="flex h-14 flex-col items-center justify-center gap-0.5 rounded-2xl bg-gradient-to-b from-cyan-300 to-cyan-500 font-display text-[13px] font-extrabold text-[#083344] shadow-[0_4px_16px_rgba(34,211,238,0.4)] transition-all hover:brightness-110 active:scale-95 disabled:opacity-40"
                >
                  <svg
                    viewBox="0 0 24 24"
                    className="h-5 w-5"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <polyline points="23 4 23 10 17 10" />
                    <path d="M20.49 15a9 9 0 11-2.12-9.36L23 10" />
                  </svg>
                  <span className="truncate">{LBL_ROTATE}</span>
                </button>
                {/* Original: marco a la foto completa */}
                <button
                  type="button"
                  onClick={handleReset}
                  disabled={!!busy}
                  aria-label={LBL_ORIGINAL}
                  className="flex h-14 flex-col items-center justify-center gap-0.5 rounded-2xl bg-[#2a3140] font-display text-[13px] font-extrabold text-zinc-100 ring-1 ring-white/15 shadow-[0_4px_14px_rgba(0,0,0,0.45)] transition-all hover:bg-[#333c4f] active:scale-95 disabled:opacity-40"
                >
                  <svg
                    viewBox="0 0 24 24"
                    className="h-5 w-5"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <polyline points="1 4 1 10 7 10" />
                    <path d="M3.51 15a9 9 0 102.13-9.36L1 10" />
                  </svg>
                  <span className="truncate">{LBL_ORIGINAL}</span>
                </button>
              </div>
              {/* CTA principal: aplica el warpPerspective real y avanza la cola */}
              <button
                type="button"
                onClick={handleApply}
                disabled={!!busy}
                className="flex h-16 w-full items-center justify-center gap-2.5 rounded-2xl bg-gradient-to-b from-neon-green to-emerald-600 font-display text-xl font-extrabold text-[#052e1b] shadow-[0_8px_28px_rgba(52,211,153,0.45)] transition-all hover:brightness-110 active:scale-[0.98] disabled:opacity-50"
              >
                <span className="truncate">{ctaLabel}</span>
                <svg
                  viewBox="0 0 24 24"
                  className="h-7 w-7 shrink-0"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <circle cx="12" cy="12" r="9" />
                  <path d="M8.2 12.4l2.6 2.6 5-5.6" />
                </svg>
              </button>
            </div>
          </>
        ) : phase === 'empty' ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-4 px-6">
            <EmptyState text="No hay páginas pendientes de recortar." />
            <Button onClick={() => useStore.getState().navigate({ name: 'library' })}>
              {t('nav.library')}
            </Button>
          </div>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-3">
            <Spinner className="h-8 w-8" />
            <p className="text-sm text-zinc-400">{t('common.loading')}</p>
          </div>
        )}
      </div>
    </div>
  );
}
