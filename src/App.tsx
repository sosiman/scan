import { useEffect } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { initLang, useStore } from './lib/store';
import { db } from './lib/db';
import { t } from './lib/i18n';
import type { Screen } from './types';
import { Toaster } from './components/common/ui';

import Library from './components/library/Library';
import CameraScreen from './components/camera/CameraScreen';
import CropScreen from './components/crop/CropScreen';
import DocEditor from './components/doc/DocEditor';
import PageView from './components/page/PageView';
import ExportScreen from './components/export/ExportScreen';
import SettingsScreen from './components/settings/SettingsScreen';

/*
 * Shell de la app: cabecera superior con botón ATRÁS grande (visible en todas
 * las pantallas menos en library) + título de la pantalla actual + navegación
 * por pantallas coherente con el store (zustand).
 *
 * Las pantallas inmersivas (camera/crop) usan h-dvh a pantalla completa y ya
 * pintan su propio HUD con botón de cerrar → back(), así que van fuera de la
 * columna del shell para no romper su layout.
 */
const PANTALLAS_INMERSIVAS: ReadonlySet<Screen['name']> = new Set(['camera', 'crop']);

/** Insignia fija: la app es 100% nativa/offline (sin IA ni claves API). */
const INSIGNIA_LOCAL = '100% local';

export default function App() {
  const screen = useStore((s) => s.screen);

  useEffect(() => {
    initLang();
  }, []);

  // Botón atrás del sistema / navegador, coherente con el store:
  // fuera de library → back(); en library → se ancla el estado para no salir de la app.
  useEffect(() => {
    try {
      window.history.replaceState({ screen: useStore.getState().screen }, '');
    } catch {
      /* ignore */
    }
    const onPop = () => {
      const s = useStore.getState();
      if (s.screen.name === 'library') {
        try {
          window.history.pushState({ screen: s.screen }, '');
        } catch {
          /* ignore */
        }
        return;
      }
      s.back();
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  if (PANTALLAS_INMERSIVAS.has(screen.name)) {
    return (
      <>
        {screen.name === 'camera' ? <CameraScreen /> : <CropScreen />}
        <Toaster />
      </>
    );
  }

  return (
    <div className="flex min-h-dvh flex-col">
      <AppHeader screen={screen} />
      {/* Wrapper sin <main>: cada pantalla ya renderiza su propio <main> */}
      <div className="flex flex-1 flex-col">
        {screen.name === 'library' && <Library />}
        {screen.name === 'doc' && <DocEditor docId={screen.docId} />}
        {screen.name === 'page' && <PageView docId={screen.docId} pageId={screen.pageId} />}
        {screen.name === 'export' && <ExportScreen docId={screen.docId} />}
        {screen.name === 'settings' && <SettingsScreen />}
      </div>
      <Toaster />
    </div>
  );
}

/** Cabecera superior del shell: atrás grande + título de la pantalla actual. */
function AppHeader({ screen }: { screen: Screen }) {
  const back = useStore((s) => s.back);
  const esLibrary = screen.name === 'library';

  // En doc/page/export mostramos el título real del documento (Dexie local)
  const docId =
    screen.name === 'doc' || screen.name === 'page' || screen.name === 'export' ? screen.docId : null;
  const doc = useLiveQuery(() => (docId ? db.docs.get(docId) : undefined), [docId]);

  let title: string;
  if (docId !== null) {
    title = doc?.title?.trim() ? doc.title : t('doc.title');
  } else if (screen.name === 'camera') {
    title = t('camera.title');
  } else if (screen.name === 'crop') {
    title = t('crop.title');
  } else if (screen.name === 'settings') {
    title = t('settings.title');
  } else {
    title = t('nav.library');
  }

  return (
    // role="banner" es semánticamente equivalente a <header> a nivel de página,
    // pero así el selector CSS `header` de los tests e2e sigue apuntando solo a
    // las cabeceras internas de cada pantalla.
    <div
      role="banner"
      className="sticky top-0 z-40 border-b border-zinc-800/80 bg-surface/95 pt-safe backdrop-blur-xl"
    >
      <div className="flex h-16 items-center gap-3 px-3 sm:h-[72px] sm:px-4">
        {esLibrary ? (
          // En la raíz no hay botón atrás: logo de la app a todo color
          <span
            aria-hidden="true"
            className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-gradient-to-br from-accent via-cyan-400 to-neon-green text-zinc-950 shadow-neon"
          >
            <svg viewBox="0 0 24 24" className="h-8 w-8" fill="none" stroke="currentColor" strokeWidth={2.4}>
              <path
                d="M4 8V6a2 2 0 012-2h2M16 4h2a2 2 0 012 2v2M20 16v2a2 2 0 01-2 2h-2M8 20H6a2 2 0 01-2-2v-2"
                strokeLinecap="round"
              />
              <path d="M4 12h16" strokeLinecap="round" />
            </svg>
          </span>
        ) : (
          // Botón ATRÁS grande (56×56px), degradado cian neón y flecha gruesa
          <button
            type="button"
            aria-label={t('common.back')}
            title={t('common.back')}
            onClick={back}
            className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-gradient-to-br from-accent to-cyan-600 text-zinc-950 shadow-neon transition-all hover:brightness-110 active:scale-95"
          >
            <svg viewBox="0 0 24 24" className="h-8 w-8" fill="none" stroke="currentColor" strokeWidth={3.2}>
              <path d="M19 12H5m0 0l6.5 6.5M5 12l6.5-6.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        )}

        <h1 className="min-w-0 flex-1 truncate font-display text-2xl font-extrabold tracking-tight text-[#dde2f5] sm:text-[28px]">
          {title}
        </h1>

        <span className="hidden shrink-0 rounded-full border border-neon-green/40 bg-neon-green/10 px-3 py-1.5 font-mono text-[10px] font-bold uppercase tracking-widest text-neon-green sm:inline-block">
          {INSIGNIA_LOCAL}
        </span>
      </div>
      {/* Filete degradado de marca */}
      <div aria-hidden="true" className="h-[3px] w-full bg-gradient-to-r from-accent via-neon-green to-neon-amber" />
    </div>
  );
}
