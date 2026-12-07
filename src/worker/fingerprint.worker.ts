import { SAMPLE_RATE } from '../core/config';
import { analyze, fingerprint, type Analysis } from '../core/fingerprint';
import { resample, StreamResampler } from '../core/resample';
import type { FingerprintRequest, FingerprintResponse, WireDetail } from './protocol';

/** Live mic streams: raw audio is resampled as it arrives so each analysis only pays for new audio. */
const streams = new Map<number, StreamResampler>();

function toWire(a: Analysis): WireDetail {
  const peaks = new Uint32Array(a.peaks.length * 2);
  a.peaks.forEach((p, i) => {
    peaks[2 * i] = p.t;
    peaks[2 * i + 1] = p.f;
  });
  return { spec: a.spec.data, numFrames: a.spec.numFrames, numBins: a.spec.numBins, peaks };
}

function reply(res: FingerprintResponse): void {
  if (!res.ok) {
    self.postMessage(res);
    return;
  }
  const transfer: Transferable[] = [res.hashes.buffer, res.times.buffer];
  if (res.detail) transfer.push(res.detail.spec.buffer, res.detail.peaks.buffer);
  self.postMessage(res, { transfer });
}

self.onmessage = (e: MessageEvent<FingerprintRequest>) => {
  const req = e.data;
  if (req.kind === 'close') {
    streams.delete(req.streamId);
    return;
  }
  try {
    if (req.kind === 'fingerprint') {
      const { pcm, sampleRate } = req;
      const mono = sampleRate === SAMPLE_RATE ? pcm : resample(pcm, sampleRate, SAMPLE_RATE);
      const durationSec = pcm.length / sampleRate;
      if (req.detail) {
        const a = analyze(mono);
        reply({ id: req.id, ok: true, ...a.fp, durationSec, detail: toWire(a) });
      } else {
        reply({ id: req.id, ok: true, ...fingerprint(mono), durationSec });
      }
      return;
    }
    let stream = streams.get(req.streamId);
    if (!stream) streams.set(req.streamId, (stream = new StreamResampler(req.sampleRate, SAMPLE_RATE)));
    // analyze() copies while normalizing, so passing the resampler's view is safe.
    const a = analyze(stream.push(req.append));
    reply({ id: req.id, ok: true, ...a.fp, durationSec: stream.durationSec, detail: toWire(a) });
  } catch (err) {
    reply({ id: req.id, ok: false, error: String(err) });
  }
};
