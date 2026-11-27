/* Vista de página: visor táctil completo estilo mockup "Editor OCR".
 *
 * Qué incluye esta vista (todo 100% local, sin IA ni claves externas):
 *  - Header fijo con botón ATRÁS grande y colorido, nav de página en píldora y menú.
 *  - Visor con ZOOM/PINCH (dos dedos) y paneo (un dedo cuando hay zoom), doble toque
 *    para acercar/restablecer, y botones +/−/ajustar. Los gestos se detectan en
 *    fase de captura sobre el escenario: con dos punteros activos se corta la
 *    propagación para que AnnotationLayer no inicie un trazo falso y se remonta
 *    la capa al terminar el pinch. Con un dedo el evento llega a AnnotationLayer
 *    (mover/redimensionar anotaciones o dibujar censuras).
 *  - Botonera GRANDE y de colores (gradientes, min 64px de alto): Recortar,
 *    Firmar, Censurar, OCR de esta página, Marca de agua, Rotar, Filtros y
 *    Exportar (esta página como PDF/imagen o documento completo).
 *  - Anotaciones sobre la imagen vía AnnotationLayer (firma + censura) y marca de
 *    agua local (ajuste "watermark" en IndexedDB): se previsualiza en diagonal y
 *    se hornea de verdad al exportar con renderPage({ watermark }).
 *  - Filtros cambiados SIEMPRE desde el blob procesado original (sin filtrar) vía
 *    filtersClient.applyFilter, con debounce; sliders de brillo/contraste/nitidez.
 *  - Panel de OCR local (Tesseract) con idiomas, progreso, texto, limpiar/copiar/.txt.
 *  - Exportar esta página: renderPage (filtro + rotación + anotaciones + marca de
 *    agua) → assemblePdf con capa de texto OCR, o imagen JPG directa.
 *
 * Las coordenadas de anotación se guardan normalizadas (sin rotación); el horneado
 * real lo hace filters.render al exportar. Al salir se autoguarda lo pendiente.
 */
import { useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { Button, EmptyState, Modal, Slider, Spinner } from '../common/ui';
import { t } from '../../lib/i18n';
import { useStore } from '../../lib/store';
import { db, getDoc, getPage, getPages, getSetting, setSetting, touchDoc, updatePage } from '../../lib/db';
import { applyFilter, renderPage } from '../../lib/filtersClient';
import { runOcr } from '../../lib/ocrClient';
import { assemblePdf } from '../../lib/pdfClient';
import { downloadBlob } from '../../lib/share';
import { clamp, fileNameSafe } from '../../lib/imageUtils';
import type {
  Adjustments,
  Annotation,
  DocPage,
  FilterId,
  OcrLang,
  PdfPageInput,
  Rotation,
  Signature,
  WordBox
} from '../../types';
import { FILTERS, NEUTRAL_ADJUSTMENTS, formatBytes } from '../../types';
import SignaturePicker from '../annotate/SignaturePicker';
import AnnotationLayer from './AnnotationLayer';

/** Límite del lado mayor del render en pantalla (calidad vs coste por slider). */
const DISPLAY_MAX_W = 2048;
/** Límite del render que se envía al OCR. */
const OCR_MAX_W = 1600;
/** Debounce del recálculo del render (ms). */
const RENDER_DEBOUNCE_MS = 250;
/** Rango del zoom (multiplicador sobre el ajuste a pantalla). */
const ZOOM_MIN = 1;
const ZOOM_MAX = 5;

/** Ajuste local de marca de agua (igual contrato que usa la pantalla de exportar). */
interface WatermarkSetting {
  enabled: boolean;
  text: string;
}

/** Estado del visor: multiplicador de zoom y paneo en px de pantalla. */
interface ViewState {
  z: number;
  tx: number;
  ty: number;
}

function errorMessage(err: unknown): string {
  return String((err as Error)?.message ?? err);
}

/**
 * Reexpresa las cajas OCR (definidas sobre la imagen procesada SIN rotar) en el
 * sistema de la imagen YA rotada que recibe el worker de PDF (igual que en ExportScreen).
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

/* ------------------------------------------------------------------ */
/* Iconos SVG inline (sin fuentes de iconos ni CDNs)                   */
/* ------------------------------------------------------------------ */

function SvgIcon({ d, className = 'h-5 w-5', fill = false }: { d: string; className?: string; fill?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill={fill ? 'currentColor' : 'none'} stroke={fill ? 'none' : 'currentColor'} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

const ICONS = {
  back: 'M15 18l-6-6 6-6',
  more: 'M12 5.5h.01M12 12h.01M12 18.5h.01',
  chevL: 'M15 18l-6-6 6-6',
  chevR: 'M9 6l6 6-6 6',
  chevDown: 'M6 9l6 6 6-6',
  x: 'M6 6l12 12M18 6L6 18',
  wand: 'M15 4V2m0 16v-2M8 10h2m12 0h-2M17.8 12.8 19 14m-1.2-8.8L19 4m-6.8 1.2L11 4M4 20l9-9',
  scanner: 'M3 8V5a2 2 0 012-2h3m8 0h3a2 2 0 012 2v3m0 8v3a2 2 0 01-2 2h-3m-8 0H5a2 2 0 01-2-2v-3M7 8h10v8H7z',
  pen: 'M12 20h9M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4L16.5 3.5z',
  eraser: 'm7 21-4.3-4.3a2.4 2.4 0 010-3.4l9.6-9.6a2.4 2.4 0 013.4 0l5.6 5.6a2.4 2.4 0 010 3.4L13 21H7zM22 21H7M5 11l8 8',
  rotate: 'M21 12a9 9 0 11-2.6-6.4M21 3v6h-6',
  pdf: 'M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8l-6-6zM14 2v6h6M9 13h6M9 17h4',
  image: 'M3 5a2 2 0 012-2h14a2 2 0 012 2v14a2 2 0 01-2 2H5a2 2 0 01-2-2V5zM8.5 11a1.5 1.5 0 100-3 1.5 1.5 0 000 3zM21 15l-5-5-9 9',
  drop: 'M12 3s6 6.5 6 11a6 6 0 11-12 0c0-4.5 6-11 6-11z',
  zoomIn: 'M11 5a6 6 0 100 12 6 6 0 000-12zM21 21l-4.3-4.3M11 8v6M8 11h6',
  zoomOut: 'M11 5a6 6 0 100 12 6 6 0 000-12zM21 21l-4.3-4.3M8 11h6',
  fit: 'M4 9V5a1 1 0 011-1h4M20 9V5a1 1 0 00-1-1h-4M4 15v4a1 1 0 001 1h4M20 15v4a1 1 0 01-1 1h-4',
  shield: 'M12 22s8-3.5 8-10V5l-8-3-8 3v7c0 6.5 8 10 8 10z',
  checkCircle: 'M12 21a9 9 0 100-18 9 9 0 000 18zM8.5 12.5l2.5 2.5 4.5-5',
  broom: 'M19 3l-8.5 8.5M12.5 7.5l4 4M3 21c4 0 8-1.5 9.5-5l-4.5-4.5C4.5 13 3 17 3 21z',
  download: 'M12 3v12m-5-5 5 5 5-5M4 21h16',
  copy: 'M9 9h11v11H9zM5 15V5a2 2 0 012-2h10',
  save: 'M19 21H5a2 2 0 01-2-2V5a2 2 0 012-2h11l5 5v11a2 2 0 01-2 2zM17 21v-8H7v8M7 3v5h8',
  crop: 'M6 2v14a2 2 0 002 2h14M18 22V8a2 2 0 00-2-2H2',
  wifiOff: 'M2 2l20 20M8.5 16.4a5 5 0 017 0M5 12.9a10 10 0 013-2M10.7 5.1a15 15 0 017.6 1.7M16.8 11.2a10 10 0 011.9 1.5M12 20h.01M2 8.8A15 15 0 015.3 6.6'
};

/* ------------------------------------------------------------------ */
/* Botón de acción GRANDE y colorido (gradientes vivos, táctil)        */
/* ------------------------------------------------------------------ */

type Tone = 'amber' | 'pink' | 'rose' | 'cyan' | 'indigo' | 'violet' | 'emerald' | 'orange';

const TONE_BTN: Record<Tone, string> = {
  amber: 'bg-gradient-to-br from-amber-400 to-orange-600 shadow-[0_10px_24px_-8px_rgba(251,146,60,0.7)]',
  pink: 'bg-gradient-to-br from-pink-500 to-fuchsia-700 shadow-[0_10px_24px_-8px_rgba(232,121,249,0.65)]',
  rose: 'bg-gradient-to-br from-rose-500 to-red-700 shadow-[0_10px_24px_-8px_rgba(244,63,94,0.65)]',
  cyan: 'bg-gradient-to-br from-cyan-400 to-blue-700 shadow-[0_10px_24px_-8px_rgba(34,211,238,0.6)]',
  indigo: 'bg-gradient-to-br from-indigo-500 to-violet-800 shadow-[0_10px_24px_-8px_rgba(129,140,248,0.65)]',
  violet: 'bg-gradient-to-br from-violet-500 to-purple-800 shadow-[0_10px_24px_-8px_rgba(168,85,247,0.65)]',
  emerald: 'bg-gradient-to-br from-emerald-400 to-teal-800 shadow-[0_10px_24px_-8px_rgba(52,211,153,0.6)]',
  orange: 'bg-gradient-to-br from-orange-400 to-amber-700 shadow-[0_10px_24px_-8px_rgba(251,146,60,0.65)]'
};

function BigAction({
  icon,
  label,
  sub,
  tone,
  active = false,
  disabled = false,
  onClick,
  className = ''
}: {
  icon: string;
  label: string;
  sub?: string;
  tone: Tone;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={`relative flex min-h-[64px] w-full flex-col items-center justify-center gap-0.5 rounded-2xl px-2 py-2 text-center text-white ring-1 ring-white/25 transition-all duration-150 active:scale-[0.95] disabled:pointer-events-none disabled:opacity-40 ${TONE_BTN[tone]} ${active ? '!ring-4 !ring-white/70' : ''} ${className}`}
    >
      <SvgIcon d={icon} className="h-6 w-6 drop-shadow" />
      <span className="text-[13px] font-extrabold leading-tight">{label}</span>
      {sub && <span className="font-mono text-[9px] font-bold uppercase tracking-wider text-white/85">{sub}</span>}
    </button>
  );
}

/** Botón del control de zoom (el contenedor lleva data-zoomctl para no robar gestos). */
function ZoomBtn({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      className="flex h-11 w-11 items-center justify-center rounded-xl bg-obsidian-raised/90 text-[#dde2f5] shadow-lg ring-1 ring-white/15 backdrop-blur transition-all active:scale-90"
    >
      {children}
    </button>
  );
}

/* ------------------------------------------------------------------ */
/* Píldora de idioma OCR                                               */
/* ------------------------------------------------------------------ */

function LangPill({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`min-h-[40px] rounded-xl px-3 font-mono text-xs font-bold tracking-wider transition-all active:scale-95 ${
        active ? 'bg-accent text-[#003543] shadow-neon' : 'text-zinc-400 hover:text-[#dde2f5]'
      }`}
    >
      {label}
    </button>
  );
}

/* ------------------------------------------------------------------ */
/* Vista principal                                                     */
/* ------------------------------------------------------------------ */

export default function PageView({ docId, pageId }: { docId: string; pageId: string }) {
  return <PageEditor key={pageId} docId={docId} pageId={pageId} />;
}

interface SavedSnapshot {
  filterId: FilterId;
  adjustmentsJson: string;
  annotationsJson: string;
}

function PageEditor({ docId, pageId }: { docId: string; pageId: string }) {
  const toast = useStore((s) => s.toast);

  const [pages, setPages] = useState<DocPage[] | null>(null);
  const [page, setPage] = useState<DocPage | null>(null);
  const [notFound, setNotFound] = useState(false);

  const [filterId, setFilterId] = useState<FilterId>('original');
  const [adjustments, setAdjustments] = useState<Adjustments>({ ...NEUTRAL_ADJUSTMENTS });
  const [rotation, setRotation] = useState<Rotation>(0);

  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [selectedIdx, setSelectedIdx] = useState<number | null>(null);
  const [redactMode, setRedactMode] = useState(false);
  const [sigPickerOpen, setSigPickerOpen] = useState(false);
  const [sigUrls, setSigUrls] = useState<Record<string, string>>({});

  const [imgUrl, setImgUrl] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const [stage, setStage] = useState({ w: 0, h: 0 });

  /* Zoom / paneo del visor */
  const viewRef = useRef<ViewState>({ z: 1, tx: 0, ty: 0 });
  const [view, setViewState] = useState<ViewState>({ z: 1, tx: 0, ty: 0 });
  const [pinching, setPinching] = useState(false);
  const setView = (v: ViewState): void => {
    viewRef.current = v;
    setViewState(v);
  };
  const geoRef = useRef({ sw: 0, sh: 0, dw: 1, dh: 1 });
  const ptrsRef = useRef(new Map<number, { x: number; y: number }>());
  const pinchRef = useRef<null | { d0: number; z0: number; mx0: number; my0: number; tx0: number; ty0: number }>(null);
  const panRef = useRef<null | { id: number; x0: number; y0: number; tx0: number; ty0: number }>(null);
  const lastTapRef = useRef<null | { t: number; x: number; y: number }>(null);
  const redactRef = useRef(false);
  useEffect(() => {
    redactRef.current = redactMode;
  }, [redactMode]);

  /* Marca de agua local (ajuste en IndexedDB, horneada al exportar) */
  const [wm, setWm] = useState<WatermarkSetting>({ enabled: false, text: '' });
  const [wmOpen, setWmOpen] = useState(false);
  const [wmDraft, setWmDraft] = useState<WatermarkSetting>({ enabled: false, text: '' });

  /* UI */
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [exporting, setExporting] = useState(false);

  const [ocrRunning, setOcrRunning] = useState(false);
  const [ocrProgress, setOcrProgress] = useState({ status: '', progress: 0 });
  const [ocrLang, setOcrLang] = useState<OcrLang>('spa+eng');
  const [ocrPanelOpen, setOcrPanelOpen] = useState(false);

  const [cleanResult, setCleanResult] = useState<string | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const ocrSectionRef = useRef<HTMLElement | null>(null);
  const imgUrlRef = useRef<string | null>(null);
  const savedRef = useRef<SavedSnapshot | null>(null);
  const latestRef = useRef<{ pageId: string; docId: string; filterId: FilterId; adjustments: Adjustments; annotations: Annotation[] }>({
    pageId,
    docId,
    filterId,
    adjustments,
    annotations
  });

  /* ---------- Lista de páginas (nav + título "Página N de M") ---------- */

  useEffect(() => {
    let alive = true;
    void getPages(docId).then((list) => {
      if (alive) setPages(list);
    });
    return () => {
      alive = false;
    };
  }, [docId]);

  const idx = pages ? pages.findIndex((p) => p.id === pageId) : -1;

  /* ---------- Medida del visor ---------- */

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect;
      if (r) setStage({ w: r.width, h: r.height });
    });
    ro.observe(el);
    setStage({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, [page === null || page === undefined ? null : page.id, notFound]);

  /* ---------- Carga de la página + ajuste de marca de agua ---------- */

  useEffect(() => {
    let alive = true;
    void getPage(pageId)
      .then((p) => {
        if (!alive) return;
        if (!p) {
          setNotFound(true);
          return;
        }
        setPage(p);
        setFilterId(p.filterId);
        setAdjustments({ ...p.adjustments });
        setRotation(p.rotation);
        setAnnotations(p.annotations.map((a) => ({ ...a })));
        setView({ z: 1, tx: 0, ty: 0 });
        setOcrPanelOpen(true);
        savedRef.current = {
          filterId: p.filterId,
          adjustmentsJson: JSON.stringify(p.adjustments),
          annotationsJson: JSON.stringify(p.annotations)
        };
      })
      .catch(() => {
        if (alive) setNotFound(true);
      });
    void getSetting<WatermarkSetting>('watermark', { enabled: false, text: '' }).then((w) => {
      if (!alive) return;
      setWm({ enabled: !!w?.enabled, text: typeof w?.text === 'string' ? w.text : '' });
    });
    return () => {
      alive = false;
    };
  }, [pageId]);

  /* ---------- Snapshot + autoguardado al salir ---------- */

  useEffect(() => {
    latestRef.current = { pageId, docId, filterId, adjustments, annotations };
  });

  useEffect(() => {
    return () => {
      const latest = latestRef.current;
      const saved = savedRef.current;
      if (!saved) return;
      const patch: Partial<DocPage> = {};
      const adjustmentsJson = JSON.stringify(latest.adjustments);
      if (latest.filterId !== saved.filterId || adjustmentsJson !== saved.adjustmentsJson) {
        patch.filterId = latest.filterId;
        patch.adjustments = latest.adjustments;
      }
      const annotationsJson = JSON.stringify(latest.annotations);
      if (annotationsJson !== saved.annotationsJson) {
        patch.annotations = latest.annotations;
      }
      if (Object.keys(patch).length > 0) {
        void updatePage(latest.pageId, patch).then(() => {
          useStore.getState().toast(t('page.saved'), 'success');
        });
      }
    };
  }, []);

  /* ---------- Render filtrado (debounce) SIEMPRE desde el blob original ---------- */

  useEffect(() => {
    const blob = page?.processedBlob;
    if (!blob) return;
    let cancelled = false;
    setApplying(true);
    const timer = window.setTimeout(() => {
      applyFilter({ blob, filterId, adjustments, maxWidth: DISPLAY_MAX_W })
        .then((res) => {
          if (cancelled) return;
          const url = URL.createObjectURL(res.blob);
          const prevUrl = imgUrlRef.current;
          imgUrlRef.current = url;
          setImgUrl(url);
          if (prevUrl) URL.revokeObjectURL(prevUrl);
          setApplying(false);
        })
        .catch((err) => {
          if (!cancelled) {
            useStore.getState().toast(`${t('common.error')}: ${errorMessage(err)}`, 'error');
            setApplying(false);
          }
        });
    }, RENDER_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [page?.processedBlob, filterId, adjustments]);

  useEffect(() => {
    return () => {
      if (imgUrlRef.current) URL.revokeObjectURL(imgUrlRef.current);
    };
  }, []);

  /* ---------- Persistencia de anotaciones (debounce) ---------- */

  useEffect(() => {
    if (!page) return;
    const json = JSON.stringify(annotations);
    const timer = window.setTimeout(() => {
      const saved = savedRef.current;
      if (saved && json === saved.annotationsJson) return;
      void updatePage(pageId, { annotations });
      if (savedRef.current) {
        savedRef.current = { ...savedRef.current, annotationsJson: json };
      }
    }, 400);
    return () => window.clearTimeout(timer);
  }, [annotations, pageId, page]);

  /* ---------- Vistas previas de firmas ---------- */

  useEffect(() => {
    let alive = true;
    const missing = Array.from(
      new Set(
        annotations
          .filter((a): a is Extract<Annotation, { type: 'signature' }> => a.type === 'signature')
          .filter((a) => !sigUrls[a.sigId])
          .map((a) => a.sigId)
      )
    );
    if (missing.length === 0) return;
    void Promise.all(
      missing.map(async (id) => {
        try {
          const sig = await db.signatures.get(id);
          return [id, sig ? URL.createObjectURL(sig.blob) : ''] as const;
        } catch {
          return [id, ''] as const;
        }
      })
    ).then((entries) => {
      if (!alive) {
        for (const [, url] of entries) if (url) URL.revokeObjectURL(url);
        return;
      }
      setSigUrls((prevUrls) => ({ ...prevUrls, ...Object.fromEntries(entries) }));
    });
    return () => {
      alive = false;
    };
  }, [annotations, sigUrls]);

  /* ---------- Acciones básicas ---------- */

  const setAdj = (k: keyof Adjustments, v: number): void => {
    setAdjustments((prevA) => ({ ...prevA, [k]: v }));
  };

  const resetAdjustments = (): void => {
    setAdjustments({ ...NEUTRAL_ADJUSTMENTS });
  };

  const rotate = (): void => {
    const next = (((rotation + 90) % 360) as Rotation);
    setRotation(next);
    void updatePage(pageId, { rotation: next });
  };

  const recrop = (): void => {
    void updatePage(pageId, { status: 'raw' });
    useStore.getState().startCropQueue([pageId]);
  };

  /** Persiste YA filtro/ajustes/anotaciones y sincroniza el snapshot de autoguardado. */
  const persistNow = (): void => {
    void updatePage(pageId, { filterId, adjustments, annotations });
    savedRef.current = {
      filterId,
      adjustmentsJson: JSON.stringify(adjustments),
      annotationsJson: JSON.stringify(annotations)
    };
    void touchDoc(docId);
  };

  const saveNow = (): void => {
    persistNow();
    toast(t('page.saved'), 'success');
  };

  const deleteSelected = (): void => {
    if (selectedIdx === null) return;
    setAnnotations((prevA) => {
      const next = prevA.filter((_, i) => i !== selectedIdx);
      void updatePage(pageId, { annotations: next });
      if (savedRef.current) savedRef.current = { ...savedRef.current, annotationsJson: JSON.stringify(next) };
      return next;
    });
    setSelectedIdx(null);
  };

  const onSigPick = (sig: Signature): void => {
    // Preview inmediato: así la firma nunca se ve en blanco al colocarla
    setSigUrls((prev) => (prev[sig.id] ? prev : { ...prev, [sig.id]: URL.createObjectURL(sig.blob) }));
    setAnnotations((prevA) => {
      const next: Annotation[] = [
        ...prevA,
        { type: 'signature', sigId: sig.id, x: 0.32, y: 0.68, w: 0.36, h: 0.14 }
      ];
      void updatePage(pageId, { annotations: next });
      if (savedRef.current) savedRef.current = { ...savedRef.current, annotationsJson: JSON.stringify(next) };
      setSelectedIdx(next.length - 1);
      return next;
    });
  };

  /* ---------- Marca de agua ---------- */

  const openWm = (): void => {
    setWmDraft(wm);
    setWmOpen(true);
  };

  const saveWm = (): void => {
    const next: WatermarkSetting = { enabled: wmDraft.enabled, text: wmDraft.text.trim() };
    void setSetting('watermark', next).then(() => {
      setWm(next);
      setWmOpen(false);
      toast(t('common.done'), 'success');
    });
  };

  const wmPayload = (): { text: string; opacity: number } | null =>
    wm.enabled && wm.text.trim() ? { text: wm.text.trim(), opacity: 0.15 } : null;

  /* ---------- OCR de esta página ---------- */

  const startOcr = async (): Promise<void> => {
    const blob = page?.processedBlob;
    if (!blob || ocrRunning) return;
    setOcrRunning(true);
    setOcrProgress({ status: '', progress: 0 });
    try {
      // Siempre desde el original procesado, con el filtro actual aplicado al vuelo
      const { blob: ocrBlob } = await applyFilter({ blob, filterId, adjustments, maxWidth: OCR_MAX_W });
      const res = await runOcr(ocrBlob, ocrLang, (p) => {
        setOcrProgress({ status: p.status, progress: p.progress });
      });
      await updatePage(pageId, {
        ocrText: res.text,
        ocrWords: res.words,
        ocrLang,
        ocrConfidence: res.confidence,
        filterId,
        adjustments
      });
      if (savedRef.current) {
        savedRef.current = {
          ...savedRef.current,
          filterId,
          adjustmentsJson: JSON.stringify(adjustments)
        };
      }
      setPage((prevPage) =>
        prevPage
          ? {
              ...prevPage,
              ocrText: res.text,
              ocrWords: res.words,
              ocrLang,
              ocrConfidence: res.confidence
            }
          : prevPage
      );
      setOcrPanelOpen(true);
      if (res.text.trim().length === 0) {
        toast('No se reconoció ningún texto: prueba el filtro B&N o mejora el enfoque.', 'error');
      } else {
        toast(t('page.ocrDone', { n: res.text.length }), 'success');
        window.setTimeout(() => {
          ocrSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 120);
      }
    } catch (err) {
      toast(`${t('common.error')}: ${errorMessage(err)}`, 'error');
    } finally {
      setOcrRunning(false);
    }
  };

  /* Limpieza local del texto OCR (une guiones, colapsa espacios): sin IA externa. */
  const runCleanLocal = (): void => {
    if (!page?.ocrText) return;
    const cleaned = page.ocrText
      .replace(/-\n([a-záéíóúüñ])/gi, '$1')
      .replace(/([^\n])\n(?=[^\n])/g, '$1 ')
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    setCleanResult(cleaned);
  };

  const downloadTxt = (): void => {
    if (!page?.ocrText) return;
    const blob = new Blob([page.ocrText], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ocr-${Date.now()}.txt`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  };

  const copyText = async (text: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      toast(t('common.copied'), 'success');
    } catch {
      toast(t('common.error'), 'error');
    }
  };

  /* ---------- Exportar esta página ---------- */

  const collectSignatureBlobs = async (): Promise<Record<string, Blob>> => {
    const out: Record<string, Blob> = {};
    for (const a of annotations) {
      if (a.type === 'signature' && !out[a.sigId]) {
        const s = await db.signatures.get(a.sigId);
        if (s) out[a.sigId] = s.blob;
      }
    }
    return out;
  };

  /** Render horneado de ESTA página: filtro desde original + rotación + anotaciones + marca de agua. */
  const renderThisPage = async (maxWidth: number, quality: number) => {
    const blob = page?.processedBlob;
    if (!blob) throw new Error('La página no tiene imagen procesada');
    const filtered = await applyFilter({ blob, filterId, adjustments, maxWidth });
    const signatureBlobs = await collectSignatureBlobs();
    return renderPage({
      blob: filtered.blob,
      rotation,
      annotations,
      signatureBlobs,
      watermark: wmPayload(),
      maxWidth,
      quality
    });
  };

  const exportPagePdf = async (): Promise<void> => {
    if (!page?.processedBlob || exporting) return;
    setExporting(true);
    try {
      persistNow();
      const res = await renderThisPage(2200, 0.9);
      const swap = rotation === 90 || rotation === 270;
      const expW = swap ? page.processedHeight : page.processedWidth;
      const expH = swap ? page.processedWidth : page.processedHeight;
      const input: PdfPageInput = {
        blob: res.blob,
        width: res.width > 0 ? res.width : expW,
        height: res.height > 0 ? res.height : expH,
        ocr:
          page.ocrWords.length > 0
            ? { words: rotateWordBoxes(page.ocrWords, rotation, page.processedWidth, page.processedHeight) }
            : null
      };
      const doc = await getDoc(docId);
      const title = doc?.title?.trim() || t('doc.untitled');
      const pdf = await assemblePdf({
        pages: [input],
        preset: 'auto',
        marginMm: 0,
        compression: 'balanced',
        title,
        textLayer: input.ocr !== null
      });
      const out = new Blob([pdf.bytes], { type: 'application/pdf' });
      await downloadBlob(out, `${fileNameSafe(title)}-pagina-${idx >= 0 ? idx + 1 : 1}.pdf`);
      setExportOpen(false);
      toast(t('export.done', { size: formatBytes(pdf.sizeBytes) }), 'success');
    } catch (err) {
      toast(`${t('common.error')}: ${errorMessage(err)}`, 'error');
    } finally {
      setExporting(false);
    }
  };

  const exportPageImage = async (): Promise<void> => {
    if (!page?.processedBlob || exporting) return;
    setExporting(true);
    try {
      persistNow();
      const res = await renderThisPage(2400, 0.92);
      const doc = await getDoc(docId);
      const title = doc?.title?.trim() || t('doc.untitled');
      await downloadBlob(res.blob, `${fileNameSafe(title)}-pagina-${idx >= 0 ? idx + 1 : 1}.jpg`);
      setExportOpen(false);
      toast(t('common.done'), 'success');
    } catch (err) {
      toast(`${t('common.error')}: ${errorMessage(err)}`, 'error');
    } finally {
      setExporting(false);
    }
  };

  const exportWholeDoc = (): void => {
    persistNow();
    setExportOpen(false);
    useStore.getState().navigate({ name: 'export', docId });
  };

  /* ---------- Gestos del visor: pinch-zoom, paneo, doble toque ---------- */

  const stagePos = (e: ReactPointerEvent<HTMLDivElement>): { x: number; y: number } | null => {
    const el = stageRef.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  /** Limita el paneo para que el papel no se salga demasiado del escenario. */
  const clampPan = (tx: number, ty: number, z: number): ViewState => {
    const { dw, dh } = geoRef.current;
    const mx = (dw * z - dw) / 2 + 80;
    const my = (dh * z - dh) / 2 + 80;
    return { z, tx: clamp(tx, -mx, mx), ty: clamp(ty, -my, my) };
  };

  /** Acerca/aleja manteniendo fijo el punto (en coords del escenario) indicado. */
  const zoomAt = (px: number, py: number, z1: number): void => {
    const { sw, sh, dw, dh } = geoRef.current;
    const cx = (sw - dw) / 2;
    const cy = (sh - dh) / 2;
    const v = viewRef.current;
    const z = clamp(z1, ZOOM_MIN, ZOOM_MAX);
    const lx = (px - cx - v.tx) / v.z;
    const ly = (py - cy - v.ty) / v.z;
    const next = clampPan(px - cx - lx * z, py - cy - ly * z, z);
    setView(z <= 1.02 ? { z: 1, tx: 0, ty: 0 } : next);
  };

  const onStageDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    // Los controles de zoom son botones aparte: no cuentan como gesto del visor
    if ((e.target as HTMLElement).closest('[data-zoomctl]')) return;
    const p = stagePos(e);
    if (!p) return;
    ptrsRef.current.set(e.pointerId, p);
    if (ptrsRef.current.size === 2) {
      // Segundo dedo: arranca el pinch y se corta la propagación para que
      // AnnotationLayer no inicie un dibujo/mover con el primer dedo
      const pts = [...ptrsRef.current.values()];
      const a = pts[0];
      const b = pts[1];
      const v = viewRef.current;
      pinchRef.current = {
        d0: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
        z0: v.z,
        mx0: (a.x + b.x) / 2,
        my0: (a.y + b.y) / 2,
        tx0: v.tx,
        ty0: v.ty
      };
      panRef.current = null;
      setPinching(true);
      lastTapRef.current = null;
      e.stopPropagation();
      return;
    }
    if (ptrsRef.current.size === 1) {
      const onAnnotation = (e.target as HTMLElement).closest('.cursor-move');
      if (!redactRef.current && viewRef.current.z > 1.02 && !onAnnotation) {
        // Un dedo con zoom: panea la página en vez de deseleccionar
        panRef.current = { id: e.pointerId, x0: p.x, y0: p.y, tx0: viewRef.current.tx, ty0: viewRef.current.ty };
        e.stopPropagation();
        return;
      }
      // Doble toque: acercar en el punto, o restablecer si ya hay zoom
      const now = performance.now();
      const last = lastTapRef.current;
      if (last && now - last.t < 320 && Math.hypot(p.x - last.x, p.y - last.y) < 28) {
        lastTapRef.current = null;
        if (viewRef.current.z > 1.02) setView({ z: 1, tx: 0, ty: 0 });
        else zoomAt(p.x, p.y, 2.4);
        e.stopPropagation();
      } else {
        lastTapRef.current = { t: now, x: p.x, y: p.y };
      }
    }
  };

  const onStageMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const p = stagePos(e);
    if (!p || !ptrsRef.current.has(e.pointerId)) return;
    ptrsRef.current.set(e.pointerId, p);
    const pinch = pinchRef.current;
    if (pinch && ptrsRef.current.size >= 2) {
      const pts = [...ptrsRef.current.values()];
      const a = pts[0];
      const b = pts[1];
      const d = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2;
      const { sw, sh, dw, dh } = geoRef.current;
      const cx = (sw - dw) / 2;
      const cy = (sh - dh) / 2;
      const z = clamp(pinch.z0 * (d / pinch.d0), ZOOM_MIN, ZOOM_MAX);
      // Punto del papel que quedó bajo el centro inicial del pinch
      const lx = (pinch.mx0 - cx - pinch.tx0) / pinch.z0;
      const ly = (pinch.my0 - cy - pinch.ty0) / pinch.z0;
      setView(clampPan(mx - cx - lx * z, my - cy - ly * z, z));
      e.stopPropagation();
      return;
    }
    const pan = panRef.current;
    if (pan && pan.id === e.pointerId) {
      const z = viewRef.current.z;
      setView(clampPan(pan.tx0 + (p.x - pan.x0), pan.ty0 + (p.y - pan.y0), z));
      e.stopPropagation();
    }
  };

  const onStageUp = (e: ReactPointerEvent<HTMLDivElement>): void => {
    ptrsRef.current.delete(e.pointerId);
    if (pinchRef.current && ptrsRef.current.size < 2) {
      pinchRef.current = null;
      setPinching(false);
      // Al soltar, si el zoom quedó en 1, se centra de nuevo
      if (viewRef.current.z <= 1.02) setView({ z: 1, tx: 0, ty: 0 });
    }
    if (panRef.current && panRef.current.id === e.pointerId) panRef.current = null;
  };

  /* ---------- Estados derivados de render ---------- */

  if (notFound) {
    return (
      <div className="flex min-h-dvh flex-col">
        <PageHeader docId={docId} pageId={pageId} pages={null} idx={-1} onMenu={() => undefined} />
        <main className="flex flex-1 items-center justify-center">
          <EmptyState text="Página no encontrada" />
        </main>
      </div>
    );
  }

  if (page === null) {
    return (
      <div className="flex min-h-dvh flex-col">
        <PageHeader docId={docId} pageId={pageId} pages={null} idx={-1} onMenu={() => undefined} />
        <main className="flex flex-1 items-center justify-center">
          <Spinner className="h-8 w-8" />
        </main>
      </div>
    );
  }

  const needCrop = page.status !== 'ready' || !page.processedBlob;
  const ocrText = page.ocrText ?? '';
  const hasEdits = filterId !== 'original' || adjustments.brightness !== 0 || adjustments.contrast !== 0 || adjustments.sharpen !== 0;
  const currentFilter = FILTERS.find((f) => f.id === filterId) ?? FILTERS[0];
  const pageLabel = pages && idx >= 0 ? `${idx + 1} / ${pages.length}` : '—';
  const pageTitle = pages && idx >= 0 ? t('page.pages', { n: idx + 1, total: pages.length }) : t('page.title');

  /* Geometría del visor */
  const swap = rotation === 90 || rotation === 270;
  const baseW = swap ? page.processedHeight || 1 : page.processedWidth || 1;
  const baseH = swap ? page.processedWidth || 1 : page.processedHeight || 1;
  const scale = stage.w > 0 && stage.h > 0 && baseW > 0 && baseH > 0 ? Math.min(stage.w / baseW, stage.h / baseH, 1) : 0;
  const dispW = Math.max(1, Math.round(baseW * scale));
  const dispH = Math.max(1, Math.round(baseH * scale));
  const unW = swap ? dispH : dispW;
  const unH = swap ? dispW : dispH;

  // Geometría disponible para los gestos (refs, para no recalcular en handlers)
  geoRef.current = { sw: stage.w, sh: stage.h, dw: dispW, dh: dispH };

  const words = page.ocrWords.length;
  const chars = ocrText.length;

  return (
    <div className="flex min-h-dvh flex-col select-none">
      <PageHeader docId={docId} pageId={pageId} pages={pages} idx={idx} onMenu={() => setMenuOpen(true)} />

      <main className="flex-1 pb-10">
        {needCrop ? (
          <div className="mx-3 mt-6 flex flex-col items-center gap-4 rounded-2xl bg-surface-raised p-8 text-center ring-1 ring-white/5">
            <SvgIcon d={ICONS.crop} className="h-12 w-12 text-amber-400" />
            <p className="text-sm text-zinc-400">{t('page.needCrop')}</p>
            <BigAction tone="amber" icon={ICONS.crop} label={t('page.recrop')} sub="Ajustar bordes" onClick={recrop} className="!min-h-[56px] w-auto px-6" />
          </div>
        ) : (
          <>
            {/* ---------- Visor con zoom/pinch ---------- */}
            <section className="relative flex flex-col items-center px-3 py-3">
              <div className="pointer-events-none absolute -top-8 h-40 w-64 rounded-full bg-accent/10 blur-3xl" />

              {/* Chips de estado */}
              <div className="z-10 mb-2 flex w-full items-center justify-between gap-2 px-0.5">
                <div className="flex items-center gap-1.5 rounded-full bg-obsidian-raised/90 px-3 py-1 shadow ring-1 ring-white/5 backdrop-blur">
                  {applying ? <Spinner className="h-3 w-3" /> : <span className="h-2 w-2 animate-pulse rounded-full bg-neon-green" />}
                  <span className="font-mono text-[10px] font-bold uppercase tracking-widest text-neon-green">
                    {applying ? 'Aplicando…' : t(currentFilter.labelKey)}
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  {wm.enabled && wm.text.trim() && (
                    <span className="rounded-full bg-indigo-500/20 px-3 py-1 font-mono text-[10px] font-bold uppercase tracking-widest text-indigo-300 shadow ring-1 ring-indigo-400/40">
                      Marca de agua
                    </span>
                  )}
                  {rotation !== 0 && (
                    <span className="rounded-full bg-obsidian-raised/90 px-3 py-1 font-mono text-[10px] font-bold uppercase tracking-widest text-neon-amber shadow ring-1 ring-white/5">
                      {rotation}°
                    </span>
                  )}
                  <span className="rounded-full bg-obsidian-raised/90 px-3 py-1 font-mono text-[10px] font-bold uppercase tracking-widest text-zinc-400 shadow ring-1 ring-white/5">
                    Pág {pageLabel}
                  </span>
                </div>
              </div>

              {/* Escenario táctil: pinch con 2 dedos, paneo con 1 dedo si hay zoom */}
              <div
                ref={stageRef}
                className="relative w-full overflow-hidden rounded-2xl bg-obsidian-raised/60 ring-1 ring-white/5"
                style={{ height: 'min(56dvh, 620px)', touchAction: 'none' }}
                onPointerDownCapture={onStageDown}
                onPointerMoveCapture={onStageMove}
                onPointerUpCapture={onStageUp}
                onPointerCancelCapture={onStageUp}
              >
                {scale > 0 && imgUrl ? (
                  <div
                    className="absolute"
                    style={{
                      left: (stage.w - dispW) / 2 + view.tx,
                      top: (stage.h - dispH) / 2 + view.ty,
                      width: dispW,
                      height: dispH,
                      transform: `scale(${view.z})`,
                      transformOrigin: '0 0',
                      willChange: 'transform'
                    }}
                  >
                    {/* Papel: documento sobre tarjeta blanca redondeada */}
                    <div className="relative h-full w-full overflow-hidden rounded-xl bg-white shadow-[0_24px_50px_-12px_rgba(0,0,0,0.9)] ring-1 ring-white/10">
                      <img
                        src={imgUrl}
                        alt={pageTitle}
                        draggable={false}
                        className="absolute select-none"
                        style={{
                          width: unW,
                          height: unH,
                          left: (dispW - unW) / 2,
                          top: (dispH - unH) / 2,
                          transform: `rotate(${rotation}deg)`
                        }}
                      />
                      {/* Vista previa local de la marca de agua (la real se hornea en renderPage al exportar) */}
                      {wm.enabled && wm.text.trim() && (
                        <div className="pointer-events-none absolute inset-0 z-[5] flex items-center justify-center overflow-hidden">
                          <span
                            className="whitespace-nowrap font-display font-extrabold uppercase tracking-widest text-black/[0.13]"
                            style={{ transform: 'rotate(-28deg)', fontSize: Math.max(16, dispW / 14) }}
                          >
                            {wm.text.trim()}
                          </span>
                        </div>
                      )}
                      {/* key: al arrancar/terminar un pinch se remonta para descartar gestos a medias */}
                      <AnnotationLayer
                        key={pinching ? 'pinch' : 'idle'}
                        annotations={annotations}
                        rotation={rotation}
                        selectedIdx={selectedIdx}
                        redactMode={redactMode}
                        sigUrls={sigUrls}
                        onSelect={setSelectedIdx}
                        onAdd={(a) => {
                          const next = [...annotations, a];
                          setAnnotations(next);
                          setSelectedIdx(next.length - 1);
                          setRedactMode(false);
                        }}
                        onPatch={(idx2, rect) => {
                          setAnnotations((prevA) =>
                            prevA.map((ann, j) => {
                              if (j !== idx2) return ann;
                              return ann.type === 'redact'
                                ? { type: 'redact', ...rect }
                                : { type: 'signature', sigId: ann.sigId, ...rect };
                            })
                          );
                        }}
                      />
                      {applying && (
                        <div className="absolute right-2 top-2 z-20 flex items-center gap-1.5 rounded-full bg-obsidian-raised/90 px-2.5 py-1 font-mono text-[10px] uppercase tracking-wider text-accent shadow backdrop-blur">
                          <Spinner className="h-3.5 w-3.5" />
                          {t('filter.applying')}
                        </div>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="flex h-full flex-col items-center justify-center gap-3 text-zinc-500">
                    <Spinner className="h-8 w-8" />
                  </div>
                )}

                {/* Controles de zoom grandes */}
                <div data-zoomctl className="absolute bottom-2 right-2 z-30 flex flex-col gap-1.5">
                  <ZoomBtn label="Acercar" onClick={() => zoomAt(stage.w / 2, stage.h / 2, viewRef.current.z * 1.4)}>
                    <SvgIcon d={ICONS.zoomIn} className="h-5 w-5" />
                  </ZoomBtn>
                  <ZoomBtn label="Alejar" onClick={() => zoomAt(stage.w / 2, stage.h / 2, viewRef.current.z / 1.4)}>
                    <SvgIcon d={ICONS.zoomOut} className="h-5 w-5" />
                  </ZoomBtn>
                  <ZoomBtn label="Ajustar a pantalla" onClick={() => setView({ z: 1, tx: 0, ty: 0 })}>
                    <SvgIcon d={ICONS.fit} className="h-5 w-5" />
                  </ZoomBtn>
                </div>

                {view.z > 1.02 && (
                  <div className="absolute left-2 top-2 z-30 rounded-full bg-obsidian-raised/90 px-2.5 py-1 font-mono text-[10px] font-bold uppercase tracking-widest text-accent shadow ring-1 ring-white/10 backdrop-blur">
                    {Math.round(view.z * 100)}%
                  </div>
                )}
              </div>
            </section>

            {/* ---------- Botonera grande y colorida ---------- */}
            <section className="mt-2 px-3">
              <div className="mb-2 flex items-center justify-between px-0.5">
                <span className="font-mono text-[10px] font-bold uppercase tracking-widest text-zinc-500">
                  Herramientas de edición
                </span>
                {hasEdits && (
                  <span className="rounded-full bg-violet-500/20 px-2.5 py-1 font-mono text-[10px] font-bold uppercase tracking-widest text-violet-300 ring-1 ring-violet-400/40">
                    Filtro activo
                  </span>
                )}
              </div>

              <div className="grid grid-cols-3 gap-2.5">
                <BigAction tone="amber" icon={ICONS.crop} label="Recortar" sub="Editar bordes" onClick={recrop} />
                <BigAction tone="pink" icon={ICONS.pen} label="Firmar" sub="Poner firma" onClick={() => setSigPickerOpen(true)} />
                <BigAction
                  tone="rose"
                  icon={ICONS.eraser}
                  label="Censurar"
                  sub={redactMode ? '¡Modo activo!' : 'Tachar datos'}
                  active={redactMode}
                  onClick={() => {
                    setRedactMode((m) => !m);
                    setSelectedIdx(null);
                  }}
                />
                <BigAction
                  tone="cyan"
                  icon={ICONS.scanner}
                  label="OCR"
                  sub={ocrRunning ? `${Math.round(ocrProgress.progress * 100)}%` : 'Esta página'}
                  disabled={ocrRunning}
                  onClick={() => void startOcr()}
                />
                <BigAction
                  tone="indigo"
                  icon={ICONS.drop}
                  label="Marca agua"
                  sub={wm.enabled && wm.text.trim() ? 'Activada' : 'Desactivada'}
                  active={wm.enabled && !!wm.text.trim()}
                  onClick={openWm}
                />
                <BigAction tone="orange" icon={ICONS.rotate} label="Rotar" sub={`${rotation}°`} onClick={rotate} />
              </div>

              <div className="mt-2.5 grid grid-cols-2 gap-2.5">
                <BigAction
                  tone="violet"
                  icon={ICONS.wand}
                  label="Filtros"
                  sub={hasEdits ? 'Activo' : t(currentFilter.labelKey)}
                  active={filtersOpen}
                  onClick={() => setFiltersOpen((o) => !o)}
                />
                <BigAction tone="emerald" icon={ICONS.pdf} label="Exportar" sub="Página / PDF" onClick={() => setExportOpen(true)} />
              </div>

              {/* Progreso del OCR a toda anchura */}
              {ocrRunning && (
                <div className="mt-2.5 rounded-2xl bg-obsidian-raised p-3 ring-1 ring-accent/30">
                  <div className="mb-1.5 flex items-center justify-between font-mono text-[11px] uppercase tracking-wider">
                    <span className="text-accent">{t('page.ocrProgress')}</span>
                    <span className="tabular-nums text-[#dde2f5]">{Math.round(ocrProgress.progress * 100)}%</span>
                  </div>
                  <div className="h-2.5 overflow-hidden rounded-full bg-zinc-800">
                    <div className="h-full rounded-full bg-accent shadow-neon transition-all" style={{ width: `${Math.max(3, Math.round(ocrProgress.progress * 100))}%` }} />
                  </div>
                  {ocrProgress.status && <p className="mt-1.5 truncate font-mono text-[10px] text-zinc-500">{ocrProgress.status}</p>}
                </div>
              )}

              {/* Panel desplegable de Filtros (desde el original vía filtersClient) */}
              {filtersOpen && (
                <section className="mt-2.5 rounded-2xl bg-surface-raised p-3 shadow-xl ring-1 ring-violet-400/20">
                  <div className="mb-2 flex items-center justify-between">
                    <h2 className="font-display text-sm font-bold text-[#dde2f5]">{t('filter.title')}</h2>
                    <div className="flex items-center gap-1">
                      <Button variant="ghost" className="h-10" onClick={resetAdjustments}>
                        {t('crop.reset')}
                      </Button>
                      <Button variant="soft" className="h-10" onClick={saveNow}>
                        {t('page.save')}
                      </Button>
                    </div>
                  </div>
                  <div className="flex gap-2 overflow-x-auto pb-1">
                    {FILTERS.map((f) => (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => setFilterId(f.id)}
                        className={`min-h-[44px] shrink-0 rounded-full px-4 text-sm font-bold transition-all active:scale-95 ${
                          filterId === f.id
                            ? 'bg-violet-500 text-white shadow-[0_0_14px_rgba(139,92,246,0.6)] ring-2 ring-white/40'
                            : 'bg-zinc-800 text-zinc-300 ring-1 ring-white/10 hover:bg-zinc-700'
                        }`}
                      >
                        {t(f.labelKey)}
                      </button>
                    ))}
                  </div>
                  <div className="mt-2">
                    <Slider label={t('filter.brightness')} min={-100} max={100} value={adjustments.brightness} onChange={(v) => setAdj('brightness', v)} />
                  </div>
                  <div className="mt-2">
                    <Slider label={t('filter.contrast')} min={-100} max={100} value={adjustments.contrast} onChange={(v) => setAdj('contrast', v)} />
                  </div>
                  <div className="mt-2">
                    <Slider label={t('filter.sharpen')} min={0} max={100} value={adjustments.sharpen} onChange={(v) => setAdj('sharpen', v)} />
                  </div>
                </section>
              )}

              {/* Censurado activo / selección */}
              {redactMode && (
                <p className="mt-2.5 rounded-2xl bg-rose-500/15 px-4 py-3 text-center font-mono text-[11px] font-bold uppercase tracking-wider text-rose-300 ring-1 ring-rose-400/40">
                  {t('annotate.redactHint')}
                </p>
              )}
              {selectedIdx !== null && !redactMode && (
                <button
                  type="button"
                  onClick={deleteSelected}
                  className="mt-2.5 flex h-14 w-full items-center justify-center gap-2 rounded-2xl bg-gradient-to-br from-rose-500 to-red-700 text-base font-extrabold text-white shadow-[0_10px_24px_-8px_rgba(244,63,94,0.65)] ring-1 ring-white/25 transition-all active:scale-[0.97]"
                >
                  <SvgIcon d={ICONS.x} className="h-5 w-5" />
                  {t('common.delete')}
                </button>
              )}
            </section>

            {/* ---------- Texto reconocido ---------- */}
            <section ref={ocrSectionRef} className="mx-3 mt-4 overflow-hidden rounded-2xl bg-surface-raised shadow-xl ring-1 ring-white/5">
              <button type="button" className="flex w-full items-start justify-between gap-2 p-4 pb-3 text-left" onClick={() => setOcrPanelOpen((o) => !o)}>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className={`h-2.5 w-2.5 rounded-full ${ocrText ? 'bg-neon-green shadow-[0_0_8px_rgba(125,255,162,0.7)]' : 'bg-zinc-600'}`} />
                    <h2 className="font-display text-[15px] font-bold text-[#dde2f5]">Texto reconocido</h2>
                  </div>
                  <p className="mt-1 flex items-center gap-1 font-mono text-[11px] text-neon-green">
                    <SvgIcon d={ICONS.shield} className="h-3.5 w-3.5" />
                    OCR local · Tesseract
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <span className="flex items-center gap-1 rounded-full bg-obsidian-raised px-2.5 py-1 text-zinc-400 ring-1 ring-white/5">
                    <SvgIcon d={ICONS.wifiOff} className="h-3.5 w-3.5 text-neon-green" />
                    <span className="font-mono text-[10px] font-bold uppercase tracking-wider">Sin nube</span>
                  </span>
                  <SvgIcon d={ICONS.chevDown} className={`h-4 w-4 text-zinc-500 transition-transform ${ocrPanelOpen ? 'rotate-180' : ''}`} />
                </div>
              </button>

              {ocrPanelOpen && (
                <div className="flex flex-col gap-3 px-4 pb-4">
                  {/* Idioma + precisión */}
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center rounded-xl bg-obsidian-raised p-1 ring-1 ring-white/5">
                      <LangPill label="ES" active={ocrLang === 'spa'} onClick={() => setOcrLang('spa')} />
                      <LangPill label="EN" active={ocrLang === 'eng'} onClick={() => setOcrLang('eng')} />
                      <LangPill label="ES+EN" active={ocrLang === 'spa+eng'} onClick={() => setOcrLang('spa+eng')} />
                    </div>
                    {ocrText && page.ocrConfidence > 0 && (
                      <div className="flex items-center gap-1.5 font-mono text-xs text-zinc-400">
                        <SvgIcon d={ICONS.checkCircle} className="h-4 w-4 text-neon-green" />
                        <span>
                          Precisión: <strong className="text-[#dde2f5]">{Math.round(page.ocrConfidence)}%</strong>
                        </span>
                      </div>
                    )}
                  </div>

                  {ocrRunning ? (
                    <div className="rounded-xl bg-obsidian-raised p-3 ring-1 ring-white/5">
                      <div className="mb-1.5 flex items-center justify-between font-mono text-[11px] uppercase tracking-wider">
                        <span className="text-accent">{t('page.ocrProgress')}</span>
                        <span className="tabular-nums text-[#dde2f5]">{Math.round(ocrProgress.progress * 100)}%</span>
                      </div>
                      <div className="h-2 overflow-hidden rounded-full bg-zinc-800">
                        <div className="h-full rounded-full bg-accent shadow-neon transition-all" style={{ width: `${Math.max(3, Math.round(ocrProgress.progress * 100))}%` }} />
                      </div>
                      {ocrProgress.status && <p className="mt-1.5 truncate font-mono text-[10px] text-zinc-500">{ocrProgress.status}</p>}
                    </div>
                  ) : ocrText ? (
                    <>
                      <div className="rounded-xl bg-obsidian-raised p-3 shadow-inner ring-1 ring-white/5">
                        <div className="mb-1.5 flex items-center justify-between font-mono text-[10px]">
                          <span className="font-bold uppercase tracking-widest text-accent">Texto extraído</span>
                          <span className="text-zinc-500">
                            {words} {words === 1 ? 'palabra' : 'palabras'} · {chars} caracteres
                          </span>
                        </div>
                        <pre className="max-h-48 select-text overflow-auto whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-[#dde2f5]">
                          {ocrText}
                        </pre>
                      </div>

                      <div className="flex items-center gap-2">
                        <Button variant="soft" className="h-[52px] flex-1 font-bold text-accent" onClick={runCleanLocal}>
                          <SvgIcon d={ICONS.broom} className="h-5 w-5" />
                          Limpiar
                        </Button>
                        <Button variant="soft" className="h-[52px] flex-1 font-bold text-neon-green" onClick={downloadTxt}>
                          <SvgIcon d={ICONS.download} className="h-5 w-5" />
                          .txt
                        </Button>
                        <Button
                          className="h-[52px] flex-[1.4] bg-accent font-extrabold text-[#003543] shadow-neon hover:brightness-110"
                          onClick={() => void copyText(ocrText)}
                        >
                          <SvgIcon d={ICONS.copy} className="h-5 w-5" />
                          Copiar todo
                        </Button>
                      </div>
                    </>
                  ) : (
                    <div className="flex flex-col items-center gap-3 rounded-xl bg-obsidian-raised p-4 text-center ring-1 ring-white/5">
                      <p className="text-sm text-zinc-400">{t('page.ocrEmpty')}</p>
                      <BigAction
                        tone="cyan"
                        icon={ICONS.scanner}
                        label="Extraer texto (OCR) ahora"
                        sub="Tesseract local"
                        onClick={() => void startOcr()}
                      />
                    </div>
                  )}

                  {/* Privacidad honesta: la app es 100% client-side */}
                  <p className="flex items-center justify-center gap-1.5 pt-0.5 text-center opacity-75">
                    <SvgIcon d={ICONS.checkCircle} className="h-3.5 w-3.5 shrink-0 text-neon-green" />
                    <span className="font-mono text-[10px] text-zinc-500">Sin servidores ni analítica: todo se procesa en tu dispositivo.</span>
                  </p>
                </div>
              )}
            </section>
          </>
        )}
      </main>

      {/* ---------- Menú de opciones (header ⋮) ---------- */}
      <Modal open={menuOpen} onClose={() => setMenuOpen(false)} title={t('common.options')}>
        <div className="flex flex-col gap-2.5">
          <BigAction tone="emerald" icon={ICONS.save} label={t('page.save')} sub="Guardar cambios" onClick={() => { setMenuOpen(false); saveNow(); }} />
          <BigAction tone="amber" icon={ICONS.crop} label={t('page.recrop')} sub="Ajustar bordes" onClick={() => { setMenuOpen(false); recrop(); }} />
          <BigAction tone="orange" icon={ICONS.rotate} label="Rotar 90°" sub={`Actual: ${rotation}°`} onClick={() => { setMenuOpen(false); rotate(); }} />
          <BigAction tone="indigo" icon={ICONS.drop} label="Marca de agua" sub={wm.enabled && wm.text.trim() ? wm.text.trim() : 'Configurar'} onClick={() => { setMenuOpen(false); openWm(); }} />
        </div>
      </Modal>

      {/* ---------- Menú de exportar ---------- */}
      <Modal open={exportOpen} onClose={() => setExportOpen(false)} title="Exportar">
        <div className="flex flex-col gap-2.5">
          {exporting && (
            <p className="flex items-center justify-center gap-2 rounded-xl bg-obsidian-raised px-3 py-2.5 font-mono text-xs uppercase tracking-wider text-accent ring-1 ring-white/5">
              <Spinner className="h-4 w-4" />
              {t('export.preparing')}
            </p>
          )}
          <BigAction tone="emerald" icon={ICONS.pdf} label="Esta página como PDF" sub="Con anotaciones, marca y OCR" disabled={exporting} onClick={() => void exportPagePdf()} />
          <BigAction tone="cyan" icon={ICONS.image} label="Esta página como imagen" sub="JPG horneado" disabled={exporting} onClick={() => void exportPageImage()} />
          <BigAction tone="violet" icon={ICONS.pdf} label="Documento completo" sub={`Todas las páginas (${pages?.length ?? 0})`} disabled={exporting} onClick={exportWholeDoc} />
        </div>
      </Modal>

      {/* ---------- Editor de marca de agua ---------- */}
      <Modal open={wmOpen} onClose={() => setWmOpen(false)} title="Marca de agua">
        <div className="flex flex-col gap-4">
          <button
            type="button"
            role="switch"
            aria-checked={wmDraft.enabled}
            onClick={() => setWmDraft((d) => ({ ...d, enabled: !d.enabled }))}
            className={`flex h-14 w-full items-center justify-between rounded-2xl px-4 font-extrabold text-white ring-1 ring-white/25 transition-all active:scale-[0.98] ${
              wmDraft.enabled
                ? 'bg-gradient-to-br from-indigo-500 to-violet-800 shadow-[0_10px_24px_-8px_rgba(129,140,248,0.65)]'
                : 'bg-zinc-800 text-zinc-300'
            }`}
          >
            <span className="flex items-center gap-2">
              <SvgIcon d={ICONS.drop} className="h-6 w-6" />
              {wmDraft.enabled ? 'Marca de agua ACTIVADA' : 'Marca de agua desactivada'}
            </span>
            <span className={`relative inline-flex h-8 w-14 shrink-0 items-center rounded-full transition-colors ${wmDraft.enabled ? 'bg-white/30' : 'bg-zinc-700'}`}>
              <span className={`inline-block h-6 w-6 transform rounded-full bg-white shadow transition-transform ${wmDraft.enabled ? 'translate-x-7' : 'translate-x-1'}`} />
            </span>
          </button>
          <label className="block">
            <span className="mb-1.5 block font-mono text-[10px] font-bold uppercase tracking-widest text-zinc-500">Texto de la marca</span>
            <input
              type="text"
              value={wmDraft.text}
              onChange={(e) => setWmDraft((d) => ({ ...d, text: e.target.value }))}
              placeholder="Ej.: CONFIDENCIAL"
              maxLength={60}
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              className="h-12 w-full rounded-xl border border-zinc-700 bg-zinc-900 px-3 text-sm text-zinc-100 outline-none focus:border-indigo-400"
            />
          </label>
          <p className="text-xs leading-relaxed text-zinc-500">
            Se dibuja en diagonal al exportar la página (no modifica la imagen guardada) y se aplica a todo el documento desde la pantalla Exportar.
          </p>
          <BigAction tone="indigo" icon={ICONS.save} label="Guardar marca de agua" sub="Solo en este dispositivo" onClick={saveWm} />
        </div>
      </Modal>

      {/* Resultado de limpieza local */}
      <Modal open={cleanResult !== null} onClose={() => setCleanResult(null)} title="Texto limpiado" wide>
        {cleanResult !== null && (
          <>
            <pre className="max-h-[50dvh] select-text overflow-auto whitespace-pre-wrap break-words rounded-xl bg-obsidian-raised p-3 font-mono text-xs leading-relaxed text-[#dde2f5] ring-1 ring-white/5">
              {cleanResult || '—'}
            </pre>
            <div className="mt-3 flex gap-2">
              <Button className="h-12 flex-1" onClick={() => void copyText(cleanResult)}>
                {t('common.copy')}
              </Button>
              <Button variant="ghost" className="h-12 flex-1" onClick={() => setCleanResult(null)}>
                {t('common.close')}
              </Button>
            </div>
          </>
        )}
      </Modal>

      {/* Selector de firma */}
      <SignaturePicker open={sigPickerOpen} onClose={() => setSigPickerOpen(false)} onPick={onSigPick} />
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Header fijo: botón atrás GRANDE + título + nav en píldora + menú    */
/* ------------------------------------------------------------------ */

function PageHeader({
  docId,
  pageId,
  pages,
  idx,
  onMenu
}: {
  docId: string;
  pageId: string;
  pages: DocPage[] | null;
  idx: number;
  onMenu: () => void;
}) {
  const prev = idx > 0 && pages ? pages[idx - 1] : undefined;
  const next = pages && idx >= 0 && idx < pages.length - 1 ? pages[idx + 1] : undefined;
  const label = pages && idx >= 0 ? `${idx + 1} / ${pages.length}` : '—';
  const title = pages && idx >= 0 ? t('page.pages', { n: idx + 1, total: pages.length }) : t('page.title');

  const go = (target?: DocPage): void => {
    if (target) useStore.getState().navigate({ name: 'page', docId, pageId: target.id });
  };

  return (
    <header className="sticky top-0 z-30 bg-surface/95 shadow-[0_1px_8px_rgba(0,0,0,0.4)] backdrop-blur-xl pt-safe">
      <div className="flex h-[72px] items-center justify-between gap-1 px-2">
        <div className="flex min-w-0 items-center gap-2">
          {/* Botón ATRÁS grande y colorido */}
          <button
            type="button"
            aria-label={t('common.back')}
            onClick={() => useStore.getState().back()}
            className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-gradient-to-br from-cyan-400 to-blue-700 text-white shadow-[0_8px_20px_-6px_rgba(34,211,238,0.7)] ring-1 ring-white/25 transition-all active:scale-90"
          >
            <SvgIcon d={ICONS.back} className="h-6 w-6" />
          </button>
          <div className="min-w-0 leading-tight">
            <p className="truncate font-display text-sm font-bold text-accent">{title}</p>
            <p className="font-mono text-[10px] uppercase tracking-widest text-zinc-500">Editor local</p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {/* Nav de página en píldora */}
          <div className="flex items-center rounded-2xl bg-obsidian-raised p-1 shadow-inner ring-1 ring-white/10">
            <button
              type="button"
              aria-label={t('page.prev')}
              disabled={!prev}
              onClick={() => go(prev)}
              className="flex h-11 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-violet-500 to-purple-700 text-white shadow transition-all active:scale-90 disabled:from-zinc-700 disabled:to-zinc-800 disabled:opacity-40"
            >
              <SvgIcon d={ICONS.chevL} className="h-5 w-5" />
            </button>
            <span className="px-1 font-mono text-xs font-bold tabular-nums text-[#dde2f5]">{label}</span>
            <button
              type="button"
              aria-label={t('page.next')}
              disabled={!next}
              onClick={() => go(next)}
              className="flex h-11 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-violet-500 to-purple-700 text-white shadow transition-all active:scale-90 disabled:from-zinc-700 disabled:to-zinc-800 disabled:opacity-40"
            >
              <SvgIcon d={ICONS.chevR} className="h-5 w-5" />
            </button>
          </div>

          <button
            type="button"
            aria-label={t('common.options')}
            onClick={onMenu}
            className="flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-zinc-600 to-zinc-800 text-white shadow ring-1 ring-white/15 transition-all active:scale-90"
          >
            <SvgIcon d={ICONS.more} className="h-6 w-6" fill />
          </button>
        </div>
      </div>
    </header>
  );
}
