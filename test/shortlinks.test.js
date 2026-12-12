// Short links from videos: /yt1, /yt2 and /yt3 land on the home page with their campaign tags;
// any other short path is left alone.
process.env.PORT = 3994;
process.env.RATE_LIMIT = 100000;
delete process.env.REDIS_URL; delete process.env.STORE_URL;
const { server, ready } = require('../server.js');
const http = require('http');
const URL = 'http://localhost:3994';
const assert = (c, m) => { if (!c) throw new Error(m); };
const get = (path) => new Promise((res) => http.get(URL + path, { headers: { host: 'saylastcard.com' } }, (r) => { r.resume(); r.on('end', () => res({ status: r.statusCode, location: r.headers.location })); }));
(async () => {
  await ready;
  for (const [path, campaign] of [['/yt1', 'short-a'], ['/yt2', 'short-b'], ['/yt3', 'short-c'], ['/yt4', 'short-d'], ['/YT1/', 'short-a']]) {
    const r = await get(path);
    assert(r.status === 302, path + ' redirects: ' + r.status);
    assert(r.location === '/?utm_source=youtube&utm_medium=shorts&utm_campaign=' + campaign, path + ' tags: ' + r.location);
  }
  assert((await get('/yt9')).status === 404, 'an unknown short path is not found');
  assert((await get('/')).status === 200, 'home still serves');
  assert((await get('/t/someone')).status === 200, 'personal links still serve');
  console.log('shortlinks ok');
  server.close();
  process.exit(0);
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
