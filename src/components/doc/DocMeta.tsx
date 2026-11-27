/* Metadatos del documento: título EDITABLE inline, fechas (creación/edición),
 * etiquetas (añadir/quitar) y carpeta (selector modal). Botones grandes (≥48px)
 * y de colores vivos para uso táctil con el pulgar. */
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import type { Doc, Folder } from '../../types';
import { listFolders, updateDoc } from '../../lib/db';
import { useStore } from '../../lib/store';
import { t } from '../../lib/i18n';
import { relDateShort } from '../library/format';
import { Modal, Spinner } from '../common/ui';

/* Textos nuevos locales: i18n.ts tiene agente dueño, así que los literales nuevos
 * se definen aquí en vez de ampliar el diccionario. */
const L = {
  titleSection: 'Título del documento',
  edit: 'Editar',
  created: 'Creado',
  updated: 'Última edición',
  confirmTag: 'Quitar etiqueta',
  noFolders: 'Todavía no hay carpetas creadas.'
};

/** Etiqueta de sección con punto de color. */
function SectionLabel({ color, text }: { color: string; text: string }) {
  return (
    <p className="flex items-center gap-1.5 font-mono text-[10px] font-bold uppercase tracking-widest text-zinc-500">
      <span className={`h-2 w-2 rounded-full ${color}`} aria-hidden="true" />
      {text}
    </p>
  );
}

/** Fecha completa legible (se muestra completa al lado de la relativa). */
function fullDate(ts: number): string {
  return new Date(ts).toLocaleString('es-ES', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function DateRow({ label, ts }: { label: string; ts: number }) {
  return (
    <div className="flex items-center gap-2.5 py-0.5" title={fullDate(ts)}>
      <svg viewBox="0 0 24 24" className="h-4 w-4 shrink-0 text-sky-400" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        <rect x="3" y="5" width="18" height="16" rx="2" />
        <path d="M8 3v4M16 3v4M3 10h18" strokeLinecap="round" />
      </svg>
      <span className="w-32 shrink-0 text-xs text-zinc-500">{label}</span>
      <span className="min-w-0 flex-1 truncate font-mono text-xs font-semibold text-zinc-200">{relDateShort(ts)}</span>
      <span className="shrink-0 font-mono text-[10px] text-zinc-500">{fullDate(ts)}</span>
    </div>
  );
}

export default function DocMeta({ doc }: { doc: Doc }) {
  const toast = useStore((s) => s.toast);
  const folders = useLiveQuery(() => listFolders(), [], null);
  const [tagInput, setTagInput] = useState('');
  const [folderOpen, setFolderOpen] = useState(false);

  /* ---------- Título editable inline ---------- */
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleValue, setTitleValue] = useState('');
  const titleInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (editingTitle) titleInputRef.current?.focus();
  }, [editingTitle]);

  const startEditTitle = (): void => {
    setTitleValue(doc.title);
    setEditingTitle(true);
  };

  const submitTitle = async (e: FormEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault();
    const title = titleValue.trim().slice(0, 120);
    setEditingTitle(false);
    if (title === doc.title) return;
    try {
      await updateDoc(doc.id, { title });
      toast('Documento renombrado', 'success');
    } catch {
      toast(t('common.error'), 'error');
    }
  };

  /* ---------- Etiquetas ---------- */

  const addTag = async (): Promise<void> => {
    const tag = tagInput.trim().slice(0, 32);
    if (!tag) return;
    if (doc.tags.some((x) => x.toLowerCase() === tag.toLowerCase())) {
      toast('Esa etiqueta ya existe');
      setTagInput('');
      return;
    }
    try {
      await updateDoc(doc.id, { tags: [...doc.tags, tag] });
      setTagInput('');
    } catch {
      toast(t('common.error'), 'error');
    }
  };

  const removeTag = async (tag: string): Promise<void> => {
    try {
      await updateDoc(doc.id, { tags: doc.tags.filter((x) => x !== tag) });
    } catch {
      toast(t('common.error'), 'error');
    }
  };

  /* ---------- Carpeta ---------- */

  const currentFolder: Folder | null = doc.folderId
    ? (folders?.find((f) => f.id === doc.folderId) ?? null)
    : null;

  const pickFolder = async (folderId: string | null): Promise<void> => {
    setFolderOpen(false);
    if (folderId === doc.folderId) return;
    try {
      await updateDoc(doc.id, { folderId });
      toast(folderId === null ? 'Documento sin carpeta' : 'Carpeta actualizada', 'success');
    } catch {
      toast(t('common.error'), 'error');
    }
  };

  return (
    <section className="mx-3 mt-3 rounded-2xl bg-surface-raised p-4 shadow-md ring-1 ring-white/5">
      {/* ---------- Título del documento (tap → editar inline) ---------- */}
      <SectionLabel color="bg-accent" text={L.titleSection} />
      {editingTitle ? (
        <form
          className="mt-2.5 flex gap-2"
          onSubmit={(e) => {
            void submitTitle(e);
          }}
        >
          <input
            ref={titleInputRef}
            value={titleValue}
            onChange={(e) => setTitleValue(e.target.value)}
            placeholder={t('doc.renamePrompt')}
            maxLength={120}
            aria-label={L.titleSection}
            className="h-12 min-w-0 flex-1 rounded-xl border-2 border-accent/60 bg-surface px-3 text-base font-medium text-zinc-100 outline-none placeholder-zinc-600 focus:ring-4 focus:ring-accent/20"
          />
          <button
            type="submit"
            className="h-12 shrink-0 rounded-xl bg-emerald-500 px-4 text-sm font-bold text-[#00210b] shadow-lg shadow-emerald-950/50 transition-colors hover:bg-emerald-400 active:bg-emerald-600"
          >
            {t('common.save')}
          </button>
          <button
            type="button"
            onClick={() => setEditingTitle(false)}
            className="h-12 shrink-0 rounded-xl bg-zinc-800 px-4 text-sm font-semibold text-zinc-200 transition-colors hover:bg-zinc-700 active:bg-zinc-600"
          >
            {t('common.cancel')}
          </button>
        </form>
      ) : (
        <button
          type="button"
          onClick={startEditTitle}
          aria-label={t('common.rename')}
          className="mt-2.5 flex h-14 w-full items-center gap-3 rounded-xl bg-obsidian-raised px-3 text-left ring-1 ring-white/10 transition-colors hover:ring-accent/40 active:bg-zinc-800"
        >
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-accent/15 text-accent ring-1 ring-accent/40">
            <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <path d="M17 3a2.8 2.8 0 114 4L7.5 20.5 2 22l1.5-5.5L17 3z" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </span>
          <span className="min-w-0 flex-1 truncate text-base font-semibold text-[#dde2f5]">
            {doc.title || t('doc.untitled')}
          </span>
          <span className="shrink-0 font-mono text-[10px] font-bold uppercase tracking-wider text-accent">
            {L.edit}
          </span>
        </button>
      )}

      {/* ---------- Fecha ---------- */}
      <div className="mt-4">
        <SectionLabel color="bg-sky-400" text="Fecha" />
        <div className="mt-2 rounded-xl bg-obsidian-raised px-3 py-2 ring-1 ring-white/5">
          <DateRow label={L.created} ts={doc.createdAt} />
          <div className="h-px bg-white/5" />
          <DateRow label={L.updated} ts={doc.updatedAt} />
        </div>
      </div>

      {/* ---------- Etiquetas ---------- */}
      <div className="mt-4">
        <SectionLabel color="bg-violet-400" text={t('library.tags')} />
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {doc.tags.map((tag) => (
            <span
              key={tag}
              className="flex items-center gap-1 rounded-full border border-violet-400/30 bg-violet-400/10 py-1.5 pl-3.5 pr-1.5 font-mono text-xs font-semibold text-violet-200"
            >
              {tag}
              <button
                type="button"
                aria-label={`${L.confirmTag} ${tag}`}
                onClick={() => void removeTag(tag)}
                className="flex h-8 w-8 items-center justify-center rounded-full text-violet-300/70 transition-colors hover:bg-red-500/20 hover:text-red-300 active:bg-red-500/40"
              >
                <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
                  <path d="M6 6l12 12M18 6L6 18" strokeLinecap="round" />
                </svg>
              </button>
            </span>
          ))}
          <form
            className="flex min-w-0 flex-1 items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void addTag();
            }}
          >
            <input
              value={tagInput}
              onChange={(e) => setTagInput(e.target.value)}
              placeholder={t('doc.tagsAdd')}
              maxLength={32}
              aria-label={t('doc.tagsAdd')}
              className="h-12 min-w-0 flex-1 rounded-xl border border-zinc-700 bg-surface px-3 font-mono text-sm text-zinc-100 outline-none placeholder-zinc-600 focus:border-accent"
            />
            <button
              type="submit"
              aria-label={t('doc.tagsAdd')}
              className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-accent text-zinc-950 shadow-neon transition-colors hover:bg-cyan-300 active:bg-cyan-500"
            >
              <svg viewBox="0 0 24 24" className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth="2.6" aria-hidden="true">
                <path d="M12 5v14M5 12h14" strokeLinecap="round" />
              </svg>
            </button>
          </form>
        </div>
      </div>

      {/* ---------- Carpeta ---------- */}
      <div className="mt-4">
        <SectionLabel color="bg-amber-400" text={t('library.folder')} />
        <button
          type="button"
          onClick={() => setFolderOpen(true)}
          className="mt-2 flex h-14 w-full items-center gap-3 rounded-xl bg-violet-500/10 px-3 text-left ring-1 ring-violet-400/30 transition-colors hover:bg-violet-500/20 active:bg-violet-500/30"
        >
          {currentFolder?.color ? (
            <span
              className="h-4 w-4 shrink-0 rounded-full ring-2 ring-white/20"
              style={{ backgroundColor: currentFolder.color }}
              aria-hidden="true"
            />
          ) : (
            <svg viewBox="0 0 24 24" className="h-5 w-5 shrink-0 text-violet-300" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z" strokeLinejoin="round" />
            </svg>
          )}
          <span className="min-w-0 flex-1 truncate text-sm font-semibold text-violet-100">
            {currentFolder ? currentFolder.name : t('library.noFolder')}
          </span>
          <svg viewBox="0 0 24 24" className="h-5 w-5 shrink-0 text-violet-300" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <path d="M9 6l6 6-6 6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      </div>

      {/* ---------- Selector de carpeta ---------- */}
      <Modal open={folderOpen} onClose={() => setFolderOpen(false)} title={t('doc.moveTo')}>
        {folders === null ? (
          <div className="flex justify-center py-8">
            <Spinner className="h-7 w-7" />
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            <FolderOption
              label={t('library.noFolder')}
              active={doc.folderId === null}
              onClick={() => void pickFolder(null)}
            />
            {folders.map((f) => (
              <FolderOption
                key={f.id}
                label={f.name}
                color={f.color}
                active={doc.folderId === f.id}
                onClick={() => void pickFolder(f.id)}
              />
            ))}
            {folders.length === 0 && <p className="py-2 text-sm text-zinc-500">{L.noFolders}</p>}
          </div>
        )}
      </Modal>
    </section>
  );
}

function FolderOption({
  label,
  color,
  active,
  onClick
}: {
  label: string;
  color?: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex h-14 w-full items-center gap-3 rounded-xl border px-3 text-left text-sm transition-colors ${
        active
          ? 'border-accent bg-accent-soft font-semibold text-accent'
          : 'border-zinc-700 bg-surface text-zinc-200 hover:border-zinc-500 active:bg-zinc-800'
      }`}
    >
      {color ? (
        <span className="h-3 w-3 shrink-0 rounded-full ring-2 ring-white/20" style={{ backgroundColor: color }} />
      ) : (
        <svg viewBox="0 0 24 24" className="h-5 w-5 shrink-0" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z" strokeLinejoin="round" />
        </svg>
      )}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {active && (
        <svg viewBox="0 0 24 24" className="h-5 w-5 shrink-0" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
          <path d="M5 13l4 4L19 7" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )}
    </button>
  );
}
