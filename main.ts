// png-squeeze-01 v4: squeeze 1280x720 screenshots into the smallest lossless PNG.
//
// Strategy (deterministic, no clock, no randomness, stdlib only):
//   1. Decode the input PNG to RGBA.
//   2. Screen the forms the kit's own scale compressor screens: palette by
//      count and by luminance (<=256 colours), and the channel form (grey /
//      grey+alpha / RGB / RGBA, with a tRNS key when one transparent value
//      covers every non-opaque pixel). A non-grey palette image is tried in
//      palette form only; a grey palette image tries both.
//   3. Screen filter choices per form at zlib level 6: every row unfiltered,
//      every row one fixed filter (0..4), each row its own by minimum signed
//      sum, by fewest distinct byte pairs, and by brute force (each filter
//      actually deflated at level 4 after the 32 KiB written before it).
//      The smallest (zlib bytes + PLTE/tRNS chunk bytes) wins.
//   4. Compress the winner with a from-scratch optimal-parse DEFLATE
//      (dynamic programming over per-length smallest distances, entropy
//      costs from a greedy pass-0), emitted as a single stream and as
//      128 KiB / 256 KiB block-split streams. Fall back to zlib level 9
//      (default and filtered strategies, single-shot and block-split);
//      smallest kept. One IDAT, chunks IHDR/PLTE/tRNS/IDAT/IEND only.
//
// Run: node main.ts  (reads /input, writes /output; MAKEFUN_INPUT_DIR /
// MAKEFUN_OUTPUT_DIR stand in for them outside the grader, as the kit does).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDeflateRaw, deflateSync, inflateSync, constants as zlibConstants } from 'node:zlib';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---- CRC32 ----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function ihdr(width, height, colourType) {
  const d = new Uint8Array(13);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  d[10] = 0;
  d[11] = 0;
  d[12] = 0;
  return d;
}

// ---- PNG decode to RGBA ----
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function decodePng(bytes) {
  const SIG = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIG[i]) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9] };
      if (header.depth !== 8 || CHANNELS[header.colourType] === undefined) throw new Error('unsupported IHDR');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
    }
  }
  if (!header || idat.length === 0) throw new Error('missing IHDR/IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  if (raw.length !== height * (stride + 1)) throw new Error('bad IDAT length');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else {
      throw new Error('bad filter type ' + ft);
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = 255;
    }
  } else if (colourType === 0) {
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      const g = samples[s];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = samples[s + 1];
    }
  } else if (colourType === 3) {
    if (!palette) throw new Error('palette image without PLTE');
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const idx = samples[i] * 3;
      rgba[d] = palette[idx];
      rgba[d + 1] = palette[idx + 1];
      rgba[d + 2] = palette[idx + 2];
      rgba[d + 3] = trns && samples[i] < trns.length ? trns[samples[i]] : 255;
    }
  }
  return { width, height, rgba };
}

// ---- Analysis ----
function analyse(rgba) {
  const n = rgba.length / 4;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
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
        if (counts.size >= 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}

// One fully transparent value (grey or RGB) keyable by tRNS: every pixel
// opaque or that exact value at alpha 0, and no opaque pixel of that value.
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
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push({ ...paletteForm(rgba, colours, 'count'), filters: [0] });
    forms.push({ ...paletteForm(rgba, colours, 'luminance'), filters: [0, 'minsum', 'brute'] });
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

// ---- Filtering ----
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function filtered(samples, width, height, bpp, choice, raw) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  for (let t = 0; t < 5; t++) trial[t][0] = t;
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---- Encode one image: screen forms/filters at level 6, write winner at level 9 ----
const SCREEN = { level: 6, memLevel: 8, strategy: zlibConstants.Z_DEFAULT_STRATEGY };

// Adler-32 (zlib's checksum) of bytes, for the zlib wrapper around a raw
// DEFLATE stream.
function adler32(buf) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < buf.length; ) {
    const end = Math.min(buf.length, i + 5552);
    for (; i < end; i++) {
      a += buf[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// One raw DEFLATE stream of `data` at level 9, split into blocks of
// `blockSize` bytes: after each block the stream is sync-flushed, so the
// next block starts with fresh Huffman tables built from its own data
// (zlib's block splitting, which a single deflateSync never does). The
// window carries across the flush, so matches still span blocks. Async
// because the streaming compressor is the only way to flush mid-stream;
// the bytes it writes are a pure function of the input, so two runs agree.
function deflateBlockSplit(data, blockSize, strategy) {
  return new Promise((resolve, reject) => {
    const def = createDeflateRaw({ level: 9, memLevel: 9, strategy });
    const chunks = [];
    def.on('data', (c) => chunks.push(c));
    def.on('error', reject);
    def.on('end', () => resolve(Buffer.concat(chunks)));
    let off = 0;
    const step = () => {
      if (off >= data.length) {
        def.end();
        return;
      }
      const end = Math.min(data.length, off + blockSize);
      const last = end === data.length;
      def.write(data.subarray(off, end), () => {
        off = end;
        if (last) def.end();
        else def.flush(zlibConstants.Z_SYNC_FLUSH, step);
      });
    };
    step();
  });
}

function wrapZlib(rawDeflate, original) {
  const out = Buffer.alloc(2 + rawDeflate.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  Buffer.from(rawDeflate).copy(out, 2);
  out.writeUInt32BE(adler32(original), 2 + rawDeflate.length);
  return new Uint8Array(out.buffer, out.byteOffset, out.length);
}

// ---- Optimal-parse DEFLATE compressor (v4) ----
// A from-scratch optimal-parsing deflate (in the manner of zopfli's
// squeeze): a greedy pass-0 gives token frequencies, entropy costs are
// derived from them, then a dynamic-programming parse picks the cheapest
// token sequence. Match finding keeps, per position, the smallest distance
// achieving each length (the "sublen" idea): S[k+i] = min distance of a
// match of length k starting at position i, written by the hash-chain walk
// and read back shifted by one at the next position (absolute index, so no
// copying). A single-byte run fast path (dist 1) covers flat runs.
// Deterministic: no clock, no randomness, no environment reads.
// Chain 128 keeps the whole 8-image set near ~33 s on the dev VM (wall 60 s).

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function lenSym(len) { for (let s = 28; s >= 0; s--) if (len >= LEN_BASE[s]) return s; return 0; }
function distSym(d) { for (let s = 29; s >= 0; s--) if (d >= DIST_BASE[s]) return s; return 0; }
const FIX_LIT = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIX_LIT[i] = 8;
for (let i = 144; i < 256; i++) FIX_LIT[i] = 9;
for (let i = 256; i < 280; i++) FIX_LIT[i] = 7;
for (let i = 280; i < 288; i++) FIX_LIT[i] = 8;
const FIX_DIST = new Uint8Array(30).fill(5);
function lenCost(len, litBits) { const s = lenSym(len); return litBits[257 + s] + LEN_EXT[s]; }
function distCost(d, distBits) { const s = distSym(d); return distBits[s] + DIST_EXT[s]; }
function matchCost(len, d, litBits, distBits) { return lenCost(len, litBits) + distCost(d, distBits); }

const DP_HASH_BITS = 15;
const DP_HASH_SIZE = 1 << DP_HASH_BITS;
const DP_HASH_MASK = DP_HASH_SIZE - 1;
const DP_WSIZE = 32768;
const DP_MAX_MATCH = 258;
const DP_MIN_MATCH = 3;
const DP_LEN_TRIES = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];

// ---- hash-chain match finder (greedy pass-0) ----
class DPMatcher {
  constructor(data, maxChain, goodLength) {
    this.d = data;
    this.n = data.length;
    this.maxChain = maxChain;
    this.goodLength = goodLength;
    const padded = new Uint8Array((((this.n + 8) >> 2) + 1) << 2);
    padded.set(data);
    this.d32 = new Uint32Array(padded.buffer);
    this.head = new Int32Array(DP_HASH_SIZE).fill(-1);
    this.prev = new Int32Array(this.n).fill(-1);
  }
  hash(pos) { const d = this.d; return ((d[pos] << 10) ^ (d[pos + 1] << 5) ^ d[pos + 2]) & DP_HASH_MASK; }
  insert(pos) { const h = this.hash(pos); this.prev[pos] = this.head[h]; this.head[h] = pos; }
  best(pos, litBits, distBits, mode) {
    const d = this.d, n = this.n;
    if (pos + DP_MIN_MATCH > n) return null;
    const h = this.hash(pos);
    let cand = this.head[h];
    let best = null, bestC = Infinity;
    let chain = this.maxChain;
    const limit = pos - DP_WSIZE, maxLen = Math.min(DP_MAX_MATCH, n - pos);
    while (cand > limit && chain-- > 0) {
      if (best && d[cand + best.len] !== d[pos + best.len]) { cand = this.prev[cand]; continue; }
      let len = 0;
      while (len < maxLen && ((pos + len) & 3) !== 0 && d[cand + len] === d[pos + len]) len++;
      if (len < maxLen && d[cand + len] === d[pos + len]) {
        let w = (pos + len) >> 2, wc = (cand + len) >> 2;
        const wEnd = (pos + maxLen) >> 2;
        const k = (cand + len) & 3;
        if (k === 0) {
          while (w < wEnd && this.d32[wc] === this.d32[w]) { w++; wc++; }
        } else {
          const sh = 8 * k;
          while (w < wEnd) {
            const cw = (this.d32[wc] >>> sh) | (this.d32[wc + 1] << (32 - sh));
            if (cw !== this.d32[w]) break;
            w++; wc++;
          }
        }
        len = Math.min(maxLen, (w << 2) - pos);
        while (len < maxLen && d[cand + len] === d[pos + len]) len++;
      }
      if (len >= DP_MIN_MATCH) {
        const dist = pos - cand;
        const c = matchCost(len, dist, litBits, distBits);
        let better = false;
        if (mode === 'len' || mode === 'lencost') { better = !best || len > best.len || (len === best.len && c < bestC); }
        else if (mode === 'cpb') { const s = c / len; better = !best || s < bestC || (s === bestC && len > best.len); }
        else { better = c < bestC || (c === bestC && len > best.len); }
        if (better) { best = { len, dist }; bestC = (mode === 'cpb' ? c / len : c); if (len >= DP_MAX_MATCH) break; if (len >= this.goodLength) chain = Math.min(chain, this.maxChain >> 2); }
      }
      cand = this.prev[cand];
    }
    return best;
  }
}

// Greedy cost-aware lazy parse (pass-0: only used for token frequencies).
function dpParseGreedy(data, maxChain, goodLength, litBits, distBits, mode) {
  const m = new DPMatcher(data, maxChain, goodLength);
  const toks = [];
  const n = data.length;
  const litC = (p) => litBits[data[p]];
  const mCost = (mm) => matchCost(mm.len, mm.dist, litBits, distBits);
  const disqual = (mm, p) => {
    if (!mm) return null;
    if (mm.len <= 8) {
      let lc = 0; for (let k = 0; k < mm.len; k++) lc += litC(p + k);
      if (mCost(mm) >= lc) return null;
    }
    return mm;
  };
  let pos = 0, cur = null;
  while (pos < n) {
    if (!cur) cur = disqual(m.best(pos, litBits, distBits, mode), pos);
    if (pos + 1 < n) {
      m.insert(pos);
      const nxt = disqual(m.best(pos + 1, litBits, distBits, mode), pos + 1);
      if (nxt && cur) {
        const lazy = (mode === 'len') ? (nxt.len > cur.len) : (litC(pos) + mCost(nxt) < mCost(cur));
        if (lazy) { toks.push({ lit: data[pos] }); pos++; cur = nxt; continue; }
      } else if (nxt && !cur) {
        toks.push({ lit: data[pos] }); pos++; cur = nxt; continue;
      }
      if (cur) { toks.push({ len: cur.len, dist: cur.dist }); for (let k = 1; k < cur.len; k++) m.insert(pos + k); pos += cur.len; cur = null; continue; }
      toks.push({ lit: data[pos] }); pos++; cur = nxt; continue;
    } else {
      if (cur) { toks.push({ len: cur.len, dist: cur.dist }); pos += cur.len; }
      else { toks.push({ lit: data[pos] }); pos++; }
      cur = null;
    }
  }
  toks.push({ lit: 256 });
  return toks;
}

// ---- Huffman: heap tree + overflow fix, canonical codes ----
function dpBuildLengths(freq, maxLen) {
  const syms = [];
  for (let i = 0; i < freq.length; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return new Uint8Array(freq.length);
  if (syms.length === 1) { const l = new Uint8Array(freq.length); l[syms[0]] = 1; return l; }
  let nodes = syms.map((s) => ({ f: freq[s], syms: [s] }));
  const depth = new Uint8Array(freq.length);
  while (nodes.length > 1) {
    nodes.sort((a, b) => a.f - b.f);
    const a = nodes.shift(), b = nodes.shift();
    const nn = { f: a.f + b.f, syms: a.syms.concat(b.syms) };
    for (const s of a.syms) depth[s]++;
    for (const s of b.syms) depth[s]++;
    nodes.push(nn);
  }
  const lengths = depth;
  let max = 0; for (const s of syms) max = Math.max(max, lengths[s]);
  if (max > maxLen) {
    const bl = new Uint32Array(maxLen + 2);
    for (const s of syms) bl[Math.min(lengths[s], maxLen)]++;
    while (true) {
      let mx = 0; for (const s of syms) mx = Math.max(mx, lengths[s]);
      if (mx <= maxLen) break;
      let m = maxLen - 1; while (m > 0 && bl[m] === 0) m--;
      bl[m]--; bl[m + 1] += 2; bl[maxLen]--;
      const sorted = syms.slice().sort((a, b) => freq[b] - freq[a]);
      let idx = 0;
      for (let l = 1; l <= maxLen; l++) for (let k = 0; k < bl[l]; k++) lengths[sorted[idx++]] = l;
      let ov = 0; for (const s of syms) if (lengths[s] > maxLen) ov++;
      if (ov === 0) break;
    }
  }
  return lengths;
}
function dpCanonicalCodes(lengths) {
  const max = Math.max(0, ...lengths);
  const bl = new Uint32Array(max + 2);
  for (const l of lengths) if (l > 0) bl[l]++;
  const next = new Uint32Array(max + 2);
  let code = 0;
  for (let b = 1; b <= max; b++) { code = (code + bl[b - 1]) << 1; next[b] = code; }
  const codes = new Uint32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) if (lengths[s] > 0) codes[s] = next[lengths[s]]++;
  return codes;
}
function dpReverseBits(code, len) { let r = 0; for (let i = 0; i < len; i++) { r = (r << 1) | ((code >> i) & 1); } return r; }

// ---- bit writer ----
class DPBitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; this.total = 0; }
  bits(code, len) { this.total += len; this.acc |= code << this.nbits; this.nbits += len; while (this.nbits >= 8) { this.bytes.push(this.acc & 0xff); this.acc >>= 8; this.nbits -= 8; } }
  align() { if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; } }
  bytesOut() { return Uint8Array.from(this.bytes); }
}

// ---- emit one block into a shared bit writer (no align between blocks;
// caller aligns once at the end). Returns false when the dynamic tables
// would be invalid (caller falls back to the fixed block). ----
const DP_CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function dpEmitBlockInto(w, toks, useDynamic, isFinal) {
  const litFreq = new Uint32Array(288); const distFreq = new Uint32Array(30);
  for (const t of toks) { if (t.lit !== undefined) litFreq[t.lit]++; else { litFreq[257 + lenSym(t.len)]++; distFreq[distSym(t.dist)]++; } }
  let litLen, distLen;
  if (useDynamic) {
    litLen = dpBuildLengths(litFreq, 15); distLen = dpBuildLengths(distFreq, 15);
    // A Huffman code with a single symbol (Kraft 1/2) is rejected by
    // inflate: add a dummy second symbol of length 1 so it is complete.
    const ensureTwo = (lenArr, n) => {
      let cnt = 0, first = -1;
      for (let s = 0; s < n; s++) if (lenArr[s] > 0) { cnt++; if (first < 0) first = s; }
      if (cnt === 1) {
        let dummy = first === 0 ? 1 : 0;
        if (lenArr[dummy] > 0) dummy = (first + 1) % n;
        lenArr[dummy] = 1;
      }
    };
    ensureTwo(litLen, 288); ensureTwo(distLen, 30);
  } else { litLen = FIX_LIT.slice(); distLen = FIX_DIST.slice(); }
  const litCode = dpCanonicalCodes(litLen), distCode = dpCanonicalCodes(distLen);
  let hlit = 29; while (hlit > 0 && litLen[256 + hlit] === 0) hlit--;
  let hdist = 29; while (hdist > 0 && distLen[hdist] === 0) hdist--;
  const litCount = 257 + hlit, distCount = 1 + hdist;
  const seq = [];
  const all = [...litLen.slice(0, litCount), ...distLen.slice(0, distCount)];
  let i = 0;
  while (i < all.length) {
    const v = all[i]; let run = 1; while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const n = Math.min(r, 138); seq.push([18, n]); r -= n; }
      if (r >= 3) { seq.push([17, r]); r = 0; }
      while (r > 0) { seq.push([0, 1]); r--; }
    } else {
      seq.push([v, 1]); let r = run - 1;
      while (r >= 3) { const n = Math.min(r, 6); seq.push([16, n]); r -= n; }
      while (r > 0) { seq.push([v, 1]); r--; }
    }
    i += run;
  }
  const clFreq = new Uint32Array(19);
  for (const [s] of seq) clFreq[s]++;
  const clLen = dpBuildLengths(clFreq, 7);
  {
    let cnt = 0, first = -1;
    for (let s = 0; s < 19; s++) if (clLen[s] > 0) { cnt++; if (first < 0) first = s; }
    if (cnt === 1) { const dummy = first === 0 ? 1 : 0; clLen[dummy] = 1; }
  }
  const clCode = dpCanonicalCodes(clLen);
  if (useDynamic) {
    const kraft = (arr) => { let s = 0; for (const l of arr) if (l > 0) s += Math.pow(2, -l); return s; };
    const maxL = Math.max(...litLen), maxD = Math.max(...distLen), maxC = Math.max(...clLen);
    if (Math.abs(kraft(litLen) - 1) > 1e-9 || Math.abs(kraft(distLen) - 1) > 1e-9 || Math.abs(kraft(clLen) - 1) > 1e-9 || maxL > 15 || maxD > 15 || maxC > 7) return false;
  }
  let hclen = 18; while (hclen > 3 && clLen[DP_CL_ORDER[hclen]] === 0) hclen--;
  if (useDynamic) {
    w.bits(isFinal ? 1 : 0, 1); w.bits(2, 2); // BTYPE=10 dynamic
    w.bits(hlit, 5); w.bits(hdist, 5); w.bits(hclen - 3, 4); // HCLEN = #CL codes - 4
    for (let k = 0; k <= hclen; k++) w.bits(clLen[DP_CL_ORDER[k]], 3);
    for (const [s, rep] of seq) {
      w.bits(dpReverseBits(clCode[s], clLen[s]), clLen[s]);
      if (s === 16) w.bits(rep - 3, 2);
      else if (s === 17) w.bits(rep - 3, 3);
      else if (s === 18) w.bits(rep - 11, 7);
    }
  } else {
    w.bits(isFinal ? 1 : 0, 1); w.bits(1, 2); // fixed
  }
  for (const t of toks) {
    if (t.lit !== undefined) { w.bits(dpReverseBits(litCode[t.lit], litLen[t.lit]), litLen[t.lit]); }
    else {
      const ls = lenSym(t.len);
      w.bits(dpReverseBits(litCode[257 + ls], litLen[257 + ls]), litLen[257 + ls]);
      if (LEN_EXT[ls]) w.bits(t.len - LEN_BASE[ls], LEN_EXT[ls]);
      const ds = distSym(t.dist);
      w.bits(dpReverseBits(distCode[ds], distLen[ds]), distLen[ds]);
      if (DIST_EXT[ds]) w.bits(t.dist - DIST_BASE[ds], DIST_EXT[ds]);
    }
  }
  return true;
}
function dpEmitBlock(toks, useDynamic, isFinal) {
  const w = new DPBitWriter();
  const ok = dpEmitBlockInto(w, toks, useDynamic, isFinal);
  if (!ok && useDynamic) {
    const w2 = new DPBitWriter();
    dpEmitBlockInto(w2, toks, false, isFinal);
    w2.align();
    return w2.bytesOut();
  }
  w.align();
  return w.bytesOut();
}
// Split a token stream into blocks by covered input bytes; per block take
// min(dynamic, fixed). All blocks share ONE bit writer (no byte alignment
// between blocks -- only the final align).
function dpEmitStream(toks, blockBytes) {
  if (!blockBytes) {
    const dyn = dpEmitBlock(toks, true, true);
    const fix = dpEmitBlock(toks, false, true);
    return dyn.length <= fix.length ? dyn : fix;
  }
  const blocks = [];
  let cur = [], covered = 0;
  for (const t of toks) {
    const len = t.lit !== undefined ? 1 : t.len;
    if (cur.length > 0 && covered + len > blockBytes) { cur.push({ lit: 256 }); blocks.push(cur); cur = []; covered = 0; }
    cur.push(t); covered += len;
  }
  if (cur.length > 0) blocks.push(cur); // last block already ends with the original 256 token
  const w = new DPBitWriter();
  blocks.forEach((b, i) => {
    const last = i === blocks.length - 1;
    const wd = new DPBitWriter(); const dynOk = dpEmitBlockInto(wd, b, true, last);
    const wf = new DPBitWriter(); dpEmitBlockInto(wf, b, false, last);
    dpEmitBlockInto(w, b, (dynOk && wd.total <= wf.total), last);
  });
  w.align();
  return w.bytesOut();
}

// ---- optimal-parse DP ----
function dpEntropyCosts(lf, df) {
  const totL = lf.reduce((a, b) => a + b, 0), totD = df.reduce((a, b) => a + b, 0);
  const log2sumL = Math.log2(Math.max(1, totL)), log2sumD = Math.log2(Math.max(1, totD));
  const ll = new Float64Array(288), dd = new Float64Array(30);
  for (let i = 0; i < 288; i++) ll[i] = lf[i] === 0 ? log2sumL : Math.max(0, log2sumL - Math.log2(lf[i]));
  for (let i = 0; i < 30; i++) dd[i] = df[i] === 0 ? log2sumD : Math.max(0, log2sumD - Math.log2(df[i]));
  return { ll, dd };
}
function dpFreqsOf(toks) {
  const lf = new Uint32Array(288), df = new Uint32Array(30);
  for (const t of toks) { if (t.lit !== undefined) lf[t.lit]++; else { lf[257 + lenSym(t.len)]++; df[distSym(t.dist)]++; } }
  lf[256] = 1; return { lf, df };
}

function dpParse(data, llCost, dCost, maxChain) {
  const n = data.length;
  const padded = new Uint8Array((((n + 8) >> 2) + 1) << 2); padded.set(data);
  const d32 = new Uint32Array(padded.buffer);
  const same = new Uint16Array(n + 1);
  for (let p = n - 2; p >= 0; p--) same[p] = (data[p] === data[p + 1]) ? (same[p + 1] + 1 > 65535 ? 65535 : same[p + 1] + 1) : 0;
  const head = new Int32Array(DP_HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const cost = new Float64Array(n + 1).fill(Infinity);
  const lengthArr = new Uint16Array(n + 1);
  const distArr = new Uint16Array(n + 1);
  cost[0] = 0;
  let mincost = Infinity;
  for (let L = 3; L <= 258; L++) { const s = lenSym(L); const c = llCost[257 + s] + LEN_EXT[s] + dCost[0]; if (c < mincost) mincost = c; }
  const lenCostArr = new Float64Array(259);
  for (let L = 3; L <= 258; L++) { const s = lenSym(L); lenCostArr[L] = llCost[257 + s] + LEN_EXT[s]; }
  const distCostArr = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) { const s = distSym(d); distCostArr[d] = dCost[s] + DIST_EXT[s]; }
  // S[k+i] = smallest distance of a match of length k at position i.
  // Written by the walk at the position where the match starts (and by
  // earlier positions, shifted); read back at the next positions with the
  // absolute index k+i, so no array copying is needed.
  const S = new Uint16Array(n + 259);
  let prevLongest = 0;
  for (let i = 0; i < n; i++) {
    if (i + DP_MIN_MATCH <= n) {
      const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & DP_HASH_MASK;
      prev[i] = head[h]; head[h] = i;
    }
    const oneLen = (i > 0 && data[i - 1] === data[i]) ? Math.min(DP_MAX_MATCH, same[i] + 1) : 0;
    const sIdx = (k) => k + i;
    let longest = Math.max(oneLen, prevLongest > 0 ? prevLongest - 1 : 0);
    if (i + DP_MIN_MATCH <= n && oneLen < DP_MAX_MATCH) {
      const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & DP_HASH_MASK;
      let cand = prev[i];
      let chain = maxChain;
      const limit = i - DP_WSIZE, maxLen = Math.min(DP_MAX_MATCH, n - i);
      let examined = 0;
      while (cand > limit && chain-- > 0) {
        const dist = i - cand;
        examined++;
        if (examined > 4 && longest >= DP_MIN_MATCH && data[cand + longest] !== data[i + longest]) { cand = prev[cand]; continue; }
        // Hash collisions are common (15-bit hash): verify the first byte
        // before trusting the run-length shortcut below.
        if (data[cand] !== data[i]) { cand = prev[cand]; continue; }
        let len = 0;
        const s0 = same[i], s1 = same[i - dist];
        if (s0 > 2) {
          len = Math.min(s0, s1) + 1;
          if (len > maxLen) len = maxLen;
        }
        if (len < maxLen) {
          if (len === 0 || data[cand + len] === data[i + len]) {
            while (len < maxLen && ((i + len) & 3) !== 0 && data[cand + len] === data[i + len]) len++;
            if (len < maxLen && data[cand + len] === data[i + len]) {
              let w = (i + len) >> 2, wc = (cand + len) >> 2; const wEnd = (i + maxLen) >> 2;
              const k = (cand + len) & 3;
              if (k === 0) { while (w < wEnd && d32[wc] === d32[w]) { w++; wc++; } }
              else { const sh = 8 * k; while (w < wEnd) { const cw = (d32[wc] >>> sh) | (d32[wc + 1] << (32 - sh)); if (cw !== d32[w]) break; w++; wc++; } }
              len = Math.min(maxLen, (w << 2) - i);
              while (len < maxLen && data[cand + len] === data[i + len]) len++;
            }
          }
        }
        if (len >= DP_MIN_MATCH) {
          if (examined <= 8) {
            for (let k = len; k >= 3; k--) {
              if (k <= oneLen) break;
              const idx = sIdx(k), cur = S[idx];
              if (cur === 0 || dist < cur) S[idx] = dist;
              else break;
            }
          }
          if (len > longest) {
            for (let k = longest + 1; k <= len; k++) { if (k > oneLen) { const idx = sIdx(k), cur = S[idx]; if (cur === 0 || dist < cur) S[idx] = dist; } }
            longest = len;
            if (len >= maxLen) break;
            if (len >= 32) chain = Math.min(chain, 8);
          }
        }
        cand = prev[cand];
      }
    }
    const ci = cost[i];
    if (ci !== Infinity) {
      const cl = ci + llCost[data[i]];
      if (cl < cost[i + 1]) { cost[i + 1] = cl; lengthArr[i + 1] = 1; distArr[i + 1] = 0; }
      if (longest >= DP_MIN_MATCH) {
        const kend = Math.min(longest, n - i);
        const minadd = mincost + ci;
        for (let t = 0; t < DP_LEN_TRIES.length; t++) {
          const k = DP_LEN_TRIES[t];
          if (k > kend) break;
          if (cost[i + k] <= minadd) continue;
          const d = k <= oneLen ? 1 : S[sIdx(k)];
          if (d === 0) continue;
          const nc = ci + lenCostArr[k] + distCostArr[d];
          if (nc < cost[i + k]) { cost[i + k] = nc; lengthArr[i + k] = k; distArr[i + k] = d; }
        }
        if (kend !== 258 && !DP_LEN_TRIES.includes(kend)) {
          const k = kend;
          if (cost[i + k] > minadd) {
            const d = k <= oneLen ? 1 : S[sIdx(k)];
            if (d !== 0) {
              const nc = ci + lenCostArr[k] + distCostArr[d];
              if (nc < cost[i + k]) { cost[i + k] = nc; lengthArr[i + k] = k; distArr[i + k] = d; }
            }
          }
        }
      }
    }
    prevLongest = longest;
  }
  const toks = []; let jj = n;
  while (jj > 0) {
    const L = lengthArr[jj];
    if (L <= 1) toks.push({ lit: data[jj - 1] });
    else toks.push({ len: L, dist: distArr[jj] });
    jj -= L;
  }
  toks.reverse(); toks.push({ lit: 256 });
  return toks;
}

// Compress one filtered stream with the optimal-parse compressor and wrap
// it as a zlib stream. Returns null if anything goes wrong (caller keeps
// the zlib-9 streams instead).
function compressDP(data) {
  try {
    const toks0 = dpParseGreedy(data, 64, 32, FIX_LIT, FIX_DIST, 'len');
    const { lf, df } = dpFreqsOf(toks0);
    const { ll, dd } = dpEntropyCosts(lf, df);
    const toks = dpParse(data, ll, dd, 128);
    let raw = dpEmitStream(toks, 0);
    const b128 = dpEmitStream(toks, 131072);
    if (b128.length < raw.length) raw = b128;
    const b256 = dpEmitStream(toks, 262144);
    if (b256.length < raw.length) raw = b256;
    return wrapZlib(raw, data);
  } catch {
    return null;
  }
}

async function encodePng(rgba, width, height) {
  const forms = formsOf(rgba);
  let best = null;
  let spare = null;
  for (const form of forms) {
    const size = height * (width * form.bpp + 1);
    const chunks = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, data, zlib: new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length), bytes };
      } else {
        spare = data;
      }
    }
  }
  // Winner at level 9 and with the optimal-parse compressor: the DP
  // stream (single-shot and 128 KiB / 256 KiB block-split), the single-shot
  // zlib level 9 stream (both strategies) and the block-split streams
  // (128 KiB and 256 KiB blocks, both strategies), smallest kept.
  // A block-split stream only wins when its per-block Huffman tables save
  // more than the flush markers cost.
  let idat = best.zlib;
  const dp = compressDP(best.data);
  if (dp !== null && dp.length < idat.length) idat = dp;
  for (const strategy of [zlibConstants.Z_DEFAULT_STRATEGY, zlibConstants.Z_FILTERED]) {
    const comp = deflateSync(best.data, { level: 9, memLevel: 9, strategy });
    if (comp.length < idat.length) idat = new Uint8Array(comp.buffer, comp.byteOffset, comp.length);
  }
  for (const blockSize of [131072, 262144]) {
    for (const strategy of [zlibConstants.Z_DEFAULT_STRATEGY, zlibConstants.Z_FILTERED]) {
      const rawDeflate = await deflateBlockSplit(best.data, blockSize, strategy);
      const wrapped = wrapZlib(rawDeflate, best.data);
      if (wrapped.length < idat.length) idat = wrapped;
    }
  }
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr(width, height, best.form.colourType))];
  if (best.form.plte) parts.push(chunk('PLTE', best.form.plte));
  if (best.form.trns) parts.push(chunk('tRNS', best.form.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---- Main: one run over the whole set ----
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), await encodePng(image.rgba, image.width, image.height));
}
