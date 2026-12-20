#!/usr/bin/env node
'use strict';
const sp = require('./index');

const [cmd, ...rest] = process.argv.slice(2);
const flags = {};
const args = [];
for (let i = 0; i < rest.length; i++) {
  if (rest[i].startsWith('--')) flags[rest[i].slice(2)] = rest[i + 1] && !rest[i + 1].startsWith('--') ? rest[++i] : true;
  else args.push(rest[i]);
}
const help = `spotifyjs <command>
  details <spotify url|uri|id>
  search <query> [--type track|album|artist|playlist] [--limit 10]
  preview <track url> [--dir out]               official 30s mp3
  download <track url | "artist - title"> [--format mp3|m4a] [--dir out]
  download-all <album/playlist/artist url> [--format mp3|m4a] [--dir out] [--limit N]
Add --json for raw JSON, --proxy http://user:pass@host:port to send every request through your own proxy (or set SPOTIFY_PROXY).`;
const ms = n => `${Math.floor(n / 60000)}:${String(Math.floor((n % 60000) / 1000)).padStart(2, '0')}`;
let last = -1;
if (flags.proxy) sp.setProxy(flags.proxy);
const progress = p => { const n = p.total ? Math.round((p.downloaded / p.total) * 100) : 0; if (n !== last) { last = n; process.stderr.write(`\r${n}%`); } };

(async () => {
  if (!cmd || cmd === 'help') return console.log(help);
  if (cmd === 'details') {
    const d = await sp.details(args[0]);
    if (flags.json) return console.log(JSON.stringify(d, null, 2));
    console.log(`${d.type}: ${d.title}${d.artists ? ` - ${d.artists.map(a => a.name).join(', ')}` : ''}${d.duration ? ` (${ms(d.duration)})` : ''}`);
    if (d.releaseDate) console.log(`released ${d.releaseDate.slice(0, 10)}`);
    if (d.cover) console.log(`cover ${d.cover}`);
    if (d.preview) console.log(`preview ${d.preview}`);
    (d.tracks || []).forEach((t, i) => console.log(`${String(i + 1).padStart(3)}. ${t.title} - ${t.artists.join(', ')} (${ms(t.duration || 0)})  ${t.url}`));
    return;
  }
  if (cmd === 'search') {
    const r = await sp.search(args.join(' '), { type: flags.type || 'track', limit: Number(flags.limit) || 10 });
    return console.log(flags.json ? JSON.stringify(r, null, 2) : r.map(x => `${x.title}${x.artists ? ` - ${x.artists.join(', ')}` : ''}${x.duration ? ` (${ms(x.duration)})` : ''}`).join('\n'));
  }
  if (cmd === 'preview') return console.log(await sp.preview(args[0], { dir: flags.dir }));
  if (cmd === 'download') {
    const r = await sp.download(args.join(' '), { dir: flags.dir, format: flags.format, onProgress: progress });
    process.stderr.write('\n');
    return console.log(flags.json ? JSON.stringify(r, null, 2) : `${r.file}\n(matched YouTube ${r.matched.youtube}: ${r.matched.title})`);
  }
  if (cmd === 'download-all') {
    const r = await sp.downloadAll(args[0], { dir: flags.dir, format: flags.format, limit: flags.limit && Number(flags.limit), onTrack: (x, i, t) => console.error(x instanceof Error ? `x ${t.title}: ${x.message}` : `ok ${x.file}`) });
    return console.log(`${r.ok.length} downloaded, ${r.failed.length} failed -> ${r.dir}`);
  }
  console.log(help);
  process.exit(1);
})().catch(e => { console.error(`Error: ${e.message}`); process.exit(1); });
