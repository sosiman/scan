/**
 * Probe quirúrgico del paso de recorte: registra TODAS las llamadas RPC de los
 * workers (→ petición / ← respuesta / ✗ error), los toasts y el estado DOM
 * durante "Automático" y "Aplicar recorte".
 */
import { chromium } from 'playwright-core';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:4173';

const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--disable-dev-shm-usage'] });
const context = await browser.newContext({ viewport: { width: 430, height: 900 } });
const page = await context.newPage();
page.on('console', (m) => {
  const t = m.text();
  if (m.type() === 'error' || /OpenCV|detect|warp/i.test(t)) console.log(`[console.${m.type()}] ${t.slice(0, 200)}`);
});
page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 300)));

await page.addInitScript(() => {
  const Orig = Worker;
  window.__log = [];
  const t0 = Date.now();
  const L = (ev, tag, msg) => window.__log.push({ ms: Date.now() - t0, ev, tag, msg });
  let n = 0;
  window.Worker = function (url, opts) {
    const w = new Orig(url, opts);
    const tag = 'w' + (++n) + ':' + String(url).split('/').pop().slice(0, 14);
    L('create', tag, String(opts?.type ?? ''));
    const origPost = w.postMessage.bind(w);
    w.postMessage = function (msg, transfer) {
      let s; try { s = JSON.stringify(msg, (k, v) => (v instanceof Blob ? `Blob(${v.size}B)` : v)).slice(0, 130); } catch { s = '?'; }
      L('→', tag, s);
      return origPost(msg, transfer);
    };
    w.addEventListener('message', (ev) => {
      let s; try { s = JSON.stringify(ev.data, (k, v) => (v instanceof Blob ? `Blob(${v.size}B,${v.width ?? ''}x${v.height ?? ''})` : v)).slice(0, 130); } catch { s = '?'; }
      L('←', tag, s);
    });
    w.addEventListener('error', (ev) => L('ERR', tag, ev.message || '(sin mensaje)'));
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

const dump = (label) =>
  page.evaluate((l) => {
    const btns = {};
    for (const name of ['Automático', 'Restablecer', 'Aplicar recorte']) {
      const b = Array.from(document.querySelectorAll('button')).find((x) => (x.textContent ?? '').trim() === name);
      btns[name] = b ? { disabled: b.disabled } : null;
    }
    const busyOverlay = Array.from(document.querySelectorAll('main p')).map((p) => (p.textContent ?? '').trim());
    return { label: l, botones: btns, overlay: busyOverlay.filter((t) => t && t.length < 40) };
  }, label).then((s) => {
    console.log(`ESTADO [${s.label}]: botones=${JSON.stringify(s.botones)} overlay=${JSON.stringify(s.overlay)}`);
  });

const dumpLog = async (label) => {
  const log = await page.evaluate(() => window.__log);
  console.log(`== WORKER LOG [${label}] ==`);
  for (const e of log) console.log(`  +${(e.ms / 1000).toFixed(2)}s [${e.tag}] ${e.ev} ${e.msg ?? ''}`);
};

await page.getByRole('button', { name: 'Aplicar recorte' }).waitFor({ timeout: 30000 });
await dump('recorte listo');

console.log('>> click Automático');
await page.getByRole('button', { name: 'Automático' }).click();
await page.waitForTimeout(12000);
await dump('tras Automático +12s');
await dumpLog('tras Automático');

console.log('>> click Aplicar recorte');
await page.getByRole('button', { name: 'Aplicar recorte' }).click();
await page.waitForTimeout(5000);
await dump('tras Aplicar +5s');
await dumpLog('tras Aplicar');
await page.waitForTimeout(25000);
await dump('tras Aplicar +30s');
await dumpLog('tras Aplicar +30s');
await page.screenshot({ path: path.join(__dirname, 'artifacts', 'probe-recorte-final.png'), fullPage: true });
await browser.close();
