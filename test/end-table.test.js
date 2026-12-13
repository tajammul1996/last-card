// Ending a table: the host who ends it is never made the winner by being first in the list.
// A tie or 0–0 names nobody (the old link's card says so too); someone strictly ahead "won the most rounds";
// ending, mid-round or not, adds no win and no game to Ranks.
Object.assign(process.env, { PORT: '3962', RATE_LIMIT: '100000', EMAIL_TEST: '1' });
delete process.env.REDIS_URL; delete process.env.STORE_URL; delete process.env.POSTHOG_KEY;
const S = require('../server.js');
const Accounts = require('../accounts.js');
const { io } = require('socket.io-client');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error(m); };
const ok = (m) => console.log('  ok ' + m);
const tok = () => Math.random().toString(36).slice(2).padEnd(12, 'x') + Math.random().toString(36).slice(2, 10);
const until = async (fn, ms, what) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await sleep(25); } throw new Error('timed out: ' + what); };
async function pl(name) {
  const s = io('http://localhost:3962', { transports: ['websocket'], forceNew: true });
  const p = { s, name, ended: null, call: (e, d) => new Promise((r) => s.emit(e, d || {}, r)) };
  s.on('state', (v) => { p.view = v; }); s.on('ended', (m) => { p.ended = m; });
  await new Promise((r) => s.on('connect', r)); await p.call('hello', { token: tok() });
  assert((await p.call('login', { name, mode: 'guest' })).ok, 'login ' + name);
  return p;
}
async function win(p, t) {
  const me = p.view.me; t.s.hands[me] = ['r9']; t.s.discard.push('r3'); t.s.color = 'r'; t.s.pending = 0; t.s.drew = false; t.s.turn = t.s.order.indexOf(me); t.s.turnAt = Date.now(); S._broadcast(t);
  await until(() => p.view.hand && p.view.hand.length === 1 && p.view.order[p.view.turn] === me, 3000, 'rigged');
  assert((await p.call('play', { i: 0, color: 'r', called: true })).ok, 'played the last card');
  await until(() => t.s.status === 'over', 3000, 'round over');
}
async function table(hn, fn) {
  const h = await pl(hn), f = await pl(fn), c = await h.call('create', { from: 'home' });
  assert((await f.call('join', { code: c.code })).ok, 'join');
  assert((await h.call('start')).ok, 'start'); await until(() => S.tables.get(c.code).s.status === 'playing', 3000, 'dealt');
  return { h, f, code: c.code, t: S.tables.get(c.code) };
}
const board = async () => Object.fromEntries((await Accounts.leaderboard('lastcard', 50, 'all')).map((x) => [x.name, x.wins + '/' + x.played]));
// the headline the ended sheet shows (same rule as public/app.js endHeadline)
const fs = require('fs'), src = fs.readFileSync(require.resolve('../public/app.js'), 'utf8');
const esc = (x) => x; const endHeadline = new Function('esc', src.slice(src.indexOf('function endHeadline'), src.indexOf("socket.on('ended'")) + '; return endHeadline;')(esc);

(async () => {
  await S.ready;

  // 1. host ends mid-round 1 at 0–0: nobody won, nothing recorded
  const a = await table('end_h1', 'end_f1');
  assert((await a.h.call('endGame')).ok, 'end');
  await until(() => a.h.ended, 2000, 'ended');
  assert(endHeadline(a.h.ended.standings, 'end_h1') === 'Game over', '0–0: ' + endHeadline(a.h.ended.standings, 'end_h1'));
  let b = await board();
  assert(!b.end_h1 && !b.end_f1, 'ending adds nothing to Ranks: ' + JSON.stringify(b));
  ok('0–0: "Game over", nothing on Ranks');

  // 2. 1–1, host ends: a tie, not a win for the host who happens to be listed first
  const t2 = await table('end_h2', 'end_f2');
  await win(t2.f, t2.t); assert((await t2.h.call('start')).ok, 'round 2'); await until(() => t2.t.s.status === 'playing', 3000, 'r2');
  await win(t2.h, t2.t);
  assert((await t2.h.call('endGame')).ok, 'end');
  await until(() => t2.h.ended && t2.f.ended, 2000, 'ended');
  assert(t2.h.ended.standings[0].name === 'end_h2' && t2.h.ended.standings[0].wins === 1 && t2.h.ended.standings[1].wins === 1, 'standings 1–1, host listed first');
  assert(endHeadline(t2.h.ended.standings, 'end_h2') === 'It’s a tie', 'the host sees a tie: ' + endHeadline(t2.h.ended.standings, 'end_h2'));
  assert(endHeadline(t2.f.ended.standings, 'end_f2') === 'It’s a tie', 'the friend sees a tie');
  const info = await S._closedInfo(t2.code);
  assert(info && !info.winner && info.tie, 'the old link says it was a tie: ' + JSON.stringify(info));
  b = await board();
  assert(b.end_h2 === '1/2' && b.end_f2 === '1/2', 'Ranks has exactly the two finished rounds: ' + JSON.stringify(b));
  ok('1–1: "It’s a tie" for everyone and on the old link; Ranks has only finished rounds');

  // 3. host leads 1–0 and ends mid-round 2: "You won the most rounds"; the cut-short round isn't counted
  const t3 = await table('end_h3', 'end_f3');
  await win(t3.h, t3.t); assert((await t3.h.call('start')).ok, 'round 2'); await until(() => t3.t.s.status === 'playing', 3000, 'r2');
  assert((await t3.h.call('endGame')).ok, 'end');
  await until(() => t3.h.ended && t3.f.ended, 2000, 'ended');
  assert(endHeadline(t3.h.ended.standings, 'end_h3') === 'You won the most rounds', 'host: ' + endHeadline(t3.h.ended.standings, 'end_h3'));
  assert(endHeadline(t3.f.ended.standings, 'end_f3') === 'end_h3 won the most rounds', 'friend: ' + endHeadline(t3.f.ended.standings, 'end_f3'));
  b = await board();
  assert(b.end_h3 === '1/1' && b.end_f3 === '0/1', 'only round 1 counts: ' + JSON.stringify(b));
  ok('1–0 ended mid-round: "won the most rounds"; the unfinished round isn’t counted');

  console.log('end-table: all good');
  process.exit(0);
})().catch((e) => { console.error('end-table FAILED:', e.message); process.exit(1); });
