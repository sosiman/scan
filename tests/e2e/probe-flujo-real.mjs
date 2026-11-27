#!/usr/bin/env node
/* Probe rápido: recorre el flujo real de la app en dist/ y vuelca textos clave
 * de cada pantalla para alinear acceptance.spec.mjs con la UI actual. */
import { chromium } from 'playwright-core';
import { startPreview } from '../helpers/preview.mjs';

const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:4173';
const EXEC = process.env.CHROME_PATH ?? '/usr/bin/google-chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function dump(page, tag) {
  const info = await page.evaluate(() => {
    const txt = (el) => (el.textContent ?? '').replace(/\s+/g, ' ').trim();
    const buttons = Array.from(document.querySelectorAll('button')).map((b) => ({
      name: b.getAttribute('aria-label') || txt(b),
      visible: !!(b.offsetWidth || b.offsetHeight)
    })).filter((b) => b.visible && b.name).slice(0, 40);
    const h1 = Array.from(document.querySelectorAll('h1')).map(txt).filter(Boolean);
    const inputs = Array.from(document.querySelectorAll('input[type=file]')).map((i) => i.accept);
    const imgs = Array.from(document.querySelectorAll('main img, img')).length;
    const bodyText = txt(document.body).slice(0, 600);
    return { url: location.pathname, h1, buttons, inputs, imgs, bodyText };
  });
  console.log(`\n===== ${tag} =====`);
  console.log(JSON.stringify(info, null, 1));
}

async function fotoSintetica(page, nombre) {
  return page.evaluate((nombre) => {
    const W = 900, H = 1200;
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const x = c.getContext('2d');
    x.fillStyle = 'rgb(110,80,55)';
    x.fillRect(0, 0, W, H);
    x.fillStyle = 'rgb(250,244,228)';
    x.fillRect(90, 120, 720, 960);
    x.fillStyle = 'rgb(20,20,24)';
    x.font = 'bold 54px Arial';
    x.fillText('FACTURA 2026-042', 120, 220);
    x.font = '30px Arial';
    ['Cliente: Maria Garcia Lopez', 'CIF: B12345678', 'TOTAL EUR 1.210,00'].forEach((ln, i) =>
      x.fillText(ln, 120, 300 + i * 44));
    return new Promise((res) =>
      c.toBlob((b) => {
        const dt = new DataTransfer();
        dt.items.add(new File([b], nombre, { type: 'image/png' }));
        const input = document.querySelector('input[type=file][accept="image/*"]');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        Object.defineProperty(input, 'files', { value: dt.files, configurable: true });
        input.dispatchEvent(new Event('change', { bubbles: true }));
        res({ w: W, h: H });
      }, 'image/png'));
  }, nombre);
}

async function main() {
  const preview = await startPreview();
  const browser = await chromium.launch({
    executablePath: EXEC,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-gl=swiftshader']
  });
  const ctx = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.5 });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') console.log('[console.error]', m.text().slice(0, 200)); });
  page.on('pageerror', (e) => console.log('[pageerror]', String(e.message).slice(0, 200)));

  await page.goto(BASE + '/', { waitUntil: 'networkidle' });
  await page.waitForTimeout(1500);
  await dump(page, 'INICIO (biblioteca)');

  // Importar imagen sintética
  await fotoSintetica(page, 'foto1.png');
  console.log('\n... importada foto, esperando auto-proceso (hasta 90 s)');
  for (let i = 0; i < 18; i++) {
    await sleep(5000);
    const state = await page.evaluate(() => ({
      h1: Array.from(document.querySelectorAll('h1')).map((h) => h.textContent.trim()).filter(Boolean),
      batch: (document.body.textContent.match(/Auto-detectando[^\n]*|Procesando[^\n]*/g) || []).slice(0, 2),
      imgs: document.querySelectorAll('main img').length,
      path: location.pathname
    }));
    console.log(`  t=${(i + 1) * 5}s`, JSON.stringify(state));
    if (state.imgs > 0 && state.h1.length) break;
  }
  await dump(page, 'TRAS IMPORTAR IMAGEN (¿página? ¿doc?)');

  // Botón Re-recortar → CropScreen
  const btnRecrop = page.locator('button').filter({ hasText: /Re-recortar|Re-crop/i }).first();
  if (await btnRecrop.count()) {
    await btnRecrop.click();
    await page.waitForTimeout(2500);
    await dump(page, 'CROP SCREEN (tras Re-recortar)');
    // Reescanear
    const btnAuto = page.locator('button').filter({ hasText: /Reescanear|Automático/i }).first();
    if (await btnAuto.count()) {
      await btnAuto.click();
      await sleep(6000);
      await dump(page, 'CROP SCREEN tras Reescanear');
    }
    const btnAplicar = page.getByRole('button', { name: 'Aplicar recorte' });
    if (await btnAplicar.count()) {
      await btnAplicar.click();
      await sleep(5000);
      await dump(page, 'TRAS Aplicar recorte');
    }
  } else {
    console.log('!! no hay botón Re-recortar');
  }

  // Volver a biblioteca y entrar al documento
  const back = page.locator('header button[aria-label="Atrás"]').first();
  for (let i = 0; i < 4 && (await back.count()); i++) { await back.click(); await sleep(1200); }
  await dump(page, 'BIBLIOTECA de nuevo');
  const card = page.locator('main [class*="cursor-pointer"]').first();
  // abrir primer documento
  const docBtn = page.locator('button, a, [role=button]').filter({ hasText: /Escaneo|Documento|pág/i }).first();
  if (await docBtn.count()) { await docBtn.click(); await sleep(2500); await dump(page, 'DOC EDITOR'); }

  await browser.close();
  await preview.stop();
  console.log('\nPROBE OK');
  process.exit(0);
}
main().catch((e) => { console.error('PROBE FAIL:', e); process.exit(2); });
