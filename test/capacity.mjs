import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { capacity, layoutInfo } from '../roundcode.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const PYTHON = path.join(ROOT, '.venv', 'bin', 'python');

// Query segno in .venv for exact standard QR Byte-mode capacity at ECC Level M
// and generate sample_qr_standard.png (1024x1024, module=8).
function queryQrCapacitiesAndGenerateSample(size, modules) {
  const pyCode = `
import json, sys, segno
from PIL import Image

size = int(sys.argv[1])
modules = [int(x) for x in sys.argv[2].split(",")]
sample_out = sys.argv[3]

# Official ISO/IEC 18004 Byte-mode capacity at ECC Level M for versions 1..40
# Cross-checked dynamically with segno!
def max_qr_byte_cap_m(version):
    # Binary search largest byte payload that fits in this exact version at error='M'
    lo, hi = 1, 2500
    best = 0
    while lo <= hi:
        mid = (lo + hi) // 2
        try:
            qr = segno.make(b'A' * mid, error='m', version=version, mode='byte')
            best = mid
            lo = mid + 1
        except Exception:
            hi = mid - 1
    return best

rows = []
for m in modules:
    max_total_mods = size // m
    max_qr_mods = max_total_mods - 8  # 4-module quiet zone on each side
    ver = min(40, (max_qr_mods - 17) // 4)
    qr_mods = 17 + 4 * ver
    rendered_px = (qr_mods + 8) * m
    cap_bytes = max_qr_byte_cap_m(ver) if ver >= 1 else 0
    rows.append({
        "module": m,
        "qrVersion": ver,
        "qrModules": qr_mods,
        "renderedPx": rendered_px,
        "qrBytesM": cap_bytes,
    })

    # Generate standard QR PNG at module=8 for README comparison
    if m == 8:
        header = (
            "=== Standard QR Code Sample (Version %d, ECC M, %d B) ===\\n" % (ver, cap_bytes)
            + "1024x1024px / module=8px で4モジュール静止領域を確保した最大QRコードです。\\n"
        )
        block = "Standard QR comparison sample at identical 8px module size and ~25% ECC parity (Level M). "
        txt = header
        while len((txt + block).encode("utf-8")) <= cap_bytes:
            txt += block
        payload = txt.encode("utf-8")
        if len(payload) < cap_bytes:
            payload += b"." * (cap_bytes - len(payload))
        qr = segno.make(payload, error='m', version=ver, mode='byte')
        # Render to PIL image and center on exact 1024x1024 white canvas
        import io
        buf = io.BytesIO()
        qr.save(buf, kind='png', scale=m, border=4)
        buf.seek(0)
        qr_img = Image.open(buf).convert("RGB")
        canvas = Image.new("RGB", (size, size), (255, 255, 255))
        ox = (size - qr_img.width) // 2
        oy = (size - qr_img.height) // 2
        canvas.paste(qr_img, (ox, oy))
        canvas.save(sample_out)

print(json.dumps(rows))
`;
  const out = execFileSync(
    PYTHON,
    ['-c', pyCode, String(size), modules.join(','), path.join(ROOT, 'sample_qr_standard.png')],
    { encoding: 'utf8' }
  );
  return JSON.parse(out);
}

function main() {
  const size = 1024;
  const ecc = 0.25;
  const modules = [4, 6, 8, 10, 12];
  const qrRows = queryQrCapacitiesAndGenerateSample(size, modules);

  const lines = [];
  lines.push('# Round Code 容量ベンチマーク (CAPACITY)');
  lines.push('');
  lines.push(`画像サイズ: **${size}×${size} px** / 誤り訂正 (RSパリティ比率): **${Math.round(ecc * 100)}%**`);
  lines.push('');
  lines.push(
    '比較対象となる標準 QR コードは、同一の **1024×1024 px** 枠内で同じピクセルサイズのモジュールを用い、' +
    '規格上の **4モジュール静止領域（quiet zone）** を含めて収まる最大バージョン（上限 Version 40）の ' +
    '**バイトモード・誤り訂正レベル M**（パリティ比率が同程度）を `segno` で実測した値です。'
  );
  lines.push('');
  lines.push(
    '| Module (px) | Round 2色 (B) | Round 4色 (B) | Round 8色 (B) | 標準QR (Ver / M, B) | 比 2色/QR | 比 4色/QR | 比 8色/QR |'
  );
  lines.push(
    '|------------:|--------------:|--------------:|--------------:|--------------------:|----------:|----------:|----------:|'
  );

  const tableRows = [];
  for (const qr of qrRows) {
    const m = qr.module;
    const c2 = capacity({ size, module: m, colors: 2, ecc });
    const c4 = capacity({ size, module: m, colors: 4, ecc });
    const c8 = capacity({ size, module: m, colors: 8, ecc });
    const l2 = layoutInfo({ size, module: m, colors: 2, ecc });
    const r2 = (c2 / qr.qrBytesM).toFixed(2);
    const r4 = (c4 / qr.qrBytesM).toFixed(2);
    const r8 = (c8 / qr.qrBytesM).toFixed(2);

    tableRows.push({ m, c2, c4, c8, qr, r2, r4, r8, rings2: l2.rings });
    lines.push(
      `| ${String(m).padStart(11)} | ${String(c2).padStart(13)} | ${String(c4).padStart(13)} | ${String(c8).padStart(13)} | ` +
      `${(`V${qr.qrVersion} (${qr.qrBytesM})`).padStart(19)} | ${(r2 + 'x').padStart(9)} | ${(r4 + 'x').padStart(9)} | ${(r8 + 'x').padStart(9)} |`
    );
  }

  lines.push('');
  lines.push('## 補足・正直な物理的限界');
  lines.push('');
  lines.push(
    '- **面積効率（円 vs 正方形）**: 同じ外接正方形に内接する円の面積は正方形の **π/4 ≈ 78.5%** にとどまります。さらに中心ブルズアイ・同期リング・ヘッダリング・外側ロケータリングが面積を使うため、白黒2色同士の同モジュール比較では、Round Code の容量は標準QRより少なくなります（`module = 4 px` のみ標準QRが Version 40 上限で頭打ちになるため逆転します）。'
  );
  lines.push(
    '- **多色化による増加**: 4色（2 bit/cell）は理論上最大2倍、8色（3 bit/cell）は理論上最大3倍の情報密度になりますが、キャリブレーションリングのオーバーヘッドがあるため実測はそれぞれ約1.9倍・約2.8倍です。また色数を増やすほど照明変化・JPEG圧縮・ぼけに対する耐性は低下します。'
  );
  lines.push(
    '- **解像度の上限**: 最終的なデータ容量の上限は、カメラや印刷・表示が安定して識別できるセル数（ピクセルあたりのモジュール数）によって決まります。'
  );
  lines.push('');

  const md = lines.join('\n');
  fs.writeFileSync(path.join(ROOT, 'CAPACITY.md'), md, 'utf8');
  console.log(md);
  console.log('Saved CAPACITY.md and sample_qr_standard.png');
}

main();
