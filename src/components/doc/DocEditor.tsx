/* Editor de documento multipágina: rejilla de miniaturas, reordenar
 * (botones grandes + drag & drop), rotar, duplicar, eliminar, añadir páginas
 * (cámara / galería), título editable en el header y OCR de todo el documento
 * con progreso por página (barra, %, chips por página y estado del motor).
 * El resultado del OCR se guarda en cada página (texto + palabras + confianza)
 * y se marca visualmente en la tarjeta. Datos en vivo con useLiveQuery.
 */
import { useRef, useState } from 'react';
import type { ButtonHTMLAttributes, ChangeEvent, DragEvent, FormEvent, ReactNode } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import type { DocPage, Rotation } from '../../types';
import {
  addRawPage,
  deletePage,
  duplicatePage,
  getDoc,
  getPages,
  reorderPages,
  touchDoc,
  updateDoc,
  updatePage
} from '../../lib/db';
import { imageDims } from '../../lib/imageUtils';
import { runOcr } from '../../lib/ocrClient';
import { applyFilter } from '../../lib/filtersClient';
import { autoProcessRawPages } from '../../lib/detectClient';
import { useStore } from '../../lib/store';
import { t } from '../../lib/i18n';
import { Button, EmptyState, IconButton, Modal, Spinner, TopBar } from '../common/ui';
import DocMeta from './DocMeta';
import PageCard from './PageCard';

/** Botón principal grande (mín. 64px) y colorido, pensado para usarse con el pulgar abajo. */
function BigButton({ className = '', children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      className={`inline-flex min-h-[64px] items-center justify-center gap-2.5 rounded-2xl px-5 text-base font-extrabold tracking-tight shadow-lg transition-all hover:brightness-110 active:scale-[0.97] disabled:pointer-events-none disabled:opacity-40 ${className}`}
      {...rest}
    >
      {children}
    </button>
  );
}

/** Fila de acción grande dentro de modales (56px, con icono en pastilla de color). */
function MenuAction({
  icon,
  label,
  tone,
  danger = false,
  disabled = false,
  onClick
}: {
  icon: ReactNode;
  label: string;
  tone?: string;
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={`flex h-14 w-full items-center gap-3 rounded-xl px-3 text-left text-base font-bold transition-colors active:scale-[0.99] disabled:pointer-events-none disabled:opacity-40 ${
        danger
          ? 'bg-red-600/90 text-white hover:bg-red-500 active:bg-red-700'
          : 'bg-zinc-800 text-zinc-100 hover:bg-zinc-700 active:bg-zinc-600'
      }`}
    >
      <span
        className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-lg ring-1 ${
          danger ? 'bg-white/15 text-white ring-white/25' : (tone ?? 'bg-zinc-700 text-zinc-300 ring-white/10')
        }`}
      >
        {icon}
      </span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </button>
  );
}

interface OcrAllState {
  running: boolean;
  current: number;
  total: number;
  progress: number; // 0..1 global
  status: string; // estado del motor tesseract en español
  doneIds: string[]; // páginas ya procesadas en este lote (para los chips)
}

export default function DocEditor({ docId }: { docId: string }) {
  const navigate = useStore((s) => s.navigate);
  const back = useStore((s) => s.back);
  const toast = useStore((s) => s.toast);

  // null = cargando, undefined = el documento no existe
  const doc = useLiveQuery(() => getDoc(docId), [docId], null);
  const pages = useLiveQuery(() => getPages(docId), [docId], null);

  const [renameOpen, setRenameOpen] = useState(false);
  const [renameValue, setRenameValue] = useState('');
  const [menuPageId, setMenuPageId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DocPage | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);

  /* ---------- OCR a todo el documento (100% offline) ---------- */
  const [ocrAll, setOcrAll] = useState<OcrAllState>({
    running: false,
    current: 0,
    total: 0,
    progress: 0,
    status: '',
    doneIds: []
  });
  const [ocrViewOpen, setOcrViewOpen] = useState(false);
  const ocrCancelRef = useRef(false);

  const combinedOcrText = (pages ?? [])
    .map((p, idx) => ((p.ocrText ?? '').trim() ? `--- Página ${idx + 1} ---\n${(p.ocrText ?? '').trim()}` : ''))
    .filter(Boolean)
    .join('\n\n');

  const copyAllOcr = async (): Promise<void> => {
    if (!combinedOcrText) return;
    try {
      await navigator.clipboard.writeText(combinedOcrText);
      toast(t('common.copied'), 'success');
    } catch {
      toast(t('common.error'), 'error');
    }
  };

  const downloadAllOcrTxt = (): void => {
    if (!combinedOcrText) return;
    const blob = new Blob([combinedOcrText], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(doc?.title || 'documento').replace(/[^a-z0-9_-]+/gi, '_')}-ocr.txt`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  };

  async function runOcrAllPages(): Promise<void> {
    if (!pages || ocrAll.running) return;
    const ready = pages.filter((p) => p.status === 'ready' && p.processedBlob);
    if (ready.length === 0) {
      toast('No hay páginas recortadas para hacer OCR. Añade o recorta páginas primero.', 'error');
      return;
    }
    ocrCancelRef.current = false;
    setOcrAll({ running: true, current: 0, total: ready.length, progress: 0, status: 'Preparando motor OCR…', doneIds: [] });
    let okCount = 0;
    let emptyCount = 0;
    try {
      for (let i = 0; i < ready.length; i++) {
        if (ocrCancelRef.current) break;
        const page = ready[i];
        setOcrAll((s) => ({ ...s, current: i + 1, progress: i / ready.length, status: 'Preparando imagen…' }));
        try {
          // OCR sobre la página con su filtro aplicado (como en la vista individual)
          const filtered = await applyFilter({
            blob: page.processedBlob as Blob,
            filterId: page.filterId,
            adjustments: page.adjustments,
            maxWidth: 1600
          });
          const res = await runOcr(filtered.blob, 'spa+eng', (p) => {
            const frac = (i + p.progress) / ready.length;
            setOcrAll((s) => ({ ...s, progress: frac, status: p.status }));
          });
          const chars = res.text.trim().length;
          if (chars > 0) okCount++;
          else emptyCount++;
          // Resultado guardado EN LA PÁGINA: texto + palabras + idioma + confianza
          await updatePage(page.id, {
            ocrText: res.text,
            ocrWords: res.words,
            ocrLang: 'spa+eng',
            ocrConfidence: res.confidence
          });
        } catch {
          // Una página que falla no detiene el lote
          emptyCount++;
        } finally {
          setOcrAll((s) => ({ ...s, doneIds: [...s.doneIds, page.id] }));
        }
      }
      if (ocrCancelRef.current) {
        toast('OCR cancelado.', 'info');
      } else if (okCount > 0) {
        toast(
          `OCR completado: texto en ${okCount} de ${ready.length} páginas${emptyCount > 0 ? ` (${emptyCount} sin texto legible)` : ''}.`,
          'success'
        );
        setOcrViewOpen(true);
      } else {
        toast('No se detectó texto legible. Prueba con el filtro B&N, más luz o mejor enfoque.', 'error');
      }
    } finally {
      setOcrAll({ running: false, current: 0, total: 0, progress: 0, status: '', doneIds: [] });
      ocrCancelRef.current = false;
    }
  }
  const [overId, setOverId] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const loading = doc === null;

  /* ---------- Reordenar ---------- */

  const movePage = (pageId: string, delta: -1 | 1): void => {
    if (!pages) return;
    const ids = pages.map((p) => p.id);
    const i = ids.indexOf(pageId);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    reorderPages(docId, ids).catch(() => toast(t('common.error'), 'error'));
  };

  const clearDrag = (): void => {
    setDragId(null);
    setOverId(null);
  };

  const makeDragStart = (pageId: string) => (e: DragEvent<HTMLDivElement>): void => {
    setDragId(pageId);
    e.dataTransfer.effectAllowed = 'move';
    try {
      e.dataTransfer.setData('text/plain', pageId);
    } catch {
      /* algunos navegadores antiguos lo rechazan */
    }
  };

  const makeDragOver = (targetId: string) => (e: DragEvent<HTMLDivElement>): void => {
    if (!dragId) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (overId !== targetId) setOverId(targetId);
  };

  const makeDrop = (targetId: string) => (e: DragEvent<HTMLDivElement>): void => {
    e.preventDefault();
    e.stopPropagation();
    const id = dragId ?? e.dataTransfer.getData('text/plain');
    if (pages && id && id !== targetId) {
      const from = pages.findIndex((p) => p.id === id);
      if (from >= 0) {
        const ids = pages.map((p) => p.id);
        ids.splice(from, 1);
        const to = ids.indexOf(targetId);
        if (to >= 0) ids.splice(to, 0, id);
        reorderPages(docId, ids).catch(() => toast(t('common.error'), 'error'));
      }
    }
    clearDrag();
  };

  /* ---------- Acciones de página ---------- */

  const menuPage: DocPage | null = menuPageId
    ? (pages?.find((p) => p.id === menuPageId) ?? null)
    : null;
  const menuIndex = menuPageId ? (pages?.findIndex((p) => p.id === menuPageId) ?? -1) : -1;

  const rotatePage = async (page: DocPage): Promise<void> => {
    setMenuPageId(null);
    // Ciclo completo 0 → 90 → 180 → 270 → 0
    const next = ((page.rotation + 90) % 360) as Rotation;
    try {
      await updatePage(page.id, { rotation: next });
      await touchDoc(docId);
      toast(`Página girada a ${next}°`, 'success');
    } catch {
      toast(t('common.error'), 'error');
    }
  };

  const duplicate = async (page: DocPage): Promise<void> => {
    setMenuPageId(null);
    try {
      const copy = await duplicatePage(page.id);
      toast(copy ? 'Página duplicada' : t('common.error'), copy ? 'success' : 'error');
    } catch {
      toast(t('common.error'), 'error');
    }
  };

  const confirmDelete = async (): Promise<void> => {
    const target = deleteTarget;
    setDeleteTarget(null);
    if (!target) return;
    try {
      await deletePage(target.id);
      toast('Página eliminada', 'success');
    } catch {
      toast(t('common.error'), 'error');
    }
  };

  /* ---------- Renombrar ---------- */

  const openRename = (): void => {
    if (!doc) return;
    setRenameValue(doc.title);
    setRenameOpen(true);
  };

  const submitRename = async (e: FormEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault();
    try {
      await updateDoc(docId, { title: renameValue.trim().slice(0, 120) });
      setRenameOpen(false);
      toast('Documento renombrado', 'success');
    } catch {
      toast(t('common.error'), 'error');
    }
  };

  /* ---------- Añadir páginas desde la galería ---------- */

  const handleFiles = async (e: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length === 0 || importing) return;
    setImporting(true);
    try {
      const newIds: string[] = [];
      for (const file of files) {
        if (!file.type.startsWith('image/')) continue;
        const dims = await imageDims(file);
        const page = await addRawPage(docId, file, dims.width, dims.height);
        newIds.push(page.id);
      }
      if (newIds.length > 0) {
        await autoProcessRawPages(newIds);
        await touchDoc(docId);
        toast(
          newIds.length === 1 ? '1 página auto-recortada y añadida' : `${newIds.length} páginas auto-recortadas y añadidas`,
          'success'
        );
      } else {
        toast('No se ha añadido ninguna imagen válida', 'error');
      }
    } catch {
      toast('No se pudo importar la imagen', 'error');
    } finally {
      setImporting(false);
    }
  };

  /* ---------- Estados de carga / doc inexistente ---------- */

  if (loading) {
    return (
      <div className="flex min-h-dvh flex-col">
        <TopBar title={t('doc.title')} onBack={back} />
        <div className="flex flex-1 items-center justify-center">
          <Spinner className="h-9 w-9" />
        </div>
      </div>
    );
  }

  if (doc === undefined) {
    return (
      <div className="flex min-h-dvh flex-col">
        <TopBar title={t('doc.title')} onBack={back} />
        <div className="flex flex-1 flex-col items-center justify-center gap-4">
          <EmptyState text="Este documento no existe o se ha eliminado." />
          <Button className="h-14" onClick={back}>{t('common.back')}</Button>
        </div>
      </div>
    );
  }

  /* ---------- Derivados para pintar (tras los early returns) ---------- */

  const readyPages = (pages ?? []).filter((p) => p.status === 'ready' && p.processedBlob);
  const ocrPageCount = (pages ?? []).filter((p) => (p.ocrText ?? '').trim().length > 0).length;
  const totalPages = pages?.length ?? doc.pageCount;

  /* ---------- Pantalla principal ---------- */

  return (
    <div className="flex min-h-dvh flex-col">
      {/* Header con título editable (lápiz) y acceso directo a exportar */}
      <TopBar
        title={doc.title || t('doc.untitled')}
        onBack={back}
        actions={
          <>
            <IconButton label={t('common.rename')} onClick={openRename}>
              <svg viewBox="0 0 24 24" className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <path d="M17 3a2.8 2.8 0 114 4L7.5 20.5 2 22l1.5-5.5L17 3z" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </IconButton>
            <IconButton label={t('doc.export')} onClick={() => navigate({ name: 'export', docId })}>
              <svg viewBox="0 0 24 24" className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8l-6-6z" />
                <path d="M14 2v6h6M12 18v-6M9 15l3-3 3 3" />
              </svg>
            </IconButton>
          </>
        }
      />

      {/* Barra de acciones del documento: OCR global (gradiente índigo) + Exportar PDF (esmeralda) */}
      <section className="mx-3 mt-3 rounded-2xl bg-surface-raised p-3 shadow-xl ring-1 ring-white/5">
        {ocrAll.running ? (
          /* Progreso por página: barra, %, estado del motor y chip por página */
          <div className="rounded-xl bg-gradient-to-r from-indigo-500/15 via-violet-500/10 to-fuchsia-500/15 p-3.5 ring-1 ring-indigo-400/30">
            <div className="flex items-center justify-between gap-2">
              <p className="flex min-w-0 items-center gap-2 text-sm font-extrabold text-white">
                <Spinner className="h-5 w-5 shrink-0" />
                OCR en progreso…
              </p>
              <span className="shrink-0 font-mono text-lg font-extrabold tabular-nums text-indigo-300">
                {Math.max(1, Math.round(ocrAll.progress * 100))}%
              </span>
            </div>
            <div className="mt-2.5 h-3.5 w-full overflow-hidden rounded-full bg-zinc-800 ring-1 ring-white/5">
              <div
                className="h-3.5 rounded-full bg-gradient-to-r from-indigo-400 via-violet-400 to-fuchsia-400 shadow-[0_0_12px_rgba(167,139,250,0.6)] transition-all duration-200"
                style={{ width: `${Math.max(3, Math.round(ocrAll.progress * 100))}%` }}
              />
            </div>
            <p className="mt-2 truncate text-xs font-semibold text-zinc-300">
              Página {ocrAll.current} de {ocrAll.total} · {ocrAll.status || 'Procesando…'}
            </p>
            <div className="mt-2.5 flex flex-wrap gap-1.5">
              {readyPages.map((p, i) => {
                const done = ocrAll.doneIds.includes(p.id);
                const isCurrent = i === ocrAll.current - 1 && !done;
                return (
                  <span
                    key={p.id}
                    className={`flex h-7 min-w-7 items-center justify-center rounded-md px-1 font-mono text-[10px] font-bold tabular-nums ring-1 ${
                      done
                        ? 'bg-emerald-400/15 text-neon-green ring-emerald-400/40'
                        : isCurrent
                          ? 'animate-pulse bg-amber-400/15 text-neon-amber ring-amber-400/40'
                          : 'bg-zinc-800 text-zinc-500 ring-white/5'
                    }`}
                  >
                    {done ? '✓' : i + 1}
                  </span>
                );
              })}
            </div>
            <Button
              variant="ghost"
              className="mt-3 h-14 w-full text-base font-bold text-red-300 hover:bg-red-500/10 active:bg-red-500/20"
              onClick={() => {
                ocrCancelRef.current = true;
              }}
            >
              {t('common.cancel')}
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-2.5 sm:flex-row">
            <BigButton
              className="min-h-[64px] flex-[1.6] bg-gradient-to-r from-indigo-500 via-violet-500 to-fuchsia-500 text-white shadow-[0_10px_32px_rgba(139,92,246,0.45)]"
              onClick={() => void runOcrAllPages()}
            >
              <svg viewBox="0 0 24 24" className="h-7 w-7 shrink-0" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <path d="M4 7V5a1 1 0 011-1h2M17 4h2a1 1 0 011 1v2M20 17v2a1 1 0 01-1 1h-2M7 20H5a1 1 0 01-1-1v-2M9 12h6M9 16h4" strokeLinecap="round" />
              </svg>
              <span className="min-w-0 flex-1 text-left leading-tight">
                <span className="block truncate text-base font-extrabold">OCR todo el documento</span>
                <span className="block text-[11px] font-semibold text-indigo-100/90">
                  100% offline · {ocrPageCount}/{totalPages} páginas con texto
                </span>
              </span>
            </BigButton>
            <BigButton
              className="min-h-[64px] flex-1 bg-emerald-400 font-extrabold text-emerald-950 shadow-neonGreen hover:bg-emerald-300"
              onClick={() => navigate({ name: 'export', docId })}
            >
              <svg viewBox="0 0 24 24" className="h-6 w-6 shrink-0" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8l-6-6z" />
                <path d="M14 2v6h6M9 13h6M9 17h4" />
              </svg>
              {t('doc.export')}
            </BigButton>
          </div>
        )}
        {combinedOcrText && !ocrAll.running && (
          <BigButton
            className="mt-2.5 min-h-[56px] w-full bg-cyan-400/10 font-bold text-accent ring-2 ring-accent/40 hover:bg-cyan-400/20"
            onClick={() => setOcrViewOpen(true)}
          >
            <svg viewBox="0 0 24 24" className="h-6 w-6 shrink-0" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z" strokeLinejoin="round" />
              <circle cx="12" cy="12" r="3" />
            </svg>
            Ver texto OCR extraído ({combinedOcrText.length} caracteres)
          </BigButton>
        )}
      </section>

      {/* Título (tap → renombrar) + contador de páginas */}
      <button
        type="button"
        onClick={openRename}
        className="mx-3 mt-2.5 flex w-[calc(100%-1.5rem)] items-center gap-2.5 rounded-2xl bg-obsidian-raised px-4 py-3.5 text-left ring-1 ring-white/5 transition-colors active:bg-zinc-800"
        aria-label={t('common.rename')}
      >
        <svg viewBox="0 0 24 24" className="h-5 w-5 shrink-0 text-accent" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <path d="M17 3a2.8 2.8 0 114 4L7.5 20.5 2 22l1.5-5.5L17 3z" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <span className="min-w-0 flex-1 truncate text-base font-bold text-[#dde2f5]">
          {doc.title || t('doc.untitled')}
        </span>
        <span className="shrink-0 rounded-full bg-zinc-800 px-3 py-1.5 font-mono text-xs font-bold tabular-nums text-zinc-300">
          {t('library.pages', { n: totalPages })}
        </span>
      </button>

      <DocMeta doc={doc} />

      <main className="flex-1">
        <div className="flex items-center justify-between px-4 pt-4">
          <h2 className="font-mono text-[10px] font-bold uppercase tracking-widest text-zinc-500">
            {t('doc.pages')}
          </h2>
          <p className="hidden font-mono text-[10px] uppercase tracking-wider text-zinc-600 md:block">
            {t('doc.reorderHint')}
          </p>
        </div>

        {pages === null ? (
          <div className="flex justify-center py-16">
            <Spinner className="h-8 w-8" />
          </div>
        ) : pages.length === 0 ? (
          <EmptyState text="Este documento todavía no tiene páginas. Añade con la cámara o desde la galería." />
        ) : (
          <div
            className="grid grid-cols-2 gap-3 p-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5"
            onDragOver={(e) => {
              if (dragId) e.preventDefault();
            }}
            onDrop={() => clearDrag()}
          >
            {pages.map((page, i) => (
              <PageCard
                key={page.id}
                page={page}
                index={i}
                total={pages.length}
                dragging={dragId === page.id}
                dropActive={dragId !== null && dragId !== page.id && overId === page.id}
                onOpen={() => navigate({ name: 'page', docId, pageId: page.id })}
                onMove={(delta) => movePage(page.id, delta)}
                onMenu={() => setMenuPageId(page.id)}
                onDragStart={makeDragStart(page.id)}
                onDragOverCard={makeDragOver(page.id)}
                onDropCard={makeDrop(page.id)}
                onDragEnd={clearDrag}
              />
            ))}
          </div>
        )}
      </main>

      {/* Barra inferior gorda: añadir páginas con cámara o galería */}
      <div className="pb-safe sticky bottom-0 z-20 mt-auto border-t border-zinc-800 bg-surface/95 px-3 py-3 backdrop-blur">
        <div className="mx-auto flex max-w-3xl gap-3">
          <BigButton
            className="h-16 flex-1 bg-accent text-[#03222b] shadow-neon hover:bg-cyan-300"
            onClick={() => navigate({ name: 'camera', docId })}
          >
            <svg viewBox="0 0 24 24" className="h-7 w-7 shrink-0" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
              <path
                d="M4 8a2 2 0 012-2h1.6l1.2-1.6A2 2 0 0110.4 3h3.2a2 2 0 011.6.8L16.4 5H18a2 2 0 012 2v10a2 2 0 01-2 2H6a2 2 0 01-2-2V8z"
                strokeLinejoin="round"
              />
              <circle cx="12" cy="13" r="3.5" />
            </svg>
            {t('doc.addCamera')}
          </BigButton>
          <BigButton
            className="h-16 flex-1 bg-violet-500 text-white shadow-[0_10px_28px_rgba(139,92,246,0.4)] hover:bg-violet-400"
            disabled={importing}
            onClick={() => fileInputRef.current?.click()}
          >
            {importing ? (
              <Spinner className="h-6 w-6 shrink-0" />
            ) : (
              <svg viewBox="0 0 24 24" className="h-7 w-7 shrink-0" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
                <rect x="3" y="5" width="18" height="14" rx="2" />
                <circle cx="8.5" cy="10" r="1.5" />
                <path d="M21 15l-5-5-9 9" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            )}
            {t('doc.addGallery')}
          </BigButton>
        </div>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple
          className="hidden"
          onChange={(e) => void handleFiles(e)}
        />
      </div>

      {/* Renombrar documento */}
      <Modal open={renameOpen} onClose={() => setRenameOpen(false)} title={t('common.rename')}>
        <form
          onSubmit={(e) => {
            void submitRename(e);
          }}
        >
          <label htmlFor="doc-rename-input" className="block text-sm text-zinc-400">
            {t('doc.renamePrompt')}
          </label>
          <input
            id="doc-rename-input"
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            maxLength={120}
            autoFocus
            className="mt-1.5 h-12 w-full rounded-xl border border-zinc-700 bg-surface px-3 text-base text-zinc-100 outline-none focus:border-accent"
          />
          <div className="mt-4 flex justify-end gap-2">
            <Button type="button" variant="ghost" className="h-14 px-5" onClick={() => setRenameOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" className="h-14 bg-accent px-5 font-bold text-zinc-950 hover:bg-cyan-300">
              {t('common.save')}
            </Button>
          </div>
        </form>
      </Modal>

      {/* Menú de acciones de página (botones grandes y de colores) */}
      <Modal
        open={menuPage !== null}
        onClose={() => setMenuPageId(null)}
        title={menuPage ? `${t('page.title')} ${menuIndex + 1}` : t('common.options')}
      >
        {menuPage && (
          <div className="flex flex-col gap-2.5">
            <MenuAction
              tone="bg-sky-500/15 text-sky-300 ring-sky-400/30"
              disabled={menuIndex <= 0}
              onClick={() => {
                movePage(menuPage.id, -1);
                setMenuPageId(null);
              }}
              icon={
                <svg viewBox="0 0 24 24" className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M12 19V5M5 12l7-7 7 7" />
                </svg>
              }
              label="Mover arriba"
            />
            <MenuAction
              tone="bg-sky-500/15 text-sky-300 ring-sky-400/30"
              disabled={menuIndex < 0 || menuIndex >= (pages?.length ?? 0) - 1}
              onClick={() => {
                movePage(menuPage.id, 1);
                setMenuPageId(null);
              }}
              icon={
                <svg viewBox="0 0 24 24" className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M12 5v14M5 12l7 7 7-7" />
                </svg>
              }
              label="Mover abajo"
            />
            <MenuAction
              tone="bg-amber-400/15 text-neon-amber ring-amber-400/30"
              onClick={() => void rotatePage(menuPage)}
              icon={
                <svg viewBox="0 0 24 24" className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
                  <path d="M21 12a9 9 0 11-2.6-6.4" strokeLinecap="round" />
                  <path d="M21 3v6h-6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              }
              label={`Rotar 90° (ahora ${menuPage.rotation}°)`}
            />
            <MenuAction
              tone="bg-violet-500/15 text-violet-300 ring-violet-400/30"
              onClick={() => void duplicate(menuPage)}
              icon={
                <svg viewBox="0 0 24 24" className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
                  <rect x="9" y="9" width="11" height="11" rx="2" />
                  <path d="M5 15V5a2 2 0 012-2h10" strokeLinecap="round" />
                </svg>
              }
              label={t('doc.duplicate')}
            />
            <MenuAction
              danger
              onClick={() => {
                setDeleteTarget(menuPage);
                setMenuPageId(null);
              }}
              icon={
                <svg viewBox="0 0 24 24" className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
                  <path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 002 2h6a2 2 0 002-2l1-12M9 7V5a1 1 0 011-1h4a1 1 0 011 1v2" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              }
              label={t('common.delete')}
            />
          </div>
        )}
      </Modal>

      {/* Confirmación de borrado */}
      <Modal open={deleteTarget !== null} onClose={() => setDeleteTarget(null)} title={t('common.confirm')}>
        <p className="text-sm text-zinc-300">{t('doc.deletePageConfirm')}</p>
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="ghost" className="h-14 px-5" onClick={() => setDeleteTarget(null)}>
            {t('common.cancel')}
          </Button>
          <Button variant="danger" className="h-14 px-5 font-bold" onClick={() => void confirmDelete()}>
            {t('common.delete')}
          </Button>
        </div>
      </Modal>

      {/* Visor de texto OCR completo del documento, con resumen por página */}
      <Modal open={ocrViewOpen} onClose={() => setOcrViewOpen(false)} title="Texto OCR extraído" wide>
        {(pages ?? []).some((p) => (p.ocrText ?? '').trim()) && (
          <div className="mb-3 flex flex-wrap gap-1.5">
            {(pages ?? []).map((p, i) =>
              (p.ocrText ?? '').trim() ? (
                <span
                  key={p.id}
                  className="rounded-lg bg-emerald-400/10 px-2 py-1 font-mono text-[10px] font-bold text-neon-green ring-1 ring-emerald-400/30"
                >
                  Pág {i + 1} · {p.ocrText.trim().length} car.
                  {p.ocrConfidence > 0 ? ` · ${Math.round(p.ocrConfidence)}%` : ''}
                </span>
              ) : null
            )}
          </div>
        )}
        <pre className="max-h-[50dvh] select-text overflow-auto whitespace-pre-wrap break-words rounded-xl bg-obsidian-raised p-3 font-mono text-xs leading-relaxed text-[#dde2f5] ring-1 ring-white/10">
          {combinedOcrText || 'Sin texto reconocido todavía.'}
        </pre>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button
            className="h-14 flex-1 bg-accent font-extrabold text-[#003543] hover:bg-cyan-300"
            onClick={() => void copyAllOcr()}
          >
            Copiar todo
          </Button>
          <Button
            variant="soft"
            className="h-14 flex-1 font-bold text-neon-green hover:bg-zinc-700"
            onClick={downloadAllOcrTxt}
          >
            Descargar .txt
          </Button>
          <Button variant="ghost" className="h-14 px-5" onClick={() => setOcrViewOpen(false)}>
            {t('common.close')}
          </Button>
        </div>
      </Modal>
    </div>
  );
}
