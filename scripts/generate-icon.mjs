// Generates build/icon.png (default 1024x1024) — the app icon for all
// platforms. electron-builder turns the 512px+ PNG into .icns/.ico/sized
// .png sets as needed.
//
// Pure Node (node:zlib + node:fs): draws a dark rounded tile with a vertical
// gradient and a lightning bolt in the app's accent blue, 2x2 supersampled
// for smooth edges. No dependencies, no image tooling.
//
// Usage: node scripts/generate-icon.mjs [outputPath] [size]
import { deflateSync } from "node:zlib";
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const out = process.argv[2] ?? "build/icon.png";
const size = Number(process.argv[3] ?? 1024);

// ---- minimal PNG encoder -------------------------------------------------

const crcTable = (() => {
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
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])));
  return Buffer.concat([len, typeBuf, data, crc]);
}

function encodePng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0))
  ]);
}

// ---- drawing ---------------------------------------------------------------

function lerp(a, b, t) {
  return a.map((v, i) => Math.round(v + (b[i] - v) * t));
}

// colors (rgb)
const bgTop = [0x1e, 0x28, 0x3a]; // #1e283a — slightly lifted app background
const bgBottom = [0x0e, 0x12, 0x19]; // #0e1219
const boltTop = [0x92, 0xc1, 0xff]; // #92c1ff — bright accent
const boltBottom = [0x55, 0x8c, 0xf1]; // #558cf1 — app accent (#6ea8fe) darker

// lightning bolt, normalized to a unit box (x right, y down)
const BOLT = [
  [0.6, 0.0],
  [0.14, 0.56],
  [0.4, 0.56],
  [0.34, 1.0],
  [0.86, 0.4],
  [0.56, 0.4]
];

function inPolygon(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i][0];
    const yi = pts[i][1];
    const xj = pts[j][0];
    const yj = pts[j][1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function inRoundedRect(x, y, x0, y0, x1, y1, r) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const corners = [
    [x0 + r, y0 + r, x < x0 + r && y < y0 + r],
    [x1 - r, y0 + r, x > x1 - r && y < y0 + r],
    [x0 + r, y1 - r, x < x0 + r && y > y1 - r],
    [x1 - r, y1 - r, x > x1 - r && y > y1 - r]
  ];
  for (const [cx, cy, inCorner] of corners) {
    if (inCorner) {
      const dx = x - cx;
      const dy = y - cy;
      if (dx * dx + dy * dy > r * r) return false;
    }
  }
  return true;
}

const s = size;
const tile = { x0: s * 0.07, y0: s * 0.07, x1: s * 0.93, y1: s * 0.93 };
const radius = s * 0.21;
// bolt box: centered, a bit taller than wide
const boltBox = { x0: s * 0.33, y0: s * 0.22, x1: s * 0.67, y1: s * 0.78 };

const rgba = Buffer.alloc(s * s * 4);
for (let y = 0; y < s; y++) {
  for (let x = 0; x < s; x++) {
    // 2x2 supersample
    let coverage = 0;
    let r = 0;
    let g = 0;
    let b = 0;
    for (let sy = 0; sy < 2; sy++) {
      for (let sx = 0; sx < 2; sx++) {
        const px = x + (sx + 0.5) / 2;
        const py = y + (sy + 0.5) / 2;
        if (!inRoundedRect(px, py, tile.x0, tile.y0, tile.x1, tile.y1, radius)) continue;
        coverage++;
        const t = (py - tile.y0) / (tile.y1 - tile.y0);
        let [cr, cg, cb] = lerp(bgTop, bgBottom, t);
        // bolt?
        const nx = (px - boltBox.x0) / (boltBox.x1 - boltBox.x0);
        const ny = (py - boltBox.y0) / (boltBox.y1 - boltBox.y0);
        if (nx >= 0 && nx <= 1 && ny >= 0 && ny <= 1 && inPolygon(nx, ny, BOLT)) {
          [cr, cg, cb] = lerp(boltTop, boltBottom, t);
        }
        r += cr;
        g += cg;
        b += cb;
      }
    }
    const i = (y * s + x) * 4;
    const a = Math.round((coverage / 4) * 255);
    if (a === 0) continue;
    const n = coverage || 1;
    rgba[i] = Math.round(r / n);
    rgba[i + 1] = Math.round(g / n);
    rgba[i + 2] = Math.round(b / n);
    rgba[i + 3] = a;
  }
}

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, encodePng(s, s, rgba));
console.log(`wrote ${out} (${size}x${size})`);
