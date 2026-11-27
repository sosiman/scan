/* Backup portátil de TODA la biblioteca en un único .zip (fflate):
 * carpetas, documentos, páginas (original + procesada + miniatura + texto/words
 * OCR + anotaciones + filtro/ajustes/rotación), firmas y ajustes de la app.
 *
 * Layout del ZIP:
 *   manifest.json           → metadatos (v2: incluye stats y, por página, las rutas
 *                             exactas de sus blobs en `files`)
 *   pages/{id}/original.*   → imagen original sin pérdida
 *   pages/{id}/processed.*  → imagen recortada (si existe)
 *   pages/{id}/thumb.jpg    → miniatura (si existe)
 *   signatures/{id}.png     → firmas guardadas
 *
 * La compresión/descompresión async de fflate corre en su worker interno (el hilo
 * principal solo coordina y reporta progreso); si el entorno no permite workers se
 * cae al modo síncrono como fallback.
 *
 * Firmas públicas (las usan SettingsScreen y Library; el parámetro de progreso es
 * OPCIONAL, las llamadas sin él siguen funcionando igual):
 *   exportBackup(onProgress?)            → Promise<Blob> (el ZIP)
 *   importBackup(file, onProgress?)      → Promise<ImportBackupResult>
 */
import { strToU8, unzip, unzipSync, zip, zipSync } from 'fflate';
import { db, setSetting } from './db';
import type { Doc, DocPage, Folder, SettingKV, Signature } from '../types';
import { uid } from '../types';

/** Versión del formato de backup que esta app ESCRIBE. */
export const BACKUP_VERSION = 2;
/** Versiones de manifest que sabemos LEER (compatibilidad hacia atrás). */
const SUPPORTED_BACKUP_VERSIONS: readonly number[] = [1, BACKUP_VERSION];

/* ---------- Progreso ---------- */

export type BackupPhase =
  | 'reading' // leyendo registros de Dexie / bytes del archivo de entrada
  | 'packing' // copiando blobs al paquete ZIP (export)
  | 'compressing' // comprimiendo el ZIP (export)
  | 'decompressing' // descomprimiendo el ZIP (import)
  | 'validating' // validación de versión y estructura del manifest (import)
  | 'restoring'; // reconstruyendo blobs y escribiendo en Dexie (import)

export interface BackupProgress {
  phase: BackupPhase;
  /** elemento actual dentro de la fase */
  current: number;
  /** total de elementos de la fase */
  total: number;
  /** progreso global 0..1 (ponderado por fases) */
  fraction: number;
  /** texto en español para mostrar en la UI */
  label: string;
}

export type BackupProgressFn = (p: BackupProgress) => void;

/* ---------- Resultado de importación ---------- */

export interface ImportBackupResult {
  docs: number;
  pages: number;
  signatures: number;
  /** ids de páginas del manifest cuyo blob original no venía en el ZIP
   *  (se omiten en vez de perderse en silencio) */
  skippedPages: string[];
}

/* ---------- Formato del manifest ---------- */

/** Rutas exactas dentro del ZIP de los blobs de una página (formato v2). */
interface PageFiles {
  original: string;
  processed: string | null;
  thumb: string | null;
}

/** Metadatos de página guardados en el manifest (los blobs van como archivos aparte). */
type PageMeta = Omit<DocPage, 'originalBlob' | 'processedBlob' | 'thumbBlob'> & {
  /** v2: rutas exactas de los blobs; en v1 no existe y se infieren por extensión */
  files?: PageFiles;
};

interface BackupManifest {
  app: 'escanpro';
  version: number;
  exportedAt: number;
  stats?: {
    folders: number;
    docs: number;
    pages: number;
    signatures: number;
    settings: number;
    inputBytes: number;
  };
  folders: Folder[];
  docs: Doc[];
  pages: PageMeta[];
  signatures: Omit<Signature, 'blob'>[];
  settings: SettingKV[];
}

/* ---------- Utilidades internas ---------- */

/** Uint8Array → ArrayBuffer puro (compat BlobPart estricto). */
function toPart(u: Uint8Array): ArrayBuffer {
  return u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;
}

function extForMime(mime: string): string {
  if (mime.includes('png')) return 'png';
  if (mime.includes('webp')) return 'webp';
  return 'jpg';
}

function mimeForPath(path: string): string {
  if (path.endsWith('.png')) return 'image/png';
  if (path.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
}

/** Reporter de progreso ponderado por fases; un callback roto nunca rompe el backup. */
function makeReporter(fn?: BackupProgressFn): (phase: BackupPhase, current: number, total: number, base: number, span: number, label: string) => void {
  return (phase, current, total, base, span, label) => {
    if (!fn) return;
    const t = total > 0 ? total : 1;
    const fraction = Math.min(1, Math.max(0, base + span * (Math.min(current, t) / t)));
    try {
      fn({ phase, current, total, fraction, label });
    } catch {
      /* el consumidor no debe poder romper la exportación/importación */
    }
  };
}

/** map con concurrencia limitada (para leer blobs por lotes sin saturar memoria). */
async function mapPool<T, R>(items: T[], size: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(size, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

/** Compresión async (worker interno de fflate) con fallback síncrono. */
function zipBytes(files: Record<string, Uint8Array>): Promise<Uint8Array> {
  return new Promise<Uint8Array>((resolve, reject) => {
    try {
      zip(files, { level: 6 }, (err, data) => (err ? reject(err) : resolve(data)));
    } catch (e) {
      reject(e as Error);
    }
  }).catch((e) => {
    // sin soporte de workers (CSP estricto, etc.) → modo síncrono
    try {
      return zipSync(files, { level: 6 });
    } catch {
      throw e;
    }
  });
}

/** Descompresión async con fallback síncrono; distingue "zip corrupto" de "sin workers". */
async function unzipBytes(buf: Uint8Array): Promise<Record<string, Uint8Array>> {
  try {
    return await new Promise<Record<string, Uint8Array>>((resolve, reject) => {
      unzip(buf, (err, data) => (err ? reject(err) : resolve(data)));
    });
  } catch (asyncErr) {
    try {
      return unzipSync(buf);
    } catch {
      throw new Error('ZIP inválido o corrupto');
    }
  }
}

/** Validación de versión y estructura mínima del manifest. Lanza Error en español. */
function validateManifest(m: unknown): asserts m is BackupManifest {
  if (!m || typeof m !== 'object') throw new Error('Manifest vacío o ilegible');
  const man = m as Partial<BackupManifest>;
  if (man.app !== 'escanpro') throw new Error('No es un backup de EscanPro');
  const v = man.version;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) {
    throw new Error('El backup no declara una versión de formato válida');
  }
  if (v > BACKUP_VERSION) {
    throw new Error(
      `Este backup usa el formato v${v}, más reciente que el soportado (v${BACKUP_VERSION}). Actualiza EscanPro para abrirlo.`
    );
  }
  if (!SUPPORTED_BACKUP_VERSIONS.includes(v)) {
    throw new Error(`Versión de backup no soportada: v${v}`);
  }
  for (const key of ['folders', 'docs', 'pages', 'signatures', 'settings'] as const) {
    const arr = man[key];
    if (arr !== undefined && !Array.isArray(arr)) {
      throw new Error(`manifest.${key} debe ser una lista`);
    }
  }
  for (const p of man.pages ?? []) {
    if (!p || typeof p.id !== 'string' || typeof p.docId !== 'string') {
      throw new Error('El manifest contiene una página sin id/docId');
    }
  }
}

/* ---------- Export ---------- */

export async function exportBackup(onProgress?: BackupProgressFn): Promise<Blob> {
  const report = makeReporter(onProgress);

  // 1) Leer todas las tablas de Dexie (progreso 0..0.05)
  report('reading', 0, 1, 0, 0.05, 'Leyendo la biblioteca…');
  const [folders, docs, pages, signatures, settings] = await Promise.all([
    db.folders.toArray(),
    db.docs.toArray(),
    db.pages.toArray(),
    db.signatures.toArray(),
    db.settings.toArray()
  ]);
  report('reading', 1, 1, 0, 0.05, `${docs.length} documentos, ${pages.length} páginas`);

  const files: Record<string, Uint8Array> = {};
  let inputBytes = 0;

  // Metadatos de páginas sin blobs: OCR, anotaciones, filtro, ajustes y rotación
  // viajan dentro de cada entrada de `pages` del manifest.
  const pageMetas: PageMeta[] = pages.map((p) => {
    const { originalBlob: _o, processedBlob: _p, thumbBlob: _t, ...meta } = p;
    return meta as PageMeta;
  });

  // 2) Copiar blobs al paquete por lotes (progreso 0.05..0.85)
  const PACK_BASE = 0.05;
  const PACK_SPAN = 0.8;
  const packTotal = pages.length + signatures.length;
  let packed = 0;

  await mapPool(pages, 4, async (p, i) => {
    const dir = `pages/${p.id}`;
    const origName = `${dir}/original.${extForMime(p.originalBlob.type)}`;
    const origU8 = new Uint8Array(await p.originalBlob.arrayBuffer());
    files[origName] = origU8;
    inputBytes += origU8.length;

    let processed: string | null = null;
    if (p.processedBlob) {
      processed = `${dir}/processed.${extForMime(p.processedBlob.type)}`;
      const u = new Uint8Array(await p.processedBlob.arrayBuffer());
      files[processed] = u;
      inputBytes += u.length;
    }
    let thumb: string | null = null;
    if (p.thumbBlob) {
      thumb = `${dir}/thumb.jpg`;
      const u = new Uint8Array(await p.thumbBlob.arrayBuffer());
      files[thumb] = u;
      inputBytes += u.length;
    }
    pageMetas[i].files = { original: origName, processed, thumb };
    packed++;
    report('packing', packed, packTotal, PACK_BASE, PACK_SPAN, `Empaquetando ${packed}/${packTotal} archivos…`);
  });

  await mapPool(signatures, 4, async (s) => {
    const path = `signatures/${s.id}.png`;
    const u = new Uint8Array(await s.blob.arrayBuffer());
    files[path] = u;
    inputBytes += u.length;
    packed++;
    report('packing', packed, packTotal, PACK_BASE, PACK_SPAN, `Empaquetando ${packed}/${packTotal} archivos…`);
  });

  const manifest: BackupManifest = {
    app: 'escanpro',
    version: BACKUP_VERSION,
    exportedAt: Date.now(),
    stats: {
      folders: folders.length,
      docs: docs.length,
      pages: pages.length,
      signatures: signatures.length,
      settings: settings.length,
      inputBytes
    },
    folders,
    docs,
    pages: pageMetas,
    signatures: signatures.map((s) => ({ id: s.id, createdAt: s.createdAt })),
    settings
  };
  files['manifest.json'] = strToU8(JSON.stringify(manifest));

  // 3) Comprimir (progreso 0.85..1) — async en worker, con fallback síncrono
  report('compressing', 0, 1, 0.85, 0.15, 'Comprimiendo ZIP…');
  const zipped = await zipBytes(files);
  report('compressing', 1, 1, 0.85, 0.15, 'ZIP listo');

  return new Blob([toPart(zipped)], { type: 'application/zip' });
}

/* ---------- Import ---------- */

export async function importBackup(file: Blob, onProgress?: BackupProgressFn): Promise<ImportBackupResult> {
  const report = makeReporter(onProgress);

  // 1) Leer el archivo (progreso 0..0.05)
  report('reading', 0, 1, 0, 0.05, 'Leyendo archivo de backup…');
  const buf = new Uint8Array(await file.arrayBuffer());
  report('reading', 1, 1, 0, 0.05, `${(buf.length / 1048576).toFixed(1)} MB leídos`);

  // 2) Descomprimir (progreso 0.05..0.25)
  report('decompressing', 0, 1, 0.05, 0.2, 'Descomprimiendo ZIP…');
  const unzipped = await unzipBytes(buf);
  const entryCount = Object.keys(unzipped).length;
  report('decompressing', 1, 1, 0.05, 0.2, `${entryCount} archivos dentro del ZIP`);

  // 3) Manifest + validación de versión/estructura (progreso 0.25..0.3)
  report('validating', 0, 1, 0.25, 0.05, 'Validando backup…');
  const manifestRaw = unzipped['manifest.json'];
  if (!manifestRaw) throw new Error('manifest.json ausente: no es un backup de EscanPro');
  let manifest: BackupManifest;
  try {
    manifest = JSON.parse(new TextDecoder().decode(manifestRaw)) as BackupManifest;
  } catch {
    throw new Error('manifest.json ilegible (JSON corrupto)');
  }
  validateManifest(manifest);
  report('validating', 1, 1, 0.25, 0.05, `Formato v${manifest.version} compatible`);

  const folders = manifest.folders ?? [];
  const docs = manifest.docs ?? [];
  const pagesMeta = manifest.pages ?? [];
  const sigMeta = manifest.signatures ?? [];
  const settings = manifest.settings ?? [];

  // 4) Reconstruir registros con sus blobs (progreso 0.3..0.95)
  const REST_BASE = 0.3;
  const REST_SPAN = 0.65;
  const restTotal = sigMeta.length + pagesMeta.length;
  const skippedPages: string[] = [];
  const sigRecords: Signature[] = [];
  const pageRecords: DocPage[] = [];

  for (let i = 0; i < sigMeta.length; i++) {
    const s = sigMeta[i];
    const png = unzipped[`signatures/${s.id}.png`];
    if (png) {
      sigRecords.push({ id: s.id, createdAt: s.createdAt, blob: new Blob([toPart(png)], { type: 'image/png' }) });
    }
    report('restoring', i + 1, restTotal, REST_BASE, REST_SPAN, `Restaurando firma ${i + 1}/${sigMeta.length}…`);
  }

  for (let i = 0; i < pagesMeta.length; i++) {
    const meta = pagesMeta[i];
    const dir = `pages/${meta.id}`;
    // v2 trae las rutas exactas; v1 se infiere por extensión como antes
    const f: PageFiles = meta.files ?? {
      original: unzipped[`${dir}/original.png`] ? `${dir}/original.png` : `${dir}/original.jpg`,
      processed: unzipped[`${dir}/processed.png`]
        ? `${dir}/processed.png`
        : unzipped[`${dir}/processed.jpg`]
          ? `${dir}/processed.jpg`
          : null,
      thumb: unzipped[`${dir}/thumb.jpg`] ? `${dir}/thumb.jpg` : null
    };
    const orig = f.original ? unzipped[f.original] : undefined;
    if (!orig) {
      // sin original no se puede reconstruir la página: se anota, no se pierde en silencio
      skippedPages.push(meta.id);
      report('restoring', sigMeta.length + i + 1, restTotal, REST_BASE, REST_SPAN, `Página ${i + 1}/${pagesMeta.length} sin imagen original (omitida)`);
      continue;
    }
    const proc = f.processed ? unzipped[f.processed] : undefined;
    const thumb = f.thumb ? unzipped[f.thumb] : undefined;
    const { files: _files, ...pageMeta } = meta;
    pageRecords.push({
      ...(pageMeta as Omit<DocPage, 'originalBlob' | 'processedBlob' | 'thumbBlob'>),
      originalBlob: new Blob([toPart(orig)], { type: mimeForPath(f.original) }),
      processedBlob: proc ? new Blob([toPart(proc)], { type: mimeForPath(f.processed as string) }) : null,
      thumbBlob: thumb ? new Blob([toPart(thumb)], { type: mimeForPath(f.thumb as string) }) : null
    });
    report('restoring', sigMeta.length + i + 1, restTotal, REST_BASE, REST_SPAN, `Restaurando página ${i + 1}/${pagesMeta.length}…`);
  }

  // 5) Escritura atómica en Dexie: una única transacción con bulkPut → o entra todo, o nada
  report('restoring', restTotal, restTotal, REST_BASE, REST_SPAN, 'Guardando en el dispositivo…');
  await db.transaction('rw', db.folders, db.docs, db.pages, db.signatures, db.settings, async () => {
    if (folders.length) await db.folders.bulkPut(folders);
    if (docs.length) await db.docs.bulkPut(docs);
    if (sigRecords.length) await db.signatures.bulkPut(sigRecords);
    if (pageRecords.length) await db.pages.bulkPut(pageRecords);
    if (settings.length) await db.settings.bulkPut(settings);
    await setSetting('backup.lastImport', { at: Date.now(), id: uid() });
  });
  report('restoring', restTotal, restTotal, 1, 0, 'Restauración completada');

  return {
    docs: docs.length,
    pages: pageRecords.length,
    signatures: sigRecords.length,
    skippedPages
  };
}
