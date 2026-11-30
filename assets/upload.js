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
const PER_COMMIT = 24;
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

export class Repo {
  constructor(token, name) {
    this.token = token.trim();
    this.name = name;
  }

  async call(method, path, body, accept) {
    let res;
    try {
      res = await fetch(`${API}/repos/${this.name}${path}`, {
        method,
        cache: 'no-store',
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: accept || 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new UploadError('network');
    }
    if (!res.ok) {
      const code =
        res.status === 401 ? 'token'
        : res.status === 403 || res.status === 404 ? 'denied'
        : res.status === 409 || res.status === 422 ? 'conflict'
        : 'github';
      const err = new UploadError(code, `GitHub ${res.status} on ${method} ${path}`);
      err.status = res.status;
      throw err;
    }
    if (accept === RAW) return new Uint8Array(await res.arrayBuffer());
    return res.status === 204 ? null : res.json();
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
      const sha = await this.blob(f.bytes);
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
  const geo = await loadCities();
  const aliases = manifest?.aliases || {};
  const knownSrc = new Set((manifest?.photos || []).map((p) => p.src));
  const knownMoment = new Set((manifest?.photos || []).filter((p) => p.t).map((p) => `${(p.name || '').toLowerCase()}|${p.t}`));
  const result = { added: [], noLocation: [], duplicate: [], unreadable: [] };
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
    const label = batch.length === 1 ? 'Add 1 photo' : `Add ${batch.length} photos`;
    await repo.commit(files, `${label} from the map page`, merge, (done, total) =>
      onProgress?.({ step: 'save', done: savedCount + Math.floor((done / total) * batch.length), total: savedCount + batch.length + pending.length }),
    );
    savedCount += batch.length;
    result.added.push(...batch.map((b) => b.entry.name));
    onSaved?.({ added: batch, manifest: merged });
  };

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    onProgress?.({ step: 'prepare', done: i, total: files.length });
    try {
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
      const moment = `${file.name.toLowerCase()}|${when}`;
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
      result.unreadable.push(file.name);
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
