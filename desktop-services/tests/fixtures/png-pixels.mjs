import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';

export function decodePng(png) {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  assert.equal(png[24], 8, '8-bit PNG channels');
  assert.ok(png[25] === 2 || png[25] === 6, 'RGB or RGBA screenshot');
  assert.equal(png[28], 0, 'non-interlaced PNG');
  const channels = png[25] === 2 ? 3 : 4;
  const compressed = [];
  for (let offset = 8; offset + 12 <= png.length;) {
    const length = png.readUInt32BE(offset);
    if (png.toString('ascii', offset + 4, offset + 8) === 'IDAT') {
      compressed.push(png.subarray(offset + 8, offset + 8 + length));
    }
    offset += length + 12;
  }
  const rows = inflateSync(Buffer.concat(compressed));
  const stride = width * channels;
  assert.equal(rows.length, height * (stride + 1));
  let previous = Buffer.alloc(stride);
  for (let y = 0; y < height; y += 1) {
    const offset = y * (stride + 1);
    const filter = rows[offset];
    const current = rows.subarray(offset + 1, offset + 1 + stride);
    for (let i = 0; i < stride; i += 1) {
      const left = i >= channels ? current[i - channels] : 0;
      const above = previous[i];
      const corner = i >= channels ? previous[i - channels] : 0;
      let predictor = [0, left, above, (left + above) >> 1][filter];
      if (filter === 4) {
        const estimate = left + above - corner;
        const distances = [left, above, corner].map(value => Math.abs(estimate - value));
        predictor = [left, above, corner][distances.indexOf(Math.min(...distances))];
      }
      current[i] += predictor;
    }
    previous = current;
  }
  return { width, height, colorAt: (x, y) => rows.readUIntBE(y * (stride + 1) + 1 + x * channels, 3) };
}
