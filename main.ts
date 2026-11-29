// png-squeeze entry: lossless PNG re-encoder for 1280x720 screenshots.
// Pipeline: decode the stored RGBA input, pick the best colour form
// (palette / grey / grey+alpha / RGB / RGBA, with a tRNS key when the image
// has a single transparent colour), choose per-row filters by screening
// with zlib, then compress with a small optimal-parsing DEFLATE encoder
// (hash chains + dynamic-programming parse + dynamic Huffman). The work
// budget is fixed, never clocked: one parse pass (chain 32, no full
// length evaluation) whose literal costs start from this block's own byte
// frequencies, which recovers most of a second pass at a fraction of the
// cost, so a whole set of 8 finishes far inside the 60 s wall on one
// CPU. Fully deterministic: two runs write byte-identical files.
// Written from scratch for this bounty.
import { inflateSync, deflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const W = 1280;
const H = 720;

// ---------------------------------------------------------------- CRC / PNG

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// ---------------------------------------------------------------- decode

// Decode a PNG the contest reads (8-bit, non-interlaced, types 0/2/3/4/6)
// into RGBA bytes. Written independently for this entry.
function decodePng(bytes) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) throw new Error('bad signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, header = null, palette = null, trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error('bad CRC ' + type);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error('unexpected chunk ' + type);
  }
  if (!header || !ended || idat.length === 0) throw new Error('incomplete PNG');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[header.colourType];
  const stride = header.width * channels;
  const expected = header.height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('inflate length mismatch');
  const samples = new Uint8Array(header.height * stride);
  for (let y = 0; y < header.height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= channels ? samples[o + i - channels] : 0);
    else if (ft === 2) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    else if (ft === 3) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= channels ? samples[o + i - channels] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    else if (ft === 4) for (let i = 0; i < stride; i++) {
      const a = i >= channels ? samples[o + i - channels] : 0;
      const b = y > 0 ? samples[p + i] : 0;
      const c = y > 0 && i >= channels ? samples[p + i - channels] : 0;
      samples[o + i] = raw[src + i] + paeth(a, b, c);
    } else throw new Error('bad filter ' + ft);
  }
  const n = header.width * header.height;
  const rgba = new Uint8Array(n * 4);
  const ct = header.colourType;
  if (ct === 6) rgba.set(samples);
  else if (ct === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (ct === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (ct === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3]; lut[e * 4 + 1] = palette[e * 3 + 1]; lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { rgba, width: header.width, height: header.height };
}

// ---------------------------------------------------------------- analyse

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0; i < n; i++) {
    const d = i * 4;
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
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { word: c, rgba: [b[0], b[1], b[2], b[3]], count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}

// The single fully transparent colour the image may key by tRNS, or null.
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
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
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
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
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
    forms.push({ ...paletteForm(rgba, colours, 'count'), filters: [0, 'minsum'] });
    forms.push({ ...paletteForm(rgba, colours, 'luminance'), filters: [0, 'minsum'] });
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 3, 4, 'minsum', 'pairs'] });
  return forms;
}

// ---------------------------------------------------------------- filters

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  else if (type === 2) for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  else if (type === 3) for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  else for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, b, c);
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

// Brute-force per-row filter choice: each row tried with all five filters
// and kept by its real zlib size at level 4 given the 32 KiB written
// before it, as the scale compressor does. Deterministic; costs one
// small zlib run per row per filter.
function bruteFiltered(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [0, 1, 2, 3, 4].map(() => new Uint8Array(stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const before = raw.subarray(Math.max(0, at - 32768), at);
    const opts = before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before };
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      trial[t][0] = t;
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      const len = deflateSync(trial[t], opts).length;
      if (len < best) { best = len; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type].subarray(1), at + 1);
  }
  return raw;
}

// Filter the samples by `choice`: a fixed type, or 'minsum' / 'pairs'
// (per-row best by that heuristic, lower type on a tie).
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [0, 1, 2, 3, 4].map(() => new Uint8Array(stride));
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
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const cost = choice === 'minsum' ? signedSum(trial[t]) : pairsOf(trial[t], seen, ++stamp);
      if (cost < best) { best = cost; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// ---------------------------------------------------------------- DEFLATE
// Small optimal-parsing DEFLATE encoder (zopfli-style, fixed work budget):
// hash-chain LZ77, dynamic-programming parse with Huffman costs, dynamic
// Huffman with a length limit of 15, fixed-Huffman and stored fallbacks.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const MAX_MATCH = 258;
const MAX_DIST = 32768;
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function lenCodeOf(len) {
  let lo = 0, hi = 28;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (LEN_BASE[m] <= len) lo = m; else hi = m - 1; }
  return lo;
}
function distCodeOf(d) {
  let lo = 0, hi = 29;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (DIST_BASE[m] <= d) lo = m; else hi = m - 1; }
  return lo;
}

// Length-limited Huffman code lengths from symbol frequencies.
// Heap-built tree, then zlib's overflow fix when a length exceeds maxBits.
function buildLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) syms.push(s);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  const m = syms.length;
  const weight = new Float64Array(2 * m);
  const left = new Int32Array(2 * m).fill(-1);
  const right = new Int32Array(2 * m).fill(-1);
  const depth = new Int32Array(2 * m);
  for (let i = 0; i < m; i++) weight[i] = freq[syms[i]];
  // Min-heap of node ids, ordered by (weight, id) for determinism.
  const heap = [];
  const less = (a, b) => weight[a] < weight[b] || (weight[a] === weight[b] && a < b);
  const push = (v) => {
    heap.push(v);
    let i = heap.length - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (!less(heap[i], heap[p])) break; const t = heap[i]; heap[i] = heap[p]; heap[p] = t; i = p; }
  };
  const pop = () => {
    const top = heap[0], last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let s = i;
        if (l < heap.length && less(heap[l], heap[s])) s = l;
        if (r < heap.length && less(heap[r], heap[s])) s = r;
        if (s === i) break;
        const t = heap[i]; heap[i] = heap[s]; heap[s] = t; i = s;
      }
    }
    return top;
  };
  for (let i = 0; i < m; i++) push(i);
  let nodes = m;
  while (heap.length > 1) {
    const a = pop(), b = pop();
    weight[nodes] = weight[a] + weight[b];
    left[nodes] = a; right[nodes] = b;
    push(nodes);
    nodes++;
  }
  const root = heap[0];
  const stack = [root];
  depth[root] = 0;
  while (stack.length) {
    const v = stack.pop();
    if (left[v] === -1) { lengths[syms[v]] = depth[v] || 1; continue; }
    depth[left[v]] = depth[v] + 1; depth[right[v]] = depth[v] + 1;
    stack.push(left[v]); stack.push(right[v]);
  }
  const blCount = new Int32Array(maxBits + 1);
  let overflow = 0;
  for (const s of syms) {
    const l = lengths[s];
    if (l > maxBits) { overflow++; blCount[maxBits]++; }
    else blCount[l]++;
  }
  if (overflow > 0) {
    do {
      let bits = maxBits - 1;
      while (blCount[bits] === 0) bits--;
      blCount[bits]--;
      blCount[bits + 1] += 2;
      blCount[maxBits]--;
      overflow -= 2;
    } while (overflow > 0);
    syms.sort((a, b) => freq[a] - freq[b] || a - b);
    let idx = 0;
    for (let bits = maxBits; bits >= 1; bits--) {
      for (let k = 0; k < blCount[bits]; k++) lengths[syms[idx++]] = bits;
    }
  }
  return lengths;
}

function codesFromLengths(lengths) {
  let max = 0;
  for (const l of lengths) if (l > max) max = l;
  const blCount = new Int32Array(max + 1);
  for (const l of lengths) if (l) blCount[l]++;
  const next = new Int32Array(max + 1);
  let code = 0;
  for (let b = 1; b <= max; b++) { code = (code + blCount[b - 1]) << 1; next[b] = code; }
  const codes = new Int32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) if (lengths[s]) codes[s] = next[lengths[s]]++;
  return codes;
}

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}

class BitWriter {
  constructor(cap) { this.buf = new Uint8Array(cap); this.pos = 0; this.acc = 0; this.nbits = 0; }
  ensure(n) {
    if (this.pos + n + 8 > this.buf.length) {
      const nb = new Uint8Array(Math.max(this.buf.length * 2, this.pos + n + 1024));
      nb.set(this.buf.subarray(0, this.pos));
      this.buf = nb;
    }
  }
  bits(v, len) {
    if (len === 0) return;
    this.acc |= (v << this.nbits) >>> 0;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.ensure(1);
      this.buf[this.pos++] = this.acc & 255;
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  align() {
    if (this.nbits > 0) { this.ensure(1); this.buf[this.pos++] = this.acc & 255; this.acc = 0; this.nbits = 0; }
  }
  bytes() { this.align(); return this.buf.subarray(0, this.pos); }
}

const FIXED_LIT_LEN = (() => {
  const l = new Uint8Array(288);
  for (let s = 0; s < 144; s++) l[s] = 8;
  for (let s = 144; s < 256; s++) l[s] = 9;
  for (let s = 256; s < 280; s++) l[s] = 7;
  for (let s = 280; s < 288; s++) l[s] = 8;
  return l;
})();
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);
const FIXED_LIT_CODE = codesFromLengths(FIXED_LIT_LEN);
const FIXED_DIST_CODE = codesFromLengths(FIXED_DIST_LEN);

function hash3(d, i) {
  return ((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) & 0x7fff;
}

function buildChains(data) {
  const n = data.length;
  const prev = new Int32Array(n).fill(-1);
  const last = new Int32Array(32768).fill(-1);
  for (let i = 0; i + 2 < n; i++) {
    const h = hash3(data, i);
    prev[i] = last[h];
    last[h] = i;
  }
  return prev;
}

// Distance-code lookup, built once: distCodeOf is a binary search, and
// rebuilding the per-distance cost table per block would pay it 32,768
// times per block.
const DIST_CODE_LUT = (() => {
  const t = new Uint8Array(MAX_DIST + 1);
  for (let d = 1; d <= MAX_DIST; d++) t[d] = distCodeOf(d);
  return t;
})();

// Cost tables (in bits) for one parse: per length and per distance. A symbol
// the current Huffman tree does not use (length 0) falls back to its fixed
// Huffman length: without that, the next parse would price that symbol as
// free and stop matching altogether.
function costTables(litLen, distLen) {
  const lenCost = new Float64Array(MAX_MATCH + 1);
  for (let len = 3; len <= MAX_MATCH; len++) {
    const c = lenCodeOf(len);
    lenCost[len] = (litLen[257 + c] || FIXED_LIT_LEN[257 + c]) + LEN_EXTRA[c];
  }
  const distCost = new Float64Array(MAX_DIST + 1);
  for (let d = 1; d <= MAX_DIST; d++) {
    const c = DIST_CODE_LUT[d];
    distCost[d] = (distLen[c] || FIXED_DIST_LEN[c]) + DIST_EXTRA[c];
  }
  const litCost = new Float64Array(256);
  for (let b = 0; b < 256; b++) litCost[b] = litLen[b] || FIXED_LIT_LEN[b];
  return { litCost, lenCost, distCost };
}

// Initial literal code lengths for a parse, from this block's own byte
// frequencies. A parse priced by how often each byte really occurs parses
// almost as well as a second pass priced by the first parse's frequencies,
// at O(block) cost instead of a second full parse. Length symbols keep
// their fixed lengths here (their frequencies are unknown until a parse
// exists); costTables falls back to fixed for any zero length.
function freqInitLitLen(data, start, end) {
  const f = new Uint32Array(256);
  for (let i = start; i < end; i++) f[data[i]]++;
  const lit = buildLengths(f, 15);
  const full = new Uint8Array(288);
  full.set(lit);
  return full;
}

// Optimal parse of data[start, end) by backward DP. Returns per-position
// choice: length 0 = literal, else a match of that length and distance.
function parseBlock(data, start, end, prev, costs, maxChain, fullEval) {
  const n = end - start;
  const cost = new Float64Array(n + 1);
  const choiceLen = new Int16Array(n);
  const choiceDist = new Int32Array(n);
  const { litCost, lenCost, distCost } = costs;
  const u32 = data.byteOffset % 4 === 0 ? new Uint32Array(data.buffer, data.byteOffset, data.byteLength >> 2) : null;
  cost[n] = 0;
  for (let i = n - 1; i >= 0; i--) {
    const pos = start + i;
    let best = litCost[data[pos]] + cost[i + 1];
    let bl = 0, bd = 0;
    if (i + 2 < n) {
      const maxLen = Math.min(MAX_MATCH, n - i);
      const lim = pos - MAX_DIST;
      let j = prev[pos];
      let steps = 0, limit = maxChain, bestLen = 2, lastImprove = 0;
      while (j >= lim && j >= 0 && steps < limit) {
        steps++;
        // Length of the match between data[j..] and data[pos..], 4 bytes at
        // a time once both sides share an alignment (inlined for speed).
        let len = 0;
        if (u32 !== null && ((pos - j) & 3) === 0) {
          while (len < maxLen && ((pos + len) & 3) !== 0) {
            if (data[j + len] !== data[pos + len]) break;
            len++;
          }
          const words = (maxLen - len) >> 2;
          let w = 0;
          const i32 = (pos + len) >> 2, j32 = (j + len) >> 2;
          while (w < words && u32[j32 + w] === u32[i32 + w]) w++;
          len += w * 4;
        }
        while (len < maxLen && data[j + len] === data[pos + len]) len++;
        if (len > bestLen) {
          const d = pos - j;
          const dc = distCost[d];
          if (fullEval) {
            // Every length in (bestLen, len]: the parse may end this match
            // early to land on a better position, and only the full range
            // sees those landings.
            for (let l = bestLen + 1; l <= len; l++) {
              const c = lenCost[l] + dc + cost[i + l];
              if (c < best) { best = c; bl = l; bd = d; }
            }
          } else {
            const c = lenCost[len] + dc + cost[i + len];
            if (c < best) { best = c; bl = len; bd = d; }
          }
          bestLen = len;
          lastImprove = steps;
          if (len >= maxLen || len >= 128) break;
          // A good match found: only a short look for something better.
          if (len >= 32) limit = Math.min(limit, Math.max(4, maxChain >> 2));
        } else if (bestLen >= 8 && steps - lastImprove > 24) break;
        j = prev[j];
      }
    }
    cost[i] = best;
    choiceLen[i] = bl;
    choiceDist[i] = bd;
  }
  return { choiceLen, choiceDist };
}

function countFreq(data, start, end, choiceLen, choiceDist, litFreq, distFreq) {
  litFreq.fill(0);
  distFreq.fill(0);
  const n = end - start;
  let i = 0;
  while (i < n) {
    const len = choiceLen[i];
    if (len === 0) { litFreq[data[start + i]]++; i++; }
    else {
      litFreq[257 + lenCodeOf(len)]++;
      distFreq[distCodeOf(choiceDist[i])]++;
      i += len;
    }
  }
  litFreq[256] = 1;
}

// Bits the parse costs under the given code lengths (excluding block header).
function parseBits(data, start, end, choiceLen, choiceDist, litLen, distLen) {
  const n = end - start;
  let bits = litLen[256];
  let i = 0;
  while (i < n) {
    const len = choiceLen[i];
    if (len === 0) { bits += litLen[data[start + i]]; i++; }
    else {
      const lc = lenCodeOf(len);
      const dc = distCodeOf(choiceDist[i]);
      bits += litLen[257 + lc] + LEN_EXTRA[lc] + distLen[dc] + DIST_EXTRA[dc];
      i += len;
    }
  }
  return bits;
}

// RLE tokens for the lit+dist code lengths: [symbol, extraValue, extraBits].
function rleLengths(litLen, nLit, distLen, nDist) {
  const all = new Array(nLit + nDist);
  for (let i = 0; i < nLit; i++) all[i] = litLen[i];
  for (let i = 0; i < nDist; i++) all[nLit + i] = distLen[i];
  const tokens = [];
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); tokens.push([18, take - 11, 7]); r -= take; }
      if (r >= 3) { tokens.push([17, r - 3, 3]); r = 0; }
      for (let k = 0; k < r; k++) tokens.push([0, 0, 0]);
    } else {
      tokens.push([v, 0, 0]);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); tokens.push([16, take - 3, 2]); r -= take; }
      for (let k = 0; k < r; k++) tokens.push([v, 0, 0]);
    }
    i += run;
  }
  return tokens;
}

function writeDynamicHeader(w, litLen, distLen) {
  let nLit = 257;
  for (let i = 287; i >= 257; i--) if (litLen[i]) { nLit = i + 1; break; }
  let nDist = 1;
  for (let i = 29; i >= 1; i--) if (distLen[i]) { nDist = i + 1; break; }
  const tokens = rleLengths(litLen, nLit, distLen, nDist);
  const clFreq = new Uint32Array(19);
  for (const t of tokens) clFreq[t[0]]++;
  const clLen = buildLengths(clFreq, 7);
  const clCode = codesFromLengths(clLen);
  let hclen = 4;
  for (let k = 18; k >= 4; k--) if (clLen[CL_ORDER[k]]) { hclen = k + 1; break; }
  let headerBits = 3 + 5 + 5 + 4 + hclen * 3;
  for (const t of tokens) headerBits += clLen[t[0]] + t[2];
  w.bits(2, 2);
  w.bits(nLit - 257, 5);
  w.bits(nDist - 1, 5);
  w.bits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.bits(clLen[CL_ORDER[k]], 3);
  for (const t of tokens) {
    w.bits(reverseBits(clCode[t[0]], clLen[t[0]]), clLen[t[0]]);
    if (t[2]) w.bits(t[1], t[2]);
  }
  return headerBits;
}

function writeParse(w, data, start, end, choiceLen, choiceDist, litLen, litCode, distLen, distCode) {
  const n = end - start;
  let i = 0;
  while (i < n) {
    const len = choiceLen[i];
    if (len === 0) {
      const b = data[start + i];
      w.bits(reverseBits(litCode[b], litLen[b]), litLen[b]);
      i++;
    } else {
      const lc = lenCodeOf(len);
      const dc = distCodeOf(choiceDist[i]);
      w.bits(reverseBits(litCode[257 + lc], litLen[257 + lc]), litLen[257 + lc]);
      if (LEN_EXTRA[lc]) w.bits(len - LEN_BASE[lc], LEN_EXTRA[lc]);
      w.bits(reverseBits(distCode[dc], distLen[dc]), distLen[dc]);
      if (DIST_EXTRA[dc]) w.bits(choiceDist[i] - DIST_BASE[dc], DIST_EXTRA[dc]);
      i += len;
    }
  }
  w.bits(reverseBits(litCode[256], litLen[256]), litLen[256]);
}

// One DEFLATE block of data[start, end) into w; picks the smallest of
// dynamic Huffman, fixed Huffman and stored encodings for this block.
// `configs` is the list of parse passes; the first pass is priced by the
// block's own byte frequencies (see freqInitLitLen), and the last pass
// writes the parse. One pass is enough once the first parse is priced
// this way: a second pass costs as much as the first and buys ~1%.
function writeBlock(w, data, start, end, prev, last, configs) {
  const n = end - start;
  let litLen = freqInitLitLen(data, start, end), distLen = FIXED_DIST_LEN;
  let parse = null;
  for (let it = 0; it < configs.length; it++) {
    const costs = costTables(litLen, distLen);
    parse = parseBlock(data, start, end, prev, costs, configs[it].chain, configs[it].full);
    const litFreq = new Uint32Array(288);
    const distFreq = new Uint32Array(30);
    countFreq(data, start, end, parse.choiceLen, parse.choiceDist, litFreq, distFreq);
    litLen = buildLengths(litFreq, 15);
    distLen = buildLengths(distFreq, 15);
  }
  const { choiceLen, choiceDist } = parse;
  const fixedBits = 3 + parseBits(data, start, end, choiceLen, choiceDist, FIXED_LIT_LEN, FIXED_DIST_LEN);
  const dynDataBits = parseBits(data, start, end, choiceLen, choiceDist, litLen, distLen);
  // Header bits for the dynamic form: measured by writing it to a scratch
  // writer and counting bits (cheap: the header is short).
  const scratch = new BitWriter(1024);
  const dynHeaderBits = writeDynamicHeader(scratch, litLen, distLen); // includes the 3 BFINAL+BTYPE bits
  const dynBits = dynHeaderBits + dynDataBits;
  const storedBits = 3 + (Math.ceil(n / 65535) * 5 + n) * 8 + 7;
  w.bits(last ? 1 : 0, 1);
  if (storedBits <= fixedBits && storedBits <= dynBits) {
    w.bits(0, 2);
    w.align();
    let at = start;
    while (at < end) {
      const len = Math.min(65535, end - at);
      const fin = at + len === end;
      w.ensure(5 + len);
      w.buf[w.pos++] = fin ? 1 : 0;
      w.buf[w.pos++] = len & 255;
      w.buf[w.pos++] = len >>> 8;
      w.buf[w.pos++] = (~len) & 255;
      w.buf[w.pos++] = (~len >>> 8) & 255;
      w.buf.set(data.subarray(at, at + len), w.pos);
      w.pos += len;
      at += len;
    }
    return;
  }
  if (dynBits <= fixedBits) {
    writeDynamicHeader(w, litLen, distLen);
    writeParse(w, data, start, end, choiceLen, choiceDist, litLen, codesFromLengths(litLen), distLen, codesFromLengths(distLen));
  } else {
    w.bits(1, 2);
    writeParse(w, data, start, end, choiceLen, choiceDist, FIXED_LIT_LEN, FIXED_LIT_CODE, FIXED_DIST_LEN, FIXED_DIST_CODE);
  }
}

// A zlib stream of `data` with the optimal-parsing encoder.
function deflateOptimal(data) {
  const n = data.length;
  const prev = buildChains(data);
  const w = new BitWriter(n + (n >> 3) + 4096);
  const BLOCK = 262144;
  const CONFIGS = [{ chain: 32, full: false }];
  for (let start = 0; start < n || n === 0; start += BLOCK) {
    const end = Math.min(n, start + BLOCK);
    writeBlock(w, data, start, end, prev, end === n, CONFIGS);
    if (n === 0) break;
  }
  const raw = w.bytes();
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(raw, 2);
  new DataView(out.buffer).setUint32(raw.length + 2, adler32(data));
  return out;
}

// ---------------------------------------------------------------- encode
// Screen every colour form and filter choice by its real zlib size at
// level 6, refine an adaptive winner row by row, then write the winner
// with the single-pass optimal parser (falling back to zlib level 9 when
// that is smaller). Screening is the only place zlib runs per candidate;
// the final encode runs the optimal parser once, so the whole set stays
// far inside the 60 s wall on one CPU.

function chunkOverhead(form) {
  return (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
}

// One screened candidate: the form filtered by `choice`, priced by its
// real zlib size at level 6 plus the PNG chunk overhead its form needs.
function screenCandidate(form, choice, width, height) {
  const data = filtered(form.samples, width, height, form.bpp, choice);
  const z = deflateSync(data, { level: 6 });
  return { form, data, bytes: z.length + chunkOverhead(form), choice };
}

// Brute-force refinement of the winning form's per-row filters, only when
// the winner used an adaptive choice (minsum/pairs): on fixed-filter
// winners it never improved the screen in practice, and it costs a run.
// The refinement prices rows by their real zlib size, so it can
// occasionally lose to the optimal parser's view of the same rows; the
// caller keeps whichever the same level-6 screen prices smaller.
function refineWinner(best, width, height) {
  if (best.choice !== 'minsum' && best.choice !== 'pairs') return best;
  const bdata = bruteFiltered(best.form.samples, width, height, best.form.bpp);
  const bz = deflateSync(bdata, { level: 6 });
  if (bz.length + chunkOverhead(best.form) < best.bytes) {
    return { form: best.form, data: bdata, bytes: bz.length + chunkOverhead(best.form), choice: 'brute' };
  }
  return best;
}

function encodeImage(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    for (const choice of form.filters) {
      const cand = screenCandidate(form, choice, width, height);
      if (best === null || cand.bytes < best.bytes) best = cand;
    }
  }
  best = refineWinner(best, width, height);
  const custom = deflateOptimal(best.data);
  const z9 = deflateSync(best.data, { level: 9 });
  const idat = custom.length <= z9.length ? custom : new Uint8Array(z9);
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- main

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodeImage(image.rgba, image.width, image.height));
}
