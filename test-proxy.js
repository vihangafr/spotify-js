'use strict';
// Proves every network call goes through the proxy: a local CONNECT proxy records each host it tunnels.
// Covers details, search, the converter (get-id/download/audio), cover art, and the YouTube fallback.
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sp = require('./index');

const hosts = new Set();
const proxy = http.createServer();
proxy.on('connect', (req, sock, head) => {
  const [host, port] = req.url.split(':');
  hosts.add(host);
  const up = net.connect(+port, host, () => { sock.write('HTTP/1.1 200 Connection Established\r\n\r\n'); up.write(head); up.pipe(sock); sock.pipe(up); });
  up.on('error', () => sock.destroy()); sock.on('error', () => up.destroy());
});

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spproxy-'));
const seen = () => [...hosts].sort().join(', ');
const fail = m => { console.error('FAIL:', m, '| hosts:', seen()); process.exit(1); };

proxy.listen(0, async () => {
  sp.setProxy(`http://127.0.0.1:${proxy.address().port}`);
  try {
    await sp.details('track/4cOdK2wGLETKBW3PvgPWqT');
    if (![...hosts].some(h => h.includes('open.spotify.com'))) fail('details bypassed proxy');
    const hits = await sp.search('daft punk get lucky', { limit: 2 });
    if (!hits.length || !hosts.has('spotifydown.app')) fail('search bypassed proxy');
    const r = await sp.download('track/4cOdK2wGLETKBW3PvgPWqT', { dir, format: 'mp3' });
    if (!r.tagged || !r.cover) fail('download not tagged');
    if (!r.matched || r.matched.via !== 'spotifydown') fail('converter route not used');
    if (![...hosts].some(h => /dlsrv|spotifycdn/.test(h))) fail('audio/cover not tunneled');
    // YouTube-fallback request path (search host used by the fallback matcher).
    const yt = await sp._youtubeSearch('rick astley never gonna give you up');
    if (!yt.length || !hosts.has('cnvmp3.click')) fail('YouTube fallback search bypassed proxy');
    console.log('ok: all calls tunneled via proxy. hosts:', seen());
    sp.setProxy(null);
    const n = hosts.size;
    await sp.details('album/4m2880jivSbbyEGAKfITCa');
    await sp._youtubeSearch('daft punk one more time');
    console.log('proxy off -> new proxied hosts:', hosts.size - n, '(expected 0)');
    if (hosts.size !== n) fail('requests still proxied after setProxy(null)');
    proxy.close(); process.exit(0);
  } catch (e) { fail(e.message); }
});
