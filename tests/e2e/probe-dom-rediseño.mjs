#!/usr/bin/env node
/* Probe del DOM real (dist rediseñado): vuelca los controles de cada pantalla. */
import { chromium } from 'playwright-core';

const BASE = 'http://localhost:4173';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function dump(page, tag) {
  const data = await page.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('button, [role="button"], a')).map((b) => {
      const t = (b.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
      return { tag: b.tagName, text: t, aria: b.getAttribute('aria-label'), cls: (b.className || '').slice(0, 60) };
    });
    const inputs = Array.from(document.querySelectorAll('input')).map((i) => ({
      type: i.type, accept: i.getAttribute('accept'), multiple: i.multiple, cls: (i.className || '').slice(0, 40)
    }));
    const headings = Array.from(document.querySelectorAll('h1,h2')).map((h) => `${h.tagName}: ${h.textContent.trim().slice(0, 50)}`);
    const imgs = Array.from(document.querySelectorAll('img')).map((i) => ({ in: i.closest('main') ? 'main' : 'fuera', alt: i.alt?.slice(0, 30), w: i.clientWidth, h: i.clientHeight }));
    return { headings, btns, inputs, imgs };
  });
  console.log(`\n===== ${tag} =====`);
  console.log('HEADINGS:', JSON.stringify(data.headings));
  console.log('INPUTS:', JSON.stringify(data.inputs));
  console.log('IMGS:', JSON.stringify(data.imgs));
  for (const b of data.btns) console.log(`  [${b.tag}] text="${b.text}" aria="${b.aria}"`);
}

const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--disable-dev-shm-usage'] });
const page = await (await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.5 })).newPage();
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 60_000 });
await sleep(2500);
await dump(page, 'BIBLIOTECA (inicial)');

// importar foto
await page.evaluate(async () => {
  const W = 1240, H = 1754;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const x = c.getContext('2d');
  x.fillStyle = 'rgb(122,82,52)'; x.fillRect(0, 0, W, H);
  x.fillStyle = 'rgb(252,240,216)'; x.fillRect(130, 177, 980, 1400);
  x.fillStyle = 'rgb(22,22,26)'; x.font = 'bold 64px Arial'; x.fillText('FACTURA 2026-042', 190, 340);
  const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
  const dt = new DataTransfer();
  dt.items.add(new File([blob], 'prueba.png', { type: 'image/png' }));
  const input = document.querySelector('input[type=file][accept^="image"]');
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
});
await sleep(1500);
await dump(page, 'RECORTE');

const btnAuto = page.getByRole('button', { name: 'Automático' });
if (await btnAuto.count()) {
  await btnAuto.click();
  await sleep(6000);
  await dump(page, 'RECORTE (tras Automático)');
  await page.getByRole('button', { name: 'Aplicar recorte' }).click();
  await sleep(5000);
  await dump(page, 'DOC EDITOR');
  const p1 = page.getByRole('button', { name: 'Página 1' });
  if (await p1.count()) {
    await p1.click();
    await sleep(4000);
    await dump(page, 'PAGE VIEW');
    // flujo OCR nuevo
    const btnOcr = page.locator('button').filter({ hasText: /^OCR Local/ });
    console.log('\nbotones OCR Local:', await btnOcr.count());
    await btnOcr.first().click();
    await sleep(1500);
    await dump(page, 'TRAS CLICK OCR LOCAL');
    // si hay Aceptar, clicarlo y dejar correr
    const aceptar = page.getByRole('button', { name: 'Aceptar' });
    if (await aceptar.count()) {
      await aceptar.first().click();
      await sleep(8000);
      await dump(page, 'TRAS ACEPTAR OCR (8s)');
    }
    await page.reload({ waitUntil: 'domcontentloaded' });
    await sleep(2500);
    // abrir doc → página
    await page.locator('[role="button"]').filter({ hasText: /Escaneo/ }).first().click();
    await sleep(1500);
    await dump(page, 'DOC EDITOR (reload)');
    await page.locator('[role="button"][aria-label="Página 1"]').click();
    await sleep(3000);
    await dump(page, 'PAGE VIEW (reload)');
    const btnFirmar = page.locator('button').filter({ hasText: /^Firmar/ });
    console.log('\nbotones Firmar:', await btnFirmar.count());
    await btnFirmar.first().click();
    await sleep(1200);
    await dump(page, 'PICKER FIRMA');
    const nueva = page.getByRole('button', { name: 'Nueva firma' });
    if (await nueva.count()) {
      await nueva.first().click();
      await sleep(800);
      await dump(page, 'PAD FIRMA');
    }
  }
}
await browser.close();
