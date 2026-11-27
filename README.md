# EscanPro

Escáner de documentos tipo CamScanner como **PWA 100% client-side**: sin backend, sin cuentas, sin telemetría. Todo el procesado (perspectiva, filtros, OCR, PDF) corre en **Web Workers** dentro del navegador; los datos viven en **IndexedDB (Dexie)** en tu propio dispositivo.

## Características

- Instalable como WebAPK en Chrome Android / Safari iOS / Desktop (manifest standalone, iconos 192/512 + maskable, Service Worker con precache completo para **modo avión**).
- Captura: cámara en vivo (linterna, cuadrícula, nivel, lote, modo DNI), importar de galería o PDF, drag & drop.
- Detección automática de documento + editor de 4 esquinas con lupa, warp de perspectiva (OpenCV.js/WASM empaquetado local).
- Filtros re-editables no destructivos: Original, Magic Color, B&N alto contraste, Gris mejorado, Aclarar + sliders.
- Edición multipágina (reordenar, rotar, duplicar, borrar), firma manuscrita reutilizable, censura, marca de agua opcional.
- PDF con pdf-lib: A4/Carta/Auto, márgenes, 3 niveles de compresión con tamaño estimado, **capa de texto OCR invisible** (PDF buscable).
- OCR offline (tesseract.js, spa/eng bajo demanda y cacheados) + búsqueda instantánea en la app.
- IA opcional BYOK (Gemini/OpenRouter): la clave se queda en tu dispositivo.
- Exportar: descarga, File System Access o Web Share (WhatsApp, Telegram, Gmail, Nextcloud…).
- Backup completo de la biblioteca en un único ZIP exportable/importable.

## Desarrollo

```bash
npm install
npm run dev        # http://localhost:5173
npm run build      # tsc --noEmit + build de producción en dist/
npm run preview    # sirve dist/ en http://localhost:4173
node tests/e2e/flow.spec.mjs   # e2e headless del flujo completo (requiere dist + Chrome)
```

## Publicación (Docker / Cloudflare Tunnel)

```bash
docker compose up -d --build   # sirviendo en 127.0.0.1:8080 (solo localhost)
```

Apunta tu Cloudflare Tunnel a `http://127.0.0.1:8080`. El contenedor es `read_only`-friendly (tmpfs para `/tmp`, caché de nginx y `/var/run`).

## Privacidad

Cero telemetría, cero cuentas obligatorias, cero marcas de agua forzadas. Todo permanece en tu dispositivo.
