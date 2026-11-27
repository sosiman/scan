/**
 * Micro-test: ¿arranca el worker de tesseract con /tesseract/worker.min.js?
 * Prueba (a) blob worker + importScripts (como hace tesseract.js),
 * (b) new Worker directo, y registra eventos. Además comprueba qué devuelve
 * el fetch de esa URL dentro del navegador y el estado de CacheStorage.
 */
import { chromium } from 'playwright-core';

const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:4173';
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--disable-dev-shm-usage'] });
const page = await (await browser.newContext()).newPage();
await page.goto(BASE, { waitUntil: 'networkidle' });
await page.waitForTimeout(2500); // dejar el SW activar

const res = await page.evaluate(async () => {
  const out = {};
  out.fetchWorkerPath = await (async () => {
    const r = await fetch('/tesseract/worker.min.js');
    const t = await r.text();
    return { status: r.status, type: r.headers.get('content-type'), inicio: t.slice(0, 80).replace(/\n/g, ' ') };
  })();
  out.caches = await (async () => {
    try {
      const names = await caches.keys();
      const res2 = {};
      for (const n of names) res2[n] = (await (await caches.open(n)).keys()).length;
      return res2;
    } catch (e) { return { error: String(e) }; }
  })();

  const probeWorker = (label, make) =>
    new Promise((resolve) => {
      const evs = [];
      let w;
      try {
        w = make();
      } catch (e) {
        return resolve({ label, excepcion: String(e) });
      }
      const to = setTimeout(() => { try { w.terminate(); } catch {} resolve({ label, eventos: evs, veredicto: 'sin eventos en 8 s (silencio)' }); }, 8000);
      w.onmessage = (e) => { evs.push('message: ' + JSON.stringify(e.data).slice(0, 100)); clearTimeout(to); try { w.terminate(); } catch {} resolve({ label, eventos: evs, veredicto: 'RESPONDIO' }); };
      w.onerror = (e) => { evs.push('error: ' + (e.message || '(sin mensaje)')); };
      w.onmessageerror = () => evs.push('messageerror');
    });

  out.blobImportScripts = await probeWorker('blob+importScripts', () => {
    const b = new Blob(['importScripts("/tesseract/worker.min.js");'], { type: 'application/javascript' });
    return new Worker(URL.createObjectURL(b));
  });
  out.directo = await probeWorker('new Worker directo', () => new Worker('/tesseract/worker.min.js'));
  return out;
});
console.log(JSON.stringify(res, null, 1));
await browser.close();
