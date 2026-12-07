import {
  FAN_OUT,
  TARGET_DF_MAX,
  TARGET_DT_MAX,
  TARGET_DT_MIN,
} from './config';
import { packHash, unpackHash } from './hash';
import { findPeaks, type Peak } from './peaks';
import { stft, type Spectrogram } from './stft';

export interface Fingerprint {
  /** Packed (f1, f2, dt) hashes. */
  hashes: Uint32Array;
  /** Anchor time (STFT frame) for each hash, parallel to `hashes`. */
  times: Uint32Array;
}

/** Scales a copy of the signal to peak amplitude 1 (no-op for silence). */
export function normalize(pcm: Float32Array): Float32Array {
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) {
    const a = Math.abs(pcm[i]);
    if (a > peak) peak = a;
  }
  const out = new Float32Array(pcm.length);
  if (peak === 0) return out;
  const g = 1 / peak;
  for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] * g;
  return out;
}

/** Pairs each anchor with up to FAN_OUT later peaks inside the target zone. */
export function pairPeaks(peaks: Peak[]): Fingerprint {
  const hashes: number[] = [];
  const times: number[] = [];
  for (let i = 0; i < peaks.length; i++) {
    const a = peaks[i];
    let paired = 0;
    for (let j = i + 1; j < peaks.length && paired < FAN_OUT; j++) {
      const b = peaks[j];
      const dt = b.t - a.t;
      if (dt > TARGET_DT_MAX) break;
      if (dt < TARGET_DT_MIN) continue;
      if (Math.abs(b.f - a.f) > TARGET_DF_MAX) continue;
      hashes.push(packHash(a.f, b.f, dt));
      times.push(a.t);
      paired++;
    }
  }
  return { hashes: Uint32Array.from(hashes), times: Uint32Array.from(times) };
}

/** Every intermediate of the pipeline, for visualizing what the matcher sees. */
export interface Analysis {
  spec: Spectrogram;
  /** Constellation peaks, sorted by (t, f). */
  peaks: Peak[];
  fp: Fingerprint;
}

/** Full pipeline, keeping the spectrogram and peaks along with the hashes. */
export function analyze(pcm: Float32Array): Analysis {
  const spec = stft(normalize(pcm));
  const peaks = findPeaks(spec);
  return { spec, peaks, fp: pairPeaks(peaks) };
}

/** Full pipeline: mono PCM at SAMPLE_RATE → constellation hashes. */
export function fingerprint(pcm: Float32Array): Fingerprint {
  return analyze(pcm).fp;
}

/**
 * Recovers a song's constellation from its stored hashes (each hash names its
 * anchor and target peak). Peaks that never made it into a hash are lost, but
 * those are exactly the ones matching can't use anyway. Sorted by (t, f).
 */
export function peaksFromFingerprint(fp: Fingerprint): Peak[] {
  const seen = new Set<number>();
  const peaks: Peak[] = [];
  const add = (t: number, f: number) => {
    const key = t * 1024 + f;
    if (seen.has(key)) return;
    seen.add(key);
    peaks.push({ t, f });
  };
  for (let i = 0; i < fp.hashes.length; i++) {
    const { f1, f2, dt } = unpackHash(fp.hashes[i]);
    add(fp.times[i], f1);
    add(fp.times[i] + dt, f2);
  }
  return peaks.sort((a, b) => a.t - b.t || a.f - b.f);
}
