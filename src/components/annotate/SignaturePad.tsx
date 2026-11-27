/* Pad de firma manuscrita (canvas táctil) → PNG transparente.
 * Contrato FIJO que consume PageView (vía SignaturePicker); este fichero implementa el interior.
 *
 * Garantías anti-«firma en blanco»:
 * - Bitmap del canvas SIEMPRE a DPR (canvas.width = clientWidth * dpr) y antes de CADA
 *   pintado ctx.setTransform(dpr, 0, 0, dpr, 0, 0). Sin esto, en móviles Retina el trazo
 *   se dibuja fuera del bitmap (invisible) o el PNG exportado sale vacío.
 * - Pintado INCREMENTAL durante el trazo (sólo el segmento nuevo; nunca se hace
 *   clearRect entre puntos del mismo trazo) y repintado completo sólo al redimensionar,
 *   deshacer, limpiar o cambiar de tinta.
 * - Fondo claro punteado (sólo CSS/DOM, nunca entra en el PNG) + tinta oscura real
 *   (negro / azul / rojo, NUNCA blanco) con lineCap/lineJoin round y lineWidth
 *   proporcional al tamaño del pad y al DPR (bajo el transform dpr el ancho en el
 *   bitmap es w * dpr).
 * - Exportación: re-dibuja los trazos en un canvas nuevo recortado al bounding box con
 *   margen, a resolución DPR con setTransform(dpr,...), y VERIFICA con getImageData que
 *   el resultado tiene píxeles opacos antes de entregar el Blob (nunca un buffer vacío
 *   ni blanco sobre transparente).
 * - Botones grandes (64px, colores vivos): Deshacer, Limpiar y Guardar firma.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { Spinner, TopBar } from '../common/ui';
import { useStore } from '../../lib/store';

export interface SignaturePadProps {
  open: boolean;
  onClose: () => void;
  /** Recibe el PNG transparente con la firma ya recortada al contenido. */
  onSave: (png: Blob) => void;
}

/** Punto del trazo: posición en px CSS y anchura de línea en px CSS. */
interface StrokePoint {
  x: number;
  y: number;
  w: number;
}

interface Stroke {
  points: StrokePoint[];
  color: string;
}

/** Trazo en curso + último punto medio ya pintado (para el pintado incremental). */
interface ActiveStroke {
  stroke: Stroke;
  lastMidX: number;
  lastMidY: number;
}

/** Tintas oscuras reales seleccionables (NUNCA blanco): negro, azul bolígrafo, rojo sello. */
export const INKS = [
  { id: 'black', label: 'Negro', color: '#111827' },
  { id: 'blue', label: 'Azul real', color: '#1D4ED8' },
  { id: 'red', label: 'Rojo', color: '#DC2626' }
] as const;

/** Margen (px CSS) alrededor del bounding box del trazo al recortar el PNG. */
const CROP_PADDING = 16;
/** Tope de devicePixelRatio para no generar PNG desorbitados. */
const MAX_DPR = 3;

/** DPR efectivo, acotado. */
function getDpr(): number {
  return Math.max(1, Math.min(window.devicePixelRatio || 1, MAX_DPR));
}

const clamp = (v: number, max: number): number => Math.max(0, Math.min(v, max));

/**
 * Grosor base (px CSS) proporcional al tamaño del pad: a más área, pluma más gruesa.
 * Al pintar bajo setTransform(dpr,...) el ancho real del píxel en el bitmap es
 * w * dpr, así que el trazo queda proporcional al tamaño Y al DPR.
 */
function baseWidthFor(cssW: number, cssH: number): number {
  const m = Math.min(cssW, cssH);
  if (!Number.isFinite(m) || m <= 0) return 2.6;
  return Math.max(1.8, Math.min(5, m * 0.011));
}

/** Anchura de línea objetivo según la presión (0..1; 0 = sin sensor → neutra), suavizada con la anterior. */
function strokeWidthFor(pressure: number, previous: number, base: number): number {
  const p = pressure > 0 ? pressure : 0.5;
  const raw = base * (0.65 + 0.6 * p);
  const target = Math.max(base * 0.55, Math.min(base * 1.3, raw));
  return previous > 0 ? previous * 0.65 + target * 0.35 : target;
}

/** Caps/joins redondos en cada sesión de pintado. */
function prepareCtx(ctx: CanvasRenderingContext2D): void {
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
}

/** Punto redondo (trazo de un solo toque). */
function drawDot(ctx: CanvasRenderingContext2D, x: number, y: number, w: number): void {
  ctx.beginPath();
  ctx.arc(x, y, Math.max(0.75, w / 2), 0, Math.PI * 2);
  ctx.fill();
}

/** Un segmento suavizado: de (fromX,fromY) con control (cx,cy) hasta (toX,toY). */
function drawSegment(
  ctx: CanvasRenderingContext2D,
  fromX: number,
  fromY: number,
  cx: number,
  cy: number,
  toX: number,
  toY: number,
  w: number
): void {
  ctx.beginPath();
  ctx.lineWidth = w;
  ctx.moveTo(fromX, fromY);
  ctx.quadraticCurveTo(cx, cy, toX, toY);
  ctx.stroke();
}

/** Dibuja un trazo COMPLETO desde cero (repintado y exportación) con puntos medios. */
function drawStroke(ctx: CanvasRenderingContext2D, stroke: Stroke): void {
  const pts = stroke.points;
  if (pts.length === 0) return;
  ctx.strokeStyle = stroke.color;
  ctx.fillStyle = stroke.color;
  if (pts.length === 1) {
    drawDot(ctx, pts[0].x, pts[0].y, pts[0].w);
    return;
  }
  let midX = pts[0].x;
  let midY = pts[0].y;
  for (let i = 1; i < pts.length; i++) {
    const prev = pts[i - 1];
    const cur = pts[i];
    const nextMidX = (prev.x + cur.x) / 2;
    const nextMidY = (prev.y + cur.y) / 2;
    drawSegment(ctx, midX, midY, prev.x, prev.y, nextMidX, nextMidY, cur.w);
    midX = nextMidX;
    midY = nextMidY;
  }
  // Tramo final: del último punto medio al último punto real.
  const last = pts[pts.length - 1];
  ctx.beginPath();
  ctx.lineWidth = last.w;
  ctx.moveTo(midX, midY);
  ctx.lineTo(last.x, last.y);
  ctx.stroke();
}

/**
 * Genera el PNG transparente: re-dibuja los trazos en un canvas nuevo recortado al
 * bounding box del trazo con margen, a resolución DPR, y verifica que no quede vacío.
 */
async function renderSignaturePng(
  strokes: readonly Stroke[],
  cssWidth: number,
  cssHeight: number
): Promise<Blob> {
  const points = strokes.flatMap((s) => s.points);
  if (points.length === 0) throw new Error('no hay trazo');
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const x0 = Math.max(0, Math.floor(minX - CROP_PADDING));
  const y0 = Math.max(0, Math.floor(minY - CROP_PADDING));
  const x1 = Math.min(cssWidth, Math.ceil(maxX + CROP_PADDING));
  const y1 = Math.min(cssHeight, Math.ceil(maxY + CROP_PADDING));
  const w = Math.max(1, x1 - x0);
  const h = Math.max(1, y1 - y0);

  const dpr = getDpr();
  const out = document.createElement('canvas');
  out.width = Math.max(1, Math.round(w * dpr));
  out.height = Math.max(1, Math.round(h * dpr));
  const ctx = out.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('canvas 2d no disponible');
  // DPR correcto + desplazamiento para recortar: (x,y) → dpr*(x-x0, y-y0).
  ctx.setTransform(dpr, 0, 0, dpr, -x0 * dpr, -y0 * dpr);
  prepareCtx(ctx);
  for (const s of strokes) drawStroke(ctx, s);

  // Verificación anti-blank: el bitmap exportado debe contener píxeles con alpha > 0.
  const data = ctx.getImageData(0, 0, out.width, out.height).data;
  let painted = 0;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] > 8) painted++;
  }
  if (painted === 0) throw new Error('el trazo quedó vacío');

  const blob = await new Promise<Blob | null>((resolve) => out.toBlob((b) => resolve(b), 'image/png'));
  if (!blob || blob.size === 0) throw new Error('toBlob falló');
  return blob;
}

export default function SignaturePad({ open, onClose, onSave }: SignaturePadProps) {
  const toast = useStore((s) => s.toast);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const strokesRef = useRef<Stroke[]>([]);
  const currentRef = useRef<ActiveStroke | null>(null);
  const activePointerRef = useRef<number | null>(null);
  const wasOpenRef = useRef(false);
  const [hasInk, setHasInk] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [ink, setInk] = useState<(typeof INKS)[number]['color']>(INKS[0].color);
  const [size, setSize] = useState({ w: 0, h: 0 });

  /**
   * Repintado completo: fija el bitmap físico al DPR (canvas.width = clientWidth * dpr),
   * limpia una sola vez y vuelve a dibujar todos los trazos con setTransform(dpr,...).
   * Se usa al redimensionar, reabrir, deshacer, limpiar o cambiar de tinta.
   */
  const repaintAll = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = getDpr();
    const bw = Math.max(1, Math.round(canvas.clientWidth * dpr));
    const bh = Math.max(1, Math.round(canvas.clientHeight * dpr));
    if (canvas.width !== bw || canvas.height !== bh) {
      canvas.width = bw; // al asignar width el bitmap se vacía: hay que repintar justo después
      canvas.height = bh;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); // SIEMPRE: las coordenadas de los puntos son px CSS
    prepareCtx(ctx);
    for (const s of strokesRef.current) drawStroke(ctx, s);
  }, []);

  /**
   * Contexto listo para el pintado INCREMENTAL (trazo en curso): asegura
   * setTransform(dpr,...) pero NUNCA borra el bitmap (sin borrar entre trazos).
   */
  const getDrawCtx = useCallback((): CanvasRenderingContext2D | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.setTransform(getDpr(), 0, 0, getDpr(), 0, 0);
    prepareCtx(ctx);
    return ctx;
  }, []);

  /* Al abrir: limpia el estado y observa el tamaño del área de dibujo (rotaciones, resize). */
  useLayoutEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      strokesRef.current = [];
      currentRef.current = null;
      activePointerRef.current = null;
      setHasInk(false);
      setGenerating(false);
    }
    const el = containerRef.current;
    if (!el) return;
    const apply = (w: number, h: number) => {
      const nw = Math.round(w);
      const nh = Math.round(h);
      setSize((prev) => (prev.w === nw && prev.h === nh ? prev : { w: nw, h: nh }));
    };
    const rect = el.getBoundingClientRect();
    apply(rect.width, rect.height);
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect;
      if (r) apply(r.width, r.height);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [open]);

  /* Tras cualquier cambio de tamaño (o reapertura): fija el bitmap al DPR y repinta. */
  useLayoutEffect(() => {
    if (!open) return;
    repaintAll();
  }, [open, size, repaintAll]);

  /* Escape cierra el pad, como el resto de modales. */
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const handlePointerDown = (ev: ReactPointerEvent<HTMLCanvasElement>) => {
    if (generating) return;
    if (activePointerRef.current !== null) return; // ya hay un trazo activo (multitacto/palma)
    activePointerRef.current = ev.pointerId;
    try {
      ev.currentTarget.setPointerCapture(ev.pointerId);
    } catch {
      /* sin captura el trazo sigue funcionando dentro del canvas */
    }
    ev.preventDefault();
    const rect = ev.currentTarget.getBoundingClientRect();
    const x = clamp(ev.clientX - rect.left, rect.width);
    const y = clamp(ev.clientY - rect.top, rect.height);
    const base = baseWidthFor(rect.width, rect.height);
    const w = strokeWidthFor(ev.pressure, 0, base);
    const stroke: Stroke = { color: ink, points: [{ x, y, w }] };
    currentRef.current = { stroke, lastMidX: x, lastMidY: y };
    setHasInk(true);
    // Pinta sólo el punto inicial: no se borra nada del canvas.
    const ctx = getDrawCtx();
    if (ctx) {
      ctx.fillStyle = stroke.color;
      drawDot(ctx, x, y, w);
    }
  };

  const handlePointerMove = (ev: ReactPointerEvent<HTMLCanvasElement>) => {
    const active = currentRef.current;
    if (!active || ev.pointerId !== activePointerRef.current) return;
    ev.preventDefault();
    const stroke = active.stroke;
    const prev = stroke.points[stroke.points.length - 1];
    const rect = ev.currentTarget.getBoundingClientRect();
    const x = clamp(ev.clientX - rect.left, rect.width);
    const y = clamp(ev.clientY - rect.top, rect.height);
    const w = strokeWidthFor(ev.pressure, prev.w, baseWidthFor(rect.width, rect.height));
    // Ignora micro-jitter cuando ni posición ni presión cambian.
    if (Math.hypot(x - prev.x, y - prev.y) < 0.5 && Math.abs(w - prev.w) < 0.1) return;
    stroke.points.push({ x, y, w });
    const midX = (prev.x + x) / 2;
    const midY = (prev.y + y) / 2;
    // Pintado incremental: sólo el segmento nuevo, SIN clearRect entre trazos.
    const ctx = getDrawCtx();
    if (ctx) {
      ctx.strokeStyle = stroke.color;
      drawSegment(ctx, active.lastMidX, active.lastMidY, prev.x, prev.y, midX, midY, w);
    }
    active.lastMidX = midX;
    active.lastMidY = midY;
  };

  const endStroke = (ev: ReactPointerEvent<HTMLCanvasElement>) => {
    if (activePointerRef.current === null || ev.pointerId !== activePointerRef.current) return;
    activePointerRef.current = null;
    const active = currentRef.current;
    currentRef.current = null;
    if (!active) return;
    const pts = active.stroke.points;
    if (pts.length === 0) return;
    // Tramo final hasta el último punto real (también incremental, sin borrar).
    if (pts.length > 1) {
      const ctx = getDrawCtx();
      const last = pts[pts.length - 1];
      if (ctx) {
        ctx.strokeStyle = active.stroke.color;
        ctx.beginPath();
        ctx.lineWidth = last.w;
        ctx.moveTo(active.lastMidX, active.lastMidY);
        ctx.lineTo(last.x, last.y);
        ctx.stroke();
      }
    }
    strokesRef.current.push(active.stroke);
  };

  /** Deshacer: quita el último trazo confirmado y repinta todo desde los refs. */
  const handleUndo = () => {
    if (generating || strokesRef.current.length === 0) return;
    strokesRef.current.pop();
    setHasInk(strokesRef.current.length > 0);
    repaintAll();
  };

  /** Limpiar: vacía todos los trazos y repinta el pad vacío. */
  const handleClear = () => {
    if (generating) return;
    strokesRef.current = [];
    currentRef.current = null;
    activePointerRef.current = null;
    setHasInk(false);
    repaintAll();
  };

  /** Guardar firma: exporta el PNG transparente (verificado) y lo entrega vía onSave. */
  const handleSave = () => {
    if (generating || strokesRef.current.length === 0) return;
    setGenerating(true);
    void (async () => {
      try {
        const canvas = canvasRef.current;
        const cssW = canvas?.clientWidth || size.w;
        const cssH = canvas?.clientHeight || size.h;
        const blob = await renderSignaturePng(strokesRef.current, cssW, cssH);
        onSave(blob);
        onClose();
      } catch {
        toast('No se pudo generar la firma', 'error');
      } finally {
        setGenerating(false);
      }
    })();
  };

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex select-none flex-col overscroll-contain bg-surface">
      <TopBar title="Firma de documento" onBack={onClose} />
      <div className="flex min-h-0 flex-1 touch-pan-y flex-col overflow-y-auto px-4 pb-safe">
        {/* Título display + subtítulo */}
        <div className="shrink-0 pt-4">
          <h1 className="font-display text-[28px] font-bold leading-tight tracking-tight text-[#dde2f5]">
            Dibuja tu firma
          </h1>
          <p className="mt-1 text-sm text-zinc-400">
            Firma dentro del recuadro usando tu dedo o un lápiz táctil.
          </p>
        </div>

        {/* Pad de papel claro PUNTEADO (el punteado es sólo CSS: nunca entra en el PNG) */}
        <div
          ref={containerRef}
          className="relative mt-4 min-h-[280px] flex-1 overflow-hidden rounded-2xl border-2 border-slate-200 bg-slate-50 shadow-[0_24px_48px_-12px_rgba(0,0,0,0.85),0_2px_8px_rgba(0,0,0,0.3)]"
          style={{
            backgroundImage: 'radial-gradient(circle, #94a3b8 1.1px, transparent 1.3px)',
            backgroundSize: '20px 20px',
            backgroundPosition: 'center'
          }}
        >
          {/* Línea de firma punteada + ancla ✕ (sólo DOM/CSS) */}
          <div className="pointer-events-none absolute inset-x-5 bottom-[13%] flex items-center gap-2.5">
            <svg
              viewBox="0 0 24 24"
              className="h-4 w-4 shrink-0 text-slate-400"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
            >
              <path d="M18 6L6 18M6 6l12 12" />
            </svg>
            <div className="h-0 flex-1 border-t-2 border-dashed border-slate-400" />
            <span className="shrink-0 pl-1 font-mono text-[10px] font-medium uppercase tracking-widest text-slate-500">
              Línea de firma
            </span>
          </div>

          {/* Marca de agua-guía mientras no hay tinta */}
          {!hasInk && (
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1.5 opacity-40">
              <svg
                viewBox="0 0 24 24"
                className="h-9 w-9 text-slate-700"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M12 10a2 2 0 00-2 2c0 1.02-.1 2.51-.26 4" />
                <path d="M14 13.12c0 2.38 0 6.38-1 8.88" />
                <path d="M17.29 21.02c.12-.6.43-2.3.5-3.02" />
                <path d="M2 12a10 10 0 0118-6" />
                <path d="M2 16h.01" />
                <path d="M21.8 16c.2-2 .131-5.354 0-6" />
                <path d="M5 19.5C5.5 18 6 15 6 12a6 6 0 01.34-2" />
                <path d="M8.65 22c.21-.66.45-1.32.57-2" />
                <path d="M9 6.8a6 6 0 019 5.2v2" />
              </svg>
              <span className="text-[11px] font-medium tracking-wider text-slate-600">
                Espacio para rúbrica
              </span>
            </div>
          )}

          {/* El canvas es transparente: se ve el punteado de fondo y encima la tinta oscura */}
          <canvas
            ref={canvasRef}
            className="absolute inset-0 h-full w-full touch-none"
            aria-label="Área para dibujar la firma"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={endStroke}
            onPointerCancel={endStroke}
            onPointerLeave={endStroke}
            onLostPointerCapture={endStroke}
            onContextMenu={(e) => e.preventDefault()}
          />

          {/* Píldora decorativa */}
          <div className="pointer-events-none absolute right-3 top-3 flex items-center gap-1.5 rounded-full bg-white/90 px-2.5 py-1 shadow-sm ring-1 ring-slate-200">
            <svg
              viewBox="0 0 24 24"
              className="h-4 w-4 text-blue-600"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M17 3a2.85 2.83 0 114 4L7.5 20.5 2 22l1.5-5.5L17 3z" />
            </svg>
            <span className="text-[11px] font-medium tracking-wide text-slate-700">Trazado fluido</span>
          </div>
        </div>

        {/* Selector de tinta (3 tarjetas grandes, todas oscuras) */}
        <section className="mt-4 shrink-0 rounded-2xl border border-zinc-800 bg-surface-raised p-2.5 shadow-md">
          <span className="px-1 font-mono text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
            Tinta del documento
          </span>
          <div className="mt-2 grid grid-cols-3 gap-2.5">
            {INKS.map((i) => {
              const active = ink === i.color;
              return (
                <button
                  key={i.id}
                  type="button"
                  onClick={() => {
                    setInk(i.color);
                    // Recolorea también los trazos ya dibujados para que el cambio se vea al instante
                    for (const s of strokesRef.current) s.color = i.color;
                    if (currentRef.current) currentRef.current.stroke.color = i.color;
                    repaintAll();
                  }}
                  aria-label={`Tinta ${i.label}`}
                  aria-pressed={active}
                  className={`flex min-h-[64px] flex-col items-center justify-center gap-1.5 rounded-xl p-3 transition-all active:scale-95 ${
                    active ? 'bg-zinc-800 ring-2 ring-accent/60' : 'bg-obsidian-raised hover:bg-zinc-800/60'
                  }`}
                >
                  <span
                    className={`flex h-11 w-11 items-center justify-center rounded-full shadow-md ${
                      active ? 'ring-2 ring-accent ring-offset-2 ring-offset-zinc-800' : 'ring-1 ring-zinc-700'
                    }`}
                    style={{ background: i.color }}
                  >
                    {active && (
                      <svg
                        viewBox="0 0 24 24"
                        className="h-5 w-5 text-white"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="3"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M20 6L9 17l-5-5" />
                      </svg>
                    )}
                  </span>
                  <span className={`text-xs ${active ? 'font-semibold text-accent' : 'font-medium text-zinc-400'}`}>
                    {i.label}
                  </span>
                </button>
              );
            })}
          </div>
        </section>

        {/* Acciones grandes (64px): Deshacer + Limpiar + Guardar firma */}
        <div className="mt-5 flex shrink-0 items-stretch gap-3">
          <button
            type="button"
            onClick={handleUndo}
            disabled={!hasInk || generating}
            aria-label="Deshacer último trazo"
            className="flex h-16 w-[84px] shrink-0 flex-col items-center justify-center gap-0.5 rounded-2xl bg-amber-400/10 text-amber-300 ring-1 ring-amber-400/50 transition-all hover:bg-amber-400/20 active:scale-95 disabled:pointer-events-none disabled:opacity-40"
          >
            <svg
              viewBox="0 0 24 24"
              className="h-6 w-6"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M3 7v6h6" />
              <path d="M21 17a9 9 0 00-15-6.7L3 13" />
            </svg>
            <span className="text-[11px] font-bold uppercase tracking-wide">Deshacer</span>
          </button>
          <button
            type="button"
            onClick={handleClear}
            disabled={!hasInk || generating}
            aria-label="Limpiar todo"
            className="flex h-16 w-[84px] shrink-0 flex-col items-center justify-center gap-0.5 rounded-2xl bg-red-500/10 text-red-300 ring-1 ring-red-400/50 transition-all hover:bg-red-500/20 active:scale-95 disabled:pointer-events-none disabled:opacity-40"
          >
            <svg
              viewBox="0 0 24 24"
              className="h-6 w-6"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M3 6h18" />
              <path d="M8 6V4a1 1 0 011-1h6a1 1 0 011 1v2" />
              <path d="M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6" />
            </svg>
            <span className="text-[11px] font-bold uppercase tracking-wide">Limpiar</span>
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={!hasInk || generating}
            className="flex h-16 min-w-0 flex-1 items-center justify-center gap-2 rounded-2xl bg-gradient-to-r from-emerald-500 to-emerald-400 font-display text-lg font-bold text-emerald-950 shadow-[0_10px_28px_-6px_rgba(16,185,129,0.55)] transition-all hover:brightness-110 active:scale-[0.98] disabled:pointer-events-none disabled:opacity-40"
          >
            {generating ? (
              <>
                <Spinner className="h-6 w-6" />
                <span>Guardando…</span>
              </>
            ) : (
              <>
                <span>Guardar firma</span>
                <svg
                  viewBox="0 0 24 24"
                  className="h-6 w-6"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M20 6L9 17l-5-5" />
                </svg>
              </>
            )}
          </button>
        </div>

        {/* Nota de privacidad honesta (sin SHA/EIDAS) */}
        <p className="mb-3 mt-4 flex shrink-0 items-start justify-center gap-1.5 text-center text-xs leading-relaxed text-zinc-500">
          <svg
            viewBox="0 0 24 24"
            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-neon-green"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <rect x="3" y="11" width="18" height="11" rx="2" />
            <path d="M7 11V7a5 5 0 0110 0v4" />
          </svg>
          <span>Tu firma se guarda solo en este dispositivo.</span>
        </p>
      </div>
    </div>
  );
}
