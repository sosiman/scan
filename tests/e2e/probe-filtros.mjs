/**
 * Probe diagnóstico del worker de filtros (paso 4 del flujo).
 * 1) Importa imagen + siembra estado 'ready' (igual que flow.spec.mjs).
 * 2) Captura TODOS los toasts (polling 150 ms) con timestamp.
 * 3) Entra al editor de página y espera 25 s → vuelca toasts.
 * 4) Prueba el chunk compilado del worker de filtros directamente:
 *    new Worker('/assets/filters.worker-*.js', {type:'module'}) + sobre RPC.
 */
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:4173';

const browser = await chromium.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: true,
  args: ['--disable-dev-shm-usage']
});
const context = await browser.newContext({ viewport: { width: 430, height: 900 } });
const page = await context.newPage();
page.on('console', (m) => console.log(`[console.${m.type()}]`, m.text().slice(0, 200)));
page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 300)));

await page.goto(BASE, { waitUntil: 'networkidle' });
await page.getByRole('heading', { name: 'Documentos' }).waitFor({ timeout: 20000 });

// 1) importar + sembrar
await page.evaluate(async () => {
  const W = 1240, H = 1754;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const x = c.getContext('2d');
  x.fillStyle = '#262a31'; x.fillRect(0, 0, W, H);
  x.save();
  x.shadowColor = 'rgba(0,0,0,0.55)'; x.shadowBlur = 28; x.shadowOffsetY = 14;
  const quad = [[165, 175], [1115, 115], [1085, 1605], [125, 1645]];
  x.beginPath(); x.moveTo(165, 175); x.lineTo(1115, 115); x.lineTo(1085, 1605); x.lineTo(125, 1645); x.closePath();
  x.fillStyle = '#f7f6f2'; x.fill(); x.restore();
  x.fillStyle = '#14161a';
  x.font = 'bold 72px Arial'; x.fillText('FACTURA 2025-041', 250, 430);
  x.font = '46px Arial';
  ['Cliente: Maria Garcia Lopez', 'CIF: B12345678', 'TOTAL: 1.210,00 EUR'].forEach((l, i) => x.fillText(l, 258, 560 + i * 92));
  const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
  const file = new File([blob], 'prueba.png', { type: 'image/png' });
  const dt = new DataTransfer(); dt.items.add(file);
  const input = document.querySelector('input[type=file][accept^="image"]');
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
});
await page.getByRole('button', { name: 'Aplicar recorte' }).waitFor({ timeout: 30000 });
await page.evaluate(async () => {
  const openDb = () => new Promise((res, rej) => { const r = indexedDB.open('escanpro'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const db = await openDb();
  const pages = await new Promise((res, rej) => {
    const req = db.transaction('pages', 'readonly').objectStore('pages').getAll();
    req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error);
  });
  const p = pages[0];
  const bmp = await createImageBitmap(p.originalBlob);
  const sx = Math.round(bmp.width * 0.1), sy = Math.round(bmp.height * 0.065);
  const sw = Math.round(bmp.width * 0.8), sh = Math.round(bmp.height * 0.87);
  const cnv = document.createElement('canvas');
  cnv.width = sw; cnv.height = sh;
  cnv.getContext('2d').drawImage(bmp, sx, sy, sw, sh, 0, 0, sw, sh);
  const processedBlob = await new Promise((r) => cnv.toBlob(r, 'image/jpeg', 0.92));
  await new Promise((res, rej) => {
    const tx = db.transaction('pages', 'readwrite');
    tx.objectStore('pages').put({ ...p, status: 'ready', processedBlob, processedWidth: sw, processedHeight: sh, corners: [{x:0,y:0},{x:bmp.width,y:0},{x:bmp.width,y:bmp.height},{x:0,y:bmp.height}] });
    tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error);
  });
  return { processedBlob: processedBlob.size };
});

// captor de toasts
await page.evaluate(() => {
  window.__toastsLog = [];
  window.__toastPoll = setInterval(() => {
    document.querySelectorAll('div.pointer-events-none.fixed button').forEach((b) => {
      window.__toastsLog.push({ t: Date.now(), text: (b.textContent ?? '').trim(), err: b.className.includes('bg-red-600') });
    });
  }, 150);
});

// 2) entrar al editor de página
await page.locator('header button[aria-label="Atrás"]').first().click();
await page.waitForTimeout(600);
await page.locator('main [role="button"]').first().click();
await page.waitForTimeout(25000); // dejar que el render filtrado intente trabajar

const toasts1 = await page.evaluate(() => { clearInterval(window.__toastPoll); return window.__toastsLog; });
console.log('== TOASTS en editor de página (25 s) ==');
for (const t of toasts1) console.log(`  +${t.t % 100000}ms err=${t.err} :: ${t.text}`);

const stageState = await page.evaluate(() => {
  const stage = document.querySelector('main div.relative.overflow-hidden');
  const img = document.querySelector('main img');
  return {
    hayContenedorImagen: !!stage,
    hayImg: !!img,
    imgSize: img ? { w: img.width, h: img.height, src: (img.src || '').slice(0, 40) } : null
  };
});
console.log('== ESTADO DEL VISOR ==', JSON.stringify(stageState));

// 3) probar el chunk del worker de filtros directamente
const workerProbe = await page.evaluate(async () => {
  const html = await (await fetch('/')).text();
  // localizar el chunk del worker de filtros en los precacheados del SW
  const swSrc = await (await fetch('/sw.js')).text();
  const m = /url:"(assets\/filters\.worker-[^"]+\.js)"/.exec(swSrc);
  if (!m) return { error: 'chunk filters.worker no encontrado en sw.js' };
  const url = '/' + m[1];
  const log = [];
  try {
    const w = new Worker(url, { type: 'module' });
    w.onerror = (e) => log.push(`worker.onerror: ${e.message || '(sin mensaje)'}`);
    const result = await new Promise((resolve) => {
      const timeout = setTimeout(() => resolve({ res: 'TIMEOUT 20s sin respuesta' }), 20000);
      w.onmessage = (ev) => {
        const d = ev.data;
        if (d && typeof d.id === 'number' && !d.ok === false && d.id === 1) {
          clearTimeout(timeout);
          resolve({ res: d.ok ? { ok: true, blobSize: d.result?.blob?.size, w: d.result?.width, h: d.result?.height } : { ok: false, error: d.error } });
        }
      };
      w.postMessage({ id: 1, method: 'ping', payload: null });
      // ping no existe: respuesta de error = el worker vive
    });
    return { url, log, result };
  } catch (e) {
    return { url, log, error: String(e) };
  }
});
console.log('== PROBE WORKER FILTROS ==', JSON.stringify(workerProbe, null, 1));

await page.screenshot({ path: path.join(__dirname, 'artifacts', 'probe-filtros.png') });
await browser.close();
