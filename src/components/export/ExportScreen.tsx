/* Exportar PDF: pantalla táctil con nombre de archivo editable, preset de página
 * (Auto/A4/Carta), margen, 3 niveles de compresión con tamaño estimado EN VIVO y
 * visible en grande (se cachea por nivel), capa de texto OCR buscable, y tres
 * botones GRANDES de colores: Descargar PDF, Compartir (Web Share con el archivo)
 * y Guardar en carpeta (File System Access con fallback a descarga).
 * Todo el procesado pesado (filtros, render de páginas, ensamblado PDF) corre en
 * Web Workers vía los clientes RPC de src/lib; aquí solo se coordina y se muestra
 * progreso (página a página + fase de ensamblado).
 *
 * Nota: los textos nuevos de esta pantalla viven en el diccionario local `L`
 * (src/lib/i18n.ts tiene agente dueño asignado); los textos compartidos siguen
 * viniendo de `t()`.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { EmptyState, Spinner, TopBar } from '../common/ui';
import { t } from '../../lib/i18n';
import { useStore } from '../../lib/store';
import { getDoc, getPages, getSetting, listSignatures } from '../../lib/db';
import { applyFilter, renderPage } from '../../lib/filtersClient';
import { assemblePdf } from '../../lib/pdfClient';
import { downloadBlob, saveToDirectory, shareFiles, supportsFsDirectory } from '../../lib/share';
import { fileNameSafe } from '../../lib/imageUtils';
import { formatBytes } from '../../types';
import type {
  CompressionLevel,
  Doc,
  DocPage,
  PageSizePreset,
  PdfPageInput,
  Rotation,
  WordBox
} from '../../types';

/** Textos propios de esta pantalla (i18n.ts no se puede tocar desde aquí). */
const L = {
  es: {
    pages: (n: number) => `${n} ${n === 1 ? 'página' : 'páginas'}`,
    compDesc: {
      high: 'Máxima nitidez · archivo más pesado',
      balanced: 'Buen equilibrio entre calidad y peso',
      light: 'Peso mínimo · ideal para trámites'
    } as Record<CompressionLevel, string>,
    render: (c: number, total: number) => `Renderizando página ${c} de ${total}…`,
    assemble: 'Ensamblando el PDF…',
    download: 'Descargar PDF',
    share: 'Compartir',
    saveFolder: 'Guardar en carpeta',
    textLayerDesc: 'Incluye el texto del OCR como capa invisible: el PDF será buscable y seleccionable',
    noOcr: 'Ninguna página tiene texto OCR todavía',
    shareFallback: 'Compartir no está disponible aquí: se descargó el PDF.',
    updating: 'actualizando…'
  },
  en: {
    pages: (n: number) => `${n} ${n === 1 ? 'page' : 'pages'}`,
    compDesc: {
      high: 'Maximum sharpness · heaviest file',
      balanced: 'Good balance of quality and size',
      light: 'Smallest size · great for paperwork'
    } as Record<CompressionLevel, string>,
    render: (c: number, total: number) => `Rendering page ${c} of ${total}…`,
    assemble: 'Assembling the PDF…',
    download: 'Download PDF',
    share: 'Share',
    saveFolder: 'Save to folder',
    textLayerDesc: 'Embeds OCR text as an invisible layer: the PDF becomes searchable and selectable',
    noOcr: 'No page has OCR text yet',
    shareFallback: 'Sharing is not available here: the PDF was downloaded instead.',
    updating: 'updating…'
  }
};

/** Parámetros de render por nivel de compresión: afectan al peso real del PDF. */
const COMP_RENDER: Record<CompressionLevel, { maxWidth: number; quality: number }> = {
  high: { maxWidth: 2800, quality: 0.94 },
  balanced: { maxWidth: 2200, quality: 0.88 },
  light: { maxWidth: 1600, quality: 0.76 }
};

const COMP_ORDER: CompressionLevel[] = ['high', 'balanced', 'light'];
const SIZE_ORDER: { id: PageSizePreset; labelKey: string }[] = [
  { id: 'auto', labelKey: 'export.sizeAuto' },
  { id: 'a4', labelKey: 'export.sizeA4' },
  { id: 'letter', labelKey: 'export.sizeLetter' }
];

interface WatermarkSetting {
  enabled: boolean;
  text: string;
}

interface Progress {
  phase: 'render' | 'assemble';
  current: number;
  total: number;
}

/**
 * Reexpresa las cajas OCR (definidas sobre la imagen procesada SIN rotar, según
 * el contrato de WordBox) en el sistema de coordenadas de la imagen YA rotada
 * que recibe el worker de PDF: AssemblePdfReq no incluye la rotación, así que
 * la transformación debe hacerla el llamador.
 */
function rotateWordBoxes(words: WordBox[], rotation: Rotation, srcW: number, srcH: number): WordBox[] {
  if (rotation === 0) return words;
  return words.map((wd) => {
    switch (rotation) {
      case 90:
        return { ...wd, x: srcH - (wd.y + wd.h), y: wd.x, w: wd.h, h: wd.w };
      case 180:
        return { ...wd, x: srcW - (wd.x + wd.w), y: srcH - (wd.y + wd.h) };
      case 270:
        return { ...wd, x: wd.y, y: srcW - (wd.x + wd.w), w: wd.h, h: wd.w };
    }
  });
}

/* ---------- Primitivas táctiles locales (botones gordos y de colores) ---------- */

const ACTION_COLORS = {
  emerald:
    'from-emerald-400 to-emerald-600 text-emerald-950 shadow-[0_10px_30px_rgba(16,185,129,0.35)] hover:brightness-110',
  cyan: 'from-cyan-400 to-blue-600 text-white shadow-[0_10px_30px_rgba(34,211,238,0.35)] hover:brightness-110',
  amber:
    'from-amber-400 to-orange-500 text-amber-950 shadow-[0_10px_30px_rgba(251,146,60,0.35)] hover:brightness-110'
} as const;

function ActionButton({
  color,
  icon,
  label,
  disabled,
  onClick
}: {
  color: keyof typeof ACTION_COLORS;
  icon: React.ReactNode;
  label: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={`flex min-h-[64px] w-full items-center justify-center gap-3 rounded-2xl bg-gradient-to-br px-6 text-lg font-extrabold tracking-wide transition-all active:scale-[0.97] disabled:pointer-events-none disabled:opacity-40 ${ACTION_COLORS[color]}`}
    >
      {icon}
      <span>{label}</span>
    </button>
  );
}

function DownloadIcon() {
  return (
    <svg viewBox="0 0 24 24" className="h-7 w-7 shrink-0" fill="none" stroke="currentColor" strokeWidth="2.4">
      <path d="M12 3v12m0 0l-4.5-4.5M12 15l4.5-4.5" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M4 17v2a2 2 0 002 2h12a2 2 0 002-2v-2" strokeLinecap="round" />
    </svg>
  );
}

function ShareIcon() {
  return (
    <svg viewBox="0 0 24 24" className="h-7 w-7 shrink-0" fill="none" stroke="currentColor" strokeWidth="2.2">
      <circle cx="6" cy="12" r="2.6" />
      <circle cx="17.5" cy="5.5" r="2.6" />
      <circle cx="17.5" cy="18.5" r="2.6" />
      <path d="M8.3 10.8l6.9-4M8.3 13.2l6.9 4" strokeLinecap="round" />
    </svg>
  );
}

function FolderIcon() {
  return (
    <svg viewBox="0 0 24 24" className="h-7 w-7 shrink-0" fill="none" stroke="currentColor" strokeWidth="2.2">
      <path
        d="M3 7a2 2 0 012-2h4l2.2 2.5H19a2 2 0 012 2V17a2 2 0 01-2 2H5a2 2 0 01-2-2V7z"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Switch grande (táctil): 64×36 px con pomo de 28 px. */
function BigSwitch({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-9 w-16 shrink-0 items-center rounded-full transition-colors ${
        checked ? 'bg-emerald-500' : 'bg-zinc-700'
      }`}
    >
      <span
        className={`inline-block h-7 w-7 transform rounded-full bg-white shadow transition-transform ${
          checked ? 'translate-x-8' : 'translate-x-1'
        }`}
      />
    </button>
  );
}

export default function ExportScreen({ docId }: { docId: string }) {
  const lang = useStore((s) => s.lang);
  const S = L[lang] ?? L.es;

  const [loading, setLoading] = useState(true);
  const [doc, setDoc] = useState<Doc | null>(null);
  const [pages, setPages] = useState<DocPage[]>([]);
  const [wm, setWm] = useState<WatermarkSetting | null>(null);

  const [preset, setPreset] = useState<PageSizePreset>('auto');
  const [marginMm, setMarginMm] = useState(10);
  const [compression, setCompression] = useState<CompressionLevel>('high');
  const [textLayer, setTextLayer] = useState(true);
  const [fileName, setFileName] = useState('');

  const [estimating, setEstimating] = useState(false);
  const [estProgress, setEstProgress] = useState<Progress | null>(null);
  const [estimates, setEstimates] = useState<Partial<Record<CompressionLevel, number>>>({});
  const [exporting, setExporting] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [lastPdf, setLastPdf] = useState<{ key: string; blob: Blob; sizeBytes: number } | null>(null);

  const genRef = useRef(0);
  const keyRef = useRef('');
  const fileNameInitRef = useRef(false);
  /** Caché de tamaños estimados por clave base (sin compresión) → nivel. */
  const estCache = useRef(new Map<string, Partial<Record<CompressionLevel, number>>>());

  const readyPages = useMemo(
    () => pages.filter((p) => p.status === 'ready' && p.processedBlob !== null),
    [pages]
  );

  const hasOcr = useMemo(() => readyPages.some((p) => p.ocrWords.length > 0), [readyPages]);

  /* Miniatura de portada (primer página lista) */
  const coverBlob = readyPages[0]?.thumbBlob ?? null;
  const [thumbUrl, setThumbUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!coverBlob) {
      setThumbUrl(null);
      return;
    }
    const url = URL.createObjectURL(coverBlob);
    setThumbUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [coverBlob]);

  /* ----- Carga inicial: doc + páginas + ajuste global de marca de agua ----- */
  useEffect(() => {
    let alive = true;
    setLoading(true);
    void (async () => {
      try {
        const [d, ps, w] = await Promise.all([
          getDoc(docId),
          getPages(docId),
          getSetting<WatermarkSetting>('watermark', { enabled: false, text: '' })
        ]);
        if (!alive) return;
        setDoc(d ?? null);
        setPages(ps);
        setWm({ enabled: !!w?.enabled, text: typeof w?.text === 'string' ? w.text : '' });
      } catch {
        if (alive) {
          setDoc(null);
          setPages([]);
        }
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [docId]);

  /* Nombre de archivo por defecto: título saneado + .pdf (solo la primera vez) */
  useEffect(() => {
    if (!doc || fileNameInitRef.current) return;
    fileNameInitRef.current = true;
    setFileName(`${fileNameSafe(doc.title || t('doc.untitled'))}.pdf`);
  }, [doc]);

  /* Clave base de la configuración (SIN compresión) y clave completa (con ella) */
  const baseKey = useMemo(
    () =>
      JSON.stringify({
        ids: readyPages.map((p) => p.id),
        preset,
        marginMm,
        textLayer,
        wm: wm && wm.enabled && wm.text.trim() ? wm.text.trim() : null
      }),
    [readyPages, preset, marginMm, textLayer, wm]
  );
  const fullKey = `${baseKey}|${compression}`;

  useEffect(() => {
    keyRef.current = fullKey;
  }, [fullKey]);

  const effectiveFileName = (): string => {
    const base = fileName.trim() || `${fileNameSafe(doc?.title || t('doc.untitled'))}.pdf`;
    return base.toLowerCase().endsWith('.pdf') ? base : `${base}.pdf`;
  };

  /* ----- Pipeline: renderPage por página → assemblePdf (todo en workers) ----- */
  async function buildPdf(
    level: CompressionLevel,
    onProgress?: (p: Progress) => void
  ): Promise<{ blob: Blob; sizeBytes: number; key: string }> {
    if (!doc || !wm) throw new Error('sin datos');
    const ready = readyPages.filter((p) => p.processedBlob !== null);
    const key = `${baseKey}|${level}`;

    const wmPayload =
      wm.enabled && wm.text.trim() ? { text: wm.text.trim(), opacity: 0.15 } : null;

    /* Firmas necesarias para hornear anotaciones tipo 'signature' */
    const sigIds = new Set<string>();
    for (const p of ready) {
      for (const a of p.annotations) {
        if (a.type === 'signature') sigIds.add(a.sigId);
      }
    }
    const signatureBlobs: Record<string, Blob> = {};
    if (sigIds.size > 0) {
      const all = await listSignatures();
      for (const s of all) {
        if (sigIds.has(s.id)) signatureBlobs[s.id] = s.blob;
      }
    }

    const { maxWidth, quality } = COMP_RENDER[level];
    const inputs: PdfPageInput[] = [];
    let i = 0;
    for (const p of ready) {
      i += 1;
      onProgress?.({ phase: 'render', current: i, total: ready.length });
      // 1) filtro no destructivo horneado (siempre, incluso 'original' para aplicar adjustments)
      const filtered = await applyFilter({
        blob: p.processedBlob as Blob,
        filterId: p.filterId,
        adjustments: p.adjustments,
        maxWidth
      });
      // 2) rotación + anotaciones + marca de agua sobre la imagen ya filtrada
      const res = await renderPage({
        blob: filtered.blob,
        rotation: p.rotation,
        annotations: p.annotations,
        signatureBlobs,
        watermark: wmPayload,
        maxWidth,
        quality
      });
      const swap = p.rotation === 90 || p.rotation === 270;
      const expW = swap ? p.processedHeight : p.processedWidth;
      const expH = swap ? p.processedWidth : p.processedHeight;
      inputs.push({
        blob: res.blob,
        width: res.width > 0 ? res.width : expW,
        height: res.height > 0 ? res.height : expH,
        ocr:
          textLayer && p.ocrWords.length > 0
            ? { words: rotateWordBoxes(p.ocrWords, p.rotation, p.processedWidth, p.processedHeight) }
            : null
      });
    }

    onProgress?.({ phase: 'assemble', current: ready.length, total: ready.length });
    const pdf = await assemblePdf({
      pages: inputs,
      preset,
      marginMm,
      compression: level,
      title: doc.title || t('doc.untitled'),
      textLayer
    });
    return {
      blob: new Blob([pdf.bytes], { type: 'application/pdf' }),
      sizeBytes: pdf.sizeBytes,
      key
    };
  }

  /* ----- Estimación en vivo: recorre los 3 niveles (caché por clave base) ----- */
  useEffect(() => {
    if (!doc || !wm || readyPages.length === 0) return;
    const my = ++genRef.current;
    const timer = window.setTimeout(() => {
      void (async () => {
        setEstimating(true);
        try {
          const cached = estCache.current.get(baseKey) ?? {};
          const next: Partial<Record<CompressionLevel, number>> = { ...cached };
          setEstimates(next);
          // Primero el nivel seleccionado y luego el resto (únicos)
          const order = [compression, ...COMP_ORDER].filter(
            (v, i, a): v is CompressionLevel => a.indexOf(v) === i
          );
          for (const level of order) {
            if (next[level] != null) continue;
            if (genRef.current !== my) return;
            const res = await buildPdf(level, (p) => {
              if (genRef.current === my) setEstProgress(p);
            });
            if (genRef.current !== my) return;
            next[level] = res.sizeBytes;
            estCache.current.set(baseKey, next);
            if (estCache.current.size > 6) {
              const first = estCache.current.keys().next().value;
              if (typeof first === 'string') estCache.current.delete(first);
            }
            setEstimates({ ...next });
            if (level === compression) {
              setLastPdf({ key: res.key, blob: res.blob, sizeBytes: res.sizeBytes });
            }
          }
        } catch {
          /* estimación silenciosa: el dato grande muestra «—» */
        } finally {
          if (genRef.current === my) {
            setEstimating(false);
            setEstProgress(null);
          }
        }
      })();
    }, 600);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, wm, readyPages, baseKey, compression]);

  /* Reutiliza el último PDF si la configuración no ha cambiado */
  async function ensurePdf(): Promise<{ blob: Blob; sizeBytes: number } | null> {
    if (lastPdf && lastPdf.key === keyRef.current) {
      return { blob: lastPdf.blob, sizeBytes: lastPdf.sizeBytes };
    }
    setExporting(true);
    setProgress(null);
    try {
      const res = await buildPdf(compression, (p) => setProgress(p));
      setLastPdf({ key: res.key, blob: res.blob, sizeBytes: res.sizeBytes });
      setEstimates((prev) => ({ ...prev, [compression]: res.sizeBytes }));
      return { blob: res.blob, sizeBytes: res.sizeBytes };
    } catch (err) {
      useStore.getState().toast(`${t('common.error')}: ${String((err as Error)?.message ?? err)}`, 'error');
      return null;
    } finally {
      setExporting(false);
      setProgress(null);
    }
  }

  async function handleDownload(): Promise<void> {
    const res = await ensurePdf();
    if (!res) return;
    await downloadBlob(res.blob, effectiveFileName());
    useStore.getState().toast(t('export.done', { size: formatBytes(res.sizeBytes) }), 'success');
  }

  async function handleShare(): Promise<void> {
    const res = await ensurePdf();
    if (!res) return;
    const name = effectiveFileName();
    try {
      const file = new File([res.blob], name, { type: 'application/pdf' });
      const ok = await shareFiles([file], doc?.title || name);
      if (ok) {
        useStore.getState().toast(t('export.shared'), 'success');
        return;
      }
    } catch {
      /* cae al fallback de descarga */
    }
    await downloadBlob(res.blob, name);
    useStore.getState().toast(S.shareFallback, 'info');
  }

  async function handleSaveToDirectory(): Promise<void> {
    const res = await ensurePdf();
    if (!res) return;
    const name = effectiveFileName();
    if (!supportsFsDirectory()) {
      useStore.getState().toast(t('export.fsUnsupported'), 'info');
      await downloadBlob(res.blob, name);
      return;
    }
    try {
      const ok = await saveToDirectory(res.blob, name);
      if (ok) useStore.getState().toast(t('export.savedFs'), 'success');
      /* ok === false → el usuario canceló el selector */
    } catch {
      useStore.getState().toast(t('export.fsUnsupported'), 'info');
      await downloadBlob(res.blob, name);
    }
  }

  const canExport = doc !== null && readyPages.length > 0;
  const est = estimates[compression] ?? null;
  const pct = progress
    ? progress.phase === 'render'
      ? Math.round((progress.current / Math.max(1, progress.total)) * 100)
      : 100
    : 0;

  const compLabel: Record<CompressionLevel, string> = {
    high: t('export.compHigh'),
    balanced: t('export.compBalanced'),
    light: t('export.compLight')
  };

  return (
    <div className="flex min-h-dvh flex-col bg-surface" data-lang={lang}>
      <TopBar title={t('export.title')} onBack={() => useStore.getState().back()} />

      {loading ? (
        <div className="flex flex-1 items-center justify-center">
          <Spinner />
        </div>
      ) : !canExport ? (
        <EmptyState text={doc ? t('export.noPages') : t('common.error')} />
      ) : (
        <>
          <main className="mx-auto w-full max-w-2xl flex-1 space-y-4 px-4 pb-80 pt-4">
            {/* Resumen del documento */}
            <div className="flex items-center gap-3 rounded-2xl border border-zinc-800 bg-surface-raised px-4 py-3">
              {thumbUrl && (
                <img
                  src={thumbUrl}
                  alt=""
                  className="h-14 w-14 shrink-0 rounded-xl border border-zinc-800 object-cover"
                />
              )}
              <span className="min-w-0 flex-1 truncate text-base font-semibold text-zinc-100">
                {doc?.title || t('doc.untitled')}
              </span>
              <span className="shrink-0 rounded-full bg-zinc-800 px-3 py-1.5 text-xs font-bold text-zinc-300">
                {S.pages(readyPages.length)}
              </span>
            </div>

            {/* Tamaño estimado EN GRANDE (se recalcula con debounce al cambiar opciones) */}
            <section className="rounded-3xl border-2 border-accent/40 bg-surface-raised p-5 text-center shadow-neon">
              <p className="text-xs font-bold uppercase tracking-[0.2em] text-zinc-500">
                {t('export.estimated')}
              </p>
              {est === null ? (
                <p className="flex items-center justify-center gap-2 py-2 text-xl font-semibold text-zinc-300">
                  <Spinner className="h-6 w-6" />
                  <span>
                    {estProgress && estProgress.phase === 'render'
                      ? S.render(estProgress.current, estProgress.total)
                      : t('export.estimating')}
                  </span>
                </p>
              ) : (
                <p className="py-1 text-5xl font-extrabold tabular-nums tracking-tight text-accent sm:text-6xl">
                  ≈ {formatBytes(est)}
                </p>
              )}
              <p className="mt-1 flex items-center justify-center gap-2 text-sm text-zinc-500">
                <span>
                  {S.pages(readyPages.length)} · {compLabel[compression]}
                </span>
                {estimating && est !== null && (
                  <span className="flex items-center gap-1 text-xs text-zinc-600">
                    <Spinner className="h-3 w-3" />
                    {S.updating}
                  </span>
                )}
              </p>
            </section>

            {/* Nombre de archivo */}
            <section className="rounded-2xl border border-zinc-800 bg-surface-raised p-4">
              <label className="block">
                <span className="mb-2 block text-xs font-bold uppercase tracking-widest text-zinc-500">
                  {t('export.fileName')}
                </span>
                <div className="flex items-center gap-2 rounded-2xl border-2 border-zinc-700 bg-zinc-900 focus-within:border-accent">
                  <input
                    type="text"
                    value={fileName}
                    onChange={(e) => setFileName(e.target.value)}
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    className="h-14 min-w-0 flex-1 bg-transparent px-4 text-base font-medium text-zinc-100 outline-none"
                  />
                  <span className="shrink-0 pr-4 text-sm font-extrabold text-zinc-500">.pdf</span>
                </div>
              </label>
            </section>

            {/* Controles */}
            <section className="space-y-6 rounded-2xl border border-zinc-800 bg-surface-raised p-4">
              {/* Preset de tamaño */}
              <div>
                <p className="mb-2 text-xs font-bold uppercase tracking-widest text-zinc-500">
                  {t('export.size')}
                </p>
                <div className="grid grid-cols-3 gap-2">
                  {SIZE_ORDER.map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => setPreset(s.id)}
                      aria-pressed={preset === s.id}
                      className={`min-h-[56px] rounded-2xl border-2 px-2 text-sm font-extrabold transition-all active:scale-[0.97] sm:text-base ${
                        preset === s.id
                          ? 'border-accent bg-accent text-zinc-950 shadow-neon'
                          : 'border-zinc-700 bg-zinc-900 text-zinc-300 hover:border-zinc-500'
                      }`}
                    >
                      {t(s.labelKey)}
                    </button>
                  ))}
                </div>
              </div>

              {/* Margen */}
              <label className="block">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-sm font-bold text-zinc-200">{t('export.margin')}</span>
                  <span className="rounded-full bg-zinc-800 px-3 py-1 text-sm font-extrabold tabular-nums text-accent">
                    {marginMm} mm
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={20}
                  step={1}
                  value={marginMm}
                  aria-label={t('export.margin')}
                  onChange={(e) => setMarginMm(Number(e.target.value))}
                  className="h-3 w-full cursor-pointer"
                />
              </label>

              {/* Compresión: 3 opciones grandes, cada una con su tamaño estimado */}
              <div>
                <p className="mb-2 text-xs font-bold uppercase tracking-widest text-zinc-500">
                  {t('export.compression')}
                </p>
                <div className="space-y-2">
                  {COMP_ORDER.map((level) => {
                    const active = compression === level;
                    const lvlEst = estimates[level] ?? null;
                    return (
                      <button
                        key={level}
                        type="button"
                        onClick={() => setCompression(level)}
                        aria-pressed={active}
                        className={`flex min-h-[64px] w-full items-center gap-3 rounded-2xl border-2 px-4 text-left transition-all active:scale-[0.98] ${
                          active
                            ? 'border-accent bg-accent-soft shadow-neon'
                            : 'border-zinc-800 bg-zinc-900/70 hover:border-zinc-600'
                        }`}
                      >
                        <span
                          className={`h-5 w-5 shrink-0 rounded-full border-2 ${
                            active ? 'border-accent bg-accent' : 'border-zinc-600 bg-transparent'
                          }`}
                        />
                        <span className="min-w-0 flex-1">
                          <span
                            className={`block truncate text-base font-extrabold ${active ? 'text-accent' : 'text-zinc-100'}`}
                          >
                            {compLabel[level]}
                          </span>
                          <span className="block truncate text-xs text-zinc-500">{S.compDesc[level]}</span>
                        </span>
                        <span className="shrink-0 text-sm font-extrabold tabular-nums text-emerald-400">
                          {lvlEst !== null ? `≈ ${formatBytes(lvlEst)}` : '…'}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Capa OCR buscable */}
              <div className="flex min-h-[64px] items-center justify-between gap-3 rounded-2xl border-2 border-zinc-800 bg-zinc-900/70 px-4">
                <span className="min-w-0">
                  <span className="block text-base font-extrabold text-zinc-100">{t('export.textLayer')}</span>
                  <span className="block text-xs text-zinc-500">
                    {hasOcr ? S.textLayerDesc : S.noOcr}
                  </span>
                </span>
                <BigSwitch checked={textLayer} onChange={setTextLayer} label={t('export.textLayer')} />
              </div>
            </section>
          </main>

          {/* Acciones principales: botones GRANDES de colores + progreso del worker */}
          <div className="pb-safe sticky bottom-0 z-20 border-t border-zinc-800 bg-surface/95 px-4 py-4 backdrop-blur">
            {exporting && (
              <div className="mx-auto mb-3 max-w-2xl" aria-live="polite">
                <div className="mb-1.5 flex items-center justify-between text-sm font-bold text-zinc-200">
                  <span className="flex min-w-0 items-center gap-2">
                    <Spinner className="h-4 w-4 shrink-0" />
                    <span className="truncate">
                      {progress && progress.phase === 'render'
                        ? S.render(progress.current, progress.total)
                        : progress
                          ? S.assemble
                          : t('export.preparing')}
                    </span>
                  </span>
                  <span className="shrink-0 tabular-nums text-accent">{pct}%</span>
                </div>
                <div className="h-3.5 w-full overflow-hidden rounded-full bg-zinc-800">
                  <div
                    className={`h-full rounded-full bg-gradient-to-r from-cyan-400 via-accent to-emerald-400 transition-all duration-300 ${
                      progress?.phase === 'assemble' ? 'animate-pulse' : ''
                    }`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
              </div>
            )}
            <div className="mx-auto flex max-w-2xl flex-col gap-3">
              <ActionButton
                color="emerald"
                icon={<DownloadIcon />}
                label={S.download}
                disabled={exporting}
                onClick={() => void handleDownload()}
              />
              <ActionButton
                color="cyan"
                icon={<ShareIcon />}
                label={S.share}
                disabled={exporting}
                onClick={() => void handleShare()}
              />
              <ActionButton
                color="amber"
                icon={<FolderIcon />}
                label={S.saveFolder}
                disabled={exporting}
                onClick={() => void handleSaveToDirectory()}
              />
            </div>
          </div>
        </>
      )}
    </div>
  );
}
