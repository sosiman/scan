#!/usr/bin/env node
/* Probe: tras importar una imagen y aterrizar en la vista de página, lista TODOS
 * los botones visibles (aria-label + texto) para alinear selectores del spec. */
import { chromium } from 'playwright-core';
import { startPreview } from '../helpers/preview.mjs';

const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:4173';
const EXEC = process.env.CHROME_PATH ?? '/usr/bin/google-chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const preview = await startPreview();
  const browser = await chromium.launch({
    executablePath: EXEC, headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage']
  });
  const ctx = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.5 });
  const page = await ctx.newPage();
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.locator('h1').filter({ hasText: /documentos/i }).first().waitFor({ timeout: 30_000 });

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
  for (const espera of [1000, 3000, 6000]) {
    await sleep(espera);
    const btns = await page.evaluate(() =>
      Array.from(document.querySelectorAll('button'))
        .filter((b) => !!(b.offsetWidth || b.offsetHeight))
        .map((b) => ({ aria: b.getAttribute('aria-label'), text: (b.textContent ?? '').replace(/\s+/g, ' ').trim(), pressed: b.getAttribute('aria-pressed') }))
    );
    console.log(`\n=== botones visibles (t+${espera}ms): ${btns.length}`);
    for (const b of btns) console.log(`  aria=${JSON.stringify(b.aria)} text=${JSON.stringify(b.text)} pressed=${b.pressed}`);
  }

  await browser.close();
  await preview.stop();
  process.exit(0);
}
main().catch((e) => { console.error('PROBE FAIL:', e); process.exit(2); });
