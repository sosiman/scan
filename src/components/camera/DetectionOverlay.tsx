/* Overlay de VISTA PREVIA EN VIVO del documento detectado (sección 2 del prompt).
 *
 * Cada ~200 ms (~5 fps) captura un frame reducido (~320 px de lado mayor) del <video>,
 * lo codifica a JPEG y lo envía al WORKER de detección (src/workers/detect.worker.ts,
 * método RPC 'detect.corners') transfiriendo el ArrayBuffer (cero copia) vía
 * createWorkerClient. TODO el análisis pesado ocurre fuera del hilo principal:
 * aquí solo se dibuja el polígono resultante sobre la vista previa, mapeando las
 * coordenadas del frame de análisis al rectángulo VISIBLE del vídeo (el vídeo usa
 * object-fit: cover, así que hay que deshacer el recorte por aspect ratio).
 *
 * Estados visuales (colores vivos):
 *  - DETECTADO: polígono verde neón (#7dffa2) con glow, halos en las esquinas y
 *    insignia con la confianza (%) sobre el borde superior del polígono.
 *  - SIN DETECTAR (tras varios fallos): marco guía ámbar (#ffb068) discontinuo
 *    centrado + píldora "Buscando documento…".
 *
 * Comportamiento:
 *  - Mientras se detecta se MANTIENE el último polígono (nunca parpadea a vacío).
 *  - Tras MAX_FAILS detecciones consecutivas fallidas pasa a estado ámbar.
 *  - El paso de un polígono a otro se interpola con requestAnimationFrame (~180 ms,
 *    smoothstep), porque los puntos de un <polygon> SVG no son transicionables por CSS.
 *  - Todo el overlay lleva pointer-events: none: no roba toques al visor.
 */
import { useEffect, useRef, useState, type RefObject } from 'react';
import { createWorkerClient, type WorkerClient } from '../../lib/rpc';
import type { Corners, DetectCornersRes, Pt } from '../../types';

const ANALYSIS_MAX = 320; // lado mayor del frame de análisis enviado al worker
const TICK_MS = 200; // cadencia del análisis en vivo (~5 fps)
const MORPH_MS = 180; // duración de la interpolación entre polígonos
const MAX_FAILS = 4; // fallos consecutivos antes de pasar a ámbar "buscando"
const MIN_CONFIDENCE = 0.5; // confianza mínima para dar por bueno un polígono
const JPEG_QUALITY = 0.78;
const WORKER_TIMEOUT_MS = 1500; // si el worker tarda más, cuenta como fallo y se reintenta

/* ---------- Cliente del worker (singleton de app, como filtersClient) ---------- */

let client: WorkerClient | null = null;

function getClient(): WorkerClient {
  if (!client) {
    client = createWorkerClient(
      () => new Worker(new URL('../../workers/detect.worker.ts', import.meta.url), { type: 'module' })
    );
  }
  return client;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('detect worker timeout')), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

interface DetectionOverlayProps {
  videoRef: RefObject<HTMLVideoElement>;
  /** false pausa el bucle (p. ej. durante el disparo) y oculta el polígono. */
  active: boolean;
  /** Avisa al padre de cada cambio de detección (banner "Documento detectado" + confianza). */
  onVisibleChange?: (visible: boolean, confidence?: number) => void;
}

/** Resultado de un análisis: esquinas NORMALIZADAS (0..1) al rect visible + confianza. */
interface AnalysisResult {
  pts: Pt[];
  confidence: number;
}

const NEON_GREEN = '#7dffa2';
const NEON_AMBER = '#ffb068';

export default function DetectionOverlay({ videoRef, active, onVisibleChange }: DetectionOverlayProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const [detected, setDetected] = useState(false);
  const [confidence, setConfidence] = useState(0);
  const [pts, setPts] = useState<Pt[] | null>(null); // normalizados 0..1 sobre el rect visible

  // Ref del callback: evita re-suscribir el bucle si el padre pasa una lambda nueva.
  const onVisibleChangeRef = useRef(onVisibleChange);
  onVisibleChangeRef.current = onVisibleChange;

  /* ---------- Tamaño del visor (para el viewBox 1:1 del SVG) ---------- */
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  /* ---------- Bucle de detección (worker) + interpolación ---------- */
  useEffect(() => {
    if (!active) {
      setDetected(false);
      setConfidence(0);
      setPts(null);
      onVisibleChangeRef.current?.(false);
      return;
    }

    let cancelled = false;
    let tickTimer = 0;
    let rafId = 0;
    let inFlight = false;
    let fails = 0;
    // Polígono actualmente pintado y animación en curso (refs: sin re-renders).
    let shown: Pt[] | null = null;
    let anim: { from: Pt[]; to: Pt[]; t0: number } | null = null;

    const stepRaf = (now: number): void => {
      rafId = 0;
      const a = anim;
      if (cancelled || !a) return;
      const t = Math.min(1, (now - a.t0) / MORPH_MS);
      const k = t * t * (3 - 2 * t); // smoothstep
      const cur = a.from.map((p, i) => ({
        x: p.x + (a.to[i]!.x - p.x) * k,
        y: p.y + (a.to[i]!.y - p.y) * k
      }));
      shown = cur;
      setPts(cur);
      if (t < 1) rafId = requestAnimationFrame(stepRaf);
      else anim = null;
    };

    const startMorph = (to: Pt[]): void => {
      if (!shown) {
        shown = to;
        setPts(to);
        return;
      }
      anim = { from: shown, to, t0: performance.now() };
      if (rafId === 0) rafId = requestAnimationFrame(stepRaf);
    };

    const registerResult = (result: AnalysisResult | null): void => {
      if (cancelled) return;
      if (result) {
        fails = 0;
        setDetected(true);
        setConfidence(result.confidence);
        onVisibleChangeRef.current?.(true, result.confidence);
        startMorph(result.pts);
      } else {
        fails += 1;
        if (fails >= MAX_FAILS) {
          setDetected(false);
          setConfidence(0);
          onVisibleChangeRef.current?.(false);
        }
      }
    };

    const tick = async (): Promise<void> => {
      if (cancelled) return;
      const video = videoRef.current;
      const wrap = wrapRef.current;
      // Si la pestaña está oculta no gastamos CPU ni worker.
      if (!document.hidden && video && wrap && !inFlight && video.readyState >= 2 && video.videoWidth > 0) {
        inFlight = true;
        try {
          const result = await analyzeFrame(video, wrap);
          registerResult(result);
        } catch {
          registerResult(null); // worker caído/timeout: cuenta como fallo
        } finally {
          inFlight = false;
        }
      }
      if (!cancelled) tickTimer = window.setTimeout(() => void tick(), TICK_MS);
    };

    tickTimer = window.setTimeout(() => void tick(), TICK_MS);

    return () => {
      cancelled = true;
      if (tickTimer) window.clearTimeout(tickTimer);
      if (rafId) cancelAnimationFrame(rafId);
      onVisibleChangeRef.current?.(false);
    };
  }, [active, videoRef]);

  const pct = Math.round(confidence * 100);
  // Punto medio del borde superior del polígono (para la insignia de confianza).
  const badge = pts && size
    ? {
        x: ((pts[0]!.x + pts[1]!.x) / 2) * size.w,
        y: ((pts[0]!.y + pts[1]!.y) / 2) * size.h
      }
    : null;

  return (
    <div ref={wrapRef} className="pointer-events-none absolute inset-0 z-10" aria-hidden="true">
      <svg
        className={`pointer-events-none h-full w-full transition-opacity duration-300 ${
          detected && pts ? 'opacity-100' : 'opacity-0'
        }`}
        viewBox={size ? `0 0 ${size.w} ${size.h}` : '0 0 100 100'}
        preserveAspectRatio="none"
        style={{
          filter:
            'drop-shadow(0 0 6px rgba(125, 255, 162, 0.55)) drop-shadow(0 0 18px rgba(0, 210, 255, 0.28))'
        }}
      >
        {pts && size && (
          <g>
            {/* Polígono verde neón: stroke esmeralda con glow doble (verde + cian). */}
            <polygon
              points={pts.map((p) => `${(p.x * size.w).toFixed(1)},${(p.y * size.h).toFixed(1)}`).join(' ')}
              fill="rgba(125, 255, 162, 0.07)"
              stroke={NEON_GREEN}
              strokeWidth="3"
              strokeLinejoin="round"
            />
            {/* Halo tras cada esquina (nodos táctiles del mockup). */}
            {pts.map((p, i) => (
              <circle
                key={`halo-${i}`}
                cx={(p.x * size.w).toFixed(1)}
                cy={(p.y * size.h).toFixed(1)}
                r="12"
                fill="rgba(125, 255, 162, 0.18)"
              />
            ))}
            {/* Esquinas: puntos blancos brillantes. */}
            {pts.map((p, i) => (
              <circle
                key={`dot-${i}`}
                cx={(p.x * size.w).toFixed(1)}
                cy={(p.y * size.h).toFixed(1)}
                r="5"
                fill="#ffffff"
                stroke="rgba(255, 255, 255, 0.9)"
                strokeWidth="1.5"
              />
            ))}
            {/* Insignia de confianza sobre el borde superior del polígono. */}
            {badge && (
              <g>
                <rect
                  x={Math.max(4, Math.min(size.w - 52, badge.x - 26)).toFixed(1)}
                  y={Math.max(4, badge.y - 34).toFixed(1)}
                  width="52"
                  height="22"
                  rx="11"
                  fill="rgba(6, 34, 18, 0.85)"
                  stroke={NEON_GREEN}
                  strokeWidth="1.5"
                />
                <text
                  x={Math.max(4, Math.min(size.w - 52, badge.x - 26)) + 26}
                  y={Math.max(4, badge.y - 34) + 15.5}
                  textAnchor="middle"
                  fontSize="12"
                  fontWeight={700}
                  fill={NEON_GREEN}
                >
                  {pct}%
                </text>
              </g>
            )}
          </g>
        )}
      </svg>

      {/* Estado ámbar "sin detectar": marco guía discontinuo + píldora. */}
      {active && !detected && size && (
        <>
          <svg
            className="pointer-events-none absolute inset-0 h-full w-full transition-opacity duration-300"
            viewBox={`0 0 ${size.w} ${size.h}`}
            preserveAspectRatio="none"
          >
            <rect
              x={size.w * 0.08}
              y={size.h * 0.16}
              width={size.w * 0.84}
              height={size.h * 0.66}
              rx="20"
              fill="rgba(255, 176, 104, 0.05)"
              stroke={NEON_AMBER}
              strokeWidth="2.5"
              strokeDasharray="12 9"
              strokeLinejoin="round"
            />
            {[
              [size.w * 0.08, size.h * 0.16],
              [size.w * 0.92, size.h * 0.16],
              [size.w * 0.92, size.h * 0.82],
              [size.w * 0.08, size.h * 0.82]
            ].map(([cx, cy], i) => (
              <circle key={`amber-dot-${i}`} cx={cx!} cy={cy!} r="6" fill={NEON_AMBER} opacity="0.9" />
            ))}
          </svg>
          <div className="absolute inset-x-0 top-[calc(4.5rem+env(safe-area-inset-top))] flex justify-center px-4">
            <div className="flex items-center gap-2 rounded-full border border-neon-amber/50 bg-black/60 py-1.5 pl-3 pr-4 shadow-lg shadow-amber-950/30 backdrop-blur-md">
              <span className="relative flex h-2 w-2">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-neon-amber opacity-75" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-neon-amber" />
              </span>
              <span className="text-xs font-semibold tracking-wide text-amber-100">Buscando documento…</span>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/* ---------- Análisis de un frame (en el worker) y mapeo de coordenadas ---------- */

/** Codifica a Blob un canvas HTML u Offscreen. */
function canvasToJpeg(canvas: HTMLCanvasElement | OffscreenCanvas): Promise<Blob> {
  if ('convertToBlob' in canvas) {
    return (canvas as OffscreenCanvas).convertToBlob({ type: 'image/jpeg', quality: JPEG_QUALITY });
  }
  return new Promise<Blob>((resolve, reject) => {
    (canvas as HTMLCanvasElement).toBlob(
      (b) => (b ? resolve(b) : reject(new Error('toBlob falló'))),
      'image/jpeg',
      JPEG_QUALITY
    );
  });
}

/**
 * Captura un frame pequeño del vídeo, lo envía al worker 'detect.corners' con el
 * ArrayBuffer del JPEG TRANSFERIDO (cero copia) y devuelve las esquinas normalizadas
 * (0..1) respecto al rectángulo VISIBLE del vídeo (descontando el recorte de
 * object-fit: cover), junto con la confianza. null = sin detección en este frame.
 */
async function analyzeFrame(video: HTMLVideoElement, wrap: HTMLDivElement): Promise<AnalysisResult | null> {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const cw = wrap.clientWidth;
  const ch = wrap.clientHeight;
  if (!vw || !vh || !cw || !ch) return null;

  // Frame de análisis: ~320 px en el lado mayor, mismo aspect ratio que el vídeo.
  const scale = ANALYSIS_MAX / Math.max(vw, vh);
  const aw = Math.max(1, Math.round(vw * scale));
  const ah = Math.max(1, Math.round(vh * scale));

  let blob: Blob;
  if (typeof OffscreenCanvas !== 'undefined') {
    const oc = new OffscreenCanvas(aw, ah);
    const ctx = oc.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, aw, ah);
    blob = await canvasToJpeg(oc);
  } else {
    const c = document.createElement('canvas');
    c.width = aw;
    c.height = ah;
    const ctx = c.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, aw, ah);
    blob = await canvasToJpeg(c);
  }

  // Envío al worker con el buffer transferido (no se copia: postMessage mueve el ArrayBuffer).
  const buf = await blob.arrayBuffer();
  const payload = { blob: new Blob([buf], { type: 'image/jpeg' }) };
  const res = await withTimeout(
    getClient().call<DetectCornersRes>('detect.corners', payload, [buf]),
    WORKER_TIMEOUT_MS
  );

  const corners: Corners | null = res.corners;
  const confidence = res.confidence ?? 0;
  if (!corners || confidence < MIN_CONFIDENCE) return null;

  // El worker analiza a ≤320 px y devuelve esquinas en px del blob recibido
  // (frame de análisis), orden TL,TR,BR,BL. Mapeo object-fit: cover → rect visible:
  // cover escala el vídeo con s = max(cw/vw, ch/vh) y lo centra.
  const s = Math.max(cw / vw, ch / vh);
  const dx = (cw - vw * s) / 2;
  const dy = (ch - vh * s) / 2;
  return {
    confidence,
    pts: corners.map((c) => ({
      // px de análisis → px de vídeo → px visibles → normalizado 0..1
      x: clamp01((dx + (c.x / aw) * vw * s) / cw),
      y: clamp01((dy + (c.y / ah) * vh * s) / ch)
    }))
  };
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}
