/**
 * Probe diagnóstico del paso OCR (paso 4b del flujo).
 * Importa + siembra estado 'ready', abre la página, aplica Magic Color,
 * lanza OCR spa y muestrea cada 500 ms: visor (¿hay imagen?), barra de
 * progreso OCR, toasts con timestamp. Vuelca un log completo.
 */
import { chromium } from 'playwright-core';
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
page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 300)));

await page.goto(BASE, { waitUntil: 'networkidle' });
await page.getByRole('heading', { name: 'Documentos' }).waitFor({ timeout: 20000 });

await page.evaluate(async () => {
  const W = 1240, H = 1754;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const x = c.getContext('2d');
  x.fillStyle = '#262a31'; x.fillRect(0, 0, W, H);
  x.save();
  x.shadowColor = 'rgba(0,0,0,0.55)'; x.shadowBlur = 28; x.shadowOffsetY = 14;
  x.beginPath(); x.moveTo(165, 175); x.lineTo(1115, 115); x.lineTo(1085, 1605); x.lineTo(125, 1645); x.closePath();
  x.fillStyle = '#f7f6f2'; x.fill(); x.restore();
  x.fillStyle = '#14161a';
  x.font = 'bold 72px Arial'; x.fillText('FACTURA 2025-041', 250, 430);
  x.font = '46px Arial';
  ['Cliente: Maria Garcia Lopez', 'CIF: B12345678', 'TOTAL: 1.210,00 EUR'].forEach((l, i) => x.fillText(l, 258, 560 + i * 92));
  const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
  const dt = new DataTransfer();
  dt.items.add(new File([blob], 'prueba.png', { type: 'image/png' }));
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
});

await page.locator('header button[aria-label="Atrás"]').first().click();
await page.waitForTimeout(600);
await page.locator('main [role="button"]').first().click();
await page.getByRole('button', { name: 'Exportar PDF' }).waitFor({ state: 'visible', timeout: 30000 });
await page.getByRole('button', { name: 'Página 1' }).click();

// esperar a que la imagen se muestre (render 'original')
await page.locator('main img').waitFor({ state: 'visible', timeout: 60000 });
console.log('VISOR: imagen original visible');

await page.getByText('Magic Color').click();
await page.waitForTimeout(6000); // render magic
const magicShown = (await page.locator('main img').count()) > 0;
console.log('VISOR tras Magic Color: img presente =', magicShown);

// instrumentación: muestreo cada 500 ms
await page.evaluate(() => {
  window.__log = [];
  const t0 = Date.now();
  window.__sample = () => {
    const img = document.querySelector('main img');
    const bar = document.querySelector('main section .h-2 > div');
    const barW = bar ? bar.style.width : null;
    const toasts = Array.from(document.querySelectorAll('div.pointer-events-none.fixed button')).map((b) => (b.textContent ?? '').trim());
    const status = Array.from(document.querySelectorAll('main section p')).map((p) => (p.textContent ?? '').trim()).filter((t) => t && t.length < 80).slice(0, 3);
    window.__log.push({ ms: Date.now() - t0, img: !!img, imgSrc: img ? img.src.slice(-12) : null, barW, toasts, status });
  };
  window.__timer = setInterval(window.__sample, 500);
});

// lanzar OCR
await page.locator('main button:text-is("OCR")').click();
await page.getByText('Idioma OCR').waitFor({ state: 'visible', timeout: 15000 });
await page.getByRole('button', { name: 'Aceptar' }).click();
console.log('OCR lanzado, muestreando 240 s…');

await page.waitForTimeout(240000);
const log = await page.evaluate(() => { clearInterval(window.__timer); return window.__log; });

// comprimir el log: solo cambios
let prev = '';
console.log('== LOG OCR (solo cambios) ==');
for (const s of log) {
  const key = JSON.stringify([s.img, s.imgSrc, s.barW, s.toasts, s.status]);
  if (key !== prev) {
    console.log(`+${String(s.ms).padStart(6)}ms img=${s.img} src=…${s.imgSrc ?? '—'} barra=${s.barW ?? '—'} toasts=${JSON.stringify(s.toasts)} estado=${JSON.stringify(s.status)}`);
    prev = key;
  }
}
await page.screenshot({ path: path.join(__dirname, 'artifacts', 'probe-ocr-final.png'), fullPage: true });
await browser.close();
