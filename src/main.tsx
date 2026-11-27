import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import '@fontsource-variable/inter';
import '@fontsource-variable/space-grotesk';
import '@fontsource-variable/jetbrains-mono';
import './styles.css';
import { registerSW } from 'virtual:pwa-register';

// Service Worker de vite-plugin-pwa (registerType: 'autoUpdate' en vite.config.ts):
// precache completo de assets + tesseract servido desde el propio origen → modo avión.
// Solo se registra en el build de producción (en dev no se genera sw.js).
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  try {
    registerSW({ immediate: true });
  } catch {
    /* contexto sin SW (HTTP no seguro, etc.): la app sigue funcionando online */
  }
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
