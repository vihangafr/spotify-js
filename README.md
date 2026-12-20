# @vihangayt_npm/spotify.js

Spotify scraper. Node >= 18, no dependencies, no API key, cookie or proxy.

```js
const sp = require('@vihangayt_npm/spotify.js');

const t = await sp.details('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT');
// { title, artists[{name,id,url}], releaseDate, duration, explicit, preview, cover, images, color }
const album = await sp.details('spotify:album:4m2880jivSbbyEGAKfITCa');   // tracks[] (also playlist, artist top tracks, show)
await sp.oembed(url);
const hits = await sp.search('daft punk get lucky', { type: 'track', limit: 10 });
await sp.preview(trackUrl, { dir: './out' });                              // official 30s mp3
const r = await sp.download(trackUrl, { dir: './out', format: 'mp3' });    // or 'm4a'; also accepts a search hit or 'artist - title'
await sp.downloadAll(albumOrPlaylistUrl, { dir: './out', limit: 20 });
```

CLI: `npx -p @vihangayt_npm/spotify.js spotifyjs details <url>`, also `search`, `preview`, `download`, `download-all`.

## How each part works, and its limits

- **details**: Spotify's public embed pages (track, album, playlist, artist top tracks, show); if the embed
  page is unavailable it falls back to the same third-party service used for downloads. Embeds list at most
  the first ~50 tracks of a collection.
- **search**: Spotify's own search needs a login token, so results come from the third-party downloader's
  search (Deezer catalog), with Deezer's public API as backup. Results are Deezer entries (`source: 'deezer'`),
  not Spotify ids. Use them with `download()`, or paste a Spotify link into `details()`.
- **download**: Spotify's audio is DRM-protected and this package does not touch it. The track is converted by
  a third-party downloader (spotifydown.app, mirror spotifydown.net; plain JSON API, no key/cookie/captcha) which
  matches it to a YouTube upload and returns an mp3. If that service is down, it falls back to matching a
  YouTube upload itself (m4a source, small free per-IP quota, `RATE_LIMITED` when used up). So the audio is a
  YouTube match, not Spotify's own file. Tags and cover art are written when `ffmpeg` is on PATH; without it
  you get the source file (mp3 or m4a) untagged.
- **preview**: official 30s mp3 from Spotify, always works when the track has one.
- **proxy**: `sp.setProxy('http://user:pass@host:8080')` (or env `SPOTIFY_PROXY`, or CLI `--proxy <url>`) sends
  every request through your own HTTP(S) proxy: Spotify pages, the converter, the YouTube fallback, cover art and
  the audio download itself. `sp.setProxy(null)` turns it off. It only helps where a site blocks by IP; it does
  not get past captchas or browser challenges.

These third-party services can change or disappear. Use only for content you have the right to download.
