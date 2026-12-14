// Email gate: a player without a confirmed email (play-first name or older PIN account) who has finished a game
// adds one before starting their next game: Play now, their own table, or a new seat at someone's table.
// Never between rounds or back to their own seat. Practice needs no server. EMAIL_GATE=0 switches it off.
Object.assign(process.env, { PORT: '3993', RATE_LIMIT: '100000', EMAIL_TEST: '1', QUICK_WAIT_MS: '300', QUICK_COUNT_MS: '200', BOT_SPEED: '0.02', READY_DEAL_MS: '300', POSTHOG_KEY: 'phc_test', ANALYTICS_MEMORY: '1' });
delete process.env.REDIS_URL; delete process.env.STORE_URL; delete process.env.PLAY_FIRST; delete process.env.EMAIL_GATE;
const S = require('../server.js');
const Accounts = require('../accounts.js');
const Mailer = require('../mailer.js');
const Analytics = require('../analytics');
const { io } = require('socket.io-client');
const URL = 'http://localhost:3993', sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
const ev = (name) => Analytics.memory.filter((e) => e.event === name);

(async () => {
  await S.ready;
  const host = await emailUser('eg_host');
  const ht = await host.call('create', {});
  assert(ht.ok, 'a player with an email opens a table as always');
  assert(host.hello.emailGate === true, 'hello says the gate is on');

  // 1. a brand-new name plays first, no email asked
  const amy = await guest('eg_amy');
  const pn = await amy.call('playNow');
  assert(pn.ok, 'no games yet: no gate: ' + JSON.stringify(pn));
  await until(() => amy.view && amy.view.status === 'playing', 5000, 'dealt');
  await winNow(amy);
  ok('a new name plays its first game with no email');

  // 2. at the same table: the next round and their own seat are never gated
  const rd = await amy.call('ready', { on: true });
  assert(rd.ok, 'ready for the next round at the same table: ' + JSON.stringify(rd));
  const back = await amy.call('join', { code: amy.view.code });
  assert(back.ok, 'back to their own seat: ' + JSON.stringify(back));
  ok('between rounds and back to their own seat: no gate');

  // 3. starting anything new asks for the email first
  await amy.call('leave'); amy.view = null;
  const g1 = await amy.call('playNow');
  assert(!g1.ok && g1.needEmail && g1.kind === 'name' && g1.entry === 'play_now' && g1.games === 1, 'Play now is gated: ' + JSON.stringify(g1));
  const g2 = await amy.call('create', {});
  assert(!g2.ok && g2.needEmail && g2.entry === 'own_table', 'own table is gated: ' + JSON.stringify(g2));
  const g3 = await amy.call('join', { code: ht.code });
  assert(!g3.ok && g3.needEmail && g3.entry === 'join', 'a new seat at a friend’s table is gated: ' + JSON.stringify(g3));
  assert(!S.tables.get(ht.code).players.size || ![...S.tables.get(ht.code).players.values()].some((p) => p.account === 'eg_amy'), 'not seated at the friend’s table');
  assert(ev('email_gate_shown').filter((e) => e.distinctId === 'eg_amy').map((e) => e.properties.entry).join() === 'play_now,own_table,join', 'email_gate_shown per way in');
  ok('Play now, own table and a friend’s table each ask for the email');

  // 4. an email already on another name says whose it is
  const taken = await amy.call('emailStart', { purpose: 'add', who: 'eg_host@example.com' });
  assert(!taken.ok && taken.emailTaken && taken.owner === 'eg_host', 'email on another name: ' + JSON.stringify(taken));
  ok('an email already on another name names that one');

  // 5. after the code, the same tap goes through, and the pass is measured
  const es = await amy.call('emailStart', { purpose: 'add', who: 'amy@example.com' });
  const vf = await amy.call('emailVerify', { id: es.id, code: codeFor('amy@example.com') });
  assert(vf.ok && vf.added, 'email added');
  const passed = ev('email_gate_passed').filter((e) => e.distinctId === 'eg_amy');
  assert(passed.length === 1 && passed[0].properties.entry === 'join' && passed[0].properties.kind === 'name' && passed[0].properties.seconds >= 0, 'email_gate_passed: ' + JSON.stringify(passed));
  const j = await amy.call('join', { code: ht.code });
  assert(j.ok, 'joins now: ' + JSON.stringify(j));
  ok('after the code the game carries on; email_gate_passed recorded');

  // 6. older PIN accounts with games meet it too, with their own kind
  await Accounts._legacy('eg_ravi');
  await Accounts.recordResult('lastcard', 'eg_ravi', ['eg_ravi', 'eg_host'], 2);
  const ravi = client(); await ravi.ready;
  const lr = await ravi.call('login', { name: 'eg_ravi', pin: '1234', mode: 'back' });
  assert(lr.ok, 'PIN sign-in still works: ' + JSON.stringify(lr));
  const gp = await ravi.call('playNow');
  assert(!gp.ok && gp.needEmail && gp.kind === 'pin', 'PIN account is gated as pin: ' + JSON.stringify(gp));
  ok('older PIN accounts with games meet the gate');

  // 7. test players and the off switch skip it
  const mt = await Accounts.makeTester({ friends: 0, noEmail: true });
  await Accounts.recordResult('lastcard', mt.key, [mt.key, 'eg_host'], 2);
  const tp = client(); await tp.ready;
  assert((await tp.call('login', { name: mt.name, pin: mt.pin, mode: 'back' })).ok, 'tester signs in');
  const tpn = await tp.call('playNow');
  assert(tpn.ok, 'test players skip the gate: ' + JSON.stringify(tpn));
  process.env.EMAIL_GATE = '0';
  const off = await ravi.call('playNow');
  assert(off.ok, 'EMAIL_GATE=0 switches it off: ' + JSON.stringify(off));
  delete process.env.EMAIL_GATE;
  ok('test players and EMAIL_GATE=0 skip it');

  console.log('email gate: new names play first, Play now / own table / new seat gated after a game, never between rounds or back to your seat, taken email named, carries on after the code, PIN accounts too, testers and EMAIL_GATE=0 skip: ok');
  process.exit(0);
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
