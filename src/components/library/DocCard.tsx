/*
 * Tarjeta de documento: marco de página con la miniatura real, badges
 * superpuestos «OCR» (verde) y «N págs» (oscuro), título, fecha/carpeta en
 * mono, botón «…» (menú completo) y fila de acciones rápidas grandes y
 * coloreadas: Abrir (cian), Exportar PDF (ámbar) y Extraer OCR (violeta).
 * En modo selección el tap marca/desmarca y se muestra un checkbox violeta
 * grande y visible sobre la esquina de la página.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import type { Doc, DocPage } from '../../types';
import { db } from '../../lib/db';
import { t } from '../../lib/i18n';
import { relDateShort } from './format';
import { IconCheckCircle, IconExport, IconMore, IconOpen, IconText } from './icons';
import { useLongPress } from './useLongPress';

interface DocCardProps {
  doc: Doc;
  folderName: string | null;
  onOpen: () => void;
  /** Exportar el documento a PDF (pantalla Exportar). */
  onExport?: () => void;
  /** Extraer el texto OCR del documento. */
  onOcr?: () => void;
  onMenu: () => void;
  /** Modo selección: el tap alterna la marca en vez de abrir el documento. */
  selectMode?: boolean;
  selected?: boolean;
  onToggleSelect?: () => void;
}

type CardTone = 'cyan' | 'amber' | 'violet';

const CARD_TONES: Record<CardTone, string> = {
  cyan: 'bg-cyan-500/15 text-cyan-300 hover:bg-cyan-500/30 active:bg-cyan-500/40',
  amber: 'bg-amber-500/15 text-amber-300 hover:bg-amber-500/30 active:bg-amber-500/40',
  violet: 'bg-violet-500/15 text-violet-300 hover:bg-violet-500/30 active:bg-violet-500/40'
};

/** Botón de acción rápida de la tarjeta (gordo, coloreado, solo icono). */
function CardAction({
  tone,
  label,
  icon,
  onClick
}: {
  tone: CardTone;
  label: string;
  icon: ReactNode;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={(e) => {
        e.stopPropagation();
        onClick?.();
      }}
      className={`flex h-12 min-w-0 flex-1 items-center justify-center rounded-xl transition-colors active:scale-95 ${CARD_TONES[tone]}`}
    >
      {icon}
    </button>
  );
}

/** «1 pág» / «3 págs» para metadatos y badge. */
function pagesLabel(n: number): string {
  return n === 1 ? '1 pág' : `${n} págs`;
}

export default function DocCard({
  doc,
  folderName,
  onOpen,
  onExport,
  onOcr,
  onMenu,
  selectMode = false,
  selected = false,
  onToggleSelect
}: DocCardProps) {
  const press = useLongPress(onMenu);
  const [thumbUrl, setThumbUrl] = useState<string | null>(null);

  /** Portada real del documento (coverPageId si existe, si no la página 0). */
  const cover = useLiveQuery(async (): Promise<DocPage | null> => {
    if (doc.coverPageId) {
      const byId = await db.pages.get(doc.coverPageId);
      if (byId) return byId;
    }
    return (await db.pages.where('[docId+index]').equals([doc.id, 0]).first()) ?? null;
  }, [doc.id, doc.coverPageId]);

  useEffect(() => {
    const blob = cover?.thumbBlob ?? cover?.processedBlob ?? cover?.originalBlob ?? null;
    if (!blob) {
      setThumbUrl(null);
      return;
    }
    const url = URL.createObjectURL(blob);
    setThumbUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [cover]);

  const title = doc.title || t('doc.untitled');
  const hasOcr = (cover?.ocrText ?? '').trim().length > 0;
  const pages = Math.max(0, doc.pageCount);
  const metaRight = folderName ?? pagesLabel(pages);

  return (
    <div
      {...(selectMode ? {} : press.handlers)}
      onClick={() => {
        if (selectMode) {
          onToggleSelect?.();
          return;
        }
        if (!press.didLongPress()) onOpen();
      }}
      onContextMenu={(e) => {
        if (selectMode) return;
        e.preventDefault();
        if (!press.didLongPress()) onMenu();
      }}
      role="button"
      tabIndex={0}
      aria-label={title}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          if (selectMode) onToggleSelect?.();
          else onOpen();
        }
      }}
      className={`group relative flex cursor-pointer select-none flex-col overflow-hidden rounded-2xl border bg-surface-raised p-2 shadow-lg shadow-black/25 transition-all duration-150 focus:outline-none active:scale-[0.99] ${
        selected
          ? 'border-violet-400 ring-2 ring-violet-400'
          : 'border-zinc-800 hover:border-zinc-600 focus-visible:border-accent'
      }`}
    >
      {/* Marco de página: tarjeta oscura + hoja blanca redondeada con la miniatura real */}
      <div className="relative w-full overflow-hidden rounded-xl bg-black/40 p-1.5 shadow-inner">
        <div className="relative aspect-[4/5] w-full overflow-hidden rounded-lg bg-white">
          {thumbUrl ? (
            <img
              src={thumbUrl}
              alt={title}
              loading="lazy"
              className="absolute inset-0 h-full w-full object-cover object-top"
            />
          ) : (
            /* Hoja simulada mientras no hay miniatura (página en proceso o sin páginas) */
            <div className="absolute inset-0 flex flex-col gap-1.5 bg-white p-3">
              <div className="h-2 w-1/2 rounded-sm bg-slate-700/80" />
              <div className="mt-1 h-1 w-full rounded-full bg-slate-200" />
              <div className="h-1 w-5/6 rounded-full bg-slate-200" />
              <div className="h-1 w-4/6 rounded-full bg-slate-200" />
              <div className="mt-1 grid grid-cols-2 gap-1">
                <div className="h-4 rounded bg-slate-100" />
                <div className="h-4 rounded bg-slate-100" />
              </div>
            </div>
          )}
        </div>

        {/* Checkbox violeta del modo selección (esquina de la hoja, bien visible) */}
        {selectMode && (
          <button
            type="button"
            aria-pressed={selected}
            aria-label={selected ? `Deseleccionar ${title}` : `Seleccionar ${title}`}
            onClick={(e) => {
              e.stopPropagation();
              onToggleSelect?.();
            }}
            className={`absolute right-2 top-2 z-10 flex h-9 w-9 items-center justify-center rounded-xl border-[3px] shadow-lg backdrop-blur-sm transition-all ${
              selected
                ? 'border-violet-200 bg-violet-500 text-white ring-2 ring-violet-300/70'
                : 'border-white/70 bg-zinc-950/70 text-transparent hover:border-violet-300'
            }`}
          >
            <svg
              viewBox="0 0 24 24"
              className="h-5 w-5"
              fill="none"
              stroke="currentColor"
              strokeWidth="3.4"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="m5 13 4 4L19 7" />
            </svg>
          </button>
        )}

        {/* Badges superpuestos: OCR (verde) + nº de páginas (oscuro) */}
        <div className="absolute bottom-2 left-2 z-10 flex items-center gap-1">
          {hasOcr && (
            <span className="flex items-center gap-1 rounded-lg bg-zinc-950/85 px-2 py-1 font-mono text-[11px] font-bold tracking-wide text-emerald-300 shadow-sm backdrop-blur-sm">
              <IconCheckCircle className="h-3.5 w-3.5" />
              OCR
            </span>
          )}
          {pages > 0 && (
            <span className="rounded-lg bg-zinc-950/85 px-2 py-1 font-mono text-[11px] font-bold tracking-wide text-zinc-100 shadow-sm backdrop-blur-sm">
              {pagesLabel(pages)}
            </span>
          )}
        </div>
      </div>

      {/* Título truncado + fecha/carpeta en mono + menú «…» */}
      <div className="mt-2 flex flex-1 flex-col px-1 pb-0.5">
        <h3 className="truncate text-sm font-bold leading-snug text-[#dde2f5]">{title}</h3>
        <div className="mt-1 flex items-center justify-between gap-1">
          <span className="min-w-0 truncate font-mono text-[10px] tracking-wide text-zinc-500">
            {relDateShort(doc.updatedAt)} · {metaRight}
          </span>
          {!selectMode && (
            <button
              type="button"
              aria-label="Más opciones (renombrar, mover, eliminar)"
              title="Más opciones"
              onClick={(e) => {
                e.stopPropagation();
                onMenu();
              }}
              className="-mr-1 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-zinc-800 text-zinc-300 transition-colors hover:bg-zinc-700 hover:text-zinc-100 active:scale-95"
            >
              <IconMore className="h-5 w-5" />
            </button>
          )}
        </div>
      </div>

      {/* Acciones rápidas grandes y coloreadas: abrir / exportar PDF / OCR */}
      {!selectMode && (
        <div className="mt-2 flex gap-1.5 px-1 pb-1">
          <CardAction tone="cyan" label={`Abrir ${title}`} icon={<IconOpen className="h-5 w-5" />} onClick={onOpen} />
          <CardAction
            tone="amber"
            label={`Exportar ${title} a PDF`}
            icon={<IconExport className="h-5 w-5" />}
            onClick={onExport}
          />
          <CardAction
            tone="violet"
            label={`Extraer texto OCR de ${title}`}
            icon={<IconText className="h-5 w-5" />}
            onClick={onOcr}
          />
        </div>
      )}
    </div>
  );
}
