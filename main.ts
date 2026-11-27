// PNG Squeeze — lossless PNG minimiser (make.fun png-squeeze-01).
//
// Reads 8 screenshots 1280x720 RGBA from /input/<id>/image.png and writes the
// smallest lossless PNG it can to /output/<id>/image.png. Pure Node 22, only
// node:fs + node:zlib, no network, no clock, fully deterministic (same bytes
// every run). The 60 s wall for the whole set is spent by work, not by the
// clock: each image tries a fixed, short candidate list (at most 8
// deflateSync calls) and always falls back to RGBA+MinSum so no image is
// left without an answer.
//
// Method:
//   1. analyse(): one pass over raw RGBA — unique colours (Map, stop after
//      >256), allOpaque, isGrayscale. A fully transparent pixel's RGB is
//      never zeroed: it is kept in PLTE / the samples exactly as decoded.
//   2. Colour-type reduction, per image, in priority order:
//      - palette (type 3) when <=256 colours, two orders: by count (flat
//        blocks) and by luminance (grey gradients, where count order
//        destroys smoothness); transparent entries first so tRNS is short.
//      - grey (type 0) / grey+alpha (type 4) when R=G=B.
//      - RGB (type 2) when opaque; RGBA (type 6) otherwise.
//      - a single fully-transparent value no opaque pixel uses becomes a
//        tRNS key (type 0/2) instead of an alpha channel.
//   3. Per-row filter choice: fixed None/Sub/Up/Paeth, plus adaptive
//      MinSum (PNG spec 12.8: least sum of signed bytes) and Pairs (fewest
//      distinct neighbouring byte pairs — often closer to deflate size).
//      Integer only, deterministic, lower type on a tie.
//   4. zlib level 9, memLevel 9, windowBits 15, Z_FILTERED by default,
//      Z_RLE for the best palette candidate. One IDAT chunk, one zlib
//      stream, chunks IHDR, PLTE, tRNS, IDAT, IEND.

import { deflateSync, inflateSync, constants as zlibConstants } from 'node:zlib';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------- CRC-32 --
// PNG's CRC-32 (ISO 3309), table-based, polynomial 0xEDB88320.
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

// ------------------------------------------------------------ chunk writer --
// One PNG chunk: 4-byte big-endian length, 4 ASCII type bytes, data, CRC-32
// over type+data. Returns a Uint8Array holding the whole chunk.
function writeChunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  return d; // compression 0, filter 0, interlace 0 (already zero)
}

// --------------------------------------------------------------- PNG parse --
// Decode a PNG the contest accepts (colour types 0/2/3/4/6, bit depth 8,
// non-interlaced, chunks IHDR/PLTE/tRNS/IDAT/IEND) into raw RGBA.
// Returns { width, height, rgba }. Throws on anything unreadable.
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) {
    throw new Error('not a PNG (bad signature)');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('chunk cut short');
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(type + ' chunk fails CRC');
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      if (header !== null) throw new Error('IHDR twice');
      if (len !== 13) throw new Error('IHDR not 13 bytes');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], interlace: data[12] };
      if (header.depth !== 8) throw new Error('bit depth not 8');
      if (!Object.hasOwn(CHANNELS, header.colourType)) throw new Error('colour type ' + header.colourType);
      if (header.interlace !== 0) throw new Error('interlaced');
    } else if (type === 'PLTE') {
      if (header.colourType !== 3) throw new Error('PLTE without colour type 3');
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error('unexpected chunk ' + type);
    }
  }
  if (!ended) throw new Error('no IEND');
  if (idat.length === 0) throw new Error('no IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT inflates to ' + raw.length + ', not ' + expected);

  // Unfilter, row by row. Fast path: if every filter byte is 0, copy directly.
  const samples = new Uint8Array(height * stride);
  let allNone = true;
  for (let y = 0; y < height; y++) {
    if (raw[y * (stride + 1)] !== 0) { allNone = false; break; }
  }
  if (allNone) {
    for (let y = 0; y < height; y++) {
      samples.set(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), y * stride);
    }
  } else {
    for (let y = 0; y < height; y++) {
      const ft = raw[y * (stride + 1)];
      if (ft > 4) throw new Error('row ' + y + ' filter ' + ft);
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
      } else {
        for (let i = 0; i < stride; i++) {
          const a = i >= bpp ? samples[o + i - bpp] : 0;
          const b = y > 0 ? samples[p + i] : 0;
          const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
          samples[o + i] = raw[src + i] + paeth(a, b, c);
        }
      }
    }
  }

  // Expand to RGBA (4 bytes a pixel). The original RGB of a fully
  // transparent pixel is kept here and everywhere downstream.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index ' + e + ' past ' + entries);
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- analyse --
// One pass over raw RGBA. Counts unique colours in a Map keyed by packed
// RGBA (unsigned 32-bit), but STOPS adding new keys after >256 (sets
// uniqueExceeded; never stores 921,600 colours). Also records allOpaque
// (every alpha 255) and isGrayscale (every R=G=B).
function analyse(rgba) {
  const unique = new Map();
  let uniqueExceeded = false;
  let allOpaque = true;
  let isGrayscale = true;
  const n = rgba.length / 4;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const r = rgba[o];
    const g = rgba[o + 1];
    const b = rgba[o + 2];
    const a = rgba[o + 3];
    if (a !== 255) allOpaque = false;
    if (r !== g || g !== b) isGrayscale = false;
    if (!uniqueExceeded) {
      const key = (((r << 24) | (g << 16) | (b << 8) | a) >>> 0);
      const c = unique.get(key);
      if (c === undefined) {
        if (unique.size >= 256) uniqueExceeded = true;
        else unique.set(key, 1);
      } else {
        unique.set(key, c + 1);
      }
    }
  }
  return { unique, uniqueExceeded, allOpaque, isGrayscale };
}

// The one fully transparent value (grey or RGB) the image may key by tRNS
// instead of an alpha channel: every non-opaque pixel is that exact value
// at alpha 0, and no opaque pixel uses it. Returns { grey, value } or null.
function transparentKey(rgba, isGrayscale) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = isGrayscale ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = isGrayscale ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return { grey: isGrayscale, value: key };
}

// ------------------------------------------------------------ pack samples --
// Convert raw RGBA into the sample bytes of a colour type.
// paletteIndex (type 3 only): Map packed RGBA -> palette index.
function toSamples(rgba, colourType, paletteIndex) {
  const n = rgba.length / 4;
  if (colourType === 6) return rgba;
  if (colourType === 3) {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      const key = (((rgba[o] << 24) | (rgba[o + 1] << 16) | (rgba[o + 2] << 8) | rgba[o + 3]) >>> 0);
      out[i] = paletteIndex.get(key);
    }
    return out;
  }
  if (colourType === 0) {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = rgba[i * 4];
    return out;
  }
  if (colourType === 2) {
    const out = new Uint8Array(n * 3);
    for (let i = 0, d = 0; i < n; i++, d += 3) {
      const o = i * 4;
      out[d] = rgba[o];
      out[d + 1] = rgba[o + 1];
      out[d + 2] = rgba[o + 2];
    }
    return out;
  }
  // type 4: grey + alpha
  const out = new Uint8Array(n * 2);
  for (let i = 0, d = 0; i < n; i++, d += 2) {
    const o = i * 4;
    out[d] = rgba[o];
    out[d + 1] = rgba[o + 3];
  }
  return out;
}

// ---------------------------------------------------------------- filters --
// Filter one row of `cur` (stride samples, bpp bytes a pixel) against the
// row above `prev` (null for the first row) by filter `type` into `out`.
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

// Sum of a filtered row's bytes read as signed int8 (-128..127), absolute.
// The minimum-sum heuristic's cost. Integer only.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Fewest-distinct-pairs heuristic's cost: how many distinct pairs of
// neighbouring bytes a filtered row holds. `seen` is a shared Uint32Array
// of 65536 stamps; `stamp` must be fresh for this row+filter. Integer only.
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

// Filter the whole image's samples. `strategy` is a fixed filter type
// (0 None, 1 Sub, 2 Up, 4 Paeth) applied to every row, or 'minsum' /
// 'pairs' (each row the type with the least cost of that heuristic, lower
// type on a tie). Returns the filtered rows, each behind its filter byte.
function filterWithStrategy(samples, width, height, bpp, strategy) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  if (typeof strategy === 'number') {
    for (let y = 0; y < height; y++) {
      const cur = samples.subarray(y * stride, (y + 1) * stride);
      const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
      const at = y * (stride + 1);
      raw[at] = strategy;
      filterRow(strategy, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
    }
    return raw;
  }
  const trial = [new Uint8Array(stride), new Uint8Array(stride), new Uint8Array(stride), new Uint8Array(stride), new Uint8Array(stride)];
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let best = Infinity;
    let type = 0;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const cost = strategy === 'minsum' ? signedSum(trial[t]) : pairsOf(trial[t], seen, ++stamp);
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// -------------------------------------------------------------- PNG writer --
// Signature, IHDR, PLTE (type 3), tRNS (type 3 with alpha<255, or the
// transparent key for types 0/2), exactly ONE IDAT chunk (one zlib stream),
// IEND.
function assemblePng(width, height, colourType, plte, trns, compressed) {
  const chunks = [['IHDR', ihdrOf(width, height, colourType)]];
  if (plte !== null) chunks.push(['PLTE', plte]);
  if (trns !== null) chunks.push(['tRNS', trns]);
  chunks.push(['IDAT', new Uint8Array(compressed)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    const c = writeChunk(type, data);
    out.set(c, at);
    at += c.length;
  }
  return out;
}

// -------------------------------------------------------------- candidates --
// Try one candidate: filter + deflate + assemble. Counts one deflateSync
// against the per-image budget. Returns { buffer, size, colourType,
// strategy, spec } where spec holds everything needed to re-try the same
// candidate with another zlib strategy.
function tryCandidate(budget, width, height, colourType, samples, strategy, zlibStrategy, plte, trns) {
  if (budget.used >= budget.max) return null;
  budget.used++;
  const bpp = CHANNELS[colourType];
  const raw = filterWithStrategy(samples, width, height, bpp, strategy);
  const compressed = deflateSync(raw, {
    level: 9,
    memLevel: 9,
    windowBits: 15,
    strategy: zlibStrategy,
  });
  const buffer = assemblePng(width, height, colourType, plte, trns, compressed);
  return {
    buffer, size: buffer.length, colourType, strategy,
    spec: { colourType, samples, strategy, plte, trns },
  };
}

// Build the palette (PLTE + tRNS + index map) from analyse()'s unique map.
// Transparent entries first (by alpha), then by `order`: 'count' (frequency
// DESC, tie-break packed key ASC) or 'luminance' (299R+587G+114B ASC, tie
// packed key ASC — keeps grey gradients smooth). PLTE keeps the original
// RGB; tRNS carries alpha, truncated at the last non-255 entry (omitted
// when every alpha is 255).
function buildPalette(analysis, order) {
  const entries = [...analysis.unique.entries()].map(([key, count]) => ({
    key,
    count,
    r: (key >>> 24) & 0xff,
    g: (key >>> 16) & 0xff,
    b: (key >>> 8) & 0xff,
    a: key & 0xff,
    lum: 299 * ((key >>> 24) & 0xff) + 587 * ((key >>> 16) & 0xff) + 114 * ((key >>> 8) & 0xff),
  }));
  entries.sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return (x.lum - y.lum) || (x.key < y.key ? -1 : x.key > y.key ? 1 : 0);
    return (y.count - x.count) || (x.key < y.key ? -1 : x.key > y.key ? 1 : 0);
  });
  const plte = new Uint8Array(entries.length * 3);
  const alphas = new Uint8Array(entries.length);
  const index = new Map();
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    index.set(e.key, i);
    plte[i * 3] = e.r;
    plte[i * 3 + 1] = e.g;
    plte[i * 3 + 2] = e.b;
    alphas[i] = e.a;
  }
  let trns = null;
  let last = alphas.length - 1;
  while (last >= 0 && alphas[last] === 255) last--;
  if (last >= 0) trns = alphas.subarray(0, last + 1);
  return { plte, trns, index };
}

// ------------------------------------------------------------ process image --
// Analyse, try the fixed candidate list for the image's theme in order,
// pick the smallest (tie-break: size, then colourType, then fixed order).
// Budget: at most 8 deflateSync per image (counter, never the clock). After
// the Z_FILTERED candidates, the best one is also tried with
// Z_DEFAULT_STRATEGY (it wins on about half the images). If no candidate
// ran, force one RGBA+MinSum+Z_FILTERED fallback.
function processImage(rgba, width, height) {
  const analysis = analyse(rgba);
  const key = transparentKey(rgba, analysis.isGrayscale);
  const budget = { used: 0, max: 8 };
  const cands = [];
  const add = (cand) => { if (cand !== null) cands.push(cand); };
  const ZF = zlibConstants.Z_FILTERED;
  const ZR = zlibConstants.Z_RLE;
  const ZD = zlibConstants.Z_DEFAULT_STRATEGY;

  if (!analysis.uniqueExceeded) {
    // Flat / transparent with <=256 colours: palette.
    const pc = buildPalette(analysis, 'count');
    const samplesC = toSamples(rgba, 3, pc.index);
    add(tryCandidate(budget, width, height, 3, samplesC, 0, ZF, pc.plte, pc.trns));
    if (!analysis.isGrayscale) {
      // Sub and Z_RLE help flat blocks; grey images lean on type 0 instead.
      add(tryCandidate(budget, width, height, 3, samplesC, 1, ZF, pc.plte, pc.trns));
    }
    add(tryCandidate(budget, width, height, 3, samplesC, 'minsum', ZF, pc.plte, pc.trns));
    if (!analysis.isGrayscale) {
      // Z_RLE for the best palette candidate so far (fast, sometimes wins
      // 1-3% on large solid areas).
      let bestPal = null;
      for (const c of cands) if (bestPal === null || c.size < bestPal.size) bestPal = c;
      if (bestPal !== null) {
        add(tryCandidate(budget, width, height, 3, samplesC, bestPal.strategy, ZR, pc.plte, pc.trns));
      }
    }
    if (analysis.isGrayscale) {
      // Grey gradients: luminance order keeps similar greys adjacent.
      const pl = buildPalette(analysis, 'luminance');
      const samplesL = toSamples(rgba, 3, pl.index);
      add(tryCandidate(budget, width, height, 3, samplesL, 0, ZF, pl.plte, pl.trns));
    }
  }

  // Non-palette forms. A palette of a non-grey image holds it in a third
  // of the bytes of RGB or less, so RGB/RGBA is not tried there; grey
  // images try type 0 as well as the palette.
  if (analysis.uniqueExceeded || analysis.isGrayscale) {
    if (analysis.isGrayscale) {
      if (key !== null) {
        // One transparent grey value: type 0 + tRNS, no alpha channel.
        const samples = toSamples(rgba, 0, null);
        const trns = new Uint8Array([0, key.value]);
        add(tryCandidate(budget, width, height, 0, samples, 0, ZF, null, trns));
        add(tryCandidate(budget, width, height, 0, samples, 'pairs', ZF, null, trns));
        add(tryCandidate(budget, width, height, 0, samples, 'minsum', ZF, null, trns));
      } else if (analysis.allOpaque) {
        // Grey, opaque: type 0.
        const samples = toSamples(rgba, 0, null);
        add(tryCandidate(budget, width, height, 0, samples, 0, ZF, null, null));
        add(tryCandidate(budget, width, height, 0, samples, 'pairs', ZF, null, null));
        add(tryCandidate(budget, width, height, 0, samples, 'minsum', ZF, null, null));
        add(tryCandidate(budget, width, height, 0, samples, 4, ZF, null, null));
      } else {
        // Grey with varying alpha: type 4.
        const samples = toSamples(rgba, 4, null);
        add(tryCandidate(budget, width, height, 4, samples, 0, ZF, null, null));
        add(tryCandidate(budget, width, height, 4, samples, 'pairs', ZF, null, null));
        add(tryCandidate(budget, width, height, 4, samples, 'minsum', ZF, null, null));
        add(tryCandidate(budget, width, height, 4, samples, 4, ZF, null, null));
      }
    } else if (key !== null) {
      // One transparent RGB value: type 2 + tRNS, no alpha channel.
      const samples = toSamples(rgba, 2, null);
      const trns = new Uint8Array([
        0, (key.value >>> 16) & 0xff, 0, (key.value >>> 8) & 0xff, 0, key.value & 0xff,
      ]);
      add(tryCandidate(budget, width, height, 2, samples, 0, ZF, null, trns));
      add(tryCandidate(budget, width, height, 2, samples, 'pairs', ZF, null, trns));
      add(tryCandidate(budget, width, height, 2, samples, 'minsum', ZF, null, trns));
      add(tryCandidate(budget, width, height, 2, samples, 4, ZF, null, trns));
    } else if (analysis.allOpaque) {
      // Rich colour, opaque: RGB.
      const samples = toSamples(rgba, 2, null);
      add(tryCandidate(budget, width, height, 2, samples, 0, ZF, null, null));
      add(tryCandidate(budget, width, height, 2, samples, 'pairs', ZF, null, null));
      add(tryCandidate(budget, width, height, 2, samples, 'minsum', ZF, null, null));
      add(tryCandidate(budget, width, height, 2, samples, 4, ZF, null, null));
      add(tryCandidate(budget, width, height, 2, samples, 1, ZF, null, null));
      add(tryCandidate(budget, width, height, 2, samples, 2, ZF, null, null));
    } else {
      // Transparent, >256 colours: RGBA.
      add(tryCandidate(budget, width, height, 6, rgba, 0, ZF, null, null));
      add(tryCandidate(budget, width, height, 6, rgba, 'pairs', ZF, null, null));
      add(tryCandidate(budget, width, height, 6, rgba, 'minsum', ZF, null, null));
      add(tryCandidate(budget, width, height, 6, rgba, 4, ZF, null, null));
      add(tryCandidate(budget, width, height, 6, rgba, 1, ZF, null, null));
      add(tryCandidate(budget, width, height, 6, rgba, 2, ZF, null, null));
    }
  }

  if (cands.length === 0) {
    // Never leave an image without an answer.
    const forced = tryCandidate(
      { used: 0, max: 1 }, width, height, 6, rgba, 'minsum', ZF, null, null,
    );
    if (forced !== null) cands.push(forced);
  }

  // The best Z_FILTERED candidate is also tried with Z_DEFAULT_STRATEGY
  // (it wins on about half the images). Needs the candidate's full spec.
  let best = cands[0];
  for (let i = 1; i < cands.length; i++) {
    const c = cands[i];
    if (c.size < best.size || (c.size === best.size && c.colourType < best.colourType)) best = c;
  }
  if (budget.used < budget.max && best.spec !== undefined) {
    const alt = tryCandidate(
      budget, width, height, best.spec.colourType, best.spec.samples,
      best.spec.strategy, ZD, best.spec.plte, best.spec.trns,
    );
    if (alt !== null && alt.size < best.size) best = alt;
  }
  return best;
}

// ------------------------------------------------------------------- main --
// /input/<id>/image.png -> /output/<id>/image.png, ids sorted. On any error
// for one image, copy the input file to the output so the answer is always
// a valid file in the stated format.
function main() {
  const ids = readdirSync(I).sort();
  for (const id of ids) {
    const inPath = join(I, id, 'image.png');
    const outDir = join(O, id);
    const outPath = join(outDir, 'image.png');
    mkdirSync(outDir, { recursive: true });
    try {
      const bytes = new Uint8Array(readFileSync(inPath));
      const image = decodePng(bytes);
      if (image.width !== 1280 || image.height !== 720) throw new Error(id + ' is not 1280x720');
      const best = processImage(image.rgba, image.width, image.height);
      writeFileSync(outPath, best.buffer);
    } catch (err) {
      copyFileSync(inPath, outPath);
    }
  }
}

main();
