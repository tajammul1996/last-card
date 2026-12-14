// Last Card: multiplayer card game server.
// The server is the only one that changes game state, so each phone only ever receives its own hand.
// Tables live in memory and, when REDIS_URL is set, are also saved to Render Key Value
// so a redeploy or restart picks every game back up where it was.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');
const E = require('./public/engine.js');
const Accounts = require('./accounts.js');
const Bots = require('./bots.js');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const Analytics = require('./analytics');
const BUILD = (process.env.RENDER_GIT_COMMIT || '').slice(0, 7) || 'dev-' + Date.now().toString(36);
const MAX_PLAYERS = 10;
const MAX_TABLES = 500;
const IDLE_SKIP_MS = 45_000;
const RATE_LIMIT = Number(process.env.RATE_LIMIT) || 10; // actions per second per phone
const TABLE_TTL_MS = 6 * 3600_000;
const CHAT_KEEP = 60;
const CHAT_MAX_LEN = 200;
const REACTIONS = ['😂', '😱', '😤', '👏'];
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const KEY = (code) => 'lc:t:' + code;

// ---------- static files ----------
// Moving address: PUBLIC_HOST (e.g. saylastcard.com) is where onrender.com visitors get sent, sign-in and all.
const PUBLIC_HOST = /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(process.env.PUBLIC_HOST || '') ? process.env.PUBLIC_HOST.toLowerCase() : null;
const handoffs = new Map(); // one-time code -> { data, at }
function handoff(req, res, which) {
  let body = '';
  req.on('data', (c) => { body += c; if (body.length > 8000) req.destroy(); });
  req.on('end', () => {
    const now = Date.now();
    for (const [k, v] of handoffs) if (now - v.at > 120_000) handoffs.delete(k);
    let j = null; try { j = JSON.parse(body); } catch (e) {}
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
    if (!j) return send(400, { ok: false });
    if (which === '/handoff') {
      if (!PUBLIC_HOST || handoffs.size > 5000 || !j.data || typeof j.data !== 'object') return send(400, { ok: false });
      const data = {};
      for (const [k, v] of Object.entries(j.data)) if (/^lc-[a-z-]{1,20}$/.test(k) && typeof v === 'string' && v.length < 4000) data[k] = v;
      const code = crypto.randomBytes(16).toString('hex');
      handoffs.set(code, { data, at: now });
      return send(200, { ok: true, code });
    }
    const h = handoffs.get(String(j.code || ''));
    handoffs.delete(String(j.code || ''));
    if (!h) return send(404, { ok: false });
    Analytics.capture(Analytics.deviceId(h.data['lc-token'] || ''), 'address_moved', {});
    return send(200, { ok: true, data: h.data });
  });
}
// The app's scripts are minified once at start-up and served with a version in the address (?v=BUILD).
// A versioned address never changes, so phones keep it for a year and skip asking again on every open.
let esbuild = null; try { esbuild = require('esbuild'); } catch (e) {}
const ASSETS = new Map(); // '/app.js' -> { body, mtime }
// Text goes out compressed (brotli, else gzip): on a phone network the first visit is about a quarter of the bytes.
const zlib = require('zlib');
const ZCACHE = new Map(); // key -> { br, gz } for bodies that don't change per request
function compressed(body, key) {
  if (key && ZCACHE.has(key)) return ZCACHE.get(key);
  const z = { br: zlib.brotliCompressSync(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: key ? 11 : 5, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: body.length } }), gz: zlib.gzipSync(body, { level: key ? 9 : 6 }) };
  if (key) { if (ZCACHE.size > 50) ZCACHE.clear(); ZCACHE.set(key, z); }
  return z;
}
function sendText(req, res, headers, body, key) {
  body = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  const ae = String(req.headers['accept-encoding'] || '');
  const h = { ...headers, vary: 'Accept-Encoding' };
  if (body.length > 1024 && /\b(br|gzip)\b/.test(ae)) {
    const z = compressed(body, key);
    if (/\bbr\b/.test(ae)) { h['content-encoding'] = 'br'; body = z.br; } else { h['content-encoding'] = 'gzip'; body = z.gz; }
  }
  h['content-length'] = body.length;
  res.writeHead(200, h);
  return res.end(req.method === 'HEAD' ? undefined : body);
}
function asset(file) {
  const full = path.join(PUBLIC, file);
  let st; try { st = fs.statSync(full); } catch (e) { return null; }
  const hit = ASSETS.get(file);
  if (hit && hit.mtime === st.mtimeMs) return hit.body;
  let body = fs.readFileSync(full);
  if (esbuild && /\.js$/.test(file)) {
    try { body = Buffer.from(esbuild.transformSync(body.toString('utf8'), { minify: true, target: 'es2019', legalComments: 'none' }).code); } catch (e) { console.error('minify failed for', file, e.message); }
  }
  ASSETS.set(file, { body, mtime: st.mtimeMs });
  return body;
}
for (const f of ['/app.js', '/engine.js', '/move.js']) asset(f);
// index.html with this build's version on every script address
function indexMtime() { try { return fs.statSync(path.join(PUBLIC, 'index.html')).mtimeMs; } catch (e) { return 0; } }
function indexHtml() {
  return fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8').replace(/__V__/g, BUILD);
}
// Short links people type from a video (YouTube Shorts links aren't clickable): each one lands on the home page
// with its campaign tags, so PostHog can tell the videos apart. Add a line here for each new video.
const SHORT_LINKS = {
  yt1: { utm_source: 'youtube', utm_medium: 'shorts', utm_campaign: 'short-a' },
  yt2: { utm_source: 'youtube', utm_medium: 'shorts', utm_campaign: 'short-b' },
  yt3: { utm_source: 'youtube', utm_medium: 'shorts', utm_campaign: 'short-c' },
  yt4: { utm_source: 'youtube', utm_medium: 'shorts', utm_campaign: 'short-d' },
};
function shortLink(pathname) {
  const m = /^\/([a-z0-9-]{1,20})\/?$/i.exec(pathname);
  const tags = m && Object.prototype.hasOwnProperty.call(SHORT_LINKS, m[1].toLowerCase()) ? SHORT_LINKS[m[1].toLowerCase()] : null;
  return tags ? '/?' + new URLSearchParams(tags).toString() : null;
}
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png' };
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/healthz') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('ok'); }
  if (url.pathname === '/move.json') { res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); return res.end(JSON.stringify({ to: PUBLIC_HOST })); }
  if (req.method === 'POST' && (url.pathname === '/handoff' || url.pathname === '/handoff/redeem')) return handoff(req, res, url.pathname);
  const short = shortLink(url.pathname);
  if (short) { res.writeHead(302, { location: short, 'cache-control': 'no-store' }); return res.end(); }
  if (/^\/t\/[^/]{1,60}\/?$/.test(url.pathname)) return servePersonal(req, res, url);
  if (url.pathname === '/qr.svg') return serveQr(req, res, url);
  const file = url.pathname === '/' ? '/index.html' : url.pathname;
  const full = path.normalize(path.join(PUBLIC, file));
  if (!full.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  if (file === '/index.html') {
    let html; try { html = indexHtml(); } catch (e) { res.writeHead(500); return res.end(); }
    return sendText(req, res, { 'content-type': TYPES['.html'], 'cache-control': 'no-cache' }, html, 'index:' + indexMtime());
  }
  if (ASSETS.has(file)) {
    const body = asset(file);
    if (body) {
      const fresh = url.searchParams.get('v') === BUILD;
      return sendText(req, res, { 'content-type': TYPES['.js'], 'cache-control': fresh ? 'public, max-age=31536000, immutable' : 'no-cache' }, body, file + ':' + ASSETS.get(file).mtime);
    }
  }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found'); }
    const extra = file === '/sw.js' ? { 'service-worker-allowed': '/' } : {};
    const type = TYPES[path.extname(full)] || 'application/octet-stream';
    const head = { 'content-type': type, 'cache-control': /^\/icons\//.test(file) ? 'public, max-age=86400' : 'no-cache', ...extra };
    if (/^(text\/|image\/svg|application\/(json|manifest))/.test(type)) return sendText(req, res, head, data, file + ':' + data.length);
    res.writeHead(200, head);
    res.end(data);
  });
});

// The app page with a link preview naming the player (WhatsApp, iMessage and others read these tags).
// The words stay the same over time on purpose: chat apps cache previews, so nothing here goes stale.
const escAttr = (x) => String(x).replace(/[&"<>]/g, (c) => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' }[c]));
async function servePersonal(req, res, url) {
  const slug = url.pathname.split('/')[2];
  const owner = await Accounts.findBySlug(slug).catch(() => null);
  Promise.resolve().then(indexHtml).then((html) => {
    const host = req.headers.host || PUBLIC_HOST || '';
    const title = owner ? `${owner.name}’s Last Card table` : 'Last Card';
    const desc = owner ? `Tap to sit down at ${owner.name}’s table. Free, no download.` : 'The card game for your group chat. Free, no download.';
    const tags = `<meta property="og:title" content="${escAttr(title)}"><meta property="og:description" content="${escAttr(desc)}">`
      + `<meta property="og:image" content="https://${escAttr(host)}/og.png"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">`
      + `<meta property="og:url" content="https://${escAttr(host)}${escAttr(url.pathname)}"><meta property="og:type" content="website"><meta name="twitter:card" content="summary_large_image">`;
    const out = html.replace(/<!-- og -->[\s\S]*?<!-- \/og -->/, '<!-- og -->' + tags + '<!-- /og -->').replace(/<title>[^<]*<\/title>/, `<title>${escAttr(title)}</title>`);
    sendText(req, res, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' }, out);
  }).catch(() => { res.writeHead(500); res.end(); });
}
const QRCode = require('qrcode');
function serveQr(req, res, url) {
  const u = url.searchParams.get('u') || '';
  let ok = false; try { const x = new URL(u); ok = /^https?:$/.test(x.protocol) && (x.host === req.headers.host || x.host === PUBLIC_HOST) && u.length < 200; } catch (e) {}
  if (!ok) { res.writeHead(400); return res.end(); }
  QRCode.toString(u, { type: 'svg', margin: 2, color: { dark: '#0f2a3fff', light: '#ffffffff' } }, (err, svg) => {
    if (err) { res.writeHead(500); return res.end(); }
    res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=86400' });
    res.end(svg);
  });
}

// Admin accounts, by name, from the ADMIN_NAMES setting on Render (comma separated)
const ADMINS = new Set(String(process.env.ADMIN_NAMES || '').split(',').map((n) => Accounts.keyOf(n)).filter(Boolean));
const isAdmin = (socket) => !!(socket.data.account && ADMINS.has(socket.data.account.key));
// test players (Admin → Players): every power on, kept out of ranks, friend counts and analytics
const TESTERS = new Set();
const isTester = (socket) => !!(socket.data.account && TESTERS.has(socket.data.account.key));
const noteTester = (acct) => { if (acct && acct.tester) TESTERS.add(acct.key); };
const webpush = require('web-push');
let vapidPublic = null;
async function setupPush() {
  try {
    const keys = process.env.VAPID_PUBLIC && process.env.VAPID_PRIVATE
      ? { publicKey: process.env.VAPID_PUBLIC, privateKey: process.env.VAPID_PRIVATE }
      : await Accounts.meta('vapid', () => webpush.generateVAPIDKeys());
    webpush.setVapidDetails(process.env.RENDER_EXTERNAL_URL || 'mailto:lastcard@example.com', keys.publicKey, keys.privateKey);
    vapidPublic = keys.publicKey;
  } catch (e) { console.error('turn alerts off:', e.message); }
}
async function sendPush(acctKey, payload) {
  if (!ADMINS.has(acctKey)) Analytics.capture(acctKey, 'push_sent', { type: /^lc-fbu-/.test(payload.tag || '') ? 'reply' : /^lc-admin|^lc-fb-/.test(payload.tag || '') ? 'admin' : /^Round over/.test(payload.title || '') ? 'round_over' : 'turn', app_version: BUILD });
  if (!vapidPublic || !acctKey) return;
  const subs = await Accounts.pushSubs(acctKey).catch(() => []);
  for (const sub of subs) {
    webpush.sendNotification(sub, JSON.stringify(payload), { TTL: 120 })
      .catch((e) => { if (e.statusCode === 404 || e.statusCode === 410) Accounts.dropPush(acctKey, sub.endpoint).catch(() => {}); });
  }
}
// pings every 10 s so a phone that loses signal is noticed in about 20 s, not 45
const io = new Server(server, { pingInterval: 10_000, pingTimeout: 10_000, maxHttpBufferSize: 10_000 });

// ---------- state ----------
/** code -> { code, created, lastActive, rev, names, chat, players: Map<id, player>, s } */
const tables = new Map();
// Every phone shows the shuffle and deal (about 2 s) before the round starts: the turn clock, the idle timer
// and the computer players all start after it.
const DEAL_MS = Number(process.env.DEAL_MS || 2050);
// round 2 on, the client skips the shuffle and deals faster, so the first turn starts sooner
const DEAL_MS_NEXT = Number(process.env.DEAL_MS_NEXT || Math.min(DEAL_MS, 800));
const dealWait = (s) => (s.round > 1 ? DEAL_MS_NEXT : DEAL_MS);
/** account key -> code of that player's own table (what saylastcard.com/t/<them> opens) */
const homes = new Map();
function setHome(t, key, name) { t.home = key; t.homeName = name; homes.set(key, t.code); }
function dropHome(t) { if (t.home && homes.get(t.home) === t.code) homes.delete(t.home); }
/** who sat where last: 'a:<account>' or 't:<token>' -> table code (for the "Rejoin" card) */
const lastTable = new Map();
const seatKeys = (p) => [p.account ? 'a:' + p.account : null, p.token ? 't:' + p.token : null].filter(Boolean);
function remember(t, p) { for (const k of seatKeys(p)) lastTable.set(k, t.code); }
function forget(t, p) { for (const k of seatKeys(p)) if (lastTable.get(k) === t.code) lastTable.delete(k); }

const rid = (n) => crypto.randomBytes(n).toString('hex');
const cleanName = (n) => String(n || '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 18) || 'Player';
const cleanText = (n) => String(n || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, CHAT_MAX_LEN);
const validToken = (t) => typeof t === 'string' && /^[a-zA-Z0-9]{16,64}$/.test(t);
const validCode = (c) => typeof c === 'string' && /^[A-Z]{4}$/.test(c);
const isOnline = (p) => !!p && (!!p.bot || p.sockets.size > 0);
const humans = (t) => [...t.players.values()].filter((p) => !p.bot);
const humansOnline = (t) => humans(t).some((p) => p.sockets.size > 0);

function newCode() {
  for (let i = 0; i < 50; i++) {
    const c = Array.from({ length: 4 }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]).join('');
    if (!tables.has(c)) return c;
  }
  return null;
}

function newTable(hostId) {
  const code = newCode();
  const t = {
    code, created: Date.now(), lastActive: Date.now(), rev: 0, names: {}, chat: [], players: new Map(),
    s: { code, host: hostId, status: 'lobby', settings: { stack: true, drawUntil: false, powers: true }, v: 0, wins: {}, round: 0, order: [], hands: {}, deck: [], discard: [], log: [] },
  };
  tables.set(code, t);
  return t;
}

// ---------- persistence (Render Key Value / Redis) ----------
let kv = null;
const dirty = new Set();
let flushTimer = null;

function serialize(t) {
  return {
    code: t.code, created: t.created, lastActive: t.lastActive, rev: t.rev, names: t.names, chat: t.chat, s: t.s, home: t.home || null, homeName: t.homeName || null,
    quick: t.quick || null, botMode: !!t.botMode, pn: !!t.pn,
    players: [...t.players.values()].map((p) => ({ id: p.id, token: p.token, account: p.account || null, name: p.name, joined: p.joined, bot: p.bot || null, ...(p.watchOnly ? { watchOnly: true } : {}) })), pinged: t.pinged || null,
  };
}
function deserialize(d) {
  const t = { code: d.code, created: d.created, lastActive: d.lastActive || Date.now(), rev: d.rev || 0, names: d.names || {}, chat: d.chat || [], s: d.s, players: new Map(), home: d.home || null, homeName: d.homeName || null,
    quick: d.quick || null, botMode: !!d.pn || (d.players || []).some((p) => p.bot), pn: !!d.pn, pinged: d.pinged || null };
  // tables saved before the house rule: Play now tables fill, friends' tables don't (anyone already seated leaves after the round)
  if (t.pn && t.s && t.s.settings) t.s.settings.fill = true;
  for (const p of d.players || []) t.players.set(p.id, { ...p, sockets: new Set() });
  return t;
}
// put a table loaded from storage in place, keeping any phones already connected to the old copy
function install(nt) {
  const old = tables.get(nt.code);
  if (old) {
    for (const p of old.players.values()) {
      const np = nt.players.get(p.id);
      if (np) for (const sid of p.sockets) np.sockets.add(sid);
    }
  }
  if (old) { nt.requests = old.requests; nt.allowed = old.allowed; nt.observers = old.observers; }
  tables.set(nt.code, nt);
  if (nt.home) homes.set(nt.home, nt.code);
  for (const p of nt.players.values()) remember(nt, p);
  return nt;
}
function markDirty(t) {
  t.rev = (t.rev || 0) + 1;
  if (!kv) return;
  dirty.add(t.code);
  if (!flushTimer) flushTimer = setTimeout(flush, 250);
}
async function flush() {
  flushTimer = null;
  if (!kv || !kv.isReady || !dirty.size) return;
  const codes = [...dirty]; dirty.clear();
  await Promise.all(codes.map(async (code) => {
    const t = tables.get(code);
    try {
      if (!t) await kv.del(KEY(code));
      else await kv.set(KEY(code), JSON.stringify(serialize(t)), { EX: Math.ceil(TABLE_TTL_MS / 1000) });
    } catch (e) { console.error('save failed', code, e.message); dirty.add(code); }
  }));
  if (dirty.size && !flushTimer) flushTimer = setTimeout(flush, 2000);
}
// before seating someone, make sure this server has the newest saved copy of the table
async function freshTable(code) {
  const mem = tables.get(code);
  if (!kv || !kv.isReady || dirty.has(code)) return mem;
  try {
    const raw = await kv.get(KEY(code));
    if (raw) {
      const nt = deserialize(JSON.parse(raw));
      if (!mem || nt.rev > mem.rev) { install(nt); if (mem) broadcast(nt, false); return nt; }
    }
  } catch (e) { console.error('load failed', code, e.message); }
  return tables.get(code);
}
async function connectStore() {
  if (!process.env.REDIS_URL) { console.log('No REDIS_URL: tables are kept in memory only.'); return; }
  const { createClient } = require('redis');
  kv = createClient({ url: process.env.REDIS_URL, socket: { connectTimeout: 5000, reconnectStrategy: (n) => Math.min(n * 250, 3000) } });
  kv.on('error', (e) => console.error('store:', e.message));
  try {
    await Promise.race([kv.connect(), new Promise((_, rej) => setTimeout(() => rej(new Error('connect timeout')), 6000))]);
    let n = 0;
    for await (const key of kv.scanIterator({ MATCH: 'lc:t:*', COUNT: 200 })) {
      const raw = await kv.get(key);
      if (raw) { try { install(deserialize(JSON.parse(raw))); n++; } catch (e) { console.error('bad table', key); } }
    }
    console.log(`Store connected, restored ${n} table(s).`);
  } catch (e) { console.error('Store unavailable, continuing in memory:', e.message); }
}

// ---------- views ----------
function viewFor(t, pid) {
  const s = t.s;
  const counts = {};
  for (const [u, h] of Object.entries(s.hands || {})) counts[u] = h.length;
  const players = [...t.players.values()].sort((a, b) => a.joined - b.joined)
    .map((p) => ({ id: p.id, name: p.name, online: isOnline(p), signedIn: !!(p.account || p.bot), lvl: p.bot ? p.bot.lvl || null : p.account ? (perkOf(p.account) || {}).lvl || null : null, av: p.account ? Accounts.avOf(p.account) : null, ...(p.watchOnly ? { watchOnly: true } : {}), ...(pid === null && p.bot ? { bot: true } : {}) }));
  const hostP = t.players.get(s.host), hostPerk = hostP && hostP.account ? perkOf(hostP.account) : null;
  const gone = {};
  for (const [id, name] of Object.entries(t.names || {})) if (!t.players.has(id)) gone[id] = name;
  return {
    code: t.code, me: pid, host: s.host, status: s.status, settings: s.settings, round: s.round, v: s.v,
    players, gone, order: s.order, turn: s.turn, dir: s.dir, pending: s.pending || 0, drew: !!s.drew,
    color: s.color, top: s.discard[s.discard.length - 1] || null, pile: s.discard.length, deckCount: s.deck.length,
    counts, hand: (s.hands && s.hands[pid]) || [], unsafe: s.unsafe || null, turnAt: s.turnAt || 0, skipAt: t.holdAt || 0,
    missed: missedFor(t, pid),
    powers: s.powers ? { me: s.powers[pid] || null, used: Object.fromEntries(Object.entries(s.powers).filter(([, v]) => v.used.length).map(([u, v]) => [u, v.used])) } : null,
    fresh: s.fresh && s.fresh.uid === pid ? s.fresh : null,
    winner: s.winner || null, wins: s.wins || {}, log: (s.log || []).slice(-6), now: Date.now(),
    ready: s.status === 'over' && t.ready ? [...t.ready].filter((id) => t.players.has(id)) : [], dealAt: s.status === 'over' ? t.dealAt || 0 : 0,
    home: t.home ? { slug: Accounts.slugOf(t.home), name: t.homeName || '' } : null, deckBack: (hostPerk && hostPerk.back) || 'classic',
    pn: !!t.pn, quick: s.status === 'lobby' && t.quick ? { at: t.quick.at, fillBy: t.quick.fillBy, startAt: t.quick.startAt || 0, seats: QUICK_SEATS, hold: t.quick.hold || 0 } : null,
    requests: pid === s.host && t.requests ? [...t.requests.entries()].map(([key, r]) => ({ key, name: r.name })) : [],
  };
}

// ---------- analytics (see analytics.js; off without POSTHOG_KEY) ----------
const NEW_PLAYER_MS = 7 * 864e5;
function platformOf(ua) {
  ua = String(ua || '');
  return /iPhone|iPod/.test(ua) ? 'iphone' : /iPad/.test(ua) ? 'ipad' : /Android/.test(ua) ? 'android' : /Mac OS X/.test(ua) ? 'mac' : /Windows/.test(ua) ? 'windows' : /Linux/.test(ua) ? 'linux' : 'other';
}
// ---------- attribution: where a visit came from, and who invited whom ----------
// The page sends its UTM tags (first and latest touch); only short, plain values get through. Who invited whom is
// never taken from the page: see inviterFor, which works it out from the table itself.
const UTM = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'];
const tagOf = (v) => (typeof v === 'string' && v ? v.slice(0, 60).replace(/[^\w .:/@+-]/g, '') || null : null);
function cleanAttr(a) {
  if (!a || typeof a !== 'object') return null;
  const out = {};
  for (const k of UTM) { const v = tagOf(a[k]); if (v) out[k] = v; }
  const ref = tagOf(a.referrer); if (ref) out.referrer = ref;
  return Object.keys(out).length ? out : null;
}
const INVITE_KEEP_MS = 7 * 864e5, RECOVERY_KEEP_MS = 30 * 60_000;
const RECOVERY_CHOICES = ['home', 'new_table', 'code', 'play_now'];
// the latest campaign tags, on every server event, so any event can be broken down by source
const touchProps = (sd) => { const l = (sd && sd.attr && sd.attr.last) || {}; return { utm_source: l.utm_source || null, utm_medium: l.utm_medium || null, utm_campaign: l.utm_campaign || null }; };
// who invited this player (worked out by the server when they opened the link), for a week after
function inviteProps(sd, code) {
  const i = sd && sd.inviter;
  if (!i || Date.now() - i.at > INVITE_KEEP_MS) return { invited: false, inviter: null };
  return { invited: true, inviter: i.key, invite_code: i.code || null, invited_to_this_table: !!(code && i.code === code) };
}
// rounds played within 30 minutes of choosing a way on from a dead link
const recoveryProps = (sd) => { const r = sd && sd.recovery; return r && Date.now() - r.at < RECOVERY_KEEP_MS ? { after_recovery: r.choice } : {}; };

// one event for one player at a table, from wherever it happens (a round ending, a table closing)
function trackPlayer(t, p, event, props) {
  if (!Analytics.enabled() || !p || p.bot || (p.account && (ADMINS.has(p.account) || TESTERS.has(p.account)))) return;
  const sock = [...p.sockets].map((id) => io.sockets.sockets.get(id)).find(Boolean);
  const sd = sock ? sock.data : {};
  Analytics.capture(p.account || Analytics.deviceId(p.token), event, {
    platform: sd.platform || null, installed: !!sd.installed, app_version: BUILD,
    table_code: t.code, table_players: t.players.size, is_host: t.s.host === p.id, play_now: !!t.botMode, computer_players: t.botMode ? [...t.players.values()].filter((x) => x.bot).length : 0,
    new_player: sd.account && sd.account.since ? Date.now() - sd.account.since < NEW_PLAYER_MS : null, ...touchProps(sd), ...props,
  });
}
const sockData = (p) => { const sock = p && [...p.sockets].map((id) => io.sockets.sockets.get(id)).find(Boolean); return sock ? sock.data : {}; };
// rounds start and end in several ways (deal, last card, last player standing), so watch the state instead
function trackRounds(t) {
  if (!Analytics.enabled()) return;
  const s = t.s;
  if (s.status === 'playing' && t.anRound !== s.round) {
    const rs = t.rs = { at: Date.now(), plays: 0, draws: 0, calls: 0, catches: 0, idle_skips: 0, prior: {} };
    t.anRound = s.round;
    const watchers = t.players.size - s.order.length;
    for (const id of s.order) {
      const p = t.players.get(id); if (!p || p.bot) continue;
      if (p.account) Accounts.playedCount(p.account).then((n) => { rs.prior[id] = n; }).catch(() => {});
      const sd = sockData(p);
      trackPlayer(t, p, 'round_started', { round: s.round, players: s.order.length, watchers, ...inviteProps(sd, t.code), ...recoveryProps(sd) });
    }
  }
  if (s.status === 'over' && t.anOver !== s.round) {
    t.anOver = s.round;
    const rs = t.rs || {};
    for (const id of s.order) {
      const p = t.players.get(id); if (!p || p.bot) continue;
      const sd = sockData(p), inv = inviteProps(sd, t.code);
      // first_round: no finished game on their account before this one (null when that couldn't be read in time)
      const first = rs.prior && typeof rs.prior[id] === 'number' ? rs.prior[id] === 0 : null;
      const seconds = rs.at ? Math.round((Date.now() - rs.at) / 1000) : null;
      trackPlayer(t, p, 'round_finished', {
        won: s.winner === id, round: s.round, players: s.order.length, seconds,
        plays: rs.plays || 0, draws: rs.draws || 0, calls: rs.calls || 0, catches: rs.catches || 0, idle_skips: rs.idle_skips || 0, powers: rs.powers || 0,
        used_power: !!(s.powers && s.powers[id] && s.powers[id].used.length), first_round: first, ...inv, ...recoveryProps(sd),
      });
      if (first && inv.invited) trackPlayer(t, p, 'invitee_first_round', { won: s.winner === id, seconds, ...inv });
    }
  }
}
const roundStat = (t, k) => { if (t.rs) t.rs[k] = (t.rs[k] || 0) + 1; };

function broadcast(t, save = true) {
  if (t.ready && t.ready.size) scheduleDeal(t);
  scheduleHold(t);
  for (const p of t.players.values()) {
    for (const sid of p.sockets) io.to(sid).emit('state', viewFor(t, p.id));
  }
  if (t.observers && t.observers.size) {
    const view = Object.assign(viewFor(t, null), { admin: true });
    for (const sid of t.observers) io.to(sid).emit('adminState', { code: t.code, view });
  }
  if (save) { markDirty(t); maybeAlert(t); trackRounds(t); }
  if (t.botMode) driveBots(t);
}
// ---------- holding the turn of someone who lost signal ----------
// When the player whose turn it is goes offline, their turn is held for at least HOLD_MS after they dropped,
// then skipped for them (no one has to press Skip). Someone who has been gone a while is skipped OFF_SKIP_MS
// into each turn. When they come back they're told they were skipped; their cards stay as they were.
const HOLD_MS = Number(process.env.HOLD_MS || 30_000);
const OFF_SKIP_MS = Number(process.env.OFF_SKIP_MS || 15_000);
function skipAtFor(t) {
  const s = t.s; if (s.status !== 'playing') return 0;
  const p = t.players.get(s.order[s.turn]); if (!p || isOnline(p)) return 0;
  if (t.botMode && !humansOnline(t)) return 0;
  const off = p.offAt || s.turnAt || Date.now();
  return Math.max((s.turnAt || 0) + OFF_SKIP_MS, off + HOLD_MS);
}
function scheduleHold(t) {
  const at = skipAtFor(t);
  if (t.holdAt === at && (t.holdTimer || !at)) return;
  clearTimeout(t.holdTimer); t.holdTimer = null; t.holdAt = at;
  if (!at) return;
  const tag = t.s.round + ':' + t.s.turnAt;
  t.holdTimer = setTimeout(() => {
    t.holdTimer = null;
    if (tables.get(t.code) !== t) return;
    const s = t.s, u = s.order[s.turn], p = t.players.get(u);
    if (s.status !== 'playing' || s.round + ':' + s.turnAt !== tag || !p || isOnline(p)) return;
    const took = s.pending || 0;
    t.holdAt = 0;
    if (act(t, (st) => E.applySkipIdle(st, u, 'offline'))) {
      roundStat(t, 'idle_skips');
      const since = p.offAt || Date.now();
      const m = p.missed && p.missed.since === since ? p.missed : { since, skips: 0, took: 0 };
      m.skips++; m.took += took; p.missed = m;
    }
  }, Math.max(0, at - Date.now()));
}
function missedFor(t, pid) {
  const p = pid && t.players.get(pid), m = p && p.missed;
  return m && m.back ? { away: m.back - m.since, skips: m.skips, took: m.took } : null;
}
function wentOffline(p) { if (p && p.sockets.size === 0) p.offAt = Date.now(); }

// ---------- ready-up between rounds ----------
// After a round everyone taps "I'm in". Once two are in, the next round deals itself READY_DEAL_MS later,
// or almost at once when everyone online is in. Nobody waits on the host any more.
const READY_DEAL_MS = Number(process.env.READY_DEAL_MS || 5000);
function scheduleDeal(t) {
  const now = Date.now();
  const stop = () => { clearTimeout(t.dealTimer); t.dealTimer = null; t.dealAt = 0; };
  if (t.s.status !== 'over' || tables.get(t.code) !== t) { stop(); if (t.s.status === 'playing') t.ready = null; return; }
  const seated = seatedOrder(t);
  const ready = [...(t.ready || [])].filter((id) => t.players.has(id));
  if (ready.length < 2 || seated.length < 2) { stop(); return; }
  if (t.botMode && !ready.some((id) => { const p = t.players.get(id); return p && !p.bot; })) { stop(); return; }
  const everyone = seated.filter((id) => isOnline(t.players.get(id))).every((id) => ready.includes(id));
  const at = now + (everyone ? 1200 : READY_DEAL_MS);
  if (t.dealTimer && t.dealAt <= at) return; // already counting down to something sooner
  stop();
  t.dealAt = at;
  t.dealTimer = setTimeout(() => autoDeal(t), at - now);
}
function autoDeal(t) {
  t.dealTimer = null; t.dealAt = 0;
  if (tables.get(t.code) !== t || t.s.status !== 'over') return;
  if (t.botMode || fillOn(t)) settleBots(t);
  const seated = seatedOrder(t); if (seated.length < 2) return;
  t.ready = null;
  if (act(t, (s) => { if (s.status === 'playing') return false; E.dealRound(s, seated, powersFor(t, seated)); s.turnAt += dealWait(s); })) Accounts.bumpStat('deals').catch(() => {});
}

function plainLog(t) {
  const lg = (t.s.log || []).slice(-1)[0];
  if (!lg) return '';
  return String(lg.msg).replace(/\{\{([^}]+)\}\}/g, (_, u) => { const p = t.players.get(u); return p ? p.name : (t.names && t.names[u]) || 'Someone'; });
}
function maybeAlert(t) {
  const s = t.s;
  if (s.status === 'playing') {
    const u = s.order[s.turn], p = t.players.get(u), tag = s.round + ':' + s.turnAt;
    if (!p || !p.account || isOnline(p) || p.alerted === tag) return;
    p.alerted = tag;
    // give a phone that is just reconnecting a moment before buzzing it
    setTimeout(() => {
      const t2 = tables.get(t.code), p2 = t2 && t2.players.get(u);
      if (!t2 || !p2 || isOnline(p2) || t2.s.status !== 'playing' || t2.s.order[t2.s.turn] !== u || t2.s.round + ':' + t2.s.turnAt !== tag) return;
      sendPush(p2.account, { title: `Your turn at ${t2.code}`, body: plainLog(t2), url: '/#' + t2.code, tag: 'lc-' + t2.code });
    }, 4000);
  } else if (s.status === 'over' && t.overAlerted !== s.round) {
    t.overAlerted = s.round;
    const w = t.players.get(s.winner);
    for (const p of t.players.values()) {
      if (p.account && !isOnline(p) && s.order.includes(p.id)) sendPush(p.account, { title: `Round over at ${t.code}`, body: `${w ? w.name : 'Someone'} wins`, url: '/#' + t.code, tag: 'lc-' + t.code });
    }
  }
}

function seatedOrder(t) {
  const all = [...t.players.values()].filter((p) => !p.watchOnly).sort((a, b) => a.joined - b.joined);
  if (!t.botMode) return all.map((p) => p.id).slice(0, MAX_PLAYERS);
  return all.filter((p) => !p.bot).concat(all.filter((p) => p.bot)).map((p) => p.id).slice(0, Math.max(QUICK_SEATS, humans(t).length));
}

// run a rules-engine change; only broadcast when it was allowed
function act(t, fn) {
  const s = t.s;
  const before = s.v || 0;
  s.v = before + 1;
  let ok = false;
  try { ok = fn(s) !== false; } catch (e) { console.error('action failed', e); ok = false; }
  if (!ok) { s.v = before; return false; }
  t.lastActive = Date.now();
  broadcast(t);
  return true;
}

function removePlayer(t, id) {
  const p = t.players.get(id);
  if (!p) return;
  t.names = t.names || {};
  t.names[id] = p.name;
  if (t.s.status !== 'lobby' && t.s.order.includes(id)) {
    t.s.v++;
    E.applyRemove(t.s, id);
  }
  io.to(t.code).emit('presence', { code: t.code, type: 'left', id, name: p.name, status: t.s.status });
  t.players.delete(id);
  forget(t, p);
  for (const sid of p.sockets) {
    const sock = io.sockets.sockets.get(sid);
    if (sock) { sock.leave(t.code); sock.data.code = null; sock.data.pid = null; sock.emit('left', { code: t.code }); }
  }
  if (t.botMode && !p.bot && !humans(t).length) { for (const b of t.players.values()) clearBotTimers(b); clearTimeout(t.fillTimer); trackPlayer(t, p, 'table_closed', { reason: 'empty', rounds: t.s.round || 0, players: 0, minutes_open: Math.round((Date.now() - (t.created || Date.now())) / 60000) }); tellObservers(t); noteClosed(t, 'empty', null, standingsOf(t, p)); dropHome(t); tables.delete(t.code); markDirty(t); return; }
  if (t.players.size === 0) { trackPlayer(t, p, 'table_closed', { reason: 'empty', rounds: t.s.round || 0, players: 0, minutes_open: Math.round((Date.now() - (t.created || Date.now())) / 60000) }); tellObservers(t); noteClosed(t, 'empty', null, standingsOf(t, p)); dropHome(t); tables.delete(t.code); markDirty(t); return; }
  if (t.s.host === id) {
    // hand the table to the earliest player who is online, else the earliest player
    const order = seatedOrder(t);
    const people = order.filter((u) => !t.players.get(u).bot);
    t.s.host = people.find((u) => isOnline(t.players.get(u))) || people[0] || order[0];
    t.s.v++; E.pushLog(t.s, E.T(t.s.host) + ' is now the host');
  }
  t.lastActive = Date.now();
  broadcast(t);
}

function detach(socket) {
  const t = tables.get(socket.data.code);
  if (t) {
    const p = t.players.get(socket.data.pid);
    socket.leave(t.code);
    if (p) { p.sockets.delete(socket.id); wentOffline(p); broadcast(t, false); }
  }
  socket.data.code = null; socket.data.pid = null;
}

function attach(socket, t, p) {
  if (socket.data.code && (socket.data.code !== t.code || socket.data.pid !== p.id)) detach(socket);
  socket.data.code = t.code;
  socket.data.pid = p.id;
  socket.join(t.code);
  p.sockets.add(socket.id);
  if (p.missed && !p.missed.back) p.missed.back = Date.now();
  p.offAt = null;
  remember(t, p);
  socket.emit('chatHistory', { code: t.code, list: t.chat || [] });
  broadcast(t);
}

// ---------- Play now: people first, then computer players who look and play like people ----------
// Play now waits QUICK_WAIT_MS for real people, with computer players taking seats along the way, then deals.
// Computer players never show in Ranks, online lists or "played with"; a round one of them wins isn't recorded.
const QUICK_SEATS = 4;
// Play first: with email on, a new player can start with just a username and add the email after a game.
// PLAY_FIRST=0 goes back to "email before the first game".
const playFirstOn = () => process.env.PLAY_FIRST !== '0' && Accounts.emailOn();
// new play-first names: a few per phone a day and per network an hour, so nobody can fill the name list
const guestMade = { dev: new Map(), ip: new Map() };
// the address the hosting proxy saw (it adds it last to X-Forwarded-For; earlier entries can be made up by the phone)
function clientIp(socket) {
  const h = socket.handshake || {}, xf = String((h.headers && h.headers['x-forwarded-for']) || '').split(',').map((x) => x.trim()).filter(Boolean);
  return xf.length ? xf[xf.length - 1] : h.address || '';
}
const guestRecent = (map, k, ms) => (map.get(k) || []).filter((x) => Date.now() - x < ms);
function guestAllowed(token, ip) { return guestRecent(guestMade.dev, token, 864e5).length < 3 && (!ip || guestRecent(guestMade.ip, ip, 3600e3).length < 10); }
// only names actually made count (a taken name tried three times doesn't use up the phone's allowance)
function guestNoted(token, ip) {
  if (guestMade.dev.size > 20000) guestMade.dev.clear(); if (guestMade.ip.size > 20000) guestMade.ip.clear();
  guestMade.dev.set(token, [...guestRecent(guestMade.dev, token, 864e5), Date.now()]);
  if (ip) guestMade.ip.set(ip, [...guestRecent(guestMade.ip, ip, 3600e3), Date.now()]);
}
const QUICK_WAIT_MS = Number(process.env.QUICK_WAIT_MS || 15_000);
const QUICK_COUNT_MS = Number(process.env.QUICK_COUNT_MS || 3_000);
// "Send this table" while we look for players holds one seat for a friend, up to QUICK_HOLD_MS more, with a Start now button.
const QUICK_HOLD_MS = Number(process.env.QUICK_HOLD_MS || 30_000);
const BOT_SPEED = Number(process.env.BOT_SPEED || 1); // tests run them faster
const forms = new Map(); // account -> last 10 results, 'WLLW…'
function loadForm(key) { if (key && !forms.has(key)) { forms.set(key, ''); Accounts.formOf(key).then((f) => forms.set(key, f)).catch(() => {}); } }
function later(t, ms, fn) { setTimeout(() => { if (tables.get(t.code) === t && humansOnline(t)) fn(); }, Math.round(ms * BOT_SPEED)); }
function clearBotTimers(p) { if (p && p.bt) clearTimeout(p.bt); }
function addBot(t) {
  const taken = new Set([...t.players.values()].map((p) => p.name.toLowerCase()));
  const [prof] = Bots.pick(1, taken, t.metBots);
  if (!prof) return null;
  const p = { id: rid(6), token: null, account: null, name: prof.name, joined: Date.now(), sockets: new Set(), bot: prof };
  t.players.set(p.id, p);
  io.to(t.code).emit('presence', { code: t.code, type: 'joined', id: p.id, name: p.name, status: t.s.status });
  return p;
}
function dropBot(t, p) {
  if (!p || !t.players.has(p.id)) return;
  t.metBots = t.metBots || new Set(); t.metBots.add(p.name);
  if (t.ready) t.ready.delete(p.id);
  removePlayer(t, p.id);
}
// seats fill one by one while we look for people, then a short countdown and the deal
function planFill(t, windowMs) {
  const now = Date.now();
  t.quick = { at: now, fillBy: now + windowMs, startAt: 0 };
  (t.fillTimers || []).forEach(clearTimeout); t.fillTimers = [];
  for (const [a, b] of [[0.18, 0.35], [0.45, 0.65], [0.75, 0.92]]) {
    t.fillTimers.push(setTimeout(() => {
      if (tables.get(t.code) !== t || t.s.status !== 'lobby' || !t.quick || t.quick.startAt || t.players.size >= QUICK_SEATS - (t.quick.hold ? 1 : 0)) return;
      if (addBot(t)) broadcast(t);
    }, Bots.rnd(a, b) * windowMs));
  }
  clearTimeout(t.fillTimer);
  t.fillTimer = setTimeout(() => quickFill(t), windowMs);
}
function quickFill(t) {
  if (tables.get(t.code) !== t || t.s.status !== 'lobby' || !t.quick || t.quick.startAt) return;
  (t.fillTimers || []).forEach(clearTimeout); t.fillTimers = [];
  while (t.players.size < QUICK_SEATS) if (!addBot(t)) break;
  t.quick.startAt = Date.now() + QUICK_COUNT_MS;
  broadcast(t);
  clearTimeout(t.fillTimer);
  t.fillTimer = setTimeout(() => startQuick(t), QUICK_COUNT_MS);
}
// a person tapped Send while we look for players: keep a seat for their friend a little longer
function holdSeat(t, by) {
  if (!t.quick || t.quick.startAt || t.quick.hold || t.s.status !== 'lobby') return false;
  t.quick.hold = Date.now() + QUICK_HOLD_MS; t.quick.fillBy = t.quick.hold; t.heldSeat = { by, at: Date.now(), came: false };
  // the friend's seat stays empty: at most one computer player too many leaves
  const bots = [...t.players.values()].filter((p) => p.bot);
  if (t.players.size >= QUICK_SEATS && bots.length) dropBot(t, bots[bots.length - 1]);
  clearTimeout(t.fillTimer);
  t.fillTimer = setTimeout(() => quickFill(t), QUICK_HOLD_MS);
  broadcast(t);
  return true;
}
function startQuick(t) {
  t.fillTimer = null;
  if (tables.get(t.code) !== t || t.s.status !== 'lobby') return;
  if (t.botMode) settleBots(t);
  const seated = seatedOrder(t); if (seated.length < 2) return;
  const waited = t.quick ? Date.now() - t.quick.at : 0;
  t.quick = null;
  if (act(t, (s) => { if (s.status === 'playing') return false; E.dealRound(s, seated, powersFor(t, seated)); s.turnAt += dealWait(s); })) {
    Accounts.bumpStat('deals').catch(() => {});
    const people = humans(t);
    const held = t.heldSeat || null; t.heldSeat = null;
    for (const p of people) trackPlayer(t, p, 'play_now_started', { seconds_waited: Math.round(waited / 1000), people: people.length, computer_players: seated.length - people.length, own_table: !t.pn, held_seat: !!held, friend_came: !!(held && held.came) });
    if (t.s.round === 1) alertAdmins('start', t).catch(() => {});
  }
}
// before each deal: one seat per person, computer players fill the rest up to QUICK_SEATS
// House rule "Fill empty seats with players online": always on at Play now tables, off by default at friends' tables,
// and only the host can switch it. The server checks it at every deal: on, seats are topped up to QUICK_SEATS
// (people first); off, nobody is added and anyone already there leaves when the round ends, never mid-round.
const fillOn = (t) => !!t.pn || !!(t.s.settings && t.s.settings.fill);
const hasBots = (t) => [...t.players.values()].some((p) => p.bot);
function settleBots(t) {
  const need = fillOn(t) ? Math.max(0, QUICK_SEATS - humans(t).length) : 0;
  const bots = [...t.players.values()].filter((p) => p.bot).sort((a, b) => b.bot.rounds - a.bot.rounds);
  while (bots.length > need) dropBot(t, bots.shift());
  for (let k = bots.length; k < need; k++) addBot(t);
  t.botMode = fillOn(t) || hasBots(t);
}
function skillOf(t) {
  if (t.skillRound !== t.s.round) { t.skillRound = t.s.round; t.skill = Bots.skillFor(humans(t).map((p) => forms.get(p.account))); }
  return t.skill;
}
function botReact(t, id, e, ms) {
  const now = Date.now();
  if (now - (t.lastBotReact || 0) < 15_000) return;
  t.lastBotReact = now;
  later(t, ms, () => { if (t.players.has(id)) io.to(t.code).emit('react', { e, by: id, code: t.code }); });
}
const turnKey = (s) => s.round + ':' + s.turnAt + ':' + (s.drew ? 1 : 0) + ':' + (s.pending || 0) + ':' + s.order[s.turn];
// called on every change at a table with computer players: schedule whatever they'd do next
function driveBots(t) {
  if (tables.get(t.code) !== t) return;
  const s = t.s;
  if (s.status === 'over' && t.botOver !== s.round) { t.botOver = s.round; botsAfterRound(t); }
  if (s.status !== 'playing' || !humansOnline(t)) return;
  const curId = s.order[s.turn], cur = t.players.get(curId), key = turnKey(s);
  if (cur && cur.bot && t.botKey !== key) {
    t.botKey = key; clearTimeout(t.botTimer);
    const move = Bots.choose(s, curId, cur.bot, skillOf(t));
    t.botTimer = setTimeout(() => botMove(t, curId, key, move), Math.round(Bots.delay(s, curId, cur.bot, move) * BOT_SPEED) + Math.max(0, s.turnAt - Date.now()));
  }
  // someone forgot to call Last card
  if (s.unsafe && t.unsafeKey !== s.unsafe + ':' + s.unsafeV) {
    t.unsafeKey = s.unsafe + ':' + s.unsafeV;
    const target = s.unsafe, v = s.unsafeV, who = t.players.get(target), sk = skillOf(t);
    if (who && who.bot) {
      if (Math.random() < 0.35) later(t, Bots.rnd(3000, 6000), () => { if (act(t, (st) => E.applyLateCall(st, target, v))) roundStat(t, 'calls'); });
    } else {
      const by = s.order.filter((u) => u !== target && (t.players.get(u) || {}).bot);
      if (by.length && Math.random() < (sk > 0.7 ? 0.85 : sk < 0.35 ? 0.25 : 0.5)) {
        const c = by[Math.floor(Math.random() * by.length)];
        later(t, Bots.rnd(2500, 4500), () => { if (act(t, (st) => st.unsafe === target && E.applyCatch(st, c, target, v))) roundStat(t, 'catches'); });
      }
    }
  }
  // a person who is here but hasn't moved in a long while gets skipped, like people at a table would
  if (cur && !cur.bot && cur.sockets.size > 0 && t.idleKey !== key) {
    t.idleKey = key;
    const by = s.order.find((u) => (t.players.get(u) || {}).bot);
    if (by) later(t, IDLE_SKIP_MS + Bots.rnd(15_000, 30_000), () => {
      if (t.s.status !== 'playing' || turnKey(t.s) !== key || !cur.sockets.size) return;
      if (act(t, (st) => E.applySkipIdle(st, curId))) roundStat(t, 'idle_skips');
    });
  }
}
function botMove(t, id, key, move) {
  t.botTimer = null; t.botKey = null; // if it's still their turn after this (a power, a drawn card), the next change schedules again
  if (tables.get(t.code) !== t) return;
  const s = t.s;
  if (s.status !== 'playing' || turnKey(s) !== key) return;
  if (!humansOnline(t)) { t.botKey = null; return; } // everyone stepped away: wait for them
  let ok = false;
  if (move.type === 'play') {
    const card = (s.hands[id] || [])[move.i], next = E.nextUid(s);
    ok = act(t, (st) => E.applyPlay(st, id, move.i, move.color, move.call));
    if (ok) {
      roundStat(t, 'plays'); if (move.call) roundStat(t, 'calls');
      const np = t.players.get(next);
      if (card && 'DF'.includes(E.cv(card)) && np && !np.bot && t.s.status === 'playing' && Math.random() < 0.3) botReact(t, id, '😂', Bots.rnd(700, 1500));
      if (t.s.status === 'over' && t.s.winner === id) recordRound(t, 'lastcard');
    }
  } else if (move.type === 'power') {
    ok = act(t, (st) => E.applyPower(st, id, move.kind, move.i));
    if (ok) roundStat(t, 'powers');
  } else if (move.type === 'pass') ok = act(t, (st) => E.applyPass(st, id));
  else { ok = act(t, (st) => E.applyDraw(st, id)); if (ok) roundStat(t, 'draws'); }
  if (!ok) act(t, (st) => E.applyDraw(st, id) || E.applyPass(st, id) || E.applySkipIdle(st, id));
}
// between rounds: tap in, now and then leave the table (someone new sits down), make room for people
function botsAfterRound(t) {
  const s = t.s, bots = [...t.players.values()].filter((p) => p.bot);
  const w = t.players.get(s.winner);
  if (w && !w.bot && bots.length && Math.random() < 0.3) botReact(t, bots[Math.floor(Math.random() * bots.length)].id, '👏', Bots.rnd(1200, 2500));
  if (!fillOn(t)) { // the host switched filling off: everyone who isn't a person leaves now the round is over
    for (const b of bots) later(t, Bots.rnd(1500, 4000), () => { if (t.s.status === 'over' && t.players.has(b.id)) { dropBot(t, b); if (!hasBots(t)) t.botMode = fillOn(t); } });
    return;
  }
  let room = Math.max(0, humans(t).length + bots.length - Math.max(QUICK_SEATS, humans(t).length));
  for (const b of bots) {
    if (s.order.includes(b.id)) b.bot.rounds++;
    const leave = room > 0 || b.bot.rounds >= b.bot.stay;
    if (leave) {
      if (room > 0) room--;
      later(t, Bots.rnd(2000, 5000), () => {
        if (t.s.status !== 'over' || !t.players.has(b.id)) return;
        dropBot(t, b);
        if (!fillOn(t)) return;
        const need = QUICK_SEATS - t.players.size;
        if (need > 0 && humans(t).length) later(t, Bots.rnd(2000, 6000), () => {
          if (t.s.status !== 'over' || t.players.size >= QUICK_SEATS || !humans(t).length) return;
          const nb = addBot(t); if (!nb) return;
          broadcast(t);
          later(t, Bots.rnd(1000, 3000), () => { if (t.s.status === 'over' && t.players.has(nb.id)) { t.ready = t.ready || new Set(); t.ready.add(nb.id); broadcast(t, false); } });
        });
      });
    } else {
      later(t, Bots.rnd(1500, 4500), () => { if (t.s.status === 'over' && t.players.has(b.id)) { t.ready = t.ready || new Set(); t.ready.add(b.id); broadcast(t, false); } });
    }
  }
}

// ---------- leaderboard ----------
// Every finished round counts for the people in it: a game played, and a win for whoever played their last card.
// When a computer player wins, the people still get the round they played (so Play now players show on Ranks),
// with no win for anyone. Players who aren't signed in, and test accounts, aren't counted.
function recordRound(t, game) {
  const s = t.s;
  Accounts.bumpStat('rounds').catch(() => {});
  const acct = (id) => { const p = t.players.get(id); return p && p.account && !TESTERS.has(p.account) ? p.account : null; };
  const winner = acct(s.winner);
  const keys = s.order.map(acct).filter(Boolean), lineup = keys.slice().sort().join('|');
  if (keys.length > 1 && t.matesNoted !== lineup) { t.matesNoted = lineup; Accounts.noteMates(keys).catch(() => {}); }
  creditFriends(keys);
  for (const k of keys) Accounts.noteForm(k, k === winner).then((f) => forms.set(k, f)).catch(() => {});
  const wp = t.players.get(s.winner), botWon = !!(wp && wp.bot);
  Accounts.recordResult(game, botWon ? null : winner, s.order.map(acct), t.botMode ? 1 : 2)
    .then(async (ok) => {
      if (!ok || botWon) return; // the "+1 · #3 this week" chip is for a person's win only
      const rows = await Accounts.leaderboard('all', 1, 'week', winner);
      io.to(t.code).emit('recorded', { code: t.code, round: s.round, winner: s.winner, rank: rows.mine ? rows.mine.rank : null, week: true });
    })
    .catch((e) => console.error('leaderboard save failed', e.message));
}

// ---------- friend rewards: count a brought friend after their first finished game ----------
// A friend counts after their first finished game, email or not; the inviter collects once they have an email.
const refDone = new Set(); // accounts settled for good: no inviter, or already counted (never "not yet")
async function creditOne(k, onlyIfPlayed) {
  const res = await Accounts.creditRef(k, { onlyIfPlayed });
  if (res !== false) refDone.add(k); // false = may count later (an email added before any finished game): keep checking
  if (!res) return null;
  refreshPerks(res.ref);
  const socks = socketsOf(res.ref);
  for (const sk of socks) sk.emit('friendCounted', { friend: res.friend, n: res.n, level: res.level, email: res.email });
  if (!socks.length) sendPush(res.ref, res.level
    ? { title: `You’re a ${res.level.name}`, body: `${res.friend} finished their first game. You’ve brought ${res.n} friend${res.n === 1 ? '' : 's'} and unlocked a new card back.`, tag: 'lc-reward' }
    : { title: `${res.friend} finished their first game`, body: `That’s ${res.n} friends you’ve brought to Last Card.`, tag: 'lc-reward' });
  if (!ADMINS.has(res.ref)) {
    Analytics.capture(res.ref, 'friend_counted', { friends: res.n, level: res.level ? res.level.id : null, inviter_has_email: res.email, app_version: BUILD });
    // a new level means new powers at the next deal (collected now if the inviter has an email, else once they add one)
    if (res.level && POWERS_BY_LVL[res.level.id]) Analytics.capture(res.ref, 'power_granted', { level: res.level.id, powers: POWERS_BY_LVL[res.level.id], friends: res.n, collected: res.email, app_version: BUILD });
  }
  return res;
}
function creditFriends(keys, onlyIfPlayed) {
  for (const k of keys) {
    if (refDone.has(k)) continue;
    creditOne(k, onlyIfPlayed).catch((e) => console.error('credit friend', e.message));
  }
}

// ---------- friends: where they are, and pinging them when you open a table ----------
// A friend's place: playing (seated at a table, or watching one), online, or offline. "Show when I'm online"
// switched off reads as offline. Practice is on the phone only, so it never shows.
function presenceOf(key) {
  if (Accounts.isHidden(key)) return { status: 'offline' };
  for (const t of tables.values()) {
    const p = [...t.players.values()].find((x) => x.account === key);
    if (!p || !isOnline(p)) continue;
    const host = t.players.get(t.s.host);
    const people = [...t.players.values()].filter((x) => !x.watchOnly);
    return { status: 'playing', table: { code: t.code, pn: !!t.pn, host: host ? host.name : null, hostKey: host && host.account ? host.account : null,
      players: people.map((x) => ({ name: x.name, key: x.account || x.name.toLowerCase(), av: x.account ? Accounts.avOf(x.account) : null })),
      status: t.s.status, round: t.s.round || 0, full: t.players.size >= (t.pn ? QUICK_SEATS : MAX_PLAYERS) } };
  }
  return { status: socketsOf(key).length ? 'online' : 'offline' };
}
// Opening your own table pings your friends once: an in-app note if they're online, a phone alert if they have
// pings on; at most 3 a day from the same friend, never to friends who muted you or switched pings off.
// Returns who was pinged and how, for the lobby (friends who can't get one get a WhatsApp button there).
async function pingFriends(t, me) {
  if (t.pinged) return t.pinged;
  const keys = (await Accounts.friendKeys(me.key)).filter((k) => !TESTERS.has(k));
  const people = await Accounts.namesFor(keys), out = [];
  const slug = Accounts.slugOf(me.key);
  let online = 0, push = 0, none = 0;
  for (const f of people) {
    if (await Accounts.mutedBy(f.key, me.key)) continue;
    const prefs = await Accounts.prefsOf(f.key).catch(() => null);
    const socks = socketsOf(f.key), subs = await Accounts.pushSubs(f.key).catch(() => []);
    const canPush = !!(vapidPublic && subs.length && prefs && !prefs.pingsOff);
    let how = 'none';
    if ((socks.length || canPush) && (await Accounts.pingAllowed(me.key, f.key))) {
      for (const sk of socks) sk.emit('friendTable', { code: t.code, key: me.key, name: me.name, av: Accounts.avOf(me.key), slug });
      if (!socks.length && canPush) sendPush(f.key, { title: `${me.name} opened a table`, body: 'Tap to sit down. You’re friends on Last Card.', tag: 'lc-tp-' + slug, url: '/?src=fping#' + t.code }).catch(() => {});
      how = socks.length ? 'app' : 'push';
    } else if (socks.length || canPush) how = 'limit';
    if (how === 'app') online++; else if (how === 'push') push++; else none++;
    out.push({ key: f.key, name: f.name, av: f.av, how });
  }
  t.pinged = out;
  if (out.length) Analytics.capture(me.key, 'friends_pinged', { friends: out.length, online, push, none, app_version: BUILD });
  return out;
}
// powers at the deal, from each player's level (rewards need an email, so lvl is only set when they have one)
const POWERS_BY_LVL = { dealer: ['swap'], boss: ['swap', 'shield'], legend: ['swap', 'shield', 'wild'], fame: ['swap', 'shield', 'wild'] };
function powersFor(t, seated) {
  const out = {};
  for (const id of seated) {
    const p = t.players.get(id), lvl = p && p.bot ? p.bot.lvl : p && p.account ? (perkOf(p.account) || {}).lvl : null;
    if (lvl && POWERS_BY_LVL[lvl]) out[id] = { have: POWERS_BY_LVL[lvl], left: lvl === 'fame' ? 2 : 1 };
  }
  return out;
}
// badges and card backs for the table view, cached for a few minutes per account
const perks = new Map();
function perkOf(key) {
  const p = perks.get(key);
  if (!p || Date.now() - p.at > 5 * 60_000) loadPerk(key, p);
  return p || null;
}
function loadPerk(key, prev) {
  perks.set(key, Object.assign({}, prev || { lvl: null, back: 'classic' }, { at: Date.now() }));
  Accounts.perksOf(key).then((v) => {
    const old = perks.get(key) || {};
    perks.set(key, { lvl: v.lvl, back: v.back, at: Date.now() });
    if (old.lvl !== v.lvl || old.back !== v.back) for (const t of tables.values()) if ([...t.players.values()].some((p) => p.account === key)) broadcast(t);
  }).catch(() => {});
}
function refreshPerks(key) { if (key) loadPerk(key, perks.get(key)); }

// ---------- sockets ----------
io.on('connection', (socket) => {
  socket.data = { token: null, account: null, code: null, pid: null, last: 0, burst: 0, lastChat: 0 };
  socket.data.platform = platformOf(socket.handshake && socket.handshake.headers['user-agent']);
  // analytics for this connection: who it is, plus the details every event carries
  const track = (event, props) => {
    if (!Analytics.enabled() || isAdmin(socket) || isTester(socket)) return;
    const who = socket.data.account ? socket.data.account.key : socket.data.token ? Analytics.deviceId(socket.data.token) : null;
    const c = ctx();
    Analytics.capture(who, event, {
      platform: socket.data.platform, installed: !!socket.data.installed, app_version: BUILD,
      table_code: c ? c.t.code : null, table_players: c ? c.t.players.size : null, is_host: c ? c.isHost : false,
      new_player: socket.data.account && socket.data.account.since ? Date.now() - socket.data.account.since < NEW_PLAYER_MS : null, ...touchProps(socket.data), ...props,
    });
  };

  // where this page load came from (first and latest UTM tags), who invited it, and a recent recovery choice.
  // The page sends `landing` only with its first hello, so a reconnect doesn't count as another visit.
  // Who invited this device is never taken from the page: the server wrote it when the device opened an invitation.
  const noteVisit = async ({ attr, landing, recovery }) => {
    if (attr && typeof attr === 'object') socket.data.attr = { first: cleanAttr(attr.first), last: cleanAttr(attr.last) };
    else socket.data.attr = socket.data.attr || { first: null, last: null };
    const mine = socket.data.account && socket.data.account.key;
    if (!socket.data.inviter) {
      const inv = await Accounts.getInvite(socket.data.token).catch(() => null);
      if (inv && inv.key !== mine) socket.data.inviter = { key: inv.key, code: inv.code || null, at: Number(inv.at) };
    }
    if (recovery && typeof recovery === 'object' && RECOVERY_CHOICES.includes(recovery.choice) && Number(recovery.at) > Date.now() - RECOVERY_KEEP_MS) {
      socket.data.recovery = { choice: recovery.choice, at: Number(recovery.at) };
    }
    if (!landing || typeof landing !== 'object' || socket.data.landed) return;
    socket.data.landed = true;
    const here = cleanAttr(landing) || {}, first = socket.data.attr.first || {}, last = socket.data.attr.last || {};
    const once = {}, now = {};
    for (const k of UTM) { if (first[k]) once['first_' + k] = first[k]; if (last[k]) now['last_' + k] = last[k]; }
    if (first.referrer) once.first_referrer = first.referrer;
    track('landing_page_viewed', {
      path_type: ['home', 'table', 'personal'].includes(landing.path) ? landing.path : 'other',
      referrer_domain: here.referrer || null, is_reload: !!landing.reload, new_device: !!landing.newDevice,
      ...Object.fromEntries(UTM.map((k) => ['landing_' + k, here[k] || null])),
      $set_once: once, $set: now,
    });
  };

  const limited = () => {
    const now = Date.now();
    if (now - socket.data.last > 1000) { socket.data.last = now; socket.data.burst = 0; }
    return ++socket.data.burst > RATE_LIMIT;
  };
  const ctx = () => {
    const t = tables.get(socket.data.code);
    const p = t && t.players.get(socket.data.pid);
    return t && p ? { t, p, s: t.s, me: p.id, isHost: t.s.host === p.id } : null;
  };
  const on = (ev, handler) => socket.on(ev, (...args) => {
    const ack = typeof args[args.length - 1] === 'function' ? args.pop() : () => {};
    if (limited()) return ack({ ok: false, error: 'Slow down a little.' });
    Promise.resolve()
      .then(() => handler(args[0] && typeof args[0] === 'object' ? args[0] : {}, ack))
      .catch((e) => { console.error(ev, e); ack({ ok: false, error: 'Something went wrong.' }); });
  });
  const hostOnly = (c, ack) => {
    if (c.isHost) return true;
    const host = c.t.players.get(c.s.host);
    ack({ ok: false, error: `Only the host (${host ? host.name : 'the table creator'}) can do that.` });
    return false;
  };

  const findSeat = (t) => {
    const acct = socket.data.account && socket.data.account.key;
    const ps = [...t.players.values()];
    return (acct && ps.find((x) => x.account === acct)) || ps.find((x) => x.token === socket.data.token && (!x.account || x.account === acct)) || null;
  };
  const needAccount = (ack) => {
    if (socket.data.account) return true;
    ack({ ok: false, needLogin: true, error: 'Sign in with your name and PIN first.' });
    return false;
  };
  // accounts made before email was required may still have an unconfirmed email: they confirm before their next game
  const needConfirmed = (ack) => {
    const a = socket.data.account;
    if (!a || !a.pending || !Accounts.emailOn()) return true;
    track('confirm_required', {});
    ack({ ok: false, needConfirm: true, to: a.pending, error: 'Confirm your email to play. We’ll send you a code.' });
    return false;
  };
  // the email gate: a player without a confirmed email (a play-first name or an older PIN account) who has finished
  // a game adds one before starting their next game (Play now, their own table, a new seat at someone's table).
  // Never between rounds or back to their own seat, so a table never waits on one inbox. EMAIL_GATE=0 switches it off.
  const needEmail = async (ack, entry) => {
    const a = socket.data.account;
    if (!a || process.env.EMAIL_GATE === '0' || !Accounts.emailOn() || isAdmin(socket) || isTester(socket)) return true;
    const info = await Accounts.accountInfo(a.key).catch(() => null);
    if (!info || info.protect === 'email') { if (info) a.protect = 'email'; return true; }
    const games = await Accounts.playedCount(a.key).catch(() => 0);
    if (games < 1) return true;
    const kind = info.protect === 'pin' ? 'pin' : 'name';
    socket.data.gate = { entry, kind, at: Date.now() };
    track('email_gate_shown', { entry, kind, games });
    ack({ ok: false, needEmail: true, kind, games, entry, error: 'Add your email to keep playing.' });
    return false;
  };
  const peek = (t) => {
    const host = t.players.get(t.s.host);
    return {
      code: t.code, status: t.s.status, round: t.s.round || 0, host: host ? host.name : null,
      players: [...t.players.values()].sort((a, b) => a.joined - b.joined).map((x) => x.name),
      full: t.players.size >= MAX_PLAYERS, approve: !!(t.s.settings && t.s.settings.approve),
    };
  };
  const lastFor = () => {
    const keys = [socket.data.account ? 'a:' + socket.data.account.key : null, socket.data.token ? 't:' + socket.data.token : null].filter(Boolean);
    for (const k of keys) {
      const code = lastTable.get(k); const t = code && tables.get(code);
      const seat = t && findSeat(t);
      if (seat) {
        const s = t.s;
        const others = [...t.players.values()].filter((x) => x.id !== seat.id).sort((a, b) => a.joined - b.joined).map((x) => x.name);
        const host = t.players.get(s.host);
        return { code, status: s.status, round: s.round || 0, yourTurn: s.status === 'playing' && s.order[s.turn] === seat.id,
          players: others, host: host ? host.name : null, isHost: s.host === seat.id, mine: !!(socket.data.account && t.home === socket.data.account.key) };
      }
    }
    return null;
  };
  // a signed-in player sitting in a seat claimed before accounts existed takes it over
  const adoptSeat = (t, p) => {
    if (socket.data.account && !p.account && ![...t.players.values()].some((x) => x.account === socket.data.account.key)) {
      p.account = socket.data.account.key; p.name = socket.data.account.name; remember(t, p); return true;
    }
    return false;
  };

  on('version', (_, ack) => ack({ ok: true, build: BUILD }));
  on('hello', async ({ token, session, installed, attr, landing, recovery }, ack) => {
    if (!validToken(token)) return ack({ ok: false, error: 'Bad token', build: BUILD });
    socket.data.token = token; socket.data.installed = !!installed;
    socket.data.account = session ? await Accounts.fromSession(session) : null;
    noteTester(socket.data.account);
    await noteVisit({ attr, landing, recovery });
    if (socket.data.account) { Accounts.markActive(socket.data.account.key).catch(() => {}); Accounts.addDevice(token, socket.data.account.key).catch(() => {}); }
    ack({ ok: true, build: BUILD, account: socket.data.account ? { name: socket.data.account.name, key: socket.data.account.key, av: Accounts.avOf(socket.data.account.key), slug: Accounts.slugOf(socket.data.account.key), protect: socket.data.account.protect || 'pin', pending: socket.data.account.pending || null, admin: isAdmin(socket), tester: isTester(socket) } : null, emailOn: Accounts.emailOn(), playFirst: playFirstOn(), emailGate: process.env.EMAIL_GATE !== '0' && Accounts.emailOn(), sessionValid: !session || !!socket.data.account, last: lastFor(), analytics: Analytics.clientConfig(token) });
  });

  on('login', async ({ name, pin, mode, known, ref }, ack) => {
    const now = Date.now();
    socket.data.logins = (socket.data.logins || []).filter((x) => now - x < 60_000);
    if (socket.data.logins.length >= 12) return ack({ ok: false, error: 'Too many tries. Wait a minute.' });
    socket.data.logins.push(now);
    const playFirst = mode === 'guest' && playFirstOn();
    if (Accounts.emailOn() && (mode === 'new' || (mode === 'guest' && !playFirst))) return ack({ ok: false, needSignup: true, error: 'New here? Sign up with a username and your email.' });
    if (playFirst && !guestAllowed(socket.data.token, clientIp(socket))) { track('signin_failed', { reason: 'guest_limit', method: 'new_username' }); return ack({ ok: false, error: 'Lots of new names from here today. Try again later.' }); }
    const r = mode === 'reset' ? await Accounts.setNewPin(name, pin) : await Accounts.login(name, pin, mode === 'guest' ? 'guest' : mode === 'new' ? 'new' : 'back', playFirst ? { playFirst: true, token: socket.data.token, ref: ref && typeof ref === 'object' ? { by: ref.by, host: ref.host } : null } : {});
    if (!r.ok) {
      track('signin_failed', { reason: r.taken ? 'taken' : r.notFound ? 'not_found' : mode === 'reset' && /expired/i.test(r.error || '') ? 'expired_reset' : /Too many/i.test(r.error || '') ? 'locked' : /Wrong PIN/i.test(r.error || '') ? 'wrong_pin' : 'other', method: mode === 'new' ? 'new' : mode === 'reset' ? 'reset' : 'back' });
      return ack(r);
    }
    if (playFirst && r.created) guestNoted(socket.data.token, clientIp(socket));
    socket.data.account = { key: r.key, name: r.name, since: r.since || 0, protect: r.protect, pending: r.pending || null, tester: !!r.tester };
    noteTester(socket.data.account);
    if (!isAdmin(socket)) { Analytics.link(r.key, socket.data.token); track('signed_in', { method: r.newPin ? 'reset' : r.created ? (mode === 'guest' ? 'new_username' : 'new') : 'back', known_on_device: Number(known) || 0, play_first: playFirst }); }
    Accounts.markActive(r.key).catch(() => {}); Accounts.addDevice(socket.data.token, r.key).catch(() => {});
    if (r.created) Accounts.bumpStat('signups').catch(() => {});
    const c = ctx();
    if (c && adoptSeat(c.t, c.p)) broadcast(c.t);
    ack({ ok: true, session: r.session, name: r.name, key: r.key, slug: Accounts.slugOf(r.key), protect: r.protect || 'pin', pending: r.pending || null, created: r.created, newPin: !!r.newPin, last: lastFor(), admin: isAdmin(socket), tester: isTester(socket) });
  });

  // ---- email: add one to keep your username; sign in on any phone with a code ----
  const emailLimit = (field, max) => {
    const now = Date.now();
    socket.data[field] = (socket.data[field] || []).filter((x) => now - x < 600_000);
    if (socket.data[field].length >= max) return false;
    socket.data[field].push(now); return true;
  };
  on('emailStart', async ({ purpose, who }, ack) => {
    if (!emailLimit('emailStarts', 6)) return ack({ ok: false, error: 'Too many tries. Wait a few minutes.' });
    if (purpose === 'add' && !needAccount(ack)) return;
    if (purpose === 'confirm' && !needAccount(ack)) return;
    const r = await Accounts.emailStart({ purpose: ['add', 'confirm'].includes(purpose) ? purpose : 'signin', key: socket.data.account && socket.data.account.key, who }).catch(() => ({ ok: false, error: 'Something went wrong. Try again.' }));
    track(purpose === 'add' || purpose === 'confirm' ? 'email_add_started' : 'email_signin_started', { ok: !!r.ok });
    ack(r);
  });
  // a new player: username + email. later = joining a friend's table, so play first and confirm after the round
  // sign-up: a code to the email first; the account is made when the code is right (emailVerify)
  on('signupStart', async ({ name, email, ref, invited }, ack) => {
    if (!emailLimit('emailStarts', 6)) return ack({ ok: false, error: 'Too many tries. Wait a few minutes.' });
    const r = await Accounts.signupStart({ name, email, ref: ref && typeof ref === 'object' ? { by: ref.by, host: ref.host } : null }).catch((e) => { console.error('signup', e.message); return { ok: false, error: 'Something went wrong. Try again.' }; });
    if (!r.ok) { track('signup_failed', { reason: r.emailTaken ? 'email_taken' : r.taken ? 'name_taken' : r.field || 'other', invited: !!invited }); return ack(r); }
    track('signup_code_sent', { invited: !!invited });
    ack(r);
  });
  on('emailVerify', async ({ id, code, known }, ack) => {
    if (!emailLimit('emailVerifies', 25)) return ack({ ok: false, error: 'Too many tries. Wait a few minutes.' });
    const r = await Accounts.emailVerify({ id, code, key: socket.data.account && socket.data.account.key, token: socket.data.token }).catch(() => ({ ok: false, error: 'Something went wrong. Try again.' }));
    if (!r.ok) { track('email_code_failed', {}); return ack(r); }
    if (r.added) {
      const k = socket.data.account.key;
      socket.data.account.protect = 'email'; socket.data.account.pending = null; refreshPerks(k); track('email_added', {});
      const g = socket.data.gate; socket.data.gate = null;
      if (g) track('email_gate_passed', { entry: g.entry, kind: g.kind, seconds: Math.round((Date.now() - g.at) / 1000) });
      refDone.delete(k); creditFriends([k], true);
      return ack(r);
    }
    socket.data.account = { key: r.key, name: r.name, since: r.since || 0, protect: r.protect, pending: r.pending };
    if (!isAdmin(socket)) { Analytics.link(r.key, socket.data.token); track('signed_in', { method: r.created ? 'new_email' : 'email', known_on_device: Number(known) || 0 }); }
    if (r.created) Accounts.bumpStat('signups').catch(() => {});
    Accounts.markActive(r.key).catch(() => {}); Accounts.addDevice(socket.data.token, r.key).catch(() => {});
    const c = ctx();
    if (c && adoptSeat(c.t, c.p)) broadcast(c.t);
    ack({ ok: true, session: r.session, name: r.name, key: r.key, slug: Accounts.slugOf(r.key), protect: r.protect, pending: r.pending, created: !!r.created, last: lastFor(), admin: isAdmin(socket) });
  });
  // ---- friend rewards ----
  on('myFriends', async (_, ack) => {
    if (!needAccount(ack)) return;
    ack(await Accounts.myFriends(socket.data.account.key));
  });
  on('setBack', async ({ back }, ack) => {
    if (!needAccount(ack)) return;
    const r = await Accounts.setBack(socket.data.account.key, String(back || ''));
    if (r.ok) { track('card_back_set', { back: r.back }); refreshPerks(socket.data.account.key); }
    ack(r);
  });
  on('inviters', async (_, ack) => {
    const rows = await Accounts.inviters(50, socket.data.account && socket.data.account.key).catch(() => null);
    if (!rows) return ack({ ok: false, error: 'Couldn’t load that. Try again.' });
    ack({ ok: true, rows: rows.map((x) => ({ name: x.name, n: x.n, rank: x.rank, lvl: x.lvl, me: !!(socket.data.account && x.key === socket.data.account.key) })), mine: rows.mine ? { n: rows.mine.n, rank: rows.mine.rank } : null });
  });
  on('setPin', async ({ pin }, ack) => {
    if (!needAccount(ack)) return;
    if (!emailLimit('pinSets', 6)) return ack({ ok: false, error: 'Too many tries. Wait a few minutes.' });
    const r = await Accounts.setPinOnce(socket.data.account.key, pin);
    if (r.ok) { socket.data.account.protect = 'pin'; track('pin_added', {}); }
    ack(r);
  });
  on('accountInfo', async (_, ack) => {
    if (!socket.data.account) return ack({ ok: false });
    ack({ ok: true, emailOn: Accounts.emailOn(), ...(await Accounts.accountInfo(socket.data.account.key)) });
  });

  // ---- feedback from players ----
  const fbText = (x) => String(x || '').replace(/\s+\n/g, '\n').trim().slice(0, 1000);
  on('fbSend', async ({ kind, text }, ack) => {
    if (!needAccount(ack)) return;
    const now = Date.now();
    socket.data.fbSends = (socket.data.fbSends || []).filter((x) => now - x < 600_000);
    if (socket.data.fbSends.length >= 6) return ack({ ok: false, error: 'That’s a lot of messages. Try again in a few minutes.' });
    const msg = fbText(text);
    if (msg.length < 2) return ack({ ok: false, error: 'Write a few words first.' });
    socket.data.fbSends.push(now);
    const c = ctx();
    const t = await Accounts.fbCreate({ key: socket.data.account.key, name: socket.data.account.name, kind: ['idea', 'problem', 'other'].includes(kind) ? kind : 'other', text: msg, code: c ? c.t.code : null, device: deviceOf(socket) });
    alertAdminsFeedback(t);
    track('feedback_sent', { kind: t.kind, from: c ? 'table' : 'home' });
    ack({ ok: true, item: fbUser(t) });
  });
  on('fbMine', async (_, ack) => {
    if (!socket.data.account) return ack({ ok: true, items: [], unread: 0 });
    const items = (await Accounts.fbList(socket.data.account.key, 50)).map(fbUser);
    ack({ ok: true, items, unread: items.filter((t) => t.unread).length });
  });
  on('fbReply', async ({ id, text }, ack) => {
    if (!needAccount(ack)) return;
    const msg = fbText(text); if (msg.length < 1) return ack({ ok: false, error: 'Write something first.' });
    const t = await Accounts.fbUpdate(id, (x) => { if (x.key !== socket.data.account.key || x.msgs.length >= 60) return false; x.msgs.push({ from: 'user', text: msg, at: Date.now() }); x.adminUnread = true; x.unread = false; });
    if (!t || t.key !== socket.data.account.key) return ack({ ok: false });
    alertAdminsFeedback(t, true);
    ack({ ok: true, item: fbUser(t) });
  });
  on('fbRead', async ({ id }, ack) => {
    if (!socket.data.account) return ack({ ok: false });
    let wasUnread = false;
    const t = await Accounts.fbUpdate(id, (x) => { if (x.key !== socket.data.account.key || !x.unread) return false; x.unread = false; wasUnread = true; });
    if (t && wasUnread) { const lastAdmin = [...t.msgs].reverse().find((m) => m.from === 'admin'); track('feedback_read', { hours_after_reply: lastAdmin ? Math.round((Date.now() - lastAdmin.at) / 360000) / 10 : null }); }
    ack({ ok: !!t });
  });

  // ---- the admin inbox ----
  on('adminFb', async (_, ack) => {
    if (!isAdmin(socket)) return ack({ ok: false, error: 'Not allowed.' });
    const items = (await Accounts.fbList(null, 200)).map(fbAdmin);
    ack({ ok: true, items });
  });
  on('adminFbOpen', async ({ id }, ack) => {
    if (!isAdmin(socket)) return ack({ ok: false, error: 'Not allowed.' });
    let seenNow = false;
    const t = await Accounts.fbUpdate(id, (x) => { if (!x.adminUnread && x.status !== 'new') return false; x.adminUnread = false; if (x.status === 'new' && x.kind !== 'pin') { x.status = 'seen'; seenNow = true; } });
    if (!t) return ack({ ok: false, error: 'That message is gone.' });
    if (seenNow) tellPlayerFeedback(t, null);
    ack({ ok: true, item: fbAdmin(t) });
  });
  on('adminFbReply', async ({ id, text, status }, ack) => {
    if (!isAdmin(socket)) return ack({ ok: false, error: 'Not allowed.' });
    const msg = fbText(text);
    if (!msg && !Accounts.FB_STATUS.includes(status)) return ack({ ok: false, error: 'Write a reply or pick a status.' });
    const t = await Accounts.fbUpdate(id, (x) => {
      if (msg) x.msgs.push({ from: 'admin', text: msg, at: Date.now() });
      if (Accounts.FB_STATUS.includes(status) && status !== 'new') { if (status !== x.status) x.msgs.push({ from: 'status', text: status, at: Date.now() }); x.status = status; }
      x.unread = true; x.adminUnread = false;
    });
    if (!t) return ack({ ok: false, error: 'That message is gone.' });
    tellPlayerFeedback(t, msg || null);
    if (t.key && !ADMINS.has(t.key)) Analytics.capture(t.key, 'feedback_answered', { status: t.status, has_text: !!msg, hours_to_answer: Math.round((Date.now() - t.at) / 360000) / 10, kind: t.kind, app_version: BUILD });
    ack({ ok: true, item: fbAdmin(t) });
  });
  on('adminFbPin', async ({ id }, ack) => {
    if (!isAdmin(socket)) return ack({ ok: false, error: 'Not allowed.' });
    const t0 = await Accounts.fbGet(id); if (!t0 || t0.kind !== 'pin') return ack({ ok: false });
    const name = await Accounts.allowPinReset(t0.name);
    if (!name) return ack({ ok: false, error: 'That player no longer exists.' });
    const t = await Accounts.fbUpdate(id, (x) => { x.status = 'done'; x.adminUnread = false; x.unread = true; x.msgs.push({ from: 'admin', text: `Done. Sign in as ${name} within a day and you’ll pick a new PIN.`, at: Date.now() }); });
    if (t.key) Analytics.capture(t.key, 'pin_reset_allowed', { hours_waiting: Math.round((Date.now() - t.at) / 360000) / 10, app_version: BUILD });
    ack({ ok: true, item: fbAdmin(t) });
  });

  // "Forgot your PIN?": goes to the admin inbox; once the admin allows it, signing in with that name picks a new PIN
  on('forgotPin', async ({ name, why }, ack) => {
    const now = Date.now();
    socket.data.pinAsks = (socket.data.pinAsks || []).filter((x) => now - x < 3600_000);
    if (socket.data.pinAsks.length >= 3) return ack({ ok: false, error: 'You’ve asked already. The admin will get to it.' });
    const ck = await Accounts.checkName(name);
    if (!ck.valid || ck.available) return ack({ ok: false, error: 'No player with that name.' });
    socket.data.pinAsks.push(now);
    const key = Accounts.keyOf(ck.name);
    const open = (await Accounts.fbList(key, 20)).find((t) => t.kind === 'pin' && t.status === 'new');
    if (!open) {
      const text = why === 'phone' ? `${ck.name} has no email on their account and can’t get to the phone they played on. They asked to move the username to a new phone. Allow a PIN to let them in.` : `${ck.name} forgot their PIN and asked for a reset.`;
      const t = await Accounts.fbCreate({ key, name: ck.name, kind: 'pin', text, device: deviceOf(socket) });
      alertAdminsFeedback(t);
      track('pin_reset_requested', {});
    }
    ack({ ok: true });
  });

  on('checkName', async ({ name }, ack) => {
    const now = Date.now();
    socket.data.checks = (socket.data.checks || []).filter((x) => now - x < 10_000);
    if (socket.data.checks.length >= 30) return ack({ ok: false });
    socket.data.checks.push(now);
    ack(await Accounts.checkName(name));
  });

  on('logout', async ({ session }, ack) => {
    await Accounts.logout(session);
    detach(socket);
    socket.data.account = null;
    ack({ ok: true });
  });

  // open a table from a link: sit back down if you have a seat, otherwise just look at it
  on('open', async ({ code, via, reload, before, by }, ack) => {
    code = String(code || '').toUpperCase();
    const t = validCode(code) ? await freshTable(code) : null;
    const seat = t ? findSeat(t) : null;
    const closed = t ? null : await closedInfo(code);
    const inviter = await inviterFor(t, by, !seat, code);
    track('invite_opened', { via: ['link', 'code', 'invite_card', 'start_confirm', 'closed_page'].includes(via) ? via : 'link', table_exists: !!t, closed_reason: closed ? closed.reason : null, already_seated: !!seat, table_status: t ? t.s.status : null, table_code: code,
      is_reload: !!reload, opened_before: !!before, inviter });
    if (!t) return ack({ ok: true, exists: false, code, closed });
    if (seat) {
      adoptSeat(t, seat);
      attach(socket, t, seat);
      return ack({ ok: true, exists: true, seated: true, code });
    }
    looking(t);
    ack({ ok: true, exists: true, seated: false, info: peek(t) });
  });

  // Who invited someone opening a link, from the server's own data only: the ?by= name counts only when that
  // account is seated at this very table (so a forged name credits nobody); otherwise the table's host, or the
  // owner of the personal link. A dead link credits nobody. Remembered for this connection and, keyed by this
  // device, on the server for a week, so the join and their first round can say so.
  const inviterFor = async (t, by, fresh, code, owner) => {
    const mine = socket.data.account && socket.data.account.key;
    let key = null;
    if (t) {
      const seated = new Set([...t.players.values()].filter((p) => !p.bot && p.account).map((p) => p.account));
      const claimed = typeof by === 'string' ? by.trim().replace(/\s+/g, ' ').toLowerCase().slice(0, 30) : '';
      const h = t.players.get(t.s.host);
      key = claimed && seated.has(claimed) ? claimed : h && !h.bot && h.account ? h.account : null;
    }
    if (!key && owner) key = owner;
    if (!key || key === mine || TESTERS.has(key)) return null;
    if (fresh) {
      socket.data.inviter = { key, code: code || null, at: Date.now() };
      Accounts.setInvite(socket.data.token, socket.data.inviter).catch(() => {});
    }
    return key;
  };

  // someone opened this table's link but hasn't sat down yet: the host sees "Ravi opened your link"
  const looking = (t) => {
    const now = Date.now();
    if (now - (socket.data.lookedAt || 0) < 20_000 && socket.data.lookedCode === t.code) return;
    socket.data.lookedAt = now; socket.data.lookedCode = t.code;
    io.to(t.code).emit('presence', { code: t.code, type: 'looking', name: socket.data.account ? socket.data.account.name : null, key: socket.data.account ? socket.data.account.key : socket.data.token.slice(0, 8), status: t.s.status });
  };

  // a personal link, saylastcard.com/t/<name>: that player's table if it's open, otherwise who they are
  on('openHome', async ({ slug, via, reload, before, by }, ack) => {
    if (!socket.data.token) return ack({ ok: false, error: 'Not ready yet. Try again.' });
    const owner = await Accounts.findBySlug(slug).catch(() => null);
    if (!owner) { track('invite_opened', { via: 'home_link', table_exists: false, unknown_link: true }); return ack({ ok: true, exists: false, unknown: true }); }
    const mine = socket.data.account && socket.data.account.key === owner.key;
    const code = homes.get(owner.key);
    const t = code ? await freshTable(code) : null;
    const host = { name: owner.name, slug: Accounts.slugOf(owner.key), online: socketsOf(owner.key).length > 0, mine };
    const seated = !!(t && findSeat(t));
    // a personal link: a player at the owner's table who shared it, else the owner, invited you
    const inviter = mine ? null : await inviterFor(t, by, !seated, t ? t.code : null, owner.key);
    track('invite_opened', { via: 'home_link', table_exists: !!t, already_seated: seated, own_link: mine, table_status: t ? t.s.status : null, table_code: t ? t.code : null,
      is_reload: !!reload, opened_before: !!before, inviter });
    if (!t) return ack({ ok: true, exists: false, host });
    const seat = findSeat(t);
    if (seat) { adoptSeat(t, seat); attach(socket, t, seat); return ack({ ok: true, exists: true, seated: true, code: t.code }); }
    looking(t);
    ack({ ok: true, exists: true, seated: false, info: peek(t), host });
  });

  // "Tell Tajammul I'm in": their table is closed, so buzz them
  on('knock', async ({ slug }, ack) => {
    const owner = await Accounts.findBySlug(slug).catch(() => null);
    if (!owner) return ack({ ok: false, error: 'We couldn’t find that player.' });
    const now = Date.now(), who = socket.data.account ? socket.data.account.name : null;
    socket.data.knocks = (socket.data.knocks || []).filter((x) => now - x.at < 600_000);
    if (socket.data.knocks.some((x) => x.key === owner.key && now - x.at < 120_000)) return ack({ ok: true, again: true });
    if (socket.data.knocks.length >= 6) return ack({ ok: false, error: 'That’s a lot of knocking. Try again in a few minutes.' });
    socket.data.knocks.push({ key: owner.key, at: now });
    const body = `${who || 'A friend'} opened your link and wants to play.`;
    for (const sk of socketsOf(owner.key)) sk.emit('knock', { name: who, at: now });
    sendPush(owner.key, { title: 'Someone’s at your table', body, tag: 'lc-knock', url: '/?src=push' }).catch(() => {});
    track('knock_sent', { host_online: socketsOf(owner.key).length > 0 });
    ack({ ok: true });
  });

  // people you've played with, for the invite sheet
  on('mates', async (_, ack) => {
    if (!socket.data.account) return ack({ ok: true, list: [] });
    const list = await Accounts.mates(socket.data.account.key, 12).catch(() => []);
    ack({ ok: true, list: list.map((m) => ({ key: m.key, name: m.name, last: m.last, online: socketsOf(m.key).length > 0 })) });
  });

  // ---------- friends ----------
  const myKey = () => socket.data.account && socket.data.account.key;
  on('friends', async (_, ack) => {
    if (!needAccount(ack)) return;
    const f = await Accounts.friendsList(myKey());
    const friends = f.friends.map((x) => ({ ...x, ...presenceOf(x.key) }));
    track('friends_viewed', { friends: friends.length, online: friends.filter((x) => x.status !== 'offline').length, requests: f.incoming.length });
    ack({ ok: true, friends, incoming: f.incoming, outgoing: f.outgoing, blocked: f.blocked });
  });
  // people you finished a round with lately (signed-in people only: computer players are never on this list)
  on('playedWith', async ({ days } = {}, ack) => {
    if (!needAccount(ack)) return;
    const since = Date.now() - (Number(days) > 0 ? Math.min(Number(days), 14) : 2) * 864e5;
    const rows = (await Accounts.mates(myKey(), 12).catch(() => [])).filter((m) => m.last >= since && !TESTERS.has(m.key));
    const out = [];
    for (const m of rows) { const st = await Accounts.friendState(myKey(), m.key); if (st !== 'blocked') out.push({ key: m.key, name: m.name, av: Accounts.avOf(m.key), last: m.last, state: st }); }
    ack({ ok: true, list: out });
  });
  on('friendAsk', async ({ key }, ack) => {
    if (!needAccount(ack) || typeof key !== 'string') return ack({ ok: false });
    const me = socket.data.account, r = await Accounts.friendAsk(me.key, key);
    if (!r.ok) return ack(r);
    const card = { key: me.key, name: me.name, av: Accounts.avOf(me.key) };
    if (r.state === 'requested') {
      for (const sk of socketsOf(key)) sk.emit('friendRequest', card);
      if (!socketsOf(key).length) sendPush(key, { title: `${me.name} wants to be friends`, body: 'Friends see when each other are playing and join in one tap.', tag: 'lc-fr-' + me.key, url: '/#friends' }).catch(() => {});
    } else if (r.mutual) for (const sk of socketsOf(key)) sk.emit('friendAccepted', card);
    track('friend_request_sent', { mutual: !!r.mutual });
    ack(r);
  });
  on('friendAnswer', async ({ key, accept }, ack) => {
    if (!needAccount(ack) || typeof key !== 'string') return ack({ ok: false });
    const me = socket.data.account, r = await Accounts.friendAnswer(me.key, key, !!accept);
    if (r.ok && accept) for (const sk of socketsOf(key)) sk.emit('friendAccepted', { key: me.key, name: me.name, av: Accounts.avOf(me.key) });
    if (r.ok) track('friend_request_answered', { accepted: !!accept });
    ack(r);
  });
  on('friendRemove', async ({ key }, ack) => { if (!needAccount(ack) || typeof key !== 'string') return ack({ ok: false }); track('friend_removed', {}); ack(await Accounts.unfriend(myKey(), key)); });
  on('friendBlock', async ({ key, on: want }, ack) => { if (!needAccount(ack) || typeof key !== 'string' || key === myKey()) return ack({ ok: false }); track('player_blocked', { on: want !== false }); ack(await Accounts.block(myKey(), key, want !== false)); });
  on('friendMute', async ({ key, on: want }, ack) => { if (!needAccount(ack) || typeof key !== 'string') return ack({ ok: false }); track('friend_muted', { on: !!want }); ack(await Accounts.mute(myKey(), key, !!want)); });
  on('profile', async ({ key }, ack) => {
    const k = typeof key === 'string' ? key.toLowerCase() : myKey();
    const pr = k && await Accounts.profile(myKey(), k).catch(() => null);
    if (!pr) return ack({ ok: false, error: 'We couldn’t find that player.' });
    const pres = pr.state === 'friends' || pr.state === 'me' ? presenceOf(k) : {};
    if (pr.state === 'me') Object.assign(pr, await Accounts.prefsOf(k), { friends: (await Accounts.friendKeys(k)).length });
    track('profile_viewed', { own: pr.state === 'me', state: pr.state });
    ack({ ok: true, profile: { ...pr, ...pres } });
  });
  on('setProfile', async ({ av, hideOnline, pingsOff, at }, ack) => {
    if (!needAccount(ack)) return;
    const r = await Accounts.setProfile(myKey(), { av, hideOnline, pingsOff });
    if (r.ok && av !== undefined) { track('avatar_set', { avatar: r.av, at: at === 'signup' ? 'signup' : 'profile' }); for (const t of tables.values()) if ([...t.players.values()].some((p) => p.account === myKey())) broadcast(t); }
    if (r.ok && hideOnline !== undefined) track('online_visibility_set', { shown: !hideOnline });
    if (r.ok && pingsOff !== undefined) track('friend_pings_set', { on: !pingsOff });
    ack(r);
  });
  // watching a friend's table: deal me in from the next round
  on('countMeIn', (_, ack) => {
    const c = ctx(); if (!c || !c.p.watchOnly) return ack({ ok: false });
    delete c.p.watchOnly; broadcast(c.t);
    io.to(c.t.code).emit('presence', { code: c.t.code, type: 'joining', id: c.me, name: c.p.name, status: c.s.status });
    track('count_me_in', { table_status: c.s.status });
    ack({ ok: true });
  });
  on('pingOpened', ({ from }, ack) => { track('friend_ping_opened', { from: ['push', 'app'].includes(from) ? from : 'app' }); ack({ ok: true }); });
  // ping one of them: a push alert plus an in-app note, sending them to your table
  on('ping', async ({ key }, ack) => {
    if (!needAccount(ack)) return;
    const me = socket.data.account, now = Date.now();
    if (typeof key !== 'string' || key === me.key || !(await Accounts.isMate(me.key, key).catch(() => false))) return ack({ ok: false, error: 'You can only ping people you’ve played with.' });
    socket.data.pings = (socket.data.pings || []).filter((x) => now - x.at < 600_000);
    if (socket.data.pings.some((x) => x.key === key)) return ack({ ok: true, again: true });
    if (socket.data.pings.length >= 10) return ack({ ok: false, error: 'That’s a lot of pings. Try again in a few minutes.' });
    socket.data.pings.push({ key, at: now });
    const slug = Accounts.slugOf(me.key);
    for (const sk of socketsOf(key)) sk.emit('pinged', { name: me.name, slug });
    sendPush(key, { title: `${me.name} is up for a game`, body: 'Tap to sit down at their table.', tag: 'lc-ping-' + slug, url: '/t/' + encodeURIComponent(slug) + '?src=push' }).catch(() => {});
    track('ping_sent', { mate_online: socketsOf(key).length > 0 });
    ack({ ok: true });
  });

  // A share button was used. Counted here rather than in the browser, so it's tied to the sharer and the table.
  // invite_created: the first time this person shares this table (or, for a personal link, the first time on this visit).
  on('shared', ({ method, from, link }, ack) => {
    if (!socket.data.token || !['whatsapp', 'copy', 'qr', 'share_sheet'].includes(method)) return ack({ ok: false });
    const now = Date.now();
    socket.data.shares = (socket.data.shares || []).filter((x) => now - x < 60_000);
    if (socket.data.shares.length >= 20) return ack({ ok: false });
    socket.data.shares.push(now);
    const c = ctx(), type = link === 'personal' ? 'personal' : 'table';
    const props = { method, from: ['home', 'sheet', 'lobby', 'powers_nudge', 'seat_round_over', 'seat_waiting', 'seat_game'].includes(from) ? from : 'other', link_type: type };
    track('invite_shared', props);
    const who = socket.data.account ? socket.data.account.key : socket.data.token;
    let first = false;
    if (type === 'table' && c) { c.t.sharedBy = c.t.sharedBy || new Set(); first = !c.t.sharedBy.has(who); c.t.sharedBy.add(who); }
    else if (type === 'personal') { first = !socket.data.sharedPersonal; socket.data.sharedPersonal = true; }
    if (first) track('invite_created', props);
    ack({ ok: true });
  });

  // a dead link's page: which way on the person chose. Rounds in the next 30 minutes carry it (after_recovery).
  on('recovery', ({ choice, code, reason }, ack) => {
    if (!RECOVERY_CHOICES.includes(choice)) return ack({ ok: false });
    socket.data.recovery = { choice, at: Date.now() };
    track('invite_recovery_chosen', { choice, table_code: validCode(String(code || '').toUpperCase()) ? String(code).toUpperCase() : null, closed_reason: ['idle', 'ended', 'empty'].includes(reason) ? reason : null });
    ack({ ok: true });
  });

  // look at a table without sitting down (the join-by-code preview and the invite card on home)
  on('peek', async ({ code }, ack) => {
    code = String(code || '').toUpperCase();
    const t = validCode(code) ? await freshTable(code) : null;
    if (!t) return ack({ ok: true, exists: false, code, closed: await closedInfo(code) });
    ack({ ok: true, exists: true, seated: !!findSeat(t), info: peek(t) });
  });

  // stop getting updates from the current table but keep the seat
  on('away', ({ why }, ack) => {
    const c = ctx();
    if (c && why === 'break' && c.s.status === 'playing' && c.s.order.includes(c.me)) track('break_taken', { cards_left: c.s.hands[c.me] ? c.s.hands[c.me].length : 0 });
    detach(socket); ack({ ok: true });
  });

  on('create', async ({ from, hadInvite }, ack) => {
    if (!socket.data.token) return ack({ ok: false, error: 'Not ready yet. Try again.' });
    if (!needAccount(ack) || !needConfirmed(ack)) return;
    const homeOpen = homes.get(socket.data.account.key), back = homeOpen && tables.get(homeOpen);
    if (!(back && [...back.players.values()].some((p) => p.account === socket.data.account.key)) && !(await needEmail(ack, 'own_table'))) return;
    if (tables.size >= MAX_TABLES) return ack({ ok: false, error: 'The server is full right now. Try again later.' });
    const akey = socket.data.account.key;
    // you have one table: if it's still open, go back to it (sitting down again if you'd left)
    const homeCode = homes.get(akey), home = homeCode && tables.get(homeCode);
    if (home) {
      let seat = findSeat(home);
      if (!seat) {
        if (home.players.size >= MAX_PLAYERS) return ack({ ok: false, error: 'Your table is full (10 players).' });
        seat = { id: rid(6), token: socket.data.token, account: akey, name: socket.data.account.name, joined: Date.now(), sockets: new Set() };
        home.players.set(seat.id, seat);
        io.to(home.code).emit('presence', { code: home.code, type: 'joined', id: seat.id, name: seat.name, status: home.s.status });
      }
      const old = ctx(); if (old && old.t.code !== home.code && old.s.status === 'lobby') removePlayer(old.t, old.me);
      attach(socket, home, seat);
      return ack({ ok: true, code: home.code, again: true });
    }
    const old = ctx(); if (old && old.s.status === 'lobby') removePlayer(old.t, old.me);
    const id = rid(6);
    const t = newTable(id);
    setHome(t, akey, socket.data.account.name);
    const p = { id, token: socket.data.token, account: akey, name: socket.data.account.name, joined: Date.now(), sockets: new Set() };
    t.players.set(id, p);
    attach(socket, t, p);
    const pinged = await pingFriends(t, socket.data.account).catch((e) => { console.error('ping friends', e.message); return []; });
    ack({ ok: true, code: t.code, pinged });
    track('table_created', { from: ['home', 'join_sheet', 'closed_page', 'start_confirm'].includes(from) ? from : 'home', had_pending_invite: !!hadInvite });
    alertAdmins('open', t, p.name).catch(() => {});
  });

  on('join', async ({ code, via, watch }, ack) => {
    const joinVia = ['link', 'code', 'invite_card', 'rejoin', 'friends', 'ping'].includes(via) ? via : 'link';
    if (!socket.data.token) return ack({ ok: false, error: 'Not ready yet. Try again.' });
    if (!needAccount(ack)) return;
    code = String(code || '').toUpperCase();
    const t = validCode(code) ? await freshTable(code) : null;
    if (!t) return ack({ ok: false, error: `No table with code ${code}. It may have ended. Ask for a new link.` });
    const mine = findSeat(t);
    if (mine) { adoptSeat(t, mine); attach(socket, t, mine); track('table_joined', { via: 'rejoin', as: t.s.order.includes(mine.id) || t.s.status === 'lobby' ? 'player' : 'watcher', table_status: t.s.status }); return ack({ ok: true, code }); }
    if (!needConfirmed(ack) || !(await needEmail(ack, 'join'))) return;
    if (t.players.size >= MAX_PLAYERS) return ack({ ok: false, error: 'That table is full (10 players).' });
    const akey = socket.data.account.key;
    if (t.s.settings && t.s.settings.approve && !(t.allowed && t.allowed.has(akey))) {
      t.requests = t.requests || new Map();
      const req = t.requests.get(akey) || { name: socket.data.account.name, sockets: new Set(), at: Date.now() };
      req.sockets.add(socket.id); t.requests.set(akey, req);
      socket.data.asked = code;
      const host = t.players.get(t.s.host);
      if (host) for (const sid of host.sockets) io.to(sid).emit('joinRequest', { code, name: req.name });
      broadcast(t, false);
      track('join_requested', { table_code: code });
      return ack({ ok: false, waiting: true, code, host: host ? host.name : 'the host' });
    }
    if (t.allowed) t.allowed.delete(akey);
    if (t.requests) t.requests.delete(akey);
    // leaving a lobby elsewhere frees that seat; a seat in a running game is kept so you can go back
    const old = ctx(); if (old && old.t.code !== code && old.s.status === 'lobby') removePlayer(old.t, old.me);
    const id = rid(6);
    const p = { id, token: socket.data.token, account: socket.data.account.key, name: socket.data.account.name, joined: Date.now(), sockets: new Set(), ...(watch ? { watchOnly: true } : {}) };
    t.players.set(id, p);
    attach(socket, t, p);
    io.to(code).emit('presence', { code, type: 'joined', id, name: p.name, status: t.s.status, watching: !!watch });
    track('table_joined', { via: joinVia, as: t.s.status === 'playing' ? 'watcher' : 'player', table_status: t.s.status, ...inviteProps(socket.data, code) });
    if (t.pn && t.quick && t.quick.hold && !t.quick.startAt && t.s.status === 'lobby') { if (t.heldSeat) t.heldSeat.came = true; setTimeout(() => quickFill(t), 1200); } // the friend made it: count down and deal
    ack({ ok: true, code });
  });

  // Play now: sit at a table that is still filling, or start one. Seats left empty after QUICK_WAIT_MS go to computer players.
  on('playNow', async (_, ack) => {
    if (!socket.data.token) return ack({ ok: false, error: 'Not ready yet. Try again.' });
    if (!needAccount(ack) || !needConfirmed(ack)) return;
    const akey = socket.data.account.key;
    const old = ctx();
    if (old && old.t.pn && old.s.status === 'lobby') return ack({ ok: true, code: old.t.code });
    if (!(await needEmail(ack, 'play_now'))) return;
    if (old && old.s.status === 'lobby') removePlayer(old.t, old.me);
    let t = [...tables.values()].find((x) => x.pn && x.quick && !x.quick.startAt && x.s.status === 'lobby' && humans(x).length < QUICK_SEATS && !humans(x).some((p) => p.account === akey));
    const id = rid(6);
    if (t) {
      if (t.players.size >= QUICK_SEATS) dropBot(t, [...t.players.values()].filter((p) => p.bot).sort((a, b) => b.joined - a.joined)[0]);
    } else {
      if (tables.size >= MAX_TABLES) return ack({ ok: false, error: 'The server is full right now. Try again later.' });
      t = newTable(id); t.pn = true; t.botMode = true; t.s.settings.fill = true;
      planFill(t, QUICK_WAIT_MS);
    }
    const p = { id, token: socket.data.token, account: akey, name: socket.data.account.name, joined: Date.now(), sockets: new Set() };
    t.players.set(id, p);
    if (!t.players.has(t.s.host) || t.players.get(t.s.host).bot) t.s.host = id;
    loadForm(akey);
    attach(socket, t, p);
    io.to(t.code).emit('presence', { code: t.code, type: 'joined', id, name: p.name, status: t.s.status });
    track('play_now_tapped', { found_people: humans(t).length - 1 });
    if (humans(t).length >= QUICK_SEATS) quickFill(t);
    ack({ ok: true, code: t.code });
  });
  // your own table, nobody came: fill the empty seats with players online and deal
  on('fillSeats', (_, ack) => {
    const c = ctx(); if (!c) return ack({ ok: false });
    if (!hostOnly(c, ack)) return;
    if (c.s.status !== 'lobby' || c.t.quick) return ack({ ok: false });
    if (humans(c.t).length >= QUICK_SEATS) return ack({ ok: false, error: 'You have enough players. Deal the cards.' });
    c.t.botMode = true; c.s.settings.fill = true;
    for (const p of humans(c.t)) loadForm(p.account);
    planFill(c.t, 6000);
    track('fill_seats_tapped', { people: humans(c.t).length });
    broadcast(c.t);
    ack({ ok: true });
  });

  on('admit', ({ key, allow }, ack) => {
    const c = ctx(); if (!c) return ack({ ok: false });
    if (!hostOnly(c, ack)) return;
    const req = c.t.requests && c.t.requests.get(key);
    if (!req) return ack({ ok: false, error: 'They stopped waiting.' });
    c.t.requests.delete(key);
    if (allow) { c.t.allowed = c.t.allowed || new Set(); c.t.allowed.add(key); }
    for (const sid of req.sockets) io.to(sid).emit(allow ? 'admitted' : 'declined', { code: c.t.code, host: c.p.name });
    if (!ADMINS.has(key)) Analytics.capture(key, 'join_answered', { answer: allow ? 'admitted' : 'declined', seconds_waiting: Math.round((Date.now() - (req.at || Date.now())) / 1000), table_code: c.t.code, app_version: BUILD });
    broadcast(c.t, false);
    ack({ ok: true });
  });
  on('cancelJoin', ({ code }, ack) => {
    const t = tables.get(String(code || '').toUpperCase());
    const key = socket.data.account && socket.data.account.key;
    if (t && t.requests && key && t.requests.delete(key)) broadcast(t, false);
    socket.data.asked = null;
    ack({ ok: true });
  });
  // ---------- admin: every table, usage numbers, and silent watching ----------
  on('practiceStat', (_, ack) => {
    const now = Date.now();
    if (now - (socket.data.lastPractice || 0) > 15000) { socket.data.lastPractice = now; Accounts.bumpStat('practice').catch(() => {}); }
    ack({ ok: true });
  });
  on('adminOverview', async (_, ack) => {
    if (!isAdmin(socket)) return ack({ ok: false, error: 'Not allowed.' });
    const now = Date.now(), online = new Set();
    for (const sock of io.sockets.sockets.values()) if (sock.connected && sock.data.account) online.add(sock.data.account.key);
    let atTables = 0, watching = 0, waiting = 0;
    const order = { playing: 0, over: 1, lobby: 2 };
    const list = [...tables.values()].map((t) => {
      const s = t.s, seated = new Set(s.order || []);
      const players = [...t.players.values()].sort((a, b) => a.joined - b.joined).map((p) => {
        const on = isOnline(p), watch = s.status === 'playing' && !seated.has(p.id);
        if (on && !p.bot) atTables++; if (watch) watching++;
        return { name: p.bot ? p.name + ' · computer' : p.name, online: on, cards: (s.hands[p.id] || []).length, turn: s.status === 'playing' && s.order[s.turn] === p.id, host: p.id === s.host, watching: watch };
      });
      const req = t.requests ? t.requests.size : 0; waiting += req;
      const lg = (s.log || []).slice(-1)[0];
      return {
        code: t.code, status: s.status, round: s.round || 0, host: (t.players.get(s.host) || {}).name || '', players,
        turnFor: s.status === 'playing' ? now - (s.turnAt || now) : 0, pending: s.pending || 0, deck: (s.deck || []).length,
        openFor: now - (t.created || now), idleFor: now - (t.lastActive || now), requests: req, approve: !!(s.settings && s.settings.approve),
        winner: s.status === 'over' ? (t.players.get(s.winner) || {}).name || '' : '', last: lg ? plainLog(t) : '', observers: t.observers ? t.observers.size : 0,
      };
    }).filter((x) => x.players.length).sort((a, b) => (order[a.status] - order[b.status]) || a.idleFor - b.idleFor);
    const st = await Accounts.stats().catch(() => null);
    const top = await Accounts.leaderboard('all', 5, 'week').catch(() => []);
    ack({
      ok: true, now, tables: list,
      live: { playing: list.filter((x) => x.status === 'playing').length, lobby: list.filter((x) => x.status === 'lobby').length, over: list.filter((x) => x.status === 'over').length, online: online.size, atTables, watching, waiting },
      stats: st, top: top.map((x) => ({ name: x.name, wins: x.wins })), alerts: await adminPref(socket.data.account.key),
      chat: await Accounts.chatLog(80).catch(() => []),
      fbTodo: await Accounts.fbTodo().catch(() => 0),
      server: { uptime: Math.round(process.uptime()), mem: process.memoryUsage().rss, build: BUILD, saved: !!kv, accounts: Accounts.persistent(), sockets: io.engine.clientsCount },
    });
  });
  on('adminNewPlayers', async ({ days } = {}, ack) => {
    if (!isAdmin(socket)) return ack({ ok: false, error: 'Not allowed.' });
    const d = [7, 14, 30].includes(Number(days)) ? Number(days) : 7;
    try {
      const list = await Accounts.newPlayers(d);
      ack({ ok: true, days: d, now: Date.now(), list: list.filter((x) => !ADMINS.has(Accounts.keyOf(x.name))) });
    } catch (e) { console.error('adminNewPlayers:', e.message); ack({ ok: false, error: 'Couldn’t load new players. Try again.' }); }
  });
  // friends brought who finished a game but never counted (the old "friend needs an email" rule): list, then count
  on('adminFriendBackfill', async ({ apply } = {}, ack) => {
    if (!isAdmin(socket)) return ack({ ok: false, error: 'Not allowed.' });
    try {
      const list = await Accounts.stuckFriends(), counted = [];
      if (apply) {
        for (const x of list) { refDone.delete(x.friend); const res = await creditOne(x.friend, true); if (res) counted.push({ friend: x.friend, inviter: res.ref, n: res.n, level: res.level ? res.level.id : null }); }
        console.log('friend backfill:', JSON.stringify(counted));
      }
      ack({ ok: true, list: apply ? await Accounts.stuckFriends() : list, counted });
    } catch (e) { console.error('adminFriendBackfill:', e.message); ack({ ok: false, error: 'Backfill failed. Try again.' }); }
  });
  on('adminTesters', async (_, ack) => {
    if (!isAdmin(socket)) return ack({ ok: false, error: 'Not allowed.' });
    try { const list = await Accounts.testers(); list.forEach((x) => TESTERS.add(x.key)); ack({ ok: true, list }); } catch (e) { ack({ ok: false, error: 'Couldn’t load test players.' }); }
  });
  on('adminMakeTester', async ({ friends, noEmail } = {}, ack) => {
    if (!isAdmin(socket)) return ack({ ok: false, error: 'Not allowed.' });
    const r = await Accounts.makeTester({ friends, noEmail: !!noEmail }).catch(() => ({ ok: false, error: 'Couldn’t make one. Try again.' }));
    if (r.ok) TESTERS.add(r.key);
    ack(r);
  });
  on('adminDropTester', async ({ key } = {}, ack) => {
    if (!isAdmin(socket)) return ack({ ok: false, error: 'Not allowed.' });
    const r = await Accounts.dropTester(key).catch(() => ({ ok: false, error: 'Couldn’t remove it. Try again.' }));
    if (r.ok) { TESTERS.delete(String(key)); perks.delete(String(key)); }
    ack(r);
  });
  on('adminWatch', async ({ code }, ack) => {
    if (!isAdmin(socket)) return ack({ ok: false, error: 'Not allowed.' });
    const t = tables.get(String(code || '').toUpperCase());
    if (!t) return ack({ ok: false, error: 'That table has closed.' });
    unobserve();
    t.observers = t.observers || new Set(); t.observers.add(socket.id);
    socket.data.observing = t.code;
    ack({ ok: true, code: t.code, view: Object.assign(viewFor(t, null), { admin: true }), chat: (t.chat || []).slice(-60) });
  });
  on('adminUnwatch', (_, ack) => { unobserve(); ack({ ok: true }); });
  on('adminPref', async ({ alerts }, ack) => {
    if (!isAdmin(socket)) return ack({ ok: false, error: 'Not allowed.' });
    if (ALERT_KINDS.includes(alerts)) await Accounts.setMeta('adminpref:' + socket.data.account.key, alerts);
    ack({ ok: true, alerts: await adminPref(socket.data.account.key) });
  });
  function unobserve() {
    const t = socket.data.observing && tables.get(socket.data.observing);
    if (t && t.observers) t.observers.delete(socket.id);
    socket.data.observing = null;
  }

  on('vapid', (_, ack) => ack({ ok: !!vapidPublic, key: vapidPublic }));
  on('pushSub', async ({ sub, fresh, from }, ack) => {
    if (!socket.data.account) return ack({ ok: false });
    const ok = await Accounts.savePush(socket.data.account.key, sub).catch(() => false);
    if (ok && fresh) track('alerts_enabled', { asked_from: ['menu', 'round_over', 'admin', 'home'].includes(from) ? from : 'menu' });
    ack({ ok });
  });

  on('leave', (_, ack) => {
    const c = ctx();
    if (c) {
      const when = c.s.status === 'lobby' ? 'lobby' : c.s.status === 'playing' && c.s.order.includes(c.me) ? 'mid_round' : 'between_rounds';
      track('player_left', { when, was_host: c.isHost, cards_left: c.s.hands && c.s.hands[c.me] ? c.s.hands[c.me].length : 0 });
      removePlayer(c.t, c.me);
    }
    ack({ ok: true });
  });

  on('leaderboard', async ({ game, period, limit }, ack) => {
    const g = Accounts.GAMES[game] ? game : 'all';
    const per = period === 'week' ? 'week' : 'all';
    const mineKey = socket.data.account && socket.data.account.key;
    const rows = await Accounts.leaderboard(g, Math.min(Math.max(Number(limit) || 50, 1), 50), per, mineKey);
    // who has the app open right now (signed in, connected)
    const on = new Set();
    for (const sock of io.sockets.sockets.values()) if (sock.connected && sock.data.account) on.add(sock.data.account.key);
    const pub = (x) => x && ({ rank: x.rank, name: x.name, av: Accounts.avOf(x.key), wins: x.wins, played: x.played, last: x.last, me: x.key === mineKey, online: on.has(x.key) });
    ack({ ok: true, game: g, period: per, games: Accounts.GAMES, persistent: Accounts.persistent(), rows: rows.map(pub), mine: pub(rows.mine), online: on.size });
  });

  // a gentle "your turn to deal" poke at the host, at most every 15 seconds
  on('nudge', (_, ack) => {
    const c = ctx(); if (!c || c.isHost) return ack({ ok: false });
    const now = Date.now();
    if (now - (socket.data.lastNudge || 0) < 15_000) return ack({ ok: false, error: 'You just nudged. Give them a moment.' });
    socket.data.lastNudge = now;
    const host = c.t.players.get(c.s.host);
    if (host) for (const sid of host.sockets) io.to(sid).emit('nudged', { code: c.t.code, by: c.me });
    ack({ ok: true });
  });

  // ----- host-only controls -----
  on('setting', ({ key }, ack) => {
    const c = ctx(); if (!c || !['stack', 'drawUntil', 'approve', 'powers', 'fill'].includes(key)) return ack({ ok: false });
    if (!hostOnly(c, ack)) return;
    if (key === 'approve') return ack({ ok: act(c.t, (s) => { s.settings.approve = !s.settings.approve; }) });
    if (key === 'fill') {
      if (c.t.pn) return ack({ ok: false, error: 'Play now tables always fill empty seats.' });
      const ok = act(c.t, (s) => { s.settings.fill = !s.settings.fill; });
      if (!ok) return ack({ ok });
      const on = !!c.s.settings.fill, t = c.t;
      if (on) { t.botMode = true; for (const p of humans(t)) loadForm(p.account); }
      else if (t.s.status !== 'playing') { // lobby or between rounds: they go now (mid-round: at the end of it)
        if (t.quick) { (t.fillTimers || []).forEach(clearTimeout); clearTimeout(t.fillTimer); t.quick = null; }
        for (const b of [...t.players.values()].filter((p) => p.bot)) dropBot(t, b);
        t.botMode = false; broadcast(t);
      }
      track('fill_setting', { on, status: t.s.status, people: humans(t).length });
      return ack({ ok });
    }
    if (key === 'powers') { const ok = act(c.t, (s) => { if (s.status === 'playing') return false; s.settings.powers = s.settings.powers === false; }); if (ok) track('powers_setting', { on: c.s.settings.powers !== false }); return ack({ ok }); }
    ack({ ok: act(c.t, (s) => { if (s.status !== 'lobby') return false; s.settings[key] = !s.settings[key]; }) });
  });
  on('start', (_, ack) => {
    const c = ctx(); if (!c) return ack({ ok: false });
    if (!hostOnly(c, ack)) return;
    if (c.t.quick) { (c.t.fillTimers || []).forEach(clearTimeout); clearTimeout(c.t.fillTimer); c.t.quick = null; }
    if (fillOn(c.t) || hasBots(c.t)) settleBots(c.t);
    const seated = seatedOrder(c.t);
    if (seated.length < 2) return ack({ ok: false, error: 'You need at least 2 players.' });
    const ok = act(c.t, (s) => { if (s.status === 'playing') return false; E.dealRound(s, seated, powersFor(c.t, seated)); s.turnAt += dealWait(s); });
    if (ok) Accounts.bumpStat('deals').catch(() => {});
    ack({ ok });
    if (ok && c.s.round === 1) alertAdmins('start', c.t).catch(() => {});
  });
  // Play now, finding players: hold a seat for the friend you just sent the table to
  on('holdSeat', (_, ack) => {
    const c = ctx(); if (!c || !c.t.pn) return ack({ ok: false });
    const ok = holdSeat(c.t, c.me);
    if (ok) track('seat_held', { seconds: Math.round(QUICK_HOLD_MS / 1000) });
    ack({ ok, hold: c.t.quick ? c.t.quick.hold : 0 });
  });
  on('startNow', (_, ack) => {
    const c = ctx(); if (!c || !c.t.pn || !c.t.quick || c.t.quick.startAt || c.s.status !== 'lobby') return ack({ ok: false });
    track('start_now_tapped', { held: !!c.t.quick.hold, waited: Math.round((Date.now() - c.t.quick.at) / 1000) });
    quickFill(c.t);
    ack({ ok: true });
  });
  on('ready', ({ on: want }, ack) => {
    const c = ctx(); if (!c) return ack({ ok: false });
    if (c.s.status !== 'over') return ack({ ok: false, error: 'The round is still going.' });
    c.t.ready = c.t.ready || new Set();
    if (want === false) c.t.ready.delete(c.me); else c.t.ready.add(c.me);
    if (want !== false) track('ready_tapped', { ready: c.t.ready.size, seated: seatedOrder(c.t).length });
    broadcast(c.t, false);
    ack({ ok: true });
  });
  // the host can close the table at any time (anyone can when the host has gone offline):
  // everyone sees the standings and goes home
  on('endGame', (_, ack) => {
    const c = ctx(); if (!c) return ack({ ok: false });
    const t = c.t;
    if (!c.isHost && isOnline(t.players.get(t.s.host))) return ack({ ok: false, error: 'Only the host can end the game.' });
    closeTable(t, 'ended', c.p.name);
    ack({ ok: true });
  });
  // anyone at the table can reset the idle countdown
  on('keepOpen', (_, ack) => {
    const c = ctx(); if (!c) return ack({ ok: false });
    track('table_kept_open', { seconds_left: c.t.warnedFor ? Math.max(0, Math.round((c.t.warnedFor - Date.now()) / 1000)) : null });
    c.t.lastActive = Date.now(); c.t.emptySince = null; c.t.warnedFor = null;
    io.to(c.t.code).emit('idleWarn', { code: c.t.code, closesAt: null, by: c.p.name });
    ack({ ok: true });
  });
  on('makeHost', ({ id }, ack) => {
    const c = ctx(); if (!c || typeof id !== 'string' || !c.t.players.has(id) || id === c.me) return ack({ ok: false });
    if (!hostOnly(c, ack)) return;
    ack({ ok: act(c.t, (s) => { s.host = id; E.pushLog(s, E.T(id) + ' is now the host'); }) });
  });
  // anyone can take over when the host has gone offline, so a table never gets stuck
  on('claimHost', (_, ack) => {
    const c = ctx(); if (!c) return ack({ ok: false });
    if (c.isHost) return ack({ ok: true });
    if (isOnline(c.t.players.get(c.s.host))) return ack({ ok: false, error: 'The host is still here.' });
    ack({ ok: act(c.t, (s) => { s.host = c.me; E.pushLog(s, E.T(c.me) + ' took over as host'); }) });
  });
  // the host can remove anyone; others can only remove players who are offline
  on('remove', ({ id }, ack) => {
    const c = ctx(); if (!c || typeof id !== 'string' || id === c.me || !c.t.players.has(id)) return ack({ ok: false });
    if (!c.isHost && isOnline(c.t.players.get(id))) return ack({ ok: false, error: 'Only the host can remove someone who is still online.' });
    removePlayer(c.t, id); ack({ ok: true });
  });

  // ----- moves -----
  on('play', ({ i, color, called }, ack) => {
    const c = ctx(); if (!c || !Number.isInteger(i)) return ack({ ok: false });
    const ok = act(c.t, (s) => E.applyPlay(s, c.me, i, color, !!called));
    if (ok) { roundStat(c.t, 'plays'); if (called) roundStat(c.t, 'calls'); } else track('action_refused', { action: 'play', error: c.s.status !== 'playing' ? 'round_not_running' : c.s.order[c.s.turn] !== c.me ? 'not_your_turn' : 'card_not_allowed' });
    ack({ ok, error: ok ? null : 'That card can’t be played right now.' });
    if (ok && c.s.status === 'over' && c.s.winner === c.me) recordRound(c.t, 'lastcard');
  });
  on('power', ({ kind, i }, ack) => {
    const c = ctx(); if (!c || !E.POWERS[kind] || (kind === 'swap' && !Number.isInteger(i))) return ack({ ok: false });
    const ok = act(c.t, (s) => E.applyPower(s, c.me, kind, i));
    if (ok) { roundStat(c.t, 'powers'); track('power_used', { power: kind }); }
    else track('action_refused', { action: 'power', power: kind, error: c.s.status !== 'playing' ? 'round_not_running' : c.s.order[c.s.turn] !== c.me ? 'not_your_turn' : c.s.settings && c.s.settings.powers === false ? 'powers_off' : !(c.s.powers && c.s.powers[c.me]) ? 'no_power' : c.s.powers[c.me].left < 1 ? 'used_up' : 'not_now' });
    ack({ ok, error: ok ? null : 'You can’t use that power right now.' });
  });
  on('draw', (_, ack) => {
    const c = ctx(); const ok = !!c && act(c.t, (s) => E.applyDraw(s, c.me));
    if (ok) roundStat(c.t, 'draws'); else if (c) track('action_refused', { action: 'draw', error: c.s.order[c.s.turn] !== c.me ? 'not_your_turn' : 'already_drew' });
    ack({ ok });
  });
  on('seenMissed', (_, ack) => { const c = ctx(); if (c && c.p.missed) { c.p.missed = null; broadcast(c.t, false); } ack({ ok: true }); });
  on('pass', (_, ack) => { const c = ctx(); ack({ ok: !!c && act(c.t, (s) => E.applyPass(s, c.me)) }); });
  on('lateCall', (_, ack) => { const c = ctx(); const ok = !!c && act(c.t, (s) => E.applyLateCall(s, c.me, s.unsafeV)); if (ok) roundStat(c.t, 'calls'); ack({ ok }); });
  on('catch', (_, ack) => {
    const c = ctx(); if (!c) return ack({ ok: false });
    const ok = act(c.t, (s) => s.order.includes(c.me) && s.unsafe && s.unsafe !== c.me && E.applyCatch(s, c.me, s.unsafe, s.unsafeV));
    if (ok) roundStat(c.t, 'catches');
    ack({ ok });
  });
  on('skip', (_, ack) => {
    const c = ctx(); if (!c) return ack({ ok: false });
    const ok = act(c.t, (s) => {
      const cur = s.order[s.turn];
      if (s.status !== 'playing' || cur === c.me || !s.order.includes(c.me) || Date.now() - (s.turnAt || 0) < IDLE_SKIP_MS) return false;
      return E.applySkipIdle(s, cur);
    });
    if (ok) roundStat(c.t, 'idle_skips');
    ack({ ok });
  });

  // ----- talk -----
  on('react', ({ e }, ack) => {
    const c = ctx(); if (!c || !REACTIONS.includes(e)) return ack({ ok: false });
    io.to(c.t.code).emit('react', { e, by: c.me, code: c.t.code }); track('reaction_sent', { emoji: e }); ack({ ok: true });
  });
  on('chat', ({ text, quick }, ack) => {
    const c = ctx(); if (!c) return ack({ ok: false });
    const msg = cleanText(text);
    if (!msg) return ack({ ok: false });
    const now = Date.now();
    if (now - socket.data.lastChat < 350) return ack({ ok: false, error: 'You’re typing too fast.' });
    socket.data.lastChat = now;
    const m = { id: rid(5), by: c.me, name: c.p.name, text: msg, at: now };
    c.t.chat = (c.t.chat || []).concat(m).slice(-CHAT_KEEP);
    c.t.lastActive = now;
    io.to(c.t.code).emit('chat', { ...m, code: c.t.code });
    if (c.t.observers) for (const sid of c.t.observers) io.to(sid).emit('chat', { ...m, code: c.t.code });
    Accounts.logChat({ ...m, code: c.t.code }).catch(() => {});
    track('chat_sent', { quick_reply: !!quick, between_rounds: c.s.status !== 'playing' });
    markDirty(c.t);
    ack({ ok: true });
  });

  socket.on('disconnect', () => {
    const ob = socket.data.observing && tables.get(socket.data.observing);
    if (ob && ob.observers) ob.observers.delete(socket.id);
    const at = socket.data.asked && tables.get(socket.data.asked);
    if (at && at.requests) for (const [k, r] of at.requests) { r.sockets.delete(socket.id); if (!r.sockets.size) { at.requests.delete(k); broadcast(at, false); } }
    const c = ctx();
    if (c) { c.p.sockets.delete(socket.id); wentOffline(c.p); broadcast(c.t, false); }
  });
});

// ---------- admin alerts ----------
// Each admin picks when to hear about new games: 'start' (a table deals its first round, the default),
// 'open' (someone opens a table) or 'off'. With the app open they get a pop-up; otherwise a phone alert.
const ALERT_KINDS = ['start', 'open', 'off'];
async function adminPref(key) { const v = await Accounts.meta('adminpref:' + key).catch(() => null); return ALERT_KINDS.includes(v) ? v : 'start'; }
function socketsOf(key) { return [...io.sockets.sockets.values()].filter((s) => s.connected && s.data.account && s.data.account.key === key); }
async function alertAdmins(kind, t, by) {
  if (!ADMINS.size) return;
  const names = [...t.players.values()].map((p) => p.name);
  const text = kind === 'open' ? `${by} opened table ${t.code}`
    : `Game started at ${t.code}: ${names.length <= 3 ? names.join(', ') : names.slice(0, 2).join(', ') + ' and ' + (names.length - 2) + ' more'}`;
  for (const key of ADMINS) {
    if ([...t.players.values()].some((p) => p.account === key)) continue; // their own table
    if ((await adminPref(key)) !== kind) continue;
    const socks = socketsOf(key);
    if (socks.length) for (const s of socks) s.emit('adminAlert', { code: t.code, kind, text });
    else sendPush(key, { title: kind === 'open' ? 'New table' : 'New game', body: text, tag: 'lc-admin-' + t.code, url: '/#admin' });
  }
}

// ---------- feedback ----------
function deviceOf(socket) {
  const ua = String((socket.handshake && socket.handshake.headers['user-agent']) || '');
  const os = /iPhone|iPad|iPod/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'Unknown';
  const br = /Edg\//.test(ua) ? 'Edge' : /CriOS|Chrome\//.test(ua) ? 'Chrome' : /FxiOS|Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'browser';
  return os + ', ' + br;
}
const fbUser = (t) => ({ id: t.id, kind: t.kind, status: t.status, at: t.at, updated: t.updated, code: t.code, msgs: t.msgs, unread: !!t.unread });
const fbAdmin = (t) => ({ ...fbUser(t), name: t.name, device: t.device, adminUnread: !!t.adminUnread, open: !!(t.code && tables.has(t.code)) });
// the admin hears about new feedback (and replies to it) right away: a pop-up if the app is open, else a phone alert
function alertAdminsFeedback(t, reply) {
  const text = t.msgs[t.msgs.length - 1].text;
  const head = reply ? `${t.name} replied` : t.kind === 'pin' ? `${t.name} forgot their PIN` : `${t.name} sent ${t.kind === 'idea' ? 'an idea' : t.kind === 'problem' ? 'a problem' : 'a message'}`;
  for (const key of ADMINS) {
    const socks = socketsOf(key);
    if (socks.length) for (const s of socks) s.emit('adminFeedback', { id: t.id, kind: t.kind, head, text });
    else sendPush(key, { title: head, body: text.slice(0, 140), tag: 'lc-fb-' + t.id, url: '/#admin' });
  }
}
// the player hears about a reply or a status change the same way
function tellPlayerFeedback(t, text) {
  if (!t.key) return;
  const socks = socketsOf(t.key);
  if (socks.length) for (const s of socks) s.emit('fbUpdate', { id: t.id, kind: t.kind, status: t.status, text });
  else sendPush(t.key, { title: text ? 'The admin replied' : 'Your feedback was updated', body: text ? text.slice(0, 140) : 'Status: ' + t.status, tag: 'lc-fbu-' + t.id, url: '/#feedback' });
}

// admins watching a table that closes go back to their dashboard
function tellObservers(t) { if (t.observers) for (const sid of t.observers) io.to(sid).emit('adminEnded', { code: t.code }); }

// Recently closed tables, so an old link can say what happened instead of "not found".
const closedTables = new Map(); // code -> { at, reason, by, rounds, standings }
const CLOSED_KEEP_MS = 24 * 3600_000;

// Close a table for good: everyone at it sees the standings and goes home.
// reason: 'ended' (someone pressed End game) or 'idle' (nobody played for a while)
function closeTable(t, reason, by) {
  const host = t.players.get(t.s.host) || [...t.players.values()][0];
  trackPlayer(t, host, 'table_closed', { reason, rounds: t.s.round || 0, players: t.players.size, minutes_open: Math.round((Date.now() - (t.created || Date.now())) / 60000) });
  const wins = t.s.wins || {};
  const standings = [...t.players.values()].sort((a, b) => (wins[b.id] || 0) - (wins[a.id] || 0) || a.joined - b.joined)
    .map((p) => ({ name: p.name, wins: wins[p.id] || 0 }));
  const msg = { code: t.code, by: by || null, reason, rounds: t.s.round || 0, midRound: t.s.status === 'playing', standings };
  for (const p of t.players.values()) {
    forget(t, p);
    for (const sid of p.sockets) {
      const sock = io.sockets.sockets.get(sid);
      if (sock) { sock.emit('ended', msg); sock.leave(t.code); sock.data.code = null; sock.data.pid = null; }
    }
  }
  tellObservers(t);
  noteClosed(t, reason, by, standings);
  dropHome(t); tables.delete(t.code); markDirty(t);
}

// what an old link can say about a table that has closed
// who was at a table and how many rounds each won, best first (the last person out included)
function standingsOf(t, extra) {
  const wins = t.s.wins || {}, ps = [...t.players.values()];
  if (extra && !ps.includes(extra)) ps.push(extra);
  return ps.sort((a, b) => (wins[b.id] || 0) - (wins[a.id] || 0) || a.joined - b.joined).map((p) => ({ name: p.name, wins: wins[p.id] || 0 }));
}
// The note an old link shows. Kept in memory and in Redis for a day, so a deploy doesn't lose it.
const CLOSED_KEY = (code) => 'lc:closed:' + code;
function noteClosed(t, reason, by, standings) {
  const x = { at: Date.now(), reason, by: by || null, rounds: t.s.round || 0, standings: standings || [] };
  closedTables.set(t.code, x);
  if (kv && kv.isReady) kv.set(CLOSED_KEY(t.code), JSON.stringify(x), { EX: Math.ceil(CLOSED_KEEP_MS / 1000) }).catch((e) => console.error('closed note', e.message));
}
async function closedInfo(code) {
  let x = closedTables.get(code);
  if (!x && kv && kv.isReady) {
    try { const raw = await kv.get(CLOSED_KEY(code)); if (raw) { x = JSON.parse(raw); closedTables.set(code, x); } } catch (e) {}
  }
  if (!x || !x.at || Date.now() - x.at > CLOSED_KEEP_MS) return null;
  x.standings = Array.isArray(x.standings) ? x.standings : [];
  const top = x.standings[0], next = x.standings[1];
  const tie = !!(top && top.wins && next && next.wins === top.wins); // a tie has no winner, whoever opened the table
  return { ago: Date.now() - x.at, reason: x.reason, rounds: x.rounds, winner: top && top.wins && !tie ? top.name : null, tie, players: x.standings.map((p) => p.name) };
}

// ---------- closing stale tables ----------
// A table closes after IDLE_CLOSE_MS with no moves and no chat, or with nobody online.
// IDLE_WARN_MS before that, everyone still there gets a countdown and a "Keep it open" button.
const IDLE_CLOSE_MS = Number(process.env.IDLE_CLOSE_MS || 10 * 60_000);
const IDLE_WARN_MS = Math.min(2 * 60_000, Math.round(IDLE_CLOSE_MS / 5));
function idleDeadline(t) {
  const anyoneHere = humans(t).some((p) => p.sockets.size > 0);
  if (anyoneHere) t.emptySince = null; else if (!t.emptySince) t.emptySince = Date.now();
  return Math.min(t.lastActive + IDLE_CLOSE_MS, t.emptySince ? t.emptySince + IDLE_CLOSE_MS : Infinity);
}
function sweepIdle() {
  const now = Date.now();
  for (const t of [...tables.values()]) {
    const closesAt = idleDeadline(t);
    if (now >= closesAt) { closeTable(t, 'idle'); continue; }
    if (t.botMode) { if (t.quick && t.s.status === 'lobby' && now >= t.quick.fillBy + 4000 && !t.fillTimer) quickFill(t); driveBots(t); }
    const warn = now >= closesAt - IDLE_WARN_MS;
    if (warn && t.warnedFor !== closesAt) {
      t.warnedFor = closesAt; io.to(t.code).emit('idleWarn', { code: t.code, closesAt, now });
      const online = [...t.players.values()].filter(isOnline);
      for (const p of online) trackPlayer(t, p, 'idle_warning_shown', { players_online: online.length });
    }
    else if (!warn && t.warnedFor) { t.warnedFor = null; io.to(t.code).emit('idleWarn', { code: t.code, closesAt: null }); }
  }
  for (const [code, x] of closedTables) if (now - x.at > CLOSED_KEEP_MS) closedTables.delete(code);
}
setInterval(sweepIdle, Number(process.env.IDLE_SWEEP_MS || 5_000)).unref();

// Render sends SIGTERM before replacing this server with a new version: save everything first.
let stopping = false;
async function shutdown(sig) {
  if (stopping) return; stopping = true;
  console.log(sig, 'received, saving tables');
  if (kv && kv.isReady) {
    clearTimeout(flushTimer);
    for (const code of tables.keys()) dirty.add(code);
    try { await flush(); await kv.quit(); } catch (e) { console.error(e.message); }
  }
  await Accounts.close();
  await Analytics.shutdown();
  io.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

const ready = Promise.all([connectStore(), Accounts.init(process.env.STORE_URL || process.env.REDIS_URL)]).then(setupPush).then(() => new Promise((r) => server.listen(PORT, () => { console.log(`Last Card ${BUILD} listening on :${PORT}`); r(); })));
module.exports = { server, io, tables, ready, flush, _broadcast: (t) => broadcast(t), _closedInfo: (code) => closedInfo(code) }; // _broadcast: QA scripts that set up a state by hand
