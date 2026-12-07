import './style.css';
import { decodeFile, excerpt } from './audio/decode';
import { MicRecorder } from './audio/mic';
import { MIN_ALIGNED } from './core/config';
import { Library, type Identification, type Song } from './library';
import { SongStore } from './storage';
import { SpectrogramView } from './ui/spectrogram';
import { FingerprintWorker, type TimedAnalysis } from './worker/client';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const dropZone = $<HTMLLabelElement>('drop-zone');
const songInput = $<HTMLInputElement>('song-input');
const songList = $<HTMLUListElement>('song-list');
const libraryEmpty = $<HTMLParagraphElement>('library-empty');
const storageNote = $<HTMLParagraphElement>('storage-note');
const identifyForm = $<HTMLFormElement>('identify-form');
const clipInput = $<HTMLInputElement>('clip-input');
const clipStart = $<HTMLInputElement>('clip-start');
const clipLength = $<HTMLInputElement>('clip-length');
const identifyButton = $<HTMLButtonElement>('identify-button');
const resultBox = $<HTMLDivElement>('result');
const logoButton = $<HTMLButtonElement>('logo-button');
const logoStatus = $<HTMLParagraphElement>('logo-status');
const listenView = $<HTMLDivElement>('listen-view');
const libraryView = $<HTMLDivElement>('library-view');
const libraryCount = $<HTMLParagraphElement>('library-count');
const vizPanel = $<HTMLDivElement>('viz');
const vizStats = $<HTMLParagraphElement>('viz-stats');
const vizCandidates = $<HTMLOListElement>('viz-candidates');

/** Listening: first match attempt, then every CHECK_EVERY_SEC until MAX_SEC. */
const LISTEN_FIRST_CHECK_SEC = 4;
const LISTEN_CHECK_EVERY_SEC = 2;
const LISTEN_MAX_SEC = 15;
/** How often the live spectrogram (and the candidate race) refreshes while listening. */
const VIZ_REFRESH_MS = 300;
/** Candidates shown under the spectrogram. */
const VIZ_CANDIDATES = 3;

const library = new Library();
const worker = new FingerprintWorker();
const spectrogram = new SpectrogramView($<HTMLCanvasElement>('viz-canvas'));
/** Songs still being decoded/fingerprinted, so Identify waits for them. */
let busy = 0;
/** The active mic session, or null when not listening. */
let recorder: MicRecorder | null = null;
/** Where the library is saved, or null if this browser won't let us (it then lasts until reload). */
let store: SongStore | null = null;
/** True while the saved library is being read at startup. */
let loadingLibrary = false;
/** True while a file is being identified. */
let identifying = false;

/** What the logo button shows; the logo spins in every state but idle and disabled. */
type LogoState = 'listening' | 'identifying' | 'loading' | 'disabled' | 'idle';

function formatTime(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function stripExtension(name: string): string {
  return name.replace(/\.[^.]+$/, '');
}

function listeningText(rec: MicRecorder): string {
  return `Listening… ${Math.floor(rec.durationSec)} s · tap to stop`;
}

/** Two screens, picked by the URL hash so the back button works: listen (default) and #library. */
function showView(): void {
  const onLibrary = location.hash === '#library';
  listenView.hidden = onLibrary;
  libraryView.hidden = !onLibrary;
  window.scrollTo(0, 0);
}

function updateControls(): void {
  libraryEmpty.hidden = songList.children.length > 0;
  libraryCount.textContent =
    library.size === 0 ? 'Your library is empty' : `${library.size} ${library.size === 1 ? 'song' : 'songs'} in your library`;
  const notReady = library.size === 0 || busy > 0;
  identifyButton.disabled = notReady || recorder !== null || identifying;

  const state: LogoState = recorder
    ? 'listening'
    : identifying
      ? 'identifying'
      : busy > 0
        ? 'loading'
        : library.size === 0
          ? 'disabled'
          : 'idle';
  logoButton.dataset.state = state;
  logoButton.disabled = state !== 'idle' && state !== 'listening';
  logoButton.setAttribute('aria-label', recorder ? 'Stop listening' : 'Identify song');
  logoButton.setAttribute('aria-busy', String(state !== 'idle' && state !== 'disabled'));
  if (recorder) logoStatus.textContent = listeningText(recorder);
  else if (identifying) logoStatus.textContent = 'Identifying…';
  else if (busy > 0) logoStatus.textContent = loadingLibrary ? 'Loading your library…' : 'Adding songs…';
  else if (library.size === 0) logoStatus.textContent = 'Add songs to your library to start';
  else logoStatus.textContent = 'Tap to identify';
}

function renderSong(item: HTMLLIElement, song: Song): void {
  item.className = 'song';
  item.replaceChildren();
  const name = document.createElement('span');
  name.className = 'song-name';
  name.textContent = song.name;
  const meta = document.createElement('span');
  meta.className = 'song-meta';
  meta.textContent = `${formatTime(song.durationSec)} · ${song.hashCount.toLocaleString()} hashes`;
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'icon-button';
  remove.textContent = '×';
  remove.title = `Remove ${song.name}`;
  remove.setAttribute('aria-label', `Remove ${song.name}`);
  remove.onclick = () => {
    library.remove(song.id);
    store?.delete(song.id).catch((err) => console.error('Could not delete saved song', err));
    item.remove();
    updateControls();
  };
  item.append(name, meta, remove);
}

function renderSongStatus(item: HTMLLIElement, name: string, status: string, isError = false): void {
  item.className = isError ? 'song song-error' : 'song song-pending';
  item.replaceChildren();
  const nameEl = document.createElement('span');
  nameEl.className = 'song-name';
  nameEl.textContent = name;
  const meta = document.createElement('span');
  meta.className = 'song-meta';
  meta.textContent = status;
  item.append(nameEl, meta);
  if (isError) {
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'icon-button';
    dismiss.textContent = '×';
    dismiss.setAttribute('aria-label', `Dismiss ${name}`);
    dismiss.onclick = () => {
      item.remove();
      updateControls();
    };
    item.append(dismiss);
  }
}

async function addSongs(files: File[]): Promise<void> {
  const audio = files.filter((f) => f.type.startsWith('audio/') || f.type === '');
  const items = audio.map((file) => {
    const item = document.createElement('li');
    renderSongStatus(item, stripExtension(file.name), 'Waiting…');
    songList.append(item);
    return item;
  });
  busy += audio.length;
  updateControls();

  // One at a time: decoding is memory-hungry and the worker is single-threaded anyway.
  for (const [i, file] of audio.entries()) {
    const item = items[i];
    const name = stripExtension(file.name);
    try {
      renderSongStatus(item, name, 'Decoding…');
      const { pcm, durationSec } = await decodeFile(file);
      renderSongStatus(item, name, 'Fingerprinting…');
      const fp = await worker.fingerprint(pcm);
      const song = library.add(name, durationSec, fp);
      renderSong(item, song);
      store?.put(song, fp).catch((err) => {
        console.error('Could not save song', err);
        item.querySelector('.song-meta')!.textContent += ' · not saved';
      });
    } catch (err) {
      console.error(err);
      renderSongStatus(item, name, 'Could not read this file', true);
    } finally {
      busy--;
      updateControls();
    }
  }
}

function showResult({ result, song }: Identification, offsetLabel = 'Clip starts at'): void {
  resultBox.hidden = false;
  resultBox.replaceChildren();
  const title = document.createElement('p');
  title.className = 'result-title';
  const detail = document.createElement('p');
  detail.className = 'result-detail';
  if (song) {
    resultBox.className = 'result result-match';
    title.textContent = song.name;
    detail.textContent = `${offsetLabel} ${formatTime(result.offsetSec)} · ${Math.round(result.confidence * 100)}% confidence`;
  } else {
    resultBox.className = 'result result-none';
    title.textContent = 'No match';
    detail.textContent = 'What it heard doesn’t match any song in your library.';
  }
  const stats = document.createElement('p');
  stats.className = 'result-stats';
  stats.textContent = result.best
    ? `Aligned hits: ${result.best.score} · strongest competitor: ${result.runnerUpScore}`
    : 'No shared hashes with the library.';
  resultBox.append(title, detail, stats);
}

/** Shows the clip's spectrogram and peaks, compared against the best-scoring library song. */
function renderViz(a: TimedAnalysis, { result }: Identification, windowSec: number): void {
  vizPanel.hidden = false;
  const best = result.best;
  const aligned = best ? library.alignedHashes(a.fp, best.songId, best.offsetFrames) : [];
  spectrogram.render({
    ...a,
    windowSec,
    compare: best ? { songPeaks: library.peaks(best.songId), offsetFrames: best.offsetFrames, aligned } : null,
  });

  const counts = `${a.peaks.length.toLocaleString()} peaks · ${a.fp.hashes.length.toLocaleString()} hashes`;
  const bestName = best ? library.get(best.songId)?.name : undefined;
  vizStats.textContent = best && bestName
    ? `${counts} · ${aligned.length} line up with “${bestName}” at ${formatTime(result.offsetSec)}`
    : `${counts} · nothing in your library shares these yet`;

  const shown = result.candidates.slice(0, VIZ_CANDIDATES);
  const scale = Math.max(MIN_ALIGNED * 1.5, shown[0]?.score ?? 0);
  vizCandidates.replaceChildren(
    ...shown.map((c, i) => {
      const item = document.createElement('li');
      item.className = 'candidate' + (i === 0 ? (result.matched ? ' candidate-match' : ' candidate-lead') : '');
      const name = document.createElement('span');
      name.className = 'candidate-name';
      name.textContent = library.get(c.songId)?.name ?? 'Removed song';
      const score = document.createElement('span');
      score.className = 'candidate-score';
      score.textContent = String(c.score);
      const bar = document.createElement('span');
      bar.className = 'candidate-bar';
      const fill = document.createElement('span');
      fill.className = 'candidate-fill';
      fill.style.display = 'block';
      fill.style.width = `${(100 * c.score) / scale}%`;
      const threshold = document.createElement('span');
      threshold.className = 'candidate-threshold';
      threshold.style.left = `${(100 * MIN_ALIGNED) / scale}%`;
      threshold.title = `${MIN_ALIGNED} aligned hits needed for a match`;
      bar.append(fill, threshold);
      item.append(name, score, bar);
      return item;
    }),
  );
}

function hideViz(): void {
  vizPanel.hidden = true;
  spectrogram.clear();
}

function showMessage(text: string, isError = false): void {
  resultBox.hidden = false;
  resultBox.className = isError ? 'result result-error' : 'result';
  resultBox.replaceChildren(Object.assign(document.createElement('p'), { textContent: text }));
}

async function identify(): Promise<void> {
  const file = clipInput.files?.[0];
  if (!file) return;
  const start = Number(clipStart.value) || 0;
  const length = Number(clipLength.value) || 10;
  identifying = true;
  resultBox.hidden = true;
  hideViz();
  updateControls();
  try {
    const { pcm, durationSec } = await decodeFile(file);
    if (start >= durationSec) {
      showMessage(`Start is past the end of the file (${formatTime(durationSec)}).`, true);
      return;
    }
    const a = await worker.analyze(excerpt(pcm, start, length));
    const id = library.identify(a.fp);
    renderViz(a, id, a.durationSec);
    showResult(id);
  } catch (err) {
    console.error(err);
    showMessage('Could not read this file.', true);
  } finally {
    identifying = false;
    updateControls();
  }
}

function micErrorMessage(err: unknown): string {
  const name = err instanceof DOMException ? err.name : '';
  if (name === 'NotAllowedError') return 'Microphone access was blocked. Allow it in your browser’s site settings and try again.';
  if (name === 'NotFoundError') return 'No microphone was found.';
  if (name === 'NotReadableError') return 'The microphone is in use by another app.';
  return 'Could not start the microphone.';
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function drawLevel(rec: MicRecorder): void {
  if (recorder !== rec) return;
  // The record and the title's waveform both move with the mic.
  document.documentElement.style.setProperty('--level', rec.level.toFixed(3));
  logoButton.style.setProperty('--level', rec.level.toFixed(3));
  logoStatus.textContent = listeningText(rec);
  requestAnimationFrame(() => drawLevel(rec));
}

function stopListening(): void {
  recorder?.stop();
  recorder = null;
  logoButton.style.setProperty('--level', '0');
  document.documentElement.style.setProperty('--level', '0');
  updateControls();
}

/**
 * Records from the mic, streams it to the worker, and re-matches everything heard
 * so far every VIZ_REFRESH_MS to drive the live spectrogram. The verdict is only
 * checked at LISTEN_FIRST_CHECK_SEC and then every LISTEN_CHECK_EVERY_SEC: it stops
 * early once two checks in a row agree on the same song (one lucky match on a
 * short clip isn't trusted); otherwise gives the final verdict at LISTEN_MAX_SEC.
 */
/** Last LED hue, so each new pick is clearly different. */
let ledHue = Math.floor(Math.random() * 360);

/** Picks a fresh colour for the page-edge LEDs and the record's glow (fades in via CSS). */
function pickLedColor(): void {
  ledHue = (ledHue + 60 + Math.floor(Math.random() * 240)) % 360;
  document.documentElement.style.setProperty('--led', `hsl(${ledHue} 95% 60%)`);
}

async function listen(): Promise<void> {
  pickLedColor();
  resultBox.hidden = true;
  let rec: MicRecorder;
  try {
    rec = await MicRecorder.start();
  } catch (err) {
    console.error(err);
    showMessage(micErrorMessage(err), true);
    return;
  }
  recorder = rec;
  updateControls();
  drawLevel(rec);
  hideViz();

  const stream = worker.openStream(rec.sampleRate);
  let sent = 0;
  let checkAt = LISTEN_FIRST_CHECK_SEC;
  let previousSongId: number | null = null;
  try {
    while (recorder === rec) {
      await delay(VIZ_REFRESH_MS);
      if (recorder !== rec) return;
      const chunk = rec.samples(sent);
      sent += chunk.length;
      const a = await stream.analyze(chunk);
      if (recorder !== rec) return;
      const id = library.identify(a.fp);
      renderViz(a, id, LISTEN_MAX_SEC);

      if (a.durationSec < checkAt) continue;
      const last = checkAt >= LISTEN_MAX_SEC;
      if (last || (id.song && id.song.id === previousSongId)) {
        showResult(id, 'You started listening at');
        return;
      }
      previousSongId = id.song?.id ?? null;
      checkAt = Math.min(LISTEN_MAX_SEC, checkAt + LISTEN_CHECK_EVERY_SEC);
    }
  } catch (err) {
    console.error(err);
    showMessage('Something went wrong while listening.', true);
  } finally {
    stream.close();
    if (recorder === rec) stopListening();
  }
}

logoButton.addEventListener('click', () => {
  if (recorder) stopListening();
  else void listen();
});

songInput.addEventListener('change', () => {
  void addSongs([...(songInput.files ?? [])]);
  songInput.value = '';
});

dropZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropZone.classList.add('drop-active');
});
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drop-active'));
dropZone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropZone.classList.remove('drop-active');
  void addSongs([...(e.dataTransfer?.files ?? [])]);
});

identifyForm.addEventListener('submit', (e) => {
  e.preventDefault();
  void identify();
});

/** Loads the saved library. Identify stays disabled until it's in. */
async function loadLibrary(): Promise<void> {
  busy++;
  loadingLibrary = true;
  libraryEmpty.textContent = 'Loading your library…';
  updateControls();
  try {
    store = await SongStore.open();
    for (const { hashes, times, ...song } of await store.getAll()) {
      library.restore(song, { hashes, times });
      const item = document.createElement('li');
      renderSong(item, song);
      songList.append(item);
    }
  } catch (err) {
    console.error('Library storage unavailable', err);
    storageNote.hidden = false;
  } finally {
    libraryEmpty.textContent = 'No songs yet.';
    loadingLibrary = false;
    busy--;
    updateControls();
  }
}

window.addEventListener('hashchange', showView);
pickLedColor();
showView();
void loadLibrary();
