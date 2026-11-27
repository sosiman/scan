/**
 * Probe directo del worker de filtros compilado: new Worker('/assets/filters.worker-*.js')
 * + llamada RPC 'filters.apply' con un blob real. Decide si el worker responde o cuelga.
 */
import { chromium } from 'playwright-core';

const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:4173';
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--disable-dev-shm-usage'] });
const page = await (await browser.newContext()).newPage();
page.on('console', (m) => console.log(`[console.${m.type()}]`, m.text().slice(0, 200)));
await page.goto(BASE, { waitUntil: 'networkidle' });

const res = await page.evaluate(async () => {
  // 1) localizar el chunk del worker en el precache del SW
  const swSrc = await (await fetch('/sw.js')).text();
  const m = /url:"(assets\/filters\.worker-[^"]+\.js)"/.exec(swSrc);
  if (!m) return { error: 'chunk no encontrado' };
  const url = '/' + m[1];

  // 2) blob de prueba (página blanca con texto, como el e2e)
  const c = document.createElement('canvas');
  c.width = 992; c.height = 1526;
  const x = c.getContext('2d');
  x.fillStyle = '#f7f6f2'; x.fillRect(0, 0, 992, 1526);
  x.fillStyle = '#14161a'; x.font = 'bold 64px Arial'; x.fillText('FACTURA 2025-041', 60, 200);
  const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.92));

  // 3) worker + RPC
  const log = [];
  const w = new Worker(url, { type: 'module' });
  w.onerror = (e) => log.push(`onerror: ${e.message || '(sin mensaje)'} (${e.filename?.split('/').pop() ?? ''}:${e.lineno})`);
  w.onmessageerror = () => log.push('onmessageerror');

  const call = (method, payload, ms) =>
    new Promise((resolve) => {
      const id = Math.floor(Math.random() * 1e9);
      const to = setTimeout(() => resolve({ timeout: true, ms }), ms);
      w.onmessage = (ev) => {
        const d = ev.data;
        if (d && d.id === id) {
          clearTimeout(to);
          resolve(d.ok ? { ok: true, blobSize: d.result?.blob?.size, w: d.result?.width, h: d.result?.height } : { ok: false, error: d.error });
        }
      };
      w.postMessage({ id, method, payload });
    });

  const ping = await call('ping.noexiste', null, 10000);       // ¿el worker vive y responde errores?
  const orig = await call('filters.apply', { blob, filterId: 'original', adjustments: { brightness: 0, contrast: 0, sharpen: 0 } }, 30000);
  const magic = await call('filters.apply', { blob, filterId: 'magic', adjustments: { brightness: 0, contrast: 0, sharpen: 0 } }, 60000);
  w.terminate();
  return { url, blobSize: blob.size, log, ping, orig, magic };
});
console.log(JSON.stringify(res, null, 1));
await browser.close();
