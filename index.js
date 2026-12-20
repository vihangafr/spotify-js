'use strict';
/**
 * Spotify scraper, no API key, cookie or proxy.
 *  - details: Spotify's public embed pages (track, album, playlist, artist, show)
 *  - search:  Deezer's public search API (Spotify's own search needs a login token)
 *  - download: Spotify audio is DRM-protected and is NOT touched. The track is matched
 *    by artist/title/duration to a YouTube upload and that audio is downloaded instead.
 *    The official 30s Spotify preview is available through preview().
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SNAPANY_API = 'https://api.snapany.com/v1/extract/post';
const SNAPANY_KEY = 'a5wU-SVyy5gXIyMbPQIfIz7UP7rCBp76U8Z8i-FtDMU';
const CNV = 'https://cnvmp3.click';

class SpotifyError extends Error {
  constructor(message, extra = {}) {
    super(message);
    this.name = 'SpotifyError';
    Object.assign(this, extra);
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Third-party Spotify downloader (plain JSON API, no key/cookie/captcha). Mirrors are tried in order.
const MIRRORS = ['https://spotifydown.app', 'https://spotifydown.net'];

async function mirrorJson(pathAndQuery, body) {
  let last;
  for (const base of MIRRORS) {
    try {
      const res = await http(`${base}${pathAndQuery}`, {
        tries: 2, timeout: 45000,
        method: body ? 'POST' : 'GET',
        headers: { referer: `${base}/`, origin: base, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let data;
      try { data = JSON.parse(text); } catch { throw new Error(`HTTP ${res.status}, not JSON`); }
      if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
      return { data, base };
    } catch (e) { last = e; }
  }
  throw new SpotifyError(`Downloader service unavailable: ${last && last.message}`, { cause: last });
}

let proxyUrl = process.env.SPOTIFY_PROXY || null;
let proxyAgent = null;

/** Route every request (details, search, converter, YouTube fallback, covers, audio) through your own proxy, e.g. 'http://user:pass@host:8080'. null disables. */
function setProxy(url) {
  proxyUrl = url || null;
  proxyAgent = null;
}

function transport() {
  if (!proxyUrl) return { fn: fetch, extra: {} };
  const undici = require('undici');
  proxyAgent = proxyAgent || new undici.ProxyAgent(proxyUrl);
  return { fn: undici.fetch, extra: { dispatcher: proxyAgent } };
}

async function http(url, { tries = 3, timeout = 30000, ...opts } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const { fn, extra } = transport();
      const res = await fn(url, { ...opts, ...extra, headers: { 'user-agent': UA, ...(opts.headers || {}) }, signal: AbortSignal.timeout(timeout) });
      if (res.status >= 500 && i < tries - 1) { last = new Error(`HTTP ${res.status}`); await sleep(700 * (i + 1)); continue; }
      return res;
    } catch (e) {
      last = e;
      if (i < tries - 1) await sleep(700 * (i + 1));
    }
  }
  throw new SpotifyError(`Request failed: ${url} (${last && last.message})`, { cause: last });
}

const TYPES = ['track', 'album', 'playlist', 'artist', 'show', 'episode'];

/** Parses a Spotify URL, URI (spotify:track:ID) or "type/ID". Returns { type, id } */
function parse(input) {
  if (!input) throw new SpotifyError('A Spotify URL, URI or id is required');
  const s = String(input).trim();
  let m = s.match(/^spotify:(\w+):([A-Za-z0-9]{22})$/);
  if (m && TYPES.includes(m[1])) return { type: m[1], id: m[2] };
  m = s.match(/open\.spotify\.com\/(?:intl-[a-z-]+\/)?(?:embed\/)?(track|album|playlist|artist|show|episode)\/([A-Za-z0-9]{22})/);
  if (m) return { type: m[1], id: m[2] };
  m = s.match(/^(track|album|playlist|artist|show|episode)\/([A-Za-z0-9]{22})$/);
  if (m) return { type: m[1], id: m[2] };
  if (/^[A-Za-z0-9]{22}$/.test(s)) return { type: 'track', id: s };
  throw new SpotifyError(`Not a Spotify link: ${s}`);
}

const bestImage = list => (list || []).filter(i => i && i.url).sort((a, b) => (b.maxWidth || b.width || 0) - (a.maxWidth || a.width || 0))[0] || null;
const idOf = uri => (String(uri || '').split(':')[2] || null);

function mapTrackItem(t, extra = {}) {
  const id = idOf(t.uri);
  return {
    type: 'track', id, uri: t.uri, url: `https://open.spotify.com/track/${id}`,
    title: t.title, artists: String(t.subtitle || '').split(/,\s*|\u00a0/).map(s => s.trim()).filter(Boolean),
    duration: t.duration || null, explicit: !!t.isExplicit, playable: t.isPlayable !== false,
    preview: (t.audioPreview && t.audioPreview.url) || null, ...extra,
  };
}

/**
 * Details for a track, album, playlist, artist (top tracks), show or episode.
 * Tracks come with cover art and a 30s preview; collections with their track list.
 */
async function details(input) {
  const { type, id } = parse(input);
  const res = await http(`https://open.spotify.com/embed/${type}/${id}`, { headers: { 'accept-language': 'en' } });
  if (res.status === 404) throw new SpotifyError(`Not found: ${type}/${id}`, { status: 404 });
  const html = await res.text();
  const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  let e;
  try { e = JSON.parse(m[1]).props.pageProps.state.data.entity; } catch { e = null; }
  if (!e) {
    // Embed page unavailable: fall back to the third-party metadata API.
    try {
      const { data: d } = await mirrorJson(`/api/spotify/?url=${encodeURIComponent(`https://open.spotify.com/${type}/${id}`)}`);
      if (d && d.title && d.type === type) {
        const base = { type, id, uri: `spotify:${type}:${id}`, url: `https://open.spotify.com/${type}/${id}`, title: d.title, name: d.title, cover: d.cover || null, images: d.cover ? [{ url: d.cover }] : [], color: null };
        if (type === 'track') return { ...base, artists: [{ name: d.artist, id: null, url: null }], releaseDate: null, duration: d.duration_ms || null, explicit: false, playable: true, preview: d.previewUrl || null };
        const tracks = (d.tracks || []).map((t, i) => ({ type: 'track', id: t.id, uri: `spotify:track:${t.id}`, url: `https://open.spotify.com/track/${t.id}`, title: t.title, artists: [t.artist].filter(Boolean), duration: t.duration_ms || null, explicit: false, playable: true, preview: t.previewUrl || null, position: i + 1 }));
        return { ...base, subtitle: d.artist || null, releaseDate: null, totalDuration: tracks.reduce((a, t) => a + (t.duration || 0), 0), trackCount: tracks.length, tracks };
      }
    } catch { /* report the original problem below */ }
    throw new SpotifyError(`Could not read ${type}/${id} (HTTP ${res.status}); it may be unavailable or Spotify changed its embed page`, { status: res.status });
  }

  const common = { type: e.type || type, id, uri: e.uri, url: `https://open.spotify.com/${type}/${id}`, title: e.title || e.name, name: e.name };
  const vi = e.visualIdentity || {};
  const cover = bestImage(vi.image) || bestImage(e.coverArt && e.coverArt.sources) || bestImage(e.relatedEntityCoverArt);
  const images = [...(vi.image || []), ...((e.coverArt && e.coverArt.sources) || []), ...(e.relatedEntityCoverArt || [])].filter(i => i && i.url);
  const color = vi.backgroundBase ? `#${[vi.backgroundBase.red, vi.backgroundBase.green, vi.backgroundBase.blue].map(n => n.toString(16).padStart(2, '0')).join('')}` : null;

  if (common.type === 'track') {
    return {
      ...common, artists: (e.artists || []).map(a => ({ name: a.name, id: idOf(a.uri), url: `https://open.spotify.com/artist/${idOf(a.uri)}` })),
      releaseDate: (e.releaseDate && e.releaseDate.isoString) || null, duration: e.duration || null,
      explicit: !!e.isExplicit, playable: e.isPlayable !== false, preview: (e.audioPreview && e.audioPreview.url) || null,
      cover: cover && cover.url, images, color,
    };
  }
  if (['album', 'playlist', 'artist'].includes(common.type)) {
    const tracks = (e.trackList || []).map((t, i) => mapTrackItem(t, { position: i + 1, cover: common.type === 'album' && cover ? cover.url : undefined }));
    return {
      ...common, subtitle: e.subtitle || null, owner: common.type === 'playlist' ? e.subtitle : undefined,
      releaseDate: (e.releaseDate && e.releaseDate.isoString) || null, cover: cover && cover.url, images, color,
      totalDuration: tracks.reduce((a, t) => a + (t.duration || 0), 0), trackCount: tracks.length, tracks,
      note: tracks.length >= 50 ? 'Spotify embeds expose at most the first ~50 tracks' : undefined,
    };
  }
  return { ...common, subtitle: e.subtitle || null, duration: e.duration || null, explicit: !!e.isExplicit, preview: (e.audioPreview && e.audioPreview.url) || null, cover: cover && cover.url, images, color, tracks: (e.trackList || []).map(t => mapTrackItem(t)) };
}

/** oEmbed (title + thumbnail + player html) for any Spotify link. */
async function oembed(input) {
  const { type, id } = parse(input);
  const res = await http(`https://open.spotify.com/oembed?url=${encodeURIComponent(`https://open.spotify.com/${type}/${id}`)}`);
  if (!res.ok) throw new SpotifyError(`oEmbed failed (HTTP ${res.status})`, { status: res.status });
  return res.json();
}

/**
 * Search the music catalog. Spotify's own search needs a login token, so results come from
 * Deezer's public API: { source: 'deezer', id, title, artists, album, duration, cover, preview, url }.
 * Pass any result (or "artist - title") to download().
 * opts: { type: 'track'|'album'|'artist'|'playlist', limit }
 */
async function search(query, { type = 'track', limit = 20, index = 0 } = {}) {
  if (!query) throw new SpotifyError('query is required');
  if (!['track', 'album', 'artist', 'playlist'].includes(type)) throw new SpotifyError(`Invalid type: ${type}`);
  if (type === 'track' && index === 0) {
    try {
      const { data } = await mirrorJson(`/api/spotify/?url=${encodeURIComponent(query)}`);
      if (data.type === 'search' && Array.isArray(data.items) && data.items.length) {
        return data.items.slice(0, limit).map(x => ({ source: 'deezer', type: 'track', id: String(x.id), url: `https://www.deezer.com/track/${x.id}`, title: x.title, artists: [x.artist].filter(Boolean), album: x.album, duration: (x.duration || 0) * 1000, cover: x.thumbnail, preview: x.previewUrl || null }));
      }
    } catch { /* fall through to Deezer directly */ }
  }
  const res = await http(`https://api.deezer.com/search/${type}?q=${encodeURIComponent(query)}&limit=${Math.min(limit, 100)}&index=${index}`);
  const data = await res.json();
  if (data.error) throw new SpotifyError(`Search failed: ${data.error.message || data.error.type}`, { body: data.error });
  return (data.data || []).map(x => {
    const base = { source: 'deezer', type, id: String(x.id), url: x.link };
    if (type === 'track') return { ...base, title: x.title, artists: [x.artist && x.artist.name].filter(Boolean), album: x.album && x.album.title, duration: (x.duration || 0) * 1000, explicit: !!x.explicit_lyrics, cover: x.album && (x.album.cover_xl || x.album.cover_big), preview: x.preview || null };
    if (type === 'album') return { ...base, title: x.title, artists: [x.artist && x.artist.name].filter(Boolean), tracks: x.nb_tracks, cover: x.cover_xl || x.cover_big };
    if (type === 'artist') return { ...base, title: x.name, fans: x.nb_fan, albums: x.nb_album, cover: x.picture_xl || x.picture_big };
    return { ...base, title: x.title, tracks: x.nb_tracks, owner: x.user && x.user.name, cover: x.picture_xl || x.picture_big };
  });
}

/** Official 30s MP3 preview of a Spotify track, saved to disk. Returns the file path. */
async function preview(input, { dir = process.cwd() } = {}) {
  const t = await details(input);
  if (t.type !== 'track') throw new SpotifyError('preview() needs a track');
  if (!t.preview) throw new SpotifyError('This track has no preview');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${safeName(`${t.artists.map(a => a.name).join(', ')} - ${t.title}`)} (preview).mp3`);
  await saveUrl(t.preview, file);
  return file;
}

// ---- download (via YouTube match) ----------------------------------------------------------

function safeName(s) {
  return String(s).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 140) || 'track';
}

async function saveUrl(url, file, onProgress) {
  const res = await http(url, { timeout: 120000 });
  if (!res.ok || !res.body) throw new SpotifyError(`Download failed (HTTP ${res.status}) from ${new URL(url).hostname}`, { status: res.status });
  const total = Number(res.headers.get('content-length')) || 0;
  let done = 0;
  const src = Readable.fromWeb(res.body);
  if (onProgress) src.on('data', c => { done += c.length; onProgress({ downloaded: done, total }); });
  await pipeline(src, fs.createWriteStream(file));
  return file;
}

async function youtubeSearch(query) {
  const res = await http(`${CNV}/s/`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', referer: `${CNV}/` }, body: new URLSearchParams({ search: query }).toString() });
  const text = await res.text();
  let list;
  try { list = JSON.parse(text.slice(text.indexOf('['))); } catch { throw new SpotifyError(`YouTube search failed: ${text.trim().slice(0, 80)}`); }
  if (list.error) throw new SpotifyError(`YouTube search failed: ${list.error}`);
  return list.map(x => ({ id: x.videoId, title: x.title }));
}

async function youtubeInfo(id) {
  const link = `https://youtu.be/${id}`;
  const ts = String(Date.now());
  const sig = crypto.createHmac('sha256', SNAPANY_KEY).update(`${link}en${ts}`).digest('hex');
  const res = await http(SNAPANY_API, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'accept-language': 'en', 'g-timestamp': ts, 'g-footer': sig, 'x-no-error-toast': '1', origin: 'https://snapany.com', referer: 'https://snapany.com/' },
    body: JSON.stringify({ link }), timeout: 45000,
  });
  const data = JSON.parse(await res.text().then(t => t || '{}'));
  if (data.code === 'free_limit_exceeded' || res.status === 429) throw new SpotifyError('Rate limited by the audio extractor (free quota used up for this IP); wait and retry later', { code: 'RATE_LIMITED' });
  const aud = (data.medias || []).find(m => m.media_type === 'audio');
  const vid = (data.medias || []).find(m => m.media_type === 'video') || {};
  if (!aud) throw new SpotifyError(data.message || 'No audio stream found', { body: data });
  return { id, title: data.title, duration: (vid.duration || aud.duration || 0) * 1000, audioUrl: aud.resource_url, proxyUrl: aud.resource_proxy_url || null };
}

const norm = s => String(s).toLowerCase().replace(/\(.*?\)|\[.*?\]/g, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Rank search hits by how much they look like the studio audio of this track. */
function scoreCandidate(c, { title, artists }) {
  const t = c.title.toLowerCase();
  const words = norm(title).split(' ').filter(w => w.length > 2);
  const artist = norm(artists[0] || '');
  let s = 0;
  if (words.length && !words.some(w => norm(c.title).includes(w))) return -100;
  s += words.filter(w => norm(c.title).includes(w)).length * 2;
  if (artist && norm(c.title).includes(artist)) s += 2;
  if (/\b(official audio|audio|topic|provided to youtube)\b/.test(t)) s += 3;
  if (/official (music )?video|mv\b/.test(t)) s += 1;
  if (/\b(live|cover|remix|karaoke|reaction|instrumental|sped up|slowed|nightcore|8d|lyrics?|tutorial|piano|acoustic)\b/.test(t) && !/\b(live|cover|remix|karaoke|reaction|instrumental|sped up|slowed|nightcore|8d|lyrics?|tutorial|piano|acoustic)\b/.test(title.toLowerCase())) s -= 5;
  return s;
}

/**
 * Find the YouTube upload that best matches a track. The extractor has a small free quota, so
 * candidates are ranked by title first and only the top ones are verified by duration.
 */
async function matchYoutube(meta, { maxChecks = 2 } = {}) {
  const { title, artists, duration } = meta;
  const artist = artists[0] || '';
  const cands = new Map();
  for (const q of [`${artist} ${title} audio`, `${artist} - ${title}`]) {
    for (const c of await youtubeSearch(q)) if (!cands.has(c.id)) cands.set(c.id, c);
    if (cands.size >= 6) break;
  }
  const ranked = [...cands.values()].map(c => ({ ...c, score: scoreCandidate(c, meta) })).filter(c => c.score > -100).sort((a, b) => b.score - a.score).slice(0, maxChecks);
  if (!ranked.length) throw new SpotifyError(`No matching audio found for "${artist} - ${title}"`);
  let best = null;
  for (const c of ranked) {
    const info = await youtubeInfo(c.id);
    const diff = duration && info.duration ? Math.abs(info.duration - duration) : 0;
    if (diff <= 6000) return { ...info, diff };
    if (diff <= 20000 && (!best || diff < best.diff)) best = { ...info, diff };
    await sleep(500);
  }
  if (!best) throw new SpotifyError(`No audio with a matching length found for "${artist} - ${title}"`);
  return best;
}

function hasFfmpeg() {
  return new Promise(resolve => { const p = spawn('ffmpeg', ['-version'], { stdio: 'ignore' }); p.on('error', () => resolve(false)); p.on('close', c => resolve(c === 0)); });
}

function ffmpeg(args) {
  return new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', ['-y', '-loglevel', 'error', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', d => { err += d; });
    p.on('error', e => reject(new SpotifyError(`ffmpeg failed to start: ${e.message}`)));
    p.on('close', c => (c === 0 ? resolve() : reject(new SpotifyError(`ffmpeg failed: ${err.trim().slice(-200)}`))));
  });
}

/**
 * Download a track's audio. `input` is a Spotify track link/URI/id, a search() result, or a plain
 * "artist - title" string. opts: { dir, format: 'mp3'|'m4a', filename, onProgress }.
 * Audio comes from a third-party downloader (mp3), with a YouTube-match fallback. Output is tagged
 * (title/artist/album/cover) when ffmpeg is installed; without ffmpeg you get the source file as
 * delivered (mp3 or m4a), untagged.
 */
async function download(input, opts = {}) {
  const { dir = process.cwd(), format = 'mp3', onProgress } = opts;
  if (!['mp3', 'm4a'].includes(format)) throw new SpotifyError(`Invalid format: ${format}`);
  let meta;
  if (input && typeof input === 'object') {
    meta = { title: input.title, artists: input.artists || [], album: input.album, duration: input.duration, cover: input.cover };
    if (input.type === 'track' && input.source !== 'deezer' && input.id && !meta.artists.length) meta = await trackMeta(input.id);
  } else if (/spotify/i.test(String(input)) || /^(track|album|playlist|artist|show|episode)\/[A-Za-z0-9]{22}$/.test(String(input).trim()) || /^[A-Za-z0-9]{22}$/.test(String(input).trim())) {
    const p = parse(input);
    if (p.type !== 'track') throw new SpotifyError(`download() takes a track; use downloadAll() for a ${p.type}`);
    meta = await trackMeta(p.id);
  } else {
    const [a, ...t] = String(input).split(/\s+-\s+/);
    meta = t.length ? { artists: [a.trim()], title: t.join(' - ').trim() } : { artists: [], title: a.trim() };
  }
  if (!meta.title) throw new SpotifyError('Could not determine the track title');

  fs.mkdirSync(dir, { recursive: true });
  const base = path.join(dir, opts.filename ? safeName(opts.filename) : safeName(`${meta.artists.join(', ')} - ${meta.title}`.replace(/^ - /, '')));
  const raw = `${base}.src`;
  let src;
  try { src = await fetchAudio(meta, raw, onProgress); } catch (e) { fs.rmSync(raw, { force: true }); throw e; }

  if (!(await hasFfmpeg())) {
    fs.renameSync(raw, `${base}.${src.container}`);
    return { file: `${base}.${src.container}`, track: meta, matched: src.matched, tagged: false };
  }
  let coverFile = null;
  if (meta.cover) {
    try { coverFile = `${base}.cover.jpg`; await saveUrl(meta.cover, coverFile); } catch { coverFile = null; }
  }
  const out = `${base}.${format}`;
  const tags = ['-metadata', `title=${meta.title}`, '-metadata', `artist=${meta.artists.join(', ')}`];
  if (meta.album) tags.push('-metadata', `album=${meta.album}`);
  if (meta.releaseDate) tags.push('-metadata', `date=${String(meta.releaseDate).slice(0, 10)}`);
  const args = ['-f', src.container === 'mp3' ? 'mp3' : 'mp4', '-i', raw];
  if (coverFile) args.push('-i', coverFile, '-map', '0:a', '-map', '1:v', '-disposition:v:0', 'attached_pic', '-c:v', 'mjpeg');
  else args.push('-map', '0:a');
  if (format === src.container) args.push('-c:a', 'copy');
  else if (format === 'mp3') args.push('-c:a', 'libmp3lame', '-b:a', '192k');
  else args.push('-c:a', 'aac', '-b:a', '192k');
  if (format === 'mp3') args.push('-id3v2_version', '3');
  args.push(...tags, out);
  try { await ffmpeg(args); } finally {
    fs.rmSync(raw, { force: true });
    if (coverFile) fs.rmSync(coverFile, { force: true });
  }
  return { file: out, track: meta, matched: src.matched, tagged: true, cover: !!coverFile };
}

/**
 * Get the audio into `raw`. Primary: third-party downloader (returns mp3). Fallback: match a YouTube
 * upload by title/duration and take its audio (m4a). Returns { container, matched }.
 */
async function fetchAudio(meta, raw, onProgress) {
  let primaryError;
  try {
    const { data: id, base } = await mirrorJson('/api/get-id/', { title: meta.title, artist: meta.artists[0] || '' });
    if (!id.success || !id.videoId) throw new Error(id.error || 'no match');
    const { data: dl } = await mirrorJson('/api/download/', { videoId: id.videoId, candidateIds: id.candidateIds || [], format: 'mp3', title: `${meta.artists[0] || ''} - ${meta.title}` });
    const direct = dl.downloadUrl || dl.mediaUrl;
    const urls = [direct, dl.mediaUrl, dl.proxyUrl && new URL(dl.proxyUrl, base).toString(), direct && `${base}/download.php?url=${encodeURIComponent(direct)}&name=track`].filter(Boolean);
    for (const u of [...new Set(urls)]) {
      try { await saveUrl(u, raw, onProgress); return { container: 'mp3', matched: { via: 'spotifydown', youtube: id.videoId } }; } catch (e) { primaryError = e; }
    }
  } catch (e) { primaryError = e; }

  try {
    const match = await matchYoutube(meta);
    try { await saveUrl(match.audioUrl, raw, onProgress); } catch (e) {
      if (!match.proxyUrl) throw e;
      await saveUrl(match.proxyUrl, raw, onProgress);
    }
    return { container: 'm4a', matched: { via: 'youtube', youtube: match.id, title: match.title, durationDiffMs: match.diff } };
  } catch (e) {
    throw new SpotifyError(`All download routes failed. Downloader: ${primaryError && primaryError.message}; fallback: ${e.message}`, { code: e.code });
  }
}

async function trackMeta(id) {
  const t = await details(`track/${id}`);
  return { id, title: t.title, artists: t.artists.map(a => a.name), album: null, duration: t.duration, cover: t.cover, releaseDate: t.releaseDate };
}

/**
 * Download every track of an album/playlist/artist link into `dir`, one at a time.
 * opts: same as download() plus { limit, delay (ms between tracks, default 1500), onTrack(result|error, index, track) }
 * Returns { ok: [...results], failed: [{ track, error }] }. Stops early on rate limiting.
 */
async function downloadAll(input, opts = {}) {
  const { limit, delay = 1500, onTrack, dir = process.cwd(), ...rest } = opts;
  const col = await details(input);
  if (!col.tracks || !col.tracks.length) throw new SpotifyError(`${col.type} has no tracks`);
  const folder = path.join(dir, safeName(col.title));
  const ok = [], failed = [];
  const list = col.tracks.slice(0, limit || col.tracks.length);
  for (let i = 0; i < list.length; i++) {
    const t = list[i];
    try {
      const meta = await trackMeta(t.id);
      if (col.type === 'album') meta.album = col.title;
      const r = await download({ ...meta, type: 'track', source: 'spotify' }, { ...rest, dir: folder, filename: `${String(i + 1).padStart(2, '0')} ${meta.artists.join(', ')} - ${meta.title}` });
      ok.push(r);
      if (onTrack) onTrack(r, i, t);
    } catch (e) {
      failed.push({ track: t, error: e.message });
      if (onTrack) onTrack(e, i, t);
      if (e.code === 'RATE_LIMITED') break;
    }
    if (i < list.length - 1) await sleep(delay);
  }
  return { collection: { type: col.type, title: col.title, url: col.url }, dir: folder, ok, failed };
}

module.exports = { parse, details, oembed, search, preview, download, downloadAll, setProxy, SpotifyError, _youtubeSearch: youtubeSearch };
