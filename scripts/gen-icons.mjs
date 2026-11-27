/*
 * Genera los iconos PWA reales (192/512 any + maskable) y favicon.svg sin dependencias.
 * Dibuja el glyph con SDFs por píxel a 1024px y reescala con filtro de caja.
 */
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(__dirname, '..', 'public', 'icons');
fs.mkdirSync(outDir, { recursive: true });

/* ---------- PNG encoder ---------- */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function encodePNG(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filtro 0
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

/* ---------- SDF helpers ---------- */

function sdRoundRect(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - (hw - r);
  const qy = Math.abs(py - cy) - (hh - r);
  const ox = Math.max(qx, 0);
  const oy = Math.max(qy, 0);
  return Math.min(Math.max(qx, qy), 0) + Math.hypot(ox, oy) - r;
}

const AA = 1.25; // feather en px a 1024

function cover(base, color, d) {
  const a = Math.max(0, Math.min(1, 0.5 - d / AA));
  if (a <= 0) return;
  const w = 1024;
  const i = base.offset;
  base.r[i] = Math.round(color[0] * a + base.r[i] * (1 - a));
  base.g[i] = Math.round(color[1] * a + base.g[i] * (1 - a));
  base.b[i] = Math.round(color[2] * a + base.b[i] * (1 - a));
  base.a[i] = Math.round(255 * a + base.a[i] * (1 - a));
}

const COLORS = {
  bgTop: [24, 24, 27],
  bgBottom: [9, 9, 11],
  sheet: [244, 244, 245],
  line: [161, 161, 170],
  accent: [34, 211, 238]
};

function drawIcon(scale) {
  // scale: 1 = normal (glyph ocupa ~72%), 0.78 = maskable (glyph al 66% con sangrado de fondo)
  const buf = {
    r: new Uint8Array(1024 * 1024),
    g: new Uint8Array(1024 * 1024),
    b: new Uint8Array(1024 * 1024),
    a: new Uint8Array(1024 * 1024),
    offset: 0
  };

  const cx = 512;
  const cy = 512;

  for (let y = 0; y < 1024; y++) {
    for (let x = 0; x < 1024; x++) {
      buf.offset = y * 1024 + x;

      // fondo
      const gy = y / 1024;
      const bg = [
        COLORS.bgTop[0] + (COLORS.bgBottom[0] - COLORS.bgTop[0]) * gy,
        COLORS.bgTop[1] + (COLORS.bgBottom[1] - COLORS.bgTop[1]) * gy,
        COLORS.bgTop[2] + (COLORS.bgBottom[2] - COLORS.bgTop[2]) * gy
      ];
      const dBg = scale === 1 ? sdRoundRect(x, y, cx, cy, 512, 512, 224) : -1;
      cover(buf, bg, dBg);

      // glyph escalado alrededor del centro
      const gx = cx + (x - cx) / scale;
      const gy2 = cy + (y - cy) / scale;

      // hoja (documento)
      const dSheet = sdRoundRect(gx, gy2, 512, 512, 208, 280, 32);
      cover(buf, COLORS.sheet, dSheet);

      // líneas de texto
      for (let i = 0; i < 4; i++) {
        const ly = 430 + i * 62;
        const hw = i === 3 ? 96 : 140;
        const dLine = sdRoundRect(gx, gy2, 512, ly, hw, 9, 9);
        cover(buf, COLORS.line, dLine);
      }

      // corchetes de escaneo (4 esquinas)
      const bt = 30; // grosor de barra
      const L = 150; // largo de brazo
      const R = 24; // radio
      const bx = 322;
      const by = 250;
      const bw = 380;
      const bh = 524;
      const brackets = [
        // TL: barra horizontal + vertical
        [sdRoundRect(gx, gy2, bx + L / 2, by, L / 2, bt / 2, bt / 2), sdRoundRect(gx, gy2, bx, by + L / 2, bt / 2, L / 2, bt / 2)],
        [sdRoundRect(gx, gy2, bx + bw - L / 2, by, L / 2, bt / 2, bt / 2), sdRoundRect(gx, gy2, bx + bw, by + L / 2, bt / 2, L / 2, bt / 2)],
        [sdRoundRect(gx, gy2, bx + bw - L / 2, by + bh, L / 2, bt / 2, bt / 2), sdRoundRect(gx, gy2, bx + bw, by + bh - L / 2, bt / 2, L / 2, bt / 2)],
        [sdRoundRect(gx, gy2, bx + L / 2, by + bh, L / 2, bt / 2, bt / 2), sdRoundRect(gx, gy2, bx, by + bh - L / 2, bt / 2, L / 2, bt / 2)]
      ];
      const dB = Math.min(...brackets.flat());
      cover(buf, COLORS.accent, dB);

      // línea de escaneo
      const dScan = sdRoundRect(gx, gy2, 512, 512, 250, 14, 14);
      cover(buf, COLORS.accent, dScan);
    }
  }

  const rgba = Buffer.alloc(1024 * 1024 * 4);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j++) {
    rgba[i] = buf.r[j];
    rgba[i + 1] = buf.g[j];
    rgba[i + 2] = buf.b[j];
    rgba[i + 3] = buf.a[j];
  }
  return rgba;
}

function downscale(rgba, srcW, targetW) {
  const f = srcW / targetW;
  const out = Buffer.alloc(targetW * targetW * 4);
  for (let ty = 0; ty < targetW; ty++) {
    for (let tx = 0; tx < targetW; tx++) {
      const x0 = Math.floor(tx * f);
      const x1 = Math.min(srcW, Math.ceil((tx + 1) * f));
      const y0 = Math.floor(ty * f);
      const y1 = Math.min(srcW, Math.ceil((ty + 1) * f));
      // promedio premultiplicado y después un-premultiplicar
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * srcW + x) * 4;
          const al = rgba[i + 3] / 255;
          r += rgba[i] * al;
          g += rgba[i + 1] * al;
          b += rgba[i + 2] * al;
          a += rgba[i + 3];
          n++;
        }
      }
      const o = (ty * targetW + tx) * 4;
      const avgA = a / n;
      const prem = (a / 255) / n; // alpha medio 0..1
      if (prem > 0.0001) {
        out[o] = Math.round(r / (prem * n));
        out[o + 1] = Math.round(g / (prem * n));
        out[o + 2] = Math.round(b / (prem * n));
      } else {
        out[o] = out[o + 1] = out[o + 2] = 0;
      }
      out[o + 3] = Math.round(avgA);
    }
  }
  return out;
}

console.log('Generando icono 1024 (normal)…');
const normal = drawIcon(1);
console.log('Generando icono 1024 (maskable)…');
const maskable = drawIcon(0.78);

for (const size of [512, 192]) {
  fs.writeFileSync(path.join(outDir, `icon-${size}.png`), encodePNG(size, size, downscale(normal, 1024, size)));
  fs.writeFileSync(path.join(outDir, `icon-maskable-${size}.png`), encodePNG(size, size, downscale(maskable, 1024, size)));
  console.log(`ok: icon-${size}.png, icon-maskable-${size}.png`);
}
console.log('Iconos generados en public/icons/');
