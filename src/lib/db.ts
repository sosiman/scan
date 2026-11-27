/* Base de datos local (IndexedDB vía Dexie). Sin backend: el móvil es el backend. */
import Dexie, { type Table } from 'dexie';
import type { Adjustments, Doc, DocPage, Folder, Signature, SettingKV } from '../types';
import { NEUTRAL_ADJUSTMENTS, uid } from '../types';

class ScannerDB extends Dexie {
  folders!: Table<Folder, string>;
  docs!: Table<Doc, string>;
  pages!: Table<DocPage, string>;
  signatures!: Table<Signature, string>;
  settings!: Table<SettingKV, string>;

  constructor() {
    super('escanpro');
    // Esquema completo de la app (instalaciones nuevas van directo a la última versión).
    const SCHEMA = {
      folders: 'id, name, createdAt',
      docs: 'id, folderId, updatedAt, title, *tags',
      pages: 'id, docId, [docId+index], status, createdAt',
      signatures: 'id, createdAt',
      settings: 'key'
    } as const;
    this.version(1).stores(SCHEMA);
    // v2: redeclara el esquema completo para reparar dispositivos que tengan un
    // v1 incompleto (p. ej. desplegado a mitad de sesión): Dexie crea los índices
    // que falten (como [docId+index]) durante el upgrade. Si el esquema ya es
    // correcto, el upgrade es un no-op.
    this.version(2).stores(SCHEMA);
  }
}

export const db = new ScannerDB();

/* ---------- Docs ---------- */

export async function createDoc(title?: string, folderId: string | null = null): Promise<Doc> {
  const now = Date.now();
  const doc: Doc = {
    id: uid(),
    title: title?.trim() || '',
    folderId,
    tags: [],
    createdAt: now,
    updatedAt: now,
    coverPageId: null,
    pageCount: 0
  };
  await db.docs.add(doc);
  return doc;
}

export async function updateDoc(id: string, patch: Partial<Doc>): Promise<void> {
  await db.docs.update(id, { ...patch, updatedAt: Date.now() });
}

export async function touchDoc(id: string): Promise<void> {
  await db.docs.update(id, { updatedAt: Date.now() });
}

export async function deleteDoc(id: string): Promise<void> {
  await db.transaction('rw', db.docs, db.pages, async () => {
    await db.pages.where('docId').equals(id).delete();
    await db.docs.delete(id);
  });
}

export async function getDoc(id: string): Promise<Doc | undefined> {
  return db.docs.get(id);
}

export async function listDocs(): Promise<Doc[]> {
  const all = await db.docs.orderBy('updatedAt').reverse().toArray();
  const valid: Doc[] = [];
  const emptyIds: string[] = [];
  for (const d of all) {
    if (d.pageCount > 0) {
      valid.push(d);
    } else {
      const realCount = await db.pages.where('docId').equals(d.id).count();
      if (realCount > 0) {
        d.pageCount = realCount;
        valid.push(d);
      } else {
        emptyIds.push(d.id);
      }
    }
  }
  if (emptyIds.length > 0) {
    // Purga diferida (fuera del liveQuery, que debe ser solo lectura) y solo de vacíos con >2 min,
    // para no borrar un documento recién creado al que aún se le está añadiendo la página.
    const cutoff = Date.now() - 120_000;
    const stale = all.filter((d) => emptyIds.includes(d.id) && d.createdAt < cutoff).map((d) => d.id);
    if (stale.length > 0) {
      setTimeout(() => {
        void Dexie.ignoreTransaction(() => db.docs.bulkDelete(stale)).catch(() => {});
      }, 0);
    }
  }
  return valid;
}

export async function listDocsByFolder(folderId: string | null): Promise<Doc[]> {
  if (folderId === null) return db.docs.filter((d) => d.folderId === null).toArray();
  return db.docs.where('folderId').equals(folderId).toArray();
}

/**
 * Búsqueda instantánea por título, etiquetas y texto OCR.
 */
export async function searchDocs(query: string): Promise<Doc[]> {
  const q = query.trim().toLowerCase();
  if (!q) return listDocs();
  const [docs, pages] = await Promise.all([db.docs.toArray(), db.pages.toArray()]);
  const docsWithOcrHit = new Set<string>(
    pages.filter((p) => (p.ocrText || '').toLowerCase().includes(q)).map((p) => p.docId)
  );
  return docs
    .filter(
      (d) =>
        d.title.toLowerCase().includes(q) ||
        d.tags.some((t) => t.toLowerCase().includes(q)) ||
        docsWithOcrHit.has(d.id)
    )
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/* ---------- Páginas ---------- */

/** Añade una página capturada (estado raw, aún sin recortar). */
export async function addRawPage(
  docId: string,
  blob: Blob,
  width: number,
  height: number
): Promise<DocPage> {
  const count = await db.pages.where('docId').equals(docId).count();
  const page: DocPage = {
    id: uid(),
    docId,
    index: count,
    status: 'raw',
    createdAt: Date.now(),
    originalBlob: blob,
    originalWidth: width,
    originalHeight: height,
    corners: null,
    processedBlob: null,
    processedWidth: 0,
    processedHeight: 0,
    filterId: 'original',
    adjustments: { ...NEUTRAL_ADJUSTMENTS },
    rotation: 0,
    annotations: [],
    ocrText: '',
    ocrWords: [],
    ocrLang: null,
    ocrConfidence: 0,
    thumbBlob: null
  };
  await db.transaction('rw', db.pages, db.docs, async () => {
    await db.pages.add(page);
    const patch: Partial<Doc> = { pageCount: count + 1, updatedAt: Date.now() };
    if (count === 0) patch.coverPageId = page.id;
    await db.docs.update(docId, patch);
  });
  return page;
}

export async function getPage(id: string): Promise<DocPage | undefined> {
  return db.pages.get(id);
}

export async function getPages(docId: string): Promise<DocPage[]> {
  return db.pages.where('docId').equals(docId).sortBy('index');
}

export async function updatePage(id: string, patch: Partial<DocPage>): Promise<void> {
  await db.pages.update(id, patch);
}

export async function deletePage(pageId: string): Promise<void> {
  const page = await db.pages.get(pageId);
  if (!page) return;
  await db.transaction('rw', db.pages, db.docs, async () => {
    await db.pages.delete(pageId);
    const rest = await db.pages.where('docId').equals(page.docId).sortBy('index');
    for (let i = 0; i < rest.length; i++) {
      if (rest[i].index !== i) await db.pages.update(rest[i].id, { index: i });
    }
    const doc = await db.docs.get(page.docId);
    if (doc) {
      await db.docs.update(page.docId, {
        pageCount: rest.length,
        updatedAt: Date.now(),
        coverPageId: doc.coverPageId === pageId ? null : doc.coverPageId
      });
    }
  });
}

/** Reordena páginas según la lista completa de ids en su nuevo orden. */
export async function reorderPages(docId: string, orderedIds: string[]): Promise<void> {
  await db.transaction('rw', db.pages, db.docs, async () => {
    for (let i = 0; i < orderedIds.length; i++) {
      await db.pages.update(orderedIds[i], { index: i });
    }
    await db.docs.update(docId, { updatedAt: Date.now() });
  });
}

/** Duplica una página con su imagen procesada y metadatos (el OCR se copia tal cual). */
export async function duplicatePage(pageId: string): Promise<DocPage | null> {
  const page = await db.pages.get(pageId);
  if (!page) return null;
  // structuredClone copia también los Blobs (original/processed/thumb).
  const copy: DocPage = {
    ...structuredClone(page),
    id: uid(),
    index: page.index + 1,
    createdAt: Date.now()
  };
  await db.transaction('rw', db.pages, db.docs, async () => {
    // desplazar índices posteriores dentro de la misma transacción
    const rest = await db.pages.where('docId').equals(page.docId).sortBy('index');
    for (const p of rest) {
      if (p.index > page.index) await db.pages.update(p.id, { index: p.index + 1 });
    }
    await db.pages.add(copy);
    await db.docs.update(page.docId, {
      pageCount: rest.length + 1,
      updatedAt: Date.now()
      // coverPageId se conserva: la portada sigue siendo válida
    });
  });
  return copy;
}

/* ---------- Carpetas ---------- */

export async function createFolder(name: string): Promise<Folder> {
  const folder: Folder = { id: uid(), name: name.trim() || 'Carpeta', createdAt: Date.now() };
  await db.folders.add(folder);
  return folder;
}

export async function listFolders(): Promise<Folder[]> {
  return db.folders.orderBy('createdAt').toArray();
}

export async function renameFolder(id: string, name: string): Promise<void> {
  await db.folders.update(id, { name: name.trim() || 'Carpeta' });
}

export async function deleteFolder(id: string): Promise<void> {
  await db.transaction('rw', db.folders, db.docs, async () => {
    await db.docs.where('folderId').equals(id).modify({ folderId: null });
    await db.folders.delete(id);
  });
}

/* ---------- Firmas ---------- */

export async function saveSignature(blob: Blob): Promise<Signature> {
  const sig: Signature = { id: uid(), blob, createdAt: Date.now() };
  await db.signatures.add(sig);
  return sig;
}

export async function listSignatures(): Promise<Signature[]> {
  return db.signatures.orderBy('createdAt').reverse().toArray();
}

export async function deleteSignature(id: string): Promise<void> {
  await db.signatures.delete(id);
}

/* ---------- Ajustes ---------- */

export async function getSetting<T>(key: string, fallback: T): Promise<T> {
  const row = await db.settings.get(key);
  return (row?.value as T) ?? fallback;
}

export async function setSetting(key: string, value: unknown): Promise<void> {
  await db.settings.put({ key, value });
}

/* ---------- Utilidades de ajustes por defecto ---------- */

export const DEFAULT_ADJUSTMENTS: Adjustments = NEUTRAL_ADJUSTMENTS;
