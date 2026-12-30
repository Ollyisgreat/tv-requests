'use strict';
/* Setup lives in the part of the address after '#', which browsers never send
   to a server, and in this device's storage. Nothing private is in this repo. */

const STORE = 'tv-requests';
const $ = (id) => document.getElementById(id);

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k in el) el[k] = v;
    else el.setAttribute(k, v);
  }
  el.append(...kids.flat().filter((x) => x != null && x !== false));
  return el;
}

/* ---------- configuration ---------- */

function encode(cfg) {
  const bytes = new TextEncoder().encode(JSON.stringify(cfg));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function decode(text) {
  try {
    const raw = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
    const cfg = JSON.parse(new TextDecoder().decode(Uint8Array.from(raw, (c) => c.charCodeAt(0))));
    return /^https:\/\//.test(cfg.url) && cfg.sonarr && cfg.radarr ? cfg : null;
  } catch { return null; }
}
const linkFor = (cfg) => location.origin + location.pathname + '#' + encode(cfg);

function loadConfig() {
  const fromLink = decode(location.hash.slice(1));
  if (fromLink) { saveConfig(fromLink); return fromLink; }
  let saved = null;
  try { saved = decode(localStorage.getItem(STORE) || ''); } catch { /* storage blocked */ }
  // Put it back in the address so bookmarks and home-screen icons carry it.
  if (saved) history.replaceState(null, '', '#' + encode(saved));
  return saved;
}
function saveConfig(cfg) {
  try { localStorage.setItem(STORE, encode(cfg)); } catch { /* the link still works */ }
}

/* ---------- Sonarr and Radarr ---------- */

class ApiError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

// Sonarr 3 leaves the cross-site header off its "wrong key" reply, so the browser
// reports it like a dead connection. A request that doesn't need to read the
// reply tells the two apart.
async function explain(cfg, app, error) {
  if (error.name !== 'TypeError') throw error;
  await fetch(`${cfg.url}/${app}/`, { mode: 'no-cors', credentials: 'omit', signal: AbortSignal.timeout(15000) }).catch(() => { throw error; });
  throw new ApiError('Refused', 401);
}

async function api(cfg, app, path, { method = 'GET', body, signal } = {}) {
  const timeout = AbortSignal.timeout(45000);
  const res = await fetch(`${cfg.url}/${app}/api/v3/${path}`, {
    method,
    headers: { 'X-Api-Key': cfg[app].key, ...(body && { 'Content-Type': 'application/json' }) },
    body: body && JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  }).catch((e) => explain(cfg, app, e));
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (!res.ok) {
    const detail = Array.isArray(data) ? data.map((e) => e.errorMessage).join(' ') : data?.message;
    throw new ApiError(detail || `Error ${res.status}`, res.status);
  }
  return data;
}

let cfg = null;
const library = { tv: new Map(), film: new Map() }; // by tvdbId / tmdbId
let libraryLoaded = { tv: false, film: false };

async function loadLibrary() {
  const load = async (kind, app, path, id) => {
    const items = await api(cfg, app, path);
    library[kind] = new Map(items.map((x) => [x[id], x]));
    libraryLoaded[kind] = true;
  };
  await Promise.allSettled([
    load('tv', 'sonarr', 'series', 'tvdbId'),
    load('film', 'radarr', 'movie', 'tmdbId'),
    loadQueue(),
  ]);
}

/* ---------- downloads under way ---------- */

const queue = { tv: [], film: [] };

async function loadQueue() {
  const load = async (kind, app, query) => { queue[kind] = (await api(cfg, app, `queue?page=1&pageSize=500&${query}`)).records || []; };
  await Promise.allSettled([
    load('tv', 'sonarr', 'includeEpisode=true&includeUnknownSeriesItems=false'),
    load('film', 'radarr', 'includeUnknownMovieItems=false'),
  ]);
}

// "1.02:30:00" or "00:12:30" to minutes.
function minutesLeft(text) {
  const m = /^(?:(\d+)\.)?(\d+):(\d+):(\d+)/.exec(text || '');
  return m ? (m[1] || 0) * 1440 + m[2] * 60 + +m[3] + m[4] / 60 : null;
}
function sayLeft(min) {
  if (min == null) return '';
  if (min < 1) return ', nearly done';
  if (min < 90) return `, about ${Math.round(min)} min left`;
  if (min < 2160) return `, about ${Math.round(min / 60)} hours left`;
  return `, about ${Math.round(min / 1440)} days left`;
}

function nameDownload(kind, rows) {
  if (kind === 'film') return '';
  const eps = rows.map((q) => q.episode).filter(Boolean);
  if (!eps.length) return 'Episode';
  const seasons = [...new Set(eps.map((e) => e.seasonNumber))];
  const place = seasons.length > 1 ? 'Several seasons' : seasons[0] ? `Season ${seasons[0]}` : 'Specials';
  if (eps.length > 1) return `${place}, ${eps.length} episodes`;
  const title = eps[0].title && !/^(TBA|episode \d+)$/i.test(eps[0].title) ? `: ${eps[0].title}` : '';
  return `${place}, episode ${eps[0].episodeNumber}${title}`;
}

// One entry for each download. A season pack is one download, listed once for each episode.
function downloadsOf(kind, item) {
  const groups = new Map();
  for (const q of queue[kind]) {
    if ((kind === 'film' ? q.movieId : q.seriesId) !== item.id) continue;
    const id = q.downloadId || `row-${q.id}`;
    groups.set(id, [...(groups.get(id) || []), q]);
  }
  return [...groups.values()].map((rows) => {
    const q = rows[0], status = String(q.status).toLowerCase(), state = String(q.trackedDownloadState || '').toLowerCase();
    const done = q.size > 0 ? Math.min(Math.max(1 - q.sizeleft / q.size, 0), 1) : 0;
    const percent = Math.floor(done * 100 + 1e-6);
    const words = /failed/.test(status + state) ? 'Download failed'
      : status === 'completed' || /^import/.test(state) ? 'Downloaded, getting it ready'
        : status === 'warning' ? `${percent}%, stuck at the moment`
          : status === 'downloading' ? `${percent}%${sayLeft(minutesLeft(q.timeleft))}`
            : percent ? `${percent}%, paused` : 'Waiting to start';
    const e = q.episode || {};
    return { name: nameDownload(kind, rows), percent, words, order: (e.seasonNumber || 0) * 1000 + (e.episodeNumber || 0) };
  }).sort((a, b) => (b.percent > 0) - (a.percent > 0) || a.order - b.order);
}

function fillDownloads(box, kind, item) {
  const all = downloadsOf(kind, item), some = all.slice(0, 3);
  box.replaceChildren(...some.map((d) => {
    const fill = h('span');
    fill.style.width = `${d.percent}%`;
    return h('div', { class: 'download' },
      d.name && h('p', { class: 'which' }, d.name),
      h('div', { class: 'progress', role: 'progressbar', 'aria-label': `${item.title} ${d.name}`.trim(), 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(d.percent) }, fill),
      h('p', { class: 'left' }, d.words));
  }), ...(all.length > 3 ? [h('p', { class: 'left' }, `and ${all.length - 3} more`)] : []));
}

function downloads(r) {
  const item = existing(r);
  if (!item) return null;
  const box = h('div', { class: 'downloads', 'data-kind-of': r.kind, 'data-item': String(item.id) });
  fillDownloads(box, r.kind, item);
  return box;
}

// Keep the bars moving while the page is on screen. Bars change in place, and the page
// is only drawn again when a download starts or finishes.
const queueKey = () => ['tv', 'film'].map((k) => queue[k].map((q) => q.id).sort().join()).join('|');
async function tick() {
  if (document.hidden || !cfg || !($('results') || $('shelf'))) return;
  const before = queueKey();
  await loadQueue();
  if (queueKey() !== before) {
    await loadLibrary();
    if (!$('dialog').open && !document.querySelector('.item button:disabled, .delete:disabled')) redraw();
    return;
  }
  for (const box of document.querySelectorAll('.downloads')) {
    const item = everything().find((r) => r.kind === box.dataset.kindOf && String(r.data.id) === box.dataset.item);
    if (item) fillDownloads(box, item.kind, item.data);
  }
}
setInterval(tick, 20000);

const realSeasons = (s) => (s.seasons || []).filter((x) => x.seasonNumber > 0).sort((a, b) => a.seasonNumber - b.seasonNumber);
const existing = (r) => library[r.kind].get(r.kind === 'tv' ? r.data.tvdbId : r.data.tmdbId);

// Seasons of a show already in Sonarr that nobody has asked for yet.
function missingSeasons(series) {
  return realSeasons(series).filter((s) => {
    const st = s.statistics;
    return (!s.monitored || !series.monitored) && !(st && st.totalEpisodeCount > 0 && st.episodeFileCount >= st.totalEpisodeCount);
  });
}

function statusOf(kind, item) {
  const status = savedStatus(kind, item);
  return status?.[0] !== 'ready' && downloadsOf(kind, item).length ? ['wait', 'Downloading'] : status;
}

function savedStatus(kind, item) {
  if (kind === 'film') {
    if (item.hasFile) return ['ready', 'Ready to watch'];
    if (!item.monitored) return null;
    if (item.isAvailable === false) return ['wait', 'Asked for. Not released yet'];
    return ['wait', 'On its way'];
  }
  const st = item.statistics || {};
  const have = st.episodeFileCount || 0, want = st.episodeCount || 0;
  if (have && have >= want) return ['ready', 'Ready to watch'];
  if (have) return ['ready', `${have} of ${want} episodes ready`];
  if (item.monitored && realSeasons(item).some((s) => s.monitored)) return ['wait', 'On its way'];
  return null;
}

async function addShow(show, wanted) {
  const s = cfg.sonarr;
  const { id, addOptions, statistics, ...rest } = show;
  return api(cfg, 'sonarr', 'series', { method: 'POST', body: {
    ...rest,
    qualityProfileId: s.quality,
    ...(s.language && { languageProfileId: s.language }), // Sonarr 3 insists on this
    rootFolderPath: s.folder,
    monitored: true,
    seasonFolder: true,
    seasons: show.seasons.map(({ seasonNumber }) => ({ seasonNumber, monitored: wanted.includes(seasonNumber) })),
    addOptions: { ignoreEpisodesWithFiles: true, ignoreEpisodesWithoutFiles: false, searchForMissingEpisodes: true },
  } });
}

async function addSeasons(series, wanted) {
  const full = await api(cfg, 'sonarr', `series/${series.id}`);
  // A show switched off as a whole can still have seasons ticked. Untick those,
  // so switching it back on fetches only what was asked for.
  for (const s of full.seasons) s.monitored = wanted.includes(s.seasonNumber) || (full.monitored && s.monitored);
  full.monitored = true;
  const updated = await api(cfg, 'sonarr', `series/${series.id}`, { method: 'PUT', body: full });
  for (const seasonNumber of wanted) {
    await api(cfg, 'sonarr', 'command', { method: 'POST', body: { name: 'SeasonSearch', seriesId: series.id, seasonNumber } });
  }
  return updated;
}

async function addFilm(film) {
  const { id, ...rest } = film;
  return api(cfg, 'radarr', 'movie', { method: 'POST', body: {
    ...rest,
    qualityProfileId: cfg.radarr.quality,
    rootFolderPath: cfg.radarr.folder,
    monitored: true,
    minimumAvailability: 'released',
    addOptions: { searchForMovie: true },
  } });
}

async function reviveFilm(film) {
  const full = await api(cfg, 'radarr', `movie/${film.id}`);
  const updated = await api(cfg, 'radarr', `movie/${film.id}`, { method: 'PUT', body: { ...full, monitored: true } });
  await api(cfg, 'radarr', 'command', { method: 'POST', body: { name: 'MoviesSearch', movieIds: [film.id] } });
  return updated;
}

// Stop looking for it first, so that the server doesn't fetch the files again.
async function deleteFiles(kind, item, season) {
  if (kind === 'film') {
    const full = await api(cfg, 'radarr', `movie/${item.id}`);
    await api(cfg, 'radarr', `movie/${item.id}`, { method: 'PUT', body: { ...full, monitored: false } });
    const files = await api(cfg, 'radarr', `moviefile?movieId=${item.id}`);
    for (const f of files) await api(cfg, 'radarr', `moviefile/${f.id}`, { method: 'DELETE' });
    return;
  }
  const full = await api(cfg, 'sonarr', `series/${item.id}`);
  const one = season !== undefined;
  if (!one) full.monitored = false;
  for (const s of full.seasons) if (!one || s.seasonNumber === season) s.monitored = false;
  await api(cfg, 'sonarr', `series/${item.id}`, { method: 'PUT', body: full });
  const files = (await api(cfg, 'sonarr', `episodefile?seriesId=${item.id}`)).filter((f) => !one || f.seasonNumber === season);
  if (files.length) await api(cfg, 'sonarr', 'episodefile/bulk', { method: 'DELETE', body: { episodeFileIds: files.map((f) => f.id) } });
}

function removeItem(kind, item, withFiles) {
  return kind === 'film'
    ? api(cfg, 'radarr', `movie/${item.id}?deleteFiles=${withFiles}&addImportExclusion=false`, { method: 'DELETE' })
    : api(cfg, 'sonarr', `series/${item.id}?deleteFiles=${withFiles}&addImportListExclusion=false`, { method: 'DELETE' });
}

/* ---------- notifications ---------- */

// Posted as plain text so the browser sends it without a preflight.
async function notify(topic, title, message) {
  const res = await fetch('https://ntfy.sh/', {
    method: 'POST', body: JSON.stringify({ topic, title, message, tags: ['tv'] }), signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`ntfy error ${res.status}`);
}

function notifyAdded(what) {
  if (!cfg.ntfy) return;
  // The request has already gone through, so a failed notification is not shown.
  notify(cfg.ntfy, 'OllyTv request', `${cfg.who || 'Someone'} asked for ${what}`).catch((e) => console.warn(e));
}

/* ---------- shared bits of screen ---------- */

let toastTimer;
function toast(text) {
  $('toast').textContent = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').textContent = ''; }, 7000);
}

function posterUrl(item) {
  const img = (item.images || []).find((i) => i.coverType === 'poster');
  const url = item.remotePoster || img?.remoteUrl;
  return url && url.replace(/^http:/, 'https:').replace('/t/p/original/', '/t/p/w342/');
}

function poster(item) {
  const src = posterUrl(item);
  const blank = () => h('div', { class: 'poster' });
  if (!src) return blank();
  return h('img', { class: 'poster', loading: 'lazy', alt: '', src, onerror: (e) => e.target.replaceWith(blank()) });
}

function friendly(e) {
  if (e.status === 401) return 'The link on this device has stopped working. Ask for a new one.';
  if (e.status) return `That didn't work: ${e.message}`;
  return "Couldn't reach the TV server. Check your internet and try again.";
}

function choose(title, options, note) {
  return new Promise((resolve) => {
    const d = $('dialog');
    let picked = null;
    d.replaceChildren(...[
      h('h2', { id: 'dialog-title' }, title),
      note && h('p', {}, note),
      ...options.map(([label, value, look = 'go']) => h('button', { class: look, onclick: () => { picked = value; d.close(); } }, label)),
      h('button', { onclick: () => d.close() }, 'Cancel'),
    ].filter(Boolean));
    d.onclose = () => resolve(picked);
    d.showModal();
  });
}

/* ---------- main screen ---------- */

let results = [], filter = 'all', searchId = 0, searchAbort = null;

function seasonOptions(seasons, isNew) {
  const nums = seasons.map((s) => s.seasonNumber);
  const last = nums.at(-1);
  const options = [];
  if (nums.length > 1) options.push([`Just season ${nums[0]}`, [nums[0]]]);
  options.push([nums.length > 1 ? `Just the latest (season ${last})` : `Season ${last}`, [last]]);
  if (nums.length > 1) options.push([isNew ? `Everything (${nums.length} seasons)` : `All the rest (${nums.length} seasons)`, nums]);
  return options;
}

async function request(r, button) {
  const have = existing(r);
  const title = r.data.title;
  let wanted = [], label = title;
  if (r.kind === 'tv') {
    const seasons = have ? missingSeasons(have) : realSeasons(r.data);
    if (have || seasons.length > 1) {
      wanted = await choose(`How much of ${title}?`, seasonOptions(seasons, !have));
      if (!wanted) return;
    } else wanted = seasons.map((s) => s.seasonNumber);
    if (wanted.length === 1) label += `, season ${wanted[0]}`;
    else if (wanted.length > 1) label += `, ${wanted.length} seasons`;
  } else if (r.data.year) label += ` (${r.data.year})`;

  button.disabled = true;
  button.textContent = 'Adding…';
  try {
    const saved = r.kind === 'tv'
      ? await (have ? addSeasons(have, wanted) : addShow(r.data, wanted))
      : await (have ? reviveFilm(have) : addFilm(r.data));
    library[r.kind].set(r.kind === 'tv' ? r.data.tvdbId : r.data.tmdbId, saved);
    toast(`${title} has been added. It'll be in Jellyfin once it's downloaded.`);
    notifyAdded(label);
  } catch (e) {
    console.error(e);
    await loadLibrary(); // it may have been added by someone else, or despite a timeout
    toast(friendly(e));
  }
  renderLists();
}

const hasFiles = (kind, item) => (kind === 'film' ? item.hasFile : item.statistics?.episodeFileCount > 0);

async function remove(r, button) {
  const { kind } = r, item = existing(r), { title } = item;
  const app = kind === 'film' ? 'Radarr' : 'Sonarr';
  const files = hasFiles(kind, item);
  const seasons = kind === 'tv' ? item.seasons.filter((s) => s.statistics?.episodeFileCount > 0).sort((a, b) => a.seasonNumber - b.seasonNumber) : [];
  const how = files ? await choose(`Delete ${title}?`, [
    ...(seasons.length > 1 ? [['Just one season', 'season']] : []),
    [seasons.length > 1 ? 'Files of every season' : 'Just the files', 'files'],
    [`Files and remove from ${app}`, 'all'],
    [`Remove from ${app}, keep files`, 'entry'],
  ]) : 'entry';
  if (!how) return;
  const seasonName = (s) => (s.seasonNumber ? `Season ${s.seasonNumber}` : 'Specials');
  const episodes = (count) => `${count} episode${count > 1 ? 's' : ''}`;
  let season;
  if (how === 'season') {
    season = await choose(`Which season of ${title}?`, seasons.map((s) => [`${seasonName(s)} (${episodes(s.statistics.episodeFileCount)})`, s]));
    if (!season) return;
  }
  const n = kind === 'tv' ? item.statistics?.episodeFileCount : 0;
  const what = n ? `${n} episode file${n > 1 ? 's' : ''}` : 'The film file';
  const sure = await choose('Are you sure?', [[how === 'entry' ? 'Yes, remove it' : 'Yes, delete', true, 'danger']], {
    files: `${what} of ${title} will be deleted. It stays in ${app}, switched off so it isn't downloaded again.`,
    all: `${what} of ${title} will be deleted, and it will be removed from ${app}.`,
    entry: `${title} will be removed from ${app}.${files ? ' Its files stay on the server.' : ''}`,
    season: season && `${seasonName(season)} of ${title} (${episodes(season.statistics.episodeFileCount)}) will be deleted. That season is switched off so it isn't downloaded again.`,
  }[how]);
  if (!sure) return;
  button.disabled = true;
  button.textContent = 'Deleting…';
  try {
    if (season) await deleteFiles(kind, item, season.seasonNumber);
    else if (how === 'files') await deleteFiles(kind, item);
    else await removeItem(kind, item, how === 'all');
    toast(season ? `${seasonName(season)} of ${title} has been deleted.` : how === 'files' ? `The files of ${title} have been deleted.` : `${title} has been removed.`);
  } catch (e) {
    console.error(e);
    toast(friendly(e));
  }
  await loadLibrary();
  redraw();
}

// Only links made with "Can delete" show this.
const deleteButton = (r) => cfg.admin && existing(r) && h('button', {
  class: 'delete', 'aria-label': `Delete ${r.data.title}`, onclick: (e) => remove(r, e.currentTarget),
}, 'Delete');

// A title on the home screen.
function tile(r) {
  const [look, words] = statusOf(r.kind, r.data);
  return h('li', { class: 'tile' }, poster(r.data), h('h3', {}, r.data.title), h('p', { class: `status ${look}` }, words), downloads(r), deleteButton(r));
}

// A search result.
function card(r) {
  const have = existing(r);
  const status = have && statusOf(r.kind, have);
  const more = r.kind === 'tv' && have && missingSeasons(have).length > 0;
  const canAdd = !status || more;
  const button = canAdd && h('button', {
    class: status ? null : 'go',
    'aria-label': `${status ? 'Get more seasons of' : 'Add'} ${r.data.title}`,
    onclick: (e) => request(r, e.currentTarget),
  }, status ? 'Get more seasons' : 'Add');
  const seasons = realSeasons(r.data).length;
  const meta = [r.kind === 'tv' ? 'TV' : 'Film', r.data.year || null,
    r.kind === 'tv' && seasons ? `${seasons} season${seasons > 1 ? 's' : ''}` : null].filter(Boolean).join(' · ');
  return h('li', { class: 'item' }, poster(r.data), h('div', { class: 'body' },
    h('h3', {}, r.data.title),
    h('p', { class: 'meta' }, meta),
    r.data.overview && h('p', { class: 'overview' }, r.data.overview),
    status && h('p', { class: `status ${status[0]}` }, status[1]),
    downloads(r),
    button, deleteButton(r)));
}

const everything = () => [...[...library.tv.values()].map((data) => ({ kind: 'tv', data })),
  ...[...library.film.values()].map((data) => ({ kind: 'film', data }))];

function recent() {
  return everything().filter((r) => statusOf(r.kind, r.data) && !downloadsOf(r.kind, r.data).length)
    .sort((a, b) => (b.data.added || '').localeCompare(a.data.added || '')).slice(0, 12);
}

let notes = []; // problems from the last search

function renderLists() {
  const box = $('results');
  if (!box) return;
  if (!$('q').value.trim()) {
    const items = recent(), busy = everything().filter((r) => downloadsOf(r.kind, r.data).length);
    box.replaceChildren(
      ...(busy.length ? [h('h2', {}, 'Downloading now'), h('ul', { class: 'wall' }, busy.map(tile))] : []),
      ...(items.length || busy.length ? [h('div', { class: 'heading' }, h('h2', {}, 'Recently added'), h('button', { onclick: () => go('?library') }, `See all ${everything().length}`)), h('ul', { class: 'wall' }, items.map(tile))]
      : []));
    return;
  }
  const shown = results.filter((r) => filter === 'all' || r.kind === filter);
  box.replaceChildren(
    h('div', { class: 'tabs', role: 'group', 'aria-label': 'Show' },
      [['all', 'All'], ['tv', 'TV'], ['film', 'Films']].map(([value, label]) =>
        h('button', { 'aria-pressed': String(filter === value), onclick: () => { filter = value; renderLists(); } }, label))),
    ...notes.map((n) => h('p', { class: 'error' }, n)),
    shown.length ? h('ul', { class: 'list' }, shown.map(card))
      : notes.length < 2 ? h('p', { class: 'muted' }, 'Nothing found. Check the spelling, or try fewer words.') : '',
  );
}

const plain = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[^a-z0-9]/g, '');

// Take turns between TV and films, with exact title matches first.
function mix(tv, film, term) {
  const out = [];
  for (let i = 0; i < Math.max(tv.length, film.length); i++) {
    if (tv[i]) out.push({ kind: 'tv', data: tv[i] });
    if (film[i]) out.push({ kind: 'film', data: film[i] });
  }
  const exact = (r) => plain(r.data.title) === plain(term);
  return [...out.filter(exact), ...out.filter((r) => !exact(r))].slice(0, 40);
}

async function search(term) {
  searchAbort?.abort();
  const mine = ++searchId;
  if (!term) { renderLists(); return; }
  searchAbort = new AbortController();
  const { signal } = searchAbort;
  $('results').replaceChildren(h('h2', { role: 'status' }, 'Searching…'),
    h('ul', { class: 'wall loading', 'aria-hidden': 'true' }, [1, 2, 3, 4].map(() => h('li', { class: 'tile' }, h('div', { class: 'poster' })))));
  const q = 'lookup?term=' + encodeURIComponent(term);
  const [tv, film] = await Promise.allSettled([
    api(cfg, 'sonarr', 'series/' + q, { signal }),
    api(cfg, 'radarr', 'movie/' + q, { signal }),
    libraryLoaded.tv && libraryLoaded.film ? null : loadLibrary(),
  ]);
  if (mine !== searchId) return;
  notes = [];
  if (tv.status === 'rejected') notes.push(`TV search: ${friendly(tv.reason)}`);
  if (film.status === 'rejected') notes.push(`Film search: ${friendly(film.reason)}`);
  results = mix(tv.value || [], film.value || [], term);
  renderLists();
}

function showMain() {
  let timer;
  const run = () => { clearTimeout(timer); search($('q').value.trim()); };
  $('app').replaceChildren(
    h('h1', {}, cfg.who ? `What would you like to watch, ${cfg.who}?` : 'What would you like to watch?'),
    h('form', { class: 'search', role: 'search', onsubmit: (e) => { e.preventDefault(); $('q').blur(); run(); } },
      h('input', { id: 'q', type: 'search', placeholder: 'Name of a show or film', 'aria-label': 'Name of a show or film', autocomplete: 'off', enterKeyHint: 'search',
        oninput: () => { clearTimeout(timer); timer = setTimeout(run, 700); } }),
      h('button', { class: 'go' }, 'Search')),
    h('div', { id: 'results' }),
    h('footer', {}, h('button', { class: 'link', onclick: showSetup }, 'Settings')),
  );
  if (libraryLoaded.tv || libraryLoaded.film) renderLists();
  loadLibrary().then(() => { if (!searchBusy()) renderLists(); });
}
const searchBusy = () => !!$('q')?.value.trim();

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && cfg && ($('results') || $('shelf')) && !searchBusy()) loadLibrary().then(() => { if (!searchBusy()) redraw(); });
});

/* ---------- full library ---------- */

const show = { kind: 'all', sort: 'name' };
const sizeOf = (r) => (r.kind === 'film' ? r.data.sizeOnDisk : r.data.statistics?.sizeOnDisk) || 0;
const saySize = (n) => (n >= 1e12 ? `${(n / 1e12).toFixed(1)} TB` : n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`);
const SORTS = {
  name: (a, b) => (a.data.sortTitle || a.data.title).localeCompare(b.data.sortTitle || b.data.title, undefined, { numeric: true }),
  new: (a, b) => (b.data.added || '').localeCompare(a.data.added || ''),
  size: (a, b) => sizeOf(b) - sizeOf(a),
};

function line(r) {
  const [look, words] = statusOf(r.kind, r.data) || ['off', 'Not downloaded'];
  const size = cfg.admin && sizeOf(r) ? saySize(sizeOf(r)) : null;
  return h('li', { class: 'line' }, h('div', {},
    h('h3', {}, r.data.title),
    h('p', { class: 'meta' }, [r.kind === 'tv' ? 'TV' : 'Film', r.data.year || null, size].filter(Boolean).join(' · ')),
    h('p', { class: `status ${look}` }, words), downloads(r)), deleteButton(r));
}

function renderShelf() {
  const box = $('shelf');
  if (!box) return;
  const loaded = libraryLoaded.tv || libraryLoaded.film;
  const word = plain($('find').value);
  const items = everything().filter((r) => (show.kind === 'all' || r.kind === show.kind) && plain(r.data.title).includes(word)).sort(SORTS[show.sort]);
  const total = items.reduce((n, r) => n + sizeOf(r), 0);
  for (const b of document.querySelectorAll('[data-kind]')) b.setAttribute('aria-pressed', String(b.dataset.kind === show.kind));
  const missing = [['tv', 'TV shows'], ['film', 'Films']].filter(([k]) => !libraryLoaded[k]).map(([, name]) => name);
  box.replaceChildren(
    ...(loaded && missing.length ? [h('p', { class: 'error' }, `${missing.join(' and ')} couldn't be loaded.`)] : []),
    h('p', { class: 'muted', role: 'status' }, !loaded ? 'Loading…' : `${items.length} title${items.length === 1 ? '' : 's'}${cfg.admin && total ? `, ${saySize(total)}` : ''}`),
    h('ul', { class: 'lines' }, items.map(line)));
}

function showLibrary() {
  const sorts = [['name', 'A to Z'], ['new', 'Newest first'], ...(cfg.admin ? [['size', 'Biggest first']] : [])];
  $('app').replaceChildren(
    h('button', { onclick: () => go('') }, 'Back to search'),
    h('h1', { class: 'after' }, 'Library'),
    h('div', { class: 'tabs', role: 'group', 'aria-label': 'Show' }, [['all', 'All'], ['tv', 'TV'], ['film', 'Films']].map(([value, label]) =>
      h('button', { 'data-kind': value, onclick: () => { show.kind = value; renderShelf(); } }, label))),
    h('div', { class: 'tools' },
      h('input', { id: 'find', type: 'search', placeholder: 'Find in library', 'aria-label': 'Find in library', autocomplete: 'off', oninput: renderShelf }),
      h('select', { 'aria-label': 'Order', onchange: (e) => { show.sort = e.target.value; renderShelf(); } },
        sorts.map(([value, label]) => h('option', { value, selected: value === show.sort }, label)))),
    h('div', { id: 'shelf' }));
  renderShelf();
  loadLibrary().then(() => {
    renderShelf();
    if (!libraryLoaded.tv && !libraryLoaded.film) $('shelf')?.replaceChildren(h('p', { class: 'error' }, friendly({})));
  });
}

function redraw() { renderLists(); renderShelf(); }

// The full library has its own address, so the phone's Back works and a widget can open it.
function route() {
  if (new URLSearchParams(location.search).has('library')) showLibrary(); else showMain();
}
function go(query) {
  history.pushState(null, '', location.pathname + query + location.hash);
  route();
  scrollTo(0, 0);
}
addEventListener('popstate', () => { if (cfg) route(); });

/* ---------- setup screen ---------- */

const mostUsed = (items, key) => {
  const n = new Map();
  for (const x of items) n.set(x[key], (n.get(x[key]) || 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1])[0]?.[0];
};
const cleanPath = (p) => (p || '').replace(/[\\/]+$/, '');

async function options(draft, app) {
  const [profiles, folders, items, languages] = await Promise.all([
    api(draft, app, 'qualityprofile'), api(draft, app, 'rootfolder'),
    api(draft, app, app === 'sonarr' ? 'series' : 'movie'),
    app === 'sonarr' ? api(draft, app, 'languageprofile').catch(() => []) : [],
  ]);
  const parents = items.map((x) => ({ p: folders.find((f) => (x.path || '').startsWith(cleanPath(f.path)))?.path })).filter((x) => x.p);
  return { profiles, folders, quality: mostUsed(items, 'qualityProfileId'), folder: mostUsed(parents, 'p'),
    language: mostUsed(items, 'languageProfileId') || languages?.[0]?.id };
}

function showSetup() {
  const old = cfg || {};
  const url = h('input', { type: 'url', required: true, value: old.url || '', placeholder: 'https://yourname.server.bysh.me', autocapitalize: 'off' });
  const keyBox = (v) => h('input', { type: 'password', required: true, value: v || '', autocomplete: 'off' });
  const sonarr = keyBox(old.sonarr?.key), radarr = keyBox(old.radarr?.key);
  const msg = h('p', { class: 'error', role: 'alert' });
  const next = h('div');
  const button = h('button', { class: 'go' }, 'Connect');

  async function connect(e) {
    e.preventDefault();
    msg.textContent = ''; next.replaceChildren();
    let base;
    try { base = new URL(url.value.trim()); } catch { /* handled below */ }
    if (base?.protocol !== 'https:') { msg.textContent = 'The address needs to start with https://'; return; }
    const draft = { url: base.origin, sonarr: { key: sonarr.value.trim() }, radarr: { key: radarr.value.trim() } };
    button.disabled = true; button.textContent = 'Connecting…';
    const [s, r] = await Promise.allSettled([options(draft, 'sonarr'), options(draft, 'radarr')]);
    button.disabled = false; button.textContent = 'Connect';
    const problems = [['Sonarr', s], ['Radarr', r]].filter(([, x]) => x.status === 'rejected').map(([name, x]) =>
      `${name}: ${x.reason.status === 401 ? 'the server answered but refused. Check the API key.' : x.reason.status ? x.reason.message : "couldn't be reached at that address."}`);
    if (!problems.length) {
      for (const [name, x] of [['Sonarr', s], ['Radarr', r]]) {
        if (!x.value.folders.length) problems.push(`${name}: no root folder is set. Add one in its settings under Media Management.`);
      }
    }
    if (problems.length) { msg.textContent = problems.join(' '); return; }
    showDetails(next, draft, s.value, r.value, old);
  }

  $('app').replaceChildren(
    h('h1', {}, 'Set up OllyTv'),
    !cfg && h('p', {}, "If you were sent a link, open that instead. This page is for the person who runs the server."),
    h('form', { onsubmit: connect },
      h('label', {}, 'Server address', h('small', {}, 'Your appbox address, without /sonarr or /radarr'), url),
      h('label', {}, 'Sonarr API key', h('small', {}, 'In Sonarr: Settings, General, Security'), sonarr),
      h('label', {}, 'Radarr API key', h('small', {}, 'In Radarr: Settings, General, Security'), radarr),
      msg,
      h('div', { class: 'row' }, button, cfg && h('button', { type: 'button', onclick: route }, 'Back')),
    ), next);
  scrollTo(0, 0);
}

function showDetails(box, draft, s, r, old) {
  const pick = (list, label, chosen) => h('select', {}, list.map((x) => h('option', { value: String(x.value), selected: x.value === chosen }, x[label])));
  const quality = (o, prev) => pick(o.profiles.map((p) => ({ value: p.id, name: p.name })), 'name', prev?.quality ?? o.quality);
  const folder = (o, prev) => pick(o.folders.map((f) => ({ value: f.path, name: f.path })), 'name', prev?.folder ?? o.folder);
  const sq = quality(s, old.sonarr), sf = folder(s, old.sonarr), rq = quality(r, old.radarr), rf = folder(r, old.radarr);
  const topic = h('input', { value: old.ntfy || '', placeholder: 'Leave empty for no notifications', autocomplete: 'off', autocapitalize: 'off', pattern: '[A-Za-z0-9_\\-]{1,64}' });
  const testMsg = h('span', { class: 'muted', role: 'status' });
  const who = h('input', { value: old.who || '', placeholder: 'Mum', autocomplete: 'off' });
  const admin = h('input', { type: 'checkbox', checked: !!old.admin });
  const out = h('div');

  const build = () => ({
    ...draft,
    sonarr: { key: draft.sonarr.key, quality: Number(sq.value), folder: sf.value, language: s.language },
    radarr: { key: draft.radarr.key, quality: Number(rq.value), folder: rf.value },
    ntfy: topic.value.trim() || undefined, who: who.value.trim() || undefined, admin: admin.checked || undefined,
  });

  function makeLink(e) {
    e.preventDefault();
    const made = build();
    const link = linkFor(made);
    const copied = h('span', { role: 'status', class: 'muted' });
    out.replaceChildren(
      h('h2', {}, made.who ? `${made.who}'s link` : 'The link'),
      h('p', {}, 'Send this privately. It contains your API keys, so anyone who has it can control Sonarr and Radarr.'),
      h('div', { class: 'linkbox' }, link),
      h('div', { class: 'row' },
        h('button', { type: 'button', class: 'go', onclick: async () => {
          try { await navigator.clipboard.writeText(link); copied.textContent = 'Copied'; } catch { copied.textContent = 'Select the link above and copy it'; }
        } }, 'Copy link'),
        h('button', { type: 'button', onclick: () => {
          cfg = made; saveConfig(cfg); history.replaceState(null, '', '#' + encode(cfg)); showMain(); scrollTo(0, 0);
        } }, 'Use on this device'), copied),
      h('p', { class: 'muted' }, 'For another person, change the name above and make another link.'),
    );
    out.scrollIntoView({ behavior: 'smooth' });
  }

  box.replaceChildren(h('form', { onsubmit: makeLink },
    h('h2', {}, 'Connected. How should things be added?'),
    h('label', {}, 'TV quality', sq), h('label', {}, 'TV folder', sf),
    h('label', {}, 'Film quality', rq), h('label', {}, 'Film folder', rf),
    h('h2', {}, 'Tell me when something is added'),
    h('p', {}, 'Install the free ntfy app on your phone, make a topic here, then subscribe to that same topic in the app. Titles and names are sent through ntfy.sh, so keep the topic private.'),
    h('label', {}, 'ntfy topic', topic),
    h('div', { class: 'row' },
      h('button', { type: 'button', onclick: () => {
        topic.value = 'tv-' + [...crypto.getRandomValues(new Uint8Array(10))].map((b) => b.toString(16).padStart(2, '0')).join('');
      } }, 'Make a topic'),
      h('button', { type: 'button', onclick: async () => {
        if (!topic.value.trim() || !topic.reportValidity()) return;
        testMsg.textContent = 'Sending…';
        try { await notify(topic.value.trim(), 'OllyTv', 'Notifications are working'); testMsg.textContent = 'Sent. Check your phone.'; } catch { testMsg.textContent = "Couldn't send it."; }
      } }, 'Send a test'), testMsg),
    h('h2', {}, 'Who is this link for?'),
    h('label', {}, 'Name', h('small', {}, 'Shown in your notifications'), who),
    h('label', { class: 'check' }, admin, h('span', {}, 'Can delete shows and films', h('small', {}, 'Leave this off for other people'))),
    h('button', { class: 'go' }, 'Make the link'),
  ), out);
  box.scrollIntoView({ behavior: 'smooth' });
}

/* ---------- start ---------- */

function start() {
  cfg = loadConfig();
  if (cfg) route(); else showSetup();
}
addEventListener('hashchange', start);
start();
