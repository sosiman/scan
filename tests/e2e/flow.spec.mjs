#!/usr/bin/env node
/**
 * Verificación E2E headless del flujo completo de EscanPro (criterio 3 del plan).
 *
 * Node puro + playwright-core con el Chrome del sistema (sin @playwright/test,
 * sin descargar navegadores). Sirve dist/ vía `npm run preview` (puerto 4173).
 *
 * Flujo verificado (REAL, sin siembras ni atajos):
 *  1) carga de la app + navigator.serviceWorker.ready
 *  2) importación de imagen generada con canvas (página blanca con texto sobre
 *     fondo oscuro, ligeramente en perspectiva) inyectada al input[file] de la
 *     biblioteca vía DataTransfer
 *  3) pantalla de recorte: Automático + Aplicar recorte → editor de documento
 *  4) editor de página: el visor muestra la imagen → filtro Magic Color →
 *     OCR spa (primera vez descarga tessdata ~10 MB; timeout 5 min)
 *  5) exportar PDF: tamaño estimado > 0 + "Descargar" → PDF real
 *     (cabecera %PDF, validado además con pdfjs: páginas + capa de texto OCR)
 *  6) recargar: el documento persiste en la biblioteca (IndexedDB)
 *  7) Ajustes (engranaje del TopBar) → Exportar biblioteca (ZIP) → ZIP válido
 *     (cabecera PK) que contiene manifest.json
 *  8) importar el backup en un contexto limpio (IndexedDB borrada antes del
 *     arranque) → la biblioteca se restaura
 *
 * Consola: se capturan console.error, pageerror, respuestas >=400 y peticiones
 * fallidas de TODAS las páginas. Cualquier error de consola no justificado = fallo.
 *
 * Uso:  node tests/e2e/flow.spec.mjs
 * Salida: tests/e2e/artifacts/ (capturas, consola, descargas, resultado JSON)
 */
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { unzipSync } from 'fflate';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ART = path.join(__dirname, 'artifacts');
fs.rmSync(ART, { recursive: true, force: true });
fs.mkdirSync(ART, { recursive: true });

const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:4173';
/** Respaldo (sembrar página ready) SOLO para diagnóstico: desactivado por defecto. */
const ALLOW_SEED = process.env.E2E_ALLOW_SEED === '1';

/* ------------------------------------------------------------------ */
/* Utilidades de informe                                               */
/* ------------------------------------------------------------------ */

const results = [];
let shotIdx = 0;

function check(name, ok, evidence) {
  results.push({ name, ok, evidence });
  console.log(`${ok ? '✓' : '✗'} ${name}\n    └─ ${evidence}`);
}

function fail(name, err) {
  const stack = err && err.stack ? String(err.stack).split('\n').slice(0, 6).join(' | ') : String(err);
  check(name, false, stack);
}

async function shot(page, name) {
  const file = path.join(ART, `${String(++shotIdx).padStart(2, '0')}-${name}.png`);
  await page.screenshot({ path: file, fullPage: false });
  return path.relative(__dirname, file);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Captura los toasts visibles en ese instante. */
async function toasts(page) {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll('div.pointer-events-none.fixed button')).map((b) => ({
      text: (b.textContent ?? '').trim(),
      error: b.className.includes('bg-red-600')
    }))
  );
}

async function drainToasts(page, bucket) {
  const t = await toasts(page);
  for (const x of t) if (x.text && !bucket.some((y) => y.text === x.text)) bucket.push(x);
}

/** Genera la imagen de prueba (factura sobre fondo oscuro, en perspectiva)
 *  con canvas EN el navegador y la inyecta en el input[file] de la biblioteca. */
async function injectTestImage(page) {
  return page.evaluate(async () => {
    const W = 1240, H = 1754; // A4 a 150 dpi
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const x = c.getContext('2d');
    // Fondo oscuro (mesa) con textura leve
    x.fillStyle = '#262a31';
    x.fillRect(0, 0, W, H);
    for (let i = 0; i < 5000; i++) {
      x.fillStyle = `rgba(255,255,255,${(Math.random() * 0.05).toFixed(3)})`;
      x.fillRect(Math.random() * W, Math.random() * H, 2, 2);
    }
    // Sombra + hoja blanca ligeramente en perspectiva (trapecio irregular)
    x.save();
    x.shadowColor = 'rgba(0,0,0,0.55)';
    x.shadowBlur = 28;
    x.shadowOffsetY = 14;
    const quad = [[165, 175], [1115, 115], [1085, 1605], [125, 1645]];
    x.beginPath();
    x.moveTo(quad[0][0], quad[0][1]);
    for (let i = 1; i < quad.length; i++) x.lineTo(quad[i][0], quad[i][1]);
    x.closePath();
    x.fillStyle = '#f7f6f2';
    x.fill();
    x.restore();
    // Texto del documento (para OCR spa)
    x.fillStyle = '#14161a';
    x.font = 'bold 72px Arial, sans-serif';
    x.fillText('FACTURA 2025-041', 250, 430);
    x.font = '46px Arial, sans-serif';
    const lines = [
      'Cliente: Maria Garcia Lopez',
      'CIF: B12345678',
      'Fecha: 27/11/2026',
      'Concepto: Servicios de consultoria',
      'Base imponible: 1.000,00 EUR',
      'IVA (21 %): 210,00 EUR',
      'TOTAL: 1.210,00 EUR'
    ];
    let yy = 560;
    for (const ln of lines) {
      x.fillText(ln, 258, yy);
      yy += 92;
    }
    const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
    const dt = new DataTransfer();
    dt.items.add(new File([blob], 'prueba-escaneo.png', { type: 'image/png' }));
    const input = document.querySelector('input[type=file][accept^="image"]');
    if (!input) throw new Error('no hay input de imagen en la biblioteca');
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return { size: blob.size, w: W, h: H };
  });
}

/** Lanza OCR spa desde el editor de página (modal de idioma → Aceptar)
 *  y espera el resultado: devuelve { modo, texto, toast }. */
async function runOcrSpa(page, timeoutMs, bucket) {
  await page.locator('main button:text-is("OCR")').click();
  await page.getByText('Idioma OCR').waitFor({ state: 'visible', timeout: 15_000 });
  const spaChip = page.getByText('Español (spa)');
  if ((await spaChip.count()) > 0) await spaChip.first().click();
  await page.getByRole('button', { name: 'Aceptar' }).click();

  const ocrPre = page.locator('section:has(h2:text-is("OCR")) pre');
  const anyToast = page.locator('div.pointer-events-none.fixed button');
  const res = await Promise.race([
    ocrPre.waitFor({ state: 'visible', timeout: timeoutMs }).then(() => 'texto').catch(() => null),
    anyToast
      .waitFor({ state: 'visible', timeout: timeoutMs - 5_000 })
      .then(async () => `toast: ${(await anyToast.first().textContent())?.trim()}`)
      .catch(() => null),
    sleep(timeoutMs).then(() => 'timeout')
  ]);
  await drainToasts(page, bucket);
  const texto = res === 'texto' ? ((await ocrPre.textContent()) ?? '').trim() : '';
  return { res, texto };
}

/** Valida un PDF con pdfjs-dist (número de páginas, texto extraíble). */
async function validatePdf(pdfPath) {
  try {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const data = new Uint8Array(fs.readFileSync(pdfPath));
    const doc = await pdfjs.getDocument({ data, useWorkerFetch: false, isEvalSupported: false }).promise;
    let text = '';
    let items = 0;
    for (let i = 1; i <= Math.min(doc.numPages, 3); i++) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      items += tc.items.length;
      text += ' ' + tc.items.map((it) => it.str).join(' ');
      const vp = page.getViewport({ scale: 1 });
      void vp;
    }
    return { paginas: doc.numPages, itemsTexto: items, texto: text.replace(/\s+/g, ' ').trim().slice(0, 160) };
  } catch (e) {
    return { error: String(e).slice(0, 200) };
  }
}

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */

async function main() {
  const t0 = Date.now();
  const consoleMsgs = [];
  const pageErrors = [];
  const badResponses = [];
  const failedRequests = [];
  const allToasts = [];

  const browser = await chromium.launch({
    executablePath: '/usr/bin/google-chrome',
    headless: true,
    args: ['--disable-dev-shm-usage']
  });
  const context = await browser.newContext({
    viewport: { width: 430, height: 900 },
    deviceScaleFactor: 2,
    acceptDownloads: true
  });
  // En headless, showSaveFilePicker existe pero lanza AbortError ("user aborted")
  // al no poder abrir el diálogo → el backup no produciría descarga. Se elimina
  // el picker para ejercitar el FALLBACK PROPIO de la app (downloadBlob), que es
  // el camino que usa un navegador sin File System Access (iOS/Firefox). Solo
  // afecta al entorno de prueba; la app no se modifica.
  await context.addInitScript(() => {
    try { delete window.showSaveFilePicker; } catch { window.showSaveFilePicker = undefined; }
  });
  // Instrumentación de todos los Web Workers (→ petición / ← respuesta / ✗ error):
  // evidencia exacta de las llamadas RPC sin modificar la app.
  await context.addInitScript(() => {
    const Orig = Worker;
    window.__workerLog = [];
    const t0 = Date.now();
    let n = 0;
    window.Worker = function (url, opts) {
      const w = new Orig(url, opts);
      const tag = 'w' + (++n) + ':' + String(url).split('/').pop().slice(0, 14);
      window.__workerLog.push({ ms: Date.now() - t0, ev: 'create', tag, msg: String(opts?.type ?? '') });
      const origPost = w.postMessage.bind(w);
      w.postMessage = function (msg, transfer) {
        let s; try { s = JSON.stringify(msg, (k, v) => (v instanceof Blob ? `Blob(${v.size}B)` : v)).slice(0, 160); } catch { s = '?'; }
        window.__workerLog.push({ ms: Date.now() - t0, ev: '→', tag, msg: s });
        return origPost(msg, transfer);
      };
      w.addEventListener('message', (ev) => {
        let s; try { s = JSON.stringify(ev.data, (k, v) => (v instanceof Blob ? `Blob(${v.size}B,${v.width ?? ''}x${v.height ?? ''})` : v)).slice(0, 160); } catch { s = '?'; }
        window.__workerLog.push({ ms: Date.now() - t0, ev: '←', tag, msg: s });
      });
      w.addEventListener('error', (ev) => window.__workerLog.push({ ms: Date.now() - t0, ev: 'ERR', tag, msg: ev.message || '(sin mensaje)' }));
      return w;
    };
  });

  /** Conecta la captura de consola/red de una página a los buckets comunes. */
  const wire = (page, tag) => {
    page.on('console', (m) => consoleMsgs.push({ page: tag, type: m.type(), text: m.text(), location: m.location() }));
    page.on('pageerror', (e) => pageErrors.push({ page: tag, message: e.message, stack: e.stack }));
    page.on('requestfailed', (r) => failedRequests.push({ page: tag, url: r.url(), error: r.failure()?.errorText ?? '?' }));
    page.on('response', (r) => {
      if (r.status() >= 400) badResponses.push({ page: tag, status: r.status(), url: r.url() });
    });
  };

  const page = await context.newPage();
  wire(page, 'principal');

  const docTitle = { v: '' };

  /* ============ 1) Carga de la app + serviceWorker.ready ============ */
  try {
    await page.goto(BASE, { waitUntil: 'networkidle', timeout: 60_000 });
    await page.getByRole('heading', { name: 'Documentos' }).waitFor({ state: 'visible', timeout: 30_000 });

    const sw = await page.evaluate(async () => {
      const timeout = (ms) => new Promise((_, rej) => setTimeout(() => rej(new Error('timeout SW')), ms));
      try {
        const reg = await Promise.race([navigator.serviceWorker.ready, timeout(30_000)]);
        const cacheKeys = await caches.keys();
        const precache = cacheKeys.find((k) => k.startsWith('workbox-precache'));
        const urls = precache ? (await (await caches.open(precache)).keys()).map((r) => new URL(r.url).pathname) : [];
        return {
          scope: reg.scope,
          state: reg.active ? reg.active.state : null,
          controller: !!navigator.serviceWorker.controller,
          entradasPrecache: urls.length,
          tieneTesseract: urls.some((u) => u.includes('tesseract/worker.min.js'))
        };
      } catch (e) {
        return { error: String(e.message ?? e) };
      }
    });
    check(
      '1. App carga y navigator.serviceWorker.ready (precache con tesseract)',
      !!sw.state && sw.tieneTesseract === true,
      `scope=${sw.scope ?? 'n/a'} state=${sw.state ?? sw.error ?? 'n/a'} controller=${sw.controller ?? false}; entradas en precache=${sw.entradasPrecache ?? 'n/a'}; tesseract/worker.min.js precacheado=${sw.tieneTesseract ?? 'n/a'}`
    );
    await shot(page, 'biblioteca-inicial');
  } catch (e) {
    fail('1. App carga y navigator.serviceWorker.ready', e);
    await shot(page, 'FAIL-01-carga');
  }

  /* ============ 2) Importar imagen (canvas → input file) ============ */
  try {
    const injected = await injectTestImage(page);
    await page.getByRole('button', { name: 'Aplicar recorte' }).waitFor({ state: 'visible', timeout: 60_000 });
    const cropTitle = await page.locator('header h1').first().textContent();
    check('2. Imagen de prueba importada vía input[file] → pantalla de recorte', cropTitle?.includes('Ajustar bordes'), `TopBar="${cropTitle}"; PNG generado en el navegador con canvas ${injected.w}x${injected.h} (${injected.size} bytes) e inyectado por DataTransfer`);
    await shot(page, 'recorte-inicial');
  } catch (e) {
    fail('2. Importar imagen vía input[file]', e);
    await shot(page, 'FAIL-02-importar');
  }

  /* ============ 3) Recorte: Automático + Aplicar recorte ============ */
  let cropOk = false;
  try {
    await page.getByRole('button', { name: 'Automático' }).click();
    const detecting = page.getByText('Detectando documento…');
    await detecting.waitFor({ state: 'visible', timeout: 15_000 }).catch(() => {});
    await detecting.waitFor({ state: 'hidden', timeout: 180_000 });
    await sleep(1500); // el toast del resultado de la detección dura 4 s: capturarlo
    await drainToasts(page, allToasts);
    await shot(page, 'recorte-automatico');

    await page.getByRole('button', { name: 'Aplicar recorte' }).click();
    await sleep(3000); // capturar el toast inmediato del resultado del warp
    await drainToasts(page, allToasts);
    const processing = page.getByText('Procesando…');
    await processing.waitFor({ state: 'visible', timeout: 15_000 }).catch(() => {});
    await processing.waitFor({ state: 'hidden', timeout: 180_000 });
    await page.getByRole('button', { name: 'Exportar PDF' }).waitFor({ state: 'visible', timeout: 120_000 });
    docTitle.v = (await page.locator('header h1').first().textContent()) ?? '';
    const pageCards = await page.getByRole('button', { name: 'Página 1' }).count();
    cropOk = true;
    check('3. Recorte aplicado (Automático + Aplicar recorte) → editor de documento', pageCards > 0, `TopBar="${docTitle.v}", tarjetas de página=${pageCards}; sin sembrado de IndexedDB: warpPerspective guardó la página ready y navegó al documento`);
    await shot(page, 'documento-tras-recorte');
  } catch (e) {
    await drainToasts(page, allToasts);
    const stillCrop = (await page.getByRole('button', { name: 'Aplicar recorte' }).count()) > 0;
    const errToasts = allToasts.filter((t) => t.error).map((t) => t.text);
    const wlog = await page.evaluate(() => window.__workerLog ?? []).catch(() => []);
    const warpLog = wlog.filter((l) => l.msg?.includes('detect.warp') || l.tag?.includes('detect'));
    fs.writeFileSync(path.join(ART, 'worker-log-recorte.json'), JSON.stringify(wlog, null, 2), 'utf8');
    check(
      '3. Recorte aplicado (Automático + Aplicar recorte) → editor de documento',
      false,
      `la app sigue en la pantalla de recorte (${stillCrop}); toasts de error: ${JSON.stringify(errToasts)}; log RPC del worker: ${JSON.stringify(warpLog)}; excepción: ${String(e?.message ?? e).split('\n')[0]}`
    );
    await shot(page, 'FAIL-03-recorte');
  }

  /* ============ 3b) Respaldo (SOLO con E2E_ALLOW_SEED=1) ============
   * Desactivado por defecto: el flujo real debe pasar sin siembras.
   * Si se activa, siembra el estado exacto que CropScreen.handleApply habría
   * escrito tras un warpPerspective exitoso y continúa por la UI real. */
  if (!cropOk && ALLOW_SEED) {
    try {
      const seeded = await page.evaluate(async () => {
        const openDb = () => new Promise((res, rej) => { const r = indexedDB.open('escanpro'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
        const db = await openDb();
        const pages = await new Promise((res, rej) => {
          const req = db.transaction('pages', 'readonly').objectStore('pages').getAll();
          req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error);
        });
        if (pages.length === 0) return { seeded: false, motivo: 'sin páginas' };
        const p = pages[0];
        if (p.status === 'ready' && p.processedBlob) return { seeded: false, motivo: 'ya ready' };
        const bmp = await createImageBitmap(p.originalBlob);
        const sx = Math.round(bmp.width * 0.1), sy = Math.round(bmp.height * 0.065);
        const sw = Math.round(bmp.width * 0.8), sh = Math.round(bmp.height * 0.87);
        const cnv = document.createElement('canvas');
        cnv.width = sw; cnv.height = sh;
        cnv.getContext('2d').drawImage(bmp, sx, sy, sw, sh, 0, 0, sw, sh);
        const processedBlob = await new Promise((r) => cnv.toBlob(r, 'image/jpeg', 0.92));
        const f = Math.min(1, 512 / Math.max(sw, sh));
        const tcnv = document.createElement('canvas');
        tcnv.width = Math.max(1, Math.round(sw * f));
        tcnv.height = Math.max(1, Math.round(sh * f));
        tcnv.getContext('2d').drawImage(cnv, 0, 0, tcnv.width, tcnv.height);
        const thumbBlob = await new Promise((r) => tcnv.toBlob(r, 'image/jpeg', 0.85));
        await new Promise((res, rej) => {
          const tx = db.transaction('pages', 'readwrite');
          tx.objectStore('pages').put({
            ...p, status: 'ready', processedBlob, processedWidth: sw, processedHeight: sh,
            corners: [{ x: 0, y: 0 }, { x: bmp.width, y: 0 }, { x: bmp.width, y: bmp.height }, { x: 0, y: bmp.height }],
            thumbBlob
          });
          tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error);
        });
        return { seeded: true, procesada: `${sw}x${sh} jpeg ${processedBlob.size}B` };
      });
      await page.locator('header button[aria-label="Atrás"]').first().click();
      await page.getByRole('heading', { name: 'Documentos' }).waitFor({ state: 'visible', timeout: 30_000 });
      await page.waitForTimeout(800);
      await page.locator('main [role="button"]').first().click();
      await page.getByRole('button', { name: 'Exportar PDF' }).waitFor({ state: 'visible', timeout: 30_000 });
      docTitle.v = (await page.locator('header h1').first().textContent()) ?? '';
      check(
        '3b. Continuación del flujo con página sembrada por el test (el paso 3 está roto por bug de código)',
        seeded.seeded === true,
        `seedReadyPage: ${JSON.stringify(seeded)}; documento abierto por UI: "${docTitle.v}". Los pasos 4-6 se verifican sobre este estado (la app no fue modificada).`
      );
      await shot(page, 'documento-sembrado');
      cropOk = true;
    } catch (e) {
      fail('3b. Siembra de estado para continuar el flujo', e);
      await shot(page, 'FAIL-03b-siembra');
    }
  }

  /* ============ 4) Página: visor + Magic Color + OCR spa ============ */
  let ocrText = '';
  let ocrOk = false;
  if (cropOk) {
    try {
      await page.getByRole('button', { name: 'Página 1' }).click();
      await page.getByText('Magic Color').waitFor({ state: 'visible', timeout: 30_000 });

      // 4a) el visor muestra la imagen
      let shownAt = -1;
      for (let i = 0; i < 20; i++) {
        if (await page.locator('main img').isVisible()) { shownAt = i; break; }
        await sleep(1000);
      }
      check(
        '4a. El visor de página muestra la imagen',
        shownAt >= 0,
        shownAt >= 0 ? `imagen visible tras ~${shownAt + 1} s (render del filtro "original" en el worker)` : 'la imagen nunca llegó a mostrarse en 20 s'
      );
      await shot(page, 'visor-pagina');

      // 4b) filtro Magic Color
      await page.getByText('Magic Color').click();
      await sleep(2500);
      const magicVisible = await page.locator('main img').isVisible();
      check('4b. Filtro Magic Color aplicado y visible en el visor', magicVisible, `imagen re-renderizada visible=${magicVisible} (con el fix de boxBlurPlane el fondo ya no se oscurece)`);
      await shot(page, 'filtro-magic-color');

      // 4c) OCR spa (primera vez: descarga tessdata ~10 MB)
      const { res, texto } = await runOcrSpa(page, 300_000, allToasts);
      await drainToasts(page, allToasts);
      await shot(page, 'ocr-resultado');
      ocrText = texto;
      ocrOk = texto.length > 0;
      if (ocrOk) fs.writeFileSync(path.join(ART, 'ocr-texto-extraido.txt'), ocrText, 'utf8');
      const hits = ['FACTURA', 'Cliente', 'TOTAL', 'IVA', 'Fecha', 'CIF'].filter((k) => ocrText.toLowerCase().includes(k.toLowerCase()));
      check(
        '4c. OCR spa ejecutado tras Magic Color extrae texto',
        ocrOk && hits.length >= 2,
        ocrOk
          ? `${ocrText.length} caracteres; palabras clave reconocidas: [${hits.join(', ')}]; texto en artifacts/ocr-texto-extraido.txt`
          : `resultado: ${res} (sin texto reconocido)`
      );
    } catch (e) {
      fail('4. Visor + filtro Magic Color + OCR spa', e);
      await drainToasts(page, allToasts);
      await shot(page, 'FAIL-04-ocr');
    }
  } else {
    check('4. Visor + filtro Magic Color + OCR spa', false, 'omitido: el recorte falló y no hay página ready (re-ejecutar con E2E_ALLOW_SEED=1 solo para diagnóstico)');
  }

  /* ============ 5) Exportar PDF: estimación + Descargar ============ */
  if (cropOk) {
    try {
      const backCount = await page.locator('header button[aria-label="Atrás"]').count();
      if (backCount > 0) await page.locator('header button[aria-label="Atrás"]').first().click();
      await page.getByRole('button', { name: 'Exportar PDF' }).waitFor({ state: 'visible', timeout: 30_000 });
      await page.getByRole('button', { name: 'Exportar PDF' }).click();
      await page.getByText('Tamaño estimado').waitFor({ state: 'visible', timeout: 30_000 });

      const estimating = page.getByText('Calculando…');
      await estimating.waitFor({ state: 'visible', timeout: 15_000 }).catch(() => {});
      await estimating.waitFor({ state: 'hidden', timeout: 180_000 });
      const estText = await page.locator('span:has-text("≈")').first().textContent();
      const m = /≈\s*([\d.,]+)\s*(B|KB|MB)/.exec(estText ?? '');
      let bytes = 0;
      if (m) {
        const n = parseFloat(m[1].replace(/\.(?=\d{3}\b)/g, '').replace(',', '.'));
        bytes = m[2] === 'MB' ? n * 1024 * 1024 : m[2] === 'KB' ? n * 1024 : n;
      }
      check('5a. Tamaño estimado del PDF > 0', bytes > 0, `texto mostrado: "${estText?.trim()}" ≈ ${Math.round(bytes)} bytes`);
      await shot(page, 'exportar-pdf');

      const [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 120_000 }),
        page.getByRole('button', { name: 'Descargar', exact: true }).click()
      ]);
      const pdfPath = path.join(ART, 'documento-prueba.pdf');
      await download.saveAs(pdfPath);
      const buf = fs.readFileSync(pdfPath);
      const head = buf.subarray(0, 5).toString('latin1');
      const size = buf.length;
      const tail = buf.subarray(-64).toString('latin1');
      const pdfVal = await validatePdf(pdfPath);
      const textoOk = /FACTURA/i.test(pdfVal.texto ?? '');
      const pdfOk = head.startsWith('%PDF-') && size > 0 && (pdfVal.paginas ?? 0) >= 1 && textoOk;
      check(
        '5b. "Descargar" produce un PDF real y válido (con capa de texto OCR)',
        pdfOk,
        `${download.suggestedFilename()} → artifacts/documento-prueba.pdf; cabecera="${head}"; tamaño=${size} bytes; EOF=${tail.includes('%%EOF')}; pdfjs: ${JSON.stringify(pdfVal)}`
      );
      await drainToasts(page, allToasts);
    } catch (e) {
      fail('5. Exportar PDF (estimación + descarga)', e);
      await drainToasts(page, allToasts);
      await shot(page, 'FAIL-05-exportar');
    }
  } else {
    check('5. Exportar PDF (estimación + descarga)', false, 'omitido: sin páginas listas');
  }

  /* ============ 6) Recargar: persistencia en IndexedDB ============ */
  try {
    await page.reload({ waitUntil: 'networkidle' });
    await page.getByRole('heading', { name: 'Documentos' }).waitFor({ state: 'visible', timeout: 30_000 });
    await page.waitForTimeout(1200);
    const cardBefore = docTitle.v.trim();
    let cardFound = false;
    if (cardBefore) {
      cardFound = (await page.locator(`main [role="button"][aria-label="${cardBefore}"]`).count()) > 0;
      if (!cardFound) cardFound = (await page.locator('main [role="button"]').count()) > 0;
    } else {
      cardFound = (await page.locator('main [role="button"]').count()) > 0;
    }
    const idb = await page.evaluate(async () => {
      const openReq = indexedDB.open('escanpro');
      return await new Promise((resolve) => {
        openReq.onsuccess = () => {
          const db = openReq.result;
          const out = { stores: Array.from(db.objectStoreNames) };
          let pending = 2;
          const done = () => resolve(out);
          const cnt = (store, key) => {
            const req = db.transaction(store, 'readonly').objectStore(store).count();
            req.onsuccess = () => { out[key] = req.result; if (--pending === 0) done(); };
            req.onerror = () => { out[key] = 'error'; if (--pending === 0) done(); };
          };
          cnt('docs', 'docs');
          cnt('pages', 'pages');
        };
        openReq.onerror = () => resolve({ error: 'indexedDB.open falló' });
      });
    });
    check(
      '6. Recarga: el documento persiste en la biblioteca (IndexedDB)',
      cardFound && idb.docs > 0 && idb.pages > 0,
      `tarjeta visible=${cardFound}; IndexedDB escanpro: docs=${idb.docs} pages=${idb.pages} stores=[${(idb.stores ?? []).join(',')}]`
    );
    await shot(page, 'persistencia-tras-recarga');
  } catch (e) {
    fail('6. Persistencia tras recarga', e);
    await shot(page, 'FAIL-06-persistencia');
  }

  /* ============ 7) Ajustes → exportar backup ZIP ============ */
  let zipPath = '';
  try {
    await page.locator('header button[aria-label="Ajustes"]').click();
    await page.getByRole('heading', { name: 'Ajustes' }).waitFor({ state: 'visible', timeout: 30_000 });
    await shot(page, 'ajustes');

    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 120_000 }),
      page.getByRole('button', { name: 'Exportar biblioteca (ZIP)' }).click()
    ]);
    zipPath = path.join(ART, 'backup-prueba.zip');
    await download.saveAs(zipPath);
    const buf = new Uint8Array(fs.readFileSync(zipPath));
    const isZip = buf[0] === 0x50 && buf[1] === 0x4b;
    let manifest = null;
    let ficherosPagina = 0;
    if (isZip) {
      const unzipped = unzipSync(buf);
      if (unzipped['manifest.json']) {
        manifest = JSON.parse(new TextDecoder().decode(unzipped['manifest.json']));
        fs.writeFileSync(path.join(ART, 'backup-manifest.json'), unzipped['manifest.json'], 'utf8');
      }
      ficherosPagina = Object.keys(unzipped).filter((k) => k.startsWith('pages/')).length;
    }
    check(
      '7. Ajustes accesible (engranaje) y backup ZIP válido (PK + manifest.json + blobs)',
      isZip && !!manifest && manifest.app === 'escanpro' && ficherosPagina > 0,
      `ZIP=${buf.length} bytes; PK=${isZip}; manifest.app="${manifest?.app ?? '—'}" version=${manifest?.version ?? '—'} docs=${manifest?.docs?.length ?? '—'} pages=${manifest?.pages?.length ?? '—'}; ficheros bajo pages/: ${ficherosPagina}; manifest en artifacts/backup-manifest.json`
    );
    await drainToasts(page, allToasts);
  } catch (e) {
    fail('7. Ajustes → exportar backup ZIP', e);
    await drainToasts(page, allToasts);
    await shot(page, 'FAIL-07-backup');
  }

  /* ============ 8) Importar backup en un contexto limpio ============ */
  if (zipPath && fs.existsSync(zipPath)) {
    try {
      // Página nueva del mismo contexto; ANTES de que arranque la app se borra
      // la IndexedDB 'escanpro' (sin conexiones abiertas aún) → arranque limpio.
      const page2 = await context.newPage();
      wire(page2, 'limpio');
      await page2.addInitScript(() => {
        try { indexedDB.deleteDatabase('escanpro'); } catch { /* ignore */ }
      });
      await page2.goto(BASE, { waitUntil: 'networkidle' });
      await page2.getByRole('heading', { name: 'Documentos' }).waitFor({ state: 'visible', timeout: 30_000 });
      await page2.waitForTimeout(1500);
      const vacia = (await page2.locator('main [role="button"]').count()) === 0;

      await page2.locator('header button[aria-label="Ajustes"]').click();
      await page2.getByRole('heading', { name: 'Ajustes' }).waitFor({ state: 'visible', timeout: 30_000 });
      await page2.locator('input[type="file"][accept=".zip,application/zip"]').setInputFiles(zipPath);
      await page2.waitForTimeout(3000);
      await drainToasts(page2, allToasts);
      const importToast = allToasts.filter((t) => /importada/i.test(t.text)).map((t) => t.text).pop();

      // Volver a la biblioteca y verificar el documento restaurado
      await page2.locator('header button[aria-label="Atrás"]').click();
      await page2.getByRole('heading', { name: 'Documentos' }).waitFor({ state: 'visible', timeout: 30_000 });
      await page2.waitForTimeout(1500);
      const cardRestaurada = (await page2.locator('main [role="button"]').count()) > 0;

      let paginaRestaurada = false;
      if (cardRestaurada) {
        await page2.locator('main [role="button"]').first().click();
        await page2.getByRole('button', { name: 'Exportar PDF' }).waitFor({ state: 'visible', timeout: 30_000 });
        paginaRestaurada = (await page2.getByRole('button', { name: 'Página 1' }).count()) > 0;
      }
      check(
        '8. Importar backup en un contexto limpio restaura la biblioteca',
        vacia && cardRestaurada && paginaRestaurada,
        `biblioteca vacía tras borrar IndexedDB=${vacia}; toast: ${JSON.stringify(importToast ?? null)}; documento restaurado=${cardRestaurada}; página 1 accesible=${paginaRestaurada}`
      );
      await shot(page2, 'backup-importado-limpio');
      await page2.close();
    } catch (e) {
      fail('8. Importar backup en un contexto limpio', e);
      await shot(page, 'FAIL-08-import-backup');
    }
  } else {
    check('8. Importar backup en un contexto limpio', false, 'omitido: no se obtuvo el ZIP del paso 7');
  }

  /* ============ Consola y limpieza ============ */
  fs.writeFileSync(path.join(ART, 'console.json'), JSON.stringify({
    consoleMsgs, pageErrors, badResponses, failedRequests, toasts: allToasts
  }, null, 2), 'utf8');

  const consoleErrors = consoleMsgs.filter((m) => m.type === 'error');
  const summary = {
    fecha: new Date().toISOString(),
    base: BASE,
    duracionMs: Date.now() - t0,
    resultados: results,
    consola: { errores: consoleErrors, pageErrors, respuestas4xx5xx: badResponses, peticionesFallidas: failedRequests, toasts: allToasts }
  };
  fs.writeFileSync(path.join(ART, 'resultado-e2e.json'), JSON.stringify(summary, null, 2), 'utf8');

  console.log('\n──────── RESUMEN ────────');
  for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}`);
  console.log(`\nErrores console.error: ${consoleErrors.length}; pageerror: ${pageErrors.length}`);
  for (const e of consoleErrors) console.log(`  [console.error] ${e.text} (${e.location?.url ?? ''})`);
  for (const e of pageErrors) console.log(`  [pageerror] ${e.message}`);

  await browser.close();

  const allOk = results.every((r) => r.ok) && consoleErrors.length === 0 && pageErrors.length === 0;
  console.log(`\nRESULTADO GLOBAL: ${allOk ? 'PASS ✓' : 'FAIL ✗'}`);
  process.exit(allOk ? 0 : 1);
}

main().catch((e) => {
  console.error('FALLO DEL PROPIO TEST:', e);
  process.exit(2);
});
