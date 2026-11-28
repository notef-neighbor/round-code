import { encode, decode, capacity } from './roundcode.js';

// ============================================================================
// Tab Switching
// ============================================================================

const tabEncodeBtn = document.getElementById('tab-encode');
const tabDecodeBtn = document.getElementById('tab-decode');
const panelEncode = document.getElementById('panel-encode');
const panelDecode = document.getElementById('panel-decode');

function switchTab(mode) {
  const isEncode = mode === 'encode';
  tabEncodeBtn.classList.toggle('active', isEncode);
  tabDecodeBtn.classList.toggle('active', !isEncode);
  tabEncodeBtn.setAttribute('aria-selected', String(isEncode));
  tabDecodeBtn.setAttribute('aria-selected', String(!isEncode));
  panelEncode.classList.toggle('active', isEncode);
  panelDecode.classList.toggle('active', !isEncode);
  if (isEncode) stopCamera();
}

tabEncodeBtn.addEventListener('click', () => switchTab('encode'));
tabDecodeBtn.addEventListener('click', () => switchTab('decode'));

// ============================================================================
// Encode Tab
// ============================================================================

const textEncoder = new TextEncoder();
const textInputWrap = document.getElementById('text-input-wrap');
const fileInputWrap = document.getElementById('file-input-wrap');
const encodeText = document.getElementById('encode-text');
const encodeFileInput = document.getElementById('encode-file');
const encodeFileLabel = document.getElementById('encode-file-label');
const btnSampleText = document.getElementById('btn-sample-text');

const optColors = document.getElementById('opt-colors');
const optModule = document.getElementById('opt-module');
const valModule = document.getElementById('val-module');
const optSize = document.getElementById('opt-size');
const optEcc = document.getElementById('opt-ecc');

const capacityText = document.getElementById('capacity-text');
const capacityBar = document.getElementById('capacity-bar');
const capacityError = document.getElementById('capacity-error');

const encodeCanvas = document.getElementById('encode-canvas');
const encodeCtx = encodeCanvas.getContext('2d');
const btnDownloadPng = document.getElementById('btn-download-png');

const metaRings = document.getElementById('meta-rings');
const metaCells = document.getElementById('meta-cells');
const metaBlocks = document.getElementById('meta-blocks');
const metaTime = document.getElementById('meta-time');

let inputMode = 'text';
let uploadedFileBytes = null;
let uploadedFileName = '';
let lastEncodeOk = false;

document.querySelectorAll('input[name="inputMode"]').forEach((radio) => {
  radio.addEventListener('change', (e) => {
    inputMode = e.target.value;
    textInputWrap.classList.toggle('hidden', inputMode !== 'text');
    fileInputWrap.classList.toggle('hidden', inputMode !== 'file');
    renderEncoded();
  });
});

btnSampleText.addEventListener('click', () => {
  inputMode = 'text';
  document.querySelector('input[name="inputMode"][value="text"]').checked = true;
  textInputWrap.classList.remove('hidden');
  fileInputWrap.classList.add('hidden');
  const cap = capacity(currentOpts());
  const base =
    'Round Code サンプルデータ — 同心円2次元バーコード。\n' +
    'GF(256) Reed-Solomon誤り訂正・63bit M系列同期リング・色キャリブレーションリング・CRC32を搭載しています。\n';
  let txt = base;
  let i = 1;
  while (textEncoder.encode(txt).length + 60 < cap) {
    txt += `[#${i++}] Round Code は任意の回転角・拡大縮小・軽い傾きに対応します。\n`;
  }
  encodeText.value = txt;
  renderEncoded();
});

encodeFileInput.addEventListener('change', async () => {
  const file = encodeFileInput.files?.[0];
  if (!file) return;
  const buf = await file.arrayBuffer();
  uploadedFileBytes = new Uint8Array(buf);
  uploadedFileName = file.name;
  encodeFileLabel.textContent = `${file.name} (${uploadedFileBytes.length.toLocaleString()} バイト)`;
  renderEncoded();
});

function currentOpts() {
  return {
    colors: Number(optColors.value),
    module: Number(optModule.value),
    size: Number(optSize.value),
    ecc: Number(optEcc.value),
  };
}

function getInputBytes() {
  if (inputMode === 'file') {
    return uploadedFileBytes || new Uint8Array(0);
  }
  return textEncoder.encode(encodeText.value);
}

let encodeTimer = null;
function scheduleRender() {
  clearTimeout(encodeTimer);
  encodeTimer = setTimeout(renderEncoded, 60);
}

function renderEncoded() {
  const opts = currentOpts();
  valModule.textContent = String(opts.module);
  const bytes = getInputBytes();
  const maxBytes = capacity(opts);
  const pct = maxBytes > 0 ? Math.round((bytes.length / maxBytes) * 100) : 100;

  capacityText.textContent = `${bytes.length.toLocaleString()} / ${maxBytes.toLocaleString()} バイト (${pct}%)`;
  capacityBar.style.width = `${Math.min(100, pct)}%`;
  capacityBar.classList.toggle('over', bytes.length > maxBytes);
  capacityBar.classList.toggle('warn', bytes.length <= maxBytes && pct >= 85);

  if (bytes.length > maxBytes) {
    capacityError.textContent =
      `容量オーバーです（+${(bytes.length - maxBytes).toLocaleString()} バイト）。色数を増やす、モジュール幅を小さくする、画像サイズを大きくするか、データを短くしてください。`;
    capacityError.classList.remove('hidden');
    btnDownloadPng.disabled = true;
    lastEncodeOk = false;
    metaRings.textContent = '-';
    metaCells.textContent = '-';
    metaBlocks.textContent = '-';
    metaTime.textContent = '-';
    return;
  }

  capacityError.classList.add('hidden');

  try {
    const t0 = performance.now();
    const res = encode(bytes, opts);
    const dt = performance.now() - t0;

    encodeCanvas.width = res.width;
    encodeCanvas.height = res.height;
    const imgData = new ImageData(res.data, res.width, res.height);
    encodeCtx.putImageData(imgData, 0, 0);

    metaRings.textContent = `${res.info.rings} リング`;
    metaCells.textContent = `${res.info.totalCells.toLocaleString()} セル`;
    metaBlocks.textContent = `${res.info.rsBlocks} ブロック (ECC ${res.info.eccPct}%)`;
    metaTime.textContent = `${dt.toFixed(1)} ms`;
    btnDownloadPng.disabled = false;
    lastEncodeOk = true;
  } catch (err) {
    capacityError.textContent = `エンコードエラー: ${err.message}`;
    capacityError.classList.remove('hidden');
    btnDownloadPng.disabled = true;
    lastEncodeOk = false;
  }
}

encodeText.addEventListener('input', scheduleRender);
optColors.addEventListener('change', renderEncoded);
optModule.addEventListener('input', () => {
  valModule.textContent = optModule.value;
  scheduleRender();
});
optSize.addEventListener('change', renderEncoded);
optEcc.addEventListener('change', renderEncoded);

btnDownloadPng.addEventListener('click', () => {
  if (!lastEncodeOk) return;
  const opts = currentOpts();
  const a = document.createElement('a');
  a.download = `roundcode_${opts.colors}c_m${opts.module}_${opts.size}px.png`;
  a.href = encodeCanvas.toDataURL('image/png');
  a.click();
});

// Initial render
renderEncoded();

// ============================================================================
// Decode Tab (Image Upload / Drop / Paste + Live Rear Camera Scanner)
// ============================================================================

const decodeFileInput = document.getElementById('decode-file');
const decodeDropzone = document.getElementById('decode-dropzone');
const btnCamera = document.getElementById('btn-camera');
const cameraWrap = document.getElementById('camera-wrap');
const cameraVideo = document.getElementById('camera-video');
const cameraStatus = document.getElementById('camera-status');

const decodePreviewWrap = document.getElementById('decode-preview-wrap');
const decodeCanvas = document.getElementById('decode-canvas');
const decodeCtx = decodeCanvas.getContext('2d', { willReadFrequently: true });

const decodeStatus = document.getElementById('decode-status');
const decodeOutput = document.getElementById('decode-output');
const btnCopyResult = document.getElementById('btn-copy-result');
const btnDownloadBin = document.getElementById('btn-download-bin');

const dmetaColors = document.getElementById('dmeta-colors');
const dmetaBytes = document.getElementById('dmeta-bytes');
const dmetaRings = document.getElementById('dmeta-rings');
const dmetaRs = document.getElementById('dmeta-rs');
const dmetaRot = document.getElementById('dmeta-rot');
const dmetaCrc = document.getElementById('dmeta-crc');

let lastDecodedBytes = null;
let cameraStream = null;
let scanTimer = null;
const scanCanvas = document.createElement('canvas');
const scanCtx = scanCanvas.getContext('2d', { willReadFrequently: true });

function setDecodeStatus(type, msg) {
  decodeStatus.className = `status-banner status-${type}`;
  decodeStatus.textContent = msg;
}

function tryUtf8Text(bytes) {
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const text = decoder.decode(bytes);
    // Treat as binary if it contains many control chars (other than \t, \n, \r)
    let ctrl = 0;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (c < 32 && c !== 9 && c !== 10 && c !== 13) ctrl++;
    }
    if (text.length > 0 && ctrl / text.length > 0.05) return null;
    return text;
  } catch {
    return null;
  }
}

function showDecodeSuccess(res, elapsedMs) {
  lastDecodedBytes = res.bytes;
  const text = tryUtf8Text(res.bytes);
  if (text !== null) {
    decodeOutput.value = text;
    btnCopyResult.disabled = false;
    setDecodeStatus('ok', `デコード成功！ UTF-8テキスト (${res.bytes.length.toLocaleString()} バイト) を復元しました。`);
  } else {
    const previewHex = Array.from(res.bytes.slice(0, 64))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join(' ');
    decodeOutput.value =
      `[バイナリデータ: ${res.bytes.length.toLocaleString()} バイト]\n` +
      `先頭64バイト (HEX):\n${previewHex}${res.bytes.length > 64 ? ' ...' : ''}`;
    btnCopyResult.disabled = true;
    setDecodeStatus('ok', `デコード成功！ バイナリデータ (${res.bytes.length.toLocaleString()} バイト) を復元しました。`);
  }
  btnDownloadBin.disabled = false;

  const info = res.info;
  dmetaColors.textContent = `${info.colors} 色`;
  dmetaBytes.textContent = `${info.payloadBytes.toLocaleString()} / ${info.maxPayloadBytes.toLocaleString()} B`;
  dmetaRings.textContent = `${info.rings} リング (mod ≈ ${info.moduleEst.toFixed(1)} px)`;
  dmetaRs.textContent = `${info.rsCorrected} シンボル訂正 (${info.rsBlocks} blk)`;
  dmetaRot.textContent = `${info.rotationDeg.toFixed(1)}°`;
  dmetaCrc.textContent = `OK (0x${info.crc32.toString(16).padStart(8, '0')}) / ${elapsedMs.toFixed(0)} ms`;
}

function showDecodeError(message) {
  setDecodeStatus('err', `読み取り失敗: ${message}`);
}

function drawOverlayOnDecodeCanvas(info) {
  if (!info || !info.ellipse) return;
  const { ex, ey, a, b, phi } = info.ellipse;
  decodeCtx.save();
  decodeCtx.strokeStyle = '#138a4b';
  decodeCtx.lineWidth = Math.max(3, Math.round(decodeCanvas.width * 0.005));
  decodeCtx.beginPath();
  decodeCtx.ellipse(ex, ey, a, b, phi, 0, Math.PI * 2);
  decodeCtx.stroke();
  if (info.center) {
    decodeCtx.fillStyle = '#ff4d4f';
    decodeCtx.beginPath();
    decodeCtx.arc(info.center.x, info.center.y, Math.max(5, decodeCanvas.width * 0.008), 0, Math.PI * 2);
    decodeCtx.fill();
  }
  decodeCtx.restore();
}

function decodeImageElement(imgEl) {
  const maxDim = 1600;
  let w = imgEl.naturalWidth || imgEl.width;
  let h = imgEl.naturalHeight || imgEl.height;
  if (Math.max(w, h) > maxDim) {
    const scale = maxDim / Math.max(w, h);
    w = Math.round(w * scale);
    h = Math.round(h * scale);
  }

  decodeCanvas.width = w;
  decodeCanvas.height = h;
  decodeCtx.drawImage(imgEl, 0, 0, w, h);
  decodePreviewWrap.classList.remove('hidden');

  const imgData = decodeCtx.getImageData(0, 0, w, h);
  const t0 = performance.now();
  try {
    const res = decode({ width: w, height: h, data: imgData.data });
    const dt = performance.now() - t0;
    drawOverlayOnDecodeCanvas(res.info);
    showDecodeSuccess(res, dt);
  } catch (err) {
    showDecodeError(err.message);
  }
}

function handleImageFile(file) {
  if (!file || !file.type.startsWith('image/')) {
    showDecodeError('画像ファイルを選択してください。');
    return;
  }
  stopCamera();
  setDecodeStatus('idle', '画像を解析中...');
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => {
    URL.revokeObjectURL(url);
    decodeImageElement(img);
  };
  img.onerror = () => {
    URL.revokeObjectURL(url);
    showDecodeError('画像の読み込みに失敗しました。');
  };
  img.src = url;
}

decodeFileInput.addEventListener('change', () => {
  const file = decodeFileInput.files?.[0];
  if (file) handleImageFile(file);
  decodeFileInput.value = '';
});

decodeDropzone.addEventListener('dragover', (e) => {
  e.preventDefault();
  decodeDropzone.classList.add('dragover');
});
decodeDropzone.addEventListener('dragleave', () => {
  decodeDropzone.classList.remove('dragover');
});
decodeDropzone.addEventListener('drop', (e) => {
  e.preventDefault();
  decodeDropzone.classList.remove('dragover');
  const file = e.dataTransfer?.files?.[0];
  if (file) handleImageFile(file);
});

window.addEventListener('paste', (e) => {
  if (!panelDecode.classList.contains('active')) return;
  const items = e.clipboardData?.items;
  if (!items) return;
  for (const item of items) {
    if (item.type.startsWith('image/')) {
      const file = item.getAsFile();
      if (file) handleImageFile(file);
      break;
    }
  }
});

// Rear camera live scanner
async function startCamera() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showDecodeError('このブラウザではカメラAPI (getUserMedia) が利用できません。');
    return;
  }
  try {
    cameraStream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1280 },
        height: { ideal: 960 },
      },
      audio: false,
    });
    cameraVideo.srcObject = cameraStream;
    await cameraVideo.play();
    cameraWrap.classList.remove('hidden');
    decodePreviewWrap.classList.add('hidden');
    btnCamera.textContent = 'カメラを停止';
    cameraStatus.textContent = 'スキャン中... 円内にコードを合わせてください';
    setDecodeStatus('idle', 'カメラ映像から自動スキャン中...');

    let frames = 0;
    scanTimer = setInterval(() => {
      if (!cameraStream || cameraVideo.readyState < 2) return;
      const vw = cameraVideo.videoWidth;
      const vh = cameraVideo.videoHeight;
      if (!vw || !vh) return;

      const scale = Math.min(1, 1024 / Math.max(vw, vh));
      const sw = Math.round(vw * scale);
      const sh = Math.round(vh * scale);
      scanCanvas.width = sw;
      scanCanvas.height = sh;
      scanCtx.drawImage(cameraVideo, 0, 0, sw, sh);
      const frame = scanCtx.getImageData(0, 0, sw, sh);

      frames++;
      const t0 = performance.now();
      try {
        const res = decode({ width: sw, height: sh, data: frame.data });
        const dt = performance.now() - t0;
        // Show captured frame with detected outline and stop camera
        decodeCanvas.width = sw;
        decodeCanvas.height = sh;
        decodeCtx.putImageData(frame, 0, 0);
        drawOverlayOnDecodeCanvas(res.info);
        decodePreviewWrap.classList.remove('hidden');
        showDecodeSuccess(res, dt);
        stopCamera();
      } catch {
        cameraStatus.textContent = `スキャン中... (${frames} フレーム試行)`;
      }
    }, 300);
  } catch (err) {
    showDecodeError(`カメラの起動に失敗しました: ${err.message}`);
    stopCamera();
  }
}

function stopCamera() {
  if (scanTimer) {
    clearInterval(scanTimer);
    scanTimer = null;
  }
  if (cameraStream) {
    cameraStream.getTracks().forEach((t) => t.stop());
    cameraStream = null;
  }
  cameraVideo.srcObject = null;
  cameraWrap.classList.add('hidden');
  btnCamera.textContent = 'カメラでスキャン開始';
}

btnCamera.addEventListener('click', () => {
  if (cameraStream) stopCamera();
  else startCamera();
});

btnCopyResult.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(decodeOutput.value);
    btnCopyResult.textContent = 'コピーしました！';
    setTimeout(() => {
      btnCopyResult.textContent = 'テキストをコピー';
    }, 1500);
  } catch {
    decodeOutput.select();
    document.execCommand('copy');
  }
});

btnDownloadBin.addEventListener('click', () => {
  if (!lastDecodedBytes) return;
  const blob = new Blob([lastDecodedBytes], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'roundcode_decoded.bin';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
