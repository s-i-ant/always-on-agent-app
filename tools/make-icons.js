/**
 * Generates the PWA icon set as PNGs with no image library.
 *
 * No ImageMagick or other image tooling needed (it often isn't installed, and
 * installing it needs root), so this writes PNGs directly: raw RGBA scanlines, zlib-deflated, wrapped in the
 * IHDR/IDAT/IEND chunk structure. Shapes are drawn from signed distance
 * functions with 3x3 supersampling so edges stay clean at 180px.
 *
 * Run: node tools/make-icons.js
 */
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'icons');

// Three overlapping As — "AAA" — in paper on the app's cobalt accent.
// Deliberately unrelated to any Anthropic palette or mark: this app must not
// be mistaken for an official one.
const BG = [0x27, 0x47, 0xc9, 0xff];
const FG = [0xff, 0xfd, 0xf9, 0xff];

const crcTable = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf) >>> 0;
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// --- signed distance helpers, all in normalised 0..1 space ---

function sdRoundRect(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - (hw - r);
  const qy = Math.abs(py - cy) - (hh - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function sdSegment(px, py, ax, ay, bx, by, halfWidth) {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy)) - halfWidth;
}

/**
 * Three As side by side, the middle one taller, overlapping like peaks: the
 * app's initials. Each A is two legs meeting at the apex plus a crossbar;
 * distance-to-segment gives round caps and joins for free. Coordinates are
 * in a 0..100 box, centred vertically.
 */
function markDistance(px, py, scale) {
  const s = (v) => 0.5 + (v / 100 - 0.5) * scale;
  const BASE = 71;
  const leg = (3.5 / 100) * scale;
  const bar = (3 / 100) * scale;
  let d = Infinity;
  for (const [x, w] of [[29, 30], [50, 40], [71, 30]]) {
    const apexY = BASE - w * 1.05;
    const barY = BASE - w * 0.36;
    d = Math.min(d,
      sdSegment(px, py, s(x - w / 2), s(BASE), s(x), s(apexY), leg),
      sdSegment(px, py, s(x), s(apexY), s(x + w / 2), s(BASE), leg),
      sdSegment(px, py, s(x - w * 0.26), s(barY), s(x + w * 0.26), s(barY), bar));
  }
  return d;
}

function renderIcon(size, { rounded, markScale }) {
  const rgba = Buffer.alloc(size * size * 4);
  const SS = 3;
  const bgRadius = rounded ? 0.2 : 0;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let bgCov = 0;
      let fgCov = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const px = (x + (sx + 0.5) / SS) / size;
          const py = (y + (sy + 0.5) / SS) / size;
          if (rounded) {
            if (sdRoundRect(px, py, 0.5, 0.5, 0.5, 0.5, bgRadius) <= 0) bgCov++;
          } else {
            bgCov++;
          }
          if (markDistance(px, py, markScale) <= 0) fgCov++;
        }
      }
      const total = SS * SS;
      const bgA = bgCov / total;
      const fgA = fgCov / total;
      const i = (y * size + x) * 4;
      // Composite mark over background, then background over transparency.
      for (let c = 0; c < 3; c++) {
        rgba[i + c] = Math.round((BG[c] * bgA * (1 - fgA) + FG[c] * fgA) / Math.max(bgA, fgA, 1e-6));
      }
      rgba[i + 3] = Math.round(255 * Math.max(bgA, fgA));
    }
  }
  return encodePng(size, size, rgba);
}

fs.mkdirSync(OUT_DIR, { recursive: true });

const targets = [
  // iOS applies its own mask, so this is a full square with a normal mark.
  { file: 'apple-touch-icon.png', size: 180, rounded: false, markScale: 1 },
  { file: 'icon-192.png', size: 192, rounded: true, markScale: 1 },
  { file: 'icon-512.png', size: 512, rounded: true, markScale: 1 },
  // Maskable icons get aggressively cropped, so the mark shrinks into the
  // ~80% safe zone and the background bleeds to the edges.
  { file: 'icon-512-maskable.png', size: 512, rounded: false, markScale: 0.66 },
  { file: 'favicon-64.png', size: 64, rounded: true, markScale: 1 },
];

for (const t of targets) {
  const png = renderIcon(t.size, t);
  fs.writeFileSync(path.join(OUT_DIR, t.file), png);
  console.log(`wrote ${t.file} (${t.size}x${t.size}, ${png.length} bytes)`);
}
