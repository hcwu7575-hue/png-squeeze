import { crc32, inflateSync } from 'node:zlib';

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// The input contract guarantees RGBA8 with a zero filter byte on every row.
export function readScreenshot(file) {
  if (!file.subarray(0, 8).equals(signature) || file[24] !== 8 || file[25] !== 6 || file[28] !== 0) {
    throw new Error('Expected a non-interlaced RGBA8 screenshot');
  }
  const width = file.readUInt32BE(16);
  const height = file.readUInt32BE(20);
  const rowBytes = width * 4;
  const chunks = [];
  for (let p = 8; p < file.length;) {
    const size = file.readUInt32BE(p);
    if (file.toString('ascii', p + 4, p + 8) === 'IDAT') chunks.push(file.subarray(p + 8, p + 8 + size));
    p += size + 12;
  }
  const raw = inflateSync(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks));
  if (raw.length !== (rowBytes + 1) * height) throw new Error('Unexpected scanline length');
  const rgba = Buffer.allocUnsafe(rowBytes * height);
  for (let y = 0, p = 0; y < height; y++, p += rowBytes + 1) {
    if (raw[p] !== 0) throw new Error('Expected unfiltered screenshot input');
    raw.copy(rgba, y * rowBytes, p + 1, p + 1 + rowBytes);
  }
  return { width, height, rgba };
}

export function inspect(rgba) {
  const byColour = new Map();
  const colours = [];
  const indices = Buffer.allocUnsafe(rgba.length / 4);
  let indexed = true;
  let grey = true;
  let opaque = true;
  let key = -1;
  let canKey = true;
  for (let i = 0, p = 0; p < rgba.length; i++, p += 4) {
    const r = rgba[p], g = rgba[p + 1], b = rgba[p + 2], a = rgba[p + 3];
    const rgb = (r << 16) | (g << 8) | b;
    if (r !== g || r !== b) grey = false;
    if (a !== 255) {
      opaque = false;
      if (a !== 0 || (key !== -1 && key !== rgb)) canKey = false;
      key = rgb;
    }
    if (indexed) {
      const colour = rgb * 256 + a;
      let index = byColour.get(colour);
      if (index === undefined) {
        index = colours.length;
        if (index === 256) {
          indexed = false;
          continue;
        }
        byColour.set(colour, index);
        colours.push({ r, g, b, a, index, count: 0 });
      }
      indices[i] = index;
      colours[index].count++;
    }
  }
  if (canKey && key >= 0) {
    const r = key >>> 16, g = (key >>> 8) & 255, b = key & 255;
    for (let p = 0; p < rgba.length; p += 4) {
      if (rgba[p] === r && rgba[p + 1] === g && rgba[p + 2] === b && rgba[p + 3] === 255) {
        canKey = false;
        break;
      }
    }
  }
  return { grey, opaque, key: canKey ? key : -1, colours: indexed ? colours : null, indices };
}

export function indexedForm(indices, order) {
  const remap = Buffer.alloc(256);
  const palette = Buffer.allocUnsafe(order.length * 3);
  const alphas = Buffer.allocUnsafe(order.length);
  let alphaLength = 0;
  let identity = true;
  for (let i = 0; i < order.length; i++) {
    const c = order[i];
    remap[c.index] = i;
    if (c.index !== i) identity = false;
    palette[i * 3] = c.r;
    palette[i * 3 + 1] = c.g;
    palette[i * 3 + 2] = c.b;
    alphas[i] = c.a;
    if (c.a !== 255) alphaLength = i + 1;
  }
  let pixels = indices;
  if (!identity) {
    pixels = Buffer.allocUnsafe(indices.length);
    for (let i = 0; i < indices.length; i++) pixels[i] = remap[indices[i]];
  }
  return { type: 3, bpp: 1, pixels, palette, trns: alphaLength ? alphas.subarray(0, alphaLength) : null };
}

export function directForm(rgba, info) {
  const alpha = !info.opaque && info.key < 0;
  const bpp = (info.grey ? 1 : 3) + Number(alpha);
  const type = [0, 0, 4, 2, 6][bpp];
  let pixels = rgba;
  if (type !== 6) {
    pixels = Buffer.allocUnsafe(rgba.length / 4 * bpp);
    for (let p = 0, i = 0; p < rgba.length; p += 4) {
      pixels[i++] = rgba[p];
      if (!info.grey) {
        pixels[i++] = rgba[p + 1];
        pixels[i++] = rgba[p + 2];
      }
      if (alpha) pixels[i++] = rgba[p + 3];
    }
  }
  let trns = null;
  if (info.key >= 0) {
    const r = info.key >>> 16, g = (info.key >>> 8) & 255, b = info.key & 255;
    trns = Buffer.from(info.grey ? [0, r] : [0, r, 0, g, 0, b]);
  }
  return { type, bpp, pixels, trns, palette: null };
}

function chunk(tag, data) {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length);
  out.write(tag, 4, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

export function writePng(width, height, form, compressed) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = form.type;
  const chunks = [signature, chunk('IHDR', header)];
  if (form.palette) chunks.push(chunk('PLTE', form.palette));
  if (form.trns) chunks.push(chunk('tRNS', form.trns));
  chunks.push(chunk('IDAT', compressed), chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}
