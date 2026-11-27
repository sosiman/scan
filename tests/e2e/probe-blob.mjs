/**
 * Probe del blob sembrado (leído de IndexedDB) contra el worker de filtros:
 *  - createImageBitmap en main thread,
 *  - RPC filters.apply con ese blob al chunk real del worker,
 *  - comparación con un blob fresco de canvas.
 */
import { chromium } from 'playwright-core';

const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:4173';
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--disable-dev-shm-usage'] });
const page = await (await browser.newContext({ viewport: { width: 430, height: 900 } })).newPage();
page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 300)));
await page.goto(BASE, { waitUntil: 'networkidle' });
await page.getByRole('heading', { name: 'Documentos' }).waitFor({ timeout: 20000 });

// importar + sembrar (idéntico al e2e)
await page.evaluate(async () => {
  const W = 1240, H = 1754;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const x = c.getContext('2d');
  x.fillStyle = '#262a31'; x.fillRect(0, 0, W, H);
  x.beginPath(); x.moveTo(165, 175); x.lineTo(1115, 115); x.lineTo(1085, 1605); x.lineTo(125, 1645); x.closePath();
  x.fillStyle = '#f7f6f2'; x.fill();
  x.fillStyle = '#14161a'; x.font = 'bold 72px Arial'; x.fillText('FACTURA 2025-041', 250, 430);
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

const res = await page.evaluate(async () => {
  const db = await new Promise((res, rej) => { const r = indexedDB.open('escanpro'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const pages = await new Promise((res, rej) => {
    const req = db.transaction('pages', 'readonly').objectStore('pages').getAll();
    req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error);
  });
  const p = pages.find((pp) => pp.status === 'ready');
  const swSrc = await (await fetch('/sw.js')).text();
  const url = '/' + /url:"(assets\/filters\.worker-[^"]+\.js)"/.exec(swSrc)[1];

  const out = {};
  // A) createImageBitmap del blob de IndexedDB en MAIN thread
  out.mainBitmap = await new Promise((resolve) => {
    const to = setTimeout(() => resolve('TIMEOUT 10s'), 10000);
    createImageBitmap(p.processedBlob)
      .then((b) => { clearTimeout(to); resolve(`${b.width}x${b.height}`); })
      .catch((e) => { clearTimeout(to); resolve('error: ' + e.message); });
  });

  // B) RPC al worker con el blob de IndexedDB
  const w = new Worker(url, { type: 'module' });
  w.onerror = (e) => { out.workerError = e.message || '(sin mensaje)'; };
  const call = (method, payload, ms) =>
    new Promise((resolve) => {
      const id = Math.floor(Math.random() * 1e9);
      const to = setTimeout(() => resolve(`TIMEOUT ${ms}ms`), ms);
      w.onmessage = (ev) => {
        const d = ev.data;
        if (d && d.id === id) {
          clearTimeout(to);
          resolve(d.ok ? { ok: true, blobSize: d.result?.blob?.size } : { ok: false, error: d.error });
        }
      };
      w.postMessage({ id, method, payload });
    });

  out.rpc_idbOriginal = await call('filters.apply', { blob: p.processedBlob, filterId: 'original', adjustments: { brightness: 0, contrast: 0, sharpen: 0 } }, 30000);
  // C) blob fresco de canvas, misma sesión
  const c2 = document.createElement('canvas');
  c2.width = 992; c2.height = 1526;
  const x2 = c2.getContext('2d');
  x2.fillStyle = '#fff'; x2.fillRect(0, 0, 992, 1526);
  out.rpc_fresco = await call('filters.apply', { blob: await new Promise((r) => c2.toBlob(r, 'image/jpeg', 0.92)), filterId: 'original', adjustments: { brightness: 0, contrast: 0, sharpen: 0 } }, 30000);
  w.terminate();
  out.blobInfo = { size: p.processedBlob.size, type: p.processedBlob.type };
  return out;
});
console.log(JSON.stringify(res, null, 1));
await browser.close();
