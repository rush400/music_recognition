import { SAMPLE_RATE } from '../core/config';
import type { Analysis, Fingerprint } from '../core/fingerprint';
import type { Peak } from '../core/peaks';
import type { FingerprintRequest, FingerprintResponse, WireDetail } from './protocol';

/** An analysis plus how much audio it covers. */
export interface TimedAnalysis extends Analysis {
  durationSec: number;
}

type OkResponse = Extract<FingerprintResponse, { ok: true }>;

interface Pending {
  resolve: (res: OkResponse) => void;
  reject: (err: Error) => void;
}

function fromWire(res: OkResponse): TimedAnalysis {
  const d = res.detail as WireDetail;
  const peaks: Peak[] = new Array(d.peaks.length / 2);
  for (let i = 0; i < peaks.length; i++) peaks[i] = { t: d.peaks[2 * i], f: d.peaks[2 * i + 1] };
  return {
    spec: { data: d.spec, numFrames: d.numFrames, numBins: d.numBins },
    peaks,
    fp: { hashes: res.hashes, times: res.times },
    durationSec: res.durationSec,
  };
}

/** A live audio stream fingerprinted incrementally in the worker. */
export class StreamSession {
  constructor(
    private readonly worker: FingerprintWorker,
    private readonly streamId: number,
    private readonly sampleRate: number,
  ) {}

  /** Adds `append` (transferred) and analyzes everything streamed so far. */
  async analyze(append: Float32Array): Promise<TimedAnalysis> {
    return fromWire(
      await this.worker.request(
        { kind: 'stream', id: 0, streamId: this.streamId, sampleRate: this.sampleRate, append },
        [append.buffer],
      ),
    );
  }

  close(): void {
    this.worker.send({ kind: 'close', streamId: this.streamId });
  }
}

/** Runs fingerprint() off the main thread. Requests are answered in order. */
export class FingerprintWorker {
  private readonly worker = new Worker(new URL('./fingerprint.worker.ts', import.meta.url), { type: 'module' });
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private nextStreamId = 1;

  constructor() {
    this.worker.onmessage = (e: MessageEvent<FingerprintResponse>) => {
      const res = e.data;
      const p = this.pending.get(res.id);
      if (!p) return;
      this.pending.delete(res.id);
      if (res.ok) p.resolve(res);
      else p.reject(new Error(res.error));
    };
    this.worker.onerror = (e) => {
      const err = new Error(e.message || 'Fingerprint worker failed');
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
    };
  }

  /** @internal Sends a request that expects a reply; its id is assigned here. */
  request(req: Extract<FingerprintRequest, { id: number }>, transfer: Transferable[]): Promise<OkResponse> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ ...req, id }, transfer);
    });
  }

  /** @internal Sends a fire-and-forget message. */
  send(req: FingerprintRequest): void {
    this.worker.postMessage(req);
  }

  /** Fingerprints mono PCM, resampling first if needed. `pcm`'s buffer is transferred and becomes unusable. */
  async fingerprint(pcm: Float32Array, sampleRate = SAMPLE_RATE): Promise<Fingerprint> {
    const res = await this.request({ kind: 'fingerprint', id: 0, pcm, sampleRate, detail: false }, [pcm.buffer]);
    return { hashes: res.hashes, times: res.times };
  }

  /** Like fingerprint(), but also returns the spectrogram and peaks. */
  async analyze(pcm: Float32Array, sampleRate = SAMPLE_RATE): Promise<TimedAnalysis> {
    return fromWire(await this.request({ kind: 'fingerprint', id: 0, pcm, sampleRate, detail: true }, [pcm.buffer]));
  }

  /** Starts a live stream of mono PCM at `sampleRate`. */
  openStream(sampleRate: number): StreamSession {
    return new StreamSession(this, this.nextStreamId++, sampleRate);
  }
}
