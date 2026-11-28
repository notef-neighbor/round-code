import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { PNG } from 'pngjs';
import { encode, decode, capacity } from '../roundcode.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const SAMPLES_DIR = path.join(ROOT, 'samples');
const PYTHON = path.join(ROOT, '.venv', 'bin', 'python');

function writePng(filePath, { width, height, data }) {
  const png = new PNG({ width, height });
  png.data = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  fs.writeFileSync(filePath, PNG.sync.write(png));
}

function readPng(filePath) {
  const buf = fs.readFileSync(filePath);
  const png = PNG.sync.read(buf);
  return {
    width: png.width,
    height: png.height,
    data: new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.byteLength),
  };
}

function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function makeReadableTextBytes(targetBytes, label) {
  const header =
    `=== Round Code Sample (${label}) ===\n` +
    `丸型2次元バーコード「Round Code」のサンプルデータです。\n` +
    `Concentric rings with GF(256) Reed-Solomon ECC, sync ring, calibration ring, and CRC32.\n\n`;
  const block =
    `Round Code encodes arbitrary binary or UTF-8 text into concentric rings around a center bullseye. ` +
    `同心円リング構造により、どの角度から撮影しても回転を自動検出し、色キャリブレーションとリード・ソロモン誤り訂正でデータを復元します。\n`;

  let text = header;
  let line = 1;
  while (Buffer.byteLength(text, 'utf8') < targetBytes) {
    const next = `[#${String(line++).padStart(3, '0')}] ${block}`;
    if (Buffer.byteLength(text + next, 'utf8') > targetBytes) break;
    text += next;
  }
  let bytes = new TextEncoder().encode(text);
  // Pad remaining few bytes with readable ASCII '.' if needed
  if (bytes.length < targetBytes) {
    const padded = new Uint8Array(targetBytes);
    padded.set(bytes, 0);
    padded.fill(0x2e, bytes.length); // '.'
    bytes = padded;
  }
  return bytes;
}

function main() {
  console.log('=== Round Code Test Suite ===\n');

  // 1. Overflow check
  const cap2 = capacity({ size: 1024, module: 8, colors: 2, ecc: 0.25 });
  let threw = false;
  try {
    encode(new Uint8Array(cap2 + 1), { size: 1024, module: 8, colors: 2, ecc: 0.25 });
  } catch {
    threw = true;
  }
  if (!threw) {
    throw new Error('Expected encode() to throw when payload exceeds capacity');
  }
  console.log(`[PASS] Overflow throws as expected (cap=${cap2} B for 1024px, m=8, 2c)\n`);

  // 2. Clean round trips: colors 2, 4, 8 x module 8 and 6 at near-max capacity
  console.log('--- Clean Round-Trip Tests (size=1024, ecc=0.25) ---');
  let cleanPassed = 0;
  let cleanTotal = 0;
  for (const mod of [8, 6]) {
    for (const colors of [2, 4, 8]) {
      cleanTotal++;
      const opts = { size: 1024, module: mod, colors, ecc: 0.25 };
      const cap = capacity(opts);
      const payloadLen = Math.max(1, cap - 5);
      const payload = new Uint8Array(crypto.randomBytes(payloadLen));

      const t0 = performance.now();
      const encoded = encode(payload, opts);
      const tEnc = performance.now() - t0;

      const t1 = performance.now();
      const decoded = decode(encoded);
      const tDec = performance.now() - t1;

      const ok = bytesEqual(payload, decoded.bytes) && decoded.info.crcOk;
      if (ok) cleanPassed++;
      console.log(
        `[${ok ? 'PASS' : 'FAIL'}] mod=${mod} colors=${colors} payload=${payloadLen}/${cap}B ` +
        `rings=${decoded.info.rings} rsCorr=${decoded.info.rsCorrected} ` +
        `enc=${tEnc.toFixed(0)}ms dec=${tDec.toFixed(0)}ms`
      );
      if (!ok) {
        throw new Error(`Clean round trip failed for mod=${mod}, colors=${colors}`);
      }
    }
  }
  console.log(`Clean round trips: ${cleanPassed}/${cleanTotal} passed.\n`);

  // 3. Write sample PNGs (1024px, module 8, near capacity with readable text)
  const sampleSpecs = [
    { tag: 'bw', colors: 2, filename: 'sample_bw.png' },
    { tag: '4c', colors: 4, filename: 'sample_4c.png' },
    { tag: '8c', colors: 8, filename: 'sample_8c.png' },
  ];

  const samplePayloads = new Map();
  console.log('--- Generating Sample PNGs (1024px, module=8, ecc=0.25) ---');
  for (const spec of sampleSpecs) {
    const opts = { size: 1024, module: 8, colors: spec.colors, ecc: 0.25 };
    const cap = capacity(opts);
    const payload = makeReadableTextBytes(cap, `${spec.colors} colors, ${cap}B`);
    const img = encode(payload, opts);
    const outPath = path.join(ROOT, spec.filename);
    writePng(outPath, img);

    // Sanity check PNG round trip
    const reloaded = readPng(outPath);
    const dec = decode(reloaded);
    if (!bytesEqual(payload, dec.bytes)) {
      throw new Error(`Sample PNG round-trip mismatch for ${spec.filename}`);
    }
    samplePayloads.set(spec.tag, { payload, colors: spec.colors, path: outPath });
    console.log(`Wrote ${spec.filename} (${payload.length} B payload, ${img.info.rings} rings)`);
  }
  console.log();

  // 4. Generate distorted images using Python OpenCV/Pillow script
  console.log('--- Generating Distorted Images via test/distort.py ---');
  fs.mkdirSync(SAMPLES_DIR, { recursive: true });
  const args = [
    path.join(ROOT, 'test', 'distort.py'),
    SAMPLES_DIR,
    ...sampleSpecs.map((s) => `${s.tag}:${samplePayloads.get(s.tag).path}`),
  ];
  const manifestJson = execFileSync(PYTHON, args, { encoding: 'utf8' });
  const manifest = JSON.parse(manifestJson);
  console.log(`Generated ${manifest.length} distorted PNGs in samples/\n`);

  // 5. Robustness decoding tests
  console.log('--- Robustness Test Results ---');
  console.log(
    '| Transform       | Colors | Payload (B) | Status | RS Corrected | Details |'
  );
  console.log(
    '|-----------------|--------|-------------|--------|--------------|---------|'
  );

  const stats = {
    2: { pass: 0, total: 0 },
    4: { pass: 0, total: 0 },
    8: { pass: 0, total: 0 },
  };
  const results = [];

  for (const item of manifest) {
    const { payload, colors } = samplePayloads.get(item.tag);
    stats[colors].total++;
    const img = readPng(item.path);

    let ok = false;
    let rsCorr = '-';
    let detail = '';
    const t0 = performance.now();
    try {
      const dec = decode(img);
      const dt = (performance.now() - t0).toFixed(0);
      if (bytesEqual(payload, dec.bytes)) {
        ok = true;
        stats[colors].pass++;
        rsCorr = String(dec.info.rsCorrected);
        detail = `${dt}ms, rot=${dec.info.rotationDeg.toFixed(1)}°`;
      } else {
        detail = 'payload mismatch';
      }
    } catch (err) {
      detail = err.message.slice(0, 48);
    }

    results.push({
      transform: item.transform,
      colors,
      payloadBytes: payload.length,
      ok,
      rsCorr,
      detail,
    });

    console.log(
      `| ${item.transform.padEnd(15)} | ${String(colors).padStart(6)} | ${String(payload.length).padStart(11)} | ` +
      `${(ok ? 'PASS' : 'FAIL').padEnd(6)} | ${String(rsCorr).padStart(12)} | ${detail} |`
    );
  }

  console.log('\n--- Robustness Summary ---');
  for (const c of [2, 4, 8]) {
    const pct = ((stats[c].pass / stats[c].total) * 100).toFixed(1);
    console.log(`  ${c} colors: ${stats[c].pass}/${stats[c].total} (${pct}%) passed`);
  }

  // Save JSON report for README generation if helpful
  fs.writeFileSync(
    path.join(SAMPLES_DIR, 'robustness_results.json'),
    JSON.stringify({ stats, results }, null, 2)
  );

  // Enforce acceptance criteria: all clean round trips + majority of distortions for 2 and 4 colors
  const pass2 = stats[2].pass > stats[2].total / 2;
  const pass4 = stats[4].pass > stats[4].total / 2;
  if (!pass2 || !pass4) {
    console.error('\nFAILED: Majority of distortions did not pass for 2 and/or 4 colors.');
    process.exit(1);
  }
  console.log('\nALL ACCEPTANCE CRITERIA MET.');
}

main();
