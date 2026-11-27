#!/usr/bin/env node
/* ============================================================================
 * Suite de aceptación EscanPro — PWA escáner 100% client-side (scan.loktar.cc)
 * ============================================================================
 * Node puro + playwright-core con el Chrome del sistema (sin @playwright/test).
 * Build de PRODUCCIÓN servido con `vite preview` en http://localhost:4173.
 * Viewport móvil 412x915, deviceScaleFactor 2.5.
 *
 * Flujo real de la app (verificado contra dist/): importar imagen desde la
 * biblioteca → auto-proceso (detectar bordes + warp + filtro por defecto) →
 * vista de página; desde ahí «Ajustar bordes» abre el recortador manual.
 *
 * Pruebas (aserciones numéricas REALES: píxeles del render, esquinas devueltas
 * por el detector, PDFs validados con pdfjs-dist, ZIP validado con fflate):
 *
 *   T1  Importar imagen → auto-recorte → filtro «Magic Color» sin tinte
 *       (fondo L>235, spread<=6, texto<80) + recortador manual (Reescanear →
 *       Aplicar recorte) sobre la misma foto.
 *   T2  Detección de bordes realista (±25 px, nada pegada al marco).
 *   T3  Firma manuscrita (canvas.width>600, >500 px tinta oscura, PNG
 *       transparente con tinta oscura en IndexedDB).
 *   T4  OCR offline sin claves (toda petición no-localhost abortada; Ajustes
 *       sin BYOK/API keys).
 *   T5  Unión de PDFs vectorial (páginas exactas + texto intacto vía pdfjs).
 *   T7  PDF multipágina generado por la app (añadir páginas + Exportar PDF)
 *       + persistencia en IndexedDB tras recargar.
 *   T8  Backup ZIP: exportar → validar estructura → importar → restaurado.
 *   T6  Cero console.error/pageerror de la app y cero HTTP>=400.
 *
 * Orden: T1 → T3 → T4 → T2 → T7 → T5 → T8 → T6.
 * Artefactos en tests/artifacts/.
 *
 * Uso:  node tests/acceptance.spec.mjs
 * ==========================================================================*/

import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { unzipSync, strFromU8 } from 'fflate';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ART = path.join(ROOT, 'tests', 'artifacts');
fs.rmSync(ART, { recursive: true, force: true });
fs.mkdirSync(ART, { recursive: true });

const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:4173';
const EXEC = process.env.CHROME_PATH ?? '/usr/bin/google-chrome';
const DIST_TESSDATA = path.join(ROOT, 'dist', 'tessdata');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ */
/* Informe                                                             */
/* ------------------------------------------------------------------ */

const results = [];
let shotIdx = 0;

function check(id, nombre, ok, evidencia, datos = null) {
  results.push({ id, nombre, ok, evidencia, datos });
  console.log(`\n${ok ? '✓' : '✗'} [T${id}] ${nombre}`);
  console.log(`    └─ ${evidencia}`);
}

function shot(page, name) {
  const file = path.join(ART, `${String(++shotIdx).padStart(2, '0')}-${name}.png`);
  return page.screenshot({ path: file, fullPage: false }).then(() => path.basename(file));
}

async function toasts(page) {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll('div.pointer-events-none.fixed button')).map((b) => ({
      text: (b.textContent ?? '').trim(),
      error: /rose|red/.test(b.className),
      success: /emerald|green/.test(b.className)
    }))
  );
}

/** Espera un toast cuyo texto case con `regex` y lo devuelve (o null si no llega). */
async function esperarToast(page, regex, timeoutMs) {
  try {
    await page.waitForFunction(
      (re) => {
        const bs = Array.from(document.querySelectorAll('div.pointer-events-none.fixed button'));
        return bs.some((b) => new RegExp(re, 'i').test((b.textContent ?? '').trim()));
      },
      regex,
      { timeout: timeoutMs }
    );
  } catch {
    return null;
  }
  const ts = await toasts(page);
  return ts.find((b) => new RegExp(regex, 'i').test(b.text))?.text ?? null;
}

async function drainToasts(page, bucket) {
  for (const t of await toasts(page)) {
    if (t.text && !bucket.some((y) => y.text === t.text)) bucket.push(t);
  }
}

/** Espera a la biblioteca (título del TopBar «Documentos»/«Mis Documentos»). */
async function esperarBiblioteca(page, timeoutMs = 30_000) {
  await page
    .locator('h1')
    .filter({ hasText: /documentos/i })
    .first()
    .waitFor({ state: 'visible', timeout: timeoutMs });
}

/** Espera a la vista de página (visor con <img> dentro de <main>). */
async function esperarVistaPagina(page, timeoutMs = 180_000) {
  await page.locator('main img').first().waitFor({ state: 'visible', timeout: timeoutMs });
}

/** Espera a que un localizador desaparezca (o no exista aún). */
async function waitHidden(locator, timeoutMs) {
  try {
    await locator.waitFor({ state: 'visible', timeout: 3000 });
    await locator.waitFor({ state: 'hidden', timeout: timeoutMs });
    return true;
  } catch {
    return false;
  }
}

/** Espera a que termine el auto-proceso tras importar (batch + vista página). */
async function esperarAutoProceso(page, timeoutMs = 240_000) {
  await waitHidden(page.getByText(/Auto-detectando|Auto-recortando/i), timeoutMs);
  await esperarVistaPagina(page, timeoutMs);
  await sleep(800);
}

/** Vuelve a la biblioteca y abre el documento más reciente → vista de página. */
async function irAPaginaDocReciente(page) {
  await irABiblioteca(page);
  await page.waitForTimeout(600);
  const tarjeta = page.locator('main button:visible').filter({ hasText: /Escaneo \d/ }).first();
  await tarjeta.waitFor({ state: 'visible', timeout: 20_000 });
  await tarjeta.click();
  // puede abrir el doc (varias páginas) o la página (1 página)
  await sleep(1500);
  const enPagina = await page.locator('main img').first().isVisible().catch(() => false);
  if (!enPagina) {
    // abrir la primera página del doc
    const pageCard = page.locator('main button').filter({ hasText: /Página 1|Pág/ }).first();
    if ((await pageCard.count()) > 0) {
      await pageCard.click();
      await esperarVistaPagina(page, 30_000);
    }
  }
}

/** Navega hacia atrás hasta la biblioteca (tolera pantallas intermedias). */
async function irABiblioteca(page) {
  for (let i = 0; i < 5; i++) {
    const enBiblio = await page
      .locator('h1')
      .filter({ hasText: /documentos/i })
      .first()
      .isVisible()
      .catch(() => false);
    if (enBiblio) return true;
    const back = page.locator('header button[aria-label="Atrás"]').first();
    if ((await back.count()) > 0) {
      await back.click().catch(() => {});
      await sleep(1200);
    } else {
      return false;
    }
  }
  return page
    .locator('h1')
    .filter({ hasText: /documentos/i })
    .first()
    .isVisible()
    .catch(() => false);
}

/* Lecturas a IndexedDB (nombre real de la base: 'escanpro') */
async function leerDocsDB(page) {
  return page.evaluate(async () => {
    const openDb = () => new Promise((res, rej) => {
      const r = indexedDB.open('escanpro');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const db = await openDb();
    return await new Promise((res, rej) => {
      const rq = db.transaction('docs', 'readonly').objectStore('docs').getAll();
      rq.onsuccess = () => res(rq.result);
      rq.onerror = () => rej(rq.error);
    });
  });
}

async function leerPaginasDB(page) {
  return page.evaluate(async () => {
    const openDb = () => new Promise((res, rej) => {
      const r = indexedDB.open('escanpro');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const db = await openDb();
    return await new Promise((res, rej) => {
      const rq = db.transaction('pages', 'readonly').objectStore('pages').getAll();
      rq.onsuccess = () => res(rq.result);
      rq.onerror = () => rej(rq.error);
    });
  });
}

/* ------------------------------------------------------------------ */
/* Generadores de fotos sintéticas (corren EN LA PÁGINA, canvas real)  */
/* ------------------------------------------------------------------ */

/**
 * T1: factura sobre mesa de madera cálida. Iluminación cálida desigual
 * (papel R>G>B con gradiente diagonal), sombra diagonal y lateral, texto
 * oscuro y documento lleno. Papel alineado con el encuadre. Devuelve la
 * verdad de terreno del papel y DISPARA la importación en el input de la
 * biblioteca (accept="image/*", multiple).
 */
async function generarFotoCalida(page) {
  return page.evaluate(async () => {
    const W = 1240, H = 1754;
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const x = c.getContext('2d');

    // Mesa de madera cálida con veta horizontal (R>G>B)
    x.fillStyle = 'rgb(122,82,52)';
    x.fillRect(0, 0, W, H);
    for (let y = 0; y < H; y += 6) {
      const v = Math.sin(y * 0.021) * 0.5 + 0.5;
      x.fillStyle =
        'rgba(' + Math.round(58 + 46 * v) + ',' + Math.round(36 + 30 * v) + ',' +
        Math.round(20 + 18 * v) + ',0.4)';
      x.fillRect(0, y, W, 2 + 3 * Math.abs(Math.sin(y * 0.011)));
    }
    for (let i = 0; i < 7000; i++) {
      x.fillStyle = 'rgba(255,228,190,' + (Math.random() * 0.06).toFixed(3) + ')';
      x.fillRect(Math.random() * W, Math.random() * H, 2, 2);
    }
    // Sombra lateral sobre la mesa (lado izquierdo)
    const lg = x.createLinearGradient(0, 0, W * 0.42, 0);
    lg.addColorStop(0, 'rgba(10,5,2,0.55)');
    lg.addColorStop(1, 'rgba(10,5,2,0)');
    x.fillStyle = lg;
    x.fillRect(0, 0, W * 0.42, H);

    // Papel alineado con el encuadre, contenido solidario
    const PW = 980, PH = 1400, PX = 130, PY = 177;
    x.save();
    x.translate(PX, PY);
    x.shadowColor = 'rgba(0,0,0,0.5)';
    x.shadowBlur = 30;
    x.shadowOffsetY = 16;
    x.fillStyle = 'rgb(252,240,216)'; // papel cálido (R>G>B)
    x.fillRect(0, 0, PW, PH);
    x.shadowColor = 'rgba(0,0,0,0)';
    // Iluminación cálida desigual: sombra diagonal hacia la esquina inf-der
    const sg = x.createLinearGradient(0, 0, PW, PH);
    sg.addColorStop(0, 'rgba(90,60,30,0)');
    sg.addColorStop(0.5, 'rgba(90,60,30,0.25)');
    sg.addColorStop(1, 'rgba(90,60,30,0.62)');
    x.fillStyle = sg;
    x.fillRect(0, 0, PW, PH);
    // Texto oscuro sobre papel claro (factura real)
    x.fillStyle = 'rgb(22,22,26)';
    x.font = 'bold ' + Math.round(PH * 0.046) + 'px Arial';
    x.fillText('FACTURA 2026-042', PW * 0.06, PH * 0.115);
    x.font = Math.round(PH * 0.031) + 'px Arial';
    const lines = [
      'Cliente: Maria Garcia Lopez',
      'CIF: B12345678',
      'Fecha: 27/11/2026',
      'Base imponible: 1.000,00 EUR',
      'IVA (21%): 210,00 EUR'
    ];
    lines.forEach((ln, i) => x.fillText(ln, PW * 0.07, PH * (0.2 + i * 0.052)));
    // Tabla simple con reglas horizontales
    x.strokeStyle = 'rgb(70,70,76)';
    x.lineWidth = 3;
    x.beginPath();
    x.moveTo(PW * 0.06, PH * 0.515);
    x.lineTo(PW * 0.84, PH * 0.515);
    x.moveTo(PW * 0.06, PH * 0.725);
    x.lineTo(PW * 0.84, PH * 0.725);
    x.stroke();
    const filas = [
      ['Concepto', 'Importe'],
      ['Consultoria', '1.000,00'],
      ['Gastos de gestion', '25,00'],
      ['TOTAL EUR', '1.210,00']
    ];
    filas.forEach((f, i) => {
      x.fillText(f[0], PW * 0.07, PH * (0.545 + i * 0.05));
      x.fillText(f[1], PW * 0.62, PH * (0.545 + i * 0.05));
    });
    x.fillText('Gracias por su confianza. Documento generado electronicamente.', PW * 0.07, PH * 0.79);
    x.restore();

    const truth = [
      { x: PX, y: PY },
      { x: PX + PW, y: PY },
      { x: PX + PW, y: PY + PH },
      { x: PX, y: PY + PH }
    ];

    const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
    const preview = c.toDataURL('image/jpeg', 0.85);
    const dt = new DataTransfer();
    dt.items.add(new File([blob], 'foto-calida.png', { type: 'image/png' }));
    const input = document.querySelector('input[type=file][accept="image/*"]');
    if (!input) throw new Error('input de imagen de la biblioteca no encontrado');
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return { w: W, h: H, bytes: blob.size, truth, preview };
  });
}

/**
 * T2: papel blanco inclinado (rectángulo rotado 4°) sobre mesa de nogal
 * texturizada, con sombra lateral y sombra proyectada bajo el papel.
 * Devuelve las esquinas exactas del papel y dispara la importación.
 */
async function generarFotoBordes(page) {
  return page.evaluate(async () => {
    const W = 1600, H = 2000;
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const x = c.getContext('2d');

    // Mesa de nogal con veta texturizada
    x.fillStyle = 'rgb(96,62,38)';
    x.fillRect(0, 0, W, H);
    for (let y = 0; y < H; y += 8) {
      const v = Math.sin(y * 0.017) * 0.5 + 0.5;
      x.fillStyle =
        'rgba(' + Math.round(48 + 52 * v) + ',' + Math.round(30 + 34 * v) + ',' +
        Math.round(18 + 22 * v) + ',0.5)';
      x.fillRect(0, y, W, 3 + 4 * Math.abs(Math.sin(y * 0.009 + 1)));
    }
    for (let i = 0; i < 9000; i++) {
      x.fillStyle = 'rgba(255,240,210,' + (Math.random() * 0.05).toFixed(3) + ')';
      x.fillRect(Math.random() * W, Math.random() * H, 2, 2);
    }
    // Sombra lateral (izquierda)
    const lg = x.createLinearGradient(0, 0, W * 0.38, 0);
    lg.addColorStop(0, 'rgba(8,4,2,0.6)');
    lg.addColorStop(1, 'rgba(8,4,2,0)');
    x.fillStyle = lg;
    x.fillRect(0, 0, W * 0.38, H);

    // Papel inclinado 4° con contenido solidario
    const th = (4 * Math.PI) / 180;
    const PW = 950, PH = 1330, CX = 830, CY = 1010;
    x.save();
    x.translate(CX, CY);
    x.rotate(th);
    x.shadowColor = 'rgba(0,0,0,0.55)';
    x.shadowBlur = 34;
    x.shadowOffsetY = 18;
    x.fillStyle = 'rgb(246,240,228)';
    x.fillRect(-PW / 2, -PH / 2, PW, PH);
    x.shadowColor = 'rgba(0,0,0,0)';
    x.fillStyle = 'rgb(52,54,60)';
    x.font = 'bold 64px Arial';
    x.fillText('INFORME TECNICO', -PW / 2 + 60, -PH / 2 + 150);
    x.font = '38px Arial';
    for (let i = 0; i < 14; i++) {
      x.fillText('Linea de contenido ' + (i + 1) + ' del documento de prueba.', -PW / 2 + 60, -PH / 2 + 250 + i * 62);
    }
    x.restore();

    const cs = Math.cos(th), sn = Math.sin(th);
    const rot = (px, py) => ({ x: CX + px * cs - py * sn, y: CY + px * sn + py * cs });
    const truth = [rot(-PW / 2, -PH / 2), rot(PW / 2, -PH / 2), rot(PW / 2, PH / 2), rot(-PW / 2, PH / 2)];

    const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
    const preview = c.toDataURL('image/jpeg', 0.85);
    const dt = new DataTransfer();
    dt.items.add(new File([blob], 'foto-bordes.png', { type: 'image/png' }));
    const input = document.querySelector('input[type=file][accept="image/*"]');
    if (!input) throw new Error('input de imagen de la biblioteca no encontrado');
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return { w: W, h: H, bytes: blob.size, truth, preview };
  });
}

/* ------------------------------------------------------------------ */
/* Lecturas numéricas EN LA PÁGINA                                     */
/* ------------------------------------------------------------------ */

/** Lee píxeles del <img> visible del visor (canvas en memoria, mismo origen). */
async function leerPixelesVisor(page, regiones) {
  return page.evaluate((regiones) => {
    const img = document.querySelector('main img');
    if (!img || !img.complete || !img.naturalWidth) throw new Error('imagen del visor no disponible');
    const W = img.naturalWidth, H = img.naturalHeight;
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    const d = ctx.getImageData(0, 0, W, H).data;
    // OJO: nada de Math.min(...arr) con arrays grandes (RangeError por pila);
    // se calcula todo con bucles/reduce.
    const pct = (arr, p) => {
      const a = arr.slice().sort((x, y) => x - y);
      return a[Math.min(a.length - 1, Math.max(0, Math.round((a.length - 1) * p)))];
    };
    const minMax = (a) => {
      let mn = Infinity, mx = -Infinity;
      for (let i = 0; i < a.length; i++) { if (a[i] < mn) mn = a[i]; if (a[i] > mx) mx = a[i]; }
      return [mn, mx];
    };
    const out = { imagen: { w: W, h: H }, regiones: {} };
    for (const [nombre, f] of Object.entries(regiones)) {
      const x0 = Math.round(f[0] * W), y0 = Math.round(f[1] * H);
      const x1 = Math.round(f[2] * W), y1 = Math.round(f[3] * H);
      const Ls = [], sp = [], rs = [], gs = [], bs = [];
      let dark = 0, n = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * W + x) * 4;
          const R = d[i], G = d[i + 1], B = d[i + 2];
          const L = 0.299 * R + 0.587 * G + 0.114 * B;
          Ls.push(L); rs.push(R); gs.push(G); bs.push(B);
          const s = Math.abs(R - G) > Math.abs(G - B)
            ? (Math.abs(R - G) > Math.abs(R - B) ? Math.abs(R - G) : Math.abs(R - B))
            : (Math.abs(G - B) > Math.abs(R - B) ? Math.abs(G - B) : Math.abs(R - B));
          sp.push(s);
          if (L < 80) dark++;
          n++;
        }
      }
      const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
      const [lMin, lMax] = minMax(Ls);
      const [, spMax] = minMax(sp);
      out.regiones[nombre] = {
        rectPx: [x0, y0, x1, y1],
        n,
        L: { media: mean(Ls), p05: pct(Ls, 0.05), min: lMin, max: lMax },
        RGBmedia: [mean(rs), mean(gs), mean(bs)],
        spread: { media: mean(sp), p95: pct(sp, 0.95), max: spMax },
        pixLumMenor80: dark,
        fracLumMenor80: dark / n
      };
    }
    return out;
  }, regiones);
}

/** Estado del canvas del pad de firma (bitmap + tinta). */
async function leerPadFirma(page) {
  return page.evaluate(() => {
    const cv = document.querySelector('canvas[aria-label="Área para dibujar la firma"]');
    if (!cv) throw new Error('canvas del pad de firma no encontrado');
    const ctx = cv.getContext('2d');
    const d = ctx.getImageData(0, 0, cv.width, cv.height).data;
    let ink = 0, dark = 0, lumSum = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] > 128) {
        ink++;
        const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        lumSum += lum;
        if (lum < 80) dark++;
      }
    }
    const cssW = cv.clientWidth, cssH = cv.clientHeight;
    return {
      bitmap: { w: cv.width, h: cv.height },
      css: { w: cssW, h: cssH },
      dprEsperadoW: Math.round(cssW * (window.devicePixelRatio || 1)),
      pixelesTintaNoTransparente: ink,
      pixelesTintaOscura: dark,
      luminanciaMediaTinta: ink ? lumSum / ink : null
    };
  });
}

/** Lee la última firma guardada en IndexedDB y devuelve stats + PNG (b64). */
async function leerFirmaGuardada(page) {
  return page.evaluate(async () => {
    const openDb = () =>
      new Promise((res, rej) => {
        const r = indexedDB.open('escanpro');
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
    const db = await openDb();
    const sigs = await new Promise((res, rej) => {
      const rq = db.transaction('signatures', 'readonly').objectStore('signatures').getAll();
      rq.onsuccess = () => res(rq.result);
      rq.onerror = () => rej(rq.error);
    });
    if (!sigs.length) return null;
    sigs.sort((a, b) => b.createdAt - a.createdAt);
    const sig = sigs[0];
    const bytes = new Uint8Array(await sig.blob.arrayBuffer());
    let b64 = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      b64 += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    const bmp = await createImageBitmap(sig.blob);
    const c = document.createElement('canvas');
    c.width = bmp.width; c.height = bmp.height;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0);
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    let ink = 0, dark = 0, lumSum = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] > 128) {
        ink++;
        const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        lumSum += lum;
        if (lum < 80) dark++;
      }
    }
    const alphaEn = (px, py) => d[(py * c.width + px) * 4 + 3];
    const transparentBg =
      alphaEn(2, 2) < 10 &&
      alphaEn(c.width - 3, 2) < 10 &&
      alphaEn(2, c.height - 3) < 10 &&
      alphaEn(c.width - 3, c.height - 3) < 10;
    // Compuesta sobre blanco (cómo se vería sobre el papel escaneado)
    const cw = document.createElement('canvas');
    cw.width = c.width; cw.height = c.height;
    const cwx = cw.getContext('2d');
    cwx.fillStyle = '#ffffff';
    cwx.fillRect(0, 0, cw.width, cw.height);
    cwx.drawImage(c, 0, 0);
    const sobreBlanco = cw.toDataURL('image/png');
    return {
      total: sigs.length,
      sizeBytes: bytes.length,
      cabecera: Array.from(bytes.slice(0, 8)).map((v) => v.toString(16).padStart(2, '0')).join(''),
      w: bmp.width,
      h: bmp.height,
      pixelesTinta: ink,
      pixelesTintaOscura: dark,
      luminanciaMediaTinta: ink ? lumSum / ink : null,
      fondoTransparente: transparentBg,
      b64,
      sobreBlanco
    };
  });
}

/** Escaneo de la pantalla de Ajustes: inputs de clave y textos BYOK/API. */
async function escanearAjustes(page) {
  return page.evaluate(() => {
    const text = document.body.innerText ?? '';
    const patrones = {
      BYOK: (text.match(/BYOK/gi) || []).length,
      'API Key': (text.match(/API\s*Key/gi) || []).length,
      API: (text.match(/\bAPI\b/gi) || []).length,
      Gemini: (text.match(/Gemini/gi) || []).length,
      OpenRouter: (text.match(/OpenRouter/gi) || []).length
    };
    const inputs = Array.from(document.querySelectorAll('input')).map((i) => ({
      type: i.type,
      placeholder: i.placeholder || null,
      autocomplete: i.getAttribute('autocomplete')
    }));
    return {
      inputsPassword: inputs.filter((i) => i.type === 'password'),
      inputs,
      patrones,
      placeholdersSospechosos: inputs
        .map((i) => i.placeholder)
        .filter((p) => p && /AIza|sk-or/i.test(p))
    };
  });
}

/* ------------------------------------------------------------------ */
/* Red: bloqueo estricto de todo lo no-localhost                       */
/* ------------------------------------------------------------------ */

const net = { blocked: [], servedLocal: [] };
let permitirTessdataLocal = false; // SOLO para el sub-diagnóstico de T4
let faseOcrOffline = false; // clasificación de ruido de consola inducido por el bloqueo

function instalarRuta(context) {
  return context.route('**/*', (route) => {
    const req = route.request();
    let url;
    try {
      url = new URL(req.url());
    } catch {
      net.blocked.push({ url: req.url(), metodo: req.method() });
      return route.abort('blockedbyclient');
    }
    const host = url.hostname;
    const esLocal = host === 'localhost' || host === '127.0.0.1' || host === '0.0.0.0' || host === '[::1]';
    if (esLocal) return route.continue();
    if (permitirTessdataLocal && /(^|\.)tessdata\.projectnaptha\.com$/i.test(host)) {
      const local = path.join(DIST_TESSDATA, path.basename(url.pathname));
      if (fs.existsSync(local)) {
        net.servedLocal.push({ url: req.url(), origen: 'dist/tessdata (sin red)', bytes: fs.statSync(local).size });
        return route.fulfill({
          status: 200,
          contentType: 'application/gzip',
          body: fs.readFileSync(local)
        });
      }
    }
    net.blocked.push({ url: req.url(), metodo: req.method() });
    return route.abort('blockedbyclient');
  });
}

const RUIDO_OFFLINE =
  /net::ERR_FAILED|Failed to load resource|Failed to fetch|Load failed|NetworkError|ERR_FAILED|blockedbyclient/i;

function clasificarConsola(e) {
  const todo = (e.location || '') + ' ' + e.text;
  if (/tessdata\.projectnaptha\.com/i.test(todo)) return 'red-bloqueada-por-el-test';
  if (faseOcrOffline && RUIDO_OFFLINE.test(e.text)) return 'red-bloqueada-por-el-test';
  return 'app';
}

/* ------------------------------------------------------------------ */
/* PDFs de prueba para T5 (pdf-lib en Node, texto vectorial)           */
/* ------------------------------------------------------------------ */

async function generarPdfsPrueba() {
  const { PDFDocument, StandardFonts, rgb } = await import('pdf-lib');
  async function crear(tag, nPag) {
    const doc = await PDFDocument.create();
    doc.setTitle('Prueba ' + tag);
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let i = 1; i <= nPag; i++) {
      const page = doc.addPage([595.28, 841.89]);
      page.drawText(`${tag} PAGINA ${i} DE ${nPag}`, { x: 60, y: 760, size: 26, font: bold });
      page.drawText(`Texto vectorial de prueba para la union sin perdida (${tag}, pagina ${i}).`, {
        x: 60, y: 705, size: 12, font
      });
      page.drawRectangle({
        x: 60, y: 630, width: 220, height: 46,
        borderColor: rgb(0.15, 0.4, 0.75), borderWidth: 1.5
      });
      page.drawText(`Marcador: ${tag}-P${i}`, { x: 72, y: 648, size: 13, font });
      page.drawLine({
        start: { x: 60, y: 580 }, end: { x: 500, y: 580 },
        color: rgb(0.8, 0.2, 0.2), thickness: 1
      });
    }
    const bytes = await doc.save();
    const file = path.join(ART, `pdf-${tag.toLowerCase()}-${nPag}pag.pdf`);
    fs.writeFileSync(file, bytes);
    return { file, paginas: nPag, bytes: bytes.length };
  }
  const a = await crear('DOC-A', 3);
  const b = await crear('DOC-B', 2);
  return { a, b };
}

/** Valida un PDF con pdfjs-dist: cabecera, nº de páginas y texto por página. */
async function validarPdf(file, marcadoresPorPagina = null) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const raw = fs.readFileSync(file);
  const data = new Uint8Array(raw.slice()); // pdfjs puede desprender el buffer
  const doc = await pdfjs.getDocument({ data, useSystemFonts: false, isEvalSupported: false }).promise;
  const paginas = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const tc = await page.getTextContent();
    paginas.push(tc.items.map((it) => it.str).join(' ').replace(/\s+/g, ' ').trim());
  }
  // pdfjs legacy en Node: destroy() no existe en todas las versiones; cleanup vale
  if (typeof doc.cleanup === 'function') await doc.cleanup();
  const detalle = marcadoresPorPagina
    ? marcadoresPorPagina.map((marcadores, i) => {
        const txt = paginas[i] ?? '';
        return {
          pagina: i + 1,
          esperado: marcadores,
          encontrados: marcadores.filter((m) => txt.toUpperCase().includes(m.toUpperCase())),
          caracteres: txt.length
        };
      })
    : null;
  return {
    cabecera: raw.subarray(0, 8).toString('latin1'),
    bytes: raw.length,
    paginas: doc.numPages,
    detalle,
    textos: paginas
  };
}

/* ------------------------------------------------------------------ */
/* MAIN                                                                */
/* ------------------------------------------------------------------ */

async function main() {
  const t0 = Date.now();
  const consoleMsgs = [];
  const pageErrors = [];
  const badResponses = [];
  const failedRequests = [];
  const allToasts = [];

  console.log(`Suite de aceptación EscanPro — ${BASE}`);
  console.log(`Artefactos: ${path.relative(ROOT, ART)}\n`);

  const { startPreview } = await import('./helpers/preview.mjs');
  const preview = await startPreview();
  let browser = null;

  try {
    const pdfs = await generarPdfsPrueba();
    console.log(
      `PDFs de prueba: A=${pdfs.a.paginas} pág (${pdfs.a.bytes} B), B=${pdfs.b.paginas} pág (${pdfs.b.bytes} B)`
    );

    browser = await chromium.launch({
      executablePath: EXEC,
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage']
    });
    const context = await browser.newContext({
      viewport: { width: 412, height: 915 },
      deviceScaleFactor: 2.5,
      acceptDownloads: true
    });
    await instalarRuta(context);

    const wire = (page, tag) => {
      page.on('console', (m) =>
        consoleMsgs.push({ page: tag, type: m.type(), text: m.text(), location: m.location()?.url ?? '' })
      );
      page.on('pageerror', (e) =>
        pageErrors.push({
          page: tag,
          message: e.message,
          fase: faseOcrOffline ? 'ocr-offline' : 'normal',
          stack: (e.stack ?? '').split('\n').slice(0, 5).join(' | ')
        })
      );
      page.on('requestfailed', (r) => {
        const failure = r.failure()?.errorText ?? '?';
        if (failure === 'blockedbyclient') return; // provocado por el propio test
        failedRequests.push({ page: tag, url: r.url(), error: failure });
      });
      page.on('response', (r) => {
        if (r.status() >= 400) badResponses.push({ page: tag, status: r.status(), url: r.url() });
      });
    };

    const page = await context.newPage();
    wire(page, 'principal');

    /* ---------- carga inicial + asentamiento del Service Worker ---------- */
    await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await esperarBiblioteca(page);
    try {
      await page.waitForFunction(
        () => !!(navigator.serviceWorker && navigator.serviceWorker.controller),
        null,
        { timeout: 90_000 }
      );
      await esperarBiblioteca(page);
    } catch {
      /* sin SW controlando no hay recarga automática: continuar */
    }
    await page.waitForTimeout(1500);
    await drainToasts(page, allToasts);
    await shot(page, 'biblioteca-inicial');

    /* ================================================================= */
    /* T1 — Importar imagen → auto-recorte → Magic Color + recortador      */
    /* ================================================================= */
    let docCalidoId = null;
    try {
      const gen = await generarFotoCalida(page);
      fs.writeFileSync(path.join(ART, '01-foto-sintetica-calida.jpg'),
        Buffer.from(gen.preview.split(',')[1], 'base64'));
      await esperarAutoProceso(page);
      await waitHidden(page.getByText(/Aplicando/i), 60_000);
      await sleep(800);
      await shot(page, '01-filtro-color-visor');

      // Filtro activo de la página = filterId persistido en IndexedDB (por defecto «color»)
      const chipVisor = await (async () => {
        const ps = await leerPaginasDB(page);
        ps.sort((a, b) => b.createdAt - a.createdAt);
        const p = ps[0];
        return p ? { activo: p.filterId === 'color', filterId: p.filterId } : null;
      })();

      const regiones = await leerPixelesVisor(page, {
        fondoA_margen_dcho_alto: [0.89, 0.3, 0.965, 0.37],
        fondoB_margen_dcho_medio: [0.86, 0.62, 0.955, 0.69],
        fondoC_inferior_izq: [0.3, 0.86, 0.45, 0.93],
        fondoD_esquina_sombra: [0.85, 0.86, 0.95, 0.93],
        fondoE_inferior_centro: [0.46, 0.9, 0.56, 0.95],
        texto_titulo: [0.055, 0.085, 0.95, 0.155]
      });

      const fondos = Object.entries(regiones.regiones).filter(([k]) => k.startsWith('fondo'));
      const fallos = [];
      for (const [nombre, r] of fondos) {
        if (!(r.L.media > 235)) fallos.push(`${nombre}: L.media=${r.L.media.toFixed(1)} <= 235`);
        if (!(r.spread.max <= 6)) fallos.push(`${nombre}: spread.max=${r.spread.max} > 6`);
      }
      const titulo = regiones.regiones.texto_titulo;
      const textoOscuroOk = titulo.L.min < 80 && titulo.pixLumMenor80 > 200;
      if (!textoOscuroOk) fallos.push(`texto_titulo: L.min=${titulo.L.min.toFixed(1)} (>=80) o px L<80=${titulo.pixLumMenor80} (<=200)`);
      if (!chipVisor?.activo) fallos.push('chip «Escaneo Color» no activo en el visor');

      const resumenFondos = fondos
        .map(([k, r]) => `${k}: L=${r.L.media.toFixed(1)} (min ${r.L.min.toFixed(1)}), RGB=[${r.RGBmedia.map((v) => v.toFixed(1)).join(',')}], spread máx=${r.spread.max}`)
        .join(' · ');

      // Recortador manual sobre la misma foto: «Ajustar bordes» → Reescanear → Aplicar recorte
      let cropOk = false;
      let cropDetalle = '';
      try {
        const btnAjustar = page.locator('button:visible').filter({ hasText: 'Editar bordes' }).first();
        await btnAjustar.waitFor({ state: 'visible', timeout: 30_000 });
        await btnAjustar.click();
        await page.waitForTimeout(1500);
        const chipCrop = await page.evaluate(() => {
          const bs = Array.from(document.querySelectorAll('button'));
          const magic = bs.find((b) => (b.textContent ?? '').trim() === 'Magic Color');
          return magic ? { activo: magic.getAttribute('aria-pressed') === 'true' } : null;
        });
        await shot(page, '01-crop-abierto');
        const btnReescanear = page.locator('button:visible').filter({ hasText: 'Reescanear' }).first();
        await btnReescanear.waitFor({ state: 'visible', timeout: 20_000 });
        await btnReescanear.click();
        await waitHidden(page.getByText('Detectando documento'), 180_000);
        await sleep(500);
        await shot(page, '01-recorte-detectado');
        const btnAplicar = page.locator('button:visible').filter({ hasText: 'Aplicar recorte' }).first();
        await btnAplicar.waitFor({ state: 'visible', timeout: 20_000 });
        await btnAplicar.click();
        await esperarVistaPagina(page);
        await waitHidden(page.getByText(/Procesando/i), 120_000);
        await sleep(600);
        cropOk = true;
        cropDetalle = `chip Magic Color activo en crop=${chipCrop?.activo}; Reescanear → Aplicar recorte OK (vuelve al visor)`;
        if (!chipCrop?.activo) fallos.push('chip «Magic Color» no activo en el recortador');
      } catch (e) {
        cropDetalle = `excepción en recortador manual: ${String(e?.message ?? e).split('\n')[0]}`;
        fallos.push(cropDetalle);
        // intentar volver al visor de la página del documento recién importado
        try {
          await irAPaginaDocReciente(page);
        } catch { /* seguir */ }
      }

      check(
        1,
        'Importar imagen → auto-recorte → filtro «Magic Color» sin tinte verde + recortador manual',
        fallos.length === 0,
        `chip visor activo=${chipVisor?.activo}; render ${regiones.imagen.w}x${regiones.imagen.h}px. ${resumenFondos}. Texto título: L mín=${titulo.L.min.toFixed(1)}, ${titulo.pixLumMenor80} px con L<80. ${cropDetalle}. ${fallos.length ? 'FALLOS: ' + fallos.join('; ') : 'Cumple: fondo blanco neutro (cero dominante verde) y texto oscuro, y el recortador manual detecta y aplica el warp.'}`,
        { regiones, chipVisor, cropOk, foto: { w: gen.w, h: gen.h, bytes: gen.bytes }, fallos }
      );

      const docs = await leerDocsDB(page);
      docs.sort((a, b) => b.createdAt - a.createdAt);
      docCalidoId = docs[0]?.id ?? null;
    } catch (e) {
      await drainToasts(page, allToasts);
      check(1, 'Importar imagen → auto-recorte → filtro «Magic Color»', false,
        `excepción: ${String(e?.message ?? e).split('\n')[0]}`, null);
      await shot(page, '01-FAIL');
    }

    /* ================================================================= */
    /* T3 — Firma manuscrita                                             */
    /* ================================================================= */
    try {
      const enPagina = await page.locator('main img').first().isVisible().catch(() => false);
      if (!enPagina) await irAPaginaDocReciente(page);
      const btnFirmar = page.locator('button:visible').filter({ hasText: /^Firmar/ }).first();
      await btnFirmar.waitFor({ state: 'visible', timeout: 30_000 });
      await btnFirmar.click();
      await page.locator('button:visible').filter({ hasText: 'Nueva firma' }).first().waitFor({ state: 'visible', timeout: 15_000 });
      await page.locator('button:visible').filter({ hasText: 'Nueva firma' }).first().click();
      const canvas = page.locator('canvas[aria-label="Área para dibujar la firma"]');
      await canvas.waitFor({ state: 'visible', timeout: 15_000 });
      const box = await canvas.boundingBox();

      // Dos trazos tipo rúbrica con eventos de puntero reales (ratón)
      async function trazo(pts) {
        await page.mouse.move(box.x + pts[0][0], box.y + pts[0][1]);
        await page.mouse.down();
        for (const [dx, dy] of pts.slice(1)) {
          await page.mouse.move(box.x + dx, box.y + dy, { steps: 2 });
          await sleep(8);
        }
        await page.mouse.up();
        await sleep(120);
      }
      const mx = Math.min(box.width, 300), my = Math.min(box.height, 260);
      await trazo([[20, 40], [45, 90], [70, 30], [95, 95], [115, 35], [mx * 0.45, 90], [mx * 0.5, 50]]);
      await trazo([[20, 130], [mx * 0.5, 118], [mx * 0.8, 132]]);
      await sleep(300);
      await shot(page, '03-pad-tras-dibujar');

      const pad = await leerPadFirma(page);

      // Guardar la firma (botón «Guardar firma» del pad) y leer el PNG de IndexedDB
      const btnGuardar = page.locator('button:visible').filter({ hasText: 'Guardar firma' }).first();
      await btnGuardar.waitFor({ state: 'visible', timeout: 15_000 });
      // Asegurar que el botón está habilitado (hasInk): si no, esperar un poco
      await page.waitForFunction(() => {
        const b = Array.from(document.querySelectorAll('button')).find((x) => /guardar firma/i.test(x.textContent ?? ''));
        return !!b && !b.disabled;
      }, null, { timeout: 15_000 });
      await btnGuardar.click();
      await page.locator('canvas[aria-label="Área para dibujar la firma"]')
        .waitFor({ state: 'hidden', timeout: 20_000 });
      await sleep(600);
      await drainToasts(page, allToasts);
      const sig = await leerFirmaGuardada(page);
      if (sig) {
        fs.writeFileSync(path.join(ART, '03-firma-guardada.png'), Buffer.from(sig.b64, 'base64'));
        fs.writeFileSync(path.join(ART, '03-firma-sobre-blanco.png'), Buffer.from(sig.sobreBlanco.split(',')[1], 'base64'));
      }
      await shot(page, '03-tras-guardar');

      const fallos = [];
      if (!(pad.bitmap.w > 600)) fallos.push(`canvas.width=${pad.bitmap.w} (<=600; CSS=${pad.css.w}x${pad.css.h} con DPR 2.5 → se esperaba ${pad.dprEsperadoW})`);
      if (!(pad.pixelesTintaOscura > 500)) fallos.push(`tinta oscura en el pad=${pad.pixelesTintaOscura} px (<=500; tinta no transparente=${pad.pixelesTintaNoTransparente} px con L media=${pad.luminanciaMediaTinta?.toFixed(0)})`);
      if (!sig) fallos.push('no se guardó ninguna firma en IndexedDB');
      else {
        if (!sig.cabecera.startsWith('89504e47')) fallos.push('PNG guardado: cabecera inválida ' + sig.cabecera);
        if (!sig.fondoTransparente) fallos.push('PNG guardado: el fondo no es transparente');
        if (!(sig.pixelesTintaOscura > 0)) fallos.push(`PNG guardado: 0 px de tinta oscura (tinta=${sig.pixelesTinta} px, L media=${sig.luminanciaMediaTinta?.toFixed(0)} → tinta BLANCA)`);
      }
      const okPad = pad.bitmap.w > 600 && pad.pixelesTintaOscura > 500;
      const okPng = !!sig && sig.cabecera.startsWith('89504e47') && sig.fondoTransparente && sig.pixelesTintaOscura > 0;

      check(
        3,
        'Firma: bitmap canvas.width>600, >500 px de tinta oscura, PNG transparente con tinta oscura',
        okPad && okPng,
        `PAD: bitmap=${pad.bitmap.w}x${pad.bitmap.h} (CSS ${pad.css.w}x${pad.css.h}, DPR 2.5), tinta no transparente=${pad.pixelesTintaNoTransparente} px, tinta oscura (L<80)=${pad.pixelesTintaOscura}, L media tinta=${pad.luminanciaMediaTinta?.toFixed(0)}. PNG guardado: ${sig ? `${sig.sizeBytes} B, ${sig.w}x${sig.h}, fondo transparente=${sig.fondoTransparente}, tinta=${sig.pixelesTinta} px, tinta oscura=${sig.pixelesTintaOscura}, L media=${sig.luminanciaMediaTinta?.toFixed(0)}` : 'no encontrado'}. ${fallos.length ? 'FALLOS: ' + fallos.join('; ') : 'Cumple: bitmap dimensionado al DPR, tinta oscura real y PNG transparente no vacío.'} (artefactos: 03-pad-tras-dibujar.png, 03-firma-guardada.png, 03-firma-sobre-blanco.png)`,
        { pad, png: sig ? { ...sig, b64: undefined, sobreBlanco: undefined } : null, fallos }
      );
    } catch (e) {
      await drainToasts(page, allToasts);
      check(3, 'Firma manuscrita', false, `excepción: ${String(e?.message ?? e).split('\n')[0]}`, null);
      await shot(page, '03-FAIL');
    }

    /* ================================================================= */
    /* T4 — OCR offline, sin peticiones externas, sin API keys           */
    /* ================================================================= */
    try {
      faseOcrOffline = true;
      const enPagina4 = await page.locator('main img').first().isVisible().catch(() => false);
      if (!enPagina4) await irAPaginaDocReciente(page);
      const btnOcr = page.locator('button:visible').filter({ hasText: 'Extraer texto (OCR)' }).first();
      await btnOcr.waitFor({ state: 'visible', timeout: 30_000 });
      await btnOcr.click();

      const resultadoOcr = await Promise.race([
        esperarToast(page, 'OCR completado|caracteres', 240_000).then((t) => (t ? 'ok: ' + t : null)),
        esperarToast(page, 'Error|error en OCR|No se pudo', 240_000).then((t) => (t ? 'toast: ' + t : null)),
        sleep(250_000).then(() => 'colgado-sin-respuesta')
      ]);
      await sleep(600);
      await shot(page, '04-ocr-estricto-sin-red');
      await drainToasts(page, allToasts);
      faseOcrOffline = false;

      // Texto reconocido: fuente definitiva = IndexedDB (page.ocrText)
      let ocrTexto = '';
      for (let i = 0; i < 10 && !ocrTexto; i++) {
        const pages = await leerPaginasDB(page);
        pages.sort((a, b) => b.createdAt - a.createdAt);
        ocrTexto = pages[0]?.ocrText ?? '';
        if (!ocrTexto) await sleep(1500);
      }
      const domPanel = await page.evaluate(() => {
        const h2 = Array.from(document.querySelectorAll('h2')).find((h) => /texto reconocido/i.test(h.textContent ?? ''));
        if (!h2) return null;
        const sec = h2.closest('section,div');
        const pre = sec ? sec.querySelector('pre, code, [class*="font-mono"]') : null;
        return pre ? pre.textContent.trim().slice(0, 400) : null;
      });

      const claves = ['FACTURA', 'Cliente', 'TOTAL', 'IVA', 'CIF', 'Fecha', 'EUR'];
      const hits = claves.filter((k) => ocrTexto.toLowerCase().includes(k.toLowerCase()));

      // 4b) Ajustes: sin inputs de API key ni textos BYOK/API/Gemini/OpenRouter
      await irABiblioteca(page);
      const btnAjustes = page.locator('button[aria-label="Ajustes"]');
      await btnAjustes.waitFor({ state: 'visible', timeout: 20_000 });
      await btnAjustes.click();
      await page.locator('h1').filter({ hasText: /ajustes/i }).first().waitFor({ state: 'visible', timeout: 30_000 });
      await page.waitForTimeout(600);
      await shot(page, '05-ajustes');
      const ajustes = await escanearAjustes(page);

      const ajustesOk =
        ajustes.inputsPassword.length === 0 &&
        Object.values(ajustes.patrones).every((v) => v === 0) &&
        ajustes.placeholdersSospechosos.length === 0;
      const sinExternas = net.blocked.length === 0;
      const ocrOk = resultadoOcr?.startsWith('ok:') && ocrTexto.length >= 80 && hits.length >= 3 && sinExternas;

      const fallos = [];
      if (!ocrOk) {
        fallos.push(
          `OCR con la red externa bloqueada: resultado=${resultadoOcr}, texto=${ocrTexto.length} caracteres, palabras clave [${hits.join(', ')}], peticiones externas=${net.blocked.length} (${net.blocked.map((b) => b.url).join(', ') || '—'})`
        );
      }
      if (!ajustesOk) {
        fallos.push(
          `Ajustes: ${ajustes.inputsPassword.length} input[type=password]; textos ${JSON.stringify(ajustes.patrones)}; placeholders ${JSON.stringify(ajustes.placeholdersSospechosos)}`
        );
      }

      check(
        4,
        'OCR offline (cero peticiones externas) y Ajustes sin API keys/BYOK',
        ocrOk && ajustesOk,
        `${fallos.length ? 'FALLOS: ' + fallos.join(' | ') + '.' : 'Cumple: con TODA petición no-localhost abortada, el OCR spa (motor local, tessdata same-origin) extrae texto legible y Ajustes no contiene ningún campo de API key/BYOK.'} OCR: resultado=${resultadoOcr}; texto=${ocrTexto.length} caracteres; palabras clave [${hits.join(', ')}] de 7; panel DOM: ${domPanel ? domPanel.slice(0, 120) : '(sin pre)'}; langPath del bundle=/tessdata (mismo origen). Peticiones externas en toda la suite: ${net.blocked.length}. Ajustes: inputs password=${ajustes.inputsPassword.length}, patrones=${JSON.stringify(ajustes.patrones)}.`,
        { resultadoOcr, ocrTexto: ocrTexto.slice(0, 400), hits, domPanel, ajustes, peticionesExternas: net.blocked }
      );
    } catch (e) {
      faseOcrOffline = false;
      await drainToasts(page, allToasts);
      check(4, 'OCR offline, sin API keys', false, `excepción: ${String(e?.message ?? e).split('\n')[0]}`, null);
      await shot(page, '04-FAIL');
    }

    /* ================================================================= */
    /* T2 — Detección de bordes realista (auto-recorte al importar)       */
    /* ================================================================= */
    try {
      await irABiblioteca(page);
      await page.waitForTimeout(500);

      const gen = await generarFotoBordes(page);
      fs.writeFileSync(path.join(ART, '02-foto-sintetica-bordes.jpg'),
        Buffer.from(gen.preview.split(',')[1], 'base64'));
      await esperarAutoProceso(page);
      await waitHidden(page.getByText(/Aplicando/i), 60_000);
      await sleep(500);
      await shot(page, '02-documento-tras-auto-recorte');

      // Esquinas que la app detectó y guardó al auto-recortar (IndexedDB)
      const pages = await leerPaginasDB(page);
      pages.sort((a, b) => b.createdAt - a.createdAt);
      const p = pages[0];
      const detectado = p
        ? {
            corners: p.corners,
            dims: { w: p.originalWidth, h: p.originalHeight },
            status: p.status,
            docId: p.docId,
            processed: { w: p.processedWidth, h: p.processedHeight }
          }
        : null;

      if (!detectado || !detectado.corners) {
        check(2, 'Detección de bordes realista (±25 px, sin bordes pegados)', false,
          `la detección automática NO devolvió esquinas (corners=${JSON.stringify(detectado?.corners ?? null)})`, detectado);
      } else {
        const c = detectado.corners;
        const errs = c.map((pt, i) => ({
          i,
          dx: pt.x - gen.truth[i].x,
          dy: pt.y - gen.truth[i].y,
          hypot: Math.hypot(pt.x - gen.truth[i].x, pt.y - gen.truth[i].y)
        }));
        const maxErr = Math.max(...errs.map((e) => e.hypot));
        const minMargenX = Math.min(...c.map((pt) => Math.min(pt.x, detectado.dims.w - 1 - pt.x)));
        const minMargen = Math.min(...c.map((pt) => Math.min(pt.x, pt.y, detectado.dims.w - 1 - pt.x, detectado.dims.h - 1 - pt.y)));
        const warpOk = !!(detectado.processed && detectado.processed.w > 0 && detectado.status === 'ready');
        const ok = maxErr <= 25 && minMargenX > 4 && warpOk;
        check(
          2,
          'Detección de bordes realista (±25 px, sin esquinas pegadas a x=0 / x=width-1) + warp aplicado',
          ok,
          `papel 950x1330 rotado 4° sobre mesa texturizada con sombra lateral (imagen ${detectado.dims.w}x${detectado.dims.h}). Error por esquina TL,TR,BR,BL: ${errs.map((e) => `${e.hypot.toFixed(1)}px (dx=${e.dx.toFixed(1)}, dy=${e.dy.toFixed(1)})`).join(' · ')}; error máx=${maxErr.toFixed(1)} px (límite ±25). Margen mínimo izq/der=${minMargenX.toFixed(1)} px, a cualquier borde=${minMargen.toFixed(1)} px (debe ser >4). Warp: procesada=${detectado.processed?.w}x${detectado.processed?.h}, status=${detectado.status}.`,
          { truth: gen.truth, detectado, errores: errs, maxErr, minMargenX, minMargen }
        );
      }
    } catch (e) {
      await drainToasts(page, allToasts);
      check(2, 'Detección de bordes realista', false, `excepción: ${String(e?.message ?? e).split('\n')[0]}`, null);
      await shot(page, '02-FAIL');
    }

    /* ================================================================= */
    /* T7 — PDF multipágina generado por la app + persistencia IndexedDB  */
    /* ================================================================= */
    let docMultiId = null;
    try {
      // Volver a la biblioteca y abrir el documento recién creado (T2)
      await irABiblioteca(page);
      await page.waitForTimeout(600);
      const docs = await leerDocsDB(page);
      docs.sort((a, b) => b.createdAt - a.createdAt);
      docMultiId = docs[0]?.id ?? null;
      const tarjeta = page.locator('main button:visible').filter({ hasText: /Escaneo \d/ }).first();
      await tarjeta.waitFor({ state: 'visible', timeout: 20_000 });
      await tarjeta.click();
      await page.waitForTimeout(1500);
      await shot(page, '06-doc-editor');

      // Añadir 2 páginas más desde la galería (fotos sintéticas ya en disco).
      // En el editor del doc la barra inferior tiene el botón «Galería» directo.
      const fotoA = path.join(ART, '01-foto-sintetica-calida.jpg');
      const fotoB = path.join(ART, '02-foto-sintetica-bordes.jpg');
      const btnGaleria = page.locator('button:visible').filter({ hasText: /^Galería$/ }).last();
      await btnGaleria.waitFor({ state: 'visible', timeout: 20_000 });
      await btnGaleria.click();
      const inputImg = page.locator('input[type=file][accept="image/*"]');
      await inputImg.waitFor({ state: 'attached', timeout: 15_000 });
      await inputImg.setInputFiles([fotoA, fotoB]);

      // Esperar a que el doc tenga 3 páginas ready en IndexedDB
      let totalPages = 0;
      for (let i = 0; i < 40; i++) {
        const ps = (await leerPaginasDB(page)).filter((pp) => pp.docId === docMultiId);
        totalPages = ps.length;
        if (totalPages >= 3 && ps.every((pp) => pp.status === 'ready')) break;
        await sleep(3000);
      }
      await drainToasts(page, allToasts);
      await shot(page, '06-doc-3-paginas');

      // Exportar PDF desde el editor del documento
      const btnExportar = page.locator('button:visible').filter({ hasText: 'Exportar PDF' }).first();
      await btnExportar.waitFor({ state: 'visible', timeout: 20_000 });
      const [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 240_000 }),
        btnExportar.click().then(async () => {
          // estamos en la pantalla de export: pulsar «Descargar PDF»
          const btnDescargar = page.locator('button:visible').filter({ hasText: 'Descargar PDF' }).first();
          await btnDescargar.waitFor({ state: 'visible', timeout: 30_000 });
          await shot(page, '07-exportar-pdf');
          await btnDescargar.click();
        })
      ]);
      const pdfPath = path.join(ART, '07-pdf-multipagina-app.pdf');
      await download.saveAs(pdfPath);
      await sleep(600);
      await drainToasts(page, allToasts);

      const val = await validarPdf(pdfPath);
      const fallos = [];
      if (!val.cabecera.startsWith('%PDF-')) fallos.push('cabecera no válida: ' + val.cabecera.trim());
      if (val.paginas !== 3) fallos.push(`páginas=${val.paginas}, esperadas=3 (1 importada + 2 añadidas)`);
      if (totalPages < 3) fallos.push(`IndexedDB: el doc tiene ${totalPages} páginas (<3)`);

      // Persistencia: recargar la página y comprobar que el doc sigue ahí
      await page.reload({ waitUntil: 'domcontentloaded' });
      await esperarBiblioteca(page, 60_000);
      await sleep(1200);
      const docsTrasReload = await leerDocsDB(page);
      const pagesTrasReload = (await leerPaginasDB(page)).filter((pp) => pp.docId === docMultiId);
      const persistOk =
        docsTrasReload.some((d) => d.id === docMultiId) &&
        pagesTrasReload.length >= 3 &&
        pagesTrasReload.every((pp) => pp.status === 'ready' && pp.processedBlob !== undefined);
      if (!persistOk) fallos.push(`tras recargar: doc existe=${docsTrasReload.some((d) => d.id === docMultiId)}, páginas=${pagesTrasReload.length}`);
      await shot(page, '08-persistencia-tras-recarga');

      check(
        7,
        'PDF multipágina generado por la app (3 páginas) + guardado persistente en IndexedDB',
        fallos.length === 0,
        `«Exportar PDF» → ${download.suggestedFilename()} (${val.bytes} B, cabecera ${val.cabecera.trim()}). pdfjs-dist: ${val.paginas} páginas (esperadas 3). IndexedDB antes de recargar: ${totalPages} páginas ready. Tras F5: doc presente=${docsTrasReload.some((d) => d.id === docMultiId)}, páginas=${pagesTrasReload.length} con processedBlob. ${fallos.length ? 'FALLOS: ' + fallos.join('; ') : 'Cumple: PDF multipágina real descargado y biblioteca persistente tras recarga.'}`,
        { val: { ...val, textos: undefined }, totalPages, persistOk, fallos }
      );
    } catch (e) {
      await drainToasts(page, allToasts);
      check(7, 'PDF multipágina + persistencia', false, `excepción: ${String(e?.message ?? e).split('\n')[0]}`, null);
      await shot(page, '07-FAIL');
    }

    /* ================================================================= */
    /* T5 — Unión de PDFs vectorial                                      */
    /* ================================================================= */
    try {
      await irABiblioteca(page);
      await page.waitForTimeout(500);

      const inputMerge = page.locator('input[accept="application/pdf,.pdf"][multiple]');
      await inputMerge.waitFor({ state: 'attached', timeout: 20_000 });
      const [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 180_000 }),
        inputMerge.setInputFiles([pdfs.a.file, pdfs.b.file])
      ]);
      const dlPath = path.join(ART, '09-pdfs-unidos.pdf');
      await download.saveAs(dlPath);
      await sleep(600);
      await drainToasts(page, allToasts);
      await shot(page, '09-union-descargada');

      const val = await validarPdf(dlPath, [
        ['DOC-A', 'PAGINA 1'],
        ['DOC-A', 'PAGINA 2'],
        ['DOC-A', 'PAGINA 3'],
        ['DOC-B', 'PAGINA 1'],
        ['DOC-B', 'PAGINA 2']
      ]);
      const esperadas = pdfs.a.paginas + pdfs.b.paginas;
      const abortErrors = pageErrors.filter((e) => /AbortError/i.test(e.message))
        .concat(consoleMsgs.filter((m) => m.type === 'error' && /AbortError/i.test(m.text))
        .map((m) => ({ message: m.text })));
      const toastsError = allToasts.filter((t) => t.error);

      const fallos = [];
      if (!val.cabecera.startsWith('%PDF-')) fallos.push('cabecera no válida: ' + val.cabecera);
      if (val.paginas !== esperadas) fallos.push(`páginas=${val.paginas}, esperadas=${esperadas}`);
      for (const d of val.detalle) {
        if (d.encontrados.length !== d.esperado.length) fallos.push(`página ${d.pagina}: texto vectorial incompleto (${d.encontrados.join(',') || 'nada'} de ${d.esperado.join(',')})`);
      }
      if (abortErrors.length > 0) fallos.push(`AbortError detectado: ${JSON.stringify(abortErrors).slice(0, 200)}`);
      if (toastsError.some((t) => /unir|abort/i.test(t.text))) fallos.push('toast de error en la unión: ' + JSON.stringify(toastsError));

      check(
        5,
        'Unir PDFs: fusión vectorial real (páginas exactas + texto intacto, descarga sin AbortError)',
        fallos.length === 0,
        `«Unir PDFs» → ${download.suggestedFilename()} (${val.bytes} B, cabecera ${val.cabecera.trim()}). pdfjs-dist: ${val.paginas} páginas = ${pdfs.a.paginas}+${pdfs.b.paginas} ✓. Texto vectorial por página: ${val.detalle.map((d) => `p${d.pagina}[${d.encontrados.join('+')}] ${d.caracteres}ch`).join(' · ')}. ${fallos.length ? 'FALLOS: ' + fallos.join('; ') : 'Descarga vía <a download> sin AbortError y sin toasts de error.'}`,
        { val: { ...val, textos: undefined }, pdfs, fallos }
      );
    } catch (e) {
      await drainToasts(page, allToasts);
      check(5, 'Unión de PDFs', false, `excepción: ${String(e?.message ?? e).split('\n')[0]}`, null);
      await shot(page, '09-FAIL');
    }

    /* ================================================================= */
    /* T8 — Backup ZIP: exportar → validar → importar → restaurado        */
    /* ================================================================= */
    try {
      await irABiblioteca(page);
      const btnAjustes = page.locator('button[aria-label="Ajustes"]');
      await btnAjustes.waitFor({ state: 'visible', timeout: 20_000 });
      await btnAjustes.click();
      await page.locator('h1').filter({ hasText: /ajustes/i }).first().waitFor({ state: 'visible', timeout: 30_000 });
      await page.waitForTimeout(500);

      const docsAntes = (await leerDocsDB(page)).length;
      const pagesAntes = (await leerPaginasDB(page)).length;

      // Exportar ZIP (descarga vía <a download>)
      const btnExportZip = page.locator('button:visible').filter({ hasText: 'Exportar biblioteca (ZIP)' }).first();
      await btnExportZip.waitFor({ state: 'visible', timeout: 20_000 });
      const [dlBackup] = await Promise.all([
        page.waitForEvent('download', { timeout: 180_000 }),
        btnExportZip.click()
      ]);
      const zipPath = path.join(ART, '10-backup.zip');
      await dlBackup.saveAs(zipPath);
      await sleep(500);
      await drainToasts(page, allToasts);
      await shot(page, '10-backup-exportado');

      // Validar el ZIP en Node con fflate
      const zipBytes = new Uint8Array(fs.readFileSync(zipPath));
      const entries = unzipSync(zipBytes);
      const nombres = Object.keys(entries);
      const manifestRaw = entries['manifest.json'];
      const manifest = manifestRaw ? JSON.parse(strFromU8(manifestRaw)) : null;
      const nPagesDirs = nombres.filter((n) => /^pages\/[^/]+\/original\./.test(n)).length;
      const nSignatures = nombres.filter((n) => /^signatures\/[^/]+\.png$/.test(n)).length;
      const zipOk =
        !!manifest && manifest.version === 2 &&
        (manifest.docs?.length ?? 0) >= docsAntes &&
        (manifest.pages?.length ?? 0) >= pagesAntes &&
        nPagesDirs >= pagesAntes;
      fs.writeFileSync(path.join(ART, '10-backup-manifest.json'), JSON.stringify(manifest, null, 2));

      // Importar el ZIP de vuelta
      const inputZip = page.locator('input[accept=".zip,application/zip"]');
      await inputZip.waitFor({ state: 'attached', timeout: 20_000 });
      await inputZip.setInputFiles(zipPath);
      let importToast = await esperarToast(page, 'Biblioteca importada|Error en la copia', 240_000);
      await sleep(1000);
      await drainToasts(page, allToasts);
      if (!importToast) {
        const t = allToasts.find((x) => x.success && /importada/i.test(x.text));
        if (t) importToast = t.text;
      }
      const docsDespues = await leerDocsDB(page);
      const pagesDespues = await leerPaginasDB(page);
      await shot(page, '11-backup-importado');

      const fallos = [];
      if (!zipOk) fallos.push(`ZIP inválido: manifest.version=${manifest?.version}, docs=${manifest?.docs?.length}/${docsAntes}, pages=${manifest?.pages?.length}/${pagesAntes}, blobs original=${nPagesDirs}`);
      if (!importToast || !/Biblioteca importada/i.test(importToast)) fallos.push(`toast de importación ausente o inesperado: ${JSON.stringify(importToast)}`);
      if (docsDespues.length < docsAntes) fallos.push(`docs tras importar=${docsDespues.length} < antes=${docsAntes}`);
      if (pagesDespues.length < pagesAntes) fallos.push(`páginas tras importar=${pagesDespues.length} < antes=${pagesAntes}`);

      check(
        8,
        'Backup ZIP: exportar (estructura válida) → importar → biblioteca restaurada en IndexedDB',
        fallos.length === 0,
        `Export → ${dlBackup.suggestedFilename()} (${zipBytes.length} B). ZIP: ${nombres.length} entradas; manifest v${manifest?.version} con ${manifest?.docs?.length ?? 0} docs, ${manifest?.pages?.length ?? 0} páginas, ${nSignatures} firmas; blobs original=${nPagesDirs}. Import → toast=${JSON.stringify(importToast)}; IndexedDB: docs ${docsAntes}→${docsDespues.length}, páginas ${pagesAntes}→${pagesDespues.length}. ${fallos.length ? 'FALLOS: ' + fallos.join('; ') : 'Cumple: ZIP portátil válido (fflate) y restauración completa sin errores.'}`,
        { zip: { entradas: nombres.length, manifestResumen: manifest && { version: manifest.version, docs: manifest.docs?.length, pages: manifest.pages?.length, signatures: manifest.signatures?.length }, nPagesDirs, nSignatures }, importToast, docsAntes, docsDespues: docsDespues.length, pagesAntes, pagesDespues: pagesDespues.length, fallos }
      );
    } catch (e) {
      await drainToasts(page, allToasts);
      check(8, 'Backup ZIP export/import', false, `excepción: ${String(e?.message ?? e).split('\n')[0]}`, null);
      await shot(page, '10-FAIL');
    }

    /* ================================================================= */
    /* T6 — Cero errores de consola / página / HTTP                      */
    /* ================================================================= */
    const clasificadas = consoleMsgs
      .filter((m) => m.type === 'error')
      .map((m) => ({ ...m, clase: clasificarConsola(m) }));
    const appErrors = clasificadas.filter((m) => m.clase === 'app');
    const ruidoRed = clasificadas.filter((m) => m.clase !== 'app');

    const esPageerrorRed = (e) => /Failed to fetch|NetworkError|net::ERR_|Load failed/i.test(e.message);
    const pageErrorsApp = pageErrors.filter((e) => !(e.fase === 'ocr-offline' && esPageerrorRed(e)));
    const pageErrorsRed = pageErrors.filter((e) => e.fase === 'ocr-offline' && esPageerrorRed(e));

    const okT6 =
      appErrors.length === 0 && pageErrorsApp.length === 0 && badResponses.length === 0;
    check(
      6,
      'Cero console.error de la app, cero pageerror, cero respuestas HTTP>=400',
      okT6,
      `console.error de la app=${appErrors.length}; pageerror de la app=${pageErrorsApp.length}; HTTP>=400=${badResponses.length}. ` +
      (ruidoRed.length || pageErrorsRed.length
        ? `Aparte (consecuencia directa del bloqueo de red externa durante la fase offline de T4, no fallo de la app en condiciones normales): ${ruidoRed.length} mensajes de recurso + ${pageErrorsRed.length} pageerror [${pageErrorsRed.map((e) => e.message).join(' | ') || '—'}].`
        : 'Sin mensajes inducidos por el bloqueo de red.') +
      (failedRequests.length ? ` Peticiones fallidas (no bloqueadas por el test): ${failedRequests.length} ${JSON.stringify(failedRequests.slice(0, 3))}.` : ''),
      { appErrors, ruidoRed, pageErrorsApp, pageErrorsRed, badResponses, failedRequests, peticionesBloqueadas: net.blocked.length, servidasLocalmente: net.servedLocal }
    );

    /* ---------- artefactos e informe ---------- */
    fs.writeFileSync(
      path.join(ART, 'consola-capturada.json'),
      JSON.stringify({ consoleMsgs, pageErrors, badResponses, failedRequests, toasts: allToasts, net }, null, 2)
    );
    fs.writeFileSync(
      path.join(ART, 'resultado-aceptacion.json'),
      JSON.stringify({
        fecha: new Date().toISOString(),
        base: BASE,
        viewport: '412x915 @2.5x',
        build: 'dist/ (vite preview :4173)',
        duracionMs: Date.now() - t0,
        resultados: results
      }, null, 2)
    );

    console.log('\n────────────── RESUMEN (Criterio de aceptación) ──────────────');
    for (const r of results) {
      console.log(`${r.ok ? '✓' : '✗'} T${r.id}  ${r.nombre}`);
    }
    const allOk = results.every((r) => r.ok);
    console.log(`\nRESULTADO GLOBAL: ${allOk ? 'PASS ✓' : 'FAIL ✗'} (${results.filter((r) => r.ok).length}/${results.length} pruebas)`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    await preview.stop();
  }

  process.exit(results.length && results.every((r) => r.ok) ? 0 : 1);
}

main().catch((e) => {
  console.error('FALLO DEL PROPIO TEST:', e);
  process.exit(2);
});
