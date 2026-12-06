'use strict';

/**
 * 生成 build/icon.ico（纯 Node，不依赖任何图形库）。
 *
 * 仓库里不放二进制图标，构建前跑一次本脚本即可得到一个 256×256 的
 * 等轴测草地方块图标，供 electron-builder 使用：
 *
 *   node scripts/make-icon.js
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SIZE = 256;
const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'build', 'icon.ico');

/* ---------------- 绘制 ---------------- */

function inQuad(px, py, q) {
  // 凸四边形点内测试（按顺序给出四个顶点）
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    const cross = (b[0] - a[0]) * (py - a[1]) - (b[1] - a[1]) * (px - a[0]);
    if (cross === 0) continue;
    const s = cross > 0 ? 1 : -1;
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

function draw() {
  const px = Buffer.alloc(SIZE * SIZE * 4); // RGBA
  const cx = SIZE / 2;

  // 顶面 / 左面 / 右面
  const top = [
    [cx, 40],
    [212, 86],
    [cx, 132],
    [44, 86]
  ];
  const left = [
    [44, 86],
    [cx, 132],
    [cx, 216],
    [44, 170]
  ];
  const right = [
    [212, 86],
    [cx, 132],
    [cx, 216],
    [212, 170]
  ];

  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const i = (y * SIZE + x) * 4;
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      const p = x + 0.5;
      const q = y + 0.5;
      if (inQuad(p, q, top)) {
        r = 0x7c;
        g = 0xb3;
        b = 0x42;
        a = 255;
      } else if (inQuad(p, q, left)) {
        r = 0x2e;
        g = 0x7d;
        b = 0x32;
        a = 255;
      } else if (inQuad(p, q, right)) {
        r = 0x55;
        g = 0x8b;
        b = 0x2f;
        a = 255;
      }
      px[i] = r;
      px[i + 1] = g;
      px[i + 2] = b;
      px[i + 3] = a;
    }
  }
  return px;
}

/* ---------------- PNG 编码 ---------------- */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePng(rgba, size) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

/* ---------------- ICO 封装 ---------------- */

function encodeIco(png, size) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // 1 = icon
  header.writeUInt16LE(1, 4); // 1 张图

  const entry = Buffer.alloc(16);
  entry[0] = size >= 256 ? 0 : size; // 0 表示 256
  entry[1] = size >= 256 ? 0 : size;
  entry[2] = 0;
  entry[3] = 0;
  entry.writeUInt16LE(1, 4); // planes
  entry.writeUInt16LE(32, 6); // bpp
  entry.writeUInt32LE(png.length, 8);
  entry.writeUInt32LE(22, 12); // 数据偏移

  return Buffer.concat([header, entry, png]);
}

function main() {
  const png = encodePng(draw(), SIZE);
  const ico = encodeIco(png, SIZE);
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, ico);
  console.log(`[icon] 已生成 ${path.relative(ROOT, OUT)}（${(ico.length / 1024).toFixed(1)} KB）`);
}

main();
