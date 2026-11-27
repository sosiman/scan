/* Ajustes de EscanPro: idioma, marca de agua global, idiomas OCR offline,
 * copia de seguridad ZIP, uso de almacenamiento, privacidad y acerca de.
 * La app es 100 % nativa y offline: sin IA, sin claves API ni servicios
 * externos. Todo se guarda solo en el dispositivo (IndexedDB).
 */
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Button, Spinner, TopBar } from '../common/ui';
import { t } from '../../lib/i18n';
import { useStore } from '../../lib/store';
import { getSetting, setSetting } from '../../lib/db';
import { exportBackup, importBackup } from '../../lib/backup';
import { preloadLang } from '../../lib/ocrClient';
import { saveToDevice } from '../../lib/share';
import { formatBytes } from '../../types';

interface WatermarkSetting {
  enabled: boolean;
  text: string;
}

function Section({
  title,
  dot = 'bg-accent',
  children
}: {
  title: string;
  dot?: string;
  children: ReactNode;
}) {
  return (
    <section className="rounded-2xl border border-zinc-800 bg-surface-raised p-4 sm:p-5">
      <h2 className="mb-3 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-zinc-500">
        <span className={`h-2.5 w-2.5 rounded-full ${dot}`} aria-hidden="true" />
        {title}
      </h2>
      {children}
    </section>
  );
}

function Switch({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-8 w-14 min-h-[44px] shrink-0 items-center rounded-full transition-colors ${
        checked ? 'bg-accent shadow-neon' : 'bg-zinc-700'
      }`}
    >
      <span
        className={`inline-block h-6 w-6 transform rounded-full bg-white shadow transition-transform ${
          checked ? 'translate-x-7' : 'translate-x-1'
        }`}
      />
    </button>
  );
}

function SelectRow({
  active,
  onClick,
  children
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`h-14 min-h-[56px] flex-1 rounded-2xl border text-base transition-all ${
        active
          ? 'border-accent bg-accent font-bold text-zinc-950 shadow-neon'
          : 'border-zinc-700 bg-zinc-900 font-medium text-zinc-200 hover:border-zinc-500'
      }`}
    >
      {children}
    </button>
  );
}

const inputCls =
  'h-14 min-h-[56px] w-full rounded-2xl border border-zinc-700 bg-zinc-900 px-4 text-base text-zinc-100 outline-none focus:border-accent disabled:opacity-40';

/* Botones de acción grandes (mínimo 56 px) y de colores vivos */
const bigBtn = 'h-14 min-h-[56px] rounded-2xl px-5 text-base font-bold';

export default function SettingsScreen() {
  const lang = useStore((s) => s.lang);

  const [wm, setWm] = useState<WatermarkSetting>({ enabled: false, text: '' });
  const [storage, setStorage] = useState<{ usage: number | null; quota: number | null }>({
    usage: null,
    quota: null
  });
  const [busy, setBusy] = useState<'export' | 'import' | null>(null);

  const wmLoadedRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  /* ----- Carga inicial ----- */
  useEffect(() => {
    void (async () => {
      try {
        const savedWm = await getSetting<WatermarkSetting>('watermark', { enabled: false, text: '' });
        setWm({ enabled: !!savedWm.enabled, text: typeof savedWm.text === 'string' ? savedWm.text : '' });
      } catch {
        /* valores por defecto */
      } finally {
        wmLoadedRef.current = true;
      }
    })();
  }, []);

  /* ----- Persistencia: marca de agua ----- */
  useEffect(() => {
    if (!wmLoadedRef.current) return;
    void setSetting('watermark', { enabled: wm.enabled, text: wm.text });
  }, [wm]);

  /* Idiomas OCR: descarga bajo demanda para uso offline (tesseract local) */
  const [ocrLangState, setOcrLangState] = useState<Record<'spa' | 'eng', 'idle' | 'loading' | 'ok'>>({
    spa: 'idle',
    eng: 'idle'
  });
  const [ocrLangError, setOcrLangError] = useState<string | null>(null);

  async function handleDownloadLang(lang: 'spa' | 'eng'): Promise<void> {
    setOcrLangState((s) => ({ ...s, [lang]: 'loading' }));
    setOcrLangError(null);
    try {
      await preloadLang(lang);
      setOcrLangState((s) => ({ ...s, [lang]: 'ok' }));
    } catch (e) {
      setOcrLangError(`No se pudo descargar ${lang}: comprueba tu conexión e inténtalo de nuevo.`);
      setOcrLangState((s) => ({ ...s, [lang]: 'idle' }));
    }
  }

  async function refreshStorage(): Promise<void> {
    try {
      const est = await navigator.storage?.estimate?.();
      setStorage({ usage: est?.usage ?? null, quota: est?.quota ?? null });
    } catch {
      setStorage({ usage: null, quota: null });
    }
  }

  useEffect(() => {
    void refreshStorage();
  }, []);

  async function handleExportBackup(): Promise<void> {
    setBusy('export');
    try {
      const blob = await exportBackup();
      const d = new Date();
      const pad = (n: number): string => String(n).padStart(2, '0');
      const name = `escanpro-backup-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.zip`;
      await saveToDevice(blob, name);
      useStore.getState().toast(t('settings.backupDone'), 'success');
    } catch (e) {
      if ((e as DOMException)?.name === 'AbortError') return;
      useStore.getState().toast(t('settings.backupError'), 'error');
    } finally {
      setBusy(null);
    }
  }

  async function handleImportFile(file: File): Promise<void> {
    setBusy('import');
    try {
      const res = await importBackup(file);
      useStore
        .getState()
        .toast(`${t('settings.backupImported')}: ${res.docs} documentos, ${res.pages} páginas`, 'success');
      void refreshStorage();
    } catch (e) {
      useStore.getState().toast(`${t('settings.backupError')}: ${String((e as Error)?.message ?? e)}`, 'error');
    } finally {
      setBusy(null);
    }
  }

  const pct =
    storage.quota && storage.usage !== null && storage.quota > 0
      ? Math.min(100, Math.max(1, Math.round((storage.usage / storage.quota) * 100)))
      : 0;

  return (
    <div className="flex min-h-dvh flex-col bg-surface" data-lang={lang}>
      <TopBar title={t('settings.title')} onBack={() => useStore.getState().back()} />

      <main className="mx-auto w-full max-w-2xl flex-1 space-y-5 px-4 pb-16 pt-4">
        {/* Idioma */}
        <Section title={t('settings.language')} dot="bg-cyan-400">
          <div className="flex gap-3">
            <SelectRow active={lang === 'es'} onClick={() => useStore.getState().setLang('es')}>
              {t('settings.langEs')}
            </SelectRow>
            <SelectRow active={lang === 'en'} onClick={() => useStore.getState().setLang('en')}>
              {t('settings.langEn')}
            </SelectRow>
          </div>
        </Section>

        {/* Marca de agua */}
        <Section title={t('settings.watermark')} dot="bg-amber-400">
          <div className="flex min-h-[56px] items-center justify-between gap-3">
            <span className="text-base font-medium text-zinc-100">{t('settings.watermark')}</span>
            <Switch
              checked={wm.enabled}
              onChange={(v) => setWm((prev) => ({ ...prev, enabled: v }))}
              label={t('settings.watermark')}
            />
          </div>
          <label className="mt-3 block">
            <span className="mb-1 block text-xs font-semibold uppercase tracking-wider text-zinc-500">
              {t('settings.watermarkText')}
            </span>
            <input
              type="text"
              value={wm.text}
              maxLength={60}
              placeholder="CONFIDENCIAL"
              onChange={(e) => setWm((prev) => ({ ...prev, text: e.target.value }))}
              className={inputCls}
            />
          </label>
          <p className="mt-2 text-sm text-zinc-500">
            {wm.enabled ? 'Se aplicará al exportar PDF con opacidad 15 %.' : t('settings.watermarkOff')}
          </p>
        </Section>

        {/* Idiomas OCR offline */}
        <Section title="Idiomas OCR (offline)" dot="bg-fuchsia-400">
          <p className="mb-3 text-sm leading-relaxed text-zinc-400">
            Descarga bajo demanda los datos de reconocimiento de texto; quedan guardados para usarse sin conexión.
          </p>
          <div className="flex flex-wrap gap-3">
            {(['spa', 'eng'] as const).map((lang) => {
              const st = ocrLangState[lang] ?? 'idle';
              const tone =
                st === 'ok'
                  ? '!bg-emerald-600 !text-white hover:!bg-emerald-500'
                  : st === 'loading'
                    ? '!bg-amber-400 !text-zinc-950'
                    : '!bg-violet-600 !text-white hover:!bg-violet-500';
              return (
                <Button
                  key={lang}
                  variant="soft"
                  disabled={st === 'loading'}
                  className={`${bigBtn} ${tone}`}
                  onClick={() => void handleDownloadLang(lang)}
                >
                  {st === 'loading' ? (
                    <>
                      <Spinner className="h-5 w-5" /> Descargando {lang.toUpperCase()}…
                    </>
                  ) : (
                    <>
                      {lang.toUpperCase()}
                      {st === 'ok' ? ' — descargado ✓' : ' — descargar'}
                    </>
                  )}
                </Button>
              );
            })}
          </div>
          {ocrLangError && <p className="mt-2 text-sm font-medium text-red-400">{ocrLangError}</p>}
        </Section>

        {/* Copia de seguridad */}
        <Section title={t('settings.backup')} dot="bg-violet-400">
          <p className="mb-3 text-sm leading-relaxed text-zinc-500">
            Incluye documentos, páginas, firmas y ajustes en un único archivo ZIP portátil.
          </p>
          <div className="flex flex-col gap-3 sm:flex-row">
            <Button
              variant="primary"
              className="h-14 min-h-[56px] flex-1 rounded-2xl text-base font-bold shadow-neon"
              disabled={busy !== null}
              onClick={() => void handleExportBackup()}
            >
              {busy === 'export' && <Spinner className="h-5 w-5" />}
              {t('settings.backupExport')}
            </Button>
            <Button
              variant="soft"
              className={`${bigBtn} flex-1 !bg-emerald-600 !text-white hover:!bg-emerald-500 active:!bg-emerald-700`}
              disabled={busy !== null}
              onClick={() => fileInputRef.current?.click()}
            >
              {busy === 'import' && <Spinner className="h-5 w-5" />}
              {t('settings.backupImport')}
            </Button>
          </div>
          <input
            ref={fileInputRef}
            type="file"
            accept=".zip,application/zip"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) void handleImportFile(f);
            }}
          />
        </Section>

        {/* Almacenamiento */}
        <Section title={t('settings.storage')} dot="bg-sky-400">
          {storage.usage !== null && storage.quota ? (
            <>
              <div className="h-3 w-full overflow-hidden rounded-full bg-zinc-800">
                <div className="h-3 rounded-full bg-accent shadow-neon transition-all" style={{ width: `${pct}%` }} />
              </div>
              <p className="mt-2 text-base text-zinc-200">
                {formatBytes(storage.usage)} de {formatBytes(storage.quota)} en uso ({pct} %)
              </p>
            </>
          ) : (
            <p className="text-base text-zinc-500">No disponible en este navegador.</p>
          )}
        </Section>

        {/* Privacidad: cero telemetría, sin IA ni claves, todo local */}
        <Section title="Privacidad" dot="bg-emerald-400">
          <div className="flex items-start gap-3">
            <svg
              viewBox="0 0 24 24"
              className="mt-0.5 h-7 w-7 shrink-0 text-emerald-400"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              aria-hidden="true"
            >
              <path d="M12 3l7 3v5c0 4.5-3 8.5-7 10-4-1.5-7-5.5-7-10V6l7-3z" strokeLinejoin="round" />
              <path d="M9 12l2 2 4-4" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <div>
              <p className="text-base leading-relaxed text-zinc-200">{t('settings.privacy')}</p>
              <p className="mt-2 rounded-xl bg-emerald-500/10 p-3 text-sm font-medium leading-relaxed text-emerald-300">
                Sin inteligencia artificial, sin claves API y sin nube: el escaneo, el OCR y la creación de PDF se
                hacen 100 % en tu dispositivo, incluso sin conexión.
              </p>
            </div>
          </div>
        </Section>

        {/* Acerca de */}
        <Section title={t('settings.about')} dot="bg-zinc-400">
          <p className="text-lg font-bold text-zinc-100">{t('app.name')}</p>
          <p className="mt-2">
            <span className="rounded-full bg-accent-soft px-3 py-1 text-xs font-bold text-accent">
              v1.0.0 · 100 % client-side · sin IA
            </span>
          </p>
          <p className="mt-2 text-sm text-zinc-500">{t('app.tagline')}</p>
        </Section>

        <p className="pb-safe pt-2 text-center text-xs text-zinc-600">
          Todos los ajustes y documentos se guardan solo en este dispositivo.
        </p>
      </main>
    </div>
  );
}
