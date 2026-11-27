/* Tarjeta de página del editor de documento.
 * - Miniatura nítida (object URL de thumbUrls) con la rotación aplicada en CSS.
 * - Nº de página, badge de filtro aplicado, badge OCR con check y badge "sin recorte".
 * - Acciones por página GRANDES (56px): subir, bajar, menú, rotar, duplicar y
 *   eliminar (doble tap para confirmar). Reordenar también con drag & drop HTML5.
 * Mantiene el contrato previo de props que le pasa DocEditor.
 */
import { useEffect, useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode } from 'react';
import { FILTERS, type DocPage, type FilterId, type Rotation } from '../../types';
import { deletePage, duplicatePage, touchDoc, updatePage } from '../../lib/db';
import { useStore } from '../../lib/store';
import { t } from '../../lib/i18n';
import { Spinner } from '../common/ui';
import { useThumbUrl } from './thumbUrls';

export interface PageCardProps {
  page: DocPage;
  index: number;
  total: number;
  dragging: boolean;
  dropActive: boolean;
  onOpen: () => void;
  onMove: (delta: -1 | 1) => void;
  onMenu: () => void;
  onDragStart: (e: DragEvent<HTMLDivElement>) => void;
  onDragOverCard: (e: DragEvent<HTMLDivElement>) => void;
  onDropCard: (e: DragEvent<HTMLDivElement>) => void;
  onDragEnd: () => void;
}

/** Color del badge según el filtro aplicado. */
const FILTER_BADGE_CLASS: Record<FilterId, string> = {
  color: 'bg-fuchsia-400/15 text-fuchsia-300 ring-fuchsia-400/40',
  original: 'bg-cyan-400/15 text-cyan-300 ring-cyan-400/40',
  bw: 'bg-white/10 text-zinc-100 ring-white/30',
  gray: 'bg-slate-400/20 text-slate-200 ring-slate-300/40'
};

/** Botón de acción grande (56px) con icono + etiqueta, para usar con el pulgar. */
function ActionButton({
  label,
  onClick,
  disabled = false,
  className,
  children
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  className: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={`flex h-14 flex-col items-center justify-center gap-0.5 rounded-xl text-[10px] font-bold uppercase tracking-wide ring-1 transition-all active:scale-95 disabled:opacity-30 ${className}`}
    >
      {children}
      <span className="max-w-full truncate px-0.5">{label}</span>
    </button>
  );
}

export default function PageCard({
  page,
  index,
  total,
  dragging,
  dropActive,
  onOpen,
  onMove,
  onMenu,
  onDragStart,
  onDragOverCard,
  onDropCard,
  onDragEnd
}: PageCardProps) {
  const toast = useStore((s) => s.toast);
  const thumbUrl = useThumbUrl(page);

  const isRaw = page.status === 'raw' || page.processedBlob === null;
  const hasOcr = (page.ocrText ?? '').trim().length > 0;

  /* ---------- Badge de filtro aplicado ---------- */
  const filterDef = FILTERS.find((f) => f.id === page.filterId);
  const adj = page.adjustments;
  const hasAdjustments = adj.brightness !== 0 || adj.contrast !== 0 || adj.sharpen !== 0;
  const filterActive = page.filterId !== 'original' || hasAdjustments;
  const filterLabel = filterDef ? t(filterDef.labelKey) : page.filterId;
  const filterBadgeText =
    page.filterId === 'original' && hasAdjustments ? `${filterLabel} + ajustes` : filterLabel;

  /* ---------- Rotación aplicada en la preview ---------- */
  const rot = page.rotation;
  const landscape = rot === 90 || rot === 270;
  const aspectCls = landscape ? 'aspect-[4/3]' : 'aspect-[3/4]';
  const rotStyle = rot === 0 ? undefined : { transform: `rotate(${rot}deg)` };

  /* ---------- Acciones de página (directas, sin menú intermedio) ---------- */

  const rotate = async (): Promise<void> => {
    const next = ((page.rotation + 90) % 360) as Rotation;
    try {
      await updatePage(page.id, { rotation: next });
      await touchDoc(page.docId);
    } catch {
      toast(t('common.error'), 'error');
    }
  };

  const duplicate = async (): Promise<void> => {
    try {
      const copy = await duplicatePage(page.id);
      toast(copy ? 'Página duplicada' : t('common.error'), copy ? 'success' : 'error');
    } catch {
      toast(t('common.error'), 'error');
    }
  };

  // Eliminar con doble tap: el primer toque arma el botón (3 s), el segundo borra.
  const [armDelete, setArmDelete] = useState(false);
  const armTimer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (armTimer.current !== null) window.clearTimeout(armTimer.current);
    },
    []
  );
  const handleDelete = (): void => {
    if (!armDelete) {
      setArmDelete(true);
      armTimer.current = window.setTimeout(() => setArmDelete(false), 3000);
      return;
    }
    if (armTimer.current !== null) window.clearTimeout(armTimer.current);
    setArmDelete(false);
    deletePage(page.id)
      .then(() => toast('Página eliminada', 'success'))
      .catch(() => toast(t('common.error'), 'error'));
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onOpen();
    }
  };

  return (
    <article
      className={`group relative flex flex-col rounded-2xl bg-obsidian-raised p-1.5 shadow-md transition-all active:scale-[0.99] ${
        dropActive ? 'scale-[1.02] ring-2 ring-accent shadow-neon' : 'ring-1 ring-white/5'
      } ${dragging ? 'opacity-40' : ''}`}
    >
      {/* Preview: marco oscuro + hoja blanca con la miniatura rotada según page.rotation */}
      <div
        role="button"
        tabIndex={0}
        aria-label={`${t('page.title')} ${index + 1}`}
        draggable
        onDragStart={onDragStart}
        onDragOver={onDragOverCard}
        onDrop={onDropCard}
        onDragEnd={onDragEnd}
        onClick={onOpen}
        onKeyDown={handleKeyDown}
        className={`relative ${aspectCls} cursor-pointer overflow-hidden rounded-xl bg-zinc-700/40 p-1.5 shadow-inner`}
      >
        <div className="h-full w-full overflow-hidden rounded-lg bg-white shadow-sm">
          {thumbUrl ? (
            <div className="flex h-full w-full items-center justify-center overflow-hidden">
              <img
                src={thumbUrl}
                alt={`${t('page.title')} ${index + 1}`}
                draggable={false}
                decoding="async"
                style={rotStyle}
                className="max-h-full max-w-full object-contain"
              />
            </div>
          ) : (
            <div className="flex h-full w-full items-center justify-center">
              <Spinner className="h-6 w-6 opacity-70" />
            </div>
          )}
        </div>

        {/* Nº de página */}
        <span className="absolute left-2 top-2 rounded-lg bg-zinc-950/85 px-2 py-1 font-mono text-xs font-bold tabular-nums text-white shadow backdrop-blur-sm">
          {index + 1}
          <span className="ml-0.5 text-[9px] font-semibold text-zinc-400">/{total}</span>
        </span>

        {/* Rotación */}
        {rot !== 0 && (
          <span className="absolute right-2 top-2 rounded-lg bg-zinc-950/85 px-1.5 py-1 font-mono text-[10px] font-bold tracking-wider text-neon-amber shadow backdrop-blur-sm">
            {rot}°
          </span>
        )}

        {/* Badges inferiores: filtro aplicado, OCR (con check) y sin recorte */}
        <span className="absolute bottom-2 left-2 flex max-w-[calc(100%-1rem)] flex-wrap gap-1">
          {filterActive && (
            <span
              className={`rounded-md px-1.5 py-0.5 font-mono text-[9px] font-bold uppercase tracking-wider ring-1 backdrop-blur-sm ${FILTER_BADGE_CLASS[page.filterId]}`}
            >
              {filterBadgeText}
            </span>
          )}
          {hasOcr && (
            <span className="flex items-center gap-0.5 rounded-md bg-emerald-400/15 px-1.5 py-0.5 font-mono text-[9px] font-bold uppercase tracking-wider text-emerald-300 ring-1 ring-emerald-400/40 backdrop-blur-sm">
              <svg viewBox="0 0 24 24" className="h-2.5 w-2.5" fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M5 13l4 4L19 7" />
              </svg>
              OCR
            </span>
          )}
          {isRaw && (
            <span className="rounded-md bg-amber-400/15 px-1.5 py-0.5 font-mono text-[9px] font-bold uppercase tracking-wider text-neon-amber ring-1 ring-amber-400/30 backdrop-blur-sm">
              Sin recorte
            </span>
          )}
        </span>

        {/* Asa de arrastre (escritorio) */}
        <span className="pointer-events-none absolute bottom-2 right-2 hidden text-zinc-500/70 group-hover:text-zinc-300 md:block">
          <svg viewBox="0 0 24 24" className="h-4 w-4" fill="currentColor" aria-hidden="true">
            <circle cx="9" cy="6" r="1.5" />
            <circle cx="15" cy="6" r="1.5" />
            <circle cx="9" cy="12" r="1.5" />
            <circle cx="15" cy="12" r="1.5" />
            <circle cx="9" cy="18" r="1.5" />
            <circle cx="15" cy="18" r="1.5" />
          </svg>
        </span>
      </div>

      {/* Acciones por página: botones grandes de colores (56px de alto) */}
      <div
        className="mt-2 grid grid-cols-3 gap-2 px-0.5 pb-0.5"
        onClick={(e) => e.stopPropagation()}
        onDragStart={(e) => e.stopPropagation()}
      >
        <ActionButton
          label={t('doc.moveUp')}
          disabled={index === 0}
          onClick={() => onMove(-1)}
          className="bg-cyan-500/15 text-cyan-300 ring-cyan-400/40 hover:bg-cyan-500/25 active:bg-cyan-500/40"
        >
          <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 19V5M5 12l7-7 7 7" />
          </svg>
        </ActionButton>
        <ActionButton
          label={t('doc.moveDown')}
          disabled={index === total - 1}
          onClick={() => onMove(1)}
          className="bg-cyan-500/15 text-cyan-300 ring-cyan-400/40 hover:bg-cyan-500/25 active:bg-cyan-500/40"
        >
          <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 5v14M5 12l7 7 7-7" />
          </svg>
        </ActionButton>
        <ActionButton
          label={t('common.options')}
          onClick={onMenu}
          className="bg-zinc-700/40 text-zinc-300 ring-white/10 hover:bg-zinc-600/50 active:bg-zinc-600"
        >
          <svg viewBox="0 0 24 24" className="h-5 w-5" fill="currentColor" aria-hidden="true">
            <circle cx="5" cy="12" r="1.8" />
            <circle cx="12" cy="12" r="1.8" />
            <circle cx="19" cy="12" r="1.8" />
          </svg>
        </ActionButton>
        <ActionButton
          label={t('crop.rotate')}
          onClick={() => void rotate()}
          className="bg-amber-400/15 text-amber-300 ring-amber-400/40 hover:bg-amber-400/25 active:bg-amber-400/40"
        >
          <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M21 12a9 9 0 11-2.6-6.4" />
            <path d="M21 3v6h-6" />
          </svg>
        </ActionButton>
        <ActionButton
          label={t('doc.duplicate')}
          onClick={() => void duplicate()}
          className="bg-violet-400/15 text-violet-300 ring-violet-400/40 hover:bg-violet-400/25 active:bg-violet-400/40"
        >
          <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="9" y="9" width="11" height="11" rx="2" />
            <path d="M5 15V5a2 2 0 012-2h10" />
          </svg>
        </ActionButton>
        <ActionButton
          label={armDelete ? '¿Confirmar?' : t('common.delete')}
          onClick={handleDelete}
          className={
            armDelete
              ? 'bg-red-600 text-white ring-red-300 shadow-lg shadow-red-950/60'
              : 'bg-red-500/15 text-red-300 ring-red-400/40 hover:bg-red-500/30 active:bg-red-500/50'
          }
        >
          <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 002 2h6a2 2 0 002-2l1-12M9 7V5a1 1 0 011-1h4a1 1 0 011 1v2" />
          </svg>
        </ActionButton>
      </div>
    </article>
  );
}
