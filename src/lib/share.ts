/* Guardar/compartir archivos en el dispositivo (100 % local, sin red):
 *
 * Estrategia por operación:
 * - DESCARGAR (`downloadBlob`): vía fiable universal con <a download> + Blob URL.
 *   En Chrome Android/PWA es la vía primaria recomendada porque
 *   `showSaveFilePicker` lanza AbortError con frecuencia al invocarse tras
 *   operaciones asíncronas (p. ej. después de generar el PDF en un worker).
 * - COMPARTIR (`shareFile` / `shareFiles` / `shareFilesOrDownload`): Web Share
 *   API con { files } (WhatsApp, Telegram, Gmail, Files, Nextcloud…). Si el
 *   navegador no lo soporta o falla, fallback automático a descarga con
 *   <a download>. Si el usuario cierra la hoja de compartir (AbortError) se
 *   considera cancelado y NO se descarga nada.
 * - GUARDAR EN CARPETA ELEGIDA (`saveWithPicker` con showSaveFilePicker, o
 *   `saveToDirectory` con showDirectoryPicker): File System Access API con
 *   fallback a descarga cuando no está disponible o falla (p. ej. contexto no
 *   seguro → SecurityError).
 */

/** Resultado de una operación de compartir. */
export type ShareResult = 'shared' | 'downloaded' | 'cancelled';

/** Resultado de una operación de guardar en ubicacion elegida por el usuario. */
export type SaveResult = 'saved' | 'downloaded' | 'cancelled';

/** MIME a partir de la extensión del nombre de archivo. */
const MIME_BY_EXT: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  zip: 'application/zip'
};

/** Devuelve el MIME asociado a un nombre de archivo (por extensión). */
export function mimeOfFileName(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot < 0) return 'application/octet-stream';
  return MIME_BY_EXT[name.slice(dot + 1).toLowerCase()] ?? 'application/octet-stream';
}

/** Descarga directa y fiable con <a download> sobre una Blob URL. */
export async function downloadBlob(blob: Blob, filename: string): Promise<void> {
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
}

/** Descarga varios blobs en secuencia (fallback cuando no hay Web Share). */
export async function downloadBlobs(items: Array<{ blob: Blob; filename: string }>): Promise<void> {
  for (const it of items) {
    await downloadBlob(it.blob, it.filename);
  }
}

export function supportsFsSave(): boolean {
  return typeof (window as any).showSaveFilePicker === 'function';
}

export function supportsFsDirectory(): boolean {
  return typeof (window as any).showDirectoryPicker === 'function';
}

export function supportsShareFiles(): boolean {
  try {
    return typeof navigator.share === 'function' && typeof navigator.canShare === 'function';
  } catch {
    return false;
  }
}

/**
 * Guarda el archivo SIEMPRE mediante descarga directa (<a download> con Blob
 * URL). `showSaveFilePicker` no se usa como vía primaria: en Chrome
 * Android/PWA lanza AbortError con frecuencia al invocarlo después de
 * operaciones asíncronas (p. ej. tras generar el PDF). Las variantes con
 * selector de carpeta están en `saveWithPicker` / `saveToDirectory`.
 */
export async function saveToDevice(blob: Blob, filename: string): Promise<'download'> {
  await downloadBlob(blob, filename);
  return 'download';
}

/* Intenta compartir con Web Share API ({ files }). Devuelve 'shared' si se
 * completó, 'cancelled' si el usuario cerró la hoja y 'unavailable' si el
 * navegador no lo soporta o lanzó otro error. */
async function tryShareFiles(
  files: File[],
  title?: string,
  text?: string
): Promise<'shared' | 'cancelled' | 'unavailable'> {
  if (!supportsShareFiles() || files.length === 0) return 'unavailable';
  let can = false;
  try {
    can = !!navigator.canShare?.({ files });
  } catch {
    can = false;
  }
  if (!can) return 'unavailable';
  try {
    await navigator.share({ files, title, text });
    return 'shared';
  } catch (e) {
    if ((e as DOMException)?.name === 'AbortError') return 'cancelled';
    /* NotAllowedError (sin gesto de usuario), DataError… → no disponible */
    return 'unavailable';
  }
}

/**
 * Comparte archivos con Web Share API ({ files }). Devuelve true SOLO si el
 * contenido se compartió de verdad; false si no está soportado o el usuario
 * canceló (el llamador puede entonces hacer fallback a descarga).
 */
export async function shareFiles(files: File[], title?: string, text?: string): Promise<boolean> {
  return (await tryShareFiles(files, title, text)) === 'shared';
}

/**
 * Comparte varios archivos con Web Share API y, si no es posible, hace
 * fallback descargándolos uno a uno con <a download>.
 */
export async function shareFilesOrDownload(
  files: File[],
  title?: string,
  text?: string
): Promise<ShareResult> {
  const r = await tryShareFiles(files, title, text);
  if (r === 'shared') return 'shared';
  if (r === 'cancelled') return 'cancelled';
  await downloadBlobs(files.map((f) => ({ blob: f, filename: f.name || 'archivo' })));
  return 'downloaded';
}

/**
 * Comparte un único archivo con Web Share API ({ files }) y, si el navegador
 * no lo permite, lo descarga con <a download> como fallback.
 */
export async function shareFile(file: File, title?: string, text?: string): Promise<ShareResult> {
  return shareFilesOrDownload([file], title, text);
}

/**
 * Guarda un blob en la carpeta/archivo que el usuario elija con
 * `showSaveFilePicker` (File System Access API). Si no está disponible o
 * falla (contexto no seguro, AbortError del selector…), hace fallback a
 * descarga directa con <a download>. Devuelve 'cancelled' cuando el usuario
 * cierra el selector sin elegir nada (sin descargar).
 */
export async function saveWithPicker(blob: Blob, filename: string): Promise<SaveResult> {
  if (supportsFsSave()) {
    try {
      const mime = blob.type || mimeOfFileName(filename);
      const dot = filename.lastIndexOf('.');
      const ext = dot > 0 ? `.${filename.slice(dot + 1).toLowerCase()}` : '';
      const handle = await (window as any).showSaveFilePicker({
        suggestedName: filename,
        types: [{ description: 'Archivo', accept: { [mime]: ext ? [ext] : [] } }]
      });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return 'saved';
    } catch (e) {
      if ((e as DOMException)?.name === 'AbortError') return 'cancelled';
      /* SecurityError u otros → cae al fallback de descarga */
    }
  }
  await downloadBlob(blob, filename);
  return 'downloaded';
}

/** Guarda un PDF en la carpeta elegida por el usuario vía showSaveFilePicker. */
export async function savePdfWithPicker(blob: Blob, filename: string): Promise<SaveResult> {
  const pdf = blob.type === 'application/pdf' ? blob : new Blob([blob], { type: 'application/pdf' });
  return saveWithPicker(pdf, filename.toLowerCase().endsWith('.pdf') ? filename : `${filename}.pdf`);
}

/** Guarda un blob dentro de una carpeta elegida por el usuario (sincronización local). */
export async function saveToDirectory(blob: Blob, filename: string): Promise<boolean> {
  if (!supportsFsDirectory()) return false;
  try {
    const dir = await (window as any).showDirectoryPicker({ mode: 'readwrite' });
    const fileHandle = await dir.getFileHandle(filename, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(blob);
    await writable.close();
    return true;
  } catch (e) {
    if ((e as DOMException)?.name === 'AbortError') return false;
    throw e;
  }
}
