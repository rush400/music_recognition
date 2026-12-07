import { FRAME_SEC, SAMPLE_RATE, WINDOW_SIZE } from '../core/config';
import type { Fingerprint } from '../core/fingerprint';
import { unpackHash } from '../core/hash';
import type { Peak } from '../core/peaks';
import type { Spectrogram } from '../core/stft';

/** What to draw: the clip's analysis, plus the library song it's being compared with. */
export interface SpectrogramFrame {
  spec: Spectrogram;
  peaks: Peak[];
  fp: Fingerprint;
  /** Seconds spanned by the x axis (the clip fills it left to right). */
  windowSec: number;
  compare: {
    /** The song's constellation, sorted by time. */
    songPeaks: Peak[];
    /** Song frame = clip frame + offsetFrames. */
    offsetFrames: number;
    /** Indices of clip hashes that line up with the song at this offset. */
    aligned: number[];
  } | null;
}

/** Shown frequency range, in STFT bins (~43 Hz to ~5.5 kHz), on a log scale. */
const BIN_LO = 4;
const BIN_HI = 512;
const HZ_PER_BIN = SAMPLE_RATE / WINDOW_SIZE;

const COLORS = {
  bg: '#0c0a14',
  grid: 'rgba(255,255,255,0.10)',
  label: 'rgba(255,255,255,0.55)',
  peak: 'rgba(255,255,255,0.75)',
  aligned: '#4ade80',
  pair: 'rgba(74,222,128,0.3)',
  song: '#38bdf8',
  now: 'rgba(255,255,255,0.6)',
};

/** Dark-purple → magenta → orange ramp, capped short of white so markers stay readable. */
const LUT = (() => {
  const stops: [number, number, number, number][] = [
    [0, 12, 10, 20],
    [0.3, 60, 15, 90],
    [0.55, 150, 35, 110],
    [0.8, 225, 95, 60],
    [1, 245, 180, 70],
  ];
  const lut = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) {
    const x = i / 255;
    let s = 0;
    while (s < stops.length - 2 && x > stops[s + 1][0]) s++;
    const [x0, r0, g0, b0] = stops[s];
    const [x1, r1, g1, b1] = stops[s + 1];
    const u = (x - x0) / (x1 - x0);
    lut[3 * i] = r0 + (r1 - r0) * u;
    lut[3 * i + 1] = g0 + (g1 - g0) * u;
    lut[3 * i + 2] = b0 + (b1 - b0) * u;
  }
  return lut;
})();

const LOG_LO = Math.log(BIN_LO);
const LOG_SPAN = Math.log(BIN_HI) - LOG_LO;
/** 0 at BIN_LO, 1 at BIN_HI. */
const freqPos = (bin: number) => (Math.log(Math.max(bin, BIN_LO)) - LOG_LO) / LOG_SPAN;

/** Draws a clip's spectrogram with its constellation peaks, and how they line up with a library song. */
export class SpectrogramView {
  private readonly ctx: CanvasRenderingContext2D;
  private readonly heat = document.createElement('canvas');
  private frame: SpectrogramFrame | null = null;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d')!;
    new ResizeObserver(() => this.resize()).observe(canvas);
  }

  render(frame: SpectrogramFrame): void {
    this.frame = frame;
    this.paintHeat(frame.spec);
    this.draw();
  }

  clear(): void {
    this.frame = null;
    this.draw();
  }

  private resize(): void {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(this.canvas.clientWidth * dpr);
    const h = Math.round(this.canvas.clientHeight * dpr);
    if (w === this.canvas.width && h === this.canvas.height) return;
    this.canvas.width = w;
    this.canvas.height = h;
    this.draw();
  }

  /** Renders the spectrogram at native time resolution and log-spaced rows into the offscreen canvas. */
  private paintHeat(spec: Spectrogram): void {
    const { data, numFrames, numBins } = spec;
    const rows = 160;
    if (numFrames === 0) {
      this.heat.width = 0;
      return;
    }
    // Bin range per row; row 0 is the top (highest frequency).
    const rowLo = new Int32Array(rows);
    const rowHi = new Int32Array(rows);
    for (let r = 0; r < rows; r++) {
      const top = 1 - r / rows;
      const bottom = 1 - (r + 1) / rows;
      const hi = Math.exp(LOG_LO + top * LOG_SPAN);
      const lo = Math.exp(LOG_LO + bottom * LOG_SPAN);
      rowLo[r] = Math.min(numBins - 1, Math.floor(lo));
      rowHi[r] = Math.min(numBins - 1, Math.max(rowLo[r], Math.ceil(hi) - 1));
    }
    let max = 1e-6;
    for (let i = 0; i < data.length; i++) if (data[i] > max) max = data[i];

    this.heat.width = numFrames;
    this.heat.height = rows;
    const hctx = this.heat.getContext('2d')!;
    const img = hctx.createImageData(numFrames, rows);
    const px = img.data;
    for (let t = 0; t < numFrames; t++) {
      const row = t * numBins;
      for (let r = 0; r < rows; r++) {
        let v = 0;
        for (let k = rowLo[r]; k <= rowHi[r]; k++) if (data[row + k] > v) v = data[row + k];
        const x = Math.min(1, v / max);
        const c = Math.round(x * x * 255) * 3; // squared: keeps the noise floor dark
        const o = (r * numFrames + t) * 4;
        px[o] = LUT[c];
        px[o + 1] = LUT[c + 1];
        px[o + 2] = LUT[c + 2];
        px[o + 3] = 255;
      }
    }
    hctx.putImageData(img, 0, 0);
  }

  private draw(): void {
    const { ctx, canvas } = this;
    const W = canvas.width;
    const H = canvas.height;
    if (W === 0 || H === 0) return;
    const dpr = window.devicePixelRatio || 1;
    ctx.fillStyle = COLORS.bg;
    ctx.fillRect(0, 0, W, H);

    const f = this.frame;
    const windowSec = f?.windowSec ?? 1;
    const windowFrames = windowSec / FRAME_SEC;
    const x = (t: number) => (t / windowFrames) * W;
    const y = (bin: number) => H - freqPos(bin) * H;

    if (f && this.heat.width > 0) {
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(this.heat, 0, 0, x(f.spec.numFrames), H);
    }

    // Grid: frequency lines and time ticks.
    ctx.font = `${10 * dpr}px system-ui, sans-serif`;
    ctx.lineWidth = dpr;
    for (const [hz, label] of [
      [100, '100 Hz'],
      [1000, '1 kHz'],
      [4000, '4 kHz'],
    ] as const) {
      const yy = Math.round(y(hz / HZ_PER_BIN)) + 0.5;
      ctx.strokeStyle = COLORS.grid;
      ctx.beginPath();
      ctx.moveTo(0, yy);
      ctx.lineTo(W, yy);
      ctx.stroke();
      ctx.fillStyle = COLORS.label;
      ctx.fillText(label, 4 * dpr, yy - 3 * dpr);
    }
    const step = windowSec > 20 ? 10 : windowSec > 6 ? 5 : 1;
    ctx.textAlign = 'center';
    for (let s = step; s < windowSec; s += step) {
      ctx.fillStyle = COLORS.label;
      ctx.fillText(`${s}s`, x(s / FRAME_SEC), H - 4 * dpr);
    }
    ctx.textAlign = 'start';

    if (!f) return;
    const nowX = x(f.spec.numFrames);

    // Library song's peaks at the matched offset: rings, dimmer past "now" (what should come next).
    if (f.compare) {
      const { songPeaks, offsetFrames } = f.compare;
      const from = lowerBound(songPeaks, offsetFrames);
      const to = lowerBound(songPeaks, offsetFrames + windowFrames);
      ctx.strokeStyle = COLORS.song;
      ctx.lineWidth = 1.25 * dpr;
      const r = 3.5 * dpr;
      for (const pass of [0, 1]) {
        ctx.globalAlpha = pass === 0 ? 0.85 : 0.3;
        ctx.beginPath();
        for (let i = from; i < to; i++) {
          const p = songPeaks[i];
          const px = x(p.t - offsetFrames);
          if ((px <= nowX) !== (pass === 0)) continue;
          if (p.f < BIN_LO) continue;
          const py = y(p.f);
          ctx.moveTo(px + r, py);
          ctx.arc(px, py, r, 0, Math.PI * 2);
        }
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }

    // Aligned hashes: link anchor → target and remember both peaks.
    const alignedPeaks = new Set<number>();
    if (f.compare && f.compare.aligned.length) {
      ctx.strokeStyle = COLORS.pair;
      ctx.lineWidth = dpr;
      ctx.beginPath();
      for (const i of f.compare.aligned) {
        const { f1, f2, dt } = unpackHash(f.fp.hashes[i]);
        const t = f.fp.times[i];
        alignedPeaks.add(t * 1024 + f1);
        alignedPeaks.add((t + dt) * 1024 + f2);
        ctx.moveTo(x(t), y(f1));
        ctx.lineTo(x(t + dt), y(f2));
      }
      ctx.stroke();
    }

    // Clip peaks: white dots, green when part of an aligned hash.
    for (const aligned of [false, true]) {
      ctx.fillStyle = aligned ? COLORS.aligned : COLORS.peak;
      const r = (aligned ? 2.6 : 1.6) * dpr;
      ctx.beginPath();
      for (const p of f.peaks) {
        if (p.f < BIN_LO || alignedPeaks.has(p.t * 1024 + p.f) !== aligned) continue;
        const px = x(p.t);
        const py = y(p.f);
        ctx.moveTo(px + r, py);
        ctx.arc(px, py, r, 0, Math.PI * 2);
      }
      ctx.fill();
    }

    // "Now" line at the end of the audio so far.
    if (nowX < W - 1) {
      ctx.strokeStyle = COLORS.now;
      ctx.lineWidth = dpr;
      ctx.beginPath();
      ctx.moveTo(Math.round(nowX) + 0.5, 0);
      ctx.lineTo(Math.round(nowX) + 0.5, H);
      ctx.stroke();
    }
  }
}

/** First index whose peak time is ≥ t. */
function lowerBound(peaks: Peak[], t: number): number {
  let lo = 0;
  let hi = peaks.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (peaks[mid].t < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
