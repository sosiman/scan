import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { viteStaticCopy } from 'vite-plugin-static-copy';

export default defineConfig({
  plugins: [
    react(),
    // Recursos locales de tesseract.js (worker + core WASM) servidos desde el propio origen, sin CDN.
    viteStaticCopy({
      targets: [
        // stripBase aplana la ruta de node_modules → dist/tesseract/<fichero>
        {
          src: 'node_modules/tesseract.js/dist/worker.min.js',
          dest: 'tesseract',
          rename: { stripBase: 3 }
        },
        // El binario WASM va embebido en base64 dentro de estos glue .js → no se copian los .wasm sueltos.
        {
          src: 'node_modules/tesseract.js-core/tesseract-core-simd.wasm.js',
          dest: 'tesseract',
          rename: { stripBase: 2 }
        },
        {
          src: 'node_modules/tesseract.js-core/tesseract-core.wasm.js',
          dest: 'tesseract',
          rename: { stripBase: 2 }
        },
        {
          src: 'node_modules/pdfjs-dist/build/pdf.worker.min.mjs',
          dest: 'pdfjs',
          rename: { stripBase: 3, name: 'pdf.worker.min.js' }
        }
      ]
    }),
    VitePWA({
      registerType: 'autoUpdate',
      // sw.js en la raíz → scope '/' (imprescindible para PWA instalable standalone)
      filename: 'sw.js',
      includeAssets: ['favicon.svg', 'icons/icon-192.png', 'icons/icon-512.png'],
      manifest: {
        id: '/',
        name: 'EscanPro — Escáner de documentos',
        short_name: 'EscanPro',
        description: 'Escáner de documentos con OCR, filtros y PDF, 100% en tu navegador y sin backend.',
        lang: 'es',
        dir: 'ltr',
        display: 'standalone',
        start_url: '/',
        scope: '/',
        orientation: 'any',
        theme_color: '#09090b',
        background_color: '#09090b',
        categories: ['productivity', 'utilities'],
        icons: [
          { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: '/icons/icon-maskable-192.png', sizes: '192x192', type: 'image/png', purpose: 'maskable' },
          { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
          { src: '/favicon.svg', sizes: 'any', type: 'image/svg+xml' }
        ]
      },
      workbox: {
        skipWaiting: true,
        clientsClaim: true,
        cleanupOutdatedCaches: true,
        // Precache completo: todo dist/ (assets hasheados, fuentes, workers) + /tesseract/* + /tessdata/*
        // para modo avión total. El mayor artefacto es el glue WASM de tesseract (~4,7 MB con el binario
        // en base64) y los traineddata.gz (~3 MB): 40 MB de tope sobra.
        globPatterns: ['**/*.{js,mjs,css,html,svg,png,ico,wasm,woff,woff2,gz,traineddata,webmanifest}'],
        maximumFileSizeToCacheInBytes: 40 * 1024 * 1024,
        navigateFallback: 'index.html',
        navigateFallbackDenylist: [/^\/assets\//, /^\/tesseract\//, /^\/tessdata\//, /^\/pdfjs\//],
        // Navegación SIEMPRE network-first: si hay red, el index.html actual baja del
        // servidor (no-cache) y nunca se queda sirviendo un index viejo desde el
        // precache del SW anterior. Sin red (modo avión) cae al precache.
        runtimeCaching: [
          {
            urlPattern: ({ request }: { request: Request }) => request.mode === 'navigate',
            handler: 'NetworkFirst',
            options: { cacheName: 'escanpro-nav', networkTimeoutSeconds: 5 }
          }
        ]
      },
      devOptions: { enabled: false }
    })
  ],
  build: {
    // Compatibilidad móvil: media queries clásicas y CSS entendible por Chrome 90+.
    cssTarget: 'chrome90',
    target: 'chrome95',
    sourcemap: false,
    chunkSizeWarningLimit: 20000
  },
  server: { host: true, port: 5173 },
  preview: { host: true, port: 4173 }
});
