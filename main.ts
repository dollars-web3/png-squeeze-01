// png-squeeze-01 entry: lossless PNG recompressor.
//
// Reads each screenshot at /input/<id>/image.png (a stored, unfiltered RGBA PNG), decodes it to raw
// RGBA pixels, picks the smallest exact representation for it (palette / grey / grey+alpha / RGB /
// RGBA), filters every row adaptively (the filter whose output has the smallest sum of absolute
// signed byte values wins the row), and deflates at zlib level 9. Deterministic: the output depends
// only on the input bytes — no clock, no environment, no randomness.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- CRC32 ----------
const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}
function crc32(buf: Uint8Array, start = 0, end = buf.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------- PNG decoding (own parser; handles every filter type) ----------
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

interface DecodedImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function decodePng(buf: Uint8Array): DecodedImage {
  let pos = 8; // skip the 8-byte signature
  let width = 0;
  let height = 0;
  let colorType = 6;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (pos + 8 <= buf.length) {
    const len = ((buf[pos] << 24) | (buf[pos + 1] << 16) | (buf[pos + 2] << 8) | buf[pos + 3]) >>> 0;
    const type = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
    const dataStart = pos + 8;
    if (type === 'IHDR') {
      width = ((buf[dataStart] << 24) | (buf[dataStart + 1] << 16) | (buf[dataStart + 2] << 8) | buf[dataStart + 3]) >>> 0;
      height = ((buf[dataStart + 4] << 24) | (buf[dataStart + 5] << 16) | (buf[dataStart + 6] << 8) | buf[dataStart + 7]) >>> 0;
      colorType = buf[dataStart + 9];
    } else if (type === 'PLTE') {
      palette = buf.subarray(dataStart, dataStart + len);
    } else if (type === 'tRNS') {
      trns = buf.subarray(dataStart, dataStart + len);
    } else if (type === 'IDAT') {
      idat.push(buf.subarray(dataStart, dataStart + len));
    } else if (type === 'IEND') {
      break;
    }
    pos = dataStart + len + 4;
  }
  const channels = CHANNELS[colorType];
  const bpp = channels; // bit depth is always 8 in this contest
  const rowBytes = width * channels;
  const raw = inflateSync(Buffer.concat(idat.map((d) => Buffer.from(d))));
  const px = new Uint8Array(height * rowBytes);
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[rp++];
    const rowOff = y * rowBytes;
    const upOff = rowOff - rowBytes;
    for (let i = 0; i < rowBytes; i++) {
      const v = raw[rp++];
      const left = i >= bpp ? px[rowOff + i - bpp] : 0;
      const up = y > 0 ? px[upOff + i] : 0;
      const upLeft = y > 0 && i >= bpp ? px[upOff + i - bpp] : 0;
      let out: number;
      switch (filter) {
        case 0: out = v; break;
        case 1: out = v + left; break;
        case 2: out = v + up; break;
        case 3: out = v + ((left + up) >> 1); break;
        default: out = v + paeth(left, up, upLeft); break;
      }
      px[rowOff + i] = out & 0xff;
    }
  }
  // Expand to RGBA.
  const rgba = new Uint8Array(width * height * 4);
  if (colorType === 6) {
    rgba.set(px);
  } else if (colorType === 2) {
    for (let s = 0, d = 0; d < rgba.length; s += 3, d += 4) {
      rgba[d] = px[s]; rgba[d + 1] = px[s + 1]; rgba[d + 2] = px[s + 2]; rgba[d + 3] = 255;
    }
  } else if (colorType === 0) {
    for (let s = 0, d = 0; d < rgba.length; s++, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = px[s]; rgba[d + 3] = 255;
    }
  } else if (colorType === 4) {
    for (let s = 0, d = 0; d < rgba.length; s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = px[s]; rgba[d + 3] = px[s + 1];
    }
  } else {
    // colour type 3
    for (let s = 0, d = 0; d < rgba.length; s++, d += 4) {
      const idx = px[s];
      rgba[d] = palette![idx * 3];
      rgba[d + 1] = palette![idx * 3 + 1];
      rgba[d + 2] = palette![idx * 3 + 2];
      rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------- Row filtering ----------
// Three filtered streams are built per representation and raced (see encodePng):
//   msad    — per row, the filter whose output has the smallest sum of absolute signed byte values
//   entropy — per row, the filter whose output byte histogram has the smallest estimated entropy
//   paeth   — every row Paeth (the house baseline's choice; it wins on some photo-like images)
function filterRowInto(
  data: Uint8Array, rowOff: number, upOff: number, rowBytes: number, bpp: number, y: number,
  f: number, scratch: Uint8Array,
): void {
  for (let i = 0; i < rowBytes; i++) {
    const v = data[rowOff + i];
    const left = i >= bpp ? data[rowOff + i - bpp] : 0;
    const up = y > 0 ? data[upOff + i] : 0;
    const upLeft = y > 0 && i >= bpp ? data[upOff + i - bpp] : 0;
    let d: number;
    switch (f) {
      case 0: d = v; break;
      case 1: d = v - left; break;
      case 2: d = v - up; break;
      case 3: d = v - ((left + up) >> 1); break;
      default: d = v - paeth(left, up, upLeft); break;
    }
    scratch[i] = d & 0xff;
  }
}

function filterAdaptive(data: Uint8Array, width: number, height: number, bpp: number, mode: 'msad' | 'entropy' | 'minent'): Buffer {
  return filterAdaptiveMulti(data, width, height, bpp)[mode === 'msad' ? 0 : mode === 'entropy' ? 1 : 2];
}

// Builds the msad, entropy and minent adaptive streams in one pass: per row each of the
// five filters is computed once and scored all three ways.
function filterAdaptiveMulti(data: Uint8Array, width: number, height: number, bpp: number): [Buffer, Buffer, Buffer] {
  const rowBytes = width * bpp;
  const outs = [Buffer.alloc(height * (rowBytes + 1)), Buffer.alloc(height * (rowBytes + 1)), Buffer.alloc(height * (rowBytes + 1))];
  const scratch = new Uint8Array(rowBytes);
  const bests = [new Uint8Array(rowBytes), new Uint8Array(rowBytes), new Uint8Array(rowBytes)];
  const hist = new Int32Array(256);
  const logN = Math.log2(rowBytes);
  for (let y = 0; y < height; y++) {
    const rowOff = y * rowBytes;
    const upOff = rowOff - rowBytes;
    const bestFilters = [0, 0, 0];
    const bestScores = [Infinity, Infinity, Infinity];
    for (let f = 0; f <= 4; f++) {
      filterRowInto(data, rowOff, upOff, rowBytes, bpp, y, f, scratch);
      let msad = 0;
      hist.fill(0);
      for (let i = 0; i < rowBytes; i++) {
        const byte = scratch[i];
        msad += byte < 128 ? byte : 256 - byte;
        hist[byte]++;
      }
      let ent = 0;
      let minent = 0;
      for (let i = 0; i < 256; i++) {
        if (hist[i] > 0) {
          const cLog = hist[i] * Math.log2(hist[i]);
          ent += cLog; // minimising sum c*log2(c) perversely wins on flat/transparent spans (LZ77 matches)
          minent += hist[i] * logN - cLog; // the true histogram cost estimate, minimised
        }
      }
      const scores = [msad, ent, minent];
      for (let m = 0; m < 3; m++) {
        if (scores[m] < bestScores[m]) {
          bestScores[m] = scores[m];
          bestFilters[m] = f;
          bests[m].set(scratch); // scratch still holds filter f's row here
        }
      }
    }
    for (let m = 0; m < 3; m++) {
      const outOff = y * (rowBytes + 1);
      outs[m][outOff] = bestFilters[m];
      outs[m].set(bests[m], outOff + 1);
    }
  }
  return [outs[0], outs[1], outs[2]];
}

function filterFixed(data: Uint8Array, width: number, height: number, bpp: number, f: number): Buffer {
  const rowBytes = width * bpp;
  const out = Buffer.alloc(height * (rowBytes + 1));
  const scratch = new Uint8Array(rowBytes);
  for (let y = 0; y < height; y++) {
    filterRowInto(data, y * rowBytes, (y - 1) * rowBytes, rowBytes, bpp, y, f, scratch);
    const outOff = y * (rowBytes + 1);
    out[outOff] = f;
    out.set(scratch, outOff + 1);
  }
  return out;
}

// ---------- PNG writing ----------
function chunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  out.set(data, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}

function ihdr(width: number, height: number, colorType: number): Buffer {
  const d = Buffer.alloc(13);
  d.writeUInt32BE(width, 0);
  d.writeUInt32BE(height, 4);
  d[8] = 8; // bit depth
  d[9] = colorType;
  return chunk('IHDR', d);
}

function encodePng(
  width: number,
  height: number,
  colorType: number,
  rows: Uint8Array,
  bpp: number,
  palette: Uint8Array | null,
  trns: Uint8Array | null,
): Buffer {
  // Race six filtered streams: stage 1 deflates each once (level 9, memLevel 9, default
  // strategy); stage 2 races the best stream across the remaining parameter sets
  // (Z_FILTERED, and memLevel 8, which occasionally beats 9). Smallest IDAT wins.
  const [msadS, entropyS, minentS] = filterAdaptiveMulti(rows, width, height, bpp);
  const streams: Buffer[] = [
    msadS,
    entropyS,
    minentS,
    filterFixed(rows, width, height, bpp, 1),
    filterFixed(rows, width, height, bpp, 2),
    filterFixed(rows, width, height, bpp, 4),
  ];
  const uniq: Buffer[] = [];
  for (const s of streams) if (!uniq.some((u) => u.equals(s))) uniq.push(s);
  let bestIdat: Buffer | null = null;
  const stage1: { stream: Buffer; size: number }[] = [];
  for (const stream of uniq) {
    const idat = deflateSync(stream, { level: 9, memLevel: 9, strategy: 0 });
    stage1.push({ stream, size: idat.length });
    if (!bestIdat || idat.length < bestIdat.length) bestIdat = idat;
  }
  stage1.sort((a, b) => a.size - b.size);
  for (const { stream } of stage1.slice(0, 1)) {
    for (const opts of [
      { level: 9, memLevel: 9, strategy: 1 },
      { level: 9, memLevel: 8, strategy: 0 },
      { level: 9, memLevel: 8, strategy: 1 },
    ]) {
      const idat = deflateSync(stream, opts);
      if (idat.length < bestIdat!.length) bestIdat = idat;
    }
  }
  const parts: Buffer[] = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr(width, height, colorType)];
  if (palette) parts.push(chunk('PLTE', palette));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', bestIdat!), chunk('IEND', new Uint8Array(0)));
  return Buffer.concat(parts);
}

// ---------- Representation choice ----------
function squeeze(image: DecodedImage): Buffer {
  const { width, height, rgba } = image;
  const npix = width * height;
  const counts = new Map<number, number>();
  let allGrey = true;
  let allOpaque = true;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const a = rgba[i + 3];
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) allOpaque = false;
    const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const candidates: Buffer[] = [];

  if (counts.size <= 256) {
    // Two palette orders are raced: most-frequent-first, and packed-RGBA value order
    // (which keeps gradients smooth, so Sub/Up filters stay effective on them).
    const byFreq = [...counts.entries()].sort((x, y) => y[1] - x[1]).map(([k]) => k);
    const byValue = [...counts.keys()].sort((x, y) => x - y);
    const orders = byFreq.every((k, i) => k === byValue[i]) ? [byFreq] : [byFreq, byValue];
    for (const order of orders) {
      const palette = new Uint8Array(order.length * 3);
      const alphas = new Uint8Array(order.length);
      const indexOf = new Map<number, number>();
      order.forEach((key, idx) => {
        palette[idx * 3] = key >>> 24;
        palette[idx * 3 + 1] = (key >>> 16) & 0xff;
        palette[idx * 3 + 2] = (key >>> 8) & 0xff;
        alphas[idx] = key & 0xff;
        indexOf.set(key, idx);
      });
      let trnsLen = alphas.length;
      while (trnsLen > 0 && alphas[trnsLen - 1] === 255) trnsLen--;
      const rows = new Uint8Array(npix);
      for (let p = 0, i = 0; p < npix; p++, i += 4) {
        const key = ((rgba[i] << 24) | (rgba[i + 1] << 16) | (rgba[i + 2] << 8) | rgba[i + 3]) >>> 0;
        rows[p] = indexOf.get(key)!;
      }
      candidates.push(encodePng(width, height, 3, rows, 1, palette, trnsLen > 0 ? alphas.subarray(0, trnsLen) : null));
    }
  }

  if (allGrey) {
    if (allOpaque) {
      const rows = new Uint8Array(npix);
      for (let p = 0, i = 0; p < npix; p++, i += 4) rows[p] = rgba[i];
      candidates.push(encodePng(width, height, 0, rows, 1, null, null));
    } else {
      const rows = new Uint8Array(npix * 2);
      for (let p = 0, i = 0, j = 0; p < npix; p++, i += 4, j += 2) {
        rows[j] = rgba[i];
        rows[j + 1] = rgba[i + 3];
      }
      candidates.push(encodePng(width, height, 4, rows, 2, null, null));
    }
  }

  if (candidates.length === 0) {
    if (allOpaque) {
      const rows = new Uint8Array(npix * 3);
      for (let p = 0, i = 0, j = 0; p < npix; p++, i += 4, j += 3) {
        rows[j] = rgba[i]; rows[j + 1] = rgba[i + 1]; rows[j + 2] = rgba[i + 2];
      }
      candidates.push(encodePng(width, height, 2, rows, 3, null, null));
    } else {
      candidates.push(encodePng(width, height, 6, rgba, 4, null, null));
    }
  }

  let best = candidates[0];
  for (const c of candidates) if (c.length < best.length) best = c;
  return best;
}

// ---------- Main ----------
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeeze(image));
}
