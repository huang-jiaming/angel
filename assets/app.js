import * as maplibregl from '../vendor/maplibre-gl.js';
import { buildStyle } from './map-style.js';
import * as vault from './vault.js';

const $ = (sel, root = document) => root.querySelector(sel);
// one key per map: several maps can live on the same domain (huang-jiaming.github.io/nancy/, /angel/)
const REMEMBER = `places-key-v1:${location.pathname.replace(/[^/]*$/, '')}`;
const DEFAULT_TITLE = 'Every place we’ve met';

const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
const darkScheme = matchMedia('(prefers-color-scheme: dark)');
const narrow = matchMedia('(max-width: 720px)');
const calm = () => reduceMotion.matches;
const scheme = () => (darkScheme.matches ? 'dark' : 'light');

const state = {
  key: null,
  photos: [],
  byId: new Map(),
  index: null,
  ready: false,
  sheet: null, // ids currently shown in the sheet
  manifest: null,
};

/* ------------------------------------------------------------------ map -- */

maplibregl.setWorkerUrl(new URL('../vendor/maplibre-gl-worker.js', import.meta.url).href);

const map = new maplibregl.Map({
  container: 'map',
  style: buildStyle(scheme()),
  center: [112, 24],
  zoom: narrow.matches ? 0.7 : 1.5,
  minZoom: 0.4,
  maxZoom: 18,
  attributionControl: false,
  dragRotate: false,
  pitchWithRotate: false,
  touchPitch: false,
  fadeDuration: 180,
  localIdeographFontFamily:
    '"PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", "Source Han Sans SC", "Microsoft YaHei", sans-serif',
});
map.touchZoomRotate.disableRotation();
map.keyboard.disableRotation();
map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-left');
const mapLoaded = new Promise((resolve) => map.once('load', resolve));
if (location.hostname === 'localhost') window.__map = map; // for local testing only
darkScheme.addEventListener('change', () => map.setStyle(buildStyle(scheme())));

/* -------------------------------------------------------------- helpers -- */

function parseTime(t) {
  if (!t) return null;
  const [d, time = '12:00:00'] = t.split('T');
  const [y, m, day] = d.split('-').map(Number);
  const [h, mi, s] = time.split(':').map(Number);
  return new Date(y, m - 1, day, h || 0, mi || 0, s || 0);
}
const dayFmt = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
const monthFmt = new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric' });
const dayLabel = (p) => (p.t ? dayFmt.format(parseTime(p.t)) : 'Date unknown');
const whatCount = (n, videos) =>
  videos === n ? plural(n, 'video') : videos ? `${plural(n - videos, 'photo')} and ${plural(videos, 'video')}` : plural(n, 'photo');
const clock = (sec = 0) => `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, '0')}`;
const plural = (n, one, many = `${one}s`) => `${n.toLocaleString('en')} ${n === 1 ? one : many}`;
const unique = (list) => list.filter((v, i) => v && list.indexOf(v) === i);
const placeKey = (p) => `${p.place}|${p.region}|${p.country}`;
const fullPlace = (p) => unique([p.place, p.region, p.country]).join(', ');
const regionLine = (p) => unique([p.region, p.country]).filter((v) => v !== p.place).join(', ');
const oldestFirst = (a, b) => (a.t || '9').localeCompare(b.t || '9');
const newestFirst = (a, b) => (b.t || '').localeCompare(a.t || '');

function hash(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}
// Each print gets its own small, stable tilt, like photos dropped on a table.
const tilt = (id, layer) => ((hash(`${id}:${layer}`) % 1000) / 1000) * 9 - 4.5 + [0, -6, 7][layer];

function boundsOf(ids) {
  const b = new maplibregl.LngLatBounds();
  for (const id of ids) {
    const p = state.byId.get(id);
    b.extend([p.lng, p.lat]);
  }
  return b;
}

function spreadMeters(ids) {
  const a = state.byId.get(ids[0]);
  let max = 0;
  for (const id of ids) {
    const p = state.byId.get(id);
    const x = (p.lng - a.lng) * Math.cos(((p.lat + a.lat) / 2) * (Math.PI / 180));
    const y = p.lat - a.lat;
    max = Math.max(max, Math.hypot(x, y) * 111320);
  }
  return max;
}

function mainPlace(ids) {
  const counts = new Map();
  for (const id of ids) {
    const p = state.byId.get(id);
    counts.set(placeKey(p), (counts.get(placeKey(p)) || 0) + 1);
  }
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
  return { photo: ids.map((id) => state.byId.get(id)).find((p) => placeKey(p) === top), places: counts.size };
}

function viewPadding() {
  const w = map.getContainer().clientWidth;
  const h = map.getContainer().clientHeight;
  const head = $('.masthead').getBoundingClientRect().bottom;
  const sheetOpen = !!state.sheet;
  const pad = {
    top: Math.min(head + 36, h * 0.35),
    bottom: 56 + (sheetOpen && narrow.matches ? $('#sheet').offsetHeight : 0),
    left: 40,
    right: narrow.matches ? 40 : 76 + (sheetOpen ? $('#sheet').offsetWidth + 16 : 0),
  };
  if (pad.top + pad.bottom > h - 80) pad.bottom = Math.max(24, h - 80 - pad.top);
  if (pad.left + pad.right > w - 80) pad.right = Math.max(24, w - 80 - pad.left);
  return pad;
}

/* ---------------------------------------------------- decrypted images -- */

let running = 0;
const waiting = [];
function limited(task) {
  return new Promise((resolve, reject) => {
    const run = () => {
      running++;
      task().then(resolve, reject).finally(() => {
        running--;
        waiting.shift()?.();
      });
    };
    running < 6 ? run() : waiting.push(run);
  });
}

const mime = (id) => (state.byId.get(id)?.fmt === 'jpg' ? 'image/jpeg' : 'image/webp');
const thumbs = new Map();
const thumbReady = new Map(); // id -> object URL, once decrypted
const localFull = new Map(); // id -> object URL of a photo added in this visit
function thumbURL(id) {
  if (!thumbs.has(id)) {
    const job = limited(() => vault.imageURL(state.key, `data/p/${id}.t`, mime(id)));
    job.then((url) => thumbReady.set(id, url)).catch(() => {});
    thumbs.set(id, job);
  }
  return thumbs.get(id);
}

// Show a thumbnail; if it was decrypted before, show it at once with no fade.
function setThumb(img, id) {
  const url = thumbReady.get(id);
  if (url) {
    img.src = url;
    img.classList.add('is-in');
  } else setImage(img, thumbURL(id));
}

const fulls = new Map();
function fullURL(id) {
  if (localFull.has(id)) return Promise.resolve(localFull.get(id));
  if (fulls.has(id)) {
    const hit = fulls.get(id);
    fulls.delete(id);
    fulls.set(id, hit);
    return hit;
  }
  const job = vault.imageURL(state.key, `data/p/${id}.f`, mime(id));
  fulls.set(id, job);
  if (fulls.size > 14) {
    const [oldId, old] = fulls.entries().next().value;
    fulls.delete(oldId);
    old.then((u) => setTimeout(() => URL.revokeObjectURL(u), 2000)).catch(() => {});
  }
  return job;
}

function setImage(img, urlPromise) {
  img.classList.remove('is-in');
  urlPromise
    .then((url) => {
      img.onload = () => img.classList.add('is-in');
      img.src = url;
    })
    .catch(() => img.classList.add('is-missing'));
}

/* ------------------------------------------------------------ clusters -- */

const live = new Map(); // key -> marker record
const leafCache = new Map();
let lastZoom = null;
let firstReveal = true;

function leavesOf(feature) {
  if (!feature.properties.cluster) return [feature.properties.id];
  const cid = feature.properties.cluster_id;
  if (!leafCache.has(cid)) {
    const ids = state.index.getLeaves(cid, Infinity).map((f) => f.properties.id);
    ids.sort((a, b) => newestFirst(state.byId.get(a), state.byId.get(b)));
    leafCache.set(cid, ids);
  }
  return leafCache.get(cid);
}

function queryBox() {
  if (map.getZoom() < 4) return [-180, -85, 180, 85];
  const b = map.getBounds();
  const w = b.getWest(), e = b.getEast(), s = b.getSouth(), n = b.getNorth();
  const dx = (e - w) * 0.3, dy = (n - s) * 0.3;
  return [w - dx, Math.max(-85, s - dy), e + dx, Math.min(85, n + dy)];
}

const printWidth = (n) => (n === 1 ? 46 : n < 5 ? 52 : n < 25 ? 56 : 60);

function makeMarker(key, feature, leaves) {
  const n = leaves.length;
  const el = document.createElement('div');
  el.className = 'pin';
  el.style.zIndex = String(10 + Math.min(n, 900));

  const btn = document.createElement('button');
  btn.type = 'button';
  const lead = state.byId.get(leaves[0]);
  const videos = leaves.filter((id) => state.byId.get(id)?.kind === 'video').length;
  btn.className = n > 1 ? 'stack is-many' : lead.kind === 'video' ? 'stack is-clip' : 'stack';
  btn.style.setProperty('--w', `${printWidth(n)}px`);
  const { photo: where } = mainPlace(leaves);
  btn.setAttribute(
    'aria-label',
    n > 1 ? `${whatCount(n, videos)} around ${where.place}` : `${lead.kind === 'video' ? `Video, ${clock(lead.dur)},` : 'Photo'} from ${lead.place}, ${dayLabel(lead)}`,
  );

  for (let layer = Math.min(n, 3) - 1; layer >= 0; layer--) {
    const print = document.createElement('span');
    print.className = layer ? `print under under-${layer}` : 'print';
    print.style.setProperty('--tilt', `${tilt(leaves[0], layer).toFixed(2)}deg`);
    const img = document.createElement('img');
    img.alt = '';
    img.decoding = 'async';
    img.draggable = false;
    print.append(img);
    setThumb(img, leaves[layer]);
    if (state.byId.get(leaves[layer])?.kind === 'video') print.classList.add('is-video');
    if (layer === 0 && (n > 1 || lead.kind === 'video')) {
      const count = document.createElement('span');
      count.className = 'count';
      count.textContent = n > 1 ? n.toLocaleString('en') : clock(lead.dur);
      print.append(count);
    }
    btn.append(print);
  }
  if (n > 1 && videos && videos < n) {
    const tag = document.createElement('span');
    tag.className = 'vtag';
    tag.setAttribute('aria-hidden', 'true');
    tag.innerHTML = '<svg viewBox="0 0 10 10"><path d="M2.5 1.5v7l6-3.5z"/></svg>';
    tag.append(String(videos));
    btn.append(tag);
  }
  el.append(btn);
  btn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    openStack(feature, leaves, btn);
  });

  const at = feature.geometry.coordinates.slice();
  const marker = new maplibregl.Marker({ element: el, anchor: 'center', opacityWhenCovered: '0' })
    .setLngLat(at)
    .addTo(map);
  return { key, el, btn, marker, leaves, at, raf: 0 };
}

function slide(rec, from, to, ms, done) {
  cancelAnimationFrame(rec.raf);
  let [fx, fy] = from;
  const [tx, ty] = to;
  if (tx - fx > 180) fx += 360;
  else if (fx - tx > 180) fx -= 360;
  const start = performance.now();
  const step = (now) => {
    const k = Math.min(1, (now - start) / ms);
    const e = 1 - (1 - k) ** 3;
    rec.marker.setLngLat([fx + (tx - fx) * e, fy + (ty - fy) * e]);
    if (k < 1) rec.raf = requestAnimationFrame(step);
    else {
      rec.raf = 0;
      done?.();
    }
  };
  rec.marker.setLngLat([fx, fy]);
  rec.raf = requestAnimationFrame(step);
}

const pop = (btn, from, delay = 0) =>
  btn.animate(
    [{ opacity: 0, transform: `scale(${from})` }, { opacity: 1, transform: 'scale(1)' }],
    { duration: 300, delay, easing: 'cubic-bezier(.2,.9,.25,1.15)', fill: 'backwards' },
  );
const vanish = (btn, ms) => btn.animate([{ opacity: 1 }, { opacity: 0, transform: 'scale(.85)' }], { duration: ms, easing: 'ease-in', fill: 'forwards' });

function render() {
  if (!state.ready || !state.index) return;
  const zoom = Math.min(18, Math.round(map.getZoom()));
  const features = state.index.getClusters(queryBox(), zoom);
  const dir = lastZoom === null ? 0 : Math.sign(zoom - lastZoom);
  lastZoom = zoom;

  const next = new Map();
  for (const f of features) next.set(f.properties.cluster ? `c${f.properties.cluster_id}` : `p${f.properties.id}`, f);
  const nextOwner = new Map();
  for (const [key, f] of next) for (const id of leavesOf(f)) nextOwner.set(id, key);

  // Leaving: merge into the stack that now holds them, or step aside for the children that replace them.
  const departed = new Map();
  const departedOwner = new Map();
  for (const [key, rec] of live) {
    if (next.has(key)) continue;
    live.delete(key);
    cancelAnimationFrame(rec.raf);
    departed.set(key, rec.marker.getLngLat().toArray());
    for (const id of rec.leaves) departedOwner.set(id, key);
    const into = dir < 0 ? next.get(nextOwner.get(rec.leaves[0])) : null;
    if (calm() || dir === 0) rec.marker.remove();
    else if (into) {
      rec.el.style.zIndex = '1';
      slide(rec, rec.marker.getLngLat().toArray(), into.geometry.coordinates, 340, () => rec.marker.remove());
      vanish(rec.btn, 340);
    } else vanish(rec.btn, 160).finished.then(() => rec.marker.remove());
  }

  // Arriving: children spread out from the stack they came from.
  let order = 0;
  for (const [key, f] of next) {
    if (live.has(key)) continue;
    const leaves = leavesOf(f);
    const rec = makeMarker(key, f, leaves);
    live.set(key, rec);
    if (calm()) continue;
    const parent = dir > 0 ? departed.get(departedOwner.get(leaves[0])) : null;
    if (parent) {
      slide(rec, parent, rec.at, 420);
      pop(rec.btn, 0.75);
    } else if (firstReveal) pop(rec.btn, 0.4, Math.min(order++ * 45, 700));
    else pop(rec.btn, dir < 0 ? 0.85 : 0.6);
  }
  firstReveal = false;
}

let queued = false;
function scheduleRender() {
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => {
    queued = false;
    render();
  });
}
map.on('move', scheduleRender);
map.on('moveend', render);

function openStack(feature, leaves, trigger) {
  if (leaves.length === 1) {
    const p = state.byId.get(leaves[0]);
    const same = state.photos.filter((q) => placeKey(q) === placeKey(p)).map((q) => q.id);
    return openViewer(same, p.id, trigger);
  }
  const expansion = state.index.getClusterExpansionZoom(feature.properties.cluster_id);
  if (spreadMeters(leaves) < 150 || expansion > 18 || map.getZoom() >= 16.5) return openSheet(leaves, trigger);
  const cam = map.cameraForBounds(boundsOf(leaves), { padding: viewPadding(), maxZoom: 17 });
  map.flyTo({
    center: cam?.center ?? feature.geometry.coordinates,
    zoom: Math.min(18, Math.max(expansion + 0.25, cam?.zoom ?? 0)),
    duration: calm() ? 0 : 1000,
    curve: 1.3,
    essential: true,
  });
}

function showEverything({ duration = 1400 } = {}) {
  if (!state.photos.length) return;
  const opts = { padding: viewPadding(), duration: calm() ? 0 : duration, essential: true };
  if (state.photos.length === 1 || spreadMeters(state.photos.map((p) => p.id)) < 200) {
    const p = state.photos[0];
    map.flyTo({ ...opts, center: [p.lng, p.lat], zoom: 13 });
  } else {
    map.fitBounds(boundsOf(state.photos.map((p) => p.id)), { ...opts, maxZoom: 13, curve: 1.25 });
  }
}

/* --------------------------------------------------------------- sheet -- */

let sheetTrigger = null;
function openSheet(ids, trigger) {
  if (adder.busy) return;
  closeAdder();
  sheetTrigger = trigger || null;
  const photos = ids.map((id) => state.byId.get(id)).sort(oldestFirst);
  const { photo: where, places } = mainPlace(ids);
  state.sheet = ids;

  $('#sheet-title').textContent = where.place || 'Somewhere';
  const years = unique(photos.filter((p) => p.t).map((p) => p.t.slice(0, 4)));
  const span = years.length > 1 ? `${years[0]} to ${years[years.length - 1]}` : years[0] ? `in ${years[0]}` : '';
  const sub = [regionLine(where), places > 1 ? `and ${plural(places - 1, 'place')} nearby` : ''].filter(Boolean).join(' ');
  $('#sheet-sub').textContent = sub;
  $('#sheet-meta').textContent = [whatCount(photos.length, photos.filter((p) => p.kind === 'video').length), span].filter(Boolean).join(' ');

  const body = $('#sheet-days');
  body.replaceChildren();
  const days = new Map();
  for (const p of photos) {
    const key = p.t ? p.t.slice(0, 10) : 'unknown';
    if (!days.has(key)) days.set(key, []);
    days.get(key).push(p);
  }
  const order = photos.map((p) => p.id);
  for (const group of days.values()) {
    const section = document.createElement('section');
    section.className = 'day';
    const h = document.createElement('h3');
    h.textContent = dayLabel(group[0]);
    const grid = document.createElement('div');
    grid.className = 'day-grid';
    for (const p of group) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'tile';
      b.setAttribute('aria-label', `Open ${p.kind === 'video' ? 'video' : 'photo'} from ${dayLabel(p)}`);
      const img = document.createElement('img');
      img.alt = '';
      img.loading = 'lazy';
      b.append(img);
      setThumb(img, p.id);
      if (p.kind === 'video') {
        b.classList.add('is-video');
        const len = document.createElement('span');
        len.className = 'tile-length';
        len.textContent = clock(p.dur);
        b.append(len);
      }
      b.addEventListener('click', () => openViewer(order, p.id, b));
      grid.append(b);
    }
    section.append(h, grid);
    body.append(section);
  }
  const sheet = $('#sheet');
  sheet.scrollTop = 0;
  $('.sheet-scroll').scrollTop = 0;
  sheet.inert = false;
  sheet.classList.add('is-open');
  syncPanels();
  requestAnimationFrame(() => $('#sheet-close').focus({ preventScroll: true }));
}

function syncPanels() {
  document.body.classList.toggle('has-sheet', !!state.sheet || $('#adder').classList.contains('is-open'));
}

function closeSheet() {
  if (!state.sheet) return;
  state.sheet = null;
  const sheet = $('#sheet');
  sheet.classList.remove('is-open');
  sheet.inert = true;
  syncPanels();
  sheetTrigger?.isConnected && sheetTrigger.focus({ preventScroll: true });
}

$('#sheet-close').addEventListener('click', closeSheet);
map.on('click', closeSheet);

/* -------------------------------------------------------------- viewer -- */

const viewer = { ids: [], i: 0, trigger: null };

function openViewer(ids, id, trigger) {
  viewer.ids = ids;
  viewer.i = Math.max(0, ids.indexOf(id));
  viewer.trigger = trigger || null;
  const v = $('#viewer');
  v.inert = false;
  v.classList.add('is-open');
  v.classList.toggle('is-single', ids.length < 2);
  document.body.classList.add('is-viewing');
  showPhoto();
  requestAnimationFrame(() => $('#viewer-close').focus({ preventScroll: true }));
}

/* video playback: parts are fetched, decrypted and joined, then played */
const clip = { id: null, url: null, job: 0 };

function stopVideo() {
  clip.job++;
  const video = $('#viewer-video');
  video.pause();
  video.removeAttribute('src');
  video.load();
  video.hidden = true;
  if (clip.url) URL.revokeObjectURL(clip.url);
  clip.url = null;
  clip.id = null;
  $('#viewer-play').hidden = true;
}

async function playVideo(p) {
  const job = ++clip.job;
  const label = $('#viewer-play-label');
  const button = $('#viewer-play');
  button.disabled = true;
  const total = (p.size || 1) + 28 * (p.parts || 1);
  let loaded = 0;
  try {
    const pieces = [];
    for (let i = 0; i < p.parts; i++) {
      const res = await fetch(`data/p/${p.id}.v${i}`);
      if (res.status === 404) throw new Error('not-yet');
      if (!res.ok) throw new Error('network');
      const reader = res.body.getReader();
      const chunks = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        loaded += value.length;
        if (job === clip.job) label.textContent = `Loading ${Math.min(99, Math.round((loaded / total) * 100))}%`;
      }
      const sealed = new Uint8Array(await new Blob(chunks).arrayBuffer());
      pieces.push(await vault.unseal(state.key, sealed));
    }
    if (job !== clip.job) return;
    clip.url = URL.createObjectURL(new Blob(pieces, { type: 'video/mp4' }));
    clip.id = p.id;
    const video = $('#viewer-video');
    video.src = clip.url;
    video.hidden = false;
    button.hidden = true;
    video.play().catch(() => {});
  } catch (err) {
    if (job !== clip.job) return;
    console.error(err);
    label.textContent = err.message === 'not-yet' ? 'Still publishing, try again in a minute' : 'Couldn’t load, tap to try again';
    button.disabled = false;
  }
}

$('#viewer-play').addEventListener('click', () => {
  const p = state.byId.get(viewer.ids[viewer.i]);
  if (p?.kind === 'video') playVideo(p);
});

function closeViewer() {
  stopVideo();
  const v = $('#viewer');
  if (!v.classList.contains('is-open')) return;
  v.classList.remove('is-open');
  v.inert = true;
  document.body.classList.remove('is-viewing');
  viewer.trigger?.isConnected && viewer.trigger.focus({ preventScroll: true });
}

function showPhoto() {
  stopVideo();
  const id = viewer.ids[viewer.i];
  const p = state.byId.get(id);
  if (p.kind === 'video') {
    $('#viewer-play').hidden = false;
    $('#viewer-play').disabled = false;
    $('#viewer-play-label').textContent = clock(p.dur);
  }
  const frame = $('#viewer-frame');
  frame.style.setProperty('--ar', `${p.w || 4} / ${p.h || 3}`);
  const ph = $('#viewer-ph');
  ph.classList.remove('is-in');
  setThumb(ph, id);
  const full = $('#viewer-img');
  full.classList.remove('is-in');
  full.removeAttribute('src');
  fullURL(id).then((url) => {
    if (viewer.ids[viewer.i] !== id) return;
    full.onload = () => full.classList.add('is-in');
    full.src = url;
  });
  full.alt = `${p.kind === 'video' ? 'Video' : 'Photo'} from ${fullPlace(p)}, ${dayLabel(p)}`;
  $('#viewer-date').textContent = dayLabel(p);
  $('#viewer-place').textContent = p.caption ? `${p.caption} — ${fullPlace(p)}` : fullPlace(p);
  $('#viewer-count').textContent = viewer.ids.length > 1 ? `${viewer.i + 1} of ${viewer.ids.length}` : '';
  for (const near of [viewer.i + 1, viewer.i - 1]) {
    const nid = viewer.ids[(near + viewer.ids.length) % viewer.ids.length];
    if (nid && nid !== id) fullURL(nid);
  }
}

function step(delta) {
  if (viewer.ids.length < 2) return;
  viewer.i = (viewer.i + delta + viewer.ids.length) % viewer.ids.length;
  showPhoto();
}

$('#viewer-close').addEventListener('click', closeViewer);
$('#viewer-prev').addEventListener('click', () => step(-1));
$('#viewer-next').addEventListener('click', () => step(1));
$('#viewer').addEventListener('click', (ev) => {
  if (ev.target.id === 'viewer' || ev.target.classList.contains('viewer-stage')) closeViewer();
});

let swipe = null;
$('#viewer-frame').addEventListener('pointerdown', (ev) => (swipe = ev.target.closest('video, .viewer-play') ? null : { x: ev.clientX, y: ev.clientY }));
$('#viewer-frame').addEventListener('pointerup', (ev) => {
  if (!swipe) return;
  const dx = ev.clientX - swipe.x;
  const dy = ev.clientY - swipe.y;
  swipe = null;
  if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.3) step(dx < 0 ? 1 : -1);
  else if (dy > 90 && Math.abs(dy) > Math.abs(dx) * 1.3) closeViewer();
});

document.addEventListener('keydown', (ev) => {
  const viewing = $('#viewer').classList.contains('is-open');
  if (ev.key === 'Escape') {
    if (viewing) closeViewer();
    else if ($('#adder').classList.contains('is-open')) closeAdder();
    else closeSheet();
  } else if (viewing && ev.target.tagName !== 'VIDEO' && ev.key === 'ArrowRight') step(1);
  else if (viewing && ev.target.tagName !== 'VIDEO' && ev.key === 'ArrowLeft') step(-1);
});

/* -------------------------------------------------------------- tools -- */

$('#btn-zoom-in').addEventListener('click', () => map.zoomIn({ duration: calm() ? 0 : 300 }));
$('#btn-zoom-out').addEventListener('click', () => map.zoomOut({ duration: calm() ? 0 : 300 }));
$('#btn-all').addEventListener('click', () => {
  closeSheet();
  showEverything();
});
$('#btn-lock').addEventListener('click', () => {
  forget();
  location.reload();
});

/* ---------------------------------------------------------- adding photos -- */

// The repo this page is served from; photos added here are committed to it.
const REPO =
  document.documentElement.dataset.repo ||
  (() => {
    const user = location.hostname.match(/^([^.]+)\.github\.io$/)?.[1];
    const repo = location.pathname.split('/').filter(Boolean)[0];
    return user && repo ? `${user}/${repo}` : '';
  })();
const coarse = matchMedia('(pointer: coarse)');
const TIP_SEEN = `places-tip-v1:${location.pathname.replace(/[^/]*$/, '')}`;
const adder = { token: null, busy: false };

async function loadUploadKey() {
  try {
    const res = await fetch('data/upload.bin', { cache: 'no-cache' });
    if (!res.ok) return;
    const plain = await vault.unseal(state.key, new Uint8Array(await res.arrayBuffer()));
    adder.token = JSON.parse(new TextDecoder().decode(plain)).token || null;
  } catch {}
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  node.append(...children.filter((c) => c != null && c !== false));
  return node;
}

function openAdder(view) {
  if (state.sheet) closeSheet();
  const panel = $('#adder');
  $('#adder-body').replaceChildren(view);
  $('.adder .sheet-scroll').scrollTop = 0;
  panel.inert = false;
  panel.classList.add('is-open');
  syncPanels();
}

function closeAdder() {
  const panel = $('#adder');
  if (adder.busy || !panel.classList.contains('is-open')) return;
  panel.classList.remove('is-open');
  panel.inert = true;
  syncPanels();
}

const tip = () =>
  el('p', { class: 'adder-tip' }, 'On iPhone, tap Options at the top of the photo picker and turn on Location. Without it, photos and videos arrive with no place and can’t be added.');

function setupMessage(err) {
  if (err?.code === 'token') return 'GitHub didn’t accept that key. Copy it again and paste the whole thing.';
  if (err?.code === 'denied') return `That key can’t write to ${REPO}. Check that it includes this repository and that Contents is set to Read and write.`;
  if (err?.code === 'network') return 'Couldn’t reach GitHub. Check your connection and try again.';
  return 'GitHub couldn’t save the key. Try again in a minute.';
}

function setupView(message = '') {
  const input = el('input', {
    type: 'password', class: 'field', placeholder: 'github_pat_…', autocomplete: 'off',
    autocapitalize: 'off', spellcheck: 'false', 'aria-label': 'GitHub key',
  });
  const error = el('p', { class: 'adder-error', role: 'alert' }, message);
  const save = el('button', { type: 'submit', class: 'button' }, 'Save key');
  const form = el('form', { class: 'adder-form' }, input, save, error);
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!input.value.trim()) return;
    save.disabled = true;
    save.textContent = 'Saving…';
    error.textContent = '';
    try {
      const up = await import('./upload.js');
      await up.saveToken(state.key, REPO, input.value);
      adder.token = input.value.trim();
      openAdder(readyView('Key saved. You, and anyone who unlocks this map, can now add photos.'));
    } catch (err) {
      console.error(err);
      error.textContent = setupMessage(err);
      save.disabled = false;
      save.textContent = 'Save key';
    }
  });
  const repoName = REPO.split('/')[1] || REPO;
  return el('div', {},
    el('p', {}, 'Photos are saved to the GitHub repo behind this page, so it needs a key that can write there. This is a one-time setup: the key is stored here, encrypted with the passphrase.'),
    el('ol', { class: 'adder-steps' },
      el('li', {}, el('a', { href: 'https://github.com/settings/personal-access-tokens/new', target: '_blank', rel: 'noopener' }, 'Open GitHub’s new token page'), '.'),
      el('li', {}, 'Under Repository access, choose Only select repositories, then ', el('strong', {}, repoName), '.'),
      el('li', {}, 'Under Permissions, add Contents and set it to Read and write.'),
      el('li', {}, 'Pick an expiry. When it runs out, this page asks for a new key.'),
      el('li', {}, 'Generate the token and paste it here.')),
    form);
}

function readyView(note) {
  return el('div', {},
    note ? el('p', { class: 'adder-note' }, note) : null,
    el('p', {}, 'Choose photos and videos from your library. Each one goes where it was taken. Videos are shrunk to 1080p first.'),
    el('button', { type: 'button', class: 'button', onclick: pickPhotos }, 'Choose photos and videos'),
    tip());
}

function progressView() {
  const fill = el('span');
  const status = el('p', { class: 'adder-status', 'aria-live': 'polite' }, 'Getting ready…');
  const view = el('div', {},
    el('div', { class: 'progress', role: 'progressbar', 'aria-label': 'Adding photos' }, fill),
    status,
    el('p', { class: 'adder-hint' }, 'Keep this page open and the screen on until it finishes.'));
  view.update = (text, ratio) => {
    status.textContent = text;
    view.ratio = ratio;
    fill.style.width = `${Math.round(Math.min(1, ratio) * 100)}%`;
  };
  return view;
}

function failureMessage(err) {
  if (err?.code === 'network') return 'The connection to GitHub kept dropping, even after several tries. Photos saved so far are safe; choose the rest again on a steadier connection (Wi-Fi helps).';
  if (err?.code === 'busy') return 'Someone else was saving at the same moment. Wait a minute, then choose the rest again.';
  const why = err?.message?.split(': ').slice(1).join(': ');
  return `GitHub had a problem saving${err?.status ? ` (error ${err.status}${why ? `: ${why}` : ''})` : ''}. Photos saved so far are safe; try the rest again in a minute.`;
}

function detailsOf(err) {
  const lines = err?.log?.length ? err.log : err?.message ? [err.message] : [];
  return lines.length
    ? el('details', { class: 'adder-skipped adder-details' }, el('summary', {}, 'Details (send a screenshot of these to get help)'), el('p', {}, ...lines.flatMap((l, i) => (i ? [el('br'), l] : [l]))))
    : null;
}

function doneView(result, err) {
  const n = result.added.length;
  const skipped = (title, names) =>
    names.length ? el('details', { class: 'adder-skipped' }, el('summary', {}, `${title} (${names.length})`), el('p', {}, names.join(', '))) : null;
  return el('div', {},
    err ? el('p', { class: 'adder-error' }, failureMessage(err)) : null,
    err ? detailsOf(err) : null,
    n ? el('h3', { class: 'adder-result' }, `Added ${n === 1 ? '1 item' : `${n} items`}`) : el('h3', { class: 'adder-result' }, 'Nothing added'),
    n ? el('p', {}, 'They’re on your map now. Everyone else sees them in a minute or two, once GitHub updates the site.') : null,
    skipped('No location, so not added', result.noLocation),
    skipped('Already on the map', result.duplicate),
    skipped('Couldn’t be opened', result.unreadable),
    skipped('Videos this browser can’t shrink (try Safari or Chrome on a computer)', result.videoUnsupported || []),
    result.noLocation.length ? tip() : null,
    el('button', { type: 'button', class: 'button', onclick: pickPhotos }, 'Add more photos'));
}

function pickPhotos() {
  $('#file-input').click();
}

// Photos just saved show at once from memory; the site itself updates a minute later.
function absorb(added, manifest) {
  for (const { entry, thumbBlob, fullBlob } of added) {
    const url = URL.createObjectURL(thumbBlob);
    thumbReady.set(entry.id, url);
    thumbs.set(entry.id, Promise.resolve(url));
    localFull.set(entry.id, URL.createObjectURL(fullBlob));
  }
  if (manifest) {
    state.manifest = manifest;
    setPhotos(manifest.photos || []);
  }
}

async function addFiles(files) {
  if (!files.length || adder.busy) return;
  adder.busy = true;
  let wake = null;
  try {
    wake = await navigator.wakeLock?.request('screen'); // phones pause pages when the screen locks
  } catch {}
  const panel = $('#adder');
  const view = progressView();
  openAdder(view);
  panel.classList.add('is-busy');
  const before = new Set(state.all.map((p) => p.id));
  let result;
  let failure = null;
  try {
    const up = await import('./upload.js');
    result = await up.addPhotos({
      files,
      key: state.key,
      repo: new up.Repo(adder.token, REPO),
      manifest: state.manifest,
      onProgress: ({ step, done, total, ratio, seconds }) =>
        step === 'pause'
          ? seconds && view.update(`GitHub asked for a short break. Carrying on in ${seconds < 90 ? `${seconds} seconds` : `${Math.ceil(seconds / 60)} minutes`}.`, view.ratio ?? 0)
          : step === 'video'
          ? view.update(`Shrinking and saving video, ${Math.round(ratio * 100)}% (${done + 1} of ${total})`, ratio)
          : step === 'prepare'
            ? view.update(`Preparing ${done + 1} of ${total}`, (done / total) * 0.6)
            : view.update(total ? `Saving ${Math.min(done, total)} of ${total}` : 'Saving', 0.6 + 0.4 * (total ? done / total : 1)),
      onSaved: ({ added, manifest }) => absorb(added, manifest),
    });
  } catch (err) {
    console.error(err);
    failure = err;
    result = err.result || { added: [], noLocation: [], duplicate: [], unreadable: [], videoUnsupported: [] };
  }
  adder.busy = false;
  wake?.release().catch(() => {});
  panel.classList.remove('is-busy');
  if (failure && (failure.code === 'token' || failure.code === 'denied')) {
    adder.token = null;
    const view = setupView('GitHub refused the saved key, maybe because it expired. Paste a new one. Photos saved so far are safe.');
    const details = detailsOf(failure);
    if (details) view.append(details);
    openAdder(view);
    return;
  }
  openAdder(doneView(result, failure));
  const fresh = state.all.filter((p) => !before.has(p.id)).map((p) => p.id);
  if (fresh.length) {
    const opts = { padding: viewPadding(), duration: calm() ? 0 : 1400, essential: true, maxZoom: 13 };
    if (fresh.length === 1 || spreadMeters(fresh) < 200) {
      const p = state.byId.get(fresh[0]);
      map.flyTo({ ...opts, center: [p.lng, p.lat], zoom: 13 });
    } else map.fitBounds(boundsOf(fresh), opts);
  }
}

$('#btn-add').addEventListener('click', () => {
  if (adder.busy) return openAdder($('#adder-body').firstChild);
  if (!adder.token) return openAdder(setupView());
  let seen = true;
  try {
    seen = !!localStorage.getItem(TIP_SEEN);
    localStorage.setItem(TIP_SEEN, '1');
  } catch {}
  if (coarse.matches && !seen) return openAdder(readyView());
  pickPhotos();
});
$('#file-input').addEventListener('change', (ev) => {
  const files = [...ev.target.files];
  ev.target.value = '';
  addFiles(files);
});
$('#adder-close').addEventListener('click', closeAdder);

/* --------------------------------------------------------------- lock -- */

function remember(lock, keyB64) {
  try {
    localStorage.setItem(REMEMBER, JSON.stringify({ salt: lock.salt, key: keyB64 }));
  } catch {}
}
function recall() {
  try {
    return JSON.parse(localStorage.getItem(REMEMBER) || 'null');
  } catch {
    return null;
  }
}
function forget() {
  try {
    localStorage.removeItem(REMEMBER);
  } catch {}
}

function describe(photos) {
  if (!photos.length) return 'No photos yet.';
  const places = new Set(photos.map(placeKey)).size;
  const first = photos.find((p) => p.t);
  const since = first ? `, since ${monthFmt.format(parseTime(first.t))}` : '';
  const videos = photos.filter((p) => p.kind === 'video').length;
  const what = videos ? `${plural(photos.length - videos, 'photo')} and ${plural(videos, 'video')}` : plural(photos.length, 'photo');
  return `${what} across ${plural(places, 'place')}${since}`;
}

function setPhotos(list) {
  state.all = list.filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng)).sort(oldestFirst);
  state.byId = new Map(state.all.map((p) => [p.id, p]));
  $('#summary').textContent = describe(state.all);
  const videos = state.all.filter((p) => p.kind === 'video').length;
  const kinds = $('#kinds');
  kinds.hidden = !(videos && videos < state.all.length); // only when there are both
  $('#kind-photo-n').textContent = (state.all.length - videos).toLocaleString('en');
  $('#kind-video-n').textContent = videos.toLocaleString('en');
  if (kinds.hidden) state.kind = 'all';
  showKind(state.kind || 'all');
}

// Which kinds are on the map: 'all', 'photo' or 'video'.
function showKind(kind) {
  state.kind = kind;
  for (const b of document.querySelectorAll('#kinds button')) b.setAttribute('aria-checked', String(b.dataset.kind === kind));
  state.photos = kind === 'all' ? state.all : state.all.filter((p) => (p.kind === 'video') === (kind === 'video'));
  state.index = new window.Supercluster({ radius: 60, maxZoom: 18, minPoints: 2 }); // grouped up to full zoom, so prints never pile up
  state.index.load(
    state.photos.map((p) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [p.lng, p.lat] }, properties: { id: p.id } })),
  );
  leafCache.clear();
  for (const rec of live.values()) {
    cancelAnimationFrame(rec.raf);
    rec.marker.remove();
  }
  live.clear();
  lastZoom = null;
  render();
}

for (const b of document.querySelectorAll('#kinds button')) {
  b.addEventListener('click', () => {
    if (state.kind === b.dataset.kind) return;
    closeSheet();
    showKind(b.dataset.kind);
  });
}

async function begin(key, manifest, { quick = false } = {}) {
  state.key = key;
  state.manifest = manifest;
  setPhotos(manifest.photos || []);
  loadUploadKey();

  const title = manifest.title || DEFAULT_TITLE;
  document.title = title;
  $('#title').textContent = title;
  // warm the thumbnails of the first stacks while the map flies
  state.all.slice(-12).forEach((p) => thumbURL(p.id));

  document.body.classList.add('is-open');
  $('#lock').inert = true;
  document.querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show');
  await mapLoaded;

  const reveal = () => {
    if (state.ready) return;
    state.ready = true;
    render();
  };
  if (calm() || !state.photos.length) {
    showEverything({ duration: 0 });
    reveal();
    return;
  }
  map.once('moveend', reveal);
  setTimeout(reveal, quick ? 2200 : 3400);
  showEverything({ duration: quick ? 1700 : 2800 });
}

function showForm() {
  document.body.classList.add('is-asking');
  if (!narrow.matches) $('#pass').focus();
}

function lockMessage(err) {
  if (err?.code === 'wrong') return 'That passphrase didn’t unlock it. Check it and try again.';
  if (err?.code === 'empty') return 'No photos have been added yet.';
  return 'The photos couldn’t load. Check your connection and try again.';
}

$('#lock-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const pass = $('#pass').value;
  if (!pass.trim()) return;
  const button = $('#unlock');
  const error = $('#lock-error');
  button.disabled = true;
  button.textContent = 'Unlocking…';
  error.textContent = '';
  try {
    const lock = await vault.readLock();
    const key = await vault.keyFromPassphrase(pass, lock);
    const manifest = await vault.readManifest(key);
    if ($('#remember').checked) remember(lock, await vault.exportKey(key));
    $('#pass').value = '';
    await begin(key, manifest);
  } catch (err) {
    console.error(err);
    error.textContent = lockMessage(err);
    button.disabled = false;
    button.textContent = 'Unlock';
    $('#pass').select();
  }
});

(async function boot() {
  const saved = recall();
  if (saved) {
    try {
      const lock = await vault.readLock();
      if (lock.salt === saved.salt) {
        const key = await vault.importKey(saved.key);
        const manifest = await vault.readManifest(key);
        return begin(key, manifest, { quick: true });
      }
    } catch (err) {
      if (err?.code === 'network') {
        showForm();
        $('#lock-error').textContent = lockMessage(err);
        return;
      }
    }
    forget();
  }
  showForm();
})();
