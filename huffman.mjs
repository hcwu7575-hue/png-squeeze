// Original deterministic DEFLATE writer. Tokens use (distance << 9) | length.
// Only immutable coding tables are shared between calls.
import { LENGTH_BASE, LENGTH_EXTRA, DISTANCE_BASE, DISTANCE_EXTRA, lengthCode, distanceCode } from './codes.mjs';

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Ordinary Huffman construction uses two sorted queues. The rare depth-limit
// case uses package merge, which finds an optimal length-limited prefix code.
function lengthsFor(freq, limit, complete = false) {
  const symbols = [];
  for (let s = 0; s < freq.length; s++) if (freq[s]) symbols.push(s);
  if (complete && symbols.length < 2) {
    for (let s = 0; s < freq.length; s++) {
      if (!freq[s]) { symbols.push(s); break; }
    }
  }
  symbols.sort((a, b) => (freq[a] || 1) - (freq[b] || 1) || a - b);
  const n = symbols.length;
  const result = new Uint8Array(freq.length);
  if (!n) { result[0] = 1; return result; }
  if (n === 1) { result[symbols[0]] = 1; return result; }
  const weight = new Float64Array(n * 2 - 1);
  const parent = new Int32Array(n * 2 - 1);
  parent.fill(-1);
  for (let i = 0; i < n; i++) weight[i] = freq[symbols[i]] || 1;
  let leaf = 0, branch = n;
  const take = (made) => {
    if (leaf < n && (branch >= made || weight[leaf] <= weight[branch])) return leaf++;
    return branch++;
  };
  for (let made = n; made < weight.length; made++) {
    const a = take(made), b = take(made);
    weight[made] = weight[a] + weight[b];
    parent[a] = parent[b] = made;
  }
  let deepest = 0;
  for (let i = 0; i < n; i++) {
    let depth = 0;
    for (let p = i; parent[p] !== -1; p = parent[p]) depth++;
    result[symbols[i]] = depth;
    if (depth > deepest) deepest = depth;
  }
  if (deepest <= limit) return result;

  result.fill(0);
  const leaves = symbols.map(s => ({ w: freq[s] || 1, s, a: null, b: null }));
  let list = leaves;
  for (let level = 1; level < limit; level++) {
    const packs = [];
    for (let i = 0; i + 1 < list.length; i += 2) {
      packs.push({ w: list[i].w + list[i + 1].w, s: -1, a: list[i], b: list[i + 1] });
    }
    const merged = [];
    let i = 0, j = 0;
    while (i < leaves.length || j < packs.length) {
      if (i < leaves.length && (j === packs.length || leaves[i].w <= packs[j].w)) merged.push(leaves[i++]);
      else merged.push(packs[j++]);
    }
    list = merged;
  }
  const stack = list.slice(0, 2 * n - 2);
  while (stack.length) {
    const item = stack.pop();
    if (item.s >= 0) result[item.s]++;
    else { stack.push(item.a, item.b); }
  }
  return result;
}

function codesFor(lengths) {
  const counts = new Uint16Array(16), next = new Uint16Array(16);
  for (const n of lengths) if (n) counts[n]++;
  let code = 0;
  for (let n = 1; n < 16; n++) next[n] = code = (code + counts[n - 1]) << 1;
  const codes = new Uint16Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const n = lengths[s];
    if (!n) continue;
    let c = next[n]++, reversed = 0;
    for (let i = 0; i < n; i++) { reversed = (reversed << 1) | (c & 1); c >>>= 1; }
    codes[s] = reversed;
  }
  return codes;
}

function runLengths(lengths) {
  const out = [], freq = new Uint32Array(19);
  const add = (symbol, extra = 0) => { out.push(symbol | (extra << 5)); freq[symbol]++; };
  for (let i = 0; i < lengths.length;) {
    const value = lengths[i];
    let end = i + 1;
    while (end < lengths.length && lengths[end] === value) end++;
    let run = end - i;
    if (!value) {
      while (run >= 11) { const n = Math.min(run, 138); add(18, n - 11); run -= n; }
      if (run >= 3) { const n = Math.min(run, 10); add(17, n - 3); run -= n; }
      while (run--) add(0);
    } else {
      add(value); run--;
      while (run >= 3) { const n = Math.min(run, 6); add(16, n - 3); run -= n; }
      while (run--) add(value);
    }
    i = end;
  }
  return { out, freq };
}

const FIXED_LENGTHS = new Uint8Array(288);
for (let s = 0; s < 288; s++) FIXED_LENGTHS[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
const FIXED_CODES = codesFor(FIXED_LENGTHS);
const FIXED_DIST_LENGTHS = new Uint8Array(32).fill(5);
const FIXED_DIST_CODES = codesFor(FIXED_DIST_LENGTHS);

function modelFor(freq, extra, bytes) {
  const lf = freq.slice(0, 286), df = freq.slice(286);
  lf[256] = 1;
  const ll = lengthsFor(lf, 15), dl = lengthsFor(df, 15);
  let nl = 286, nd = 30;
  while (nl > 257 && !ll[nl - 1]) nl--;
  while (nd > 1 && !dl[nd - 1]) nd--;
  const sequence = new Uint8Array(nl + nd);
  sequence.set(ll.subarray(0, nl)); sequence.set(dl.subarray(0, nd), nl);
  const rle = runLengths(sequence);
  const cl = lengthsFor(rle.freq, 7, true);
  let nc = 19;
  while (nc > 4 && !cl[CL_ORDER[nc - 1]]) nc--;
  let dynamic = 3 + 14 + 3 * nc + extra, fixed = 3 + 7 + extra;
  for (const value of rle.out) {
    const s = value & 31;
    dynamic += cl[s] + (s === 16 ? 2 : s === 17 ? 3 : s === 18 ? 7 : 0);
  }
  for (let s = 0; s < 286; s++) {
    dynamic += lf[s] * ll[s];
    if (s !== 256) fixed += lf[s] * FIXED_LENGTHS[s];
  }
  for (let s = 0; s < 30; s++) { dynamic += df[s] * dl[s]; fixed += 5 * df[s]; }
  // Estimate stored blocks with aligned five-byte headers. The first header
  // can cost up to two bits more when preceded by an unaligned compressed block.
  const stored = 8 * bytes + 40 * Math.max(1, Math.ceil(bytes / 65535));
  const type = dynamic <= fixed && dynamic <= stored ? 2 : fixed <= stored ? 1 : 0;
  return { ll, dl, cl, nl, nd, nc, rle: rle.out, type, cost: Math.min(dynamic, fixed, stored) };
}

function mergeNodes(a, b) {
  const freq = new Uint32Array(316);
  for (let s = 0; s < 316; s++) freq[s] = a.freq[s] + b.freq[s];
  const extra = a.extra + b.extra;
  return { start: a.start, end: b.end, byteStart: a.byteStart, byteEnd: b.byteEnd,
    freq, extra, model: modelFor(freq, extra, b.byteEnd - a.byteStart),
    prev: a.prev, next: b.next, candidate: null };
}

function planBlocks(data, tokens, count) {
  const step = Math.max(256, Math.ceil(count / 256));
  let first = null, previous = null, bytePos = 0;
  for (let start = 0; start < count || (!count && !first); start += step) {
    const end = Math.min(count, start + step), freq = new Uint32Array(316);
    const byteStart = bytePos;
    let extra = 0;
    for (let i = start; i < end; i++) {
      const t = tokens[i];
      if (t < 256) { freq[t]++; bytePos++; }
      else {
        const length = t & 511, distance = t >>> 9;
        const lc = lengthCode[length], dc = distanceCode[distance];
        freq[257 + lc]++; freq[286 + dc]++;
        extra += LENGTH_EXTRA[lc] + DISTANCE_EXTRA[dc]; bytePos += length;
      }
    }
    const node = { start, end, byteStart, byteEnd: bytePos, freq, extra,
      model: modelFor(freq, extra, bytePos - byteStart), prev: previous, next: null, candidate: null };
    if (previous) previous.next = node; else first = node;
    previous = node;
    if (!count) break;
  }
  if (bytePos !== data.length) throw new Error('DEFLATE token length does not match source');
  previous = null;
  // Adjacent agglomeration compares actual tree and header costs, retaining a
  // boundary only when its local distribution repays the extra block header.
  for (;;) {
    let best = null, bestSaving = 0;
    for (let a = first; a.next; a = a.next) {
      if (!a.candidate) a.candidate = mergeNodes(a, a.next);
      const saving = a.model.cost + a.next.model.cost - a.candidate.model.cost;
      if (saving > bestSaving) { bestSaving = saving; best = a; }
    }
    if (!best) break;
    const merged = best.candidate;
    // Cached neighbours may have been merged since this candidate was priced.
    merged.prev = best.prev; merged.next = best.next.next;
    if (merged.prev) { merged.prev.next = merged; merged.prev.candidate = null; }
    else first = merged;
    if (merged.next) merged.next.prev = merged;
  }
  // Cached merge alternatives reference their old neighbours, including nodes
  // removed from the live chain. Boundary refinement needs only forward links.
  for (let block = first; block; block = block.next) {
    block.prev = null;
    block.candidate = null;
  }
  refineBlocks(first, tokens, 256);
  return first;
}

// The merge grid locates distribution changes cheaply. Move each surviving
// boundary within a small fixed window, pricing both complete headers and trees.
// A coarse scan followed by two refinements keeps the work deterministic.
function refineBlocks(first, tokens, radius) {
  for (let a = first; a.next; a = a.next) {
    const b = a.next, origin = a.end;
    const lo = Math.max(a.start + 1, origin - radius), hi = Math.min(b.end - 1, origin + radius);
    const af = a.freq.slice(), bf = b.freq.slice();
    let at = origin, bytes = a.byteEnd, ae = a.extra, be = b.extra;
    let best = { at, bytes, ae, be, cost: a.model.cost + b.model.cost, am: a.model, bm: b.model, af: a.freq, bf: b.freq };
    function move(target) {
      while (at !== target) {
        const sign = at < target ? 1 : -1;
        const t = tokens[sign === 1 ? at++ : --at];
        if (t < 256) { af[t] += sign; bf[t] -= sign; bytes += sign; }
        else {
          const length = t & 511, distance = t >>> 9, l = lengthCode[length], d = distanceCode[distance];
          af[257 + l] += sign; bf[257 + l] -= sign; af[286 + d] += sign; bf[286 + d] -= sign;
          const e = sign * (LENGTH_EXTRA[l] + DISTANCE_EXTRA[d]); ae += e; be -= e; bytes += sign * length;
        }
      }
      const am = modelFor(af, ae, bytes - a.byteStart), bm = modelFor(bf, be, b.byteEnd - bytes);
      const cost = am.cost + bm.cost;
      if (cost < best.cost) best = { at, bytes, ae, be, cost, am, bm, af: af.slice(), bf: bf.slice() };
    }
    const coarse = Math.max(16, Math.ceil(radius / 8));
    for (let p = lo; p <= hi; p += coarse) move(p);
    move(hi);
    for (const step of [4, 1]) {
      const center = best.at, r = step === 4 ? coarse : 4;
      const low = Math.max(lo, center - r), high = Math.min(hi, center + r);
      for (let p = low; p <= high; p += step) move(p);
    }
    a.end = b.start = best.at; a.byteEnd = b.byteStart = best.bytes;
    a.freq = best.af; b.freq = best.bf; a.extra = best.ae; b.extra = best.be;
    a.model = best.am; b.model = best.bm;
  }
}

class BitWriter {
  constructor(size) { this.out = Buffer.allocUnsafe(Math.max(1024, size)); this.pos = 2; this.bits = 0; this.held = 0; }
  reserve(n) {
    if (this.pos + n <= this.out.length) return;
    const next = Buffer.allocUnsafe(Math.max(this.out.length * 2, this.pos + n));
    this.out.copy(next, 0, 0, this.pos); this.out = next;
  }
  write(value, n) {
    this.bits |= value << this.held; this.held += n;
    while (this.held >= 8) {
      this.reserve(1); this.out[this.pos++] = this.bits & 255;
      this.bits >>>= 8; this.held -= 8;
    }
  }
  align() { if (this.held) this.write(0, 8 - this.held); }
}

function writeTokens(writer, tokens, block, ll, lc, dl, dc) {
  for (let i = block.start; i < block.end; i++) {
    const t = tokens[i];
    if (t < 256) writer.write(lc[t], ll[t]);
    else {
      const length = t & 511, distance = t >>> 9;
      const l = lengthCode[length], d = distanceCode[distance], s = 257 + l;
      writer.write(lc[s], ll[s]);
      writer.write(length - LENGTH_BASE[l], LENGTH_EXTRA[l]);
      writer.write(dc[d], dl[d]);
      writer.write(distance - DISTANCE_BASE[d], DISTANCE_EXTRA[d]);
    }
  }
  writer.write(lc[256], ll[256]);
}

// Retain only the information needed by the next parsing round. In particular,
// these nodes do not reference the planner's prev/candidate links or RLE trees.
function feedbackFor(first) {
  let result = null;
  let previous = null;
  for (let block = first; block; block = block.next) {
    const feedback = {
      byteStart: block.byteStart,
      byteEnd: block.byteEnd,
      freq: block.freq,
      model: { type: block.model.type, ll: block.model.ll, dl: block.model.dl },
      next: null,
    };
    if (previous) previous.next = feedback;
    else result = feedback;
    previous = feedback;
  }
  return result;
}

/**
 * Encode a complete RFC 1950 stream from caller-owned LZ77 tokens. Optional
 * state.blocks receives a read-only, lightweight block plan for parser costs.
 * Its frequency and code-length arrays belong to this invocation, not tokens.
 */
export function encodeBlocks(data, tokens, count, state) {
  const blocks = planBlocks(data, tokens, count);
  let estimatedBits = 0;
  for (let block = blocks; block; block = block.next) {
    estimatedBits += block.model.cost;
    if (block.model.type === 0) estimatedBits += 2;
  }
  // Reserve the compressed payload plus zlib header/checksum, not a raw-size
  // buffer that every retained subarray would otherwise keep alive. reserve()
  // remains a fallback if a future block cost estimate needs additional space.
  const writer = new BitWriter(Math.ceil(estimatedBits / 8) + 6);
  writer.out[0] = 0x78; writer.out[1] = 0xda;
  for (let block = blocks; block; block = block.next) {
    const model = block.model, final = block.next ? 0 : 1;
    if (!model.type) {
      let pos = block.byteStart;
      do {
        const n = Math.min(65535, block.byteEnd - pos);
        writer.write(pos + n === block.byteEnd ? final : 0, 3);
        writer.align(); writer.reserve(n + 4);
        writer.out.writeUInt16LE(n, writer.pos);
        writer.out.writeUInt16LE(n ^ 65535, writer.pos + 2); writer.pos += 4;
        writer.out.set(data.subarray(pos, pos + n), writer.pos); writer.pos += n; pos += n;
      } while (pos < block.byteEnd);
    } else if (model.type === 1) {
      writer.write(final | 2, 3);
      writeTokens(writer, tokens, block, FIXED_LENGTHS, FIXED_CODES, FIXED_DIST_LENGTHS, FIXED_DIST_CODES);
    } else {
      writer.write(final | 4, 3);
      writer.write(model.nl - 257, 5); writer.write(model.nd - 1, 5); writer.write(model.nc - 4, 4);
      for (let i = 0; i < model.nc; i++) writer.write(model.cl[CL_ORDER[i]], 3);
      const cc = codesFor(model.cl);
      for (const value of model.rle) {
        const s = value & 31;
        writer.write(cc[s], model.cl[s]);
        if (s >= 16) writer.write(value >>> 5, s === 16 ? 2 : s === 17 ? 3 : 7);
      }
      writeTokens(writer, tokens, block, model.ll, codesFor(model.ll), model.dl, codesFor(model.dl));
    }
  }
  writer.align(); writer.reserve(4);
  let s1 = 1, s2 = 0;
  for (let start = 0; start < data.length; start += 5552) {
    const end = Math.min(start + 5552, data.length);
    for (let i = start; i < end; i++) { s1 += data[i]; s2 += s1; }
    s1 %= 65521; s2 %= 65521;
  }
  writer.out.writeUInt32BE(((s2 << 16) | s1) >>> 0, writer.pos); writer.pos += 4;
  if (state) state.blocks = feedbackFor(blocks);
  return writer.out.subarray(0, writer.pos);
}
