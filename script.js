const STORAGE_KEY = 'snore_logs_v2';

class SpanSnoreDetector {
  constructor(options = {}) {
    this.spanThreshold = options.spanThreshold ?? 6;
    this.minDurationMs = options.minDurationMs ?? 300;
    this.maxDurationMs = options.maxDurationMs ?? 15000; // 長い音も捨てにくくする
    this.minGapMs = options.minGapMs ?? 300;
    this.maxGapMs = options.maxGapMs ?? 8000;
    this.smoothAlpha = options.smoothAlpha ?? 0.35; // 0〜1: 大きいほど追従が速い
    this.onEvent = options.onEvent;
    this.onDebug = options.onDebug;

    this.audioCtx = null;
    this.stream = null;
    this.rafId = null;

    this.isRunning = false;
    this.smoothSpan = 0;
    this.activeStart = null;
    this.peakSpan = 0;
    this.lastEventEnd = null;
    this.lastDebugAt = 0;
  }

  async start() {
    if (!toggleBtn || !statusEl || !debugEl || !listEl || !spanRange || !spanValue) {
      console.error('DOM要素が見つかりません', {
        toggleBtn, statusEl, debugEl, listEl, spanRange, spanValue,
      });
    }

    toggleBtn?.addEventListener('click', async () => {
      statusEl.textContent = 'クリック検知...';
      if (!navigator.mediaDevices?.getUserMedia) {
        statusEl.textContent = 'この環境ではマイクAPIが使えません（HTTPS/localhostを確認）';
        return;
      }
      // 以下、既存の start() / stop() 処理
    });
    
    if (this.isRunning) return;

    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
      video: false,
    });

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    this.audioCtx = new AudioCtx();
    if (this.audioCtx.state === 'suspended') {
      await this.audioCtx.resume();
    }

    const source = this.audioCtx.createMediaStreamSource(this.stream);
    const analyser = this.audioCtx.createAnalyser();
    analyser.fftSize = 2048;
    source.connect(analyser);

    const data = new Uint8Array(analyser.fftSize);

    this.isRunning = true;
    this.smoothSpan = 0;
    this.activeStart = null;
    this.peakSpan = 0;
    this.lastDebugAt = 0;

    const tick = () => {
      if (!this.isRunning) return;

      analyser.getByteTimeDomainData(data);

      let minVal = 255;
      let maxVal = 0;
      for (let i = 0; i < data.length; i++) {
        const v = data[i];
        if (v < minVal) minVal = v;
        if (v > maxVal) maxVal = v;
      }

      const span = maxVal - minVal;
      this.smoothSpan =
        this.smoothSpan === 0
          ? span
          : this.smoothSpan * (1 - this.smoothAlpha) + span * this.smoothAlpha;

      // 瞬間ピークと平滑値の大きい方で判定（息継ぎのチラつきを軽減）
      const effectiveSpan = Math.max(span, this.smoothSpan * 0.9);
      const now = performance.now();
      const isLoud = effectiveSpan >= this.spanThreshold;

      if (isLoud) {
        if (this.activeStart === null) {
          this.activeStart = now;
          this.peakSpan = span;
        } else {
          this.peakSpan = Math.max(this.peakSpan, span);
        }
      } else if (this.activeStart !== null) {
        const duration = now - this.activeStart;
        if (duration >= this.minDurationMs && duration <= this.maxDurationMs) {
          this.recordEvent(this.activeStart, now, duration, this.peakSpan);
        }
        this.activeStart = null;
        this.peakSpan = 0;
      }

      if (now - this.lastDebugAt >= 150) {
        this.lastDebugAt = now;
        this.onDebug?.({
          span,
          smoothSpan: Number(this.smoothSpan.toFixed(1)),
          threshold: this.spanThreshold,
          peakSpan: this.peakSpan,
          ctxState: this.audioCtx?.state ?? 'none',
        });
      }

      this.rafId = requestAnimationFrame(tick);
    };

    tick();
  }

  recordEvent(startMs, endMs, durationMs, peakSpan) {
    const gapFromPrev = this.lastEventEnd !== null ? startMs - this.lastEventEnd : null;
    this.lastEventEnd = endMs;

    const event = {
      timestamp: new Date().toISOString(),
      durationMs: Math.round(durationMs),
      peakSpan,
      gapFromPrevMs: gapFromPrev !== null ? Math.round(gapFromPrev) : null,
      isPeriodic:
        gapFromPrev !== null &&
        gapFromPrev >= this.minGapMs &&
        gapFromPrev <= this.maxGapMs,
    };

    this.onEvent?.(event);
  }

  async stop() {
    this.isRunning = false;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    if (this.audioCtx) {
      await this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
  }
}

// --- UI / オフライン保存 ---
const toggleBtn = document.getElementById('toggleBtn');
const clearBtn = document.getElementById('clearBtn');
const statusEl = document.getElementById('status');
const debugEl = document.getElementById('debug');
const listEl = document.getElementById('list');
const spanRange = document.getElementById('spanRange');
const spanValue = document.getElementById('spanValue');

let wakeLock = null;
let logs = loadLogs();

spanValue.textContent = spanRange.value;

const detector = new SpanSnoreDetector({
  spanThreshold: Number(spanRange.value),
  onDebug: (info) => {
    debugEl.textContent =
      `span: ${info.span} | smooth: ${info.smoothSpan} | th: ${info.threshold} | peak: ${info.peakSpan} | state: ${info.ctxState}`;
  },
  onEvent: (event) => {
    logs.unshift(event);
    logs = logs.slice(0, 500);
    saveLogs(logs);
    renderList();
  },
});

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

function formatTime(isoString) {
  return new Date(isoString).toLocaleTimeString('ja-JP', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function renderList() {
  listEl.innerHTML = '';
  for (const item of logs) {
    const li = document.createElement('li');
    const periodicLabel = item.isPeriodic ? ' / 周期あり' : '';
    li.textContent = `${formatTime(item.timestamp)}（${item.durationMs}ms / 最大 span ${item.peakSpan}${periodicLabel}）`;
    listEl.appendChild(li);
  }
}

async function requestWakeLock() {
  if ('wakeLock' in navigator) {
    try {
      wakeLock = await navigator.wakeLock.request('screen');
    } catch {
      // 非対応や省電力モード時は無視
    }
  }
}

async function releaseWakeLock() {
  if (wakeLock) {
    await wakeLock.release().catch(() => {});
    wakeLock = null;
  }
}

spanRange.addEventListener('input', () => {
  const val = Number(spanRange.value);
  detector.spanThreshold = val;
  spanValue.textContent = String(val);
});

toggleBtn.addEventListener('click', async () => {
  if (!detector.isRunning) {
    try {
      statusEl.textContent = 'マイク許可を確認中...';
      await detector.start();
      await requestWakeLock();
      toggleBtn.textContent = '検知を停止';
      statusEl.textContent = '検知中（画面スリープ防止を試行中）';
    } catch (err) {
      statusEl.textContent = `開始できませんでした: ${err.message}`;
    }
  } else {
    await detector.stop();
    await releaseWakeLock();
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
  if (document.visibilityState === 'visible' && detector.isRunning) {
    await requestWakeLock();
    if (detector.audioCtx?.state === 'suspended') {
      await detector.audioCtx.resume().catch(() => {});
    }
  }
});

renderList();