/**
 * Probe definitivo del render del visor: Worker log + MutationObserver sobre
 * <main> (childList/subtree/attributes) con timestamps. Muestra la secuencia
 * exacta de montaje/desmontaje del spinner/img en PageView.
 */
import { chromium } from 'playwright-core';

const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:4173';
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--disable-dev-shm-usage'] });
const context = await browser.newContext({ viewport: { width: 430, height: 900 } });
const page = await context.newPage();
page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 200)));

await page.addInitScript(() => {
  const Orig = Worker;
  window.__log = [];
  const t0 = Date.now();
  const L = (ev, tag, msg) => window.__log.push({ ms: Date.now() - t0, ev, tag, msg });
  let n = 0;
  window.Worker = function (url, opts) {
    const w = new Orig(url, opts);
    const tag = 'worker#' + (++n) + ':' + String(url).split('/').pop().slice(0, 20);
    L('create', tag, String(opts?.type));
    const origPost = w.postMessage.bind(w);
    w.postMessage = function (msg, transfer) {
      let s; try { s = JSON.stringify(msg, (k, v) => (v instanceof Blob ? `Blob(${v.size}B)` : v)).slice(0, 110); } catch { s = '?'; }
      L('→', tag, s);
      return origPost(msg, transfer);
    };
    w.addEventListener('message', (ev) => {
      let s; try { s = JSON.stringify(ev.data, (k, v) => (v instanceof Blob ? `Blob(${v.size}B)` : v)).slice(0, 110); } catch { s = '?'; }
      L('←', tag, s);
    });
    w.addEventListener('error', (ev) => L('ERR', tag, ev.message || '(sin mensaje)'));
    return w;
  };
  // MutationObserver diferido hasta que exista #root (observa todo el árbol)
  const start = () => {
    const root = document.getElementById('root');
    if (!root) return void setTimeout(start, 50);
    new MutationObserver((muts) => {
      for (const m of muts) {
        for (const node of m.addedNodes) {
          if (node.nodeType !== 1) continue;
          const cls = (node.className && String(node.className).slice(0, 60)) || node.tagName;
          L('DOM+', 'dom', cls);
        }
        for (const node of m.removedNodes) {
          if (node.nodeType !== 1) continue;
          const cls = (node.className && String(node.className).slice(0, 60)) || node.tagName;
          L('DOM-', 'dom', cls);
        }
        if (m.type === 'attributes') {
          L('DOM~', 'dom', `${m.target.tagName}.${String(m.target.className).slice(0, 40)}`);
        }
      }
    }).observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'src'] });
  };
  start();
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
await page.evaluate(() => window.__log.push({ ms: Date.now() - window.__log.t0 || 0, ev: 'MARK', tag: 'click Página 1', msg: '' }));
await page.getByRole('button', { name: 'Página 1' }).click();
await page.waitForTimeout(20000);

const log = await page.evaluate(() => window.__log);
const t0 = log[0]?.t ?? Date.now();
// imprimir solo desde el MARK ( PageEditor montado), comprimir repeticiones
const markIdx = log.findIndex((e) => e.ev === 'MARK');
let prev = '';
for (const e of log.slice(Math.max(0, markIdx - 8))) {
  const line = `+${((e.t - t0) / 1000).toFixed(2)}s [${e.tag}] ${e.ev} ${e.msg ?? ''}`;
  if (line !== prev) console.log(line);
  prev = line;
}
await browser.close();
