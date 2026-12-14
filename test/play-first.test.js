// Play first: with email on, a new player starts with just a username, plays Play now or a friend's table,
// and adds the email after a game. It's on Ranks straight away (a name without an email is still a player), and its
// first finished game counts for whoever brought it (email or not); until it has an email it collects no rewards of its
// own; it's freed after a week without a game (and the old phone's sign-in stops working); a phone and a
// network can only make a few names. Older username-only names keep their place on Ranks. PLAY_FIRST=0 switches it off.
Object.assign(process.env, { PORT: '3968', RATE_LIMIT: '100000', EMAIL_TEST: '1', QUICK_WAIT_MS: '300', QUICK_COUNT_MS: '200', BOT_SPEED: '0.02', READY_DEAL_MS: '300', POSTHOG_KEY: 'phc_test', ANALYTICS_MEMORY: '1', GUEST_HOLD_MS: '1500' });
delete process.env.REDIS_URL; delete process.env.STORE_URL; delete process.env.PLAY_FIRST;
const S = require('../server.js');
const Accounts = require('../accounts.js');
const Mailer = require('../mailer.js');
const Analytics = require('../analytics');
const { io } = require('socket.io-client');
const URL = 'http://localhost:3968', sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error(m); };
const ok = (m) => console.log('  ok ' + m);
const tok = () => Math.random().toString(36).slice(2).padEnd(12, 'x') + Math.random().toString(36).slice(2, 10);
const until = async (fn, ms, what) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await sleep(30); } throw new Error('timed out: ' + what); };
const codeFor = (to) => Mailer.outbox.filter((m) => m.to === to).slice(-1)[0].code;

function client(token, session) {
  const s = io(URL, { transports: ['websocket'], forceNew: true });
  const p = { s, token: token || tok(), recorded: [], counted: [], call: (ev, d) => new Promise((r) => s.emit(ev, d || {}, r)) };
  s.on('state', (v) => { p.view = v; });
  s.on('recorded', (m) => p.recorded.push(m));
  s.on('friendCounted', (m) => p.counted.push(m));
  p.ready = new Promise((r) => s.on('connect', async () => { p.hello = await p.call('hello', { token: p.token, session }); r(); }));
  return p;
}
async function guest(name, opts = {}) {
  const c = client(opts.token); await c.ready;
  c.login = await c.call('login', { name, mode: 'guest', ref: opts.ref || null });
  return c;
}
// my turn, one card left that matches: play it and the round is mine
async function winNow(c) {
  const t = S.tables.get(c.view.code), me = c.view.me;
  t.s.hands[me] = ['r9']; t.s.discard.push('r3'); t.s.color = 'r'; t.s.pending = 0; t.s.drew = false; t.s.turn = t.s.order.indexOf(me); t.s.turnAt = Date.now(); S._broadcast(t);
  await until(() => c.view.hand && c.view.hand.length === 1 && c.view.order[c.view.turn] === me, 3000, 'rigged turn');
  const r = await c.call('play', { i: 0, color: 'r', called: true });
  assert(r.ok, 'played the last card: ' + JSON.stringify(r));
  await until(() => c.view.status === 'over', 3000, 'round over');
}

(async () => {
  await S.ready;

  // 1. the server says play-first is on; a username alone makes an account
  const host = client(); await host.ready;
  assert(host.hello.emailOn && host.hello.playFirst, 'hello: email and play-first on: ' + JSON.stringify(host.hello));
  const hs = await host.call('signupStart', { name: 'pf_host', email: 'host@example.com' });
  const hv = await host.call('emailVerify', { id: hs.id, code: codeFor('host@example.com') });
  assert(hv.ok && hv.protect === 'email', 'host signed up with email');
  const amy = await guest('pf_amy', { ref: { by: 'pf_host' } });
  assert(amy.login.ok && amy.login.created && amy.login.protect === 'none', 'a username alone signs up: ' + JSON.stringify(amy.login));
  const ev = Analytics.memory.filter((e) => e.event === 'signed_in' && e.properties.play_first);
  assert(ev.length === 1 && ev[0].properties.method === 'new_username', 'signed_in says play_first');
  ok('a new player starts with just a username');

  // 2. they play Play now straight away and win: the chip says where they'd be, Ranks leaves them off
  const pn = await amy.call('playNow');
  assert(pn.ok, 'play now works without an email: ' + JSON.stringify(pn));
  await until(() => amy.view && amy.view.status === 'playing', 5000, 'dealt');
  await winNow(amy);
  await until(() => amy.recorded.length, 3000, 'recorded chip');
  assert(amy.recorded[0].rank >= 1 && !('unranked' in amy.recorded[0]), 'the chip gives a rank: ' + JSON.stringify(amy.recorded[0]));
  let lb = await amy.call('leaderboard', { game: 'all', period: 'all' });
  const r0 = lb.rows.find((x) => x.name === 'pf_amy');
  assert(r0 && r0.wins === 1 && r0.played === 1, 'on Ranks without an email: ' + JSON.stringify(r0));
  assert(lb.mine && lb.mine.name === 'pf_amy' && lb.mine.rank >= 1, 'your row is your real place: ' + JSON.stringify(lb.mine));
  const wk = await amy.call('leaderboard', { game: 'all', period: 'week' });
  assert(wk.rows.some((x) => x.name === 'pf_amy' && x.wins === 1), 'on the weekly board too');
  await until(() => host.counted.length === 1, 3000, 'inviter told the friend counted');
  let fr = await Accounts.myFriends('pf_host');
  assert(fr.n === 1, 'the friend counts after their first game, no email needed: ' + fr.n);
  ok('plays and wins, shows on Ranks, counts for the inviter');

  // 3. they add an email: on Ranks with the win they already had, and the friend isn't counted twice
  const es = await amy.call('emailStart', { purpose: 'add', who: 'amy@example.com' });
  assert(es.ok, 'email add started: ' + JSON.stringify(es));
  const ev2 = await amy.call('emailVerify', { id: es.id, code: codeFor('amy@example.com') });
  assert(ev2.ok && ev2.added, 'email added');
  await sleep(200);
  fr = await Accounts.myFriends('pf_host');
  assert(fr.n === 1 && host.counted.length === 1, 'still one friend: ' + fr.n);
  lb = await amy.call('leaderboard', { game: 'all', period: 'all' });
  const row = lb.rows.find((x) => x.name === 'pf_amy');
  assert(row && row.wins === 1, 'still on Ranks with the same win, no double count: ' + JSON.stringify(row));
  ok('adding an email keeps the win and doesn’t count the friend twice');

  // 4. a play-first name left without a game is freed: someone else can take it, the old phone is signed out
  const bob = await guest('pf_bob');
  assert(bob.login.ok, 'bob made');
  const taken = await (await guest('pf_bob')).login;
  assert(!taken.ok && taken.taken, 'held while fresh');
  await sleep(1700);
  const chk = await bob.call('checkName', { name: 'pf_bob' });
  assert(chk.available, 'a stale name shows as free: ' + JSON.stringify(chk));
  const bob2 = await guest('pf_bob');
  assert(bob2.login.ok && bob2.login.created, 'someone else takes it');
  const old = client(bob.token, bob.login.session); await old.ready;
  assert(old.hello.ok && !old.hello.account && old.hello.sessionValid === false, 'the first phone is no longer signed in as pf_bob: ' + JSON.stringify(old.hello.account));
  const now = client(bob2.token, bob2.login.session); await now.ready;
  assert(now.hello.account && now.hello.account.name === 'pf_bob', 'the new owner is');
  // a name with an email is never freed
  await sleep(1700);
  const amyAgain = await guest('pf_amy');
  assert(!amyAgain.login.ok && amyAgain.login.taken, 'a name with an email stays taken');
  ok('a name left a week is freed, and the old sign-in stops working');

  // 5. one phone can only make a few names a day
  const t1 = tok(), made = [];
  for (const n of ['pf_host', 'pf_host', 'pf_c1', 'pf_c2', 'pf_c3', 'pf_c4']) made.push((await guest(n, { token: t1 })).login);
  assert(!made[0].ok && !made[1].ok && made[0].taken, 'taken names don\u2019t use up the allowance');
  assert(made.slice(2, 5).every((x) => x.ok) && !made[5].ok && /Lots of new names/.test(made[5].error), 'the fourth name made on one phone is refused: ' + JSON.stringify(made[5]));
  ok('a few names per phone a day; taken names don\u2019t count');

  // 6. older username-only names (made before play-first) keep their place on Ranks
  const legacy = await Accounts.login('pf_old', null, 'guest');
  assert(legacy.ok, 'an older username-only name');
  await Accounts.recordResult('lastcard', 'pf_old', ['pf_old', 'pf_host']);
  lb = await host.call('leaderboard', { game: 'all', period: 'all' });
  assert(lb.rows.some((x) => x.name === 'pf_old'), 'still on Ranks');
  ok('older names keep their place');

  // 7. PLAY_FIRST=0: back to email first
  process.env.PLAY_FIRST = '0';
  const off = client(); await off.ready;
  assert(off.hello.playFirst === false, 'hello says off');
  const refused = await off.call('login', { name: 'pf_dan', mode: 'guest' });
  assert(!refused.ok && refused.needSignup, 'a username alone is refused: ' + JSON.stringify(refused));
  delete process.env.PLAY_FIRST;
  ok('PLAY_FIRST=0 switches it off');

  console.log('play-first: all good');
  process.exit(0);
})().catch((e) => { console.error('play-first FAILED:', e.message); process.exit(1); });
