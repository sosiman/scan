/**
 * Probe instrumentado: envuelve window.Worker en un addInitScript (sin tocar
 * la app) y registra → postMessage, ← respuesta, ✗ error de cada worker
 * durante el flujo real hasta el visor de página. Vuelca el registro completo.
 */
import { chromium } from 'playwright-core';

const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:4173';
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--disable-dev-shm-usage'] });
const context = await browser.newContext({ viewport: { width: 430, height: 900 } });
const page = await context.newPage();
page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 200)));

await page.addInitScript(() => {
  const Orig = Worker;
  window.__wlog = [];
  let n = 0;
  window.Worker = function (url, opts) {
    const w = new Orig(url, opts);
    const tag = String(url).split('/').pop() + '#' + (++n);
    window.__wlog.push({ t: Date.now(), ev: 'create', tag, url: String(url), type: opts?.type });
    const origPost = w.postMessage.bind(w);
    w.postMessage = function (msg, transfer) {
      let s;
      try { s = JSON.stringify(msg, (k, v) => (v instanceof Blob ? `Blob(${v.size}B ${v.type})` : v)).slice(0, 150); }
      catch { s = '(no serializable)'; }
      window.__wlog.push({ t: Date.now(), ev: '→', tag, msg: s });
      return origPost(msg, transfer);
    };
    w.addEventListener('message', (ev) => {
      let s;
      try { s = JSON.stringify(ev.data, (k, v) => (v instanceof Blob ? `Blob(${v.size}B ${v.type})` : v))?.slice(0, 150); }
      catch { s = '(no serializable)'; }
      window.__wlog.push({ t: Date.now(), ev: '←', tag, msg: s });
    });
    w.addEventListener('error', (ev) => {
      window.__wlog.push({ t: Date.now(), ev: 'ERR', tag, msg: ev.message || '(sin mensaje)' });
    });
    return w;
  };
});

await page.goto(BASE, { waitUntil: 'networkidle' });
await page.getByRole('heading', { name: 'Documentos' }).waitFor({ timeout: 20000 });

await page.evaluate(async () => {
  const W = 1240, H = 1754;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const x = c.getContext('2d');
  x.fillStyle = '#262a31'; x.fillRect(0, 0, W, H);
  x.beginPath(); x.moveTo(165, 175); x.lineTo(1115, 115); x.lineTo(1085, 1605); x.lineTo(125, 1645); x.closePath();
  x.fillStyle = '#f7f6f2'; x.fill();
  x.fillStyle = '#14161a'; x.font = 'bold 72px Arial'; x.fillText('FACTURA 2025-041', 250, 430);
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
  const db = await new Promise((res, rej) => { const r = indexedDB.open('escanpro'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const pages = await new Promise((res, rej) => {
    const req = db.transaction('pages', 'readonly').objectStore('pages').getAll();
    req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error);
  });
  const p = pages[0];
  const bmp = await createImageBitmap(p.originalBlob);
  const sw = Math.round(bmp.width * 0.8), sh = Math.round(bmp.height * 0.87);
  const cnv = document.createElement('canvas');
  cnv.width = sw; cnv.height = sh;
  cnv.getContext('2d').drawImage(bmp, Math.round(bmp.width * 0.1), Math.round(bmp.height * 0.065), sw, sh, 0, 0, sw, sh);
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
console.log('en PageView; esperando 45 s…');
await page.waitForTimeout(45000);

const log = await page.evaluate(() => window.__wlog);
const t0 = log.length ? log[0].t : Date.now();
console.log('== REGISTRO DE WORKERS ==');
for (const e of log) {
  const dt = ((e.t - t0) / 1000).toFixed(1);
  console.log(`  +${dt}s [${e.tag}] ${e.ev} ${e.msg ?? ''}${e.url ? ' url=' + e.url : ''}`);
}
const stage = await page.evaluate(() => ({
  img: !!document.querySelector('main img'),
  spinners: document.querySelectorAll('main .animate-spin').length
}));
console.log('visor:', JSON.stringify(stage));
await browser.close();
