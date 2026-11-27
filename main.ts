// png-squeeze: a lossless PNG re-compressor for drawn 1280x720 screenshots.
//
// Pipeline per instance:
//   1. Decode the stored RGBA screenshot (the input PNG is colour type 6 with
//      stored zlib blocks, but the decoder here unfilters any row filter).
//   2. Analyse the pixels: opaque? grey? at most 256 distinct colours? one
//      fully transparent value that could be keyed by tRNS instead of alpha?
//   3. Screen the lossless forms (palette by count / by luminance / by first
//      occurrence, or the grey / RGB / grey+alpha / RGBA channel form) against
//      a battery of row-filter choices (each fixed filter, the minimum-sum
//      heuristic, the fewest-distinct-pairs heuristic), each weighed by zlib.
//   4. Take the winning form to a brute-force filter pass: every row keeps the
//      filter whose trial deflate, after the 32 KiB written before it, is the
//      smallest.
//   5. Weigh the best filtered streams again at zlib level 9 (default and
//      filtered strategies), then run an own optimal-parse deflate in the
//      manner of zopfli (hash-chain matches, a shortest-path parse costed in
//      exact Huffman bit lengths, package-merge length-limited codes) over
//      them, verified by inflating it back; the smallest byte total, PLTE
//      and tRNS chunks included, wins.
// Everything is decided by the bytes alone: no clock, no randomness, so two
// runs write byte-identical answers.
import { deflateSync, inflateSync, constants } from 'node:zlib';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const IDS = ['i001', 'i002', 'i003', 'i004', 'i005', 'i006', 'i007', 'i008'];

// ---------------------------------------------------------------- CRC32 ----
const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ------------------------------------------------------------ PNG writing ----
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
function ihdr(width, height, colourType) {
  const b = Buffer.alloc(13);
  b.writeUInt32BE(width, 0);
  b.writeUInt32BE(height, 4);
  b[8] = 8; // bit depth
  b[9] = colourType;
  return b;
}
function pngBytes(width, height, form, idat) {
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr(width, height, form.colourType))];
  if (form.plte !== null) parts.push(chunk('PLTE', form.plte));
  if (form.trns !== null) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  return Buffer.concat(parts);
}

// ------------------------------------------------------------ PNG reading ----
function decodePng(buf) {
  let width = 0;
  let height = 0;
  let colourType = 6;
  const idat = [];
  for (let p = 8; p + 8 <= buf.length;) {
    const len = buf.readUInt32BE(p);
    const type = buf.toString('ascii', p + 4, p + 8);
    const data = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colourType = data[9];
    } else if (type === 'IDAT') idat.push(data);
    p += 12 + len;
  }
  if (colourType !== 6) throw new Error('input is not colour type 6');
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const out = new Uint8Array(stride * height);
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[rp++];
    const row = out.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : out.subarray((y - 1) * stride, y * stride);
    for (let i = 0; i < stride; i++) {
      const x = raw[rp++];
      const a = i >= 4 ? row[i - 4] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev === null || i < 4 ? 0 : prev[i - 4];
      let v;
      if (filter === 0) v = x;
      else if (filter === 1) v = x + a;
      else if (filter === 2) v = x + b;
      else if (filter === 3) v = x + ((a + b) >> 1);
      else {
        const pp = a + b - c;
        const pa = Math.abs(pp - a);
        const pb = Math.abs(pp - b);
        const pc = Math.abs(pp - c);
        v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      }
      row[i] = v & 0xff;
    }
  }
  return { rgba: out, width, height };
}

// --------------------------------------------------------------- Filtering ----
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev === null || i < bpp ? 0 : prev[i - bpp];
    let p;
    if (type === 1) p = a;
    else if (type === 2) p = b;
    else if (type === 3) p = (a + b) >> 1;
    else {
      const pp = a + b - c;
      const pa = Math.abs(pp - a);
      const pb = Math.abs(pp - b);
      const pc = Math.abs(pp - c);
      p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    }
    out[i] = (cur[i] - p) & 0xff;
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const b = row[i];
    s += b < 128 ? b : 256 - b;
  }
  return s;
}
const pairSeen = new Uint32Array(65536);
let pairStamp = 0;
function pairCount(row) {
  pairStamp++;
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const key = (row[i - 1] << 8) | row[i];
    if (pairSeen[key] !== pairStamp) {
      pairSeen[key] = pairStamp;
      n++;
    }
  }
  return n;
}
const BRUTE_CONTEXT = 32768;
// The filtered stream of `samples` under `choice`: a fixed filter type for
// every row, 'minsum', 'pairs', or 'brute' (each row weighed by a trial
// deflate after the 32 KiB written before it). Lowest filter type wins ties.
function filteredSamples(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trials.push(row);
  }
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trials[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trials[t].subarray(1));
      else if (choice === 'pairs') cost = pairCount(trials[t].subarray(1));
      else {
        const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
        const opts = before.length === 0
          ? { level: 4, memLevel: 9 }
          : { level: 4, memLevel: 9, dictionary: Buffer.from(before) };
        cost = deflateSync(trials[t], opts).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trials[type], at);
  }
  return raw;
}

// --------------------------------------------------------------- Analysis ----
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, rgba.length >>> 2);
}
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [];
    for (const [word, count] of counts) {
      const b = new Uint8Array(Uint32Array.of(word).buffer);
      colours.push({ rgba: [b[0], b[1], b[2], b[3]], word, count, first: colours.length });
    }
    // First occurrence order, recovered by a scan (insertion order above is
    // already first-occurrence order for a Map filled in scan order).
  }
  return { opaque, grey, colours };
}
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'first') return x.first - y.first;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'first']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({
        colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns,
        filters: order === 'count' ? [0, 'minsum'] : [0, 'minsum', 'pairs', 2, 4],
      });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({
    colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns,
    filters: [0, 1, 2, 3, 4, 'minsum', 'pairs'],
  });
  return forms;
}

// ------------------------------------------------- Optimal-parse deflate ----
// A zopfli-manner deflate: hash-chain match finding, then a shortest-path
// parse whose edge costs are the exact bit lengths of the current Huffman
// codes, iterated twice (fixed codes, then codes built from the first parse),
// the winner encoded with a dynamic or a fixed header, whichever is smaller.
// Huffman code lengths are length-limited to 15 by package-merge (validated
// against brute force on small alphabets). The stream is verified by
// inflating it back before it is ever used; any mismatch returns null and the
// caller keeps zlib's stream.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const LCODE = new Uint8Array(259);
for (let l = 3; l <= 258; l++) {
  let idx = 0;
  while (idx < 28 && LEN_BASE[idx + 1] <= l) idx++;
  LCODE[l] = idx;
}
const DCODE = new Uint8Array(32769);
for (let d = 1; d <= 32768; d++) {
  let idx = 0;
  while (idx < 29 && DIST_BASE[idx + 1] <= d) idx++;
  DCODE[d] = idx;
}
const FIXED_LIT = Array.from({ length: 288 }, (_, s) => (s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8));
const FIXED_DIST = new Array(30).fill(5);

function limitedLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Array(n).fill(0);
  const items = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) items.push({ f: freq[s], syms: [s] });
  if (items.length === 0) return lengths;
  if (items.length === 1) {
    lengths[items[0].syms[0]] = 1;
    return lengths;
  }
  items.sort((a, b) => a.f - b.f);
  let cur = items;
  for (let r = 0; r < maxBits; r++) {
    const packs = [];
    for (let i = 0; i + 1 < cur.length; i += 2) {
      packs.push({ f: cur[i].f + cur[i + 1].f, syms: cur[i].syms.concat(cur[i + 1].syms) });
    }
    const merged = [];
    let a = 0;
    let b = 0;
    while (a < items.length || b < packs.length) {
      if (b >= packs.length || (a < items.length && items[a].f <= packs[b].f)) merged.push(items[a++]);
      else merged.push(packs[b++]);
    }
    cur = merged;
  }
  for (const node of cur) for (const s of node.syms) lengths[s]++;
  for (let s = 0; s < n; s++) if (lengths[s] > 0) lengths[s]--;
  // An alphabet with a single used symbol gets a second 1-bit code on an
  // unused symbol, so the code is complete and any decoder accepts it.
  let used = 0;
  let firstUnused = -1;
  for (let s = 0; s < n; s++) {
    if (lengths[s] > 0) used++;
    else if (firstUnused === -1) firstUnused = s;
  }
  if (used === 1 && firstUnused !== -1) lengths[firstUnused] = 1;
  return lengths;
}
function canonicalCodes(lengths) {
  let maxBits = 0;
  for (const l of lengths) if (l > maxBits) maxBits = l;
  const blCount = new Array(maxBits + 1).fill(0);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const next = new Array(maxBits + 1).fill(0);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) {
    code = (code + blCount[b - 1]) << 1;
    next[b] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) if (lengths[s] > 0) codes[s] = next[lengths[s]]++;
  return codes;
}
function reversedCodes(lengths) {
  const codes = canonicalCodes(lengths);
  const out = new Int32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    let c = codes[s];
    let r = 0;
    for (let i = 0; i < lengths[s]; i++) {
      r = (r << 1) | (c & 1);
      c >>= 1;
    }
    out[s] = r;
  }
  return out;
}
class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }
  bits(value, count) {
    this.acc |= value << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>= 8;
      this.nbits -= 8;
    }
  }
  finish() {
    if (this.nbits > 0) this.bytes.push(this.acc & 0xff);
    return Uint8Array.from(this.bytes);
  }
}
function computeMatches(data) {
  const n = data.length;
  const mlen = new Uint16Array(n);
  const mdist = new Uint16Array(n);
  const mlen2 = new Uint16Array(n);
  const mdist2 = new Uint16Array(n);
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const maxChain = n > 2000000 ? 16 : n > 900000 ? 24 : 40;
  for (let i = 0; i + 2 < n; i++) {
    const h = (((data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2]) * 0x9e3779b1 >>> 0) >>> 17 & 32767;
    let cand = head[h];
    let best = 2;
    let bestDist = 0;
    let bestNear = 2;
    let bestNearDist = 0;
    let count = 0;
    const maxLen = Math.min(258, n - i);
    while (cand >= 0 && i - cand <= 32768 && count < maxChain) {
      if (best >= 128 && count >= 4) break;
      if (best >= 32 && count >= 12) break;
      const dist = i - cand;
      if (data[cand + best] === data[i + best] || (dist <= 1024 && bestNear < best && data[cand + bestNear] === data[i + bestNear])) {
        let l = 0;
        while (l < maxLen && data[cand + l] === data[i + l]) l++;
        if (l > best) {
          best = l;
          bestDist = dist;
          if (l >= maxLen) break;
        }
        if (dist <= 1024 && l > bestNear) {
          bestNear = l;
          bestNearDist = dist;
        }
      }
      cand = prev[cand];
      count++;
    }
    if (best >= 3) {
      mlen[i] = best;
      mdist[i] = bestDist;
    }
    if (bestNear >= 3 && bestNearDist !== bestDist) {
      mlen2[i] = bestNear;
      mdist2[i] = bestNearDist;
    }
    prev[i] = head[h];
    head[h] = i;
  }
  return { mlen, mdist, mlen2, mdist2 };
}
const CAND_EXTRA = [13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227];
function runDP(data, m, litCost, distCost) {
  const n = data.length;
  const cost = new Int32Array(n + 1);
  const choice = new Int32Array(n);
  const choiceDist = new Uint16Array(n);
  for (let i = n - 1; i >= 0; i--) {
    let bestCost = litCost[data[i]] + cost[i + 1];
    let bestLen = 0;
    let bestDist = 0;
    for (let s = 0; s < 2; s++) {
      const mm = s === 0 ? m.mlen[i] : m.mlen2[i];
      if (mm < 3) continue;
      const md = s === 0 ? m.mdist[i] : m.mdist2[i];
      const didx = DCODE[md];
      const dc = distCost[didx] + DIST_EXTRA[didx];
      const top = mm < 12 ? mm : 12;
      for (let l = 3; l <= top; l++) {
        const idx = LCODE[l];
        const c = litCost[257 + idx] + LEN_EXTRA[idx] + dc + cost[i + l];
        if (c < bestCost) {
          bestCost = c;
          bestLen = l;
          bestDist = md;
        }
      }
      if (mm > 12) {
        for (const l of CAND_EXTRA) {
          if (l >= mm) break;
          const idx = LCODE[l];
          const c = litCost[257 + idx] + LEN_EXTRA[idx] + dc + cost[i + l];
          if (c < bestCost) {
            bestCost = c;
            bestLen = l;
            bestDist = md;
          }
        }
        const idx = LCODE[mm];
        const c = litCost[257 + idx] + LEN_EXTRA[idx] + dc + cost[i + mm];
        if (c < bestCost) {
          bestCost = c;
          bestLen = mm;
          bestDist = md;
        }
      }
    }
    cost[i] = bestCost;
    choice[i] = bestLen;
    if (bestLen > 0) choiceDist[i] = bestDist;
  }
  return { choice, choiceDist };
}
function pathFreq(data, choice, choiceDist) {
  const litFreq = new Array(286).fill(0);
  const distFreq = new Array(30).fill(0);
  let i = 0;
  while (i < data.length) {
    const l = choice[i];
    if (l === 0) {
      litFreq[data[i]]++;
      i++;
    } else {
      litFreq[257 + LCODE[l]]++;
      distFreq[DCODE[choiceDist[i]]]++;
      i += l;
    }
  }
  litFreq[256] = 1;
  return { litFreq, distFreq };
}
function rleLengths(seq) {
  const out = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    i += run;
    if (v === 0) {
      while (run >= 3) {
        let t = Math.min(run, 138);
        if (run - t > 0 && run - t < 3) t = run - 3;
        if (t <= 10) out.push([17, t - 3, 3]);
        else out.push([18, t - 11, 7]);
        run -= t;
      }
      while (run-- > 0) out.push([0, 0, 0]);
    } else {
      out.push([v, 0, 0]);
      run--;
      while (run >= 3) {
        let t = Math.min(run, 6);
        if (run - t > 0 && run - t < 3) t = run - 3;
        out.push([16, t - 3, 2]);
        run -= t;
      }
      while (run-- > 0) out.push([v, 0, 0]);
    }
  }
  return out;
}
function encodeBlock(data, choice, choiceDist, litLen, distLen, dynamic) {
  const w = new BitWriter();
  w.bits(1, 1); // BFINAL
  const litRev = reversedCodes(litLen);
  const distRev = reversedCodes(distLen);
  if (dynamic) {
    w.bits(2, 2); // BTYPE: dynamic
    let hlit = 286;
    while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
    let hdist = 30;
    while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
    const seq = [...litLen.slice(0, hlit), ...distLen.slice(0, hdist)];
    const rle = rleLengths(seq);
    const clFreq = new Array(19).fill(0);
    for (const [sym] of rle) clFreq[sym]++;
    const clLen = limitedLengths(clFreq, 7);
    let hclen = 19;
    while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
    w.bits(hlit - 257, 5);
    w.bits(hdist - 1, 5);
    w.bits(hclen - 4, 4);
    for (let i = 0; i < hclen; i++) w.bits(clLen[CL_ORDER[i]], 3);
    const clRev = reversedCodes(clLen);
    for (const [sym, extra, ebits] of rle) {
      w.bits(clRev[sym], clLen[sym]);
      if (ebits > 0) w.bits(extra, ebits);
    }
  } else {
    w.bits(1, 2); // BTYPE: fixed
  }
  let i = 0;
  while (i < data.length) {
    const l = choice[i];
    if (l === 0) {
      w.bits(litRev[data[i]], litLen[data[i]]);
      i++;
    } else {
      const idx = LCODE[l];
      const sym = 257 + idx;
      w.bits(litRev[sym], litLen[sym]);
      if (LEN_EXTRA[idx] > 0) w.bits(l - LEN_BASE[idx], LEN_EXTRA[idx]);
      const didx = DCODE[choiceDist[i]];
      w.bits(distRev[didx], distLen[didx]);
      if (DIST_EXTRA[didx] > 0) w.bits(choiceDist[i] - DIST_BASE[didx], DIST_EXTRA[didx]);
      i += l;
    }
  }
  w.bits(litRev[256], litLen[256]);
  return w.finish();
}
function adler32(data) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(i + 5552, data.length);
    for (; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}
function costOf(lengths) {
  return lengths.map((l) => (l === 0 ? 24 : l));
}
function deflateCustom(data) {
  if (data.length < 64) return null;
  const m = computeMatches(data);
  let r = runDP(data, m, FIXED_LIT, FIXED_DIST);
  let freq = pathFreq(data, r.choice, r.choiceDist);
  const litLen1 = limitedLengths(freq.litFreq, 15);
  const distLen1 = limitedLengths(freq.distFreq, 15);
  r = runDP(data, m, costOf(litLen1), costOf(distLen1));
  if (data.length <= 1200000) {
    freq = pathFreq(data, r.choice, r.choiceDist);
    const litLen2 = limitedLengths(freq.litFreq, 15);
    const distLen2 = limitedLengths(freq.distFreq, 15);
    r = runDP(data, m, costOf(litLen2), costOf(distLen2));
  }
  freq = pathFreq(data, r.choice, r.choiceDist);
  const litLen = limitedLengths(freq.litFreq, 15);
  const distLen = limitedLengths(freq.distFreq, 15);
  const dyn = encodeBlock(data, r.choice, r.choiceDist, litLen, distLen, true);
  const fix = encodeBlock(data, r.choice, r.choiceDist, FIXED_LIT, FIXED_DIST, false);
  const body = dyn.length <= fix.length ? dyn : fix;
  const out = Buffer.alloc(body.length + 6);
  out[0] = 0x78;
  out[1] = 0xda;
  Buffer.from(body).copy(out, 2);
  out.writeUInt32BE(adler32(data), body.length + 2);
  let back = null;
  try {
    back = inflateSync(out);
  } catch {
    return null;
  }
  if (!back.equals(Buffer.from(data))) return null;
  return new Uint8Array(out.buffer, out.byteOffset, out.length);
}

// --------------------------------------------------------------- Pipeline ----
const SCREEN_OPTS = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const FINAL_OPTS = [
  { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
];
function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}
let customWorkLeft = 34000000;
function squeeze(rgba, width, height) {
  const candidates = [];
  let best = null; // {form, data, stream, bytes} — bytes counts the zlib stream + PLTE/tRNS chunks
  const consider = (form, data, stream) => {
    const c = { form, data, stream, bytes: stream.length + chunkBytes(form) };
    candidates.push(c);
    if (best === null || c.bytes < best.bytes) best = c;
  };
  let bestForm = null;
  let bestFormBytes = Infinity;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filteredSamples(form.samples, width, height, form.bpp, choice);
      const stream = deflateSync(data, SCREEN_OPTS);
      if (stream.length + chunks < bestFormBytes) {
        bestFormBytes = stream.length + chunks;
        bestForm = form;
      }
      consider(form, data, stream);
    }
  }
  // Brute-force filter pass on the winning form only: the expensive screen is
  // spent where the cheap screen says the bytes are.
  let bruteData = null;
  if (bestForm !== null) {
    bruteData = filteredSamples(bestForm.samples, width, height, bestForm.bpp, 'brute');
    consider(bestForm, bruteData, deflateSync(bruteData, SCREEN_OPTS));
  }
  // Final weigh-in at level 9 for the three best distinct filtered streams,
  // with the brute-force stream always among them: the cheap screen's
  // ranking does not always match the final compressor's.
  candidates.sort((a, b) => a.bytes - b.bytes);
  const seen = new Set();
  const finalists = [];
  for (const c of candidates) {
    if (seen.has(c.data)) continue;
    seen.add(c.data);
    finalists.push(c);
    if (finalists.length === 3) break;
  }
  if (bruteData !== null && !finalists.some((f) => f.data === bruteData)) {
    const bc = candidates.find((c) => c.data === bruteData);
    if (bc !== undefined) {
      if (finalists.length === 3) finalists[2] = bc;
      else finalists.push(bc);
    }
  }
  for (const f of finalists) {
    f.l9 = Infinity;
    for (const opts of FINAL_OPTS) {
      const stream = deflateSync(f.data, opts);
      const bytes = stream.length + chunkBytes(f.form);
      if (bytes < f.l9) f.l9 = bytes;
      if (bytes < best.bytes) best = { form: f.form, data: f.data, stream, bytes };
    }
  }
  // The optimal-parse deflate on the brute-force stream first (it is built
  // for a strong deflater, not for the level-9 screen) and then on the
  // streams the level-9 weigh-in ranked best, while the set's deterministic
  // work budget lasts.
  const byL9 = [...finalists].sort((a, b) => a.l9 - b.l9);
  const customQueue = [];
  if (bruteData !== null) {
    const bf = finalists.find((f) => f.data === bruteData);
    if (bf !== undefined) customQueue.push(bf);
  }
  for (const f of byL9) if (!customQueue.includes(f)) customQueue.push(f);
  let spentHere = 0;
  for (const f of customQueue) {
    if (customQueue.indexOf(f) >= (f.data.length > 1200000 ? 1 : 2)) break;
    if (spentHere + f.data.length > 6000000) continue;
    if (f.data.length > customWorkLeft) continue;
    spentHere += f.data.length;
    customWorkLeft -= f.data.length;
    const stream = deflateCustom(f.data);
    if (stream === null) continue;
    const bytes = stream.length + chunkBytes(f.form);
    if (bytes < best.bytes) best = { form: f.form, data: f.data, stream, bytes };
  }
  return pngBytes(width, height, best.form, best.stream);
}

function main() {
  let ids = IDS;
  try {
    const found = readdirSync(INPUT_DIR).filter((d) => d.startsWith('i')).sort();
    if (found.length > 0) ids = found;
  } catch {
    // Fall back to the stated set.
  }
  for (const id of ids) {
    const { rgba, width, height } = decodePng(readFileSync(join(INPUT_DIR, id, 'image.png')));
    const png = squeeze(rgba, width, height);
    mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
    writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
  }
}
main();
