import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  const combined = Buffer.concat([typeBuf, data]);
  crcBuf.writeUInt32BE(crc32(combined), 0);
  return Buffer.concat([len, combined, crcBuf]);
}

function renderSchoolPng(size: number, maskable: boolean): Buffer {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const bg = [15, 61, 62, 255]; // #0f3d3e deep academic teal
  const gold = [200, 155, 60, 255]; // #c89b3c warm brass accent
  const cream = [248, 250, 252, 255]; // #f8fafc crisp light crest

  const pad = maskable ? 0.16 : 0.08;
  const minBound = size * pad;
  const maxBound = size * (1 - pad);
  const center = size / 2;

  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0; // filter none
    for (let x = 0; x < size; x++) {
      const idx = rowStart + 1 + x * 4;
      let color = bg;

      const inFrame =
        x >= minBound &&
        x <= maxBound &&
        y >= minBound &&
        y <= maxBound &&
        (x < minBound + size * 0.03 ||
          x > maxBound - size * 0.03 ||
          y < minBound + size * 0.03 ||
          y > maxBound - size * 0.03);

      // Diamond crest / academic mortarboard center motif
      const dx = Math.abs(x - center) / (size * (maskable ? 0.24 : 0.28));
      const dy = Math.abs(y - center * 0.92) / (size * (maskable ? 0.16 : 0.19));
      const inCap = dx + dy <= 1.0;

      const inBase =
        Math.abs(x - center) <= size * (maskable ? 0.14 : 0.17) &&
        y >= center * 1.06 &&
        y <= center * 1.32;

      if (inCap || inBase) {
        color = cream;
      } else if (inFrame) {
        color = gold;
      }

      raw[idx] = color[0];
      raw[idx + 1] = color[1];
      raw[idx + 2] = color[2];
      raw[idx + 3] = color[3];
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw);
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

const pubDir = path.resolve(process.cwd(), 'public');
fs.mkdirSync(pubDir, {recursive: true});
fs.writeFileSync(path.join(pubDir, 'pwa-192x192.png'), renderSchoolPng(192, false));
fs.writeFileSync(path.join(pubDir, 'pwa-512x512.png'), renderSchoolPng(512, false));
fs.writeFileSync(path.join(pubDir, 'pwa-maskable-512x512.png'), renderSchoolPng(512, true));
fs.writeFileSync(path.join(pubDir, 'apple-touch-icon.png'), renderSchoolPng(180, false));
console.log('Generated PWA PNG icons in /public');
