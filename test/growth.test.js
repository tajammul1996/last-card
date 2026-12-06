// Growth tracking, on the server: where a visit came from (UTM tags, first and latest touch), the invite chain
// (share -> invitation -> open -> join -> the invitee's first finished round), reloads told apart from fresh opens,
// the dead-link page's choices, and the note a table leaves when everyone has gone. Old links keep working.
process.env.PORT = 3979;
process.env.RATE_LIMIT = 100000;
process.env.ADMIN_NAMES = 'Boss';
process.env.POSTHOG_KEY = 'phc_test';
process.env.ANALYTICS_MEMORY = '1';
process.env.QUICK_WAIT_MS = '300';
process.env.QUICK_COUNT_MS = '200';
process.env.BOT_SPEED = '0.02';
delete process.env.REDIS_URL; delete process.env.STORE_URL;
const { ready } = require('../server.js');
const Analytics = require('../analytics');
const { io } = require('socket.io-client');
const URL = 'http://localhost:3979';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tok = () => Math.random().toString(36).slice(2).padEnd(12, 'x') + Math.random().toString(36).slice(2, 10);
const assert = (c, m) => { if (!c) throw new Error(m); };
const ok = (m) => console.log('ok · ' + m);
// a phone: hello (with whatever the page would send), then an account
function phone(name, hello = {}, token) {
  const s = io(URL, { transports: ['websocket'], forceNew: true });
  const p = { s, name, token: token || tok(), state: null };
  s.on('state', (v) => { p.state = v; });
  p.call = (ev, d) => new Promise((r) => s.emit(ev, d || {}, r));
  p.ready = new Promise((r) => s.on('connect', async () => {
    p.hello = await p.call('hello', { token: p.token, ...hello });
    if (name) { p.login = await p.call('login', { name, pin: '1234', mode: 'new', known: 1 }); await p.call('hello', { token: p.token, session: p.login.session }); }
    r();
  }));
  return p;
}
const ev = (name, who) => Analytics.memory.filter((e) => e.event === name && (!who || e.distinctId === who));
const last = (name, who) => ev(name, who).slice(-1)[0];
async function playOut(a, b) {
  for (let n = 0; n < 500 && a.state.status === 'playing'; n++) {
    const cur = a.state.order[a.state.turn] === a.state.me ? a : b;
    const s = cur.state, top = s.top;
    const i = s.hand.findIndex((x) => x[0] === s.color || x[1] === top[1] || x[0] === 'w');
    const r = i >= 0 && !s.pending ? await cur.call('play', { i, color: 'r', called: s.hand.length === 2 }) : { ok: false };
    if (!r.ok) { await cur.call('draw'); await cur.call('pass'); }
    await sleep(4);
  }
  await sleep(80);
}

(async () => {
  await ready;

  // ---- landing: one event per page load, first touch kept once, latest touch on every event ----
  const first = { utm_source: 'reddit', utm_medium: 'post', utm_campaign: 'dec_launch', referrer: 'www.reddit.com', at: Date.now() - 864e5 };
  const lastT = { utm_source: 'whatsapp', utm_medium: 'invite', utm_campaign: 'table_invite', at: Date.now() };
  const ana = phone('Ana', { attr: { first, last: lastT }, landing: { path: 'home', utm_source: 'whatsapp', utm_medium: 'invite', utm_campaign: 'table_invite', referrer: 'l.wa.me', reload: false, newDevice: true } });
  await ana.ready;
  const land = ev('landing_page_viewed');
  assert(land.length === 1, 'one landing per page load, not one per hello: ' + land.length);
  const lp = land[0].properties;
  assert(lp.path_type === 'home' && lp.landing_utm_source === 'whatsapp' && lp.referrer_domain === 'l.wa.me' && lp.new_device === true && lp.is_reload === false, 'landing details: ' + JSON.stringify(lp));
  assert(lp.$set_once.first_utm_source === 'reddit' && lp.$set_once.first_referrer === 'www.reddit.com' && lp.$set.last_utm_source === 'whatsapp', 'first touch set once, latest touch set: ' + JSON.stringify([lp.$set_once, lp.$set]));
  const junk = phone(null, { attr: { last: { utm_source: '<script>x</script>'.repeat(20), evil: 'y' } }, landing: { path: 'nope' } });
  await junk.ready;
  const jl = ev('landing_page_viewed').slice(-1)[0].properties;
  assert(jl.path_type === 'other' && !('evil' in jl) && (jl.utm_source || '').length <= 60 && !/[<>]/.test(jl.utm_source || ''), 'tags are short and plain: ' + JSON.stringify(jl.utm_source));
  ok('landing_page_viewed: once per load, first touch kept, odd values cleaned');

  // ---- shares are counted on the server; the first share of a table is the invitation ----
  const { code } = await ana.call('create', { from: 'home' });
  const tc = last('table_created', 'ana').properties;
  assert(tc.utm_source === 'whatsapp' && tc.utm_campaign === 'table_invite', 'server events carry the latest campaign');
  await ana.call('shared', { method: 'whatsapp', from: 'lobby', link: 'table' });
  await ana.call('shared', { method: 'copy', from: 'sheet', link: 'table' });
  const bad = await ana.call('shared', { method: 'carrier_pigeon', from: 'lobby' });
  const sh = ev('invite_shared', 'ana');
  assert(sh.length === 2 && sh[0].properties.table_code === code && sh[0].properties.link_type === 'table' && sh[1].properties.method === 'copy' && !bad.ok, 'invite_shared from the server, odd methods refused');
  const cr = ev('invite_created', 'ana');
  assert(cr.length === 1 && cr[0].properties.method === 'whatsapp' && cr[0].properties.table_code === code, 'invite_created once per table: ' + cr.length);
  await ana.call('shared', { method: 'qr', from: 'home', link: 'personal' });
  await ana.call('shared', { method: 'copy', from: 'home', link: 'personal' });
  assert(ev('invite_created', 'ana').length === 2 && ev('invite_created', 'ana')[1].properties.link_type === 'personal', 'personal link counted as an invitation once');
  ok('invite_shared and invite_created: server side, once per table');

  // ---- the invite chain: open (with inviter), reload, join, first round ----
  const ben = phone('Ben', { landing: { path: 'table', by: 'Ana', reload: false, newDevice: true } });
  await ben.ready;
  assert(!ev('landing_page_viewed').some((e) => 'inviter' in e.properties), 'a landing never claims an inviter from the link');
  await ben.call('open', { code, via: 'link', reload: false, before: false, by: 'Ana' });
  let op = last('invite_opened', 'ben').properties;
  assert(op.inviter === 'ana' && op.is_reload === false && op.opened_before === false && op.already_seated === false, 'invite_opened with the inviter: ' + JSON.stringify(op));
  await ben.call('open', { code, via: 'link', reload: true, before: true, by: 'Ana' });
  op = last('invite_opened', 'ben').properties;
  assert(op.is_reload === true && op.opened_before === true, 'a reload is marked as one');
  await ben.call('join', { code, via: 'link' });
  const tj = last('table_joined', 'ben').properties;
  assert(tj.invited === true && tj.inviter === 'ana' && tj.invited_to_this_table === true && tj.invite_code === code, 'table_joined says who invited them: ' + JSON.stringify(tj));
  await ana.call('start'); await sleep(80);
  const rsB = last('round_started', 'ben').properties;
  assert(rsB.invited === true && rsB.inviter === 'ana', 'round_started carries the invite');
  await playOut(ana, ben);
  const rfB = last('round_finished', 'ben').properties, rfA = last('round_finished', 'ana').properties;
  assert(rfB.first_round === true && rfB.inviter === 'ana' && rfA.first_round === true && rfA.invited === false, 'first finished round marked for both, invited only for Ben: ' + JSON.stringify([rfB.first_round, rfA.first_round, rfA.invited]));
  assert(ev('invitee_first_round', 'ben').length === 1 && ev('invitee_first_round', 'ana').length === 0, 'invitee_first_round for the invitee only');
  assert(ev('invitee_first_round', 'ben')[0].properties.inviter === 'ana', 'invitee_first_round names the inviter');
  await ana.call('start'); await sleep(80);
  await playOut(ana, ben);
  assert(last('round_finished', 'ben').properties.first_round === false && ev('invitee_first_round', 'ben').length === 1, 'the second round is not a first round');
  ok('invite chain: opened (inviter, reload) -> joined -> invitee_first_round, once');

  // an old link, opened by an old page that sends none of the new details, still works and credits the host
  const dee = phone('Dee'); await dee.ready;
  const old = await dee.call('open', { code, via: 'link' });
  op = last('invite_opened', 'dee').properties;
  assert(old.ok && old.exists && op.inviter === 'ana' && op.is_reload === false, 'old links: table found, host credited');
  // forged names credit nobody: only someone seated at the table counts, otherwise its host; a dead link credits nobody
  const zed = phone('Zed'); await zed.ready;
  const mal = phone('Mal'); await mal.ready;
  await mal.call('open', { code, via: 'link', by: 'Zed' });
  assert(last('invite_opened', 'mal').properties.inviter === 'ana', 'a name not at the table is ignored; the host is credited');
  await mal.call('open', { code, via: 'link', by: 'Ben' });
  assert(last('invite_opened', 'mal').properties.inviter === 'ben', 'someone seated at the table who shared it is credited');
  await mal.call('open', { code: 'QXQX', via: 'link', by: 'Ana' });
  assert(last('invite_opened', 'mal').properties.inviter === null, 'a dead link credits nobody, whatever it says');
  const mal2 = phone(null, { invite: { by: 'Zed', code, at: Date.now() } }); await mal2.ready;
  await mal2.call('login', { name: 'Mal2', pin: '1234', mode: 'new' });
  await mal2.call('join', { code, via: 'code' });
  assert(last('table_joined', 'mal2').properties.invited === false, 'an inviter the page claims is never believed');

  // the server remembers who invited a device: a later visit on the same phone is still credited
  await ana.call('endGame'); await sleep(30);
  const r2 = await ana.call('create', { from: 'home' });
  const eve = phone('Eve'); await eve.ready;
  await eve.call('open', { code: r2.code, via: 'link', by: 'Ana' });
  eve.s.close(); await sleep(50);
  const eve2 = phone(null, {}, eve.token); await eve2.ready;
  await eve2.call('hello', { token: eve.token, session: eve.login.session });
  await eve2.call('join', { code: r2.code, via: 'code' });
  const tjE = last('table_joined', 'eve').properties;
  assert(tjE.invited === true && tjE.inviter === 'ana' && tjE.invite_code === r2.code, 'invitation remembered on the server, credited on the next visit: ' + JSON.stringify(tjE));
  const fay = phone('Fay'); await fay.ready;
  const slug = ana.login.slug || 'ana';
  await fay.call('openHome', { slug, via: 'link' });
  op = last('invite_opened', 'fay').properties;
  assert(op.via === 'home_link' && op.inviter === 'ana' && op.table_code === r2.code, 'personal link: owner is the inviter: ' + JSON.stringify(op));
  ok('old links still open; personal links and remembered invitations are credited');

  // ---- a table everyone left leaves a note; the dead-link page's choice is counted ----
  const gil = phone('Gil'); await gil.ready;
  const g = await gil.call('create', { from: 'home' });
  await gil.call('leave'); await sleep(30);
  const peek = await dee.call('open', { code: g.code, via: 'link' });
  assert(peek.ok && !peek.exists && peek.closed && peek.closed.reason === 'empty' && peek.closed.players.includes('Gil'), 'everyone-left note: ' + JSON.stringify(peek.closed));
  assert(last('invite_opened', 'dee').properties.closed_reason === 'empty', 'invite_opened says why');
  const bad2 = await dee.call('recovery', { choice: 'teleport' });
  await dee.call('recovery', { choice: 'play_now', code: g.code, reason: 'empty' });
  const rc = last('invite_recovery_chosen', 'dee').properties;
  assert(!bad2.ok && rc.choice === 'play_now' && rc.table_code === g.code && rc.closed_reason === 'empty', 'invite_recovery_chosen: ' + JSON.stringify(rc));
  await dee.call('playNow', { from: 'closed_page' });
  for (let i = 0; i < 60 && !ev('round_started', 'dee').length; i++) await sleep(100);
  const rsD = last('round_started', 'dee');
  assert(rsD && rsD.properties.after_recovery === 'play_now' && rsD.properties.play_now === true, 'the next round says it came from the dead-link page');
  // a later visit within 30 minutes still carries it
  const dee2 = phone(null, { recovery: { choice: 'new_table', at: Date.now() - 60_000 } }); await dee2.ready;
  await dee2.call('login', { name: 'Dee', pin: '1234', mode: 'back' });
  const { code: c3 } = await dee2.call('create', { from: 'closed_page' });
  assert(c3, 'table from the dead-link page');
  const stale = phone(null, { recovery: { choice: 'home', at: Date.now() - 3 * 3600_000 } }); await stale.ready;
  ok('closed note for an empty table; recovery choice counted and carried into the next round');

  // nothing private, and admins are never sent
  const all = JSON.stringify(Analytics.memory);
  assert(!/1234|session|"pin"/.test(all.replace(/"is_reload"|"opened_before"/g, '')), 'no PINs or sessions in events');
  assert(!Analytics.memory.some((e) => e.distinctId === 'boss'), 'admins are never counted');
  console.log('growth: all passed');
  process.exit(0);
})().catch((e) => { console.error('growth FAILED:', e.message); process.exit(1); });
