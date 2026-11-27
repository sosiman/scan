/*
 * Biblioteca «Mis Documentos» — restyling del mockup 01-inicio (Stitch):
 *   • Header fijo: buscador redondeado + importar PDF + ajustes (engranaje).
 *   • Título display con chips de contador (n archivos · 100% local).
 *   • Cuadrícula 2×2 de acciones gordas: Escanear (cian), Galería (esmeralda),
 *     Unir PDFs (ámbar), Seleccionar (gris) — icono en cuadrado de color,
 *     título display y subtítulo mono uppercase.
 *   • Fila de chips mono con contadores (Todos/carpetas/Sin carpeta/Nueva).
 *   • Rejilla 2 columnas de documentos: hoja blanca con miniatura real,
 *     badges OCR/págs, título, fecha, acciones rápidas grandes (abrir /
 *     exportar / OCR) y menú «…» con acciones a 56px (abrir, exportar PDF,
 *     OCR, renombrar, mover, eliminar).
 *   • FAB de cámara flotante, grande y llamativo (72px, gradiente cian).
 *   • Dock inferior tipo nav con botones gordos (64px) de colores vivos;
 *     modo selección con checkboxes visibles y barra fija con el botón
 *     grande «Unir en 1 PDF» (batchActions + mergeClient).
 *   • Importación de imágenes/PDF desde galería, botón «Unir PDFs»
 *     (mergeInputRef) y drag&drop con overlay sobre la biblioteca.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, ReactNode } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import type { Doc, Folder } from '../../types';
import { formatBytes } from '../../types';
import {
  createDoc,
  createFolder,
  db,
  deleteDoc,
  deleteFolder,
  getPages,
  listDocs,
  listFolders,
  renameFolder,
  searchDocs,
  updateDoc,
  updatePage
} from '../../lib/db';
import { autoProcessRawPages } from '../../lib/detectClient';
import { runOcr } from '../../lib/ocrClient';
import { useStore } from '../../lib/store';
import { downloadBlob } from '../../lib/share';
import { mergePdfFiles } from '../../lib/mergeClient';
import { Button, EmptyState, Modal, Spinner } from '../common/ui';
import {
  IconArrowRight,
  IconCamera,
  IconChecklist,
  IconExport,
  IconFolderPlus,
  IconGear,
  IconImagePlus,
  IconLayers,
  IconMerge,
  IconOpen,
  IconPdf,
  IconPencil,
  IconScanDoc,
  IconSearch,
  IconSelect,
  IconText,
  IconTrash
} from './icons';
import DocCard from './DocCard';
import { useLongPress } from './useLongPress';
import { scanTitle } from './format';
import { importImages, importMixedImagesAndPdfs, importPdf, isPdf, rasterizePdf } from './importFiles';
import { strToU8, zipSync } from 'fflate';
import { combineDocsIntoOne, unionSelectedDocsPdf } from './batchActions';

type FolderForm = { mode: 'create' } | { mode: 'rename'; folder: Folder };

/** Trabajo de lote en curso (unir PDFs / combinar documentos). */
interface BatchJob {
  label: string;
}

/** Valor con debounce simple para la búsqueda instantánea. */
function useDebounced<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const id = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(id);
  }, [value, delayMs]);
  return debounced;
}

const inputCls =
  'h-11 w-full rounded-xl border border-zinc-700 bg-zinc-900 px-4 text-sm text-[#dde2f5] placeholder:text-zinc-500 focus:border-accent focus:outline-none';

/* ---------- Piezas de estilo del mockup ---------- */

type Tone = 'cyan' | 'emerald' | 'amber' | 'slate' | 'violet' | 'pink';

const TONES: Record<Tone, { sq: string; glow: string; sub: string; arrow: string }> = {
  cyan: {
    sq: 'bg-gradient-to-br from-cyan-300 to-cyan-600 text-cyan-950 shadow-neon',
    glow: 'from-cyan-400/30 via-cyan-500/5',
    sub: 'text-cyan-300',
    arrow: 'text-cyan-300/80'
  },
  emerald: {
    sq: 'bg-gradient-to-br from-emerald-300 to-green-600 text-emerald-950 shadow-neonGreen',
    glow: 'from-emerald-400/25 via-emerald-500/5',
    sub: 'text-emerald-300',
    arrow: 'text-emerald-300/80'
  },
  amber: {
    sq: 'bg-gradient-to-br from-amber-300 to-orange-500 text-amber-950 shadow-lg shadow-amber-500/30',
    glow: 'from-amber-400/30 via-orange-500/5',
    sub: 'text-amber-300',
    arrow: 'text-amber-300/80'
  },
  violet: {
    sq: 'bg-gradient-to-br from-violet-500 to-fuchsia-600 text-white shadow-lg shadow-violet-500/40',
    glow: 'from-violet-500/30 via-fuchsia-500/5',
    sub: 'text-violet-300',
    arrow: 'text-violet-300/80'
  },
  slate: {
    sq: 'bg-gradient-to-br from-zinc-600 to-zinc-800 text-zinc-100 shadow-lg shadow-black/30',
    glow: 'from-zinc-500/20 via-zinc-500/5',
    sub: 'text-zinc-400',
    arrow: 'text-zinc-400/80'
  },
  pink: {
    sq: 'bg-gradient-to-br from-pink-300 to-rose-600 text-rose-950 shadow-lg shadow-rose-500/30',
    glow: 'from-pink-400/30 via-rose-500/5',
    sub: 'text-pink-300',
    arrow: 'text-pink-300/80'
  }
};

/** Tarjeta de acción gorda (2×2): icono en cuadrado gradiente + flecha + título display + subtítulo mono. */
function ActionCard({
  tone,
  icon,
  title,
  sub,
  onClick,
  disabled,
  emphasis = false
}: {
  tone: Tone;
  icon: ReactNode;
  title: string;
  sub: string;
  onClick: () => void;
  disabled?: boolean;
  /** Resalta la tarjeta (borde brillante) para acciones clave como «Unir PDFs». */
  emphasis?: boolean;
}) {
  const tn = TONES[tone];
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`group relative flex min-h-[116px] flex-col justify-between overflow-hidden rounded-2xl border border-zinc-800/80 bg-surface-raised p-4 text-left shadow-lg shadow-black/25 transition-all active:scale-[0.98] disabled:opacity-40 ${
        emphasis ? 'ring-2 ring-amber-300/70 shadow-[0_0_28px_rgba(251,191,36,0.30)]' : ''
      }`}
    >
      <span
        className={`pointer-events-none absolute inset-0 bg-gradient-to-br to-transparent ${tn.glow}`}
        aria-hidden="true"
      />
      <span className="relative z-10 flex w-full items-start justify-between">
        <span className={`flex h-12 w-12 items-center justify-center rounded-2xl shadow-md ${tn.sq}`}>{icon}</span>
        <span
          className={`mt-1 opacity-70 transition-transform group-active:translate-x-0.5 ${tn.arrow}`}
          aria-hidden="true"
        >
          <IconArrowRight className="h-5 w-5" />
        </span>
      </span>
      <span className="relative z-10 mt-3 block">
        <span className="block font-display text-xl font-extrabold leading-tight tracking-tight text-[#dde2f5]">{title}</span>
        <span className={`mt-0.5 block font-mono text-[11px] font-semibold uppercase tracking-wider ${tn.sub}`}>
          {sub}
        </span>
      </span>
    </button>
  );
}

/** Botón gordo del dock inferior (icono + texto, estilo nav del mockup). */
function DockBtn({
  tone,
  icon,
  label,
  onClick,
  disabled
}: {
  tone: Tone;
  icon: ReactNode;
  label: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`flex h-16 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-2xl transition-all active:scale-[0.97] disabled:opacity-40 ${TONES[tone].sq}`}
    >
      {icon}
      <span className="truncate px-1 font-mono text-[11px] font-extrabold uppercase leading-none tracking-wide">{label}</span>
    </button>
  );
}

/** Chip pill mono de la fila de filtros (activo = cian relleno, como el mockup). */
function FilterChip({
  active,
  children,
  onClick
}: {
  active?: boolean;
  children: ReactNode;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`shrink-0 whitespace-nowrap rounded-full px-4 py-2.5 font-mono text-[13px] font-bold tracking-wide transition-all active:scale-95 ${
        active
          ? 'bg-gradient-to-r from-cyan-300 to-cyan-500 text-cyan-950 shadow-neon'
          : 'border border-zinc-800 bg-surface-raised text-zinc-400 hover:text-zinc-200'
      }`}
    >
      {children}
    </button>
  );
}

/* ---------- Pantalla ---------- */

export default function Library() {
  const navigate = useStore((s) => s.navigate);
  const toast = useStore((s) => s.toast);
  const startCropQueue = useStore((s) => s.startCropQueue);

  const [query, setQuery] = useState('');
  const debouncedQuery = useDebounced(query, 250);
  const searching = debouncedQuery.trim() !== '';

  const folders = useLiveQuery(() => listFolders(), []);
  const docs = useLiveQuery(
    () => (searching ? searchDocs(debouncedQuery.trim()) : listDocs()),
    [searching, debouncedQuery]
  );

  const [folderFilter, setFolderFilter] = useState('todo');

  /* Modo selección + trabajo de lote en curso */
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [batch, setBatch] = useState<BatchJob | null>(null);

  /* Modales: menú doc, renombrar doc, mover doc, eliminar doc, carpetas */
  const [menuDocId, setMenuDocId] = useState<string | null>(null);
  const [renameDoc, setRenameDoc] = useState<Doc | null>(null);
  const [renameName, setRenameName] = useState('');
  const [moveDoc, setMoveDoc] = useState<Doc | null>(null);
  const [deleteDocTarget, setDeleteDocTarget] = useState<Doc | null>(null);
  const [folderForm, setFolderForm] = useState<null | { mode: 'create' } | { mode: 'rename'; folder: Folder }>(null);
  const [folderName, setFolderName] = useState('');
  const [deleteFolderTarget, setDeleteFolderTarget] = useState<Folder | null>(null);
  const [busy, setBusy] = useState(false);
  const [ocrHubOpen, setOcrHubOpen] = useState(false);

  /* Drag & drop de archivos sobre la biblioteca (escritorio) */
  const [dragOver, setDragOver] = useState(false);
  const dragDepthRef = useRef(0);

  /* Refs de los inputs de fichero (galería, PDF, unir PDFs, OCR directo) */
  const imgInputRef = useRef<HTMLInputElement | null>(null);
  const pdfInputRef = useRef<HTMLInputElement | null>(null);
  const mergeInputRef = useRef<HTMLInputElement | null>(null);
  const ocrInputRef = useRef<HTMLInputElement | null>(null);
  const pdf2imgInputRef = useRef<HTMLInputElement | null>(null);

  /* Tick para recargar la lista de Textos OCR al borrar uno */
  const [ocrTick, setOcrTick] = useState(0);

  /* Resumen ligero de páginas con OCR (sin cargar Blobs gigantes en useLiveQuery en cada render) */
  const [ocrEntries, setOcrEntries] = useState<Array<{ page: { id: string; docId: string; index: number; ocrText: string }; doc?: Doc }>>([]);
  useEffect(() => {
    let alive = true;
    void db.pages
      .filter((p) => Boolean(p.ocrText && p.ocrText.trim().length > 0))
      .toArray()
      .then((pagesWithOcr) => {
        if (!alive) return;
        const docMap = new Map((docs ?? []).map((d) => [d.id, d]));
        setOcrEntries(
          pagesWithOcr.map((p) => ({
            page: { id: p.id, docId: p.docId, index: p.index, ocrText: p.ocrText },
            doc: docMap.get(p.docId)
          }))
        );
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [docs, ocrHubOpen, busy, ocrTick]);

  /* Contadores por carpeta para los chips (según los docs listados) */
  const folderCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const d of docs ?? []) {
      if (d.folderId) m.set(d.folderId, (m.get(d.folderId) ?? 0) + 1);
    }
    return m;
  }, [docs]);
  const noFolderCount = useMemo(
    () => (docs ?? []).filter((d) => !d.folderId).length,
    [docs]
  );

  /* Docs a mostrar tras el filtro de carpeta */
  const shown = useMemo(() => {
    const list = docs ?? [];
    if (folderFilter === 'todo') return list;
    if (folderFilter === 'none') return list.filter((d) => d.folderId === null);
    return list.filter((d) => d.folderId === folderFilter);
  }, [docs, folderFilter]);

  const menuDoc = useMemo(() => {
    if (!menuDocId) return null;
    return (docs ?? []).find((d) => d.id === menuDocId) ?? null;
  }, [docs, menuDocId]);

  const folderNameOf = (id: string | null) => (id ? (folders ?? []).find((f) => f.id === id)?.name ?? null : null);

  const selectedFolder =
    folderFilter !== 'todo' && folderFilter !== 'none'
      ? (folders ?? []).find((f) => f.id === folderFilter) ?? null
      : null;
  const currentFolderId = selectedFolder ? selectedFolder.id : null;

  /* ---------- Modo selección ---------- */
  function enterSelectMode() {
    setSelected([]);
    setSelectMode(true);
  }
  function exitSelectMode() {
    setSelectMode(false);
    setSelected([]);
  }
  function toggleDocSelect(id: string) {
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  /* ---------- Acciones ---------- */
  function newScan() {
    if (busy || batch) return;
    // No crear documento vacío antes de disparar la foto (evita documentos en blanco si el usuario sale de la cámara)
    navigate({ name: 'camera' });
  }

  /** Importa imágenes sueltas (galería o drag&drop) como documento nuevo y abre recorte para confirmar esquinas. */
  async function importPickedImages(files: File[]) {
    if (files.length === 0 || busy || batch) return;
    setBusy(true);
    setBatch({ label: 'Detectando bordes del documento…' });
    try {
      const { docId, pageIds } = await importImages(files, currentFolderId);
      if (pageIds.length > 0 && docId) {
        await autoProcessRawPages(pageIds);
        startCropQueue(pageIds);
      } else {
        toast('No se ha importado ninguna imagen válida', 'error');
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBatch(null);
      setBusy(false);
    }
  }

  async function onPickImages(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    await importPickedImages(files);
  }

  async function onPickOcrImages(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length === 0 || busy || batch) return;
    setBusy(true);
    setBatch({ label: 'Auto-recortando y extrayendo texto OCR…' });
    try {
      // Acepta imágenes y también PDFs del móvil (cada página del PDF entra como foto).
      const { docId, pageIds } = await importMixedImagesAndPdfs(files, currentFolderId);
      if (pageIds.length > 0 && docId) {
        await autoProcessRawPages(pageIds);
        const pages = await getPages(docId);
        let extractedCount = 0;
        for (let i = 0; i < pages.length; i++) {
          const p = pages[i]!;
          setBatch({ label: `Extrayendo texto OCR (${i + 1}/${pages.length})…` });
          const blob = p.processedBlob ?? p.originalBlob;
          const res = await runOcr(blob, 'spa+eng', (prog) => {
            setBatch({ label: `Extrayendo OCR (${Math.round(prog.progress * 100)}%)…` });
          });
          if (res.text.trim().length > 0) extractedCount++;
          await updatePage(p.id, {
            ocrText: res.text,
            ocrWords: res.words,
            ocrLang: 'spa+eng',
            ocrConfidence: res.confidence
          });
        }
        if (extractedCount > 0) {
          toast('Texto OCR extraído correctamente', 'success');
        } else {
          toast('Imagen procesada (sin texto OCR detectado)', 'info');
        }
        setOcrHubOpen(true);
      } else {
        toast('No se ha importado ninguna imagen válida', 'error');
      }
    } catch (err) {
      toast('Error en OCR: ' + (err instanceof Error ? err.message : String(err)), 'error');
    } finally {
      setBatch(null);
      setBusy(false);
    }
  }

  /** PDF a imágenes: rasteriza cada página a JPG y descarga 1 JPG o un ZIP con todas. */
  async function onPickPdfToImages(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || busy || batch) return;
    setBusy(true);
    setBatch({ label: 'Convirtiendo PDF a imágenes…' });
    try {
      const pages = await rasterizePdf(file);
      if (pages.length === 0) throw new Error('El PDF no contiene páginas legibles');
      const base = file.name.replace(/\.pdf$/i, '') || 'documento';
      if (pages.length === 1) {
        await downloadBlob(pages[0]!.blob, `${base}-pagina-1.jpg`);
      } else {
        const files: Record<string, Uint8Array> = {};
        for (let i = 0; i < pages.length; i++) {
          setBatch({ label: `Convirtiendo página ${i + 1}/${pages.length}…` });
          files[`pagina-${i + 1}.jpg`] = new Uint8Array(await pages[i]!.blob.arrayBuffer());
        }
        const zipped = zipSync(files, { level: 6 });
        await downloadBlob(new Blob([zipped.buffer as ArrayBuffer], { type: 'application/zip' }), `${base}-imagenes.zip`);
      }
      toast(`${pages.length} página(s) convertidas a imagen`, 'success');
    } catch (err) {
      toast('No se pudo convertir el PDF: ' + (err instanceof Error ? err.message : String(err)), 'error');
    } finally {
      setBatch(null);
      setBusy(false);
    }
  }

  /** Borra el texto OCR guardado de una página (la imagen del documento se conserva). */
  async function deleteOcrEntry(pageId: string) {
    try {
      await updatePage(pageId, { ocrText: '', ocrWords: [], ocrLang: null, ocrConfidence: 0 });
      setOcrEntries((prev) => prev.filter((e) => e.page.id !== pageId));
      setOcrTick((t) => t + 1);
      toast('Texto OCR borrado', 'info');
    } catch {
      toast('No se pudo borrar el texto OCR', 'error');
    }
  }

  /** Borra todos los textos OCR guardados en el listado (conserva los documentos). */
  async function deleteAllOcrEntries() {
    if (ocrEntries.length === 0) return;
    try {
      await Promise.all(
        ocrEntries.map(({ page }) =>
          updatePage(page.id, { ocrText: '', ocrWords: [], ocrLang: null, ocrConfidence: 0 })
        )
      );
      setOcrEntries([]);
      setOcrTick((t) => t + 1);
      toast('Todos los textos OCR borrados', 'info');
    } catch {
      toast('No se pudieron borrar los textos OCR', 'error');
    }
  }

  async function runOcrForDoc(targetDoc: Doc) {
    if (busy || batch) return;
    setBusy(true);
    setBatch({ label: `Extrayendo OCR de «${targetDoc.title || 'Documento'}»…` });
    try {
      const pages = await getPages(targetDoc.id);
      for (let i = 0; i < pages.length; i++) {
        const p = pages[i]!;
        const blob = p.processedBlob ?? p.originalBlob;
        const res = await runOcr(blob, 'spa+eng', (prog) => {
          setBatch({ label: `OCR pág ${i + 1}/${pages.length} (${Math.round(prog.progress * 100)}%)…` });
        });
        await updatePage(p.id, {
          ocrText: res.text,
          ocrWords: res.words,
          ocrLang: 'spa+eng',
          ocrConfidence: res.confidence
        });
      }
      toast('OCR completado', 'success');
    } catch (err) {
      toast('Error al extraer OCR: ' + (err instanceof Error ? err.message : String(err)), 'error');
    } finally {
      setBatch(null);
      setBusy(false);
    }
  }

  /** Importa un único PDF como documento nuevo (páginas rasterizadas + auto-recorte). */
  async function importPickedPdf(file: File) {
    if (busy || batch) return;
    setBusy(true);
    setBatch({ label: 'Importando páginas del PDF…' });
    try {
      const { docId, pageIds } = await importPdf(file, currentFolderId);
      if (pageIds.length > 0 && docId) {
        await autoProcessRawPages(pageIds);
        navigate({ name: 'doc', docId });
      }
    } catch (err) {
      toast('No se pudo importar el PDF: ' + (err instanceof Error ? err.message : String(err)), 'error');
    } finally {
      setBatch(null);
      setBusy(false);
    }
  }

  async function onPickImportPdf(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    await importPickedPdf(file);
  }

  /** Une 2+ PDFs en uno solo vectorial (mergeClient → worker pdf-lib) y lo descarga. */
  async function mergePickedPdfs(files: File[]) {
    if (busy || batch) return;
    const pdfs = files.filter(isPdf);
    if (pdfs.length < 2) {
      toast('Selecciona al menos 2 PDFs para unir', 'error');
      return;
    }
    setBatch({ label: 'Uniendo ' + pdfs.length + ' PDFs…' });
    try {
      const res = await mergePdfFiles(pdfs, 'PDFs unidos');
      await downloadBlob(res.blob, 'pdfs-unidos.pdf');
      toast('pdfs-unidos.pdf descargado · ' + res.pageCount + ' pág · ' + formatBytes(res.sizeBytes), 'success');
    } catch (err) {
      toast('No se pudieron unir los PDFs: ' + (err instanceof Error ? err.message : String(err)), 'error');
    } finally {
      setBatch(null);
    }
  }

  async function onPickMergePdfs(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    await mergePickedPdfs(files);
  }

  /**
   * Drag & drop sobre la biblioteca: imágenes → documento nuevo;
   * 1 PDF → documento nuevo; 2+ PDFs → se unen en un único PDF descargable.
   */
  async function onDropFiles(files: File[]) {
    if (files.length === 0 || busy || batch || selectMode) return;
    const imgs = files.filter((f) => f.type.startsWith('image/'));
    const pdfs = files.filter(isPdf);
    if (imgs.length === 0 && pdfs.length === 0) {
      toast('Solo se admiten imágenes o archivos PDF', 'error');
      return;
    }
    if (pdfs.length >= 2) {
      await mergePickedPdfs(pdfs);
      if (imgs.length > 0) await importPickedImages(imgs);
    } else {
      if (imgs.length > 0) await importPickedImages(imgs);
      if (pdfs.length === 1) await importPickedPdf(pdfs[0]!);
    }
  }

  async function unirSeleccionEnPdf() {
    if (selected.length < 2 || batch) return;
    setBatch({ label: 'Generando PDFs · 0/' + selected.length });
    try {
      const res = await unionSelectedDocsPdf(selected, (done, total) =>
        setBatch({ label: 'Generando PDFs · ' + done + '/' + total })
      );
      await downloadBlob(res.blob, 'documentos-unidos.pdf');
      toast('PDF único descargado · ' + res.pageCount + ' pág · ' + formatBytes(res.sizeBytes), 'success');
      exitSelectMode();
    } catch (err) {
      toast('No se pudo unir la selección: ' + (err instanceof Error ? err.message : String(err)), 'error');
    } finally {
      setBatch(null);
    }
  }

  async function combinarSeleccion() {
    if (selected.length < 2 || batch) return;
    setBatch({ label: 'Copiando páginas · 0/' + selected.length });
    try {
      const doc = await combineDocsIntoOne(selected, currentFolderId, (done, total) =>
        setBatch({ label: 'Copiando páginas · ' + done + '/' + total })
      );
      toast('Documento creado con ' + doc.pageCount + ' páginas', 'success');
      exitSelectMode();
      navigate({ name: 'doc', docId: doc.id });
    } catch (err) {
      toast('No se pudo combinar la selección: ' + (err instanceof Error ? err.message : String(err)), 'error');
    } finally {
      setBatch(null);
    }
  }

  /* ---------- Carpetas y documentos ---------- */
  async function saveFolderForm() {
    const name = folderName.trim();
    if (!name || !folderForm) return;
    try {
      if (folderForm.mode === 'rename') await renameFolder(folderForm.folder.id, name);
      else await createFolder(name);
      setFolderForm(null);
      setFolderName('');
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  async function confirmDeleteFolder() {
    const target = deleteFolderTarget;
    setDeleteFolderTarget(null);
    if (!target) return;
    try {
      await deleteFolder(target.id);
      if (folderFilter === target.id) setFolderFilter('todo');
      toast('Carpeta «' + target.name + '» eliminada');
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  async function confirmDeleteDoc() {
    const target = deleteDocTarget;
    setDeleteDocTarget(null);
    if (!target) return;
    try {
      await deleteDoc(target.id);
      setSelected((prev) => prev.filter((id) => id !== target.id));
      toast('Documento eliminado');
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  async function moveTo(folderId: string | null) {
    const target = moveDoc;
    setMoveDoc(null);
    if (!target) return;
    try {
      await updateDoc(target.id, { folderId });
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  async function saveRenameDoc() {
    const target = renameDoc;
    const name = renameName.trim();
    if (!target || !name) return;
    try {
      await updateDoc(target.id, { title: name });
      setRenameDoc(null);
      setRenameName('');
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  /* ---------- Render ---------- */
  const batchBusy = batch !== null;
  const hasDocs = (docs ?? []).length > 0;
  const noDocsAtAll = !searching && (docs ?? []).length === 0 && folderFilter === 'todo';

  return (
    <div
      className="flex min-h-dvh flex-col bg-surface text-[#dde2f5]"
      onDragEnter={(e) => {
        if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes('Files')) return;
        e.preventDefault();
        dragDepthRef.current += 1;
        if (!selectMode && !busy && !batch) setDragOver(true);
      }}
      onDragOver={(e) => {
        if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes('Files')) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }}
      onDragLeave={() => {
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) setDragOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        dragDepthRef.current = 0;
        setDragOver(false);
        void onDropFiles(Array.from(e.dataTransfer?.files ?? []));
      }}
    >
      {/* Overlay drag&drop: soltar imágenes o PDFs para importar/unir */}
      {dragOver && (
        <div className="pointer-events-none fixed inset-0 z-[70] flex items-center justify-center bg-cyan-500/10 p-5">
          <div className="flex h-full w-full flex-col items-center justify-center gap-3 rounded-3xl border-4 border-dashed border-cyan-400 bg-zinc-950/85 shadow-neon">
            <IconImagePlus className="h-14 w-14 text-cyan-300" />
            <p className="px-6 text-center font-display text-2xl font-extrabold text-cyan-200">
              Suelta aquí para importar
            </p>
            <p className="px-6 text-center font-mono text-[11px] font-semibold uppercase tracking-wider text-cyan-300/80">
              Imágenes → nuevo doc · 1 PDF → nuevo doc · varios PDFs → unir en 1
            </p>
          </div>
        </div>
      )}

      {/* Header fijo: buscador + importar PDF + ajustes */}
      <header className="pt-safe sticky top-0 z-30 border-b border-zinc-800/80 bg-surface/90 px-4 py-2.5 backdrop-blur-xl">
        {selectMode ? (
          <div className="flex items-center gap-2.5 rounded-2xl border border-violet-500/40 bg-violet-500/10 px-2.5 py-2">
            <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-violet-500/25 text-violet-200">
              <IconSelect className="h-6 w-6" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-bold text-[#dde2f5]">
                {selected.length === 1 ? '1 seleccionado' : selected.length + ' seleccionados'}
              </span>
              <span className="block font-mono text-[10px] uppercase tracking-wider text-violet-300/80">
                {selected.length < 2 ? 'Marca al menos 2' : 'Unir o combinar abajo'}
              </span>
            </span>
            <button
              type="button"
              onClick={exitSelectMode}
              aria-label="Salir del modo selección"
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-violet-500/20 text-violet-100 transition-all hover:bg-violet-500/40 active:scale-95"
            >
              <svg viewBox="0 0 24 24" className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M6 6l12 12M18 6L6 18" strokeLinecap="round" />
              </svg>
            </button>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <div className="relative min-w-0 flex-1">
              <IconSearch className="pointer-events-none absolute left-3.5 top-1/2 h-5 w-5 -translate-y-1/2 text-zinc-500" />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Buscar documentos, etiquetas, OCR…"
                enterKeyHint="search"
                aria-label="Buscar documentos, etiquetas o texto OCR"
                className="h-14 w-full rounded-2xl border border-zinc-800 bg-zinc-950/60 pl-12 pr-12 text-base text-[#dde2f5] placeholder:text-zinc-500 focus:border-cyan-400/60 focus:outline-none [&::-webkit-search-cancel-button]:hidden"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery('')}
                  aria-label="Borrar búsqueda"
                  className="absolute right-2 top-1/2 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full text-zinc-400 hover:bg-zinc-800"
                >
                  <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M6 6l12 12M18 6L6 18" strokeLinecap="round" />
                  </svg>
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={() => pdfInputRef.current && pdfInputRef.current.click()}
              disabled={busy || batchBusy}
              aria-label="Importar PDF como documento"
              title="Importar PDF"
              className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-gradient-to-br from-amber-300 to-orange-500 text-amber-950 shadow-lg shadow-amber-500/30 transition-all active:scale-95 disabled:opacity-40"
            >
              <IconPdf className="h-7 w-7" />
            </button>
            <button
              type="button"
              onClick={() => navigate({ name: 'settings' })}
              aria-label="Ajustes"
              title="Ajustes"
              className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl border border-zinc-800 bg-surface-raised text-zinc-300 transition-all hover:border-violet-500/50 hover:text-violet-300 active:scale-95"
            >
              <IconGear className="h-7 w-7" />
            </button>
          </div>
        )}
      </header>

      <main className={`flex-1 px-4 pt-4 ${selectMode ? 'pb-72' : 'pb-48'}`}>
        {/* Título + chips de contador */}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 pb-4">
          <h1 className="font-display text-[26px] font-extrabold leading-[1.1] tracking-tight text-[#dde2f5]">
            Mis Documentos
          </h1>
          <span className="rounded-full border border-zinc-800 bg-surface-raised px-2.5 py-1 font-mono text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
            {searching ? shown.length + ' encontrados' : (docs ?? []).length + ' archivos'}
          </span>
          <span
            className="flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 font-mono text-[10px] font-bold uppercase tracking-wider text-emerald-300"
            title="Todo se guarda en este dispositivo, sin nube"
          >
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
            100% local
          </span>
        </div>

        {/* Cuadrícula de acciones principales (Unir PDFs destacado en ámbar) */}
        {!selectMode && (
          <section aria-label="Acciones principales" className="mb-5 grid grid-cols-2 gap-3">
            <ActionCard
              tone="cyan"
              icon={<IconScanDoc className="h-7 w-7" />}
              title="Escanear"
              sub="Auto-recorte"
              onClick={() => void newScan()}
              disabled={busy || batchBusy}
            />
            <ActionCard
              tone="emerald"
              icon={<IconImagePlus className="h-7 w-7" />}
              title="Galería"
              sub="Importar foto"
              onClick={() => imgInputRef.current && imgInputRef.current.click()}
              disabled={busy || batchBusy}
            />
            <ActionCard
              tone="amber"
              icon={<IconMerge className="h-7 w-7" />}
              title="Unir PDFs"
              sub="2+ archivos → 1 PDF"
              onClick={() => mergeInputRef.current && mergeInputRef.current.click()}
              disabled={busy || batchBusy}
              emphasis
            />
            {hasDocs && (
              <ActionCard
                tone="slate"
                icon={<IconChecklist className="h-7 w-7" />}
                title="Seleccionar"
                sub="Gestión múltiple"
                onClick={enterSelectMode}
                disabled={busy || batchBusy}
              />
            )}
            <ActionCard
              tone="violet"
              icon={<IconText className="h-7 w-7" />}
              title="Escáner OCR"
              sub="Extraer texto"
              onClick={() => ocrInputRef.current && ocrInputRef.current.click()}
              disabled={busy || batchBusy}
            />
            <ActionCard
              tone="violet"
              icon={<IconSearch className="h-7 w-7" />}
              title="Textos OCR"
              sub={`${ocrEntries.length} extraídos`}
              onClick={() => setOcrHubOpen(true)}
              disabled={busy || batchBusy}
            />
            <ActionCard
              tone="pink"
              icon={<IconPdf className="h-7 w-7" />}
              title="PDF a imágenes"
              sub="Páginas → JPG / ZIP"
              onClick={() => pdf2imgInputRef.current && pdf2imgInputRef.current.click()}
              disabled={busy || batchBusy}
            />
          </section>
        )}

        {/* Section header + fila de filtros */}
        <div className="flex items-center justify-between gap-2 pb-2">
          <h2 className="font-display text-lg font-bold tracking-tight text-[#dde2f5]">Documentos</h2>
          <span className="shrink-0 font-mono text-[10px] uppercase tracking-wider text-zinc-500">
            {shown.length === 1 ? '1 doc' : shown.length + ' docs'}
          </span>
        </div>
        <div className="flex items-center gap-2 overflow-x-auto pb-3 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <FilterChip active={folderFilter === 'todo'} onClick={() => setFolderFilter('todo')}>
            {'Todos (' + (docs ?? []).length + ')'}
          </FilterChip>
          {(folders ?? []).map((f) => (
            <FolderChip
              key={f.id}
              folder={f}
              active={folderFilter === f.id}
              label={f.name + ' (' + (folderCounts.get(f.id) ?? 0) + ')'}
              onSelect={() => setFolderFilter(f.id)}
              onMenu={() => setFolderForm({ mode: 'rename', folder: f })}
            />
          ))}
          <FilterChip active={folderFilter === 'none'} onClick={() => setFolderFilter('none')}>
            {'Sin carpeta (' + noFolderCount + ')'}
          </FilterChip>
          <FilterChip onClick={() => setFolderForm({ mode: 'create' })}>
            <span className="flex items-center gap-1.5">
              <IconFolderPlus className="h-4 w-4" />
              Nueva
            </span>
          </FilterChip>
          {selectedFolder && (
            <span className="flex shrink-0 items-center gap-1 pl-1">
              <button
                type="button"
                onClick={() => setFolderForm({ mode: 'rename', folder: selectedFolder })}
                aria-label={'Renombrar carpeta ' + selectedFolder.name}
                className="flex h-8 w-8 items-center justify-center rounded-lg border border-zinc-800 bg-surface-raised text-zinc-400 hover:text-[#dde2f5]"
              >
                <IconPencil className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => setDeleteFolderTarget(selectedFolder)}
                aria-label={'Eliminar carpeta ' + selectedFolder.name}
                className="flex h-8 w-8 items-center justify-center rounded-lg border border-zinc-800 bg-surface-raised text-zinc-400 hover:text-red-400"
              >
                <IconTrash className="h-4 w-4" />
              </button>
            </span>
          )}
        </div>

        {/* Rejilla de documentos */}
        {docs === undefined ? (
          <div className="flex justify-center py-16">
            <Spinner className="h-8 w-8" />
          </div>
        ) : shown.length === 0 ? (
          noDocsAtAll ? (
            <div>
              <EmptyState
                icon={<IconScanDoc className="h-14 w-14 text-zinc-700" />}
                text="Sin documentos todavía. Escanea con la cámara, importa de la galería o suelta archivos aquí."
              />
              <div className="mt-2 grid grid-cols-3 gap-2.5">
                <button
                  type="button"
                  onClick={() => void newScan()}
                  disabled={busy || batchBusy}
                  className="flex h-14 flex-col items-center justify-center gap-1 rounded-2xl bg-gradient-to-br from-cyan-300 to-cyan-600 font-bold text-cyan-950 shadow-neon transition-transform active:scale-95 disabled:opacity-40"
                >
                  <IconScanDoc className="h-6 w-6" />
                  <span className="text-xs">Escanear</span>
                </button>
                <button
                  type="button"
                  onClick={() => imgInputRef.current && imgInputRef.current.click()}
                  disabled={busy || batchBusy}
                  className="flex h-14 flex-col items-center justify-center gap-1 rounded-2xl bg-gradient-to-br from-emerald-300 to-green-600 font-bold text-emerald-950 shadow-neonGreen transition-transform active:scale-95 disabled:opacity-40"
                >
                  <IconImagePlus className="h-6 w-6" />
                  <span className="text-xs">Galería</span>
                </button>
                <button
                  type="button"
                  onClick={() => mergeInputRef.current && mergeInputRef.current.click()}
                  disabled={busy || batchBusy}
                  className="flex h-14 flex-col items-center justify-center gap-1 rounded-2xl bg-gradient-to-br from-amber-300 to-orange-500 font-bold text-amber-950 shadow-lg shadow-amber-500/30 ring-2 ring-amber-300/60 transition-transform active:scale-95 disabled:opacity-40"
                >
                  <IconMerge className="h-6 w-6" />
                  <span className="text-xs">Unir PDFs</span>
                </button>
              </div>
            </div>
          ) : (
            <EmptyState
              text={
                searching
                  ? 'Sin resultados para «' + debouncedQuery.trim() + '»'
                  : folderFilter === 'none'
                    ? 'No hay documentos fuera de las carpetas'
                    : 'Esta carpeta está vacía'
              }
            />
          )
        ) : (
          <div className="grid grid-cols-2 gap-3">
            {shown.map((d) => (
              <DocCard
                key={d.id}
                doc={d}
                folderName={folderNameOf(d.folderId)}
                onOpen={() => navigate({ name: 'doc', docId: d.id })}
                onExport={() => navigate({ name: 'export', docId: d.id })}
                onOcr={() => void runOcrForDoc(d)}
                onMenu={() => setMenuDocId(d.id)}
                selectMode={selectMode}
                selected={selected.includes(d.id)}
                onToggleSelect={() => toggleDocSelect(d.id)}
              />
            ))}
          </div>
        )}
      </main>

      {/* FAB de cámara: botón flotante grande y llamativo (solo fuera del modo selección) */}
      {!selectMode && (
        <button
          type="button"
          onClick={() => void newScan()}
          disabled={busy || batchBusy}
          aria-label="Escanear documento nuevo con la cámara"
          title="Escanear"
          className="fixed right-4 z-40 flex h-[72px] w-[72px] items-center justify-center rounded-full bg-gradient-to-br from-cyan-300 via-cyan-400 to-blue-600 text-cyan-950 shadow-fab ring-4 ring-cyan-300/30 transition-transform active:scale-90 disabled:opacity-40"
          style={{ bottom: 'calc(6rem + env(safe-area-inset-bottom, 0px))' }}
        >
          <IconCamera className="h-9 w-9" />
        </button>
      )}

      {/* Dock inferior */}
      {selectMode ? (
        <div className="pb-safe fixed inset-x-0 bottom-0 z-40 border-t-2 border-violet-500/40 bg-zinc-950/95 px-4 pt-3 shadow-[0_-8px_24px_rgba(0,0,0,0.55)] backdrop-blur-xl">
          <div className="mx-auto flex w-full max-w-2xl flex-col gap-2">
            {batch ? (
              <div className="flex h-14 items-center justify-center gap-3 rounded-2xl border border-violet-500/30 bg-violet-500/10 px-4 text-base font-bold text-violet-200">
                <Spinner className="h-5 w-5" />
                {batch.label}
              </div>
            ) : (
              <p className="py-0.5 text-center text-base font-bold text-violet-300">
                {selected.length === 0
                  ? 'Marca documentos con las casillas'
                  : selected.length === 1
                    ? '1 seleccionado · marca otro más'
                    : selected.length + ' seleccionados'}
              </p>
            )}
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => void unirSeleccionEnPdf()}
                disabled={selected.length < 2 || batchBusy}
                className="flex h-14 min-w-0 flex-1 items-center justify-center gap-2 rounded-2xl bg-gradient-to-r from-emerald-400 to-green-600 px-2 text-base font-extrabold text-emerald-950 shadow-lg shadow-emerald-500/30 transition-transform active:scale-[0.97] disabled:opacity-40"
              >
                <IconMerge className="h-6 w-6 shrink-0" />
                Unir en 1 PDF
              </button>
              <button
                type="button"
                onClick={() => void combinarSeleccion()}
                disabled={selected.length < 2 || batchBusy}
                className="flex h-14 min-w-0 flex-1 items-center justify-center gap-2 rounded-2xl bg-gradient-to-r from-violet-500 to-fuchsia-600 px-2 text-base font-extrabold text-white shadow-lg shadow-violet-500/30 transition-transform active:scale-[0.97] disabled:opacity-40"
              >
                <IconLayers className="h-6 w-6 shrink-0" />
                Combinar en 1 doc
              </button>
            </div>
            <button
              type="button"
              onClick={exitSelectMode}
              disabled={batchBusy}
              className="flex h-12 w-full items-center justify-center rounded-xl text-base font-semibold text-zinc-300 transition-colors hover:bg-zinc-800 disabled:opacity-40"
            >
              Cancelar
            </button>
          </div>
        </div>
      ) : (
        <div className="pb-safe fixed inset-x-0 bottom-0 z-40 border-t border-zinc-800/70 bg-zinc-950/90 px-3 pt-2 shadow-[0_-8px_24px_rgba(0,0,0,0.55)] backdrop-blur-xl">
          <div className="mx-auto flex w-full max-w-2xl flex-col gap-1.5">
            {batch && (
              <p className="flex items-center justify-center gap-2 font-mono text-xs text-accent">
                <Spinner className="h-4 w-4" />
                {batch.label}
              </p>
            )}
            <div className="flex items-stretch gap-2">
              <DockBtn
                tone="cyan"
                icon={<IconCamera className="h-6 w-6" />}
                label="Escanear"
                onClick={() => void newScan()}
                disabled={busy || batchBusy}
              />
              <DockBtn
                tone="emerald"
                icon={<IconImagePlus className="h-6 w-6" />}
                label="Importar"
                onClick={() => imgInputRef.current && imgInputRef.current.click()}
                disabled={busy || batchBusy}
              />
              <DockBtn
                tone="violet"
                icon={<IconText className="h-6 w-6" />}
                label="OCR"
                onClick={() => setOcrHubOpen(true)}
                disabled={busy || batchBusy}
              />
              <DockBtn
                tone="amber"
                icon={<IconMerge className="h-6 w-6" />}
                label="Unir PDFs"
                onClick={() => mergeInputRef.current && mergeInputRef.current.click()}
                disabled={busy || batchBusy}
              />
              {hasDocs && (
                <DockBtn
                  tone="slate"
                  icon={<IconSelect className="h-6 w-6" />}
                  label="Elegir"
                  onClick={enterSelectMode}
                  disabled={busy || batchBusy}
                />
              )}
            </div>
          </div>
        </div>
      )}

      {/* Inputs ocultos */}
      <input
        ref={imgInputRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={(e) => void onPickImages(e)}
      />
      <input
        ref={ocrInputRef}
        type="file"
        accept="image/*,application/pdf,.pdf"
        multiple
        className="hidden"
        onChange={(e) => void onPickOcrImages(e)}
      />
      <input
        ref={pdf2imgInputRef}
        type="file"
        accept="application/pdf,.pdf"
        className="hidden"
        onChange={(e) => void onPickPdfToImages(e)}
      />
      <input
        ref={pdfInputRef}
        type="file"
        accept="application/pdf"
        className="hidden"
        onChange={(e) => void onPickImportPdf(e)}
      />
      <input
        ref={mergeInputRef}
        type="file"
        accept="application/pdf,.pdf"
        multiple
        className="hidden"
        onChange={(e) => void onPickMergePdfs(e)}
      />

      {/* Menú contextual del documento: acciones grandes (56px) y de colores */}
      <Modal open={menuDoc !== null} onClose={() => setMenuDocId(null)} title={menuDoc ? menuDoc.title || 'Sin título' : 'Documento'}>
        <div className="flex flex-col gap-2.5">
          <button
            type="button"
            className="flex h-14 w-full items-center gap-3 rounded-2xl bg-gradient-to-r from-cyan-400 to-cyan-600 px-4 text-base font-extrabold text-cyan-950 shadow-neon transition-transform active:scale-[0.98]"
            onClick={() => { if (menuDoc) { const d = menuDoc; setMenuDocId(null); navigate({ name: 'doc', docId: d.id }); } }}
          >
            <IconOpen className="h-6 w-6 shrink-0" />
            Abrir
          </button>
          <button
            type="button"
            className="flex h-14 w-full items-center gap-3 rounded-2xl bg-gradient-to-r from-amber-300 to-orange-500 px-4 text-base font-extrabold text-amber-950 shadow-lg shadow-amber-500/25 transition-transform active:scale-[0.98]"
            onClick={() => { if (menuDoc) { const d = menuDoc; setMenuDocId(null); navigate({ name: 'export', docId: d.id }); } }}
          >
            <IconExport className="h-6 w-6 shrink-0" />
            Exportar PDF
          </button>
          <button
            type="button"
            className="flex h-14 w-full items-center gap-3 rounded-2xl bg-gradient-to-r from-violet-500 to-fuchsia-600 px-4 text-base font-extrabold text-white shadow-lg shadow-violet-500/30 transition-transform active:scale-[0.98]"
            onClick={() => { if (menuDoc) { const d = menuDoc; setMenuDocId(null); void runOcrForDoc(d); } }}
          >
            <IconText className="h-6 w-6 shrink-0" />
            Extraer OCR
          </button>
          <button
            type="button"
            className="flex h-14 w-full items-center gap-3 rounded-2xl bg-zinc-800 px-4 text-base font-bold text-zinc-100 transition-colors hover:bg-zinc-700 active:scale-[0.98]"
            onClick={() => { if (menuDoc) { setRenameDoc(menuDoc); setRenameName(menuDoc.title); setMenuDocId(null); } }}
          >
            <IconPencil className="h-6 w-6 shrink-0" />
            Renombrar
          </button>
          <button
            type="button"
            className="flex h-14 w-full items-center gap-3 rounded-2xl bg-zinc-800 px-4 text-base font-bold text-zinc-100 transition-colors hover:bg-zinc-700 active:scale-[0.98]"
            onClick={() => { if (menuDoc) { setMoveDoc(menuDoc); setMenuDocId(null); } }}
          >
            <IconFolderPlus className="h-6 w-6 shrink-0" />
            Mover a carpeta
          </button>
          <button
            type="button"
            className="flex h-14 w-full items-center gap-3 rounded-2xl bg-red-600 px-4 text-base font-extrabold text-white shadow-lg shadow-red-600/25 transition-colors hover:bg-red-500 active:scale-[0.98]"
            onClick={() => { if (menuDoc) { setDeleteDocTarget(menuDoc); setMenuDocId(null); } }}
          >
            <IconTrash className="h-6 w-6 shrink-0" />
            Eliminar
          </button>
        </div>
      </Modal>

      {/* Renombrar documento */}
      <Modal open={renameDoc !== null} onClose={() => setRenameDoc(null)} title="Renombrar documento">
        <form onSubmit={(e) => { e.preventDefault(); void saveRenameDoc(); }} className="flex flex-col gap-3">
          <input
            value={renameName}
            onChange={(e) => setRenameName(e.target.value)}
            placeholder="Nuevo nombre"
            aria-label="Nuevo nombre del documento"
            className={inputCls}
          />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" className="h-12" onClick={() => setRenameDoc(null)}>Cancelar</Button>
            <Button type="submit" className="h-14 px-6 text-base font-bold" disabled={renameName.trim() === ''}>Guardar</Button>
          </div>
        </form>
      </Modal>

      {/* Mover a carpeta */}
      <Modal open={moveDoc !== null} onClose={() => setMoveDoc(null)} title="Mover a carpeta">
        <div className="flex flex-col gap-2">
          <Button variant="soft" className="h-14 w-full text-base font-bold" onClick={() => void moveTo(null)}>Sin carpeta</Button>
          {(folders ?? []).map((f) => (
            <Button key={f.id} variant="soft" className="h-14 w-full text-base font-bold" onClick={() => void moveTo(f.id)}>{f.name}</Button>
          ))}
        </div>
      </Modal>

      {/* Eliminar documento */}
      <Modal open={deleteDocTarget !== null} onClose={() => setDeleteDocTarget(null)} title="Eliminar documento">
        <p className="text-sm text-zinc-400">
          ¿Eliminar «{deleteDocTarget ? deleteDocTarget.title || 'Sin título' : ''}» y todas sus páginas? Esta acción no se puede deshacer.
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="ghost" className="h-12" onClick={() => setDeleteDocTarget(null)}>Cancelar</Button>
          <Button variant="danger" className="h-14 px-6 text-base font-bold" onClick={() => void confirmDeleteDoc()}>Eliminar</Button>
        </div>
      </Modal>

      {/* Crear / renombrar carpeta */}
      <Modal open={folderForm !== null} onClose={() => { setFolderForm(null); setFolderName(''); }} title={folderForm && folderForm.mode === 'rename' ? 'Renombrar carpeta' : 'Nueva carpeta'}>
        <form onSubmit={(e) => { e.preventDefault(); void saveFolderForm(); }} className="flex flex-col gap-3">
          <input
            value={folderName}
            onChange={(e) => setFolderName(e.target.value)}
            placeholder="Nombre de la carpeta"
            aria-label="Nombre de la carpeta"
            className={inputCls}
          />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" className="h-12" onClick={() => { setFolderForm(null); setFolderName(''); }}>Cancelar</Button>
            <Button type="submit" className="h-14 px-6 text-base font-bold" disabled={folderName.trim() === ''}>
              {folderForm && folderForm.mode === 'rename' ? 'Guardar' : 'Crear'}
            </Button>
          </div>
        </form>
      </Modal>

      {/* Eliminar carpeta */}
      <Modal open={deleteFolderTarget !== null} onClose={() => setDeleteFolderTarget(null)} title="Eliminar carpeta">
        <p className="text-sm text-zinc-400">
          ¿Eliminar la carpeta «{deleteFolderTarget ? deleteFolderTarget.name : ''}»? Sus documentos pasarán a «Sin carpeta».
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="ghost" className="h-12" onClick={() => setDeleteFolderTarget(null)}>Cancelar</Button>
          <Button variant="danger" className="h-14 px-6 text-base font-bold" onClick={() => void confirmDeleteFolder()}>Eliminar</Button>
        </div>
      </Modal>

      {/* Apartado de Textos OCR */}
      <Modal open={ocrHubOpen} onClose={() => setOcrHubOpen(false)} title="Apartado de Textos OCR" wide>
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-violet-500/30 bg-violet-500/10 p-3">
            <div className="min-w-0 flex-1">
              <p className="font-display text-sm font-bold text-[#dde2f5]">Reconocimiento de Texto (OCR Local)</p>
              <p className="font-mono text-[11px] text-violet-300">
                Extrae y copia el texto de tus fotos o documentos guardados
              </p>
            </div>
            <Button
              className="h-12 bg-gradient-to-r from-violet-500 to-fuchsia-600 px-5 text-base font-extrabold text-white shadow-lg shadow-violet-500/30 hover:brightness-110"
              onClick={() => ocrInputRef.current && ocrInputRef.current.click()}
              disabled={busy || batchBusy}
            >
              + Imagen/PDF a OCR
            </Button>
          </div>

          {ocrEntries.length > 0 ? (
            <>
              <div className="flex items-center justify-between px-0.5">
                <span className="font-mono text-[11px] font-bold uppercase tracking-wider text-zinc-400">
                  {ocrEntries.length} {ocrEntries.length === 1 ? 'texto guardado' : 'textos guardados'}
                </span>
                <Button
                  variant="soft"
                  className="h-9 gap-1.5 !bg-rose-500/15 px-3 text-xs font-bold !text-rose-300 ring-1 ring-rose-400/40 hover:!bg-rose-500/25"
                  onClick={() => void deleteAllOcrEntries()}
                >
                  <IconTrash className="h-4 w-4" />
                  Borrar todos
                </Button>
              </div>
              <div className="flex max-h-[52dvh] flex-col gap-3 overflow-y-auto pr-1">
                {ocrEntries.map(({ page, doc }) => (
                  <div
                    key={page.id}
                    className="rounded-xl border border-zinc-800 bg-zinc-950/80 p-3 shadow-inner"
                  >
                    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                      <span className="min-w-0 truncate font-display text-xs font-bold text-accent">
                        {doc ? doc.title : 'Documento'} · Pág. {page.index + 1}
                      </span>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <Button
                          variant="soft"
                          className="h-9 px-2.5 text-xs"
                          onClick={() => {
                            void navigator.clipboard.writeText(page.ocrText);
                            toast('Texto OCR copiado al portapapeles', 'success');
                          }}
                        >
                          Copiar
                        </Button>
                        <Button
                          variant="ghost"
                          className="h-9 px-2.5 text-xs"
                          onClick={() => {
                            setOcrHubOpen(false);
                            navigate({ name: 'page', docId: page.docId, pageId: page.id });
                          }}
                        >
                          Abrir
                        </Button>
                        <Button
                          variant="soft"
                          aria-label="Borrar texto OCR"
                          title="Borrar el texto OCR de esta página (la imagen se conserva)"
                          className="h-9 gap-1 !bg-rose-500/20 px-2.5 text-xs font-bold !text-rose-300 ring-1 ring-rose-400/40 hover:!bg-rose-500/35"
                          onClick={() => void deleteOcrEntry(page.id)}
                        >
                          <IconTrash className="h-3.5 w-3.5" />
                          Borrar
                        </Button>
                      </div>
                    </div>
                    <pre className="max-h-36 select-text overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-zinc-900/90 p-2.5 font-mono text-xs leading-relaxed text-zinc-200">
                      {page.ocrText}
                    </pre>
                  </div>
                ))}
              </div>
            </>
          ) : (
            <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 text-center">
              <p className="text-sm text-zinc-300">Todavía no has extraído texto OCR de ningún documento.</p>
              <p className="mt-1 text-xs text-zinc-500">
                Pulsa «+ Imagen/PDF a OCR» arriba o «Extraer OCR» en cualquiera de tus documentos abajo:
              </p>
            </div>
          )}

          {(docs ?? []).length > 0 && (
            <div className="border-t border-zinc-800 pt-2.5">
              <p className="mb-2 font-mono text-[10px] font-bold uppercase tracking-wider text-zinc-400">
                Extraer OCR de documentos guardados ({(docs ?? []).length})
              </p>
              <div className="flex max-h-40 flex-col gap-1.5 overflow-y-auto">
                {(docs ?? []).map((d) => (
                  <div
                    key={d.id}
                    className="flex items-center justify-between gap-2 rounded-lg border border-zinc-800/80 bg-surface-raised px-3 py-2"
                  >
                    <span className="truncate text-xs font-medium text-zinc-200">
                      {d.title || 'Sin título'} ({d.pageCount} pág.)
                    </span>
                    <Button
                      variant="soft"
                      className="h-8 shrink-0 px-3 text-xs font-bold text-violet-300"
                      onClick={() => void runOcrForDoc(d)}
                      disabled={busy || batchBusy}
                    >
                      Extraer OCR
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </Modal>
    </div>
  );
}

/** Chip de carpeta: tap = filtrar; pulsación larga / click derecho = menú de renombrar. */
function FolderChip({
  folder,
  active,
  label,
  onSelect,
  onMenu
}: {
  folder: Folder;
  active: boolean;
  label: string;
  onSelect: () => void;
  onMenu: () => void;
}) {
  const press = useLongPress(onMenu);
  return (
    <span
      {...press.handlers}
      onClick={() => {
        if (!press.didLongPress()) onSelect();
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        if (!press.didLongPress()) onMenu();
      }}
      className="shrink-0"
    >
      <FilterChip active={active}>{label}</FilterChip>
    </span>
  );
}
