import { KomaStorage } from './koma-storage.js?v=1.0.4';

const APP_VERSION = 'ver.1.0.4';
const RANDOM_MIN_SEC = 10;
const RANDOM_MAX_SEC = 40;
const DIFF_W = 48;
const DIFF_H = 27;

const $ = (id) => document.getElementById(id);
const storage = new KomaStorage();
const RATIOS = { '16:9': [16, 9], '9:16': [9, 16], '4:3': [4, 3], '1:1': [1, 1] };

// Safe localStorage wrapper
const storeGet = (key, fallback = '') => {
  try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
};
const storeSet = (key, val) => {
  try { localStorage.setItem(key, val); } catch {}
};

// Fallback IndexedDB helpers
async function loadFrameBlobSafe(frame) {
  if (frame.blob) return frame.blob;
  if (frame.id == null) return null;
  if (typeof storage.getFrameBlob === 'function') {
    return await storage.getFrameBlob(frame.id);
  }
  const db = await storage.init();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('frames', 'readonly');
    const req = tx.objectStore('frames').get(frame.id);
    req.onsuccess = () => resolve(req.result?.blob || null);
    req.onerror = () => reject(req.error);
  });
}

async function restoreSummarySafe() {
  if (typeof storage.restoreSummary === 'function') {
    return await storage.restoreSummary();
  }
  return { meta: null, frames: [], lastBlob: null };
}

// ===== State =====
let previewStream = null;
let bgAudioCtx = null;
let bgBeepOsc = null;
let bgBeepTickCount = 0;
let videoDevices = [];
let selectedDeviceId = storeGet('komaclip_camera_id', '');
let wakeLock = null;
let selectedRatio = '9:16';
let W = 480;
let H = 854;
let isRecording = false;
let isPaused = false;
let isCapturing = false;
let elapsedMs = 0;
let lastTick = 0;
let currentIntervalMs = 10000;
let nextShotTime = 0;
let worker = null;
let workerUrl = null;
let workerPendingSleeps = new Map();
let workerSleepSeq = 1;

let frames = [];
let droppedStillCount = 0;
let prevLuma = null;
let lastShotUrl = null;
let lastStatKey = '';
let exportedUrls = [];

// Experimental still-drop alert media state
let stillAlertUrl = null;
let stillAlertFileLabel = '';

// Filmstrip state (only active when user clicks "コマ整理")
let isFilmstripOpen = false;
let selectedFrameKeys = new Set();
let filmThumbUrls = [];

// ===== Offscreen Canvases =====
const makeCanvas = (w = 0, h = 0, opt) => {
  const c = document.createElement('canvas');
  if (w) c.width = w;
  if (h) c.height = h;
  return [c, c.getContext('2d', opt)];
};
const [capCanvas, capCtx] = makeCanvas();
const [diffCanvas, diffCtx] = makeCanvas(DIFF_W, DIFF_H, { willReadFrequently: true });

// ===== Helpers =====
const setBadge = (cls, text) => {
  $('badge').className = cls ? `badge ${cls}` : 'badge';
  $('badgeText').textContent = text;
};

const setStageGlow = (state = '') => {
  const wrap = $('stageWrap');
  wrap.classList.toggle('state-recording', state === 'recording');
  wrap.classList.toggle('state-error', state === 'error');
};

const formatTime = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const sec = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${m}:${sec}` : `${m}:${sec}`;
};

function revokeExportedUrls() {
  for (const url of exportedUrls) URL.revokeObjectURL(url);
  exportedUrls = [];
}

function buildExportFilename() {
  const now = new Date();
  const yy = String(now.getFullYear()).slice(-2);
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  return `kc-${yy}${mm}${dd}.webm`;
}

function getFps() {
  return Number($('fpsSelect').value || 15);
}

function getActiveFrames() {
  return frames.filter((f) => !f.excluded);
}

function getFrameKey(f, idx) {
  return f.id != null ? `id:${f.id}` : `idx:${idx}:${f.elapsedMs}`;
}

function canSwitchCamera() {
  return !isRecording || isPaused;
}

async function requestWakeLockSafe() {
  if (!('wakeLock' in navigator) || wakeLock) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
  } catch {}
}

async function releaseWakeLockSafe() {
  if (!wakeLock) return;
  const wl = wakeLock;
  wakeLock = null;
  try { await wl.release(); } catch {}
}

async function refreshLastShotPreview() {
  const active = getActiveFrames();
  const latest = active[active.length - 1];
  if (!latest) {
    if (lastShotUrl) {
      URL.revokeObjectURL(lastShotUrl);
      lastShotUrl = null;
    }
    $('lastShotImg').style.display = 'none';
    if (!previewStream) {
      $('placeholder').style.display = 'grid';
    }
    return;
  }
  try {
    const blob = await loadFrameBlobSafe(latest);
    if (!blob) return;
    if (lastShotUrl) URL.revokeObjectURL(lastShotUrl);
    lastShotUrl = URL.createObjectURL(blob);
    $('lastShotImg').src = lastShotUrl;
    if (!previewStream) {
      $('lastShotImg').style.display = 'block';
      $('placeholder').style.display = 'none';
    }
  } catch {}
}

function getIntervalConfig() {
  const mode = $('intervalModeSelect').value === 'fixed' ? 'fixed' : 'random';
  const clampSec = (el, fallback) => {
    const n = Math.floor(Number(el.value));
    return Number.isFinite(n) && n >= 1 ? Math.min(3600, n) : fallback;
  };
  const fixedSec = clampSec($('intervalFixedSec'), 10);
  let minSec = clampSec($('intervalMinSec'), RANDOM_MIN_SEC);
  let maxSec = clampSec($('intervalMaxSec'), RANDOM_MAX_SEC);
  if (minSec > maxSec) [minSec, maxSec] = [maxSec, minSec];
  return { mode, fixedSec, minSec, maxSec };
}

function getNextIntervalMs() {
  const { mode, fixedSec, minSec, maxSec } = getIntervalConfig();
  if (mode === 'random') {
    const sec = Math.floor(Math.random() * (maxSec - minSec + 1)) + minSec;
    return sec * 1000;
  }
  return fixedSec * 1000;
}

function syncIntervalModeUi() {
  const isRandom = $('intervalModeSelect').value !== 'fixed';
  $('intervalRandomInputs').style.display = isRandom ? 'flex' : 'none';
  $('intervalFixedInputs').style.display = isRandom ? 'none' : 'flex';
  updateIntervalNote();
}

function updateIntervalNote() {
  const { mode, fixedSec, minSec, maxSec } = getIntervalConfig();
  if (isRecording) {
    const sec = Math.round(currentIntervalMs / 1000);
    $('nextIntervalInfo').textContent = mode === 'random'
      ? `次回撮影間隔: ${sec}秒（${minSec}〜${maxSec}秒ランダム）`
      : `次回撮影間隔: ${sec}秒（固定）`;
  } else {
    $('nextIntervalInfo').textContent = mode === 'random'
      ? `次回撮影間隔: ランダム（${minSec}〜${maxSec}秒）`
      : `次回撮影間隔: ${fixedSec}秒（固定）`;
  }
}

function updateStats(force = false) {
  const fps = getFps();
  const activeCount = getActiveFrames().length;
  const totalCount = frames.length;
  const timeStr = formatTime(elapsedMs);
  const estStr = (activeCount / fps).toFixed(1);
  const key = `${activeCount}|${totalCount}|${timeStr}|${estStr}|${droppedStillCount}|${isRecording}`;
  if (!force && key === lastStatKey) return;
  lastStatKey = key;

  $('frameCount').textContent = String(activeCount);
  $('elapsed').textContent = timeStr;
  $('estDuration').textContent = estStr;
  $('droppedCount').textContent = String(droppedStillCount);
  $('psStats').textContent = `${activeCount}枚 ・ ${timeStr}`;
  $('exportWebmBtn').textContent = `WebM書き出し (${activeCount}枚)`;
  $('exportWebmBtn').disabled = isRecording || activeCount < 2;
  $('manageFramesBtn').textContent = `コマ整理 (${totalCount}枚)`;
  $('manageFramesBtn').disabled = totalCount === 0;
}

// ===== Background Keep-Alive (Silent Beep AudioContext Only, No Low-FPS Camera) =====
function triggerSilentBeepPulse() {
  if (!bgAudioCtx) return;
  try {
    if (bgAudioCtx.state === 'suspended') {
      bgAudioCtx.resume().catch(() => {});
    }
    const now = bgAudioCtx.currentTime;
    const osc = bgAudioCtx.createOscillator();
    const gain = bgAudioCtx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(440, now);
    // Ultra-low gain: inaudible to human ears, keeps browser audio pipeline active
    gain.gain.setValueAtTime(0.00001, now);
    gain.gain.exponentialRampToValueAtTime(0.000001, now + 0.06);
    osc.connect(gain);
    gain.connect(bgAudioCtx.destination);
    osc.start(now);
    osc.stop(now + 0.065);
  } catch {}
}

function startBgBeepKeepAlive() {
  stopBgBeepKeepAlive();
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return;
  try {
    bgAudioCtx = new AudioCtx();
    const osc = bgAudioCtx.createOscillator();
    const gain = bgAudioCtx.createGain();
    osc.type = 'sine';
    osc.frequency.value = 1;
    gain.gain.value = 0.000005;
    osc.connect(gain);
    gain.connect(bgAudioCtx.destination);
    osc.start();
    bgBeepOsc = osc;
    bgBeepTickCount = 0;
    if (bgAudioCtx.state === 'suspended') {
      bgAudioCtx.resume().catch(() => {});
    }
    triggerSilentBeepPulse();
  } catch {}
}

function stopBgBeepKeepAlive() {
  if (bgBeepOsc) {
    try { bgBeepOsc.stop(); } catch {}
    bgBeepOsc = null;
  }
  if (bgAudioCtx) {
    bgAudioCtx.close().catch(() => {});
    bgAudioCtx = null;
  }
  bgBeepTickCount = 0;
}

// ===== Experimental Feature: Still-Drop Alert Sound (MP4 / Audio) =====
function updateStillAlertUi() {
  const hasSound = !!stillAlertUrl;
  $('stillAlertFileName').textContent = hasSound
    ? `選択ファイル: ${stillAlertFileLabel}`
    : '選択ファイル: 未選択（MP4 / MP3 / WAV 等）';
  $('stillAlertTestBtn').disabled = !hasSound;
  $('stillAlertClearBtn').disabled = !hasSound;
}

function setStillAlertMediaBlob(blob, name) {
  if (stillAlertUrl) {
    URL.revokeObjectURL(stillAlertUrl);
    stillAlertUrl = null;
  }
  const media = $('stillAlertMedia');
  if (blob) {
    stillAlertUrl = URL.createObjectURL(blob);
    stillAlertFileLabel = name || 'alert.mp4';
    media.src = stillAlertUrl;
    media.load();
  } else {
    stillAlertFileLabel = '';
    media.pause();
    media.removeAttribute('src');
    media.load();
  }
  updateStillAlertUi();
}

function playStillAlertSound() {
  if (!$('expFeaturesCheck').checked || !$('stillAlertSoundCheck').checked) return;
  if (!stillAlertUrl) return;
  const media = $('stillAlertMedia');
  try {
    media.pause();
    media.currentTime = 0;
    media.volume = 1.0;
    media.muted = false;
    media.play().catch((err) => {
      console.warn('静止アラート音の再生をスキップ:', err);
    });
  } catch {}
}

function syncExpFeaturesUi() {
  const on = $('expFeaturesCheck').checked;
  $('expFeaturesPanel').style.display = on ? 'grid' : 'none';
}

// ===== Worker Timer & Unthrottled Sleep =====
function stopWorkerTimer() {
  for (const [, resolve] of workerPendingSleeps) resolve();
  workerPendingSleeps.clear();
  if (worker) { worker.terminate(); worker = null; }
  if (workerUrl) { URL.revokeObjectURL(workerUrl); workerUrl = null; }
}

function workerSleep(ms) {
  if (!worker) return new Promise((r) => setTimeout(r, ms));
  return new Promise((resolve) => {
    const id = workerSleepSeq++;
    workerPendingSleeps.set(id, resolve);
    worker.postMessage({ type: 'sleep', id, ms });
  });
}

function scheduleNextShot(now) {
  currentIntervalMs = getNextIntervalMs();
  nextShotTime = now + currentIntervalMs;
  updateIntervalNote();
}

function startWorkerTimer() {
  stopWorkerTimer();
  const code = `
    setInterval(() => postMessage({ type: 'tick' }), 1000);
    onmessage = (e) => {
      if (e.data && e.data.type === 'sleep') {
        setTimeout(() => postMessage({ type: 'wake', id: e.data.id }), e.data.ms);
      }
    };
  `;
  workerUrl = URL.createObjectURL(new Blob([code], { type: 'application/javascript' }));
  worker = new Worker(workerUrl);
  worker.onmessage = async (e) => {
    const data = e.data;
    if (data?.type === 'wake') {
      const fn = workerPendingSleeps.get(data.id);
      if (fn) {
        workerPendingSleeps.delete(data.id);
        fn();
      }
      return;
    }
    if (!isRecording || isPaused) return;
    const now = Date.now();
    elapsedMs += now - lastTick;
    lastTick = now;
    updateStats();

    if ($('bgBeepKeepAliveCheck').checked) {
      bgBeepTickCount++;
      if (bgBeepTickCount >= 4) {
        bgBeepTickCount = 0;
        triggerSilentBeepPulse();
      }
    }

    const remain = Math.max(0, nextShotTime - now);
    const pct = Math.min(100, ((currentIntervalMs - remain) / currentIntervalMs) * 100);
    $('nextShotBar').style.width = `${pct.toFixed(1)}%`;
    $('shotBarRemain').textContent = `残り ${Math.ceil(remain / 1000)}秒 / ${Math.round(currentIntervalMs / 1000)}秒`;

    if (now >= nextShotTime && !isCapturing) {
      scheduleNextShot(now);
      await captureOneShotBurst();
    }
  };
}

// Recover immediately if returning from deep OS sleep or tab switch
document.addEventListener('visibilitychange', async () => {
  if (!isRecording || isPaused) return;
  if (bgAudioCtx && bgAudioCtx.state === 'suspended') {
    bgAudioCtx.resume().catch(() => {});
  }
  if (!document.hidden) {
    requestWakeLockSafe();
    if (Date.now() >= nextShotTime && !isCapturing) {
      const now = Date.now();
      scheduleNextShot(now);
      await captureOneShotBurst();
    }
  }
});

// ===== In-Page Confirm Modal =====
let confirmResolver = null;
function askConfirm(title, message, okLabel = '実行') {
  return new Promise((resolve) => {
    confirmResolver = resolve;
    $('confirmTitle').textContent = title;
    $('confirmMessage').textContent = message;
    $('confirmOkBtn').textContent = okLabel;
    $('confirmModal').classList.add('open');
  });
}
function closeConfirm(result) {
  $('confirmModal').classList.remove('open');
  if (confirmResolver) {
    const r = confirmResolver;
    confirmResolver = null;
    r(result);
  }
}
$('confirmOkBtn').addEventListener('click', () => closeConfirm(true));
$('confirmCancelBtn').addEventListener('click', () => closeConfirm(false));
$('confirmModal').addEventListener('click', (e) => {
  if (e.target === $('confirmModal')) closeConfirm(false);
});

// ===== Settings Modal & Version =====
$('appVersion').textContent = APP_VERSION;

const savedBgBeep = storeGet('komaclip_bg_beep', '1');
$('bgBeepKeepAliveCheck').checked = savedBgBeep !== '0';
$('bgBeepKeepAliveCheck').addEventListener('change', () => {
  const enabled = $('bgBeepKeepAliveCheck').checked;
  storeSet('komaclip_bg_beep', enabled ? '1' : '0');
  if (isRecording && !isPaused) {
    if (enabled) startBgBeepKeepAlive();
    else stopBgBeepKeepAlive();
  }
});

$('expFeaturesCheck').checked = storeGet('komaclip_exp_enabled', '0') === '1';
$('stillAlertSoundCheck').checked = storeGet('komaclip_still_alert', '0') === '1';
syncExpFeaturesUi();
updateStillAlertUi();

$('expFeaturesCheck').addEventListener('change', () => {
  storeSet('komaclip_exp_enabled', $('expFeaturesCheck').checked ? '1' : '0');
  syncExpFeaturesUi();
});
$('stillAlertSoundCheck').addEventListener('change', () => {
  storeSet('komaclip_still_alert', $('stillAlertSoundCheck').checked ? '1' : '0');
});

$('stillAlertPickBtn').addEventListener('click', () => {
  $('stillAlertFileInput').click();
});

$('stillAlertFileInput').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  try {
    await storage.saveAlertSound({ blob: file, name: file.name, type: file.type });
    setStillAlertMediaBlob(file, file.name);
    $('hint').textContent = `静止アラート音を設定しました: ${file.name}`;
  } catch (err) {
    setStillAlertMediaBlob(file, file.name);
    $('hint').textContent = `アラート音を読み込みました（一時保持）: ${file.name}`;
    console.warn('アラート音のIndexedDB保存に失敗:', err);
  }
});

$('stillAlertTestBtn').addEventListener('click', () => {
  if (!stillAlertUrl) return;
  const media = $('stillAlertMedia');
  if (!media.paused) {
    media.pause();
    media.currentTime = 0;
    $('stillAlertTestBtn').textContent = 'テスト再生';
    return;
  }
  media.currentTime = 0;
  media.volume = 1.0;
  media.muted = false;
  $('stillAlertTestBtn').textContent = '停止';
  media.play().catch((err) => {
    $('stillAlertTestBtn').textContent = 'テスト再生';
    $('hint').textContent = `テスト再生に失敗: ${err.message}`;
  });
});

$('stillAlertMedia').addEventListener('ended', () => {
  $('stillAlertTestBtn').textContent = 'テスト再生';
});

$('stillAlertClearBtn').addEventListener('click', async () => {
  try { await storage.deleteAlertSound(); } catch {}
  setStillAlertMediaBlob(null, '');
  $('stillAlertTestBtn').textContent = 'テスト再生';
  $('hint').textContent = '静止アラート音のファイルをクリアしました';
});

function setSettingsOpen(open) {
  $('settingsModal').classList.toggle('open', open);
}
$('settingsBtn').addEventListener('click', () => setSettingsOpen(true));
$('closeSettingsBtn').addEventListener('click', () => setSettingsOpen(false));
$('settingsModal').addEventListener('click', (e) => {
  if (e.target === $('settingsModal')) setSettingsOpen(false);
});
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    setSettingsOpen(false);
    closeConfirm(false);
  }
});

// ===== Theme (Monochrome Dark / Light) =====
function applyTheme(t) {
  const mode = t === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', mode);
  $('themeBtn').textContent = mode === 'light' ? 'ライト' : 'ダーク';
  storeSet('komaclip_theme', mode);
}
applyTheme(storeGet('komaclip_theme', 'dark'));
$('themeBtn').addEventListener('click', () => {
  const cur = document.documentElement.getAttribute('data-theme');
  applyTheme(cur === 'light' ? 'dark' : 'light');
});

// ===== Ratio & Dimensions =====
function calcOutputSize() {
  const base = Number($('resSelect').value);
  const [rw, rh] = RATIOS[selectedRatio] || [9, 16];
  W = Math.max(2, (rw >= rh ? base : Math.round(base * (rw / rh))) & ~1);
  H = Math.max(2, (rw >= rh ? Math.round(base * (rh / rw)) : base) & ~1);
  capCanvas.width = W;
  capCanvas.height = H;
  document.documentElement.style.setProperty('--stage-ar', String(rw / rh));
}

function setRatio(ratio) {
  selectedRatio = RATIOS[ratio] ? ratio : '9:16';
  $('ratioGroup').querySelectorAll('.ratio-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.ratio === selectedRatio);
  });
  calcOutputSize();
  $('stageRatioLabel').textContent = `プレビュー (${selectedRatio})`;
}

$('resSelect').addEventListener('change', () => {
  if (isRecording) return;
  calcOutputSize();
  $('hint').textContent = `出力解像度を ${W}×${H} (${selectedRatio}) に変更しました`;
});
$('fpsSelect').addEventListener('change', () => updateStats(true));
$('intervalModeSelect').value = storeGet('komaclip_interval_mode', 'random') === 'fixed' ? 'fixed' : 'random';
$('intervalFixedSec').value = storeGet('komaclip_interval_fixed', '10');
$('intervalMinSec').value = storeGet('komaclip_interval_min', '10');
$('intervalMaxSec').value = storeGet('komaclip_interval_max', '40');

$('intervalModeSelect').addEventListener('change', () => {
  storeSet('komaclip_interval_mode', $('intervalModeSelect').value);
  syncIntervalModeUi();
});
$('intervalFixedSec').addEventListener('input', () => {
  storeSet('komaclip_interval_fixed', $('intervalFixedSec').value);
  updateIntervalNote();
});
$('intervalMinSec').addEventListener('input', () => {
  storeSet('komaclip_interval_min', $('intervalMinSec').value);
  updateIntervalNote();
});
$('intervalMaxSec').addEventListener('input', () => {
  storeSet('komaclip_interval_max', $('intervalMaxSec').value);
  updateIntervalNote();
});

$('ratioGroup').addEventListener('click', (e) => {
  const btn = e.target.closest('.ratio-btn');
  if (!btn || isRecording) return;
  setRatio(btn.dataset.ratio);
});

const syncStillRange = () => {
  const val = Number($('stillThreshold').value);
  $('stillThVal').textContent = `感度 ${val.toFixed(1)}`;
  $('stillRangeWrap')?.style.setProperty('--val', String(val));
};
syncStillRange();
$('stillThreshold').addEventListener('input', syncStillRange);

calcOutputSize();
$('stageRatioLabel').textContent = `プレビュー (${selectedRatio})`;
syncIntervalModeUi();

// ===== Manual Frame Filmstrip (Only opened via button) =====
function revokeFilmThumbs() {
  for (const url of filmThumbUrls) URL.revokeObjectURL(url);
  filmThumbUrls = [];
}

function updateFilmstripButtons() {
  const count = selectedFrameKeys.size;
  $('filmstripSelectionInfo').textContent = `${count}枚選択中（有効 ${getActiveFrames().length} / 全 ${frames.length}枚）`;
  $('filmToggleExcludeBtn').disabled = count === 0;
  $('filmDeleteBtn').disabled = count === 0;
  $('filmClearSelBtn').disabled = count === 0;
}

async function renderFilmstrip() {
  revokeFilmThumbs();
  const bar = $('filmstripBar');
  bar.innerHTML = '';

  if (frames.length === 0) {
    bar.innerHTML = '<div class="filmstrip-empty">保存されているコマはありません</div>';
    selectedFrameKeys.clear();
    updateFilmstripButtons();
    return;
  }

  const frag = document.createDocumentFragment();
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const key = getFrameKey(f, i);
    const item = document.createElement('div');
    item.className = 'film-item';
    if (selectedFrameKeys.has(key)) item.classList.add('selected');
    if (f.excluded) item.classList.add('excluded');
    item.dataset.key = key;

    const thumbWrap = document.createElement('div');
    thumbWrap.className = 'film-thumb-wrap';

    const img = document.createElement('img');
    img.alt = `コマ #${i + 1}`;
    img.loading = 'lazy';
    thumbWrap.appendChild(img);

    const badge = document.createElement('span');
    badge.className = 'film-badge';
    badge.textContent = `#${i + 1}`;
    thumbWrap.appendChild(badge);

    if (f.excluded) {
      const exTag = document.createElement('div');
      exTag.className = 'film-excluded-tag';
      exTag.textContent = '一時削除中';
      thumbWrap.appendChild(exTag);
    }

    const meta = document.createElement('div');
    meta.className = 'film-meta';
    meta.textContent = formatTime(f.elapsedMs || 0);

    item.appendChild(thumbWrap);
    item.appendChild(meta);
    frag.appendChild(item);

    loadFrameBlobSafe(f).then((blob) => {
      if (!blob || !isFilmstripOpen) return;
      const url = URL.createObjectURL(blob);
      filmThumbUrls.push(url);
      img.src = url;
    }).catch(() => {});
  }
  bar.appendChild(frag);
  updateFilmstripButtons();
}

function setFilmstripOpen(open) {
  isFilmstripOpen = open;
  $('filmstripCard').classList.toggle('open', open);
  if (open) {
    renderFilmstrip();
  } else {
    selectedFrameKeys.clear();
    revokeFilmThumbs();
    $('filmstripBar').innerHTML = '';
  }
}

$('manageFramesBtn').addEventListener('click', () => {
  setFilmstripOpen(!isFilmstripOpen);
});
$('closeFilmstripBtn').addEventListener('click', () => setFilmstripOpen(false));

$('filmstripBar').addEventListener('click', (e) => {
  const item = e.target.closest('.film-item');
  if (!item) return;
  const key = item.dataset.key;
  if (selectedFrameKeys.has(key)) {
    selectedFrameKeys.delete(key);
    item.classList.remove('selected');
  } else {
    selectedFrameKeys.add(key);
    item.classList.add('selected');
  }
  updateFilmstripButtons();
});

$('filmClearSelBtn').addEventListener('click', () => {
  selectedFrameKeys.clear();
  $('filmstripBar').querySelectorAll('.film-item.selected').forEach((el) => el.classList.remove('selected'));
  updateFilmstripButtons();
});

$('filmToggleExcludeBtn').addEventListener('click', async () => {
  if (selectedFrameKeys.size === 0) return;
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const key = getFrameKey(f, i);
    if (!selectedFrameKeys.has(key)) continue;
    f.excluded = !f.excluded;
    if (f.id != null && typeof storage.setFrameExcluded === 'function') {
      try { await storage.setFrameExcluded(f.id, f.excluded); } catch {}
    }
  }
  updateStats(true);
  await refreshLastShotPreview();
  await renderFilmstrip();
  $('hint').textContent = '選択したコマの一時削除／復元を切り替えました';
});

$('filmDeleteBtn').addEventListener('click', async () => {
  const count = selectedFrameKeys.size;
  if (count === 0) return;
  const ok = await askConfirm('完全削除', `選択した ${count}枚 を完全に削除しますか？（元に戻せません）`, '完全削除');
  if (!ok) return;

  const remaining = [];
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const key = getFrameKey(f, i);
    if (selectedFrameKeys.has(key)) {
      if (f.id != null && typeof storage.deleteFrame === 'function') {
        try { await storage.deleteFrame(f.id); } catch {}
      }
    } else {
      remaining.push(f);
    }
  }
  frames = remaining;
  selectedFrameKeys.clear();
  updateStats(true);
  updateRestoreButtonLabels(frames.length);
  await refreshLastShotPreview();
  if (getActiveFrames().length < 2) {
    $('exportCard').style.display = 'none';
  }
  if (frames.length === 0) {
    setFilmstripOpen(false);
  } else {
    await renderFilmstrip();
  }
  $('hint').textContent = `${count}枚のコマを完全削除しました`;
});

// ===== Multi-Camera Enumeration & Selection =====
function getSelectedCameraLabel() {
  const found = videoDevices.find((d) => d.deviceId === selectedDeviceId);
  if (found && found.label) return found.label;
  const opt = $('cameraSelect').selectedOptions[0];
  return opt ? opt.textContent : '既定カメラ';
}

async function refreshCameraList(requestPermissionIfHidden = false) {
  if (!navigator.mediaDevices?.enumerateDevices) return [];

  let devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
  const needsPermission = devices.length === 0 || devices.every((d) => !d.deviceId || !d.label);

  if (requestPermissionIfHidden && needsPermission && navigator.mediaDevices?.getUserMedia) {
    let tmp = null;
    try {
      tmp = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    } finally {
      if (tmp) tmp.getTracks().forEach((t) => t.stop());
    }
    devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
  }

  videoDevices = devices.filter((d) => d.deviceId);
  const sel = $('cameraSelect');
  sel.innerHTML = '';

  if (videoDevices.length === 0) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = 'カメラ未検出（「画角確認」または「一覧更新」で許可）';
    sel.appendChild(opt);
    return videoDevices;
  }

  videoDevices.forEach((dev, idx) => {
    const opt = document.createElement('option');
    opt.value = dev.deviceId;
    opt.textContent = dev.label || `カメラ ${idx + 1}`;
    sel.appendChild(opt);
  });

  if (selectedDeviceId && videoDevices.some((d) => d.deviceId === selectedDeviceId)) {
    sel.value = selectedDeviceId;
  } else if (!isRecording) {
    // Only auto-pick first device when idle, never silently switch during recording
    selectedDeviceId = videoDevices[0].deviceId;
    sel.value = selectedDeviceId;
    storeSet('komaclip_camera_id', selectedDeviceId);
  }
  return videoDevices;
}

$('cameraSelect').addEventListener('change', async () => {
  if (!canSwitchCamera()) return;
  selectedDeviceId = $('cameraSelect').value;
  storeSet('komaclip_camera_id', selectedDeviceId);
  if (isRecording && isPaused) {
    prevLuma = null;
  }
  $('hint').textContent = `使用カメラを変更しました: ${getSelectedCameraLabel()}`;
  if (previewStream) {
    stopPreviewStream(false);
    await togglePreviewCamera();
  }
});

$('refreshCamListBtn').addEventListener('click', async () => {
  if (!canSwitchCamera()) return;
  try {
    const list = await refreshCameraList(true);
    $('hint').textContent = list.length > 0
      ? `カメラを ${list.length}台 検出しました（現在: ${getSelectedCameraLabel()}）`
      : '利用可能なカメラが見つかりませんでした';
  } catch (e) {
    setBadge('error', 'エラー');
    setStageGlow('error');
    $('hint').textContent = `カメラ一覧の取得に失敗: ${e.message}`;
  }
});

$('switchCamBtn').addEventListener('click', async () => {
  if (!canSwitchCamera()) return;
  try {
    if (videoDevices.length < 2) await refreshCameraList(true);
    if (videoDevices.length < 2) {
      $('hint').textContent = `検出されたカメラは ${videoDevices.length}台 のみです`;
      return;
    }
    const curIdx = videoDevices.findIndex((d) => d.deviceId === selectedDeviceId);
    const nextIdx = (curIdx + 1) % videoDevices.length;
    selectedDeviceId = videoDevices[nextIdx].deviceId;
    $('cameraSelect').value = selectedDeviceId;
    storeSet('komaclip_camera_id', selectedDeviceId);
    if (isRecording && isPaused) {
      prevLuma = null;
    }

    if (previewStream) {
      stopPreviewStream(false);
      await togglePreviewCamera();
    } else {
      $('hint').textContent = `カメラを切り替えました (${nextIdx + 1}/${videoDevices.length}): ${getSelectedCameraLabel()}`;
    }
  } catch (e) {
    setBadge('error', 'エラー');
    setStageGlow('error');
    $('hint').textContent = `カメラ切替エラー: ${e.message}`;
  }
});

if (navigator.mediaDevices?.addEventListener) {
  navigator.mediaDevices.addEventListener('devicechange', () => {
    refreshCameraList(false).catch(() => {});
  });
}

// ===== Camera Control (60fps Framing Preview & Strict Selected-Camera Capture) =====
function stopPreviewStream(restoreLastShot = true) {
  if (previewStream) {
    previewStream.getTracks().forEach((t) => t.stop());
    previewStream = null;
  }
  $('preview').srcObject = null;
  $('connectCamBtn').textContent = '画角確認 60fps（ON）';
  if (restoreLastShot && lastShotUrl) {
    $('lastShotImg').style.display = 'block';
    $('placeholder').style.display = 'none';
  }
}

async function openCameraStream(idealFps = 30) {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('このブラウザまたは非HTTPS環境ではカメラAPIを利用できません');
  }
  const base = Number($('resSelect').value || 854);
  const idealW = base >= 1920 ? 1920 : 1280;
  const idealH = base >= 1920 ? 1080 : 720;

  const videoConstraints = {
    width: { ideal: idealW },
    height: { ideal: idealH },
    frameRate: { ideal: idealFps }
  };
  if (selectedDeviceId) {
    videoConstraints.deviceId = { exact: selectedDeviceId };
  }

  try {
    return await navigator.mediaDevices.getUserMedia({ video: videoConstraints, audio: false });
  } catch (err) {
    // If OverconstrainedError happens due to resolution/fps, keep the EXACT selected camera
    // and never silently switch to a different camera!
    if (selectedDeviceId && err.name === 'OverconstrainedError') {
      return await navigator.mediaDevices.getUserMedia({
        video: { deviceId: { exact: selectedDeviceId } },
        audio: false
      });
    }
    if (selectedDeviceId && (err.name === 'NotFoundError' || err.name === 'NotReadableError')) {
      throw new Error('選択中のカメラに接続できません（別のカメラへ自動切替せず停止しました）');
    }
    throw err;
  }
}

async function waitVideoReady(videoEl, timeoutMs = 6000) {
  const start = performance.now();
  while (videoEl.readyState < 2 || !videoEl.videoWidth || !videoEl.videoHeight) {
    if (performance.now() - start > timeoutMs) {
      throw new Error('カメラ映像の初期化がタイムアウトしました');
    }
    await workerSleep(80);
  }
}

async function togglePreviewCamera() {
  if (!canSwitchCamera()) return;
  if (previewStream) {
    stopPreviewStream(true);
    if (isRecording && isPaused) {
      setBadge('paused', '一時停止');
      setStageGlow('');
      $('hint').textContent = '画角確認を終了しました（一時停止中）';
    } else {
      setBadge('', '待機中');
      setStageGlow('');
      $('hint').textContent = '画角確認カメラを停止しました';
    }
    return;
  }
  try {
    $('hint').textContent = '60fps画角確認カメラを起動中...';
    previewStream = await openCameraStream(60);
    const preview = $('preview');
    preview.srcObject = previewStream;
    await preview.play();
    await waitVideoReady(preview, 4000);

    const track = previewStream.getVideoTracks()[0];
    const settings = track?.getSettings?.() || {};
    if (settings.deviceId && !selectedDeviceId) {
      selectedDeviceId = settings.deviceId;
      storeSet('komaclip_camera_id', settings.deviceId);
    }
    await refreshCameraList(false);

    const actualFps = settings.frameRate ? `${Math.round(settings.frameRate)}fps` : '60fps';
    $('lastShotImg').style.display = 'none';
    $('placeholder').style.display = 'none';
    $('camSleepBadge').style.display = 'none';
    $('connectCamBtn').textContent = '画角確認 60fps（OFF）';
    setStageGlow('');
    setBadge(isPaused ? 'paused' : '', isPaused ? `一時停止・画角確認 (${actualFps})` : `画角確認中 (${actualFps})`);
    $('hint').textContent = `画角確認中 (${actualFps}): ${getSelectedCameraLabel()}`;
  } catch (e) {
    stopPreviewStream(true);
    setBadge('error', 'エラー');
    setStageGlow('error');
    $('hint').textContent = `カメラ接続失敗: ${e.message}`;
  }
}
$('connectCamBtn').addEventListener('click', togglePreviewCamera);
$('heroCamBtn').addEventListener('click', togglePreviewCamera);

// ===== Lightweight Crop & Motion Detection (Supports both ImageBitmap and Video) =====
function drawCroppedSource(src, ctx, dstW, dstH) {
  const sw0 = src.videoWidth || src.width;
  const sh0 = src.videoHeight || src.height;
  if (!sw0 || !sh0) return false;
  const srcR = sw0 / sh0;
  const dstR = dstW / dstH;
  let sx = 0, sy = 0, sw = sw0, sh = sh0;
  if (srcR > dstR) { sw = sh0 * dstR; sx = (sw0 - sw) / 2; }
  else { sh = sw0 / dstR; sy = (sh0 - sh) / 2; }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'medium';
  ctx.drawImage(src, sx, sy, sw, sh, 0, 0, dstW, dstH);
  return true;
}

function evaluateMotion(src) {
  if (!drawCroppedSource(src, diffCtx, DIFF_W, DIFF_H)) {
    return { score: 100, luma: null };
  }
  const rgba = diffCtx.getImageData(0, 0, DIFF_W, DIFF_H).data;
  const pixels = DIFF_W * DIFF_H;
  const luma = new Uint8Array(pixels);
  let sum = 0;

  for (let p = 0, i = 0; p < pixels; p++, i += 4) {
    const y = (rgba[i] * 77 + rgba[i + 1] * 150 + rgba[i + 2] * 29) >> 8;
    luma[p] = y;
    if (prevLuma) sum += Math.abs(y - prevLuma[p]);
  }
  return { score: prevLuma ? sum / pixels : 100, luma };
}

async function grabFrameSourceFromStream(stream, fallbackVideo) {
  const track = stream.getVideoTracks()[0];
  if (!track || track.readyState !== 'live') {
    throw new Error('カメラストリームが有効ではありません');
  }
  if (typeof window.ImageCapture === 'function') {
    try {
      const ic = new window.ImageCapture(track);
      const bmp = await ic.grabFrame();
      if (bmp && bmp.width > 0 && bmp.height > 0) {
        return { source: bmp, cleanup: () => bmp.close() };
      }
      if (bmp) bmp.close();
    } catch {}
  }
  if (fallbackVideo) {
    if (fallbackVideo.paused) await fallbackVideo.play().catch(() => {});
    await waitVideoReady(fallbackVideo, 5000);
    return { source: fallbackVideo, cleanup: () => {} };
  }
  throw new Error('フレーム取得に失敗しました');
}

// ===== One-Shot Capture (Intermittent Camera Only + Silent Beep Keep-Alive) =====
async function captureOneShotBurst() {
  if (isCapturing || !isRecording || isPaused) return;
  isCapturing = true;

  let tempStream = null;
  let tempVideo = null;
  let grabbed = null;

  try {
    $('camSleepBadge').textContent = '撮影中...';
    $('camSleepBadge').style.display = 'block';

    tempVideo = document.createElement('video');
    tempVideo.muted = true;
    tempVideo.playsInline = true;
    tempStream = await openCameraStream(30);
    tempVideo.srcObject = tempStream;
    await tempVideo.play().catch(() => {});
    await waitVideoReady(tempVideo, 6000);

    const warmupMs = Number($('warmupMsSelect')?.value || 600);
    await workerSleep(warmupMs);
    if (!isRecording || isPaused) return;

    grabbed = await grabFrameSourceFromStream(tempStream, tempVideo);
    if (!isRecording || isPaused) return;

    const { score, luma } = evaluateMotion(grabbed.source);
    if (!luma) throw new Error('映像フレームの読み取りに失敗しました');

    // Clear any prior transient error glow once capture succeeds
    setBadge('recording', '録画中');
    setStageGlow('recording');

    const autoDrop = $('autoDropStillCheck').checked;
    const threshold = Number($('stillThreshold').value);

    if (autoDrop && prevLuma && score < threshold) {
      droppedStillCount++;
      updateStats(true);
      $('hint').textContent = `静止画像を破棄しました（差分 ${score.toFixed(1)} < ${threshold}）`;
      playStillAlertSound();
      return;
    }

    if (!drawCroppedSource(grabbed.source, capCtx, W, H)) {
      throw new Error('キャンバスへの描画に失敗しました');
    }
    prevLuma = luma;

    const blob = await new Promise((r) => capCanvas.toBlob(r, 'image/jpeg', 0.85));
    if (!blob || blob.size === 0) {
      throw new Error('JPEG画像の生成に失敗しました');
    }

    const frameElapsed = elapsedMs;
    let id = null;
    try {
      id = await storage.addFrame({ blob, elapsedMs: frameElapsed });
      await storage.saveMeta({ W, H, selectedRatio, elapsedMs: frameElapsed });
      $('dbStatus').textContent = `DB保存済 (${frames.length + 1}枚)`;
    } catch {
      $('dbStatus').textContent = 'メモリ保存中';
    }

    frames.push({ id, blob: id ? null : blob, excluded: false, elapsedMs: frameElapsed });

    if (lastShotUrl) URL.revokeObjectURL(lastShotUrl);
    lastShotUrl = URL.createObjectURL(blob);
    const imgEl = $('lastShotImg');
    imgEl.src = lastShotUrl;
    imgEl.style.display = 'block';
    $('placeholder').style.display = 'none';

    updateStats(true);
    if (isFilmstripOpen) renderFilmstrip();

    const nextSec = Math.round(currentIntervalMs / 1000);
    $('hint').textContent = `コマ #${frames.length} 保存完了（次回 約${nextSec}秒後）`;

    if (!$('powerSaveOverlay').classList.contains('active') && !document.hidden) {
      const fl = $('flash');
      fl.classList.remove('fire');
      void fl.offsetWidth;
      fl.classList.add('fire');
    }
  } catch (e) {
    setBadge('error', '撮影エラー');
    setStageGlow('error');
    $('hint').textContent = `撮影エラー: ${e.message}`;
  } finally {
    if (grabbed) grabbed.cleanup();
    if (tempStream) tempStream.getTracks().forEach((t) => t.stop());
    if (tempVideo) tempVideo.srcObject = null;
    if (isRecording && !isPaused) {
      const nextSec = Math.round(currentIntervalMs / 1000);
      $('camSleepBadge').textContent = `カメラ待機中（次回 ${nextSec}秒後）`;
      $('camSleepBadge').style.display = 'block';
    } else {
      $('camSleepBadge').style.display = 'none';
    }
    isCapturing = false;
  }
}

// ===== Recording Controls =====
function setCameraSwitchUiDisabled(disabled) {
  $('connectCamBtn').disabled = disabled;
  $('switchCamBtn').disabled = disabled;
  $('refreshCamListBtn').disabled = disabled;
  $('cameraSelect').disabled = disabled;
}

function setRecordingLockUi(recording, paused = false) {
  $('resSelect').disabled = recording;
  $('ratioGroup').querySelectorAll('.ratio-btn').forEach((b) => {
    b.disabled = recording;
  });
  // Allow camera selection & 60fps framing check when idle OR paused
  setCameraSwitchUiDisabled(recording && !paused);
}

$('startBtn').addEventListener('click', async () => {
  stopPreviewStream(false);

  // Wait briefly if a previous capture cleanup is still finishing
  const waitStart = performance.now();
  while (isCapturing && performance.now() - waitStart < 2000) {
    await new Promise((r) => setTimeout(r, 50));
  }

  try { await storage.clearAll(); } catch {}
  calcOutputSize();
  try { await storage.saveMeta({ W, H, selectedRatio, elapsedMs: 0 }); } catch {}

  if (lastShotUrl) { URL.revokeObjectURL(lastShotUrl); lastShotUrl = null; }
  $('lastShotImg').style.display = 'none';
  revokeExportedUrls();

  frames = [];
  selectedFrameKeys.clear();
  if (isFilmstripOpen) renderFilmstrip();

  droppedStillCount = 0;
  prevLuma = null;
  elapsedMs = 0;
  isRecording = true;
  isPaused = false;
  lastTick = Date.now();
  scheduleNextShot(lastTick);

  $('startBtn').disabled = true;
  setRecordingLockUi(true, false);
  $('pauseBtn').disabled = false;
  $('stopRecBtn').disabled = false;
  $('exportCard').style.display = 'none';
  $('downloadLinks').innerHTML = '';
  setBadge('recording', '録画中');
  setStageGlow('recording');
  updateStats(true);

  if ($('bgBeepKeepAliveCheck').checked) {
    startBgBeepKeepAlive();
  }
  await requestWakeLockSafe();

  startWorkerTimer();
  await captureOneShotBurst();
});

$('pauseBtn').addEventListener('click', () => {
  if (!isRecording) return;
  isPaused = !isPaused;
  $('pauseBtn').textContent = isPaused ? '再開' : '一時停止';

  if (isPaused) {
    setRecordingLockUi(true, true);
    setBadge('paused', '一時停止');
    setStageGlow('');
    $('camSleepBadge').style.display = 'none';
    $('hint').textContent = '一時停止中 — カメラの変更や「画角確認 60fps」が可能です';
  } else {
    stopPreviewStream(true);
    setRecordingLockUi(true, false);
    setBadge('recording', '録画中');
    setStageGlow('recording');
    if (bgAudioCtx && bgAudioCtx.state === 'suspended') {
      bgAudioCtx.resume().catch(() => {});
    }
    requestWakeLockSafe();
    lastTick = Date.now();
    scheduleNextShot(lastTick);
    $('hint').textContent = `録画を再開しました（カメラ: ${getSelectedCameraLabel()}）`;
  }
});

$('stopRecBtn').addEventListener('click', () => {
  isRecording = false;
  isPaused = false;
  stopWorkerTimer();
  stopPreviewStream(true);
  stopBgBeepKeepAlive();
  $('nextShotBar').style.width = '0%';
  $('shotBarRemain').textContent = '--';
  $('camSleepBadge').style.display = 'none';
  releaseWakeLockSafe();

  $('startBtn').disabled = false;
  setRecordingLockUi(false, false);
  $('pauseBtn').disabled = true;
  $('stopRecBtn').disabled = true;
  $('pauseBtn').textContent = '一時停止';
  setBadge('done', '撮影完了');
  setStageGlow('');
  updateIntervalNote();
  updateStats(true);
  updateRestoreButtonLabels(frames.length);

  const activeCount = getActiveFrames().length;
  if (activeCount >= 2) {
    $('exportCard').style.display = 'grid';
    $('hint').textContent = `撮影終了（有効 ${activeCount}枚 / 破棄 ${droppedStillCount}枚）。WebM書き出しが可能です。`;
  } else {
    $('hint').textContent = '有効コマが2枚未満のため動画化できません。';
  }
});

$('powerSaveBtn').addEventListener('click', () => $('powerSaveOverlay').classList.add('active'));
const exitPowerSave = () => $('powerSaveOverlay').classList.remove('active');
$('psExitBtn').addEventListener('click', exitPowerSave);
$('powerSaveOverlay').addEventListener('dblclick', exitPowerSave);

// ===== Streaming WebM Export (Does NOT auto-open filmstrip) =====
const setProgress = (active, label = '', pct = 0) => {
  $('progressWrap').classList.toggle('active', active);
  $('progressLabel').textContent = label;
  $('progressPct').textContent = `${Math.round(pct)}%`;
  $('progressFill').style.width = `${pct}%`;
};

$('exportWebmBtn').addEventListener('click', async () => {
  const activeFrames = getActiveFrames();
  if (activeFrames.length < 2) {
    $('hint').textContent = '書き出す有効コマが2枚以上必要です';
    return;
  }
  if (typeof MediaRecorder === 'undefined') {
    setBadge('error', '書き出し不可');
    setStageGlow('error');
    $('hint').textContent = 'このブラウザは MediaRecorder による WebM 書き出しに対応していません';
    return;
  }
  $('exportWebmBtn').disabled = true;
  $('exportCard').style.display = 'grid';

  const fps = getFps();
  const [comp, cctx] = makeCanvas(W, H);
  comp.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;pointer-events:none;';
  document.body.appendChild(comp);
  let stream = null;

  try {
    setProgress(true, 'WebM書き出し準備中...', 2);
    const mime = [
      'video/webm;codecs=vp9',
      'video/webm;codecs=vp8',
      'video/webm'
    ].find((m) => MediaRecorder.isTypeSupported(m)) || '';

    stream = comp.captureStream(fps);
    const rec = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: 5_000_000 } : {});
    const chunks = [];
    const done = new Promise((resolve, reject) => {
      rec.onstop = resolve;
      rec.onerror = (ev) => reject(ev.error || new Error('MediaRecorder エラーが発生しました'));
    });
    rec.ondataavailable = (e) => { if (e.data && e.data.size > 0) chunks.push(e.data); };

    rec.start();
    const delay = 1000 / fps;
    const t0 = performance.now();

    for (let i = 0; i < activeFrames.length; i++) {
      const blob = await loadFrameBlobSafe(activeFrames[i]);
      if (!blob) continue;

      const bmp = await createImageBitmap(blob);
      cctx.drawImage(bmp, 0, 0, W, H);
      bmp.close();

      setProgress(true, `WebM生成中... (${i + 1}/${activeFrames.length})`, ((i + 1) / activeFrames.length) * 96);

      const nextTarget = t0 + (i + 1) * delay;
      const waitMs = Math.max(0, nextTarget - performance.now());
      await new Promise((r) => setTimeout(r, waitMs));
    }

    await new Promise((r) => setTimeout(r, delay));
    rec.stop();
    await done;

    const outBlob = new Blob(chunks, { type: mime || 'video/webm' });
    if (outBlob.size === 0) throw new Error('WebMデータが0バイトになりました');

    const filename = buildExportFilename();
    const outUrl = URL.createObjectURL(outBlob);
    exportedUrls.push(outUrl);
    const a = Object.assign(document.createElement('a'), {
      className: 'dl-link',
      href: outUrl,
      download: filename,
      textContent: `${filename} をダウンロード (${(outBlob.size / 1024 / 1024).toFixed(2)} MB / ${activeFrames.length}コマ)`
    });
    $('downloadLinks').prepend(a);
    a.click();
    setBadge('done', 'WebM保存完了');
    setStageGlow('');
    $('hint').textContent = `WebMファイル（${filename}）を書き出しました。`;
  } catch (e) {
    setBadge('error', '書き出しエラー');
    setStageGlow('error');
    $('hint').textContent = `WebM書き出しエラー: ${e.message}`;
  } finally {
    if (stream) stream.getTracks().forEach((t) => t.stop());
    comp.remove();
    setProgress(false);
    $('exportWebmBtn').disabled = isRecording || getActiveFrames().length < 2;
  }
});

// ===== DB Restore, Clear & Startup =====
function updateRestoreButtonLabels(savedCount = 0) {
  $('heroRestoreBtn').textContent = savedCount > 0 ? `復元する (${savedCount}枚)` : '復元する';
  $('settingsRestoreDbBtn').textContent = savedCount > 0 ? `保存データを復元する (${savedCount}枚)` : '保存データを復元する';
}

async function restoreFromDb(closeSettingsAfter = false) {
  if (isRecording) {
    $('hint').textContent = '録画中は復元できません。先に撮影を終了してください。';
    return;
  }
  try {
    const restored = await restoreSummarySafe();
    if (!restored.frames || restored.frames.length === 0) {
      updateRestoreButtonLabels(0);
      $('hint').textContent = '復元できる保存データはありません';
      if (closeSettingsAfter) setSettingsOpen(false);
      return;
    }

    stopPreviewStream(false);
    frames = restored.frames;
    selectedFrameKeys.clear();
    if (isFilmstripOpen) renderFilmstrip();

    if (restored.meta) {
      if (restored.meta.selectedRatio) setRatio(restored.meta.selectedRatio);
      W = restored.meta.W || W;
      H = restored.meta.H || H;
      capCanvas.width = W;
      capCanvas.height = H;
      const longSide = String(Math.max(W, H));
      if (['854', '1280', '1920'].includes(longSide)) {
        $('resSelect').value = longSide;
      }
      elapsedMs = restored.meta.elapsedMs || 0;
    }
    if (restored.lastBlob) {
      if (lastShotUrl) URL.revokeObjectURL(lastShotUrl);
      lastShotUrl = URL.createObjectURL(restored.lastBlob);
      $('lastShotImg').src = lastShotUrl;
      $('lastShotImg').style.display = 'block';
      $('placeholder').style.display = 'none';
    } else {
      await refreshLastShotPreview();
    }
    updateStats(true);
    updateRestoreButtonLabels(frames.length);
    $('exportCard').style.display = getActiveFrames().length >= 2 ? 'grid' : 'none';
    $('dbStatus').textContent = `復元済 (${frames.length}枚)`;
    setBadge('done', '復元完了');
    setStageGlow('');
    $('hint').textContent = `保存データ（${frames.length}枚）を復元しました。WebM書き出しが可能です。`;
    if (closeSettingsAfter) setSettingsOpen(false);
  } catch (e) {
    setBadge('error', '復元エラー');
    setStageGlow('error');
    $('hint').textContent = `データ復元に失敗しました: ${e.message}`;
  }
}

$('heroRestoreBtn').addEventListener('click', () => restoreFromDb(false));
$('settingsRestoreDbBtn').addEventListener('click', () => restoreFromDb(true));

$('settingsClearDbBtn').addEventListener('click', async () => {
  const ok = await askConfirm('データ消去', '保存されている撮影データをすべて消去しますか？', '消去する');
  if (!ok) return;
  try { await storage.clearAll(); } catch {}
  frames = [];
  selectedFrameKeys.clear();
  if (isFilmstripOpen) setFilmstripOpen(false);
  droppedStillCount = 0;
  prevLuma = null;
  elapsedMs = 0;
  if (lastShotUrl) { URL.revokeObjectURL(lastShotUrl); lastShotUrl = null; }
  revokeExportedUrls();
  $('lastShotImg').style.display = 'none';
  $('placeholder').style.display = 'grid';
  $('exportCard').style.display = 'none';
  $('downloadLinks').innerHTML = '';
  updateStats(true);
  updateRestoreButtonLabels(0);
  setBadge('', '待機中');
  setStageGlow('');
  $('dbStatus').textContent = '消去済み';
  $('hint').textContent = '保存データをすべて消去しました';
  setSettingsOpen(false);
});

(async () => {
  try { await refreshCameraList(false); } catch {}
  try {
    const savedAlert = await storage.getAlertSound();
    if (savedAlert?.blob) {
      setStillAlertMediaBlob(savedAlert.blob, savedAlert.name);
    }
  } catch {}
  try {
    const restored = await restoreSummarySafe();
    const count = restored.frames?.length || 0;
    updateRestoreButtonLabels(count);
    if (count > 0) {
      $('hint').textContent = `未出力データ（${count}枚）があります。「復元する」ボタンからいつでも復元できます。`;
    }
  } catch (e) {
    console.warn('IndexedDB初期化スキップ:', e);
  }
})();

window.addEventListener('beforeunload', () => {
  stopWorkerTimer();
  stopPreviewStream(false);
  stopBgBeepKeepAlive();
  revokeFilmThumbs();
  revokeExportedUrls();
  if (lastShotUrl) URL.revokeObjectURL(lastShotUrl);
  if (stillAlertUrl) URL.revokeObjectURL(stillAlertUrl);
  releaseWakeLockSafe();
});