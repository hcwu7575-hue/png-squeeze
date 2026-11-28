import { deflateRawSync } from 'node:zlib';

// Price each long, uniform run with the same-filter history it could inherit.
// A five-state shortest path then trades the run costs against changing filter.
// The history is deliberately optimistic; the transition charge discourages
// fragments which would never establish that history in the real stream.
export function runSearch(planes, stride, height) {
  const rows = 24;
  const count = Math.ceil(height / rows);
  const back = new Uint8Array(count * 5);
  let prev = new Float64Array(5);
  for (let k = 0; k < count; k++) {
    const start = k * rows * stride;
    const end = Math.min(height, (k + 1) * rows) * stride;
    const next = new Float64Array(5);
    for (let f = 0; f < 5; f++) {
      const plane = planes[f];
      const cost = deflateRawSync(plane.subarray(start, end), {
        level: 4,
        dictionary: plane.subarray(Math.max(0, start - 32768), start),
      }).length;
      let best = Infinity, from = 0;
      for (let p = 0; p < 5; p++) {
        const score = prev[p] + (p === f || k === 0 ? 0 : 12);
        if (score < best) { best = score; from = p; }
      }
      next[f] = cost + best;
      back[k * 5 + f] = from;
    }
    prev = next;
  }
  let f = 0;
  for (let p = 1; p < 5; p++) if (prev[p] < prev[f]) f = p;
  const out = Buffer.allocUnsafe(stride * height);
  for (let k = count - 1; k >= 0; k--) {
    const start = k * rows * stride;
    const end = Math.min(out.length, start + rows * stride);
    planes[f].copy(out, start, start, end);
    f = back[k * 5 + f];
  }
  return out;
}

// Also compress several following, unchanged rows. This prices the cost of
// returning to the surrounding filter sequence.
// Unlike the run-search estimate, the dictionary here is the actual selected
// output, including all earlier modifications.
export function localSearch(planes, stride, height, seed, { rows, lookahead, prefix = 0, level = 4 }) {
  const out = Buffer.from(seed);
  for (let y = 0; y < height; y += rows) {
    const start = y * stride;
    const end = Math.min(height, y + rows) * stride;
    const future = Math.min(height, y + rows + lookahead) * stride;
    const past = Math.max(0, y - prefix) * stride;
    const data = out.subarray(past, future);
    const options = {
      level,
      dictionary: out.subarray(Math.max(0, past - 32768), past),
    };
    // Visit the seed first, retaining it when alternatives merely tie.
    let best = deflateRawSync(data, options).length, choice = 5;
    for (let f = 0; f < 5; f++) {
      let same = true;
      for (let p = start; p < end; p += stride) {
        if (seed[p] !== f) { same = false; break; }
      }
      if (same) continue;
      planes[f].copy(out, start, start, end);
      const cost = deflateRawSync(data, options).length;
      if (cost < best) { best = cost; choice = f; }
    }
    (choice === 5 ? seed : planes[choice]).copy(out, start, start, end);
  }
  return out;
}
