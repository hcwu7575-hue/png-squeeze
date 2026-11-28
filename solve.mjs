import { deflateSync } from 'node:zlib';
import { readScreenshot, inspect, indexedForm, directForm, writePng } from './png.mjs';
import { filterPlanes } from './rows.mjs';
import { optimizeDeflate } from './parse.mjs';
import { localSearch, runSearch } from './search.mjs';

function overhead(form) {
  return (form.palette ? 12 + form.palette.length : 0) + (form.trns ? 12 + form.trns.length : 0);
}

// Filter choices depend on palette indices. Give common colours small indices
// in one ordering, and preserve local brightness differences in another.
function formsOf(rgba, info) {
  if (!info.colours) return [directForm(rgba, info)];
  const direct = info.grey ? [directForm(rgba, info)] : [];
  if (info.grey && info.opaque && info.colours.length > 64) return direct;
  const byFrequency = [...info.colours].sort((a, b) => b.count - a.count);
  const light = c => 299 * c.r + 587 * c.g + 114 * c.b;
  const byLight = [...info.colours].sort((a, b) => light(a) - light(b));
  return direct.concat([info.colours, byFrequency, byLight].map(order => indexedForm(info.indices, order)));
}

function selectStream({ width, height, rgba }) {
  const info = inspect(rgba);
  const trials = [];
  for (const form of formsOf(rgba, info)) {
    const bank = filterPlanes(form, width, height);
    for (const data of [...bank.planes, bank.adaptive]) {
      const compressed = deflateSync(data, { level: 6, memLevel: 9 });
      trials.push({ form, bank, data, compressed, size: compressed.length + overhead(form) });
    }
  }
  trials.sort((a, b) => a.size - b.size);
  let best = trials[0];
  for (const trial of trials.slice(0, 3)) {
    const compressed = deflateSync(trial.data, { level: 9, memLevel: 9 });
    const size = compressed.length + overhead(trial.form);
    if (size < best.size) best = { ...trial, compressed, size };
  }
  const { bank, form } = best;
  const { planes, stride } = bank;
  const seed = best.data;
  function compare(data) {
    const compressed = deflateSync(data, { level: 9, memLevel: 9 });
    if (compressed.length < best.compressed.length) best = { data, compressed };
  }
  compare(runSearch(planes, stride, height));
  compare(localSearch(planes, stride, height, seed, { rows: 4, lookahead: 12 }));
  compare(localSearch(planes, stride, height, best.data, { rows: 1, lookahead: 4 }));
  // Counting preceding rows as part of the data also measures the effect on
  // their shared Huffman alphabet, in addition to supplying LZ77 history.
  compare(localSearch(planes, stride, height, best.data, { rows: 4, lookahead: 8, prefix: 4, level: 6 }));
  return { width, height, form, data: best.data, compressed: best.compressed, stride };
}

export function run(file) {
  const { width, height, form, data, compressed, stride } = selectStream(readScreenshot(file));
  const stream = optimizeDeflate(data, compressed, stride);
  const png = writePng(width, height, form, stream);
  return png.length < file.length ? png : file;
}
