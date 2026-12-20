const STORAGE_KEY = 'snore_logs_v3';

const toggleBtn = document.getElementById('toggleBtn');
const clearBtn = document.getElementById('clearBtn');
const statusEl = document.getElementById('status');
const debugEl = document.getElementById('debug');
const listEl = document.getElementById('list');
const spanRange = document.getElementById('spanRange');
const spanValue = document.getElementById('spanValue');

let audioCtx = null;
let stream = null;
let rafId = null;
let wakeLock = null;
let isRunning = false;

let activeStart = null;
let lastDebugAt = 0;
let logs = loadLogs();

spanValue.textContent = spanRange.value;
renderList();

function getSpan(data) {
  let min = 255;
  let max = 0;
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return max - min;
}

function tick(analyser, data) {
  if (!isRunning) return;

  analyser.getByteTimeDomainData(data);
  const span = getSpan(data);
  const threshold = Number(spanRange.value);
  const now = performance.now();

  if (span >= threshold) {
    if (activeStart === null) activeStart = now;
  } else if (activeStart !== null) {
    const durationMs = Math.round(now - activeStart);
    if (durationMs >= 200) {
      logs.unshift({
        timestamp: new Date().toISOString(),
        durationMs,
      });
      logs = logs.slice(0, 500);
      saveLogs(logs);
      renderList();
    }
    activeStart = null;
  }

  if (now - lastDebugAt >= 150) {
    lastDebugAt = now;
    debugEl.textContent = `span: ${span}`;
  }

  rafId = requestAnimationFrame(() => tick(analyser, data));
}

async function start() {
  stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    video: false,
  });

  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  audioCtx = new AudioCtx();
  if (audioCtx.state === 'suspended') await audioCtx.resume();

  const analyser = audioCtx.createAnalyser();
  analyser.fftSize = 2048;
  audioCtx.createMediaStreamSource(stream).connect(analyser);

  const data = new Uint8Array(analyser.fftSize);
  isRunning = true;
  activeStart = null;
  tick(analyser, data);

  if ('wakeLock' in navigator) {
    wakeLock = await navigator.wakeLock.request('screen').catch(() => null);
  }
}

async function stop() {
  isRunning = false;
  cancelAnimationFrame(rafId);
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  await audioCtx?.close().catch(() => {});
  audioCtx = null;
  await wakeLock?.release().catch(() => {});
  wakeLock = null;
}

function loadLogs() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
  } catch {
    return [];
  }
}

function saveLogs(items) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
}

function renderList() {
  listEl.innerHTML = '';
  for (const item of logs) {
    const time = new Date(item.timestamp).toLocaleTimeString('ja-JP', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    const li = document.createElement('li');
    li.textContent = `${time}（${item.durationMs}ms）`;
    listEl.appendChild(li);
  }
}

spanRange.addEventListener('input', () => {
  spanValue.textContent = spanRange.value;
});

toggleBtn.addEventListener('click', async () => {
  if (!isRunning) {
    try {
      statusEl.textContent = 'マイク許可を確認中...';
      await start();
      toggleBtn.textContent = '検知を停止';
      statusEl.textContent = '検知中';
    } catch (err) {
      statusEl.textContent = `開始できませんでした: ${err.message}`;
    }
  } else {
    await stop();
    toggleBtn.textContent = '検知を開始';
    statusEl.textContent = '停止中';
  }
});

clearBtn.addEventListener('click', () => {
  logs = [];
  saveLogs(logs);
  renderList();
});

document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible' && isRunning) {
    if (audioCtx?.state === 'suspended') await audioCtx.resume().catch(() => {});
    if ('wakeLock' in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen').catch(() => null);
    }
  }
});