import { describe, expect, it } from 'vitest';
import { MIN_ALIGNED, SAMPLE_RATE } from '../src/core/config';
import { analyze, fingerprint, peaksFromFingerprint } from '../src/core/fingerprint';
import { alignedHashes, InMemoryIndex, match } from '../src/core/matcher';
import { resample, StreamResampler } from '../src/core/resample';
import { cut, synthSong } from './helpers/synth';

describe('StreamResampler', () => {
  it('matches batch resampling when fed in uneven chunks', () => {
    const rate = 48000;
    const input = resample(synthSong(7, 3), SAMPLE_RATE, rate);
    const stream = new StreamResampler(rate, SAMPLE_RATE);
    let out = new Float32Array(0);
    for (let at = 0, n = 1; at < input.length; at += n, n = (n * 7 + 1000) % 6000) {
      out = stream.push(input.subarray(at, at + n)).slice();
    }
    const batch = resample(input, rate, SAMPLE_RATE);
    // Only the last few samples (still waiting on filter support) may be missing.
    expect(batch.length - out.length).toBeLessThan(20);
    for (let i = 0; i < out.length; i++) expect(out[i]).toBeCloseTo(batch[i], 6);
    expect(stream.durationSec).toBeCloseTo(input.length / rate, 9);
  });

  it('passes audio through when rates already match', () => {
    const stream = new StreamResampler(SAMPLE_RATE, SAMPLE_RATE);
    stream.push(new Float32Array([1, 2]));
    expect([...stream.push(new Float32Array([3]))]).toEqual([1, 2, 3]);
  });
});

describe('analyze', () => {
  it('produces the same hashes as fingerprint()', () => {
    const pcm = synthSong(3, 8);
    const a = analyze(pcm);
    const fp = fingerprint(pcm);
    expect(a.fp.hashes).toEqual(fp.hashes);
    expect(a.fp.times).toEqual(fp.times);
    expect(a.spec.numFrames).toBeGreaterThan(0);
  });

  it('recovers every peak that took part in a hash from the fingerprint alone', () => {
    const a = analyze(synthSong(4, 8));
    const recovered = peaksFromFingerprint(a.fp);
    const all = new Set(a.peaks.map((p) => p.t * 1024 + p.f));
    expect(recovered.length).toBeGreaterThan(a.peaks.length * 0.8);
    for (const p of recovered) expect(all.has(p.t * 1024 + p.f)).toBe(true);
    for (let i = 1; i < recovered.length; i++) expect(recovered[i].t).toBeGreaterThanOrEqual(recovered[i - 1].t);
  });
});

describe('alignedHashes', () => {
  it('returns the clip hashes behind the winning score, and none for other songs', () => {
    const index = new InMemoryIndex();
    const songs = [synthSong(20, 30), synthSong(21, 30)];
    songs.forEach((s, i) => index.add(i, fingerprint(s)));
    const clip = fingerprint(cut(songs[1], 9.3, 8));
    const r = match(index, clip);
    expect(r.best?.songId).toBe(1);
    const hits = alignedHashes(index, clip, 1, r.best!.offsetFrames);
    expect(hits.length).toBeGreaterThanOrEqual(MIN_ALIGNED);
    expect(hits.length).toBeLessThanOrEqual(r.best!.score);
    expect(alignedHashes(index, clip, 0, r.best!.offsetFrames).length).toBeLessThan(MIN_ALIGNED / 2);
  });
});
