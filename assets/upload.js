// Adding photos from the page.
//
// Everything happens in this browser: reading where and when each photo was taken,
// naming the place, making a thumbnail and a display copy (all other metadata is
// dropped), and encrypting them with the map's key. The encrypted files are then
// committed to the GitHub repo that serves this site, using a token that is itself
// stored encrypted in data/upload.bin. Same formats as tools/build.py.

import { gps as readGps, parse as readExif } from '../vendor/exifr.js';
import * as vault from './vault.js';

const THUMB = 256;
const FULL = 2000;
const PER_COMMIT = 12;
const RAW = 'application/vnd.github.raw';
const API = (location.hostname === 'localhost' && window.__githubApi) || 'https://api.github.com';
const DEFAULT_TITLE = 'Every place we’ve met';

export class UploadError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code; // 'token' | 'denied' | 'network' | 'busy' | 'github' | 'unreadable'
  }
}

/* ---------------------------------------------------------------- GitHub -- */

function base64(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(s);
}

async function eachLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// GitHub allows about 80 writes a minute and 500 an hour through its API
// (its "secondary rate limit"). Writes are spaced out to stay under the first;
// when GitHub still asks for a pause, we wait and carry on.
const WRITE_GAP = 900;
let nextWrite = 0;
async function paceWrite() {
  const now = Date.now();
  const wait = Math.max(0, nextWrite - now);
  nextWrite = Math.max(now, nextWrite) + WRITE_GAP;
  if (wait) await sleep(wait);
}

function pauseFor(res, pauses) {
  const after = Number(res.headers.get('retry-after'));
  if (after > 0) return after;
  const reset = Number(res.headers.get('x-ratelimit-reset'));
  if (res.headers.get('x-ratelimit-remaining') === '0' && reset) return Math.max(1, Math.ceil(reset - Date.now() / 1000) + 1);
  return Math.min(300, 45 * 2 ** pauses); // 45 s, 90 s, 3 min, then 5 min
}

export class Repo {
  constructor(token, name) {
    this.token = token.trim();
    this.name = name;
    this.onPause = null; // (seconds) => void, while waiting on GitHub
    this.log = []; // GitHub's last few refusals, shown in the page when something fails
    this.keyOk = null; // set once the key has been checked after a refusal
  }

  // After a refusal, is the key itself still good? One read tells us.
  async checkKey() {
    try {
      const res = await fetch(`${API}/repos/${this.name}`, {
        cache: 'no-store',
        headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
      });
      if (res.status === 401) return 'token';
      if (res.status === 403 || res.status === 404) return 'denied';
      return res.ok ? 'ok' : 'unknown';
    } catch {
      return 'unknown';
    }
  }

  async call(method, path, body, accept) {
    const payload = body ? JSON.stringify(body) : undefined;
    // separate counts, so a dropped connection doesn't make a later pause longer
    let drops = 0;
    let pauses = 0;
    let failures = 0;
    for (;;) {
      if (method !== 'GET') await paceWrite();
      let res;
      try {
        res = await fetch(`${API}/repos/${this.name}${path}`, {
          method,
          cache: 'no-store',
          headers: {
            Authorization: `Bearer ${this.token}`,
            Accept: accept || 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            ...(payload ? { 'Content-Type': 'application/json' } : {}),
          },
          body: payload,
        });
      } catch {
        if (drops < 7) {
          await sleep(Math.min(30000, 2000 * 2 ** drops++)); // 2, 4, 8, 16, 30, 30, 30 s
          continue;
        }
        throw new UploadError('network');
      }
      if (res.ok) {
        if (accept === RAW) return new Uint8Array(await res.arrayBuffer());
        return res.status === 204 ? null : res.json();
      }
      let message = '';
      try {
        const text = await res.clone().text();
        try {
          message = JSON.parse(text).message || '';
        } catch {
          message = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140); // not JSON: an edge or proxy page
        }
      } catch {}
      this.log = [...this.log, `${res.status} ${method} ${path.split('?')[0] || '/'}${payload ? ` (${(payload.length / 1e6).toFixed(1)} MB)` : ''}: ${message || 'no message'}`].slice(-6);
      // GitHub's ways of saying "slow down": 429, a 403 about rate limits, or a 422 on a write it calls spam.
      const writing = method !== 'GET' && !path.startsWith('/git/refs');
      const limited =
        res.status === 429 ||
        (res.status === 403 && (/rate limit|abuse/i.test(message) || res.headers.get('x-ratelimit-remaining') === '0')) ||
        (res.status === 422 && writing && /spam|rate|limit|try again/i.test(message));
      if (limited && pauses < 10) {
        const seconds = Math.min(3900, pauseFor(res, pauses++));
        this.onPause?.(seconds);
        await sleep(seconds * 1000);
        this.onPause?.(0);
        continue;
      }
      if ((res.status >= 500 || res.status === 408 || (res.status === 422 && writing)) && failures < 6) {
        await sleep(Math.min(30000, 3000 * 2 ** failures++));
        continue;
      }
      // A write refused as if the key were wrong, while the same key reads fine: not a key
      // problem (GitHub does this under load, and with some large requests). Pause and retry.
      if ([401, 403, 404].includes(res.status) && writing && failures < 3) {
        const key = await this.checkKey();
        if (key === 'ok' || key === 'unknown') {
          this.keyOk = key === 'ok';
          const seconds = 15 * 2 ** failures++; // 15, 30, 60 s
          this.onPause?.(seconds);
          await sleep(seconds * 1000);
          this.onPause?.(0);
          continue;
        }
      }
      const code =
        this.keyOk && [401, 403, 404].includes(res.status) ? 'github' // the key works, so say what GitHub said instead
        : res.status === 401 ? 'token'
        : res.status === 403 || res.status === 404 ? 'denied'
        : (res.status === 409 || res.status === 422) && path.startsWith('/git/refs') ? 'conflict'
        : limited ? 'busy'
        : 'github';
      const err = new UploadError(code, `GitHub ${res.status} on ${method} ${path}: ${message}`);
      err.status = res.status;
      err.log = this.log;
      throw err;
    }
  }

  async branch() {
    if (!this._branch) this._branch = (await this.call('GET', '')).default_branch || 'main';
    return this._branch;
  }

  async blob(bytes) {
    return (await this.call('POST', '/git/blobs', { content: base64(bytes), encoding: 'base64' })).sha;
  }

  // Commits `files` on top of whatever is newest. `merge`, if given, rebuilds
  // data/manifest.bin from the repo's current copy at that moment, so two people
  // adding photos at the same time both keep theirs.
  async commit(files, message, merge, onBlob) {
    const branch = await this.branch();
    let sent = 0;
    const blobs = await eachLimit(files, 4, async (f) => {
      const sha = f.sha || (await this.blob(f.bytes));
      onBlob?.(++sent, files.length);
      return { path: f.path, sha };
    });
    for (let attempt = 0; attempt < 5; attempt++) {
      const head = (await this.call('GET', `/git/ref/heads/${branch}`)).object.sha;
      const base = (await this.call('GET', `/git/commits/${head}`)).tree.sha;
      const entries = [...blobs];
      if (merge) {
        let current = null;
        try {
          current = await this.call('GET', `/contents/data/manifest.bin?ref=${head}`, null, RAW);
        } catch (err) {
          if (err.status !== 404) throw err;
        }
        entries.push({ path: 'data/manifest.bin', sha: await this.blob(await merge(current)) });
      }
      const tree = await this.call('POST', '/git/trees', {
        base_tree: base,
        tree: entries.map((e) => ({ path: e.path, mode: '100644', type: 'blob', sha: e.sha })),
      });
      const commit = await this.call('POST', '/git/commits', { message, tree: tree.sha, parents: [head] });
      try {
        await this.call('PATCH', `/git/refs/heads/${branch}`, { sha: commit.sha, force: false });
        return commit.sha;
      } catch (err) {
        if (err.code !== 'conflict') throw err;
        await new Promise((r) => setTimeout(r, 500 + attempt * 700));
      }
    }
    throw new UploadError('busy');
  }
}

/* --------------------------------------------------------- upload token -- */

export async function saveToken(key, repoName, token) {
  const repo = new Repo(token, repoName);
  const record = JSON.stringify({ token: repo.token, saved: new Date().toISOString() });
  const sealed = await vault.seal(key, new TextEncoder().encode(record));
  await repo.commit([{ path: 'data/upload.bin', bytes: sealed }], 'Let the map save photos');
  return repo;
}

/* ---------------------------------------------------------------- places -- */

let citiesJob = null;
function loadCities() {
  citiesJob ||= fetch('assets/cities.json')
    .then((r) => {
      if (!r.ok) throw new Error('cities');
      return r.json();
    })
    .then((d) => {
      const n = d.cities.length;
      const lat = new Float64Array(n);
      const lng = new Float64Array(n);
      d.cities.forEach((c, i) => {
        lat[i] = (c[3] * Math.PI) / 180;
        lng[i] = (c[4] * Math.PI) / 180;
      });
      return { ...d, lat, lng, km: new Float64Array(n) };
    });
  return citiesJob;
}

// The city a person would say they were in: a big city nearby beats a tiny one next door.
function placeName(geo, latDeg, lngDeg) {
  const la = (latDeg * Math.PI) / 180;
  const ln = (lngDeg * Math.PI) / 180;
  const cosLa = Math.cos(la);
  const { cities, km } = geo;
  let nearest = 0;
  for (let i = 0; i < cities.length; i++) {
    const a = Math.sin((geo.lat[i] - la) / 2) ** 2 + cosLa * Math.cos(geo.lat[i]) * Math.sin((geo.lng[i] - ln) / 2) ** 2;
    km[i] = 12742 * Math.asin(Math.min(1, Math.sqrt(a)));
    if (km[i] < km[nearest]) nearest = i;
  }
  const cc = cities[nearest][2];
  let best = nearest;
  let bestScore = -1;
  for (let i = 0; i < cities.length; i++) {
    if (km[i] < 35 && cities[i][2] === cc) {
      const score = cities[i][5] / (km[i] + 2) ** 2;
      if (score > bestScore) {
        bestScore = score;
        best = i;
      }
    }
  }
  const city = cities[best];
  const country = geo.countries[city[2]][1];
  let region = geo.regions[city[1]] || '';
  let place = city[0];
  if (km[nearest] > 80) place = region || country; // far from any town
  if (region === place || region === country || place === country) region = '';
  return { place, region, country };
}

/* ---------------------------------------------------------------- photos -- */

const isoTime = (s) => {
  const m = typeof s === 'string' && s.match(/(\d{4})[:-](\d{2})[:-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  return m && m[1] !== '0000' ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}` : null;
};

async function readMeta(buf) {
  let gps = null;
  let when = null;
  try {
    const g = await readGps(buf);
    if (g && Number.isFinite(g.latitude) && Number.isFinite(g.longitude) && !(g.latitude === 0 && g.longitude === 0)) {
      gps = { lat: g.latitude, lng: g.longitude };
    }
  } catch {}
  try {
    const m = await readExif(buf, { reviveValues: false });
    when = isoTime(m?.DateTimeOriginal) || isoTime(m?.CreateDate) || isoTime(m?.DateTime);
  } catch {}
  return { gps, when };
}

async function decode(file) {
  // An <img> applies the photo's rotation everywhere; then bitmaps; then a HEIC decoder
  // for browsers that can't open iPhone photos themselves (it's only downloaded then).
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    if (img.naturalWidth) return img;
  } catch {
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
  try {
    return await createImageBitmap(file);
  } catch {}
  const { heicTo, isHeic } = await import('../vendor/heic-to.js');
  if (await isHeic(file)) {
    const jpeg = await heicTo({ blob: file, type: 'image/jpeg', quality: 0.92 });
    return createImageBitmap(jpeg);
  }
  throw new UploadError('unreadable');
}

function canvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  return [c, ctx];
}

const jpeg = (c, quality) =>
  new Promise((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new UploadError('unreadable'))), 'image/jpeg', quality));

async function render(source) {
  const w0 = source.naturalWidth || source.width;
  const h0 = source.naturalHeight || source.height;
  const k = Math.min(1, FULL / Math.max(w0, h0));
  const w = Math.max(1, Math.round(w0 * k));
  const h = Math.max(1, Math.round(h0 * k));
  const [big, bigCtx] = canvas(w, h);
  bigCtx.drawImage(source, 0, 0, w, h);
  source.close?.();
  const side = Math.min(w, h);
  const [small, smallCtx] = canvas(THUMB, THUMB);
  smallCtx.drawImage(big, (w - side) / 2, (h - side) * 0.45, side, side, 0, 0, THUMB, THUMB);
  const [fullBlob, thumbBlob] = await Promise.all([jpeg(big, 0.82), jpeg(small, 0.8)]);
  big.width = big.height = small.width = small.height = 0; // free memory on phones
  return { fullBlob, thumbBlob, w, h };
}

/* ---------------------------------------------------------------- videos -- */

const VIDEO_EXT = /\.(mov|mp4|m4v|qt)$/i;
export const isVideo = (file) => (file.type || '').startsWith('video/') || VIDEO_EXT.test(file.name);
// Small pieces, about the size of a photo's upload: each is one request, and GitHub
// and phones on patchy connections cope with these far better than with big ones.
const PART = (location.hostname === 'localhost' && window.__videoPartBytes) || 1.5 * 1024 * 1024;
const VIDEO_LONG_EDGE = 1920;
const VIDEO_BITRATE = 4_500_000; // about 34 MB a minute at 1080p

let mediabunnyJob = null;
const loadMediabunny = () => (mediabunnyJob ||= import('../vendor/mediabunny.js'));

function iso6709(text) {
  const m = text.match(/([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)/);
  if (!m) return null;
  const lat = Number(m[1]);
  const lng = Number(m[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return null;
  return { lat, lng };
}

function localStamp(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// iPhones keep a video's place and time in QuickTime tags, not EXIF.
async function videoMeta(input) {
  let gps = null;
  let when = null;
  try {
    const tags = await input.getMetadataTags();
    for (const [k, v] of Object.entries(tags.raw || {})) {
      if (typeof v !== 'string') continue;
      if (!gps && /ISO6709|location|xyz/i.test(k)) gps = iso6709(v);
      if (!when && /creationdate/i.test(k)) when = v.match(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)?.[0] || null;
    }
    const d = tags.creationTime || tags.date;
    if (!when && d instanceof Date && !Number.isNaN(d.getTime()) && d.getFullYear() > 1971) when = localStamp(d);
  } catch {}
  return { gps, when };
}

// A fingerprint for big files without reading all of them.
async function quickHash(file) {
  const n = 4 * 1024 * 1024;
  const head = new Uint8Array(await file.slice(0, n).arrayBuffer());
  const tail = new Uint8Array(await file.slice(Math.max(0, file.size - n)).arrayBuffer());
  const size = new TextEncoder().encode(String(file.size));
  const all = new Uint8Array(head.length + tail.length + size.length);
  all.set(head);
  all.set(tail, head.length);
  all.set(size, head.length + tail.length);
  return hex(await crypto.subtle.digest('SHA-256', all)).slice(0, 20);
}

const even = (n) => Math.max(2, Math.round(n / 2) * 2);

// Shrinks a video to 1080p H.264 in the browser. The output is streamed: every
// 16 MB is encrypted and uploaded as soon as it's ready, so a long video never
// has to sit in memory whole. Returns the uploaded parts and a frame for the poster.
async function shrinkVideo(file, mb, input, { key, repo, id, onRatio }) {
  const track = await input.getPrimaryVideoTrack();
  if (!track) throw new UploadError('unreadable');
  const dw = await track.getDisplayWidth();
  const dh = await track.getDisplayHeight();
  const k = Math.min(1, VIDEO_LONG_EDGE / Math.max(dw, dh));
  const w = even(dw * k);
  const h = even(dh * k);
  const duration = await input.computeDuration();
  let rate = 30;
  try {
    rate = (await track.computePacketStats(90)).averagePacketRate || 30;
  } catch {}
  const sourceBitrate = duration > 0 ? (file.size * 8) / duration : VIDEO_BITRATE;
  const bitrate = Math.round(Math.max(1_000_000, Math.min(VIDEO_BITRATE, sourceBitrate * 0.9)));
  if (!(await mb.canEncodeVideo('avc', { width: w, height: h, bitrate }))) throw new UploadError('video-unsupported');

  const parts = [];
  let inflight = Promise.resolve();
  const ship = async (bytes) => {
    const idx = parts.length;
    parts.push(null);
    const previous = inflight;
    inflight = (async () => {
      await previous;
      const sha = await repo.blob(await vault.seal(key, bytes));
      parts[idx] = { path: `data/p/${id}.v${idx}`, sha };
    })();
    inflight.catch(() => {}); // reported where it's awaited; this just keeps the console quiet
    await previous; // at most one upload runs ahead of the encoder
  };
  let buffer = new Uint8Array(PART);
  let fill = 0;
  let written = 0;
  const writable = new WritableStream({
    async write(chunk) {
      if (chunk.position !== written) throw new UploadError('unreadable', `video output out of order at ${chunk.position}`);
      const data = chunk.data;
      for (let off = 0; off < data.length; ) {
        const n = Math.min(PART - fill, data.length - off);
        buffer.set(data.subarray(off, off + n), fill);
        fill += n;
        off += n;
        if (fill === PART) {
          await ship(buffer);
          buffer = new Uint8Array(PART);
          fill = 0;
        }
      }
      written += data.length;
    },
    async close() {
      if (fill) await ship(buffer.slice(0, fill));
      fill = 0;
    },
  });

  const output = new mb.Output({
    format: new mb.Mp4OutputFormat({ fastStart: 'fragmented' }),
    target: new mb.StreamTarget(writable, { chunked: true, chunkSize: 4 * 1024 * 1024 }),
  });
  const video = {
    width: w, height: h, fit: 'contain', codec: 'avc', bitrate,
    allowRotationMetadata: false, keyFrameInterval: 2, forceTranscode: true,
    ...(rate > 31 ? { frameRate: 30 } : {}),
  };
  const conversion = await mb.Conversion.init({
    input, output, tracks: 'primary', video, tags: {},
    audio: async (audioTrack) => {
      if (audioTrack.codec === 'aac') return {};
      for (const codec of ['aac', 'opus']) if (await mb.canEncodeAudio(codec)) return { codec, bitrate: 128_000 };
      return { discard: true };
    },
  });
  if (!conversion.isValid) {
    console.error('video conversion not possible', conversion.discardedTracks);
    throw new UploadError('video-unsupported');
  }
  conversion.onProgress = (p) => onRatio?.(p);
  await conversion.execute();
  await inflight;

  const sink = new mb.CanvasSink(track, { width: w, height: h, fit: 'contain' });
  const first = await track.getFirstTimestamp();
  const frame = await sink.getCanvas(first + Math.min(0.5, duration / 3));
  if (!frame) throw new UploadError('unreadable');
  return { parts, poster: frame.canvas, w, h, duration, bytes: written };
}

async function addVideo(file, ctx) {
  const mb = await loadMediabunny();
  const input = new mb.Input({ source: new mb.BlobSource(file), formats: mb.ALL_FORMATS });
  try {
    const src = await quickHash(file);
    if (ctx.knownSrc.has(src)) return { skip: 'duplicate' };
    const { gps, when } = await videoMeta(input);
    if (!gps) return { skip: 'noLocation' };
    const moment = `${ctx.stem(file.name)}|${when}`;
    if (when && ctx.knownMoment.has(moment)) return { skip: 'duplicate' };
    const id = randomId();
    const v = await shrinkVideo(file, mb, input, { key: ctx.key, repo: ctx.repo, id, onRatio: ctx.onRatio });
    const { fullBlob, thumbBlob } = await render(v.poster);
    const names = placeName(ctx.geo, gps.lat, gps.lng);
    names.place = ctx.aliases[names.place] || names.place;
    const entry = {
      id, name: file.name, src, t: when,
      lat: Math.round(gps.lat * 1e6) / 1e6, lng: Math.round(gps.lng * 1e6) / 1e6,
      ...names, w: v.w, h: v.h, fmt: 'jpg',
      kind: 'video', dur: Math.round(v.duration * 10) / 10, parts: v.parts.length, size: v.bytes,
    };
    ctx.knownSrc.add(src);
    if (when) ctx.knownMoment.add(moment);
    return { item: { entry, thumbBlob, fullBlob, uploaded: v.parts } };
  } finally {
    input.dispose?.();
  }
}

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const randomId = () => hex(crypto.getRandomValues(new Uint8Array(8)));
const bytesOf = async (blob) => new Uint8Array(await blob.arrayBuffer());

/**
 * Add photos to the map.
 * onProgress({ step: 'prepare' | 'save', done, total })
 * onSaved({ added: [{ entry, thumbBlob, fullBlob }], manifest }) after each commit.
 * Resolves to { added, noLocation, duplicate, unreadable } (file names).
 */
export async function addPhotos({ files, key, repo, manifest, onProgress, onSaved }) {
  repo.onPause = (seconds) => onProgress?.({ step: 'pause', seconds });
  const geo = await loadCities();
  const aliases = manifest?.aliases || {};
  const knownSrc = new Set((manifest?.photos || []).map((p) => p.src));
  const stem = (name) => (name || '').toLowerCase().replace(/\.[^.]*$/, '');
  const knownMoment = new Set((manifest?.photos || []).filter((p) => p.t).map((p) => `${stem(p.name)}|${p.t}`));
  const result = { added: [], noLocation: [], duplicate: [], unreadable: [], videoUnsupported: [] };
  let pending = [];
  let savedCount = 0;

  const flush = async () => {
    if (!pending.length) return;
    const batch = pending;
    pending = [];
    const files = [];
    for (const item of batch) {
      files.push({ path: `data/p/${item.entry.id}.t`, bytes: await vault.seal(key, await bytesOf(item.thumbBlob)) });
      files.push({ path: `data/p/${item.entry.id}.f`, bytes: await vault.seal(key, await bytesOf(item.fullBlob)) });
      if (item.uploaded) files.push(...item.uploaded);
    }
    let merged = null;
    const merge = async (current) => {
      const m = current
        ? JSON.parse(new TextDecoder().decode(await vault.unseal(key, current)))
        : { v: 1, title: manifest?.title || DEFAULT_TITLE, photos: [] };
      const have = new Set(m.photos.map((p) => p.src));
      for (const { entry } of batch) if (!have.has(entry.src)) m.photos.push(entry);
      m.photos.sort((a, b) => (a.t || '9').localeCompare(b.t || '9') || a.id.localeCompare(b.id));
      m.updated = new Date().toISOString().slice(0, 19) + 'Z';
      merged = m;
      return vault.seal(key, new TextEncoder().encode(JSON.stringify(m)));
    };
    const label = batch.length === 1 ? (batch[0].entry.kind === 'video' ? 'Add 1 video' : 'Add 1 photo') : `Add ${batch.length} photos`;
    await repo.commit(files, `${label} from the map page`, merge, (done, total) =>
      onProgress?.({ step: 'save', done: savedCount + Math.floor((done / total) * batch.length), total: savedCount + batch.length + pending.length }),
    );
    savedCount += batch.length;
    result.added.push(...batch.map((b) => b.entry.name));
    onSaved?.({ added: batch, manifest: merged });
  };

  const ctx = { key, repo, geo, aliases, knownSrc, knownMoment, stem };
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    onProgress?.({ step: 'prepare', done: i, total: files.length });
    try {
      if (isVideo(file)) {
        ctx.onRatio = (ratio) => onProgress?.({ step: 'video', done: i, total: files.length, ratio });
        const res = await addVideo(file, ctx);
        if (res.skip === 'duplicate') result.duplicate.push(file.name);
        else if (res.skip === 'noLocation') result.noLocation.push(file.name);
        else {
          pending.push(res.item);
          await flush();
        }
        continue;
      }
      const raw = await file.arrayBuffer();
      const src = hex(await crypto.subtle.digest('SHA-256', raw)).slice(0, 20);
      if (knownSrc.has(src)) {
        result.duplicate.push(file.name);
        continue;
      }
      const { gps, when } = await readMeta(raw);
      if (!gps) {
        result.noLocation.push(file.name);
        continue;
      }
      const moment = `${stem(file.name)}|${when}`;
      if (when && knownMoment.has(moment)) {
        result.duplicate.push(file.name);
        continue;
      }
      const { fullBlob, thumbBlob, w, h } = await render(await decode(file));
      const names = placeName(geo, gps.lat, gps.lng);
      names.place = aliases[names.place] || names.place;
      const entry = {
        id: randomId(),
        name: file.name,
        src,
        t: when,
        lat: Math.round(gps.lat * 1e6) / 1e6,
        lng: Math.round(gps.lng * 1e6) / 1e6,
        ...names,
        w,
        h,
        fmt: 'jpg',
      };
      knownSrc.add(src);
      if (when) knownMoment.add(moment);
      pending.push({ entry, thumbBlob, fullBlob });
      if (pending.length >= PER_COMMIT) await flush();
    } catch (err) {
      if (['token', 'denied', 'network', 'busy', 'github'].includes(err?.code)) throw Object.assign(err, { result });
      console.error(file.name, err);
      (err?.code === 'video-unsupported' ? result.videoUnsupported : result.unreadable).push(file.name);
    }
  }
  onProgress?.({ step: 'save', done: savedCount, total: savedCount + pending.length });
  try {
    await flush();
  } catch (err) {
    throw Object.assign(err, { result });
  }
  return result;
}
