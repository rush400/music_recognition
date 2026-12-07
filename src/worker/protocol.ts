/** Messages between FingerprintWorker and fingerprint.worker.ts. */
export type FingerprintRequest =
  | {
      kind: 'fingerprint';
      id: number;
      /** Mono PCM (transferred, so the sender's copy is detached). */
      pcm: Float32Array;
      /** Rate of `pcm`; resampled to SAMPLE_RATE in the worker if different. */
      sampleRate: number;
      /** Also return the spectrogram and peaks. */
      detail: boolean;
    }
  | {
      /** Appends audio to a live stream and analyzes everything received so far. */
      kind: 'stream';
      id: number;
      streamId: number;
      sampleRate: number;
      /** New mono PCM since the last request on this stream (transferred). */
      append: Float32Array;
    }
  | { kind: 'close'; streamId: number };

export interface WireDetail {
  /** Row-major log-magnitude spectrogram, [frame * numBins + bin]. */
  spec: Float32Array;
  numFrames: number;
  numBins: number;
  /** Peaks as interleaved [t, f, t, f, ...]. */
  peaks: Uint32Array;
}

export type FingerprintResponse =
  | { id: number; ok: true; hashes: Uint32Array; times: Uint32Array; durationSec: number; detail?: WireDetail }
  | { id: number; ok: false; error: string };
