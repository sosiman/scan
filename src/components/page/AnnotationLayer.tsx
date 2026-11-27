/* Capa interactiva de anotaciones sobre la imagen de la página.
 *
 * Las coordenadas de las anotaciones son SIEMPRE normalizadas (0..1) relativas
 * a la imagen SIN rotar. Esta capa, sin embargo, vive en el espacio EN PANTALLA
 * (la caja que muestra la imagen ya rotada), así que convierte en ambos sentidos:
 *  - fwdPt / rectToScreen: anotación (sin rotar) → rect en pantalla (para pintar)
 *  - invPt:                punto del puntero en pantalla → normalizado sin rotar
 *
 * Interacciones táctiles (handles grandes, ≥48 px, alto contraste):
 *  - arrastrar el sello de firma o el recuadro negro para moverlo;
 *  - asa de redimensionar en la esquina de pantalla del vértice inferior-derecho
 *    (sin rotar): arrastra y cambia el tamaño manteniendo fija el ancla opuesta;
 *  - asa de rotación sobre el borde superior: gira el sello (grados, opcional);
 *  - tap selecciona la anotación; en modo censurar, un arrastre sobre la imagen
 *    dibuja un recuadro negro nuevo.
 *
 * Rotación del sello: el campo opcional `rot` (grados en el espacio SIN rotar)
 * viaja DENTRO del rect que se entrega a onPatch; PageView reconstruye la
 * anotación con spread (...rect), así que el valor se conserva en el estado y
 * se persiste en Dexie junto al resto de la anotación. En pantalla el sello se
 * gira `rotation + rot` grados (ambos en sentido horario CSS).
 *
 * Marca de agua opcional: si el ajuste 'watermark' de Dexie está activo
 * (lo gestiona la pantalla de Ajustes), aquí se previsualiza en diagonal;
 * el horneado real al exportar lo hace filters.render con el mismo ajuste.
 *
 * El horneado real de anotaciones lo hace filters.render al exportar; aquí solo
 * se previsualiza.
 */
import { useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { liveQuery } from 'dexie';
import type { Annotation, Rotation } from '../../types';
import { clamp } from '../../lib/imageUtils';
import { db } from '../../lib/db';

/**
 * Rect normalizado (0..1). `rot` es opcional y solo lo usan los sellos de firma:
 * grados de rotación del contenido dentro del rect, en el espacio SIN rotar.
 */
export interface NormRect {
  x: number;
  y: number;
  w: number;
  h: number;
  rot?: number;
}

interface Pt2 {
  x: number;
  y: number;
}

interface AnnotationLayerProps {
  annotations: Annotation[];
  rotation: Rotation;
  selectedIdx: number | null;
  /** true → el siguiente arrastre crea una censura; las existentes no son interactivas */
  redactMode: boolean;
  /** sigId → objectURL de la firma (solo preview) */
  sigUrls: Record<string, string>;
  onSelect(idx: number | null): void;
  onAdd(a: Annotation): void;
  onPatch(idx: number, rect: NormRect): void;
}

/** Ajuste de marca de agua guardado en Dexie (definido localmente; ver SettingsScreen). */
interface WatermarkSetting {
  enabled: boolean;
  text: string;
}
const WM_DEFAULT: WatermarkSetting = { enabled: false, text: '' };

const MIN_SIZE = 0.02;
const pct = (v: number): string => `${(v * 100).toFixed(3)}%`;

/** Lee la rotación opcional del sello (campo extra local, no está en types.ts). */
function rotOf(a: Annotation): number {
  const r = (a as { rot?: unknown }).rot;
  return typeof r === 'number' && Number.isFinite(r) ? r : 0;
}

/** Normaliza un ángulo a (-180, 180]. */
function norm180(v: number): number {
  return ((v % 360) + 540) % 360 - 180;
}

/** Punto normalizado (sin rotar) → punto normalizado en pantalla. */
function fwdPt(x: number, y: number, rot: Rotation): Pt2 {
  switch (rot) {
    case 90:
      return { x: 1 - y, y: x };
    case 180:
      return { x: 1 - x, y: 1 - y };
    case 270:
      return { x: y, y: 1 - x };
    default:
      return { x, y };
  }
}

/** Punto normalizado en pantalla → normalizado sin rotar (inverso de fwdPt). */
function invPt(sx: number, sy: number, rot: Rotation): Pt2 {
  switch (rot) {
    case 90:
      return { x: sy, y: 1 - sx };
    case 180:
      return { x: 1 - sx, y: 1 - sy };
    case 270:
      return { x: 1 - sy, y: sx };
    default:
      return { x: sx, y: sy };
  }
}

/** Rect normalizado sin rotar → rect en pantalla. Con giros de 90° el resultado
 * sigue alineado a ejes, así que basta con transformar dos esquinas opuestas. */
function rectToScreen(r: NormRect, rot: Rotation): NormRect {
  const a = fwdPt(r.x, r.y, rot);
  const b = fwdPt(r.x + r.w, r.y + r.h, rot);
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    w: Math.abs(b.x - a.x),
    h: Math.abs(b.y - a.y)
  };
}

type Drag =
  | { kind: 'move'; idx: number; box: DOMRect; grab: Pt2; base: NormRect }
  | { kind: 'resize'; idx: number; box: DOMRect; base: NormRect }
  | { kind: 'rotate'; idx: number; box: DOMRect; center: Pt2; grabAngle: number; rot0Screen: number; pageRot: Rotation; base: NormRect }
  | { kind: 'draw'; box: DOMRect; start: Pt2 };

/* Icono de lápiz para el fallback cuando la preview de la firma no carga. */
function PenGlyph({ className = 'h-6 w-6' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M17 3a2.85 2.83 0 114 4L7.5 20.5 2 22l1.5-5.5L17 3z" />
    </svg>
  );
}

/** Imagen del sello de firma con fallback visible si el objectURL falla. */
function SigImg({ url }: { url: string | undefined }) {
  const [err, setErr] = useState(false);
  if (!url || err) {
    return (
      <div className="flex h-full w-full items-center justify-center rounded-md bg-violet-500/15 ring-2 ring-dashed ring-violet-400/50">
        <PenGlyph className="h-1/2 max-h-8 w-1/2 max-w-8 text-violet-300" />
      </div>
    );
  }
  return (
    <img
      src={url}
      alt="Firma estampada"
      draggable={false}
      onError={() => setErr(true)}
      className="pointer-events-none h-full w-full object-contain"
    />
  );
}

export default function AnnotationLayer({
  annotations,
  rotation,
  selectedIdx,
  redactMode,
  sigUrls,
  onSelect,
  onAdd,
  onPatch
}: AnnotationLayerProps) {
  const overlayRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<Drag | null>(null);
  const [draft, setDraft] = useState<NormRect | null>(null);
  const draftRef = useRef<NormRect | null>(null);
  const [wm, setWm] = useState<WatermarkSetting>(WM_DEFAULT);

  /* Marca de agua opcional: se lee en vivo de Dexie (la escribe Ajustes). */
  useEffect(() => {
    const sub = liveQuery(async () => {
      const row = await db.settings.get('watermark');
      return ((row?.value ?? WM_DEFAULT) as WatermarkSetting) ?? WM_DEFAULT;
    }).subscribe({
      next: (v) => setWm(v ?? WM_DEFAULT),
      error: () => {
        /* sin base de datos o ajuste ausente → sin marca de agua */
      }
    });
    return () => sub.unsubscribe();
  }, []);

  const setDraftBoth = (r: NormRect | null): void => {
    draftRef.current = r;
    setDraft(r);
  };

  /** Punto del puntero → normalizado SIN rotar, usando la caja medida. */
  const toNorm = (e: ReactPointerEvent, box: DOMRect): Pt2 => {
    const sx = clamp((e.clientX - box.left) / Math.max(1, box.width), 0, 1);
    const sy = clamp((e.clientY - box.top) / Math.max(1, box.height), 0, 1);
    return invPt(sx, sy, rotation);
  };

  /** Punto del puntero → normalizado EN PANTALLA (sin deshacer la rotación). */
  const toScreen = (e: ReactPointerEvent, box: DOMRect): Pt2 => ({
    x: clamp((e.clientX - box.left) / Math.max(1, box.width), 0, 1),
    y: clamp((e.clientY - box.top) / Math.max(1, box.height), 0, 1)
  });

  /** Captura el puntero en el overlay y devuelve su rect medido. */
  const capture = (e: ReactPointerEvent): DOMRect | null => {
    const el = overlayRef.current;
    if (!el) return null;
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      /* sin captura los move seguirán llegando mientras no se salga */
    }
    return el.getBoundingClientRect();
  };

  const baseOf = (a: Annotation): NormRect => ({ x: a.x, y: a.y, w: a.w, h: a.h, rot: rotOf(a) });

  const onOverlayDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (dragRef.current) return;
    if (!redactMode) {
      onSelect(null);
      return;
    }
    const box = capture(e);
    if (!box) return;
    const start = toNorm(e, box);
    dragRef.current = { kind: 'draw', box, start };
    setDraftBoth({ x: start.x, y: start.y, w: 0, h: 0 });
  };

  const onItemDown = (e: ReactPointerEvent<HTMLDivElement>, idx: number, a: Annotation): void => {
    if (redactMode) return;
    e.stopPropagation();
    onSelect(idx);
    const box = capture(e);
    if (!box) return;
    const grab = toNorm(e, box);
    dragRef.current = { kind: 'move', idx, box, grab, base: baseOf(a) };
  };

  const onResizeDown = (e: ReactPointerEvent<HTMLDivElement>, idx: number, a: Annotation): void => {
    if (redactMode) return;
    e.stopPropagation();
    onSelect(idx);
    const box = capture(e);
    if (!box) return;
    dragRef.current = { kind: 'resize', idx, box, base: baseOf(a) };
  };

  const onRotateDown = (
    e: ReactPointerEvent<HTMLDivElement>,
    idx: number,
    a: Annotation,
    s: NormRect
  ): void => {
    if (redactMode) return;
    e.stopPropagation();
    onSelect(idx);
    const box = capture(e);
    if (!box) return;
    const grab = toScreen(e, box);
    const center: Pt2 = { x: s.x + s.w / 2, y: s.y + s.h / 2 };
    const grabAngle = (Math.atan2(grab.y - center.y, grab.x - center.x) * 180) / Math.PI;
    dragRef.current = {
      kind: 'rotate',
      idx,
      box,
      center,
      grabAngle,
      rot0Screen: rotation + rotOf(a),
      pageRot: rotation,
      base: baseOf(a)
    };
  };

  const onMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const d = dragRef.current;
    if (!d) return;
    if (d.kind === 'draw') {
      const p = toNorm(e, d.box);
      setDraftBoth({
        x: Math.min(d.start.x, p.x),
        y: Math.min(d.start.y, p.y),
        w: Math.abs(p.x - d.start.x),
        h: Math.abs(p.y - d.start.y)
      });
      return;
    }
    if (d.kind === 'move') {
      const p = toNorm(e, d.box);
      onPatch(d.idx, {
        x: clamp(d.base.x + (p.x - d.grab.x), 0, 1 - d.base.w),
        y: clamp(d.base.y + (p.y - d.grab.y), 0, 1 - d.base.h),
        w: d.base.w,
        h: d.base.h,
        rot: d.base.rot
      });
      return;
    }
    if (d.kind === 'resize') {
      const p = toNorm(e, d.box);
      // Ancla fija en la esquina superior-izquierda (sin rotar) y tamaño hasta el puntero.
      onPatch(d.idx, {
        x: d.base.x,
        y: d.base.y,
        w: clamp(p.x - d.base.x, MIN_SIZE, 1 - d.base.x),
        h: clamp(p.y - d.base.y, MIN_SIZE, 1 - d.base.y),
        rot: d.base.rot
      });
      return;
    }
    // rotate: ángulo del puntero alrededor del centro EN PANTALLA, incremental respecto al agarro.
    const p = toScreen(e, d.box);
    const angle = (Math.atan2(p.y - d.center.y, p.x - d.center.x) * 180) / Math.PI;
    const screenRot = d.rot0Screen + (angle - d.grabAngle);
    const rot = norm180(screenRot - d.pageRot);
    onPatch(d.idx, {
      x: d.base.x,
      y: d.base.y,
      w: d.base.w,
      h: d.base.h,
      rot: Math.round(rot)
    });
  };

  const onUp = (): void => {
    const d = dragRef.current;
    dragRef.current = null;
    const dr = draftRef.current;
    setDraftBoth(null);
    if (d?.kind === 'draw' && dr && dr.w >= MIN_SIZE && dr.h >= MIN_SIZE) {
      onAdd({ type: 'redact', x: dr.x, y: dr.y, w: dr.w, h: dr.h });
    }
  };

  const wmText = wm.enabled ? wm.text.trim() : '';

  return (
    <div
      ref={overlayRef}
      className={`absolute inset-0 z-10 ${redactMode ? 'cursor-crosshair' : 'cursor-default'}`}
      style={{ touchAction: 'none' }}
      onPointerDown={onOverlayDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onUp}
    >
      {/* Marca de agua opcional (preview; se hornea de verdad al exportar) */}
      {wmText !== '' && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center overflow-hidden">
          <span
            className="select-none whitespace-nowrap font-display font-extrabold uppercase tracking-widest text-zinc-500"
            style={{ transform: 'rotate(-28deg)', opacity: 0.18, fontSize: 'clamp(16px, 5.5vw, 40px)' }}
          >
            {wmText}
          </span>
        </div>
      )}

      {annotations.map((a, i) => {
        const s = rectToScreen(a, rotation);
        const sel = i === selectedIdx && !redactMode;
        const rot = rotOf(a);
        // Rotación total en pantalla = rotación de la página + rotación del sello.
        const screenRot = ((rotation + rot) % 360 + 360) % 360;
        // Asa de redimensionar: esquina de pantalla del vértice inferior-derecho SIN rotar.
        const br = fwdPt(a.x + a.w, a.y + a.h, rotation);
        const hx = s.w > 0 ? (br.x - s.x) / s.w : 1;
        const hy = s.h > 0 ? (br.y - s.y) / s.h : 1;
        // Asa de rotación: centro del borde superior SIN rotar, pintada fuera del rect.
        const tc = fwdPt(a.x + a.w / 2, a.y, rotation);
        const tx = s.w > 0 ? (tc.x - s.x) / s.w : 0.5;
        const ty = s.h > 0 ? (tc.y - s.y) / s.h : 0;
        return (
          <div
            key={i}
            className={`absolute ${redactMode ? 'pointer-events-none' : 'cursor-move'}`}
            style={{
              left: pct(s.x),
              top: pct(s.y),
              width: pct(s.w),
              height: pct(s.h),
              touchAction: 'none'
            }}
            onPointerDown={(e) => onItemDown(e, i, a)}
          >
            {/* Contenido girado alrededor del centro del rect */}
            <div
              className="h-full w-full"
              style={{ transform: `rotate(${screenRot}deg)`, transformOrigin: 'center' }}
            >
              {a.type === 'redact' ? (
                <div className="h-full w-full rounded-[2px] bg-black shadow-[0_0_0_1px_rgba(255,255,255,0.25)_inset]" />
              ) : (
                <SigImg url={sigUrls[a.sigId]} />
              )}
            </div>

            {sel && (
              <div className="pointer-events-none absolute -inset-1 rounded-lg ring-[3px] ring-accent shadow-neon" />
            )}

            {/* Asa de redimensionar (48 px, bien táctil) */}
            {sel && (
              <div
                role="button"
                aria-label="Redimensionar anotación"
                className="absolute z-10 flex h-12 w-12 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-xl border-2 border-white/80 bg-accent text-white shadow-btn-primary"
                style={{ left: pct(hx), top: pct(hy), touchAction: 'none' }}
                onPointerDown={(e) => onResizeDown(e, i, a)}
              >
                <svg viewBox="0 0 24 24" className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M15 3h6v6" />
                  <path d="M9 21H3v-6" />
                  <path d="M21 3l-7 7" />
                  <path d="M3 21l7-7" />
                </svg>
              </div>
            )}

            {/* Asa de rotación (48 px, sobre el borde superior) */}
            {sel && (
              <div
                role="button"
                aria-label="Rotar anotación"
                className="absolute z-10 flex h-12 w-12 -translate-x-1/2 -translate-y-[135%] items-center justify-center rounded-full border-2 border-white/80 bg-pink-500 text-white shadow-btn-pink"
                style={{ left: pct(tx), top: pct(ty), touchAction: 'none' }}
                onPointerDown={(e) => onRotateDown(e, i, a, s)}
              >
                <svg viewBox="0 0 24 24" className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M21 12a9 9 0 11-2.64-6.36" />
                  <path d="M21 3v6h-6" />
                </svg>
              </div>
            )}
          </div>
        );
      })}

      {/* Borrador del recuadro de censura mientras se arrastra */}
      {draft && (
        <div
          className="pointer-events-none absolute border-[3px] border-dashed border-rose-400 bg-black/60 shadow-[0_0_14px_rgba(251,113,133,0.45)]"
          style={{ left: pct(draft.x), top: pct(draft.y), width: pct(draft.w), height: pct(draft.h) }}
        />
      )}
    </div>
  );
}
