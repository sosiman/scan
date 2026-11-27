/*
 * Contratos compartidos de toda la aplicación.
 * Todos los workers, clientes y componentes importan de aquí.
 * No cambiar nombres de campos sin actualizar los consumidores.
 */

/* ---------- Geometría ---------- */

export interface Pt {
  x: number;
  y: number;
}

/** Cuatro esquinas en píxeles de la imagen ORIGINAL, orden TL, TR, BR, BL. */
export type Corners = [Pt, Pt, Pt, Pt];

export type Rotation = 0 | 90 | 180 | 270;

/* ---------- Filtros ---------- */


export interface FilterDef {
  id: FilterId;
  labelKey: string;
}

export type FilterId = 'original' | 'color' | 'bw' | 'gray';

export const FILTERS: FilterDef[] = [
  { id: 'color', labelKey: 'filter.color' },
  { id: 'original', labelKey: 'filter.original' },
  { id: 'bw', labelKey: 'filter.bw' },
  { id: 'gray', labelKey: 'filter.gray' }
];

export interface Adjustments {
  /** -100..100 (0 = neutro) */
  brightness: number;
  /** -100..100 (0 = neutro) */
  contrast: number;
  /** 0..100 (0 = sin enfoque) */
  sharpen: number;
}

export const NEUTRAL_ADJUSTMENTS: Adjustments = { brightness: 0, contrast: 0, sharpen: 0 };

/* ---------- Anotaciones ---------- */

/**
 * Coordenadas NORMALIZADAS (0..1) relativas a la imagen procesada (sin rotación aplicada).
 * x,y = esquina superior izquierda; w,h = tamaño.
 */
export type Annotation =
  | { type: 'signature'; sigId: string; x: number; y: number; w: number; h: number }
  | { type: 'redact'; x: number; y: number; w: number; h: number };

export interface WordBox {
  text: string;
  /** píxeles de la imagen procesada (sin rotación), origen arriba-izquierda */
  x: number;
  y: number;
  w: number;
  h: number;
}

/* ---------- Modelo de datos (Dexie) ---------- */

export interface Folder {
  id: string;
  name: string;
  createdAt: number;
  color?: string;
}

export interface Doc {
  id: string;
  title: string;
  folderId: string | null;
  tags: string[];
  createdAt: number;
  updatedAt: number;
  /** página usada como portada (o null → primera página) */
  coverPageId: string | null;
  pageCount: number;
}

export type PageStatus = 'raw' | 'ready';

export interface DocPage {
  id: string;
  docId: string;
  index: number;
  status: PageStatus;
  createdAt: number;

  /** captura original sin pérdida, para re-editar sin re-escanear */
  originalBlob: Blob;
  originalWidth: number;
  originalHeight: number;

  corners: Corners | null;

  /** imagen recortada (post warpPerspective), SIN filtro aplicado y SIN rotación */
  processedBlob: Blob | null;
  processedWidth: number;
  processedHeight: number;

  filterId: FilterId;
  adjustments: Adjustments;
  rotation: Rotation;
  annotations: Annotation[];

  ocrText: string;
  ocrWords: WordBox[];
  ocrLang: string | null;
  ocrConfidence: number;

  thumbBlob: Blob | null;
}

export interface Signature {
  id: string;
  blob: Blob;
  createdAt: number;
}

export interface SettingKV {
  key: string;
  value: unknown;
}

/* ---------- Protocolo RPC de workers ---------- */

export interface RpcRequest {
  id: number;
  method: string;
  payload: unknown;
}

export type RpcResponse = { id: number; ok: true; result: unknown } | { id: number; ok: false; error: string };

/* --- worker de detección/perspectiva --- */

export interface DetectCornersReq {
  blob: Blob;
}

export interface DetectCornersRes {
  /** null si no se detecta un documento con confianza */
  corners: Corners | null;
  confidence?: number;
}

export interface WarpReq {
  blob: Blob;
  corners: Corners;
  /** límite del lado mayor de la salida (mantener aspecto real) */
  maxWidth?: number;
}

export interface WarpRes {
  blob: Blob;
  width: number;
  height: number;
}

/* --- worker de filtros/rendeo --- */

export interface ApplyFilterReq {
  blob: Blob;
  filterId: FilterId;
  adjustments?: Adjustments;
  maxWidth?: number;
}

export interface ApplyFilterRes {
  blob: Blob;
  width: number;
  height: number;
}

export interface RenderPageReq {
  /** imagen procesada (sin rotación) */
  blob: Blob;
  rotation: Rotation;
  annotations: Annotation[];
  /** sigId → PNG transparente */
  signatureBlobs: Record<string, Blob>;
  watermark?: { text: string; opacity?: number } | null;
  maxWidth?: number;
  quality?: number;
}

export interface RenderPageRes {
  blob: Blob;
  width: number;
  height: number;
}

export interface ThumbReq {
  blob: Blob;
  maxDim?: number;
  quality?: number;
}

export interface ThumbRes {
  blob: Blob;
  width: number;
  height: number;
}

/* --- worker de PDF --- */

export type PageSizePreset = 'auto' | 'a4' | 'letter';
export type CompressionLevel = 'high' | 'balanced' | 'light';

export interface PdfPageInput {
  /** JPEG final ya rotado y con anotaciones horneadas */
  blob: Blob;
  width: number;
  height: number;
  ocr?: { words: WordBox[] } | null;
}

export interface AssemblePdfReq {
  pages: PdfPageInput[];
  preset: PageSizePreset;
  /** 0 = sin márgenes */
  marginMm: number;
  compression: CompressionLevel;
  title: string;
  /** capa de texto invisible (PDF buscable) */
  textLayer: boolean;
}

export interface AssemblePdfRes {
  bytes: ArrayBuffer;
  sizeBytes: number;
  pageCount: number;
}

/* --- OCR (cliente main-thread sobre tesseract.js) --- */

export interface OcrResult {
  text: string;
  words: WordBox[];
  confidence: number;
}

export type OcrLang = 'spa' | 'eng' | 'spa+eng';

/* ---------- Navegación ---------- */

export type Screen =
  | { name: 'library' }
  | { name: 'camera'; docId?: string }
  | { name: 'crop' }
  | { name: 'doc'; docId: string }
  | { name: 'page'; docId: string; pageId: string }
  | { name: 'export'; docId: string }
  | { name: 'settings' };

export type Lang = 'es' | 'en';

/* ---------- Utilidades ---------- */

export function uid(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
