  const STORAGE_KEY = 'snore_logs_v1';

  class SnoreDetector {
    constructor(options = {}) {
      this.noiseFloor = 0.01;
      this.snrMultiplier = options.snrMultiplier ?? 3.5;
      this.minThreshold = options.minThreshold ?? 0.002;
      this.minDurationMs = options.minDurationMs ?? 400;
      this.maxDurationMs = options.maxDurationMs ?? 4000;
      this.minGapMs = options.minGapMs ?? 300;
      this.maxGapMs = options.maxGapMs ?? 8000;
      this.onEvent = options.onEvent;
      // ●--- SnoreDetector 側（constructor に追加）---
      this.onDebug = options.onDebug;
      this.lastDebugAt = 0;
      this.smoothRms = 0;

      this.audioCtx = null;
      this.stream = null;
      this.rafId = null;
      this.activeStart = null;
      this.peakRms = 0;
      this.lastEventEnd = null;
      this.isRunning = false;
    }

    async start() {
      if (this.isRunning) return;

      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
        video: false,
      });

      this.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      if (this.audioCtx.state === 'suspended') {
        await this.audioCtx.resume();
      }
      const source = this.audioCtx.createMediaStreamSource(this.stream);
      const gainNode = this.audioCtx.createGain();
      gainNode.gain.value = 30; // 端末に合わせて 5〜30 で調整

      const analyser = this.audioCtx.createAnalyser();
      analyser.fftSize = 2048;

      source.connect(gainNode);
      gainNode.connect(analyser);

      const data = new Uint8Array(analyser.fftSize);
      const freqData = new Uint8Array(analyser.frequencyBinCount);

      this.isRunning = true;
      this.activeStart = null;
      this.peakRms = 0;

      const tick = () => {
        if (!this.isRunning) return;

        analyser.getByteTimeDomainData(data);
        analyser.getByteFrequencyData(freqData);

        // tick() 内（data 取得後）
        let minVal = 255;
        let maxVal = 0;
        let sumSq = 0;
        for (let i = 0; i < data.length; i++) {
          const v = data[i];
          if (v < minVal) minVal = v;
          if (v > maxVal) maxVal = v;
          const norm = (v - 128) / 128;
          sumSq += norm * norm;
        }
        const rms = Math.sqrt(sumSq / data.length);
        
        this.smoothRms = this.smoothRms * 0.7 + rms * 0.3; // 少しなだらかにする
        const level = Math.max(rms, this.smoothRms);      // 瞬間ピークも逃しにくくする

        const lowMidRatio = this.calcLowMidRatio(freqData, this.audioCtx.sampleRate);
        const now = performance.now();

        // 例: floor * snrMultiplier が大きくなりすぎないよう、まずは倍率を弱める前提にする
        const dynamicThreshold = Math.max(
          this.noiseFloor * this.snrMultiplier,
          this.minThreshold
        );

        // 切り分け中は ratio 条件を緩めるか外して確認すると原因が追いやすい
        const isLoud = level >= dynamicThreshold;

        
        // 約150msごとにデバッグ情報を通知
        if (now - this.lastDebugAt > 150) {
          this.lastDebugAt = now;
          this.onDebug?.({
            rms: Number(rms.toFixed(4)),
            threshold: Number(dynamicThreshold.toFixed(4)),
            lowMidRatio: Number(lowMidRatio.toFixed(2)),
            noiseFloor: Number(this.noiseFloor.toFixed(4)),
            span: maxVal - minVal,
            ctxState: this.audioCtx?.state ?? 'none',
          });
        }

        if (isLoud) {
          if (this.activeStart === null) {
            this.activeStart = now;
            this.peakRms = level;
          } else {
            this.peakRms = Math.max(this.peakRms, level);
          }
        } else {
          if (this.activeStart !== null) {
            const duration = now - this.activeStart;
            if (duration >= this.minDurationMs && duration <= this.maxDurationMs) {
              this.recordEvent(this.activeStart, now, duration, this.peakRms);
            }
            this.activeStart = null;
            this.peakRms = 0;
          }
          this.noiseFloor = this.noiseFloor * 0.995 + rms * 0.005;
        }

        this.rafId = requestAnimationFrame(tick);
      };

      tick();
    }

    calcLowMidRatio(freqData, sampleRate) {
      const nyquist = sampleRate / 2;
      const binHz = nyquist / freqData.length;
      const start = Math.floor(100 / binHz);
      const end = Math.min(freqData.length - 1, Math.ceil(1500 / binHz));

      let bandSum = 0;
      let totalSum = 0;
      for (let i = 0; i < freqData.length; i++) {
        totalSum += freqData[i];
        if (i >= start && i <= end) bandSum += freqData[i];
      }
      return totalSum > 0 ? bandSum / totalSum : 0;
    }

    recordEvent(startMs, endMs, durationMs, peakRms) {
      const gapFromPrev = this.lastEventEnd ? startMs - this.lastEventEnd : null;
      this.lastEventEnd = endMs;

      const event = {
        timestamp: new Date().toISOString(),
        durationMs: Math.round(durationMs),
        peakRms: Number(peakRms.toFixed(4)),
        gapFromPrevMs: gapFromPrev ? Math.round(gapFromPrev) : null,
        isPeriodic:
          gapFromPrev !== null &&
          gapFromPrev >= this.minGapMs &&
          gapFromPrev <= this.maxGapMs,
      };

      this.onEvent?.(event);
    }

    async stop() {
      this.isRunning = false;
      if (this.rafId) cancelAnimationFrame(this.rafId);
      this.stream?.getTracks().forEach((t) => t.stop());
      this.stream = null;
      if (this.audioCtx) {
        await this.audioCtx.close();
        this.audioCtx = null;
      }
    }
  }

  // --- UI / オフライン保存 ---
  const toggleBtn = document.getElementById('toggleBtn');
  const clearBtn = document.getElementById('clearBtn');
  const statusEl = document.getElementById('status');
  const listEl = document.getElementById('list');
  const snrRange = document.getElementById('snrRange');
  const snrValue = document.getElementById('snrValue');
  // ●
  const debugEl = document.getElementById('debug');

  let wakeLock = null;
  let logs = loadLogs();

  const detector = new SnoreDetector({
    snrMultiplier: Number(snrRange.value),
    minThreshold: 0.003,
    onDebug: (info) => {
      // 例: 音を出した瞬間の min/max/state を確認
      debugEl.textContent =
        `rms: ${info.rms} | th: ${info.threshold} | span: ${info.span} | state: ${info.ctxState}`;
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
      li.textContent = `${formatTime(item.timestamp)}（${item.durationMs}ms / 最大 ${item.peakRms}${periodicLabel}）`;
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

  snrRange.addEventListener('input', () => {
    const val = Number(snrRange.value);
    detector.snrMultiplier = val;
    snrValue.textContent = val.toFixed(1);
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

  // タブ再表示時に Wake Lock を再取得
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState === 'visible' && detector.isRunning) {
      await requestWakeLock();
    }
  });

  // 初期描画
  renderList();