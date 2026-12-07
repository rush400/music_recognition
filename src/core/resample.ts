/** One output sample of the windowed-sinc resampler, reading input[0, len). */
function sampleAt(input: Float32Array, len: number, center: number, cutoff: number, support: number): number {
  const lo = Math.max(0, Math.ceil(center - support));
  const hi = Math.min(len - 1, Math.floor(center + support));
  let acc = 0;
  let wsum = 0;
  for (let j = lo; j <= hi; j++) {
    const x = (j - center) * cutoff;
    const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
    const win = 0.5 + 0.5 * Math.cos((Math.PI * (j - center)) / support);
    const w = sinc * win;
    acc += input[j] * w;
    wsum += w;
  }
  return wsum !== 0 ? acc / wsum : 0;
}

/**
 * Windowed-sinc resampler (Hann-windowed, with anti-alias cutoff when
 * downsampling). The browser path uses OfflineAudioContext; this one exists for
 * environments without Web Audio (tests, workers).
 */
export function resample(input: Float32Array, fromRate: number, toRate: number, halfTaps = 16): Float32Array {
  if (fromRate === toRate) return input.slice();
  const ratio = toRate / fromRate;
  const outLen = Math.floor(input.length * ratio);
  const out = new Float32Array(outLen);
  const cutoff = Math.min(1, ratio); // normalized to input Nyquist
  const support = halfTaps / cutoff;
  for (let i = 0; i < outLen; i++) out[i] = sampleAt(input, input.length, i / ratio, cutoff, support);
  return out;
}

/**
 * Incremental version of `resample` for live input: each push only computes the
 * output samples whose full filter support has now arrived, so the cost per push
 * is proportional to the new audio, not the whole recording. Output matches
 * `resample` except for the final few samples, which wait for more input.
 */
export class StreamResampler {
  private input = new Float32Array(1 << 16);
  private inputLen = 0;
  private out = new Float32Array(1 << 14);
  private outLen = 0;
  private readonly ratio: number;
  private readonly cutoff: number;
  private readonly support: number;

  constructor(
    readonly fromRate: number,
    readonly toRate: number,
    halfTaps = 16,
  ) {
    this.ratio = toRate / fromRate;
    this.cutoff = Math.min(1, this.ratio);
    this.support = halfTaps / this.cutoff;
  }

  /** Appends input and returns all output so far (a view, valid until the next push). */
  push(chunk: Float32Array): Float32Array {
    this.input = grow(this.input, this.inputLen + chunk.length);
    this.input.set(chunk, this.inputLen);
    this.inputLen += chunk.length;

    if (this.fromRate === this.toRate) return this.input.subarray(0, this.inputLen);

    // Output i is final once center + support reaches the last input sample.
    const ready = Math.max(0, Math.floor((this.inputLen - 1 - this.support) * this.ratio) + 1);
    const end = Math.min(ready, Math.floor(this.inputLen * this.ratio));
    if (end > this.outLen) {
      this.out = grow(this.out, end);
      for (let i = this.outLen; i < end; i++) {
        this.out[i] = sampleAt(this.input, this.inputLen, i / this.ratio, this.cutoff, this.support);
      }
      this.outLen = end;
    }
    return this.out.subarray(0, this.outLen);
  }

  /** Seconds of input received. */
  get durationSec(): number {
    return this.inputLen / this.fromRate;
  }
}

function grow(buf: Float32Array, need: number): Float32Array {
  if (need <= buf.length) return buf;
  let size = buf.length;
  while (size < need) size *= 2;
  const next = new Float32Array(size);
  next.set(buf);
  return next;
}

/** Averages planar channels (e.g. AudioBuffer.getChannelData) to mono. */
export function downmix(channels: Float32Array[]): Float32Array {
  if (channels.length === 1) return channels[0].slice();
  const n = channels[0].length;
  const out = new Float32Array(n);
  for (const ch of channels) for (let i = 0; i < n; i++) out[i] += ch[i];
  for (let i = 0; i < n; i++) out[i] /= channels.length;
  return out;
}
