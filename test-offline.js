'use strict';
// Offline check of the download pipeline (YouTube matching, ffmpeg tagging, cover art, mp3/m4a) with a mocked network.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const sp = require('./index');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spjs-'));
const audio = path.join(tmp, 'a.m4a'), cover = path.join(tmp, 'c.jpg');
execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=d=2', '-c:a', 'aac', audio]);
execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=d=1:s=64x64', '-frames:v', '1', cover]);

let snapCalls = 0;
const real = global.fetch;
global.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.includes('cnvmp3.click/s/')) return new Response(JSON.stringify([{ title: 'Some Cover Band - Song X (cover)', videoId: 'COVER000000' }, { title: 'Artist - Song X (Official Audio)', videoId: 'GOOD0000000' }]));
  if (u.includes('api.snapany.com')) {
    snapCalls++;
    return new Response(JSON.stringify({ title: 'Artist - Song X (Official Audio)', medias: [{ media_type: 'video', duration: 2.4, variants: [] }, { media_type: 'audio', resource_url: 'https://gv.test/a', resource_proxy_url: 'https://proxy.test/a' }] }));
  }
  if (u === 'https://gv.test/a') return new Response('forbidden', { status: 403 }); // forces the proxy fallback
  if (u === 'https://proxy.test/a') return new Response(fs.readFileSync(audio), { headers: { 'content-length': String(fs.statSync(audio).size) } });
  if (u.endsWith('cover.jpg')) return new Response(fs.readFileSync(cover));
  throw new Error(`unexpected fetch ${u}`);
};

(async () => {
  assert.deepStrictEqual(sp.parse('spotify:track:4cOdK2wGLETKBW3PvgPWqT'), { type: 'track', id: '4cOdK2wGLETKBW3PvgPWqT' });
  assert.throws(() => sp.parse('nope'), /Not a Spotify link/);
  const meta = { title: 'Song X', artists: ['Artist'], album: 'Album Y', duration: 2400, cover: 'https://img.test/cover.jpg', type: 'track', source: 'spotify' };
  const mp3 = await sp.download(meta, { dir: tmp, format: 'mp3' });
  assert.ok(mp3.file.endsWith('.mp3') && fs.statSync(mp3.file).size > 1000 && mp3.tagged && mp3.cover);
  assert.strictEqual(mp3.matched.youtube, 'GOOD0000000');
  const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format_tags=title,artist,album:stream=codec_type,codec_name', '-of', 'json', mp3.file]));
  assert.strictEqual(probe.format.tags.title, 'Song X');
  assert.strictEqual(probe.format.tags.artist, 'Artist');
  assert.strictEqual(probe.format.tags.album, 'Album Y');
  assert.deepStrictEqual(probe.streams.map(s => s.codec_type).sort(), ['audio', 'video']);
  const m4a = await sp.download('Artist - Song X', { dir: tmp, format: 'm4a', filename: 'plain' });
  assert.ok(m4a.file.endsWith('.m4a') && fs.statSync(m4a.file).size > 1000);
  assert.deepStrictEqual(fs.readdirSync(tmp).filter(f => /\.src\.|\.cover\./.test(f)), []);
  global.fetch = real;
  console.log('ok: mp3 tagged with cover, m4a plain, proxy fallback used, no temp files left; extractor calls:', snapCalls);
})().catch(e => { console.error(e); process.exit(1); });
