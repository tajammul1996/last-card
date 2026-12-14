// Bringing friends: every path a friend can arrive by, checked on the three things the inviter sees:
// the friend counts (myFriends), the inviter shows on Ranks → Inviters, and the powers arrive at the next deal.
// Rule (Dec 14 2026): a brought friend counts once, after their first finished game, email or not.
// The inviter still needs their own confirmed email to collect powers and card backs.
// Regression for "bahubali": six play-first friends, three of them played, and he had no count, no powers
// and no place on the Inviters list, because friends without an email never counted.
Object.assign(process.env, { PORT: '3991', RATE_LIMIT: '100000', EMAIL_TEST: '1', QUICK_WAIT_MS: '300', QUICK_COUNT_MS: '200', BOT_SPEED: '0.02', READY_DEAL_MS: '300', POSTHOG_KEY: 'phc_test', ANALYTICS_MEMORY: '1', ADMIN_NAMES: 'rp_admin', EMAIL_GATE: '0' }); // friends here play several games without an email; the gate has its own test
delete process.env.REDIS_URL; delete process.env.STORE_URL; delete process.env.PLAY_FIRST;
const S = require('../server.js');
const Accounts = require('../accounts.js');
const Mailer = require('../mailer.js');
const Analytics = require('../analytics');
const { io } = require('socket.io-client');
const URL = 'http://localhost:3991', sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error(m); };
const ok = (m) => console.log('  ok ' + m);
const tok = () => Math.random().toString(36).slice(2).padEnd(12, 'x') + Math.random().toString(36).slice(2, 10);
const until = async (fn, ms, what) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await sleep(30); } throw new Error('timed out: ' + what); };
const codeFor = (to) => Mailer.outbox.filter((m) => m.to === to).slice(-1)[0].code;

function client(token, session) {
  const s = io(URL, { transports: ['websocket'], forceNew: true });
  const p = { s, token: token || tok(), counted: [], call: (ev, d) => new Promise((r) => s.emit(ev, d || {}, r)) };
  s.on('state', (v) => { p.view = v; });
  s.on('friendCounted', (m) => p.counted.push(m));
  p.ready = new Promise((r) => s.on('connect', async () => { p.hello = await p.call('hello', { token: p.token, session }); r(); }));
  return p;
}
async function emailUser(name, opts = {}) {
  const c = client(opts.token); await c.ready;
  const to = name + '@example.com';
  const st = await c.call('signupStart', { name, email: to, ref: opts.ref || null });
  assert(st.ok, 'signup started for ' + name + ': ' + JSON.stringify(st));
  c.login = await c.call('emailVerify', { id: st.id, code: codeFor(to) });
  assert(c.login.ok, 'signed up ' + name + ': ' + JSON.stringify(c.login));
  return c;
}
async function guest(name, opts = {}) {
  const c = opts.client || client(opts.token); await c.ready;
  c.login = await c.call('login', { name, mode: 'guest', ref: opts.ref || null });
  assert(c.login.ok, 'guest ' + name + ': ' + JSON.stringify(c.login));
  return c;
}
async function winNow(c) {
  const t = S.tables.get(c.view.code), me = c.view.me;
  t.s.hands[me] = ['r9']; t.s.discard.push('r3'); t.s.color = 'r'; t.s.pending = 0; t.s.drew = false; t.s.turn = t.s.order.indexOf(me); t.s.turnAt = Date.now(); S._broadcast(t);
  await until(() => c.view.hand && c.view.hand.length === 1 && c.view.order[c.view.turn] === me, 3000, 'rigged turn');
  const r = await c.call('play', { i: 0, color: 'r', called: true });
  assert(r.ok, 'played the last card: ' + JSON.stringify(r));
  await until(() => c.view.status === 'over', 3000, 'round over');
}
// a friend finishes a game (Play now against computer players)
async function finishGame(c) {
  const pn = await c.call('playNow');
  assert(pn.ok, 'play now: ' + JSON.stringify(pn));
  await until(() => c.view && c.view.status === 'playing', 5000, 'dealt');
  await winNow(c);
  await c.call('leave').catch(() => {});
  c.view = null;
}
const friends = (k) => Accounts.myFriends(k).then((f) => f.n);
const listed = async (c, name) => ((await c.call('inviters')).rows || []).find((x) => x.name === name) || null;
const countedFor = (k) => Analytics.memory.filter((e) => e.event === 'friend_counted' && e.distinctId === k);

(async () => {
  await S.ready;

  // 1. bahubali: an inviter with an email; friends use play first (a username, no email) and finish a game
  const bahu = await emailUser('rp_bahu');
  const f1 = await guest('rp_balaji', { ref: { by: 'rp_bahu' } });
  const f2 = await guest('rp_rihan', { ref: { by: 'rp_bahu' } });
  const f3 = await guest('rp_balajisv', { ref: { by: 'rp_bahu' } });
  await guest('rp_adarsh', { ref: { by: 'rp_bahu' } }); // never plays
  assert((await friends('rp_bahu')) === 0, 'nobody counts before a finished game');
  await finishGame(f1);
  await until(async () => (await friends('rp_bahu')) === 1, 3000, 'first no-email friend counted after one finished game');
  await until(() => bahu.counted.length === 1 && bahu.counted[0].level && bahu.counted[0].level.id === 'dealer', 3000, 'inviter told: Dealer');
  const row = await listed(bahu, 'rp_bahu');
  assert(row && row.n === 1 && row.lvl === 'dealer', 'inviter shows on Ranks → Inviters: ' + JSON.stringify(row));
  ok('a friend without an email counts after their first finished game; the inviter is on the Inviters list');

  // 2. the powers arrive at the inviter's next deal
  const pn = await bahu.call('playNow');
  assert(pn.ok, 'inviter play now');
  await until(() => bahu.view && bahu.view.status === 'playing', 5000, 'inviter dealt');
  const pw = bahu.view.powers && bahu.view.powers.me;
  assert(pw && pw.have.includes('swap'), 'Dealer gets Swap at the deal: ' + JSON.stringify(bahu.view.powers));
  await bahu.call('leave').catch(() => {}); bahu.view = null;
  ok('the inviter gets Swap at the next deal');

  // 3. three friends: Table Boss, Swap and Shield; the friend who never played doesn't count
  await finishGame(f2); await finishGame(f3);
  await until(async () => (await friends('rp_bahu')) === 3, 3000, 'three counted');
  const fr = await Accounts.myFriends('rp_bahu');
  assert(fr.level.id === 'boss' && fr.list.length === 4 && fr.list.filter((x) => x.counted).length === 3, 'Table Boss, 4 brought, 3 counted: ' + JSON.stringify(fr));
  assert((await listed(bahu, 'rp_bahu')).lvl === 'boss', 'Inviters list shows Table Boss');
  ok('three friends make a Table Boss; a friend with no games waits');

  // 4. once per friend: more games, and two round ends at the same moment, never count twice
  await finishGame(f1);
  await Promise.all([Accounts.creditRef('rp_rihan'), Accounts.creditRef('rp_rihan'), Accounts.creditRef('rp_balaji')]);
  assert((await friends('rp_bahu')) === 3 && countedFor('rp_bahu').length === 3, 'still 3, three friend_counted events');
  ok('a friend counts once, even when rounds end together');

  // 5. a friend who adds their email BEFORE their first finished game still counts when they finish it
  const amy = await emailUser('rp_amy');
  const g = await guest('rp_early', { ref: { by: 'rp_amy' } });
  const es = await g.call('emailStart', { purpose: 'add', who: 'early@example.com' });
  const ev = await g.call('emailVerify', { id: es.id, code: codeFor('early@example.com') });
  assert(ev.ok && ev.added, 'email added before any game');
  await sleep(200);
  assert((await friends('rp_amy')) === 0, 'not counted yet: no finished game');
  await finishGame(g);
  await until(async () => (await friends('rp_amy')) === 1, 3000, 'counted after the first game, though the email came first');
  ok('adding an email before the first game doesn’t stop the friend counting');

  // 6. a personal link opened while the owner's table is closed: the friend signs up from that page and still counts
  const zed = await emailUser('rp_zed');
  const vis = client(); await vis.ready;
  const oh = await vis.call('openHome', { slug: 'rp_zed', via: 'link' });
  assert(oh.ok && !oh.exists && oh.host && oh.host.name === 'rp_zed', 'closed personal link: ' + JSON.stringify(oh));
  const v2 = await guest('rp_knock', { client: vis }); // no ref from the page: the closed-table page never saved one
  await finishGame(v2);
  await until(async () => (await friends('rp_zed')) === 1, 3000, 'credited from the server’s own record of the opened link');
  ok('a personal link opened while the table is closed still credits its owner');

  // 7. the server's record beats a name typed into the page: a forged ?by= credits nobody else
  const host = await emailUser('rp_host'); await emailUser('rp_victim');
  const cr = await host.call('create', {});
  assert(cr.ok, 'host opened a table: ' + JSON.stringify(cr));
  const fv = client(); await fv.ready;
  await fv.call('open', { code: cr.code, via: 'link', by: 'rp_victim' }); // rp_victim isn't at the table
  const forged = await guest('rp_forged', { client: fv, ref: { by: 'rp_victim', host: 'rp_host' } });
  await finishGame(forged);
  await until(async () => (await friends('rp_host')) === 1, 3000, 'the table host is credited');
  assert((await friends('rp_victim')) === 0, 'the forged name gets nothing');
  ok('who invited whom comes from the server, not from the page');

  // 8. an inviter without an email: friends count, rewards wait for the email
  const nm = await guest('rp_nomail');
  const nf = await guest('rp_nmfriend', { ref: { by: 'rp_nomail' } });
  await finishGame(nf);
  await until(async () => (await friends('rp_nomail')) === 1, 3000, 'counted for an inviter without an email');
  assert((await Accounts.perksOf('rp_nomail')).lvl === null, 'no level until the inviter confirms an email');
  const es2 = await nm.call('emailStart', { purpose: 'add', who: 'nomail@example.com' });
  await nm.call('emailVerify', { id: es2.id, code: codeFor('nomail@example.com') });
  assert((await Accounts.perksOf('rp_nomail')).lvl === 'dealer', 'Dealer once the email is confirmed');
  ok('an inviter without an email collects once they confirm one');

  // 9. a friend made on the inviter's own phone doesn't count
  const own = await emailUser('rp_own');
  await own.call('logout').catch(() => {});
  const same = await guest('rp_sock', { token: own.token, ref: { by: 'rp_own' } });
  await finishGame(same);
  await sleep(300);
  assert((await friends('rp_own')) === 0, 'same phone: not counted');
  ok('a name made on the inviter’s own phone doesn’t count');

  // 10. accounts stuck under the old rule: the admin backfill lists them (dry run), counts them, then finds nothing
  await emailUser('rp_old');
  await Accounts._legacy('rp_stuck', { ref: 'rp_old', refAt: Date.now(), refPlayed: Date.now(), guest: true });
  await Accounts.recordResult('lastcard', 'rp_stuck', ['rp_stuck', 'rp_bahu'], 2);
  await Accounts._legacy('rp_stuck0', { ref: 'rp_old', refAt: Date.now(), guest: true }); // no games: not listed
  const admin = await emailUser('rp_admin');
  const dry = await admin.call('adminFriendBackfill', { apply: false });
  assert(dry.ok && dry.list.some((x) => x.friend === 'rp_stuck' && x.inviter === 'rp_old') && !dry.list.some((x) => x.friend === 'rp_stuck0'), 'dry run lists the stuck friend: ' + JSON.stringify(dry));
  assert((await friends('rp_old')) === 0, 'dry run changes nothing');
  const run = await admin.call('adminFriendBackfill', { apply: true });
  assert(run.ok && run.counted.some((x) => x.friend === 'rp_stuck'), 'backfill counted it: ' + JSON.stringify(run));
  assert((await friends('rp_old')) === 1, 'the inviter has the friend now');
  const again = await admin.call('adminFriendBackfill', { apply: true });
  assert(again.ok && again.counted.length === 0 && again.list.length === 0, 'a second run counts nobody: ' + JSON.stringify(again));
  const notAdmin = await bahu.call('adminFriendBackfill', { apply: true });
  assert(!notAdmin.ok, 'only admins');
  ok('backfill: dry run, then counts each stuck friend once; a second run changes nothing');

  // 11. every power unlock is measurable
  assert(Analytics.memory.some((e) => e.event === 'power_granted' && e.distinctId === 'rp_bahu' && e.properties.level === 'dealer' && e.properties.powers.includes('swap')), 'power_granted event for the Dealer unlock');
  ok('power_granted is tracked');

  console.log('referral-powers: every path counts once after a first finished game, Inviters list and powers follow, backfill: ok');
  process.exit(0);
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
