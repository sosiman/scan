/**
 * Probe del CONTENIDO del blob que devuelve filters.apply en el worker:
 * pinta el resultado en un canvas y muestrea píxeles (¿imagen real o vacía?).
 * Compara 'original' vs 'magic' vs el blob sembrado de IndexedDB.
 */
import { chromium } from 'playwright-core';

const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:4173';
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--disable-dev-shm-usage'] });
const page = await (await browser.newContext({ viewport: { width: 430, height: 900 } })).newPage();
page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 300)));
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
  const p = pages[0];
  const swSrc = await (await fetch('/sw.js')).text();
  const url = '/' + /url:"(assets\/filters\.worker-[^"]+\.js)"/.exec(swSrc)[1];
  const w = new Worker(url, { type: 'module' });

  const call = (method, payload, ms = 30000) =>
    new Promise((resolve) => {
      const id = Math.floor(Math.random() * 1e9);
      const to = setTimeout(() => resolve(null), ms);
      w.onmessage = (ev) => {
        const d = ev.data;
        if (d && d.id === id) { clearTimeout(to); resolve(d.ok ? d.result : { error: d.error }); }
      };
      w.postMessage({ id, method, payload });
    });

  const analyze = async (blob) => {
    const bmp = await createImageBitmap(blob);
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    const x = c.getContext('2d');
    x.drawImage(bmp, 0, 0);
    const d = x.getImageData(0, 0, bmp.width, bmp.height).data;
    // estadísticas de luminancia en 3 franjas horizontales (texto en la superior)
    const stats = (y0, y1) => {
      let dark = 0, light = 0, tot = 0;
      for (let y = y0; y < y1; y += 3) {
        for (let x = 0; x < bmp.width; x += 3) {
          const i = (y * bmp.width + x) * 4;
          const l = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
          if (l < 100) dark++;
          if (l > 200) light++;
          tot++;
        }
      }
      return { dark, light, tot };
    };
    const s1 = stats(0, Math.round(bmp.height * 0.35));   // zona del título/texto
    const s2 = stats(Math.round(bmp.height * 0.5), Math.round(bmp.height * 0.9));
    bmp.close?.();
    return { size: blob.size, zonaTexto: s1, zonaBaja: s2 };
  };

  const origIdb = await call('filters.apply', { blob: p.processedBlob, filterId: 'original', adjustments: { brightness: 0, contrast: 0, sharpen: 0 } });
  const magicIdb = await call('filters.apply', { blob: p.processedBlob, filterId: 'magic', adjustments: { brightness: 0, contrast: 0, sharpen: 0 } });
  const origOcrW = await call('filters.apply', { blob: p.processedBlob, filterId: 'original', adjustments: { brightness: 0, contrast: 0, sharpen: 0 }, maxWidth: 1600 });
  const magicOcrW = await call('filters.apply', { blob: p.processedBlob, filterId: 'magic', adjustments: { brightness: 0, contrast: 0, sharpen: 0 }, maxWidth: 1600 });
  w.terminate();
  return {
    original_idb: origIdb?.error ? origIdb : await analyze(origIdb.blob),
    magic_idb: magicIdb?.error ? magicIdb : await analyze(magicIdb.blob),
    original_ocrW: origOcrW?.error ? origOcrW : await analyze(origOcrW.blob),
    magic_ocrW: magicOcrW?.error ? magicOcrW : await analyze(magicOcrW.blob)
  };
});
console.log(JSON.stringify(res, null, 1));
await browser.close();
