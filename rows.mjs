const magnitude = Uint8Array.from({ length: 256 }, (_, n) => Math.min(n, 256 - n));

export function filterPlanes({ pixels, bpp }, width, height) {
  const rowBytes = width * bpp;
  const stride = rowBytes + 1;
  const planes = Array.from({ length: 5 }, () => Buffer.allocUnsafe(height * stride));
  const adaptive = Buffer.allocUnsafe(height * stride);
  const sums = new Int32Array(5);
  for (let y = 0; y < height; y++) {
    const start = y * stride;
    const p = y * rowBytes;
    for (let f = 0; f < 5; f++) planes[f][start] = f;
    sums.fill(0);
    for (let x = 0; x < rowBytes; x++) {
      const pixel = pixels[p + x];
      const left = x >= bpp ? pixels[p + x - bpp] : 0;
      const up = y ? pixels[p + x - rowBytes] : 0;
      const corner = y && x >= bpp ? pixels[p + x - rowBytes - bpp] : 0;
      const da = Math.abs(up - corner), db = Math.abs(left - corner);
      const dc = Math.abs(left + up - 2 * corner);
      const paeth = da <= db && da <= dc ? left : db <= dc ? up : corner;
      const sub = (pixel - left) & 255, vertical = (pixel - up) & 255;
      const average = (pixel - ((left + up) >>> 1)) & 255, predicted = (pixel - paeth) & 255;
      const d = start + 1 + x;
      planes[0][d] = pixel;
      planes[1][d] = sub;
      planes[2][d] = vertical;
      planes[3][d] = average;
      planes[4][d] = predicted;
      sums[0] += magnitude[pixel];
      sums[1] += magnitude[sub];
      sums[2] += magnitude[vertical];
      sums[3] += magnitude[average];
      sums[4] += magnitude[predicted];
    }
    let best = 0;
    for (let f = 1; f < 5; f++) if (sums[f] < sums[best]) best = f;
    planes[best].copy(adaptive, start, start, start + stride);
  }
  return { planes, adaptive, stride };
}
