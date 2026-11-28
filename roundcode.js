/**
 * Round Code — Dependency-free circular 2D barcode encoder and decoder.
 * Works in modern browsers and Node.js 24+ as an ES module.
 */

// ============================================================================
// Constants & Geometry (all radii normalized to outer locator outer radius R)
// ============================================================================

const FORMAT_VERSION = 1;

// Normalized radial bands (relative to outer edge of outer locator ring = 1.0)
const R_BULL_INNER_DISK = 0.055; // [0.000, 0.055] black disk
const R_BULL_WHITE_RING = 0.090; // [0.055, 0.090] white ring
const R_BULL_BLACK_RING = 0.125; // [0.090, 0.125] black ring
const R_BULL_OUTER_GAP  = 0.145; // [0.125, 0.145] white gap
const R_SYNC_OUT        = 0.185; // [0.145, 0.185] sync ring (B/W, 63 cells)
const R_HEADER_OUT      = 0.225; // [0.185, 0.225] header ring (B/W, 96 cells)
const R_CALIB_OUT       = 0.265; // [0.225, 0.265] calibration ring (4/8 colors only, 32 cells)
const R_DATA_OUT        = 0.940; // [R_in,  0.940] data rings
const R_OUTER_GAP_OUT   = 0.960; // [0.940, 0.960] white gap
const R_OUTER_RING_OUT  = 1.000; // [0.960, 1.000] thick black outer locator ring

const SYNC_CELLS   = 63; // 6-bit maximal-length LFSR sequence
const HEADER_CELLS = 96; // 12 bytes = RS(12, 5)
const CALIB_CELLS  = 32; // 8x repeat for 4 colors, 4x repeat for 8 colors

const QUIET_ZONE_FRAC = 0.455; // R = floor(size * 0.455) -> ~4.5% white quiet zone per side

// Fixed XOR masks
const HEADER_MASK = new Uint8Array([
  0xa5, 0x3c, 0x96, 0x5a, 0xc3, 0x69, 0xd2, 0x4b, 0xb4, 0x2d, 0xe1, 0x78,
]);

// Palettes (RGB triplets)
const PALETTES = {
  2: [
    [0, 0, 0],       // 0: Black
    [255, 255, 255], // 1: White
  ],
  4: [
    [0, 0, 0],       // 0: Black (Y=0)
    [255, 0, 0],     // 1: Red   (Y=76)
    [0, 255, 255],   // 2: Cyan  (Y=179)
    [255, 255, 255], // 3: White (Y=255)
  ],
  8: [
    [0, 0, 0],       // 0: Black
    [0, 0, 255],     // 1: Blue
    [0, 255, 0],     // 2: Green
    [0, 255, 255],   // 3: Cyan
    [255, 0, 0],     // 4: Red
    [255, 0, 255],   // 5: Magenta
    [255, 255, 0],   // 6: Yellow
    [255, 255, 255], // 7: White
  ],
};

function colorModeFromColors(colors) {
  if (colors === 2) return 0;
  if (colors === 4) return 1;
  if (colors === 8) return 2;
  throw new Error(`Unsupported colors=${colors}; expected 2, 4, or 8`);
}

function colorsFromColorMode(mode) {
  if (mode === 0) return 2;
  if (mode === 1) return 4;
  if (mode === 2) return 8;
  throw new Error(`Invalid colorMode=${mode}`);
}

// ============================================================================
// Sync Sequence (63-bit m-sequence, primitive poly x^6 + x + 1)
// ============================================================================

const SYNC_BITS = (() => {
  const bits = new Uint8Array(SYNC_CELLS);
  let state = 0b100001;
  for (let i = 0; i < SYNC_CELLS; i++) {
    bits[i] = state & 1;
    const fb = ((state >> 0) ^ (state >> 1)) & 1;
    state = (state >> 1) | (fb << 5);
  }
  return bits;
})();

// ============================================================================
// CRC8 (for header) & CRC32 (for payload integrity)
// ============================================================================

function crc8(bytes) {
  let crc = 0x55;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let b = 0; b < 8; b++) {
      crc = (crc & 0x80) ? (((crc << 1) ^ 0x07) & 0xff) : ((crc << 1) & 0xff);
    }
  }
  return crc;
}

const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// ============================================================================
// GF(256) Arithmetic & Reed-Solomon Codec (primitive polynomial 0x11d)
// ============================================================================

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function gfDiv(a, b) {
  if (b === 0) throw new Error('GF division by zero');
  if (a === 0) return 0;
  return GF_EXP[GF_LOG[a] + 255 - GF_LOG[b]];
}

const RS_GEN_CACHE = new Map();

function rsGeneratorPoly(nsym) {
  let g = RS_GEN_CACHE.get(nsym);
  if (g) return g;
  g = new Uint8Array([1]);
  for (let i = 0; i < nsym; i++) {
    const next = new Uint8Array(g.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < g.length; j++) {
      next[j] ^= g[j];
      next[j + 1] ^= gfMul(g[j], root);
    }
    g = next;
  }
  RS_GEN_CACHE.set(nsym, g);
  return g;
}

function rsEncodeBlock(msg, nsym) {
  const k = msg.length;
  if (k + nsym > 255) throw new Error(`RS block too large: ${k + nsym}`);
  const gen = rsGeneratorPoly(nsym);
  const out = new Uint8Array(k + nsym);
  out.set(msg, 0);
  for (let i = 0; i < k; i++) {
    const coef = out[i];
    if (coef !== 0) {
      for (let j = 1; j <= nsym; j++) {
        out[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  out.set(msg, 0);
  return out;
}

function rsSyndromes(codeword, nsym) {
  const synd = new Uint8Array(nsym);
  let hasError = false;
  const n = codeword.length;
  for (let i = 0; i < nsym; i++) {
    const x = GF_EXP[i];
    let y = 0;
    for (let p = 0; p < n; p++) {
      y = gfMul(y, x) ^ codeword[p];
    }
    synd[i] = y;
    if (y !== 0) hasError = true;
  }
  return { synd, hasError };
}

function rsDecodeBlock(received, nsym) {
  const n = received.length;
  const k = n - nsym;
  if (k <= 0 || n > 255) throw new Error(`Invalid RS block params n=${n}, nsym=${nsym}`);

  const { synd, hasError } = rsSyndromes(received, nsym);
  if (!hasError) {
    return { data: received.slice(0, k), corrected: 0 };
  }

  // Berlekamp-Massey algorithm (lowest degree first: C[0] = 1)
  let C = new Uint8Array([1]);
  let B = new Uint8Array([1]);
  let L = 0;
  let m = 1;
  let b = 1;

  for (let idx = 0; idx < nsym; idx++) {
    let d = synd[idx];
    for (let i = 1; i <= L; i++) {
      d ^= gfMul(C[i], synd[idx - i]);
    }
    if (d === 0) {
      m++;
    } else {
      const T = C.slice();
      const coef = gfDiv(d, b);
      const needed = B.length + m;
      if (C.length < needed) {
        const grown = new Uint8Array(needed);
        grown.set(C);
        C = grown;
      }
      for (let i = 0; i < B.length; i++) {
        C[i + m] ^= gfMul(coef, B[i]);
      }
      if (2 * L <= idx) {
        L = idx + 1 - L;
        B = T;
        b = d;
        m = 1;
      } else {
        m++;
      }
    }
  }

  // Actual degree of error locator polynomial
  let deg = C.length - 1;
  while (deg > 0 && C[deg] === 0) deg--;
  if (deg === 0 || deg > (nsym >> 1)) {
    throw new Error(`RS uncorrectable (locator degree ${deg} > ${nsym >> 1})`);
  }

  // Chien search: find positions pos where Lambda(alpha^{-(n-1-pos)}) = 0
  const errPos = [];
  const errX = [];
  const errXInv = [];
  for (let pos = 0; pos < n; pos++) {
    const pow = n - 1 - pos;
    const xInv = GF_EXP[(255 - pow) % 255];
    let val = C[0];
    let xPow = xInv;
    for (let i = 1; i <= deg; i++) {
      val ^= gfMul(C[i], xPow);
      xPow = gfMul(xPow, xInv);
    }
    if (val === 0) {
      errPos.push(pos);
      errX.push(GF_EXP[pow]);
      errXInv.push(xInv);
    }
  }

  if (errPos.length !== deg) {
    throw new Error(`RS uncorrectable (found ${errPos.length} roots for deg ${deg})`);
  }

  // Error evaluator Omega(x) = S(x) * Lambda(x) mod x^nsym
  const omega = new Uint8Array(nsym);
  for (let j = 0; j < nsym; j++) {
    let sum = 0;
    const lim = Math.min(j, deg);
    for (let i = 0; i <= lim; i++) {
      sum ^= gfMul(C[i], synd[j - i]);
    }
    omega[j] = sum;
  }

  // Forney algorithm (FCR = 0): e_j = X_j * Omega(X_j^-1) / Lambda'(X_j^-1)
  const corrected = received.slice();
  for (let j = 0; j < errPos.length; j++) {
    const xInv = errXInv[j];
    const xVal = errX[j];

    let num = 0;
    let p = 1;
    for (let i = 0; i < nsym; i++) {
      num ^= gfMul(omega[i], p);
      p = gfMul(p, xInv);
    }

    // Formal derivative Lambda'(x) = sum_{i odd} C[i] * x^{i-1}
    let den = 0;
    const xInv2 = gfMul(xInv, xInv);
    p = 1;
    for (let i = 1; i <= deg; i += 2) {
      den ^= gfMul(C[i], p);
      p = gfMul(p, xInv2);
    }
    if (den === 0) {
      throw new Error('RS Forney zero denominator');
    }
    const mag = gfMul(xVal, gfDiv(num, den));
    corrected[errPos[j]] ^= mag;
  }

  // Re-verify syndromes
  const check = rsSyndromes(corrected, nsym);
  if (check.hasError) {
    throw new Error('RS post-correction syndrome verification failed');
  }

  return { data: corrected.slice(0, k), corrected: errPos.length };
}

// ============================================================================
// Deterministic PRNG (xorshift32) for Whitening & Chunk Spreading
// ============================================================================

function makePrng(seed) {
  let s = (seed >>> 0) || 0x12345678;
  return () => {
    s ^= (s << 13) >>> 0;
    s ^= s >>> 17;
    s ^= (s << 5) >>> 0;
    return s >>> 0;
  };
}

function whitenBytes(bytes) {
  const out = new Uint8Array(bytes.length);
  const next = makePrng(0x524f554e); // "ROUN"
  for (let i = 0; i < bytes.length; i++) {
    out[i] = bytes[i] ^ (next() & 0xff);
  }
  return out;
}

function makeChunkPermutation(numChunks) {
  const perm = new Int32Array(numChunks);
  for (let i = 0; i < numChunks; i++) perm[i] = i;
  const next = makePrng((0xc0de1234 ^ (numChunks * 2654435761)) >>> 0);
  for (let i = numChunks - 1; i > 0; i--) {
    const j = next() % (i + 1);
    const tmp = perm[i];
    perm[i] = perm[j];
    perm[j] = tmp;
  }
  return perm;
}

// ============================================================================
// Ring Layout & Block Geometry (100% scale-invariant given K, colors, eccPct)
// ============================================================================

function computeLayoutFromK(K, colors, eccPct) {
  const bitsPerCell = colors === 2 ? 1 : colors === 4 ? 2 : 3;
  const rIn = colors === 2 ? R_HEADER_OUT : R_CALIB_OUT;
  const rOut = R_DATA_OUT;
  const dr = (rOut - rIn) / K;

  const rings = [];
  let totalCells = 0;
  for (let k = 0; k < K; k++) {
    const rInner = rIn + k * dr;
    const rOuter = rIn + (k + 1) * dr;
    const rMid = rIn + (k + 0.5) * dr;
    const nCells = Math.max(8, Math.floor((2 * Math.PI * rMid) / dr));
    rings.push({ k, rInner, rOuter, rMid, nCells, cellOffset: totalCells });
    totalCells += nCells;
  }

  // Group contiguous cells into byte-aligned chunks so a local smudge hits minimal RS bytes:
  // 2-color: 1 byte = 8 cells; 4-color: 1 byte = 4 cells; 8-color: 3 bytes = 8 cells.
  const chunkCells = colors === 4 ? 4 : 8;
  const chunkBytes = colors === 8 ? 3 : 1;
  const numChunks = Math.floor(totalCells / chunkCells);
  const totalRawBytes = numChunks * chunkBytes;

  // Split totalRawBytes into balanced RS blocks of <= 255 bytes
  const numBlocks = Math.max(1, Math.ceil(totalRawBytes / 255));
  const blocks = [];
  let totalDataBytes = 0;
  const baseLen = Math.floor(totalRawBytes / numBlocks);
  const extra = totalRawBytes % numBlocks;

  for (let b = 0; b < numBlocks; b++) {
    const n = baseLen + (b < extra ? 1 : 0);
    // Even parity count for optimal RS error-correcting efficiency
    let nsym = 2 * Math.round(((n * eccPct) / 100) / 2);
    nsym = Math.max(2, Math.min(n - 2, nsym));
    const kBytes = n - nsym;
    blocks.push({ n, k: kBytes, nsym });
    totalDataBytes += kBytes;
  }

  const maxPayloadBytes = Math.max(0, totalDataBytes - 4); // 4 bytes reserved for CRC32

  return {
    K,
    colors,
    bitsPerCell,
    eccPct,
    rIn,
    rOut,
    dr,
    rings,
    totalCells,
    chunkCells,
    chunkBytes,
    numChunks,
    totalRawBytes,
    numBlocks,
    blocks,
    totalDataBytes,
    maxPayloadBytes,
  };
}

function normalizeEncodeOpts(opts = {}) {
  const size = Math.round(opts.size ?? 1024);
  const module = Number(opts.module ?? 8);
  const colors = opts.colors ?? 2;
  const ecc = opts.ecc ?? 0.25;

  if (!Number.isFinite(size) || size < 128) {
    throw new Error(`Invalid size=${size}; must be >= 128`);
  }
  if (!Number.isFinite(module) || module < 2) {
    throw new Error(`Invalid module=${module}; must be >= 2`);
  }
  colorModeFromColors(colors); // validates 2 | 4 | 8
  if (!Number.isFinite(ecc) || ecc <= 0 || ecc > 0.6) {
    throw new Error(`Invalid ecc=${ecc}; must be in (0, 0.6]`);
  }

  const R = Math.floor(size * QUIET_ZONE_FRAC);
  const rIn = colors === 2 ? R_HEADER_OUT : R_CALIB_OUT;
  const dataBandPx = (R_DATA_OUT - rIn) * R;
  const K = Math.max(1, Math.min(127, Math.floor(dataBandPx / module)));
  const eccPct = Math.max(4, Math.min(60, Math.round(ecc * 100)));

  return { size, module, colors, ecc, eccPct, R, K };
}

/**
 * Return maximum payload capacity in bytes for given encoding options.
 */
export function capacity(opts = {}) {
  const { colors, eccPct, K } = normalizeEncodeOpts(opts);
  const layout = computeLayoutFromK(K, colors, eccPct);
  return layout.maxPayloadBytes;
}

/**
 * Optional helper returning full layout metrics for given options.
 */
export function layoutInfo(opts = {}) {
  const norm = normalizeEncodeOpts(opts);
  const layout = computeLayoutFromK(norm.K, norm.colors, norm.eccPct);
  return {
    size: norm.size,
    moduleRequested: norm.module,
    moduleActual: layout.dr * norm.R,
    radiusPx: norm.R,
    colors: norm.colors,
    eccPct: norm.eccPct,
    rings: layout.K,
    totalCells: layout.totalCells,
    totalRawBytes: layout.totalRawBytes,
    rsBlocks: layout.numBlocks,
    maxPayloadBytes: layout.maxPayloadBytes,
  };
}

// ============================================================================
// Header Encode / Decode (96 bits = 12 bytes = RS(12, 5))
// ============================================================================

function encodeHeaderBits({ colors, K, eccPct, payloadLen }) {
  const colorMode = colorModeFromColors(colors);
  if (K < 1 || K > 127) throw new Error(`K out of range: ${K}`);
  if (eccPct < 1 || eccPct > 63) throw new Error(`eccPct out of range: ${eccPct}`);
  if (payloadLen < 0 || payloadLen > 32767) {
    throw new Error(`payloadLen out of range: ${payloadLen}`);
  }

  const u32 =
    (((FORMAT_VERSION & 3) << 30) |
      ((colorMode & 3) << 28) |
      ((K & 0x7f) << 21) |
      ((eccPct & 0x3f) << 15) |
      (payloadLen & 0x7fff)) >>>
    0;

  const payload5 = new Uint8Array(5);
  payload5[0] = (u32 >>> 24) & 0xff;
  payload5[1] = (u32 >>> 16) & 0xff;
  payload5[2] = (u32 >>> 8) & 0xff;
  payload5[3] = u32 & 0xff;
  payload5[4] = crc8(payload5.subarray(0, 4));

  const encoded12 = rsEncodeBlock(payload5, 7);
  const bits = new Uint8Array(HEADER_CELLS);
  for (let b = 0; b < 12; b++) {
    const masked = encoded12[b] ^ HEADER_MASK[b];
    for (let bit = 0; bit < 8; bit++) {
      bits[b * 8 + bit] = (masked >> (7 - bit)) & 1;
    }
  }
  return bits;
}

function decodeHeaderBits(bits) {
  if (bits.length !== HEADER_CELLS) throw new Error('Invalid header bit length');
  const raw12 = new Uint8Array(12);
  for (let b = 0; b < 12; b++) {
    let val = 0;
    for (let bit = 0; bit < 8; bit++) {
      val = (val << 1) | (bits[b * 8 + bit] ? 1 : 0);
    }
    raw12[b] = val ^ HEADER_MASK[b];
  }

  const { data: payload5, corrected } = rsDecodeBlock(raw12, 7);
  const expectedCrc = crc8(payload5.subarray(0, 4));
  if (payload5[4] !== expectedCrc) {
    throw new Error('Header CRC8 mismatch');
  }

  const u32 =
    ((payload5[0] << 24) |
      (payload5[1] << 16) |
      (payload5[2] << 8) |
      payload5[3]) >>>
    0;

  const version = (u32 >>> 30) & 3;
  const colorMode = (u32 >>> 28) & 3;
  const K = (u32 >>> 21) & 0x7f;
  const eccPct = (u32 >>> 15) & 0x3f;
  const payloadLen = u32 & 0x7fff;

  if (version !== FORMAT_VERSION) throw new Error(`Unsupported header version ${version}`);
  const colors = colorsFromColorMode(colorMode);
  if (K < 1 || K > 127) throw new Error(`Invalid header K=${K}`);
  if (eccPct < 2 || eccPct > 60) throw new Error(`Invalid header eccPct=${eccPct}`);

  const layout = computeLayoutFromK(K, colors, eccPct);
  if (payloadLen > layout.maxPayloadBytes) {
    throw new Error(`Header payloadLen ${payloadLen} > max ${layout.maxPayloadBytes}`);
  }

  // Re-encode canonical bits so caller can use them for fine angular refinement
  const canonicalBits = encodeHeaderBits({ colors, K, eccPct, payloadLen });
  return { version, colors, K, eccPct, payloadLen, layout, headerCorrected: corrected, canonicalBits };
}

// ============================================================================
// Chunk Packing / Unpacking (bytes <-> cell indices)
// ============================================================================

function packBytesToCells(rawBytes, layout) {
  const { colors, totalCells, chunkCells, chunkBytes, numChunks } = layout;
  const perm = makeChunkPermutation(numChunks);
  const cells = new Uint8Array(totalCells);

  // Fill any trailing unused cells (< 8 cells) with deterministic alternating pattern
  for (let i = numChunks * chunkCells; i < totalCells; i++) {
    cells[i] = i % colors;
  }

  for (let c = 0; c < numChunks; c++) {
    const destSlot = perm[c];
    const cellBase = destSlot * chunkCells;
    const byteBase = c * chunkBytes;

    if (colors === 2) {
      const byte = rawBytes[byteBase];
      for (let b = 0; b < 8; b++) {
        cells[cellBase + b] = (byte >> (7 - b)) & 1;
      }
    } else if (colors === 4) {
      const byte = rawBytes[byteBase];
      cells[cellBase + 0] = (byte >> 6) & 3;
      cells[cellBase + 1] = (byte >> 4) & 3;
      cells[cellBase + 2] = (byte >> 2) & 3;
      cells[cellBase + 3] = byte & 3;
    } else {
      // 8 colors: 3 bytes (24 bits) -> 8 cells (3 bits each)
      const v24 =
        (rawBytes[byteBase] << 16) |
        (rawBytes[byteBase + 1] << 8) |
        rawBytes[byteBase + 2];
      for (let s = 0; s < 8; s++) {
        cells[cellBase + s] = (v24 >>> (21 - s * 3)) & 7;
      }
    }
  }

  return cells;
}

function unpackCellsToBytes(cells, layout) {
  const { colors, chunkCells, chunkBytes, numChunks, totalRawBytes } = layout;
  const perm = makeChunkPermutation(numChunks);
  const rawBytes = new Uint8Array(totalRawBytes);

  for (let c = 0; c < numChunks; c++) {
    const srcSlot = perm[c];
    const cellBase = srcSlot * chunkCells;
    const byteBase = c * chunkBytes;

    if (colors === 2) {
      let byte = 0;
      for (let b = 0; b < 8; b++) {
        byte = (byte << 1) | (cells[cellBase + b] & 1);
      }
      rawBytes[byteBase] = byte;
    } else if (colors === 4) {
      rawBytes[byteBase] =
        ((cells[cellBase + 0] & 3) << 6) |
        ((cells[cellBase + 1] & 3) << 4) |
        ((cells[cellBase + 2] & 3) << 2) |
        (cells[cellBase + 3] & 3);
    } else {
      let v24 = 0;
      for (let s = 0; s < 8; s++) {
        v24 = (v24 << 3) | (cells[cellBase + s] & 7);
      }
      rawBytes[byteBase] = (v24 >>> 16) & 0xff;
      rawBytes[byteBase + 1] = (v24 >>> 8) & 0xff;
      rawBytes[byteBase + 2] = v24 & 0xff;
    }
  }

  return rawBytes;
}

// ============================================================================
// ENCODER
// ============================================================================

/**
 * Encode bytes into a Round Code RGBA image.
 * @param {Uint8Array} bytes
 * @param {{size?: number, module?: number, colors?: 2|4|8, ecc?: number}} opts
 * @returns {{width: number, height: number, data: Uint8ClampedArray, info: object}}
 */
export function encode(bytes, opts = {}) {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError('encode() expects bytes to be a Uint8Array');
  }

  const { size, module, colors, eccPct, R, K } = normalizeEncodeOpts(opts);
  const layout = computeLayoutFromK(K, colors, eccPct);

  if (bytes.length > layout.maxPayloadBytes) {
    throw new Error(
      `Payload too large: ${bytes.length} bytes exceeds capacity of ${layout.maxPayloadBytes} bytes ` +
      `(size=${size}, module=${module}, colors=${colors}, ecc=${eccPct}%)`
    );
  }

  // 1. Build message stream: payload || CRC32(payload) || padding
  const stream = new Uint8Array(layout.totalDataBytes);
  stream.set(bytes, 0);
  const checksum = crc32(bytes);
  const crcOff = bytes.length;
  stream[crcOff] = (checksum >>> 24) & 0xff;
  stream[crcOff + 1] = (checksum >>> 16) & 0xff;
  stream[crcOff + 2] = (checksum >>> 8) & 0xff;
  stream[crcOff + 3] = checksum & 0xff;

  // Deterministic padding beyond payload+CRC
  const padPrng = makePrng(0x50414431 ^ bytes.length);
  for (let i = crcOff + 4; i < stream.length; i++) {
    stream[i] = padPrng() & 0xff;
  }

  // 2. Split into RS blocks and encode each block
  const encodedBlocks = [];
  let streamPos = 0;
  for (let b = 0; b < layout.numBlocks; b++) {
    const blk = layout.blocks[b];
    const msgSlice = stream.subarray(streamPos, streamPos + blk.k);
    streamPos += blk.k;
    encodedBlocks.push(rsEncodeBlock(msgSlice, blk.nsym));
  }

  // 3. Interleave bytes across blocks
  const interleaved = new Uint8Array(layout.totalRawBytes);
  const maxBlockLen = layout.blocks[0].n;
  let outPos = 0;
  for (let i = 0; i < maxBlockLen; i++) {
    for (let b = 0; b < layout.numBlocks; b++) {
      if (i < encodedBlocks[b].length) {
        interleaved[outPos++] = encodedBlocks[b][i];
      }
    }
  }

  // 4. Whiten (XOR mask) and spread chunks across rings
  const whitened = whitenBytes(interleaved);
  const cells = packBytesToCells(whitened, layout);

  // 5. Encode header bits
  const headerBits = encodeHeaderBits({
    colors,
    K,
    eccPct,
    payloadLen: bytes.length,
  });

  // 6. Render RGBA pixel buffer
  const data = new Uint8ClampedArray(size * size * 4);
  const palette = PALETTES[colors];
  const cx = size * 0.5;
  const cy = size * 0.5;
  const invR = 1 / R;
  const twoPi = 2 * Math.PI;
  const invTwoPi = 1 / twoPi;
  const rIn = layout.rIn;
  const invDr = 1 / layout.dr;
  const rings = layout.rings;

  for (let py = 0; py < size; py++) {
    const dy = py + 0.5 - cy;
    const dy2 = dy * dy;
    let pOff = py * size * 4;

    for (let px = 0; px < size; px++, pOff += 4) {
      const dx = px + 0.5 - cx;
      const rNorm = Math.sqrt(dx * dx + dy2) * invR;

      let cr = 255;
      let cg = 255;
      let cb = 255;

      if (rNorm >= R_OUTER_RING_OUT) {
        // White quiet zone
      } else if (rNorm >= R_OUTER_GAP_OUT) {
        // Thick black outer locator ring
        cr = cg = cb = 0;
      } else if (rNorm >= R_DATA_OUT) {
        // White gap inside outer ring
      } else if (rNorm < R_BULL_INNER_DISK) {
        // Bullseye center black disk
        cr = cg = cb = 0;
      } else if (rNorm < R_BULL_WHITE_RING) {
        // Bullseye white ring
      } else if (rNorm < R_BULL_BLACK_RING) {
        // Bullseye black ring
        cr = cg = cb = 0;
      } else if (rNorm < R_BULL_OUTER_GAP) {
        // White gap outside bullseye
      } else {
        let theta = Math.atan2(dy, dx);
        if (theta < 0) theta += twoPi;
        const tFrac = theta * invTwoPi; // in [0, 1)

        if (rNorm < R_SYNC_OUT) {
          const idx = Math.min(SYNC_CELLS - 1, Math.floor(tFrac * SYNC_CELLS));
          const v = SYNC_BITS[idx] ? 255 : 0;
          cr = cg = cb = v;
        } else if (rNorm < R_HEADER_OUT) {
          const idx = Math.min(HEADER_CELLS - 1, Math.floor(tFrac * HEADER_CELLS));
          const v = headerBits[idx] ? 255 : 0;
          cr = cg = cb = v;
        } else if (colors > 2 && rNorm < R_CALIB_OUT) {
          const idx = Math.min(CALIB_CELLS - 1, Math.floor(tFrac * CALIB_CELLS));
          const rgb = palette[idx % colors];
          cr = rgb[0];
          cg = rgb[1];
          cb = rgb[2];
        } else {
          // Data ring
          const k = Math.min(K - 1, Math.floor((rNorm - rIn) * invDr));
          const ring = rings[k];
          const j = Math.min(ring.nCells - 1, Math.floor(tFrac * ring.nCells));
          const rgb = palette[cells[ring.cellOffset + j]];
          cr = rgb[0];
          cg = rgb[1];
          cb = rgb[2];
        }
      }

      data[pOff] = cr;
      data[pOff + 1] = cg;
      data[pOff + 2] = cb;
      data[pOff + 3] = 255;
    }
  }

  return {
    width: size,
    height: size,
    data,
    info: {
      version: FORMAT_VERSION,
      size,
      radiusPx: R,
      moduleRequested: module,
      moduleActual: layout.dr * R,
      colors,
      rings: K,
      eccPct,
      payloadBytes: bytes.length,
      maxPayloadBytes: layout.maxPayloadBytes,
      totalCells: layout.totalCells,
      rsBlocks: layout.numBlocks,
      crc32: checksum,
    },
  };
}

// ============================================================================
// DECODER HELPERS — Image Processing, Geometry, Ellipse & Projective Fitting
// ============================================================================

function toGrayscale(data, width, height) {
  const n = width * height;
  const gray = new Float32Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    gray[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
  }
  return gray;
}

function downsampleGray(gray, width, height, ds) {
  if (ds <= 1) return { img: gray, w: width, h: height, ds: 1 };
  const w = Math.floor(width / ds);
  const h = Math.floor(height / ds);
  const img = new Float32Array(w * h);
  const invArea = 1 / (ds * ds);
  for (let y = 0; y < h; y++) {
    const sy0 = y * ds;
    for (let x = 0; x < w; x++) {
      const sx0 = x * ds;
      let sum = 0;
      for (let dy = 0; dy < ds; dy++) {
        let row = (sy0 + dy) * width + sx0;
        for (let dx = 0; dx < ds; dx++) {
          sum += gray[row + dx];
        }
      }
      img[y * w + x] = sum * invArea;
    }
  }
  return { img, w, h, ds };
}

function otsuThreshold(gray) {
  const hist = new Int32Array(256);
  const n = gray.length;
  for (let i = 0; i < n; i++) {
    let v = Math.round(gray[i]);
    if (v < 0) v = 0;
    else if (v > 255) v = 255;
    hist[v]++;
  }

  let sumAll = 0;
  for (let t = 0; t < 256; t++) sumAll += t * hist[t];

  let sumB = 0;
  let wB = 0;
  let maxVar = -1;
  let bestT = 128;

  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = n - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sumAll - sumB) / wF;
    const diff = mB - mF;
    const between = wB * wF * diff * diff;
    if (between > maxVar) {
      maxVar = between;
      bestT = t;
    }
  }
  return bestT;
}

function makeGlobalDarkMask(img, thresh) {
  const n = img.length;
  const mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (img[i] < thresh) mask[i] = 1;
  }
  return mask;
}

function makeAdaptiveDarkMask(img, w, h, halfWin, bias) {
  const stride = w + 1;
  const integral = new Float64Array(stride * (h + 1));
  for (let y = 0; y < h; y++) {
    let rowSum = 0;
    const srcRow = y * w;
    const curRow = (y + 1) * stride;
    const prevRow = y * stride;
    for (let x = 0; x < w; x++) {
      rowSum += img[srcRow + x];
      integral[curRow + x + 1] = integral[prevRow + x + 1] + rowSum;
    }
  }

  const mask = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - halfWin);
    const y1 = Math.min(h - 1, y + halfWin);
    const r0 = y0 * stride;
    const r1 = (y1 + 1) * stride;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - halfWin);
      const x1 = Math.min(w - 1, x + halfWin);
      const sum =
        integral[r1 + x1 + 1] -
        integral[r0 + x1 + 1] -
        integral[r1 + x0] +
        integral[r0 + x0];
      const count = (x1 - x0 + 1) * (y1 - y0 + 1);
      if (img[row + x] < sum / count - bias) {
        mask[row + x] = 1;
      }
    }
  }
  return mask;
}

function findRingCandidates(mask, w, h, ds) {
  const visited = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  const minDim = Math.min(w, h);
  const minBox = Math.max(36, Math.floor(minDim * 0.16));
  const candidates = [];

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const start = y * w + x;
      if (!mask[start] || visited[start]) continue;

      let head = 0;
      let tail = 0;
      queue[tail++] = start;
      visited[start] = 1;

      let minX = x, maxX = x, minY = y, maxY = y;
      let count = 0;

      while (head < tail) {
        const idx = queue[head++];
        count++;
        const cy = Math.floor(idx / w);
        const cx = idx - cy * w;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;

        // 8-connected neighbors
        const yMin = cy > 0 ? cy - 1 : 0;
        const yMax = cy < h - 1 ? cy + 1 : h - 1;
        const xMin = cx > 0 ? cx - 1 : 0;
        const xMax = cx < w - 1 ? cx + 1 : w - 1;
        for (let ny = yMin; ny <= yMax; ny++) {
          const nRow = ny * w;
          for (let nx = xMin; nx <= xMax; nx++) {
            const ni = nRow + nx;
            if (mask[ni] && !visited[ni]) {
              visited[ni] = 1;
              queue[tail++] = ni;
            }
          }
        }
      }

      const bw = maxX - minX + 1;
      const bh = maxY - minY + 1;
      if (bw < minBox || bh < minBox) continue;

      const aspect = Math.min(bw, bh) / Math.max(bw, bh);
      if (aspect < 0.50) continue;

      const ellipseArea = Math.PI * 0.25 * bw * bh;
      const fillRatio = count / ellipseArea;
      // Theoretical outer ring fill ratio is 1 - 0.96^2 = 0.0784
      if (fillRatio < 0.02 || fillRatio > 0.34) continue;

      // Score: prefer fillRatio near 0.085 and larger rings
      const fillPenalty = Math.abs(fillRatio - 0.085);
      const score = (bw + bh) / (1 + fillPenalty * 14);
      candidates.push({
        cx: ((minX + maxX + 1) * 0.5) * ds,
        cy: ((minY + maxY + 1) * 0.5) * ds,
        rx: ((bw) * 0.5) * ds,
        ry: ((bh) * 0.5) * ds,
        fillRatio,
        score,
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates.slice(0, 6);
}

function sampleGrayBilinear(gray, width, height, x, y) {
  if (x < 0 || y < 0 || x >= width - 1 || y >= height - 1) {
    const cx = Math.max(0, Math.min(width - 1, Math.round(x)));
    const cy = Math.max(0, Math.min(height - 1, Math.round(y)));
    return gray[cy * width + cx];
  }
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const row0 = y0 * width + x0;
  const row1 = row0 + width;
  const v00 = gray[row0];
  const v10 = gray[row0 + 1];
  const v01 = gray[row1];
  const v11 = gray[row1 + 1];
  const top = v00 + (v10 - v00) * fx;
  const bot = v01 + (v11 - v01) * fx;
  return top + (bot - top) * fy;
}

function sampleRgbBilinear(data, width, height, x, y, out) {
  if (x < 0 || y < 0 || x >= width - 1 || y >= height - 1) {
    const cx = Math.max(0, Math.min(width - 1, Math.round(x)));
    const cy = Math.max(0, Math.min(height - 1, Math.round(y)));
    const p = (cy * width + cx) * 4;
    out[0] = data[p];
    out[1] = data[p + 1];
    out[2] = data[p + 2];
    return;
  }
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const w00 = (1 - fx) * (1 - fy);
  const w10 = fx * (1 - fy);
  const w01 = (1 - fx) * fy;
  const w11 = fx * fy;
  const p00 = (y0 * width + x0) * 4;
  const p10 = p00 + 4;
  const p01 = p00 + width * 4;
  const p11 = p01 + 4;
  out[0] = data[p00] * w00 + data[p10] * w10 + data[p01] * w01 + data[p11] * w11;
  out[1] = data[p00 + 1] * w00 + data[p10 + 1] * w10 + data[p01 + 1] * w01 + data[p11 + 1] * w11;
  out[2] = data[p00 + 2] * w00 + data[p10 + 2] * w10 + data[p01 + 2] * w01 + data[p11 + 2] * w11;
}

// Solve n x n linear system A x = b via Gaussian elimination with partial pivoting
function solveLinearSystem(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    let maxVal = Math.abs(M[col][col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(M[r][col]);
      if (v > maxVal) {
        maxVal = v;
        pivot = r;
      }
    }
    if (maxVal < 1e-12) return null;
    if (pivot !== col) {
      const tmp = M[col];
      M[col] = M[pivot];
      M[pivot] = tmp;
    }
    const diag = M[col][col];
    for (let c = col; c <= n; c++) M[col][c] /= diag;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      for (let c = col; c <= n; c++) M[r][c] -= factor * M[col][c];
    }
  }
  return M.map((row) => row[n]);
}

/**
 * Fit an ellipse to 2D points spanning ~360 degrees around the interior.
 * Returns { ex, ey, a, b, phi } or null.
 */
function fitEllipse(pts) {
  const n = pts.length;
  if (n < 10) return null;

  // Normalize points for numerical stability
  let mx = 0, my = 0;
  for (let i = 0; i < n; i++) {
    mx += pts[i][0];
    my += pts[i][1];
  }
  mx /= n;
  my /= n;

  let scale = 0;
  for (let i = 0; i < n; i++) {
    scale += Math.hypot(pts[i][0] - mx, pts[i][1] - my);
  }
  scale = (scale / n) || 1;
  const invScale = 1 / scale;

  // Fit A*X^2 + B*X*Y + C*Y^2 + D*X + E*Y = 1
  const AtA = Array.from({ length: 5 }, () => new Array(5).fill(0));
  const Atb = new Array(5).fill(0);

  for (let i = 0; i < n; i++) {
    const X = (pts[i][0] - mx) * invScale;
    const Y = (pts[i][1] - my) * invScale;
    const row = [X * X, X * Y, Y * Y, X, Y];
    for (let r = 0; r < 5; r++) {
      Atb[r] += row[r];
      for (let c = r; c < 5; c++) {
        AtA[r][c] += row[r] * row[c];
      }
    }
  }
  for (let r = 0; r < 5; r++) {
    for (let c = 0; c < r; c++) AtA[r][c] = AtA[c][r];
  }

  const sol = solveLinearSystem(AtA, Atb);
  if (!sol) return null;

  const [A, B, C, D, E] = sol;
  const F = -1;

  // Must be an ellipse: 4*A*C - B^2 > 0
  const disc = 4 * A * C - B * B;
  if (disc <= 1e-9) return null;

  // Center in normalized coordinates
  const cxN = (B * E - 2 * C * D) / disc;
  const cyN = (B * D - 2 * A * E) / disc;

  // Value of conic at center: F_c = A*cx^2 + B*cx*cy + C*cy^2 + D*cx + E*cy + F
  const Fc = A * cxN * cxN + B * cxN * cyN + C * cyN * cyN + D * cxN + E * cyN + F;
  // Equation around center: A*u^2 + B*u*v + C*v^2 = -Fc
  const rhs = -Fc;
  if (rhs <= 1e-9) return null;

  // Eigenvalues of [[A, B/2], [B/2, C]]
  const trace = A + C;
  const diff = A - C;
  const root = Math.hypot(diff, B);
  const lam1 = 0.5 * (trace + root);
  const lam2 = 0.5 * (trace - root);
  if (lam1 <= 1e-9 || lam2 <= 1e-9) return null;

  // Angle of eigenvector for lam1
  const phi1 = 0.5 * Math.atan2(B, A - C);
  const r1 = Math.sqrt(rhs / lam1) * scale;
  const r2 = Math.sqrt(rhs / lam2) * scale;

  // Ensure a >= b and phi is angle of semi-major axis a
  let a, b, phi;
  if (r1 >= r2) {
    a = r1;
    b = r2;
    phi = phi1;
  } else {
    a = r2;
    b = r1;
    phi = phi1 + Math.PI * 0.5;
  }

  return {
    ex: mx + cxN * scale,
    ey: my + cyN * scale,
    a,
    b,
    phi,
  };
}

function sampleOuterEdgePoints(gray, width, height, cx, cy, a, b, phi) {
  const N_RAYS = 240;
  const cosPhi = Math.cos(phi);
  const sinPhi = Math.sin(phi);
  const pts = [];

  for (let m = 0; m < N_RAYS; m++) {
    const alpha = (m * 2 * Math.PI) / N_RAYS;
    const dx = Math.cos(alpha);
    const dy = Math.sin(alpha);

    // Predicted radius of ellipse along ray direction (dx, dy)
    const lx = dx * cosPhi + dy * sinPhi;
    const ly = -dx * sinPhi + dy * cosPhi;
    const rPred = 1 / Math.hypot(lx / a, ly / b);

    const rStart = Math.max(4, 0.82 * rPred);
    const rEndMax = 1.12 * rPred;
    const step = 0.5;
    const maxSteps = Math.floor((rEndMax - rStart) / step);
    if (maxSteps < 10) continue;

    // Sample profile along ray, clamping cleanly to image bounds instead of discarding the ray
    const vals = new Float32Array(maxSteps + 1);
    let nSteps = -1;
    for (let s = 0; s <= maxSteps; s++) {
      const r = rStart + s * step;
      const sx = cx + r * dx;
      const sy = cy + r * dy;
      if (sx < 1 || sy < 1 || sx > width - 2 || sy > height - 2) {
        break;
      }
      vals[s] = sampleGrayBilinear(gray, width, height, sx, sy);
      nSteps = s;
    }
    if (nSteps < 10) continue;
    const rReached = rStart + nSteps * step;
    if (rReached < 1.01 * rPred) continue;

    // Walk OUTSIDE-IN from rReached down toward rStart to locate the outermost dark band
    // (the thick black outer locator ring, immediately inside the white quiet zone).
    let outerBright = -1;
    let sEnter = -1;
    for (let s = nSteps; s >= 2; s--) {
      const v = vals[s];
      if (v > outerBright) outerBright = v;
      if (outerBright > 40 && v < outerBright - 35) {
        sEnter = s;
        break;
      }
    }
    if (sEnter < 0) continue;

    // Continue inward through this outermost dark band to find its minimum trough and inner exit
    let bestS = sEnter;
    let minVal = vals[sEnter];
    let sExit = -1;
    const maxBandSteps = Math.ceil((0.095 * rPred) / step);
    const sSearchMin = Math.max(0, sEnter - maxBandSteps);
    for (let s = sEnter; s >= sSearchMin; s--) {
      const v = vals[s];
      if (v < minVal) {
        minVal = v;
        bestS = s;
      } else if (v > minVal + 0.45 * (outerBright - minVal)) {
        sExit = s;
        break;
      }
    }
    if (sExit < 0) continue;

    const bandWidth = (sEnter - sExit) * step;
    if (bandWidth < 0.014 * rPred || bandWidth > 0.09 * rPred) continue;

    // Local quiet-zone bright reference just outside the outer edge
    const sOutHi = Math.min(nSteps, sEnter + Math.max(4, Math.ceil((0.05 * rPred) / step)));
    let maxOut = -1;
    for (let s = sEnter; s <= sOutHi; s++) {
      if (vals[s] > maxOut) maxOut = vals[s];
    }

    // Inner white gap bright reference just inside sExit
    const sInLo = Math.max(0, sExit - Math.max(3, Math.ceil((0.03 * rPred) / step)));
    let maxIn = -1;
    for (let s = sInLo; s <= sExit; s++) {
      if (vals[s] > maxIn) maxIn = vals[s];
    }

    if (maxOut - minVal < 20 || maxIn - minVal < 15) continue;

    // Sub-pixel outer edge crossing at midpoint between minVal and maxOut
    const midOut = 0.5 * (minVal + maxOut);
    let rEdge = -1;
    for (let s = bestS; s < sOutHi; s++) {
      if (vals[s] < midOut && vals[s + 1] >= midOut) {
        const frac = (midOut - vals[s]) / Math.max(1e-6, vals[s + 1] - vals[s]);
        rEdge = rStart + (s + frac) * step;
        break;
      }
    }
    if (rEdge < 0) continue;

    pts.push([cx + rEdge * dx, cy + rEdge * dy]);
  }

  return pts;
}

function refineOuterEllipse(gray, width, height, cand) {
  // Pass 1: cast rays from initial bounding-box estimate
  let pts = sampleOuterEdgePoints(gray, width, height, cand.cx, cand.cy, cand.rx, cand.ry, 0);
  if (pts.length < 100) return null;

  let ell = fitEllipse(pts);
  if (!ell) return null;

  // Iterative trimming + re-casting
  for (let iter = 0; iter < 2; iter++) {
    const cosPhi = Math.cos(ell.phi);
    const sinPhi = Math.sin(ell.phi);
    const residuals = pts.map(([px, py]) => {
      const dx = px - ell.ex;
      const dy = py - ell.ey;
      const u = (dx * cosPhi + dy * sinPhi) / ell.a;
      const v = (-dx * sinPhi + dy * cosPhi) / ell.b;
      return Math.abs(Math.hypot(u, v) - 1);
    });
    const sorted = [...residuals].sort((a, b) => a - b);
    const mad = sorted[Math.floor(sorted.length * 0.5)];
    const tol = Math.max(0.012, mad * 3.0);
    const inliers = pts.filter((_, i) => residuals[i] <= tol);
    if (inliers.length < 80) return null;

    ell = fitEllipse(inliers);
    if (!ell) return null;

    if (iter === 0) {
      // Re-sample rays using the improved center and tilted ellipse axes
      const pts2 = sampleOuterEdgePoints(
        gray, width, height, ell.ex, ell.ey, ell.a, ell.b, ell.phi
      );
      if (pts2.length >= 100) pts = pts2;
    }
  }

  if (ell.b / ell.a < 0.45 || ell.a < 30) return null;
  return ell;
}

/**
 * Locate the center bullseye disk in normalized outer-ellipse coordinates (u0, v0),
 * build the exact Beltrami-Klein projective homography, and verify the bullseye rings.
 */
function locateBullseyeAndBuildMapper(gray, width, height, ell) {
  const { ex, ey, a, b, phi } = ell;
  const cosPhi = Math.cos(phi);
  const sinPhi = Math.sin(phi);

  const ellipseToImg = (u, v) => [
    ex + u * a * cosPhi - v * b * sinPhi,
    ey + u * a * sinPhi + v * b * cosPhi,
  ];

  // Sample 81x81 grid over normalized ellipse [-0.22, +0.22]^2
  const G = 81;
  const HALF = 0.22;
  const step = (2 * HALF) / (G - 1);
  const patch = new Float32Array(G * G);
  const sorted = new Float32Array(G * G);

  for (let gy = 0; gy < G; gy++) {
    const v = -HALF + gy * step;
    for (let gx = 0; gx < G; gx++) {
      const u = -HALF + gx * step;
      const [ix, iy] = ellipseToImg(u, v);
      const val = sampleGrayBilinear(gray, width, height, ix, iy);
      patch[gy * G + gx] = val;
      sorted[gy * G + gx] = val;
    }
  }
  sorted.sort();
  const p10 = sorted[Math.floor(sorted.length * 0.10)];
  const p90 = sorted[Math.floor(sorted.length * 0.90)];
  if (p90 - p10 < 20) return null;
  const thresh = 0.5 * (p10 + p90);

  // Connected components on dark pixels inside patch to find inner bullseye disk (r=0.055)
  const expectedRadiusG = R_BULL_INNER_DISK / step; // ~10.0 grid cells
  const expectedAreaG = Math.PI * expectedRadiusG * expectedRadiusG; // ~314
  const visited = new Uint8Array(G * G);
  const queue = new Int32Array(G * G);

  let bestDisk = null;
  let bestScore = Infinity;

  for (let gy = 1; gy < G - 1; gy++) {
    for (let gx = 1; gx < G - 1; gx++) {
      const start = gy * G + gx;
      if (patch[start] >= thresh || visited[start]) continue;

      let head = 0, tail = 0;
      queue[tail++] = start;
      visited[start] = 1;
      let count = 0;
      let minX = gx, maxX = gx, minY = gy, maxY = gy;
      let touchesBorder = false;
      let wSum = 0, wuSum = 0, wvSum = 0;

      while (head < tail) {
        const idx = queue[head++];
        const cy = Math.floor(idx / G);
        const cx = idx - cy * G;
        count++;
        if (cx === 0 || cy === 0 || cx === G - 1 || cy === G - 1) touchesBorder = true;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;

        const w = Math.max(1, thresh - patch[idx]);
        wSum += w;
        wuSum += w * (-HALF + cx * step);
        wvSum += w * (-HALF + cy * step);

        const nb = [idx - 1, idx + 1, idx - G, idx + G];
        for (let ni of nb) {
          if (ni >= 0 && ni < G * G && patch[ni] < thresh && !visited[ni]) {
            visited[ni] = 1;
            queue[tail++] = ni;
          }
        }
      }

      if (touchesBorder) continue;
      if (count < expectedAreaG * 0.25 || count > expectedAreaG * 2.5) continue;
      const bw = maxX - minX + 1;
      const bh = maxY - minY + 1;
      if (Math.min(bw, bh) / Math.max(bw, bh) < 0.6) continue;

      const u0 = wuSum / wSum;
      const v0 = wvSum / wSum;
      const dist = Math.hypot(u0, v0);
      if (dist > 0.18) continue;

      // Prefer disks close to expected area and near center
      const areaErr = Math.abs(count - expectedAreaG) / expectedAreaG;
      const score = dist + 0.15 * areaErr;
      if (score < bestScore) {
        bestScore = score;
        bestDisk = { u0, v0 };
      }
    }
  }

  if (!bestDisk) return null;

  const { u0, v0 } = bestDisk;
  const d = Math.hypot(u0, v0);
  const useKlein = d > 1e-4;
  const ux = useKlein ? u0 / d : 1;
  const uy = useKlein ? v0 / d : 0;
  const s = useKlein ? Math.sqrt(Math.max(1e-6, 1 - d * d)) : 1;
  const baseAngle = useKlein ? Math.atan2(uy, ux) : 0;

  // Map canonical polar (rNorm, angle) -> image (x, y) via Beltrami-Klein + ellipse affine
  const polarToImg = (rNorm, angle) => {
    const X = rNorm * Math.cos(angle);
    const Y = rNorm * Math.sin(angle);
    let u, v;
    if (useKlein) {
      const denom = 1 + d * X;
      const uP = (X + d) / denom;
      const vP = (s * Y) / denom;
      u = uP * ux - vP * uy;
      v = uP * uy + vP * ux;
    } else {
      u = X;
      v = Y;
    }
    return [
      ex + u * a * cosPhi - v * b * sinPhi,
      ey + u * a * sinPhi + v * b * cosPhi,
    ];
  };

  // Verify bullseye radial profile (black disk -> white ring -> black ring -> white gap)
  const sampleRingMean = (rNorm) => {
    let sum = 0;
    const N = 36;
    for (let i = 0; i < N; i++) {
      const [ix, iy] = polarToImg(rNorm, (i * 2 * Math.PI) / N);
      sum += sampleGrayBilinear(gray, width, height, ix, iy);
    }
    return sum / N;
  };

  const mDisk = sampleRingMean(0.025);
  const mWhite1 = sampleRingMean(0.0725);
  const mBlack2 = sampleRingMean(0.1075);
  const mWhite2 = sampleRingMean(0.135);

  if (
    mWhite1 - mDisk < 15 ||
    mWhite1 - mBlack2 < 15 ||
    mWhite2 - mBlack2 < 15 ||
    mWhite2 - mDisk < 15
  ) {
    return null;
  }

  const [bx, by] = ellipseToImg(u0, v0);
  return {
    polarToImg,
    bullseyeCenter: { x: bx, y: by },
    u0,
    v0,
    perspectiveD: d,
    baseAngle,
    blackRef: 0.5 * (mDisk + mBlack2),
    whiteRef: 0.5 * (mWhite1 + mWhite2),
  };
}

function medianOfArray(arr) {
  const s = arr.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length & 1 ? s[m] : 0.5 * (s[m - 1] + s[m]);
}

function median9(a) {
  // Small in-place insertion sort on 9-element typed/normal array
  for (let i = 1; i < 9; i++) {
    const v = a[i];
    let j = i - 1;
    while (j >= 0 && a[j] > v) {
      a[j + 1] = a[j];
      j--;
    }
    a[j + 1] = v;
  }
  return a[4];
}

// ============================================================================
// Sync Ring Rotation Recovery
// ============================================================================

function findSyncRotation(gray, width, height, polarToImg) {
  const OVERSAMPLE = 8;
  const M = SYNC_CELLS * OVERSAMPLE; // 504 samples
  const twoPi = 2 * Math.PI;
  const samples = new Float64Array(M);

  // Sample 3 concentric radii inside SYNC band [0.145, 0.185] and average
  const syncRadii = [0.156, 0.165, 0.174];
  let mean = 0;
  for (let s = 0; s < M; s++) {
    const ang = ((s + 0.5) * twoPi) / M;
    let v = 0;
    for (let r of syncRadii) {
      const [ix, iy] = polarToImg(r, ang);
      v += sampleGrayBilinear(gray, width, height, ix, iy);
    }
    v /= syncRadii.length;
    samples[s] = v;
    mean += v;
  }
  mean /= M;

  // Zero-mean normalized sample vector
  let normS = 0;
  for (let s = 0; s < M; s++) {
    samples[s] -= mean;
    normS += samples[s] * samples[s];
  }
  if (normS < 1e-3) return null;

  // Reference template (+1 for white bit=1, -1 for black bit=0)
  const ref = new Float64Array(M);
  let refMean = 0;
  for (let s = 0; s < M; s++) {
    ref[s] = SYNC_BITS[Math.floor(s / OVERSAMPLE)] ? 1 : -1;
    refMean += ref[s];
  }
  refMean /= M;
  let normR = 0;
  for (let s = 0; s < M; s++) {
    ref[s] -= refMean;
    normR += ref[s] * ref[s];
  }

  // Circular cross-correlation
  const corr = new Float64Array(M);
  let bestShift = 0;
  let bestVal = -Infinity;
  for (let shift = 0; shift < M; shift++) {
    let dot = 0;
    for (let s = 0; s < M; s++) {
      let idx = s + shift;
      if (idx >= M) idx -= M;
      dot += samples[idx] * ref[s];
    }
    corr[shift] = dot;
    if (dot > bestVal) {
      bestVal = dot;
      bestShift = shift;
    }
  }

  const normCorr = bestVal / Math.sqrt(normS * normR);
  if (normCorr < 0.30) return null;

  // Parabolic sub-sample peak interpolation
  const prev = corr[(bestShift + M - 1) % M];
  const curr = corr[bestShift];
  const next = corr[(bestShift + 1) % M];
  const denom = prev - 2 * curr + next;
  let delta = 0;
  if (Math.abs(denom) > 1e-9) {
    delta = Math.max(-0.5, Math.min(0.5, 0.5 * (prev - next) / denom));
  }

  let theta = ((bestShift + delta) * twoPi) / M;

  // Fine continuous refinement around theta (+- 0.8 degrees in 0.04 degree steps)
  const deg = Math.PI / 180;
  let bestFineTheta = theta;
  let bestFineScore = -Infinity;
  for (let step = -20; step <= 20; step++) {
    const t = theta + step * 0.04 * deg;
    let score = 0;
    for (let c = 0; c < SYNC_CELLS; c++) {
      const sign = SYNC_BITS[c] ? 1 : -1;
      // Sample 3 angular points per cell (inner 60%) for sharp edge lock
      for (let sub of [-0.25, 0, 0.25]) {
        const ang = t + ((c + 0.5 + sub) * twoPi) / SYNC_CELLS;
        const [ix, iy] = polarToImg(0.165, ang);
        score += sign * (sampleGrayBilinear(gray, width, height, ix, iy) - mean);
      }
    }
    if (score > bestFineScore) {
      bestFineScore = score;
      bestFineTheta = t;
    }
  }

  // Estimate black/white luminance references directly from SYNC ring
  const blacks = [];
  const whites = [];
  for (let c = 0; c < SYNC_CELLS; c++) {
    const ang = bestFineTheta + ((c + 0.5) * twoPi) / SYNC_CELLS;
    const [ix, iy] = polarToImg(0.165, ang);
    const v = sampleGrayBilinear(gray, width, height, ix, iy);
    if (SYNC_BITS[c]) whites.push(v);
    else blacks.push(v);
  }

  return {
    theta: bestFineTheta,
    syncCorr: normCorr,
    syncBlack: medianOfArray(blacks),
    syncWhite: medianOfArray(whites),
  };
}

// ============================================================================
// Header Ring Sampling & Decoding + Angle Micro-Refinement
// ============================================================================

function sampleAndDecodeHeader(gray, width, height, polarToImg, syncInfo) {
  const twoPi = 2 * Math.PI;
  const deg = Math.PI / 180;
  const rMid = 0.205;
  const rOffsets = [-0.008, 0, 0.008];
  const cellAng = twoPi / HEADER_CELLS;
  const aOffsets = [-0.18 * cellAng, 0, 0.18 * cellAng];
  const patchBuf = new Float64Array(9);

  // Try exact theta first, then tiny nudges if header RS fails
  const angleNudges = [0, 0.25 * deg, -0.25 * deg, 0.5 * deg, -0.5 * deg];
  const baseThresh = 0.5 * (syncInfo.syncBlack + syncInfo.syncWhite);
  const threshShifts = [0, -10, 10, -20, 20];

  for (const dAng of angleNudges) {
    const theta = syncInfo.theta + dAng;
    const vals = new Float64Array(HEADER_CELLS);
    for (let i = 0; i < HEADER_CELLS; i++) {
      const a0 = theta + (i + 0.5) * cellAng;
      let k = 0;
      for (const dr of rOffsets) {
        for (const da of aOffsets) {
          const [ix, iy] = polarToImg(rMid + dr, a0 + da);
          patchBuf[k++] = sampleGrayBilinear(gray, width, height, ix, iy);
        }
      }
      vals[i] = median9(patchBuf);
    }

    // Also compute local header midpoint threshold
    const sorted = Float64Array.from(vals).sort();
    const localMid = 0.5 * (sorted[Math.floor(HEADER_CELLS * 0.2)] + sorted[Math.floor(HEADER_CELLS * 0.8)]);

    const thresholds = [localMid, baseThresh, ...threshShifts.map((s) => localMid + s)];
    for (const th of thresholds) {
      const bits = new Uint8Array(HEADER_CELLS);
      for (let i = 0; i < HEADER_CELLS; i++) bits[i] = vals[i] >= th ? 1 : 0;
      try {
        const hdr = decodeHeaderBits(bits);
        // Refine theta using the known canonical 96 header bits (wider radius -> sharper angle!)
        let bestT = theta;
        let bestScore = -Infinity;
        for (let step = -16; step <= 16; step++) {
          const t = theta + step * 0.03 * deg;
          let score = 0;
          for (let i = 0; i < HEADER_CELLS; i++) {
            const sign = hdr.canonicalBits[i] ? 1 : -1;
            const ang = t + (i + 0.5) * cellAng;
            const [ix, iy] = polarToImg(rMid, ang);
            score += sign * (sampleGrayBilinear(gray, width, height, ix, iy) - localMid);
          }
          if (score > bestScore) {
            bestScore = score;
            bestT = t;
          }
        }
        return { ...hdr, theta: bestT, bwThresh: localMid };
      } catch {
        // try next threshold / angle nudge
      }
    }
  }
  return null;
}

// ============================================================================
// Calibration Ring Sampling (for 4 and 8 colors)
// ============================================================================

function sampleCalibrationCentroids(data, width, height, polarToImg, theta, colors) {
  const twoPi = 2 * Math.PI;
  const rMid = 0.245;
  const cellAng = twoPi / CALIB_CELLS;
  const rOffsets = [-0.010, -0.005, 0, 0.005, 0.010];
  const aOffsets = [-0.20 * cellAng, -0.10 * cellAng, 0, 0.10 * cellAng, 0.20 * cellAng];

  const perColorR = Array.from({ length: colors }, () => []);
  const perColorG = Array.from({ length: colors }, () => []);
  const perColorB = Array.from({ length: colors }, () => []);
  const rgbTmp = [0, 0, 0];

  for (let i = 0; i < CALIB_CELLS; i++) {
    const c = i % colors;
    const a0 = theta + (i + 0.5) * cellAng;
    const rs = [];
    const gs = [];
    const bs = [];
    for (const dr of rOffsets) {
      for (const da of aOffsets) {
        const [ix, iy] = polarToImg(rMid + dr, a0 + da);
        sampleRgbBilinear(data, width, height, ix, iy, rgbTmp);
        rs.push(rgbTmp[0]);
        gs.push(rgbTmp[1]);
        bs.push(rgbTmp[2]);
      }
    }
    perColorR[c].push(medianOfArray(rs));
    perColorG[c].push(medianOfArray(gs));
    perColorB[c].push(medianOfArray(bs));
  }

  const centroids = [];
  for (let c = 0; c < colors; c++) {
    centroids.push([
      medianOfArray(perColorR[c]),
      medianOfArray(perColorG[c]),
      medianOfArray(perColorB[c]),
    ]);
  }
  return centroids;
}

// ============================================================================
// Data Ring Sampling (Per-Ring Phase Lock + 3x3 Polar Patch Median)
// ============================================================================

function sampleDataCells(data, gray, width, height, polarToImg, theta, layout) {
  const { colors, dr, rings, totalCells } = layout;
  const twoPi = 2 * Math.PI;
  const isColor = colors > 2;

  const sampledR = isColor ? new Float32Array(totalCells) : null;
  const sampledG = isColor ? new Float32Array(totalCells) : null;
  const sampledB = isColor ? new Float32Array(totalCells) : null;
  const sampledY = new Float32Array(totalCells);

  const rPatch = [-0.20 * dr, 0, 0.20 * dr];
  const bufR = new Float64Array(9);
  const bufG = new Float64Array(9);
  const bufB = new Float64Array(9);
  const bufY = new Float64Array(9);
  const rgbTmp = [0, 0, 0];

  // Track smooth angular drift across rings (helps under mild perspective/lens distortion)
  let runningDeltaRad = 0;

  for (let k = 0; k < rings.length; k++) {
    const ring = rings[k];
    const { rMid, nCells, cellOffset } = ring;
    const dAlpha = twoPi / nCells;

    // 1. Per-ring fine angular phase lock using cell-edge gradient phasor
    // Sample 4 sub-positions per cell: offsets 0.125, 0.375, 0.625, 0.875
    const M = nCells * 4;
    const sR = new Float32Array(M);
    const sG = isColor ? new Float32Array(M) : null;
    const sB = isColor ? new Float32Array(M) : null;

    const ringTheta = theta + runningDeltaRad;
    for (let s = 0; s < M; s++) {
      const ang = ringTheta + ((s + 0.5) * dAlpha) * 0.25;
      const [ix, iy] = polarToImg(rMid, ang);
      if (isColor) {
        sampleRgbBilinear(data, width, height, ix, iy, rgbTmp);
        sR[s] = rgbTmp[0];
        sG[s] = rgbTmp[1];
        sB[s] = rgbTmp[2];
      } else {
        sR[s] = sampleGrayBilinear(gray, width, height, ix, iy);
      }
    }

    // Gradients across phase 0.0 (boundary), 0.25, 0.50 (center), 0.75:
    // G[0]: between s=4j-1 (0.875) and s=4j (0.125) -> across boundary 0.0
    // G[1]: between s=4j   (0.125) and s=4j+1 (0.375) -> across 0.25
    // G[2]: between s=4j+1 (0.375) and s=4j+2 (0.625) -> across center 0.50
    // G[3]: between s=4j+2 (0.625) and s=4j+3 (0.875) -> across 0.75
    let g0 = 0, g1 = 0, g2 = 0, g3 = 0;
    for (let s = 0; s < M; s++) {
      const prev = s === 0 ? M - 1 : s - 1;
      let diff;
      if (isColor) {
        diff =
          Math.abs(sR[s] - sR[prev]) +
          Math.abs(sG[s] - sG[prev]) +
          Math.abs(sB[s] - sB[prev]);
      } else {
        diff = Math.abs(sR[s] - sR[prev]);
      }
      const m = s & 3;
      if (m === 0) g0 += diff;
      else if (m === 1) g1 += diff;
      else if (m === 2) g2 += diff;
      else g3 += diff;
    }

    const re = g0 - g2;
    const im = g1 - g3;
    const mag = Math.hypot(re, im);
    const totalG = g0 + g1 + g2 + g3 + 1e-6;
    let deltaCell = 0;
    if (mag / totalG > 0.04) {
      deltaCell = Math.atan2(im, re) / twoPi; // in [-0.5, 0.5]
      deltaCell = Math.max(-0.28, Math.min(0.28, deltaCell));
    }
    const finalTheta = ringTheta + deltaCell * dAlpha;
    // Gently fold part of the angular offset into running tracker so adjacent rings stay locked
    runningDeltaRad += deltaCell * dAlpha * 0.5;

    // 2. Sample 3x3 polar patch median around each cell center
    const aPatch = [-0.20 * dAlpha, 0, 0.20 * dAlpha];
    for (let j = 0; j < nCells; j++) {
      const aCenter = finalTheta + (j + 0.5) * dAlpha;
      let idx = 0;
      for (let ri = 0; ri < 3; ri++) {
        const rr = rMid + rPatch[ri];
        for (let ai = 0; ai < 3; ai++) {
          const [ix, iy] = polarToImg(rr, aCenter + aPatch[ai]);
          if (isColor) {
            sampleRgbBilinear(data, width, height, ix, iy, rgbTmp);
            bufR[idx] = rgbTmp[0];
            bufG[idx] = rgbTmp[1];
            bufB[idx] = rgbTmp[2];
            bufY[idx] = 0.299 * rgbTmp[0] + 0.587 * rgbTmp[1] + 0.114 * rgbTmp[2];
          } else {
            bufY[idx] = sampleGrayBilinear(gray, width, height, ix, iy);
          }
          idx++;
        }
      }

      const outIdx = cellOffset + j;
      sampledY[outIdx] = median9(bufY);
      if (isColor) {
        sampledR[outIdx] = median9(bufR);
        sampledG[outIdx] = median9(bufG);
        sampledB[outIdx] = median9(bufB);
      }
    }
  }

  return { sampledR, sampledG, sampledB, sampledY };
}

function classifyCells(samples, layout, centroids, bwThresh) {
  const { colors, rings, totalCells } = layout;
  const cells = new Uint8Array(totalCells);

  if (colors === 2) {
    const { sampledY } = samples;
    // Per-ring adaptive threshold (whitened data has ~50/50 black/white on every ring)
    for (let k = 0; k < rings.length; k++) {
      const { nCells, cellOffset } = rings[k];
      const slice = sampledY.subarray(cellOffset, cellOffset + nCells);
      const sorted = Float32Array.from(slice).sort();
      const lo = sorted[Math.floor(nCells * 0.20)];
      const hi = sorted[Math.floor(nCells * 0.80)];
      const th = (hi - lo > 18) ? 0.5 * (lo + hi) : bwThresh;
      for (let j = 0; j < nCells; j++) {
        cells[cellOffset + j] = slice[j] >= th ? 1 : 0;
      }
    }
    return cells;
  }

  // 4-color or 8-color nearest-centroid classification in RGB space
  const { sampledR, sampledG, sampledB } = samples;
  for (let i = 0; i < totalCells; i++) {
    const r = sampledR[i];
    const g = sampledG[i];
    const b = sampledB[i];
    let bestC = 0;
    let bestD = Infinity;
    for (let c = 0; c < colors; c++) {
      const dr = r - centroids[c][0];
      const dg = g - centroids[c][1];
      const db = b - centroids[c][2];
      const d2 = dr * dr + dg * dg + db * db;
      if (d2 < bestD) {
        bestD = d2;
        bestC = c;
      }
    }
    cells[i] = bestC;
  }
  return cells;
}

function refineCentroidsFromData(samples, cells, colors, initCentroids) {
  const { sampledR, sampledG, sampledB } = samples;
  const sumR = new Float64Array(colors);
  const sumG = new Float64Array(colors);
  const sumB = new Float64Array(colors);
  const cnt = new Int32Array(colors);

  for (let i = 0; i < cells.length; i++) {
    const c = cells[i];
    sumR[c] += sampledR[i];
    sumG[c] += sampledG[i];
    sumB[c] += sampledB[i];
    cnt[c]++;
  }

  return initCentroids.map((init, c) => {
    if (cnt[c] < 10) return init;
    // Anchor gently to calibration centroid so clusters can never swap
    return [
      0.85 * (sumR[c] / cnt[c]) + 0.15 * init[0],
      0.85 * (sumG[c] / cnt[c]) + 0.15 * init[1],
      0.85 * (sumB[c] / cnt[c]) + 0.15 * init[2],
    ];
  });
}

function decodeCellsPayload(cells, header) {
  const { layout, payloadLen } = header;

  // 1. Un-permute & unpack cells to whitened interleaved bytes
  const whitened = unpackCellsToBytes(cells, layout);

  // 2. Un-whiten
  const interleaved = whitenBytes(whitened);

  // 3. De-interleave into RS blocks
  const blocksRaw = layout.blocks.map((b) => new Uint8Array(b.n));
  const maxBlockLen = layout.blocks[0].n;
  let inPos = 0;
  for (let i = 0; i < maxBlockLen; i++) {
    for (let b = 0; b < layout.numBlocks; b++) {
      if (i < blocksRaw[b].length) {
        blocksRaw[b][i] = interleaved[inPos++];
      }
    }
  }

  // 4. RS decode each block
  const stream = new Uint8Array(layout.totalDataBytes);
  let streamPos = 0;
  let totalCorrected = 0;
  for (let b = 0; b < layout.numBlocks; b++) {
    const blk = layout.blocks[b];
    const { data: decodedBlock, corrected } = rsDecodeBlock(blocksRaw[b], blk.nsym);
    stream.set(decodedBlock, streamPos);
    streamPos += blk.k;
    totalCorrected += corrected;
  }

  // 5. Extract payload and verify CRC32
  const payload = stream.slice(0, payloadLen);
  const expectedCrc =
    ((stream[payloadLen] << 24) |
      (stream[payloadLen + 1] << 16) |
      (stream[payloadLen + 2] << 8) |
      stream[payloadLen + 3]) >>>
    0;
  const actualCrc = crc32(payload);
  if (actualCrc !== expectedCrc) {
    throw new Error(
      `CRC32 mismatch: expected 0x${expectedCrc.toString(16)}, got 0x${actualCrc.toString(16)}`
    );
  }

  return { payload, totalCorrected, crc32: actualCrc };
}

// ============================================================================
// DECODER ENTRY POINT
// ============================================================================

function tryDecodeCandidate(data, gray, width, height, cand) {
  const ell = refineOuterEllipse(gray, width, height, cand);
  if (!ell) return null;

  const bull = locateBullseyeAndBuildMapper(gray, width, height, ell);
  if (!bull) return null;

  const syncInfo = findSyncRotation(gray, width, height, bull.polarToImg);
  if (!syncInfo) return null;

  const header = sampleAndDecodeHeader(gray, width, height, bull.polarToImg, syncInfo);
  if (!header) return null;

  const { layout } = header;
  let centroids = null;
  if (layout.colors > 2) {
    centroids = sampleCalibrationCentroids(
      data, width, height, bull.polarToImg, header.theta, layout.colors
    );
  }

  const samples = sampleDataCells(
    data, gray, width, height, bull.polarToImg, header.theta, layout
  );

  // Pass 1: Direct classification using calibrated centroids / per-ring B/W threshold
  let cells = classifyCells(samples, layout, centroids, header.bwThresh);
  let result = null;
  let lastErr = null;

  try {
    result = decodeCellsPayload(cells, header);
  } catch (err) {
    lastErr = err;
    // Pass 2 (4/8 colors): Refine centroids on data samples (handles blur/desaturation)
    if (layout.colors > 2 && centroids) {
      let curCentroids = centroids;
      for (let iter = 0; iter < 3; iter++) {
        curCentroids = refineCentroidsFromData(samples, cells, layout.colors, curCentroids);
        cells = classifyCells(samples, layout, curCentroids, header.bwThresh);
        try {
          result = decodeCellsPayload(cells, header);
          centroids = curCentroids;
          break;
        } catch (err2) {
          lastErr = err2;
        }
      }
    }
  }

  if (!result) {
    return {
      partialError: lastErr ? lastErr.message : 'RS decode failed',
      header,
    };
  }

  const avgR = Math.sqrt(ell.a * ell.b);
  let rotDeg = (((header.theta + bull.baseAngle + ell.phi) * 180) / Math.PI) % 360;
  if (rotDeg < 0) rotDeg += 360;

  return {
    bytes: result.payload,
    info: {
      version: header.version,
      colors: layout.colors,
      rings: layout.K,
      eccPct: layout.eccPct,
      payloadBytes: result.payload.length,
      maxPayloadBytes: layout.maxPayloadBytes,
      totalCells: layout.totalCells,
      moduleEst: layout.dr * avgR,
      rsBlocks: layout.numBlocks,
      rsCorrected: result.totalCorrected,
      headerCorrected: header.headerCorrected,
      crc32: result.crc32,
      crcOk: true,
      center: bull.bullseyeCenter,
      ellipse: ell,
      rotationDeg: rotDeg,
      syncCorr: syncInfo.syncCorr,
      perspectiveOffset: bull.perspectiveD,
      centroids,
    },
  };
}

/**
 * Decode a Round Code from an RGBA image buffer.
 * @param {{width: number, height: number, data: Uint8ClampedArray|Uint8Array}} image
 * @returns {{bytes: Uint8Array, info: object}}
 */
export function decode(image) {
  if (!image || !image.data || !image.width || !image.height) {
    throw new TypeError('decode() expects { width, height, data }');
  }
  const { width, height, data } = image;
  const gray = toGrayscale(data, width, height);

  // Downsample for fast connected-component outer-ring discovery
  const ds = Math.max(1, Math.floor(Math.max(width, height) / 480));
  const { img: small, w: sw, h: sh } = downsampleGray(gray, width, height, ds);

  // Build candidate threshold strategies (Otsu first, then adaptive, then quantile fallbacks)
  const otsuT = otsuThreshold(small);
  const halfWin = Math.max(16, Math.floor(Math.min(sw, sh) / 10));

  const sortedSmall = Float32Array.from(small).sort();
  const q10 = sortedSmall[Math.floor(sortedSmall.length * 0.10)];
  const q90 = sortedSmall[Math.floor(sortedSmall.length * 0.90)];

  const maskFactories = [
    () => makeGlobalDarkMask(small, otsuT),
    () => makeAdaptiveDarkMask(small, sw, sh, halfWin, 14),
    () => makeGlobalDarkMask(small, q10 + 0.35 * (q90 - q10)),
    () => makeGlobalDarkMask(small, q10 + 0.55 * (q90 - q10)),
  ];

  // Track already-tried candidate centers to avoid redundant full-res work
  const triedCenters = [];
  let bestPartialError = null;

  for (const makeMask of maskFactories) {
    const mask = makeMask();
    const candidates = findRingCandidates(mask, sw, sh, ds);
    for (const cand of candidates) {
      const dup = triedCenters.some(
        (t) =>
          Math.hypot(t.cx - cand.cx, t.cy - cand.cy) < 12 &&
          Math.abs(t.rx - cand.rx) < 15 &&
          Math.abs(t.ry - cand.ry) < 15
      );
      if (dup) continue;
      triedCenters.push(cand);

      const res = tryDecodeCandidate(data, gray, width, height, cand);
      if (res && res.bytes) {
        return res;
      }
      if (res && res.partialError && !bestPartialError) {
        bestPartialError = res.partialError;
      }
    }
  }

  throw new Error(
    bestPartialError
      ? `Round Code located but data decode failed: ${bestPartialError}`
      : 'No valid Round Code found in image'
  );
}
