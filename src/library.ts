import { peaksFromFingerprint, type Fingerprint } from './core/fingerprint';
import { alignedHashes, InMemoryIndex, match, type MatchResult } from './core/matcher';
import type { Peak } from './core/peaks';

export interface Song {
  id: number;
  name: string;
  durationSec: number;
  hashCount: number;
}

export interface Identification {
  result: MatchResult;
  /** The matched song, or null when `result.matched` is false. */
  song: Song | null;
}

/** The user's songs plus the fingerprint index they are matched against. */
export class Library {
  private readonly index = new InMemoryIndex();
  private readonly songs = new Map<number, Song>();
  private readonly fingerprints = new Map<number, Fingerprint>();
  /** Constellations rebuilt from fingerprints on first use (only needed for the visualizer). */
  private readonly peakCache = new Map<number, Peak[]>();
  private nextId = 1;

  add(name: string, durationSec: number, fp: Fingerprint): Song {
    const song: Song = { id: this.nextId++, name, durationSec, hashCount: fp.hashes.length };
    this.songs.set(song.id, song);
    this.fingerprints.set(song.id, fp);
    this.index.add(song.id, fp);
    return song;
  }

  /** Re-adds a previously saved song under its original id. */
  restore(song: Song, fp: Fingerprint): void {
    this.songs.set(song.id, { ...song });
    this.fingerprints.set(song.id, fp);
    this.index.add(song.id, fp);
    this.nextId = Math.max(this.nextId, song.id + 1);
  }

  remove(id: number): void {
    if (!this.songs.delete(id)) return;
    this.fingerprints.delete(id);
    this.peakCache.delete(id);
    this.index.remove(id);
  }

  get(id: number): Song | undefined {
    return this.songs.get(id);
  }

  /** The song's constellation peaks, sorted by time (empty for unknown ids). */
  peaks(id: number): Peak[] {
    let peaks = this.peakCache.get(id);
    if (!peaks) {
      const fp = this.fingerprints.get(id);
      if (!fp) return [];
      this.peakCache.set(id, (peaks = peaksFromFingerprint(fp)));
    }
    return peaks;
  }

  /** Indices of `clip` hashes that line up with song `id` at `offsetFrames`. */
  alignedHashes(clip: Fingerprint, id: number, offsetFrames: number): number[] {
    return alignedHashes(this.index, clip, id, offsetFrames);
  }

  list(): Song[] {
    return [...this.songs.values()];
  }

  get size(): number {
    return this.songs.size;
  }

  identify(clip: Fingerprint): Identification {
    const result = match(this.index, clip);
    const song = result.matched && result.best ? (this.songs.get(result.best.songId) ?? null) : null;
    return { result, song };
  }
}
