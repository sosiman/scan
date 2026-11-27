/* Estado global de la app (zustand): navegación (con history del navegador),
 * idioma, cola de recortes y avisos (toasts). */
import { create } from 'zustand';
import type { Lang, Screen } from '../types';
import { setLang as setI18nLang } from './i18n';

export interface Toast {
  id: number;
  msg: string;
  kind: 'info' | 'error' | 'success';
}

interface AppState {
  screen: Screen;
  lang: Lang;
  /** ids de páginas pendientes de recortar (lote de captura) */
  cropQueue: string[];
  toasts: Toast[];
  navigate(screen: Screen): void;
  back(): void;
  setLang(lang: Lang): void;
  startCropQueue(pageIds: string[]): void;
  popCropQueue(): void;
  toast(msg: string, kind?: Toast['kind']): void;
  dismissToast(id: number): void;
}

/* ---------- Navegación robusta con history ----------
 *
 * App.tsx llama a back() en cada evento popstate, así que back() debe servir
 * tanto para el botón "atrás" del sistema como para los botones UI de la app:
 *
 * - navigate() apila la pantalla en una pila interna y hace pushState con un
 *   token propio ({ escanproNav, token }).
 * - back() desde un botón UI: history.state sigue siendo nuestro tope
 *   (token === navToken) → hacemos pop de la pila, fijamos la pantalla y
 *   llamamos a history.back(); la popstate resultante se ignora (suppressPop).
 * - back() por popstate del navegador: history.state ya apunta a la entrada
 *   anterior (token < navToken o null en la raíz) → solo pop de la pila y
 *   restauramos la pantalla apilada.
 *
 * Caso especial: al terminar la captura (camera → doc/page) se apila también
 * el documento debajo, para que "atrás" desde una foto recién escaneada lleve
 * al documento y no reabra la cámara. */

interface NavState {
  escanproNav: true;
  token: number;
}

let navToken = 0;
let suppressPop = false;
let stack: Screen[] = [{ name: 'library' }];

/** Token de nuestra entrada actual en history.state (null si es la raíz u otra app). */
function readNavToken(): number | null {
  try {
    const st = window.history.state as NavState | null;
    if (st && typeof st === 'object' && st.escanproNav === true && typeof st.token === 'number') {
      return st.token;
    }
  } catch {
    /* ignore */
  }
  return null;
}

function pushNavEntry(): void {
  navToken += 1;
  try {
    const st: NavState = { escanproNav: true, token: navToken };
    window.history.pushState(st, '');
  } catch {
    navToken -= 1;
  }
}

function sameScreen(a: Screen, b: Screen): boolean {
  if (a.name !== b.name) return false;
  switch (a.name) {
    case 'doc':
      return b.name === 'doc' && a.docId === b.docId;
    case 'page':
      return b.name === 'page' && a.docId === b.docId && a.pageId === b.pageId;
    case 'export':
      return b.name === 'export' && a.docId === b.docId;
    case 'camera':
      return b.name === 'camera' && a.docId === b.docId;
    default:
      return true;
  }
}

type SetFn = (partial: Partial<AppState> | ((s: AppState) => Partial<AppState>)) => void;

/** Aplica la pantalla destino; al salir de 'crop' se vacía la cola de recortes. */
function applyScreen(target: Screen, cur: Screen, set: SetFn): void {
  set({
    screen: target,
    ...(cur.name === 'crop' && target.name !== 'crop' ? { cropQueue: [] } : {})
  });
}

let toastId = 1;

export const useStore = create<AppState>((set, get) => ({
  screen: { name: 'library' },
  lang: 'es',
  cropQueue: [],
  toasts: [],

  navigate(screen) {
    const cur = get().screen;
    if (sameScreen(cur, screen)) {
      set({ screen });
      return;
    }
    if (cur.name === 'camera' && screen.name === 'page') {
      // Al salir de la cámara tras escanear (foto suelta): back desde la página
      // vuelve al documento (la entrada de cámara se reemplaza por la del doc).
      const docScreen: Screen = { name: 'doc', docId: screen.docId };
      stack = [...stack.slice(0, -1), docScreen, screen];
      pushNavEntry();
    } else if (cur.name === 'camera' && screen.name === 'doc') {
      // Lote terminado: back desde el doc vuelve a lo anterior a la cámara.
      stack = [...stack.slice(0, -1), screen];
      pushNavEntry();
    } else {
      stack = [...stack, screen];
      pushNavEntry();
    }
    set({ screen });
  },

  back() {
    const cur = get().screen;

    if (suppressPop) {
      // popstate causada por nuestro history.back() desde un botón UI:
      // el navegador ya retrocedió; solo sincronizamos el token.
      suppressPop = false;
      const t = readNavToken();
      if (t !== null) navToken = t;
      return;
    }

    const t = readNavToken();

    if (t !== null && t === navToken && stack.length > 1) {
      // Llamada desde un botón UI: el estado actual sigue siendo nuestro tope.
      stack = stack.slice(0, -1);
      const target: Screen = stack[stack.length - 1] ?? { name: 'library' };
      navToken = t - 1;
      suppressPop = true;
      try {
        window.history.back();
      } catch {
        suppressPop = false;
      }
      applyScreen(target, cur, set);
      return;
    }

    // popstate real del navegador (o entrada raíz sin estado nuestro):
    // el navegador ya retrocedió a la entrada anterior.
    if (t === null) navToken = 0;
    else if (t < navToken) navToken = t;
    if (stack.length > 1) stack = stack.slice(0, -1);
    const target: Screen = stack[stack.length - 1] ?? { name: 'library' };
    applyScreen(target, cur, set);
  },

  setLang(lang) {
    setI18nLang(lang);
    set({ lang });
    try {
      localStorage.setItem('escanpro.lang', lang);
      document.documentElement.lang = lang;
    } catch {
      /* ignore */
    }
  },

  startCropQueue(pageIds) {
    if (pageIds.length === 0) return;
    set({ cropQueue: pageIds });
    get().navigate({ name: 'crop' });
  },

  popCropQueue() {
    const rest = get().cropQueue.slice(1);
    set({ cropQueue: rest });
  },

  toast(msg, kind = 'info') {
    const id = toastId++;
    set((s) => ({ toasts: [...s.toasts, { id, msg, kind }] }));
    window.setTimeout(() => get().dismissToast(id), 4000);
  },

  dismissToast(id) {
    set((s) => ({ toasts: s.toasts.filter((tt) => tt.id !== id) }));
  }
}));

/** Restaura idioma persistido al arrancar. */
export function initLang(): void {
  try {
    const saved = localStorage.getItem('escanpro.lang') as Lang | null;
    if (saved === 'es' || saved === 'en') useStore.getState().setLang(saved);
  } catch {
    /* ignore */
  }
}
