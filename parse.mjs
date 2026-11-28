import { LENGTH_BASE, LENGTH_EXTRA, DISTANCE_EXTRA, lengthCode, distanceCode } from './codes.mjs';
import { encodeBlocks } from './huffman.mjs';
import { blockCosts } from './block-costs.mjs';

// Prices use sixteenths of a bit. No search state survives an invocation.
const GROUP_FIRST_CODE = [0, 16, 24];
const GROUP_END_CODE = [16, 24, 28];
const GROUP_FIRST_LENGTH = [3, 35, 131];
const GROUP_LAST_LENGTH = [34, 130, 257];
const MAX_MATCH_POINTS = 16 * 1024 * 1024;
const MAX_DATA_LENGTH = 4 * 1024 * 1024;
const INFINITY = 0x3fffffff;

const floorLog2 = new Uint8Array(259);
for (let value = 2; value < floorLog2.length; value++) {
  floorLog2[value] = floorLog2[value >>> 1] + 1;
}

// Narrow palette/grey scanlines benefit from complementary run-tail chains.
// Three seed matches are merged into the tree's frontier, not parsed separately.
function chainCandidates(data, stride) {
  const size = data.length;
  const lengths = Array.from({ length: 3 }, () => new Uint16Array(size));
  const distances = Array.from({ length: 3 }, () => new Uint16Array(size));
  const heads = new Int32Array(131072).fill(-1);
  const ordinaryHeads = new Int32Array(131072).fill(-1);
  const previous = new Int32Array(size);
  const words = new Uint32Array(size);
  const runs = new Uint16Array(size);
  let word = 0;
  for (let position = size - 1; position >= 0; position--) {
    word = ((word << 8) | data[position]) >>> 0;
    words[position] = word;
    runs[position] = data[position] === data[position + 1]
      ? Math.min(258, runs[position + 1] + 1) : 1;
  }
  const nearLimit = stride ? Math.min(8192, Math.max(1024, stride * 2)) : 1024;
  for (let position = 0; position + 2 < size; position++) {
    const hash = Math.imul(words[position] & 0xffffff, 0x1e35a7bd) >>> 15;
    const runHash = runs[position] >= 4
      ? hash ^ (Math.imul(runs[position], 0x1e35a7bd) >>> 15) : hash;
    let candidate = ordinaryHeads[hash];
    const runHead = heads[runHash];
    previous[position] = runHead;
    heads[runHash] = position;
    ordinaryHeads[hash] = position;
    let ordinary = true;
    const limit = Math.min(258, size - position);
    let longest = position ? lengths[2][position - 1] - 1 : 0;
    let longestDistance = longest >= 3 ? distances[2][position - 1] : 0;
    if (!longestDistance) longest = 0;
    let nearest = 0;
    let nearestDistance = 0;
    let middle = 0;
    let middleDistance = 0;
    let attempts = 96;
    while (candidate >= 0 && position - candidate <= 32768 && attempts-- > 0) {
      const distance = position - candidate;
      if (longest === limit && distance >= longestDistance &&
          (distance > nearLimit || middle === limit)) break;
      let threshold = nearest === 0 ? 2 : distance <= nearLimit ? middle : longest;
      threshold = Math.max(2, Math.min(limit - 1, threshold));
      if ((words[candidate] & 0xffffff) === (words[position] & 0xffffff) &&
          data[candidate + threshold] === data[position + threshold]) {
        let length = distance === longestDistance && longest >= 3 ? longest : 3;
        while (length + 4 <= limit && words[candidate + length] === words[position + length]) {
          length += 4;
        }
        while (length < limit && data[candidate + length] === data[position + length]) length++;
        if (!nearest) {
          nearest = length;
          nearestDistance = distance;
        }
        if (distance <= nearLimit && length > middle) {
          middle = length;
          middleDistance = distance;
        }
        if (length > longest || length === longest && distance < longestDistance) {
          longest = length;
          longestDistance = distance;
        }
      }
      if (ordinary) {
        candidate = runHead;
        ordinary = false;
      } else {
        candidate = previous[candidate];
      }
    }
    if (stride > 0) {
      for (let multiple = 1; multiple <= 2; multiple++) {
        const distance = stride * multiple;
        const candidate = position - distance;
        if (candidate < 0 || distance > 32768 ||
            distance === longestDistance || distance === middleDistance) continue;
        if (longest === limit && distance >= longestDistance &&
            middle === limit && distance >= middleDistance) continue;
        if ((words[candidate] & 0xffffff) !== (words[position] & 0xffffff)) continue;
        let length = 3;
        while (length + 4 <= limit && words[candidate + length] === words[position + length]) {
          length += 4;
        }
        while (length < limit && data[candidate + length] === data[position + length]) length++;
        if (!nearest) {
          nearest = length;
          nearestDistance = distance;
        }
        if (distance <= nearLimit && length > middle) {
          middle = length;
          middleDistance = distance;
        }
        if (length > longest || length === longest && distance < longestDistance) {
          longest = length;
          longestDistance = distance;
        }
      }
    }
    lengths[0][position] = nearest;
    distances[0][position] = nearestDistance;
    lengths[1][position] = middle;
    distances[1][position] = middleDistance;
    lengths[2][position] = longest;
    distances[2][position] = longestDistance;
  }
  return { lengths, distances };
}

function findMatches(data, stride) {
  const size = data.length;
  const chains = stride <= 1536 && (stride || size <= 1200000)
    ? chainCandidates(data, stride) : null;
  const offsets = new Uint32Array(size + 1);
  let points = new Uint32Array(Math.min(MAX_MATCH_POINTS, Math.max(16, size * 2)));
  let pointCount = 0;
  const frontierLengths = new Uint16Array(136);
  const frontierDistances = new Uint16Array(136);
  let frontierSize = 0;

  // Retain increasing lengths and distances. This is a match-search heuristic;
  // the subsequent DP is exact for every retained distance/length combination.
  function offer(length, distance) {
    if (length < 3) return;
    for (let index = 0; index < frontierSize; index++) {
      if (frontierDistances[index] <= distance && frontierLengths[index] >= length) return;
    }
    let end = 0;
    for (let index = 0; index < frontierSize; index++) {
      if (distance <= frontierDistances[index] && length >= frontierLengths[index]) continue;
      frontierLengths[end] = frontierLengths[index];
      frontierDistances[end] = frontierDistances[index];
      end++;
    }
    let index = end;
    while (index > 0 && frontierLengths[index - 1] > length) {
      frontierLengths[index] = frontierLengths[index - 1];
      frontierDistances[index] = frontierDistances[index - 1];
      index--;
    }
    frontierLengths[index] = length;
    frontierDistances[index] = distance;
    frontierSize = end + 1;
  }

  const roots = new Int32Array(131072).fill(-1);
  const children = new Int32Array(65536).fill(-1);
  const words = new Uint32Array(size);
  const runs = new Uint16Array(size);
  let word = 0;
  for (let position = size - 1; position >= 0; position--) {
    word = ((word << 8) | data[position]) >>> 0;
    words[position] = word;
    runs[position] = data[position] === data[position + 1]
      ? Math.min(258, runs[position + 1] + 1) : 1;
  }

  let previousLength = 0;
  let previousDistance = 0;
  for (let position = 0; position + 2 < size; position++) {
    offsets[position] = pointCount;
    frontierSize = 0;
    const hash = Math.imul(words[position] & 0xffffff, 0x1e35a7bd) >>> 15;
    let candidate = roots[hash];
    roots[hash] = position;
    const limit = Math.min(258, size - position);
    // Exclude the one ring slot being overwritten by this insertion.
    const oldest = Math.max(0, position - 32768 + 1);
    let longest = previousLength - 1;
    let longestDistance = longest >= 3 ? previousDistance : 0;
    if (longestDistance) offer(longest, longestDistance);
    else longest = 0;
    let smallerLink = (position & 32767) * 2;
    let largerLink = smallerLink + 1;
    let smallerPrefix = 0;
    let largerPrefix = 0;
    let attempts = 128;
    for (;;) {
      if (candidate < oldest || attempts-- <= 0) {
        children[smallerLink] = -1;
        children[largerLink] = -1;
        break;
      }
      const distance = position - candidate;
      const oldChildren = (candidate & 32767) * 2;
      let length = Math.min(smallerPrefix, largerPrefix);
      if (distance === longestDistance && length < longest) {
        length = longest;
      } else if (runs[position] >= 4 && data[candidate] === data[position]) {
        length = Math.max(length, Math.min(runs[position], runs[candidate], limit));
      }
      while (length + 4 <= limit && words[candidate + length] === words[position + length]) {
        length += 4;
      }
      while (length < limit && data[candidate + length] === data[position + length]) length++;
      offer(length, distance);
      if (length > longest || length === longest && distance < longestDistance) {
        longest = length;
        longestDistance = distance;
      }
      if (length === limit) {
        children[smallerLink] = children[oldChildren];
        children[largerLink] = children[oldChildren + 1];
        break;
      }
      if (data[candidate + length] < data[position + length]) {
        children[smallerLink] = candidate;
        smallerLink = oldChildren + 1;
        candidate = children[smallerLink];
        smallerPrefix = length;
      } else {
        children[largerLink] = candidate;
        largerLink = oldChildren;
        candidate = children[largerLink];
        largerPrefix = length;
      }
    }
    if (stride > 0) {
      for (let multiple = 1; multiple <= 2; multiple++) {
        const distance = stride * multiple;
        const candidate = position - distance;
        if (candidate < 0 || distance > 32768 || distance === longestDistance ||
            longest === limit && distance >= longestDistance) continue;
        if ((words[candidate] & 0xffffff) !== (words[position] & 0xffffff)) continue;
        let length = 3;
        if (runs[position] >= 4 && data[candidate] === data[position]) {
          length = Math.max(length, Math.min(runs[position], runs[candidate], limit));
        }
        while (length + 4 <= limit && words[candidate + length] === words[position + length]) {
          length += 4;
        }
        while (length < limit && data[candidate + length] === data[position + length]) length++;
        offer(length, distance);
        if (length > longest || length === longest && distance < longestDistance) {
          longest = length;
          longestDistance = distance;
        }
      }
    }
    if (chains) {
      for (let variant = 0; variant < 3; variant++) {
        offer(chains.lengths[variant][position], chains.distances[variant][position]);
      }
    }
    previousLength = frontierSize ? frontierLengths[frontierSize - 1] : 0;
    previousDistance = frontierSize ? frontierDistances[frontierSize - 1] : 0;
    const required = pointCount + frontierSize;
    if (required > MAX_MATCH_POINTS) return null;
    if (required > points.length) {
      const capacity = Math.min(MAX_MATCH_POINTS, Math.max(required, points.length * 2));
      const larger = new Uint32Array(capacity);
      larger.set(points);
      points = larger;
    }
    for (let index = 0; index < frontierSize; index++) {
      points[pointCount++] = (frontierDistances[index] << 9) | frontierLengths[index];
    }
  }
  offsets[size - 2] = pointCount;
  offsets[size - 1] = pointCount;
  offsets[size] = pointCount;
  return { offsets, points: points.subarray(0, pointCount) };
}

function preparePrices(prices) {
  const lengthPrices = new Int32Array(29);
  const minimumLengthPrice = new Int32Array(29);
  let minimum = INFINITY;
  for (let code = 0; code < 29; code++) {
    const price = prices.lc[257 + code] + 16 * LENGTH_EXTRA[code];
    lengthPrices[code] = price;
    minimum = Math.min(minimum, price);
    minimumLengthPrice[code] = minimum;
  }
  const groupMinimum = new Int32Array(3);
  for (let group = 0; group < 3; group++) {
    let minimum = INFINITY;
    for (let code = GROUP_FIRST_CODE[group]; code < GROUP_END_CODE[group]; code++) {
      minimum = Math.min(minimum, lengthPrices[code]);
    }
    groupMinimum[group] = minimum;
  }
  return { ...prices, lengthPrices, minimumLengthPrice, groupMinimum };
}

function globalPrices(tokens, count) {
  const literals = new Float64Array(286).fill(0.5);
  const distances = new Float64Array(30).fill(0.5);
  literals[256] = 1;
  for (let index = 0; index < count; index++) {
    const token = tokens[index];
    if (token < 256) literals[token]++;
    else {
      literals[257 + lengthCode[token & 511]]++;
      distances[distanceCode[token >>> 9]]++;
    }
  }
  let literalTotal = 0;
  let distanceTotal = 0;
  for (const frequency of literals) literalTotal += frequency;
  for (const frequency of distances) distanceTotal += frequency;
  const lc = new Int32Array(286);
  const dc = new Int32Array(30);
  for (let symbol = 0; symbol < 286; symbol++) {
    lc[symbol] = Math.max(16, Math.round(16 * Math.log2(literalTotal / literals[symbol])));
  }
  for (let code = 0; code < 30; code++) {
    dc[code] = Math.max(16, Math.round(16 * Math.log2(distanceTotal / distances[code])))
      + 16 * DISTANCE_EXTRA[code];
  }
  return preparePrices({ lc, dc });
}

function greedyTokens(data, matches, tokens) {
  let count = 0;
  for (let position = 0; position < data.length;) {
    const first = matches.offsets[position];
    const end = matches.offsets[position + 1];
    if (first < end) {
      const token = matches.points[end - 1];
      tokens[count++] = token;
      position += token & 511;
    } else {
      tokens[count++] = data[position++];
    }
  }
  return count;
}

function parseTokens(data, matches, costs, tokens, choices) {
  const size = data.length;
  let activeChunk = costs.chunks ? costs.chunks.length - 1 : 0;
  let prices = costs.chunks ? costs.chunks[activeChunk] : costs;
  let { lc, dc, lengthPrices, minimumLengthPrice, groupMinimum } = prices;

  // A rolling sparse table provides exact suffix minima over intervals <=127.
  // Costs and absolute positions are paired so a query also recovers its token.
  const minimumCost = Array.from({ length: 7 }, () => new Int32Array(512).fill(INFINITY));
  const minimumAt = Array.from({ length: 7 }, () => new Int32Array(512));
  minimumCost[0][size & 511] = 0;
  minimumAt[0][size & 511] = size;
  const queueCost = new Int32Array(512);
  const queuePosition = new Int32Array(512);
  let queueHead = 0;
  let queueEnd = 0;
  const suffixDistanceCost = new Int32Array(136);
  const suffixDistance = new Int32Array(136);

  for (let position = size - 1; position >= 0; position--) {
    if (costs.chunks && activeChunk > 0 && position < costs.ends[activeChunk - 1]) {
      activeChunk--;
      prices = costs.chunks[activeChunk];
      ({ lc, dc, lengthPrices, minimumLengthPrice, groupMinimum } = prices);
    }
    while (queueHead < queueEnd && queuePosition[queueHead & 511] > position + 258) queueHead++;
    if (position + 3 <= size) {
      const cost = minimumCost[0][(position + 3) & 511];
      while (queueHead < queueEnd && queueCost[(queueEnd - 1) & 511] >= cost) queueEnd--;
      queueCost[queueEnd & 511] = cost;
      queuePosition[queueEnd & 511] = position + 3;
      queueEnd++;
    }
    const suffixLowerBound = queueHead < queueEnd ? queueCost[queueHead & 511] : 0;
    let cost = minimumCost[0][(position + 1) & 511] + lc[data[position]];
    let chosen = data[position];
    const first = matches.offsets[position];
    const end = matches.offsets[position + 1];
    let cheapestDistanceCost = INFINITY;
    let cheapestDistance = 0;

    // Each increasing length interval shares one cheapest admissible distance.
    // Evaluate all frontier endpoints before considering internal lengths.
    for (let index = end - 1; index >= first; index--) {
      const match = matches.points[index];
      const distance = match >>> 9;
      const length = match & 511;
      const distancePrice = dc[distanceCode[distance]];
      if (distancePrice < cheapestDistanceCost) {
        cheapestDistanceCost = distancePrice;
        cheapestDistance = distance;
      }
      suffixDistanceCost[index - first] = cheapestDistanceCost;
      suffixDistance[index - first] = cheapestDistance;
      const candidate = minimumCost[0][(position + length) & 511]
        + cheapestDistanceCost + lengthPrices[lengthCode[length]];
      if (candidate < cost) {
        cost = candidate;
        chosen = (cheapestDistance << 9) | length;
      }
    }
    const longest = end > first ? matches.points[end - 1] & 511 : 0;
    let boundCode = lengthCode[longest];
    // A singleton highest length (particularly 258) was already evaluated.
    if (longest === LENGTH_BASE[boundCode]) boundCode--;
    if (first < end && boundCode >= 0 &&
        suffixLowerBound + suffixDistanceCost[0] + minimumLengthPrice[boundCode] < cost) {
      let skippedGroups = 0;
      for (let group = 0; group < 3; group++) {
        const low = GROUP_FIRST_LENGTH[group];
        const high = Math.min(longest, GROUP_LAST_LENGTH[group]);
        if (low > high) {
          skippedGroups |= 1 << group;
          continue;
        }
        const level = floorLog2[high - low + 1];
        const left = (position + low) & 511;
        const right = (position + high - (1 << level) + 1) & 511;
        const lowerBound = Math.min(minimumCost[level][left], minimumCost[level][right])
          + suffixDistanceCost[0] + groupMinimum[group];
        if (lowerBound >= cost) skippedGroups |= 1 << group;
      }
      let length = 3;
      let code = 0;
      for (let index = first; index < end; index++) {
        const limit = matches.points[index] & 511;
        const distanceCost = suffixDistanceCost[index - first];
        const distance = suffixDistance[index - first];
        while (length <= limit && code < 28) {
          if (code < 16 && (skippedGroups & 1)) {
            length = 35;
            code = 16;
            continue;
          }
          if (code >= 16 && code < 24 && (skippedGroups & 2)) {
            length = 131;
            code = 24;
            continue;
          }
          if (code >= 24 && (skippedGroups & 4)) {
            length = 258;
            code = 28;
            continue;
          }
          const upper = Math.min(limit, LENGTH_BASE[code + 1] - 1);
          const overhead = distanceCost + lengthPrices[code];
          if (suffixLowerBound + overhead < cost) {
            const low = position + length;
            const high = position + upper;
            const level = floorLog2[high - low + 1];
            const left = low & 511;
            const right = (high - (1 << level) + 1) & 511;
            const leftCost = minimumCost[level][left];
            const rightCost = minimumCost[level][right];
            const candidate = Math.min(leftCost, rightCost) + overhead;
            if (candidate < cost) {
              cost = candidate;
              const at = leftCost <= rightCost ? minimumAt[level][left] : minimumAt[level][right];
              chosen = (distance << 9) | (at - position);
            }
          }
          length = upper + 1;
          if (length >= LENGTH_BASE[code + 1]) code++;
        }
      }
    }
    choices[position] = chosen;
    const slot = position & 511;
    minimumCost[0][slot] = cost;
    minimumAt[0][slot] = position;
    for (let level = 1; level < 7; level++) {
      const right = (position + (1 << (level - 1))) & 511;
      if (minimumCost[level - 1][slot] <= minimumCost[level - 1][right]) {
        minimumCost[level][slot] = minimumCost[level - 1][slot];
        minimumAt[level][slot] = minimumAt[level - 1][slot];
      } else {
        minimumCost[level][slot] = minimumCost[level - 1][right];
        minimumAt[level][slot] = minimumAt[level - 1][right];
      }
    }
  }
  let count = 0;
  for (let position = 0; position < size;) {
    const token = choices[position];
    tokens[count++] = token;
    position += token < 256 ? 1 : token & 511;
  }
  return count;
}

function distanceBitCost(model, distance) {
  const code = distanceCode[distance];
  const codeLength = model.type === 1 ? 5 : model.dl[code];
  return codeLength ? codeLength + DISTANCE_EXTRA[code] : Infinity;
}

// Preserve the token path while consolidating distances that its actual blocks
// encode cheaply. The saved token array is private, so replacements are in place.
function reselectDistances(data, tokens, firstBlock, stride) {
  const blocks = [];
  for (let block = firstBlock; block; block = block.next) {
    blocks.push({ block, frequency: new Map(), candidates: [] });
  }

  let position = 0;
  let activeBlock = 0;
  for (const token of tokens) {
    while (activeBlock + 1 < blocks.length && position >= blocks[activeBlock].block.byteEnd) {
      activeBlock++;
    }
    if (token < 256) {
      position++;
      continue;
    }
    const distance = token >>> 9;
    const frequency = blocks[activeBlock].frequency;
    frequency.set(distance, (frequency.get(distance) || 0) + 1);
    position += token & 511;
  }

  for (const entry of blocks) {
    if (entry.block.model.type === 0) continue;
    const distances = new Set([1, 2, 3, 4, 8, 16]);
    const common = [...entry.frequency].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    for (let index = 0; index < Math.min(32, common.length); index++) {
      distances.add(common[index][0]);
    }
    if (stride > 0) {
      for (let multiple = 1; multiple <= 8; multiple++) {
        for (let offset = -4; offset <= 4; offset++) {
          const distance = stride * multiple + offset;
          if (distance > 0 && distance <= 32768) distances.add(distance);
        }
      }
    }
    for (const distance of distances) {
      const cost = distanceBitCost(entry.block.model, distance);
      // Introducing a missing distance code would require a different tree;
      // retain only candidates priced by the tree actually written last time.
      if (!Number.isFinite(cost)) continue;
      entry.candidates.push({ distance, cost, frequency: entry.frequency.get(distance) || 0 });
    }
    entry.candidates.sort((a, b) => a.cost - b.cost || b.frequency - a.frequency || a.distance - b.distance);
  }

  position = 0;
  activeBlock = 0;
  let changed = 0;
  for (let index = 0; index < tokens.length; index++) {
    while (activeBlock + 1 < blocks.length && position >= blocks[activeBlock].block.byteEnd) {
      activeBlock++;
    }
    const token = tokens[index];
    if (token < 256) {
      position++;
      continue;
    }
    const length = token & 511;
    const oldDistance = token >>> 9;
    const entry = blocks[activeBlock];
    const oldCost = distanceBitCost(entry.block.model, oldDistance);
    const oldFrequency = entry.frequency.get(oldDistance) || 0;
    for (const candidate of entry.candidates) {
      if (candidate.cost > oldCost) break;
      if (candidate.distance === oldDistance || candidate.distance > position) continue;
      if (candidate.cost === oldCost && candidate.frequency <= oldFrequency) continue;

      const source = position - candidate.distance;
      if (data[source] !== data[position] ||
          data[source + length - 1] !== data[position + length - 1] ||
          data[source + (length >>> 1)] !== data[position + (length >>> 1)]) continue;
      let offset = 0;
      while (offset < length && data[source + offset] === data[position + offset]) offset++;
      if (offset !== length) continue;

      // Comparing against the original bytes also verifies overlapping copies:
      // every earlier decoded byte remains identical after each replacement.
      tokens[index] = (candidate.distance << 9) | length;
      changed++;
      break;
    }
    position += length;
  }
  return changed;
}

export function optimizeDeflate(data, incumbent, stride = 0) {
  if (data.length < 64 || data.length > MAX_DATA_LENGTH) return incumbent;
  const matches = findMatches(data, stride);
  if (!matches) return incumbent;
  const choices = new Uint32Array(data.length);
  // The old tokens are consumed while constructing costs, before DP overwrites
  // choices. Path recovery writes at or behind its read position, so the same
  // array can safely hold both choices and the compacted next token sequence.
  const tokens = choices;
  let count = greedyTokens(data, matches, tokens);
  let winner = incumbent;
  let smallestCustomSize = Infinity;
  let savedTokens = null;
  let savedBlocks = null;
  const state = {};
  for (let round = 0; round < 5; round++) {
    let costs;
    if (round < 2) costs = globalPrices(tokens, count);
    else {
      costs = blockCosts(state.blocks, round >= 3);
      costs.chunks = costs.chunks.map(preparePrices);
    }
    count = parseTokens(data, matches, costs, tokens, choices);
    const candidate = encodeBlocks(data, tokens, count, state);
    if (!winner || candidate.length < winner.length) winner = candidate;
    if (candidate.length < smallestCustomSize) {
      smallestCustomSize = candidate.length;
      savedTokens = tokens.slice(0, count);
      savedBlocks = state.blocks;
    }
  }
  // Even when zlib remains the winner, the best custom path may improve enough
  // after distance consolidation to beat it. Re-encode only if a token changed.
  if (savedTokens && reselectDistances(data, savedTokens, savedBlocks, stride)) {
    const candidate = encodeBlocks(data, savedTokens, savedTokens.length);
    if (!winner || candidate.length < winner.length) winner = candidate;
  }
  return winner;
}
