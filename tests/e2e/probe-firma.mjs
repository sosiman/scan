#!/usr/bin/env node
/* Probe de diagnóstico del flujo de firma: abre el pad, dibuja con el ratón y
dumpa el estado del botón «Usar firma» (disabled, class) y la tinta del canvas. */
import { chromium } from 'playwright-core';
import { startPreview } from '../helpers/preview.mjs';

const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:4173';
const EXEC = process.env.CHROME_PATH ?? '/usr/bin/google-chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const preview = await startPreview();
  const browser = await chromium.launch({
    executablePath: EXEC,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage']
  });
  const ctx = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.5 });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') console.log('[console.error]', m.text().slice(0, 300)); });
  page.on('pageerror', (e) => console.log('[pageerror]', String(e.message).slice(0, 300)));

  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.locator('h1').filter({ hasText: /documentos/i }).first().waitFor({ timeout: 30_000 });

  // Crear un doc importando una imagen sintética
  await page.evaluate(async () => {
    const c = document.createElement('canvas');
    c.width = 800; c.height = 1000;
    const x = c.getContext('2d');
    x.fillStyle = 'rgb(120,85,55)'; x.fillRect(0, 0, 800, 1000);
    x.fillStyle = 'rgb(250,245,230)'; x.fillRect(80, 100, 640, 800);
    x.fillStyle = 'rgb(20,20,24)'; x.font = 'bold 40px Arial';
    x.fillText('DOC PRUEBA', 110, 180);
    const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
    const dt = new DataTransfer();
    dt.items.add(new File([blob], 'foto.png', { type: 'image/png' }));
    const input = document.querySelector('input[type=file][accept="image/*"]');
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.locator('main img').first().waitFor({ state: 'visible', timeout: 180_000 });
  console.log('vista página OK');
  await sleep(1000);

  // Abrir firma
  const firmar = page.locator('button').filter({ hasText: /^Firmar/ }).first();
  console.log('botones Firmar:', await page.locator('button').filter({ hasText: /firma/i }).count());
  await firmar.click();
  await sleep(800);
  const nueva = page.getByRole('button', { name: 'Nueva firma' });
  console.log('Nueva firma count:', await nueva.count());
  await nueva.click();
  const canvas = page.locator('canvas[aria-label="Área para dibujar la firma"]');
  await canvas.waitFor({ state: 'visible', timeout: 15_000 });
  const box = await canvas.boundingBox();
  console.log('canvas box:', JSON.stringify(box), 'bitmap:', await canvas.evaluate((c) => [c.width, c.height]));

  async function trazo(pts) {
    await page.mouse.move(box.x + pts[0][0], box.y + pts[0][1]);
    await page.mouse.down();
    for (const [dx, dy] of pts.slice(1)) {
      await page.mouse.move(box.x + dx, box.y + dy, { steps: 3 });
      await sleep(10);
    }
    await page.mouse.up();
    await sleep(150);
  }
  await trazo([[20, 40], [60, 90], [100, 30], [140, 95], [180, 35]]);
  await trazo([[20, 130], [140, 118], [220, 132]]);
  await sleep(400);

  const estado = await page.evaluate(() => {
    const cv = document.querySelector('canvas[aria-label="Área para dibujar la firma"]');
    const ctx = cv.getContext('2d');
    const d = ctx.getImageData(0, 0, cv.width, cv.height).data;
    let ink = 0, dark = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] > 128) { ink++; if (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2] < 80) dark++; }
    }
    const btns = Array.from(document.querySelectorAll('button'))
      .filter((b) => /usar firma/i.test(b.textContent ?? ''))
      .map((b) => ({ text: b.textContent.trim(), disabled: b.disabled, cls: b.className.slice(0, 80) }));
    return { bitmap: [cv.width, cv.height], ink, dark, btns };
  });
  console.log('ESTADO TRAS DIBUJAR:', JSON.stringify(estado, null, 1));
  await page.screenshot({ path: '/srv/inbox/escanpro/tests/artifacts/probe-firma.png' });

  // Intentar clicar Usar firma
  const usar = page.getByRole('button', { name: 'Usar firma' });
  console.log('Usar firma count:', await usar.count());
  try {
    await usar.first().click({ timeout: 8000 });
    console.log('click Usar firma OK');
    await sleep(1500);
    await page.screenshot({ path: '/srv/inbox/escanpro/tests/artifacts/probe-firma-tras-usar.png' });
    const sigs = await page.evaluate(async () => {
      const openDb = () => new Promise((res, rej) => { const r = indexedDB.open('escanpro'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
      const db = await openDb();
      return await new Promise((res, rej) => { const rq = db.transaction('signatures', 'readonly').objectStore('signatures').getAll(); rq.onsuccess = () => res(rq.result?.length ?? 0); rq.onerror = () => rej(rq.error); });
    });
    console.log('firmas en IndexedDB:', sigs);
  } catch (e) {
    console.log('click Usar firma FALLÓ:', String(e.message).split('\n')[0]);
  }

  await browser.close();
  await preview.stop();
  process.exit(0);
}
main().catch((e) => { console.error('PROBE FAIL:', e); process.exit(2); });
