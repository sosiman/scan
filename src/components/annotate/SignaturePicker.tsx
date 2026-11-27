/* Selector de firma: elegir una guardada (lista con preview grande y visible) o dibujar una nueva.
 * Contrato FIJO que consume PageView; este fichero implementa el interior.
 *
 * - Lista las firmas de IndexedDB (listSignatures) y las previsualiza sobre una
 *   tarjeta BLANCA grande (el PNG es transparente con tinta oscura, así se ve
 *   siempre), con object URLs que se revocan al desmontar/refrescar/eliminar.
 * - Si una preview falla (blob vacío o URL rota) se muestra un fallback con
 *   icono de lápiz en lugar de un cuadro en blanco.
 * - Botones gordos y coloridos (mín. 64 px de alto): «Nueva firma» en gradiente
 *   violeta→fucsia con glow, tarjetas táctiles grandes y borrado táctil (44 px).
 * - Permite elegir una (onPick) o eliminarla (deleteSignature, con confirmación).
 * - "Nueva firma" abre SignaturePad: onSave → saveSignature(blob) → onPick.
 *   (El guardado en base de datos vive aquí, no en el pad, para no duplicar lógica.)
 */
import { useEffect, useRef, useState } from 'react';
import type { Signature } from '../../types';
import { t } from '../../lib/i18n';
import { EmptyState, IconButton, Modal, Spinner } from '../common/ui';
import { deleteSignature, listSignatures, saveSignature } from '../../lib/db';
import { useStore } from '../../lib/store';
import SignaturePad from './SignaturePad';

export interface SignaturePickerProps {
  open: boolean;
  onClose: () => void;
  /** Firma elegida (existente) o recién dibujada y guardada. */
  onPick: (sig: Signature) => void;
}

/** Revoca todos los object URLs de un mapa id → URL. */
function revokeUrls(urls: Record<string, string>): void {
  for (const url of Object.values(urls)) URL.revokeObjectURL(url);
}

/** Icono de lápiz para el fallback cuando la preview no carga. */
function PenGlyph({ className = 'h-10 w-10' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.12 2.12 0 013 3L7 19l-4 1 1-4L16.5 3.5z" />
    </svg>
  );
}

export default function SignaturePicker({ open, onClose, onPick }: SignaturePickerProps) {
  const toast = useStore((s) => s.toast);
  const [sigs, setSigs] = useState<Signature[]>([]);
  const [urls, setUrls] = useState<Record<string, string>>({});
  const urlsRef = useRef<Record<string, string>>({});
  /** ids cuya preview falló o el blob está vacío → se dibuja el fallback. */
  const [broken, setBroken] = useState<Record<string, true>>({});
  const [loading, setLoading] = useState(false);
  const [padOpen, setPadOpen] = useState(false);
  const [creating, setCreating] = useState(false);

  /* Carga el listado cada vez que se abre el picker; refresca los object URLs. */
  useEffect(() => {
    if (!open) return;
    let alive = true;
    setLoading(true);
    listSignatures()
      .then((list) => {
        if (!alive) return;
        const map: Record<string, string> = {};
        const bad: Record<string, true> = {};
        for (const s of list) {
          // Un blob vacío no tiene preview posible: se marca como roto de antemano.
          if (s.blob && s.blob.size > 0) map[s.id] = URL.createObjectURL(s.blob);
          else bad[s.id] = true;
        }
        revokeUrls(urlsRef.current);
        urlsRef.current = map;
        setUrls(map);
        setBroken(bad);
        setSigs(list);
      })
      .catch(() => {
        if (alive) toast('No se pudieron cargar las firmas', 'error');
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open, toast]);

  /* Si el picker se cierra, cierra también el pad anidado. */
  useEffect(() => {
    if (!open) setPadOpen(false);
  }, [open]);

  /* Revoca todos los object URLs al desmontar el componente. */
  useEffect(() => () => revokeUrls(urlsRef.current), []);

  const handleDelete = (id: string) => {
    if (!window.confirm('¿Eliminar esta firma? Esta acción no se puede deshacer.')) return;
    void (async () => {
      try {
        await deleteSignature(id);
        const url = urlsRef.current[id];
        if (url) {
          URL.revokeObjectURL(url);
          delete urlsRef.current[id];
        }
        setUrls((prev) => {
          const next: Record<string, string> = {};
          for (const [k, v] of Object.entries(prev)) {
            if (k !== id) next[k] = v;
          }
          return next;
        });
        setSigs((prev) => prev.filter((s) => s.id !== id));
      } catch {
        toast('No se pudo eliminar la firma', 'error');
      }
    })();
  };

  /* onSave del pad anidado: guarda en BD, actualiza la lista y entrega la firma. */
  const handlePadSave = (png: Blob) => {
    if (creating) return;
    if (!png || png.size === 0) {
      toast('La firma está vacía: dibuja dentro del recuadro', 'error');
      return;
    }
    setCreating(true);
    void (async () => {
      try {
        const sig = await saveSignature(png);
        const url = URL.createObjectURL(sig.blob);
        urlsRef.current[sig.id] = url;
        setUrls((prev) => ({ ...prev, [sig.id]: url }));
        setSigs((prev) => [sig, ...prev]);
        onPick(sig);
        onClose();
      } catch {
        toast('No se pudo guardar la firma', 'error');
      } finally {
        setCreating(false);
      }
    })();
  };

  const handlePickExisting = (sig: Signature) => {
    onPick(sig);
    onClose();
  };

  /* Con el pad abierto encima, Escape/click fuera cierran primero el pad. */
  const handleModalClose = () => {
    if (padOpen) setPadOpen(false);
    else onClose();
  };

  return (
    <>
      <Modal open={open} onClose={handleModalClose} title={t('annotate.savedSigs')}>
        <div className="flex flex-col gap-4">
          {/* «Nueva firma»: botón gordo (64 px) con gradiente vivo y glow */}
          <button
            type="button"
            onClick={() => setPadOpen(true)}
            disabled={creating}
            className="flex h-16 w-full items-center justify-center gap-2.5 rounded-2xl bg-gradient-to-r from-violet-500 via-fuchsia-500 to-pink-500 font-display text-lg font-extrabold text-white shadow-btn-primary transition-all hover:brightness-110 active:scale-[0.98] disabled:pointer-events-none disabled:opacity-40"
          >
            {creating ? (
              <>
                <Spinner className="h-6 w-6" />
                <span>Guardando…</span>
              </>
            ) : (
              <>
                <PenGlyph className="h-6 w-6" />
                <span>{t('annotate.newSig')}</span>
              </>
            )}
          </button>

          {loading ? (
            <div className="flex justify-center py-8">
              <Spinner />
            </div>
          ) : sigs.length === 0 ? (
            <EmptyState
              icon={<PenGlyph className="h-12 w-12 text-zinc-700" />}
              text="Aún no hay firmas guardadas. Dibuja la primera con «Nueva firma»."
            />
          ) : (
            <>
              <p className="-mb-1 px-0.5 text-center text-xs font-medium text-zinc-400">
                Toca una firma para estamparla en la página
              </p>
              {/* Tarjetas grandes con preview BLANCO (la firma es tinta oscura sobre PNG transparente) */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {sigs.map((sig) => (
                  <div
                    key={sig.id}
                    className="flex flex-col rounded-2xl border border-zinc-800 bg-surface-raised p-2.5 shadow-card transition-colors hover:border-violet-400/40"
                  >
                    <button
                      type="button"
                      onClick={() => handlePickExisting(sig)}
                      aria-label="Usar esta firma"
                      className="flex h-32 w-full items-center justify-center rounded-xl bg-white p-3 outline-none transition-all hover:ring-[3px] hover:ring-violet-400/70 focus-visible:ring-[3px] focus-visible:ring-violet-400 active:scale-[0.98] active:ring-[3px] active:ring-violet-400"
                    >
                      {urls[sig.id] && !broken[sig.id] ? (
                        <img
                          src={urls[sig.id]}
                          alt="Vista previa de la firma"
                          className="max-h-full max-w-full object-contain"
                          draggable={false}
                          onError={() => setBroken((prev) => ({ ...prev, [sig.id]: true }))}
                        />
                      ) : (
                        <span className="flex flex-col items-center gap-1.5 text-slate-400">
                          <PenGlyph className="h-8 w-8" />
                          <span className="font-mono text-[10px] uppercase tracking-wider">Vista previa no disponible</span>
                        </span>
                      )}
                    </button>
                    <div className="mt-2 flex items-center justify-between gap-1 px-0.5">
                      <span className="min-w-0 flex-1 truncate font-mono text-[10px] uppercase tracking-wider text-zinc-500">
                        {new Date(sig.createdAt).toLocaleDateString('es-ES', {
                          day: 'numeric',
                          month: 'short',
                          year: 'numeric'
                        })}
                      </span>
                      <IconButton
                        label="Eliminar firma"
                        className="!h-11 !w-11 !text-rose-400 hover:!bg-rose-500/15 hover:!text-rose-300 active:!bg-rose-500/25"
                        onClick={() => handleDelete(sig.id)}
                      >
                        <svg
                          viewBox="0 0 24 24"
                          className="h-5 w-5"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        >
                          <path d="M3 6h18" />
                          <path d="M8 6V4a1 1 0 011-1h6a1 1 0 011 1v2" />
                          <path d="M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6" />
                        </svg>
                      </IconButton>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}

          {/* Nota de privacidad honesta (app 100% local, sin claves ni IA externa) */}
          <p className="flex items-center justify-center gap-1.5 text-center text-xs text-zinc-500">
            <svg
              viewBox="0 0 24 24"
              className="h-3.5 w-3.5 shrink-0 text-neon-green"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <rect x="3" y="11" width="18" height="11" rx="2" />
              <path d="M7 11V7a5 5 0 0110 0v4" />
            </svg>
            <span>Las firmas se guardan solo en este dispositivo.</span>
          </p>
        </div>
      </Modal>

      <SignaturePad open={padOpen} onClose={() => setPadOpen(false)} onSave={handlePadSave} />
    </>
  );
}
