/**
 * Probe del render del visor de página en el flujo real: importa + siembra,
 * abre doc → Página 1, y muestrea cada 2 s el DOM del visor (¿spinner?, ¿img?,
 * ¿naturalWidth?, caja contenedora, toasts) durante 40 s. Luego lanza Magic
 * Color y OCR con muestreo y vuelca todo el log.
 */
import { chromium } from 'playwright-core';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:4173';

const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--disable-dev-shm-usage'] });
const context = await browser.newContext({ viewport: { width: 430, height: 900 } });
const page = await context.newPage();
page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 300)));
page.on('console', (m) => console.log(`[console.${m.type()}]`, m.text().slice(0, 200)));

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
const seed = await page.evaluate(async () => {
  const db = await new Promise((res, rej) => { const r = indexedDB.open('escanpro'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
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
  return { sw, sh, blobSize: processedBlob.size };
});
console.log('SEED:', JSON.stringify(seed));

await page.evaluate(() => {
  window.__log = [];
  const t0 = Date.now();
  window.__sample = (tag) => {
    const stage = document.querySelector('main > div > div')?.closest('div');
    const spinners = document.querySelectorAll('main .animate-spin').length;
    const img = document.querySelector('main img');
    const stageBox = document.querySelector('main .flex.items-center.justify-center');
    const toasts = Array.from(document.querySelectorAll('div.pointer-events-none.fixed button')).map((b) => (b.textContent ?? '').trim());
    window.__log.push({
      ms: Date.now() - t0, tag,
      spinners,
      img: !!img,
      imgInfo: img ? { nw: img.naturalWidth, complete: img.complete, w: img.clientWidth, h: img.clientHeight } : null,
      stageBox: stageBox ? `${stageBox.clientWidth}x${stageBox.clientHeight}` : null,
      h1: document.querySelector('header h1')?.textContent ?? null,
      toasts
    });
  };
  window.__timer = setInterval(() => window.__sample('poll'), 2000);
});

await page.locator('header button[aria-label="Atrás"]').first().click();
await page.waitForTimeout(600);
await page.locator('main [role="button"]').first().click();
await page.getByRole('button', { name: 'Exportar PDF' }).waitFor({ state: 'visible', timeout: 30000 });
await page.evaluate(() => window.__sample('doc-editor'));
await page.getByRole('button', { name: 'Página 1' }).click();
console.log('muestreando visor 40 s…');
await page.waitForTimeout(40000);

await page.getByText('Magic Color').click().catch(async (e) => {
  console.log('click Magic Color falló:', String(e).split('\n')[0]);
});
await page.waitForTimeout(8000);
await page.evaluate(() => window.__sample('post-magic'));

// OCR
await page.locator('main button:text-is("OCR")').click().catch(() => {});
await page.waitForTimeout(2000);
await page.getByRole('button', { name: 'Aceptar' }).click().catch(() => {});
console.log('OCR lanzado; muestreando 180 s…');
await page.waitForTimeout(180000);

const log = await page.evaluate(() => { clearInterval(window.__timer); return window.__log; });
let prev = '';
for (const s of log) {
  const key = JSON.stringify([s.tag, s.spinners, s.img, s.imgInfo, s.stageBox, s.h1, s.toasts]);
  if (key !== prev) {
    console.log(`+${String(s.ms).padStart(6)}ms [${s.tag}] h1=${s.h1} spinners=${s.spinners} img=${s.img} info=${JSON.stringify(s.imgInfo)} stageBox=${s.stageBox} toasts=${JSON.stringify(s.toasts)}`);
    prev = key;
  }
}
await page.screenshot({ path: path.join(__dirname, 'artifacts', 'probe-render-final.png'), fullPage: true });
await browser.close();
