import { DISTANCE_EXTRA } from './codes.mjs';

// Parser prices use sixteenths of a bit, including distance extra bits.
const LITERAL_SYMBOLS = 286;
const DISTANCE_SYMBOLS = 30;
const SYMBOLS = LITERAL_SYMBOLS + DISTANCE_SYMBOLS;

// Small priors let a later parse introduce symbols absent from a previous
// block. Neighbours supply local context without flattening common symbols.
const SYMBOL_PRIOR = 0.25;
const GLOBAL_PRIOR = 8;
const NEIGHBOUR_PRIOR = 4;

function fixedLiteralLength(symbol) {
  if (symbol < 144) return 8;
  if (symbol < 256) return 9;
  if (symbol < 280) return 7;
  return 8;
}

function probabilityCost(frequency, total) {
  return Math.round(16 * Math.max(1, Math.log2(total / frequency)));
}

/**
 * Build byte-position models from encodeBlocks(..., state).blocks.
 * false uses smoothed block frequencies; true uses the previous stream's
 * actual code lengths for available symbols, with smoothed unseen-symbol costs.
 * Stored blocks always use frequencies because they have no Huffman codes.
 * Returns { chunks: [{ lc, dc }], ends }; lc and dc are Uint16Array prices.
 * dc has 30 entries indexed by distance code, including its extra-bit cost.
 */
export function blockCosts(first, useCodeLengths) {
  const blocks = [];
  const globalFrequency = new Float64Array(SYMBOLS);
  let globalLiteralTotal = 0;
  let globalDistanceTotal = 0;

  for (let block = first; block; block = block.next) {
    let literalTotal = 0;
    let distanceTotal = 0;
    for (let symbol = 0; symbol < SYMBOLS; symbol++) {
      const frequency = block.freq[symbol];
      globalFrequency[symbol] += frequency;
      if (symbol < LITERAL_SYMBOLS) literalTotal += frequency;
      else distanceTotal += frequency;
    }
    globalLiteralTotal += literalTotal;
    globalDistanceTotal += distanceTotal;
    blocks.push({ block, literalTotal, distanceTotal });
  }

  const chunks = [];
  const ends = [];
  for (let index = 0; index < blocks.length; index++) {
    const { block } = blocks[index];
    const smoothed = new Float64Array(SYMBOLS);
    let literalTotal = 0;
    let distanceTotal = 0;

    for (let symbol = 0; symbol < SYMBOLS; symbol++) {
      const literal = symbol < LITERAL_SYMBOLS;
      const globalTotal = literal ? globalLiteralTotal : globalDistanceTotal;
      let frequency = block.freq[symbol] + SYMBOL_PRIOR;
      if (globalTotal) frequency += GLOBAL_PRIOR * globalFrequency[symbol] / globalTotal;

      for (let neighbourIndex = index - 1; neighbourIndex <= index + 1; neighbourIndex += 2) {
        const neighbour = blocks[neighbourIndex];
        if (!neighbour) continue;
        const neighbourTotal = literal ? neighbour.literalTotal : neighbour.distanceTotal;
        if (neighbourTotal) frequency += NEIGHBOUR_PRIOR * neighbour.block.freq[symbol] / neighbourTotal;
      }

      smoothed[symbol] = frequency;
      if (literal) literalTotal += frequency;
      else distanceTotal += frequency;
    }

    // All distances represented by one symbol have exactly the same price.
    // Store that symbol's price once instead of expanding 32768 distances.
    const lc = new Uint16Array(LITERAL_SYMBOLS);
    const dc = new Uint16Array(DISTANCE_SYMBOLS);
    for (let symbol = 0; symbol < LITERAL_SYMBOLS; symbol++) {
      if (useCodeLengths && block.model.type === 1) {
        lc[symbol] = 16 * fixedLiteralLength(symbol);
      } else if (useCodeLengths && block.model.type === 2 && block.freq[symbol]) {
        lc[symbol] = 16 * block.model.ll[symbol];
      } else {
        lc[symbol] = probabilityCost(smoothed[symbol], literalTotal);
      }
    }

    for (let symbol = 0; symbol < DISTANCE_SYMBOLS; symbol++) {
      const frequencyIndex = LITERAL_SYMBOLS + symbol;
      let cost;
      if (useCodeLengths && block.model.type === 1) {
        cost = 16 * 5;
      } else if (useCodeLengths && block.model.type === 2 && block.freq[frequencyIndex]) {
        cost = 16 * block.model.dl[symbol];
      } else {
        cost = probabilityCost(smoothed[frequencyIndex], distanceTotal);
      }
      cost += 16 * DISTANCE_EXTRA[symbol];
      dc[symbol] = cost;
    }

    chunks.push({ lc, dc });
    ends.push(block.byteEnd);
  }
  return { chunks, ends };
}
