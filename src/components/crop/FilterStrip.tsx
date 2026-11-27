/* Franja "Mejora y filtro óptico" RE-EDITABLE con miniaturas REALES por filtro.
 *
 * Cada tarjeta muestra una vista previa generada por el worker de filtros
 * (`filters.apply` vía applyFilterPreview) aplicada SIEMPRE sobre la MISMA
 * miniatura del original de la página (una única fuente, nunca encadenada
 * sobre otra preview → reaplicar desde el original sin pérdida acumulada).
 *
 * Opciones: Original, Magic Color, B&N, Gris y Aclarar (preset local =
 * original + brillo/contraste/nitidez) + sliders de ajuste fino que se aplican
 * encima del filtro elegido.
 *
 * Integración con CropScreen (solo lectura de sus props): `value`/`onChange`
 * transportan el FilterId que CropScreen guarda al aplicar el recorte; los
 * ajustes de los sliders se persisten aquí vía updatePage (Dexie hace merge,
 * así que no se pisa el filterId que guarda el padre). Mientras el worker
 * genera las previews se muestra barra de progreso (n/5) y shimmer por tarjeta.
 */
import { useEffect, useRef, useState } from 'react';
import { applyFilterPreview, makeThumb } from '../../lib/filtersClient';
import { getPage, updatePage } from '../../lib/db';
import { useStore } from '../../lib/store';
import { t } from '../../lib/i18n';
import { Slider, Spinner } from '../common/ui';
import { NEUTRAL_ADJUSTMENTS, type Adjustments, type FilterId } from '../../types';

/** 'brighten' = tarjeta "Aclarar": preset local sobre 'original' (no es un FilterId). */
type StripId = FilterId | 'brighten';

interface OptionDef {
  id: StripId;
  /** FilterId real que se emite a CropScreen vía onChange */
  filterId: FilterId;
  label: string;
  /** color de acento de la tarjeta (borde, glow y etiqueta al seleccionar) */
  accent: string;
}

/** Orden de presentación: Original (foto nítida) primero, Aclarar al final. */
const OPTIONS: OptionDef[] = [
  { id: 'original', filterId: 'original', label: 'Original', accent: '#38BDF8' },
  { id: 'color', filterId: 'color', label: 'Magic Color', accent: '#34D399' },
  { id: 'bw', filterId: 'bw', label: 'B&N', accent: '#F8FAFC' },
  { id: 'gray', filterId: 'gray', label: 'Gris', accent: '#94A3B8' },
  { id: 'brighten', filterId: 'original', label: 'Aclarar', accent: '#FBBF24' }
];

/** Preset de la tarjeta "Aclarar": realce sobre la foto original. */
const BRIGHTEN_PRESET: Adjustments = { brightness: 45, contrast: 25, sharpen: 30 };

/** Miniatura única del original de la que salen TODAS las previews (sin pérdida). */
const PREVIEW_SRC_MAX = 288;
/** Debounce al mover sliders antes de regenerar las previews. */
const ADJ_DEBOUNCE_MS = 300;
/** Debounce al persistir los adjustments en Dexie. */
const SAVE_DEBOUNCE_MS = 400;

const EMPTY_THUMBS: Record<StripId, string | null> = {
  original: null,
  color: null,
  bw: null,
  gray: null,
  brighten: null
};

interface FilterStripProps {
  /** filtro seleccionado (CropScreen lo guardará con el recorte al aplicar) */
  value: FilterId;
  onChange: (id: FilterId) => void;
  disabled?: boolean;
}

export function FilterStrip({ value, onChange, disabled = false }: FilterStripProps) {
  const pageId = useStore((s) => s.cropQueue)[0] ?? null;

  const [sel, setSel] = useState<StripId>(value);
  const [adj, setAdj] = useState<Adjustments>({ ...NEUTRAL_ADJUSTMENTS });
  const [srcBlob, setSrcBlob] = useState<Blob | null>(null);
  const [thumbs, setThumbs] = useState<Record<StripId, string | null>>(EMPTY_THUMBS);
  /** null = oculto; 'src' = preparando la miniatura base; {done,total} = generando previews en el worker */
  const [progress, setProgress] = useState<{ done: number; total: number } | 'src' | null>(null);
  const [slidersOpen, setSlidersOpen] = useState(false);

  const runRef = useRef(0);
  /** último FilterId emitido por esta franja (distingue cambios externos de `value`) */
  const lastEmittedRef = useRef<FilterId | null>(null);
  const liveUrlsRef = useRef<string[]>([]);
  const adjRef = useRef(adj);
  adjRef.current = adj;
  const selRef = useRef(sel);
  selRef.current = sel;
  const prevSrcRef = useRef<Blob | null>(null);
  const prevSelRef = useRef(sel);

  /* sync externo de `value` (p. ej. CropScreen carga otra página del lote) */
  useEffect(() => {
    if (value !== lastEmittedRef.current) {
      lastEmittedRef.current = value;
      // heurística: original con brillo aplicado = tarjeta "Aclarar"
      setSel(value === 'original' && adjRef.current.brightness !== 0 ? 'brighten' : value);
    }
  }, [value]);

  /* carga de la página actual: ajustes guardados + miniatura base del original */
  useEffect(() => {
    let cancelled = false;
    setSrcBlob(null);
    setThumbs(EMPTY_THUMBS);
    setProgress(pageId ? 'src' : null);
    setAdj({ ...NEUTRAL_ADJUSTMENTS });
    setSlidersOpen(false);
    prevSrcRef.current = null;
    (async () => {
      if (!pageId) return;
      try {
        const p = await getPage(pageId);
        if (cancelled || !p) return;
        setAdj({ ...p.adjustments });
        // UNA sola miniatura del original: de ella salen todas las previews
        const src = await makeThumb({ blob: p.originalBlob, maxDim: PREVIEW_SRC_MAX, quality: 0.85 });
        if (cancelled) return;
        setSrcBlob(src.blob);
      } catch {
        if (!cancelled) setProgress(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pageId]);

  /* genera las 5 previews en el worker cada vez que cambia la fuente, la selección o los ajustes */
  useEffect(() => {
    if (!srcBlob) return;
    const run = ++runRef.current;
    const immediate = prevSrcRef.current !== srcBlob || prevSelRef.current !== sel;
    prevSrcRef.current = srcBlob;
    prevSelRef.current = sel;
    const created: string[] = [];
    let cancelled = false;
    const timer = window.setTimeout(
      async () => {
        const total = OPTIONS.length;
        setProgress({ done: 0, total });
        const next: Record<StripId, string | null> = { ...EMPTY_THUMBS };
        let done = 0;
        for (const opt of OPTIONS) {
          if (cancelled || runRef.current !== run) return;
          // SIEMPRE desde la misma miniatura del original → reaplicar sin pérdida.
          // Cada tarjeta con sus propios ajustes para que las previews sean estables:
          // Original = foto pura; Aclarar = original + preset (o sliders si está elegida);
          // el resto = filtro + sliders actuales.
          const adjustments =
            opt.id === 'original'
              ? { ...NEUTRAL_ADJUSTMENTS }
              : opt.id === 'brighten'
                ? selRef.current === 'brighten'
                  ? adjRef.current
                  : { ...BRIGHTEN_PRESET }
                : adjRef.current;
          try {
            const res = await applyFilterPreview({
              blob: srcBlob,
              filterId: opt.filterId,
              adjustments,
              maxWidth: PREVIEW_SRC_MAX
            });
            if (cancelled || runRef.current !== run) return;
            const url = URL.createObjectURL(res.blob);
            created.push(url);
            const replaced = next[opt.id];
            next[opt.id] = url;
            if (replaced) URL.revokeObjectURL(replaced);
            liveUrlsRef.current = Object.values(next).filter((u): u is string => !!u);
            setThumbs({ ...next });
          } catch {
            /* la tarjeta se queda con shimmer */
          }
          done += 1;
          if (!cancelled && runRef.current === run) setProgress({ done, total });
        }
        if (!cancelled && runRef.current === run) setProgress(null);
      },
      immediate ? 0 : ADJ_DEBOUNCE_MS
    );
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      // revoca solo las URLs creadas por esta pasada que no llegaron a pintarse
      for (const u of created) {
        if (!liveUrlsRef.current.includes(u)) URL.revokeObjectURL(u);
      }
    };
  }, [srcBlob, adj, sel]);

  /* persiste los ajustes (sliders) en la página; CropScreen guarda aparte el filterId */
  useEffect(() => {
    if (!pageId) return;
    const timer = window.setTimeout(() => {
      updatePage(pageId, { adjustments: adj }).catch(() => {
        /* guardar ajustes es best-effort: el filtro sí lo guarda CropScreen */
      });
    }, SAVE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [adj, pageId]);

  /* revoca los object URLs al desmontar */
  useEffect(
    () => () => {
      for (const u of liveUrlsRef.current) URL.revokeObjectURL(u);
      liveUrlsRef.current = [];
    },
    []
  );

  const handlePick = (opt: OptionDef) => {
    if (disabled) return;
    setSel(opt.id);
    lastEmittedRef.current = opt.filterId;
    onChange(opt.filterId);
    if (opt.id === 'brighten') {
      setAdj({ ...BRIGHTEN_PRESET });
      setSlidersOpen(true);
    } else if (opt.id === 'original') {
      setAdj({ ...NEUTRAL_ADJUSTMENTS });
    }
  };

  const handleAdj = (key: keyof Adjustments, v: number) => {
    if (disabled) return;
    setAdj((a) => ({ ...a, [key]: v }));
  };

  const busy = disabled;

  return (
    <section className="z-10 w-full shrink-0 border-t border-white/10 bg-surface-raised px-4 pb-2 pt-3">
      {/* cabecera: título + feedback de progreso del worker */}
      <div className="mb-2 flex items-center gap-2">
        <svg viewBox="0 0 24 24" className="h-4 w-4 shrink-0 text-primary-light" aria-hidden="true">
          <path d="M4 20L12.5 11.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" fill="none" />
          <rect x="12.9" y="6.9" width="3.6" height="3.6" transform="rotate(45 14.7 8.7)" fill="currentColor" />
          <path d="M18.5 2l1.1 2.4 2.4 1.1-2.4 1.1L18.5 9l-1.1-2.4L15 5.5l2.4-1.1z" fill="currentColor" />
          <path d="M20.7 12.4l.6 1.6 1.6.6-1.6.6-.6 1.6-.6-1.6-1.6-.6 1.6-.6z" fill="currentColor" />
        </svg>
        <h2 className="min-w-0 flex-1 truncate font-mono text-[11px] font-semibold uppercase tracking-wider text-zinc-200">
          Mejora y filtro óptico
        </h2>
        {progress && (
          <span className="shrink-0 font-mono text-[10px] font-bold uppercase tracking-wider text-primary-light">
            {progress === 'src'
              ? t('common.processing')
              : `${t('filter.applying')} ${progress.done}/${progress.total}`}
          </span>
        )}
      </div>

      {/* barra de progreso mientras el worker genera las previews */}
      {progress && (
        <div className="mb-2 h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
          <div
            className={`h-full rounded-full bg-gradient-to-r from-primary to-neon-cyan transition-all duration-200 ${
              progress === 'src' ? 'w-1/3 animate-pulse' : ''
            }`}
            style={progress === 'src' ? undefined : { width: `${Math.round((progress.done / progress.total) * 100)}%` }}
          />
        </div>
      )}

      {/* carril horizontal de tarjetas con preview REAL de cada filtro */}
      <div className="flex w-full items-start gap-3 overflow-x-auto pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {OPTIONS.map((opt) => {
          const selected = sel === opt.id;
          const thumb = thumbs[opt.id];
          return (
            <button
              key={opt.id}
              type="button"
              onClick={() => handlePick(opt)}
              disabled={busy}
              aria-pressed={selected}
              className="group flex w-[84px] shrink-0 select-none flex-col items-center gap-1.5 rounded-2xl transition-transform active:scale-95 disabled:opacity-50"
            >
              <div
                className={`relative h-24 w-20 overflow-hidden rounded-2xl border-2 transition-all duration-150 ${
                  selected ? 'scale-105' : 'border-white/10 bg-zinc-900'
                }`}
                style={
                  selected
                    ? { borderColor: opt.accent, boxShadow: `0 0 18px ${opt.accent}66, 0 6px 16px rgba(0,0,0,0.5)` }
                    : { boxShadow: '0 4px 12px rgba(0,0,0,0.4)' }
                }
              >
                {thumb ? (
                  <img src={thumb} alt={opt.label} draggable={false} className="h-full w-full object-cover" />
                ) : (
                  <div className="flex h-full w-full animate-pulse flex-col items-center justify-center bg-zinc-800/80">
                    <Spinner className="h-5 w-5 text-primary-light" />
                  </div>
                )}
                {/* banda inferior con el color de acento del filtro */}
                <span className="absolute inset-x-0 bottom-0 h-1" style={{ background: opt.accent }} />
                {selected && (
                  <span
                    className="absolute -right-1.5 -top-1.5 z-10 flex h-6 w-6 items-center justify-center rounded-full shadow-lg"
                    style={{ background: opt.accent }}
                  >
                    <svg
                      viewBox="0 0 24 24"
                      className="h-3.5 w-3.5 text-zinc-950"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth={3.5}
                      aria-hidden="true"
                    >
                      <path d="M5 13l4 4L19 7" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </span>
                )}
              </div>
              <span
                className={`max-w-[84px] truncate font-mono text-[11px] tracking-wide ${
                  selected ? 'font-bold' : 'font-medium text-zinc-400 group-hover:text-zinc-200'
                }`}
                style={selected ? { color: opt.accent } : undefined}
              >
                {opt.label}
              </span>
            </button>
          );
        })}

        {/* botón grande y colorido para desplegar los sliders de ajuste fino */}
        <button
          type="button"
          onClick={() => !busy && setSlidersOpen((o) => !o)}
          disabled={busy}
          aria-expanded={slidersOpen}
          className={`flex h-24 w-[84px] shrink-0 select-none flex-col items-center justify-center gap-1.5 rounded-2xl border-2 transition-all active:scale-95 disabled:opacity-50 ${
            slidersOpen
              ? 'scale-105 border-primary bg-primary-soft shadow-btn-primary'
              : 'border-white/10 bg-zinc-900 hover:border-primary/50'
          }`}
        >
          <svg
            viewBox="0 0 24 24"
            className={`h-7 w-7 ${slidersOpen ? 'text-primary-light' : 'text-zinc-300'}`}
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
            <circle cx="16" cy="7" r="2.2" />
            <circle cx="10" cy="17" r="2.2" />
          </svg>
          <span
            className={`font-mono text-[11px] font-bold uppercase tracking-wider ${
              slidersOpen ? 'text-primary-light' : 'text-zinc-300'
            }`}
          >
            {slidersOpen ? 'Ocultar' : 'Ajustes'}
          </span>
        </button>
      </div>

      {/* sliders: brillo / contraste / nitidez encima del filtro elegido */}
      {slidersOpen && (
        <div
          className={`mt-2 rounded-2xl border border-white/10 bg-zinc-900/70 p-3 ${
            busy ? 'pointer-events-none opacity-60' : ''
          }`}
        >
          <Slider
            label={t('filter.brightness')}
            min={-100}
            max={100}
            value={adj.brightness}
            onChange={(v) => handleAdj('brightness', v)}
          />
          <Slider
            label={t('filter.contrast')}
            min={-100}
            max={100}
            value={adj.contrast}
            onChange={(v) => handleAdj('contrast', v)}
          />
          <Slider
            label={t('filter.sharpen')}
            min={0}
            max={100}
            value={adj.sharpen}
            onChange={(v) => handleAdj('sharpen', v)}
          />
        </div>
      )}
    </section>
  );
}
