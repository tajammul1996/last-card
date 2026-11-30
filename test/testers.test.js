// Admin → Players → Test players: an admin makes a test player with a name and PIN. It signs in like
// any PIN account, has every power and card back, and its games stay out of Ranks and friend counts.
process.env.PORT = 3988;
process.env.RATE_LIMIT = 100000;
process.env.ADMIN_NAMES = 'tp_boss';
delete process.env.REDIS_URL; delete process.env.STORE_URL;
const { ready } = require('../server.js');
const { io } = require('socket.io-client');
const E = require('../public/engine.js');
const URL = 'http://localhost:3988';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tok = () => Math.random().toString(36).slice(2).padEnd(12, 'x') + Math.random().toString(36).slice(2, 10);
const assert = (c, m) => { if (!c) throw new Error(m); };
function phone() {
  const s = io(URL, { transports: ['websocket'], forceNew: true });
  const p = { s };
  p.call = (ev, d) => new Promise((r) => s.emit(ev, d || {}, r));
  s.on('state', (v) => { p.view = v; });
  p.ready = new Promise((r) => s.on('connect', async () => { await p.call('hello', { token: tok() }); r(); }));
  return p;
}
(async () => {
  await ready;
  const boss = phone(), amy = phone(), t1 = phone();
  await Promise.all([boss.ready, amy.ready, t1.ready]);
  await boss.call('login', { name: 'tp_boss', mode: 'guest' });
  await amy.call('login', { name: 'tp_amy', mode: 'guest' });

  assert(!(await amy.call('adminMakeTester')).ok, 'players can’t make test players');
  const mk = await boss.call('adminMakeTester');
  assert(mk.ok && /^test_[a-z0-9]{4}$/.test(mk.name) && /^\d{4}$/.test(mk.pin), 'made: ' + JSON.stringify(mk));
  const list = await boss.call('adminTesters');
  assert(list.ok && list.list.length === 1 && list.list[0].name === mk.name && !JSON.stringify(list).includes(mk.pin), 'listed, PIN not stored in the clear');

  // signs in with the PIN like any older account
  assert((await t1.call('checkName', { name: mk.name })).protect === 'pin', 'PIN sign-in');
  assert(!(await t1.call('login', { name: mk.name, pin: mk.pin === '0000' ? '1111' : '0000', mode: 'back' })).ok, 'wrong PIN refused');
  const li = await t1.call('login', { name: mk.name, pin: mk.pin, mode: 'back' });
  assert(li.ok && li.tester, 'signed in as a tester: ' + JSON.stringify(li));
  const f = await t1.call('myFriends');
  assert(f.ok && f.tester && f.level.id === 'fame' && f.backs.includes('holo'), 'every level and back: ' + JSON.stringify(f));
  assert((await t1.call('setBack', { back: 'holo' })).ok, 'holo back works');

  // every power at the deal
  const { code } = await t1.call('create'); await amy.call('join', { code }); await sleep(80);
  await t1.call('start'); await sleep(150);
  const pw = t1.view.powers.me;
  assert(pw && ['swap', 'shield', 'wild'].every((k) => pw.have.includes(k)) && pw.left === 2, 'all powers, two uses: ' + JSON.stringify(pw));
  // play it out: the round doesn't count in Ranks
  const ps = [t1, amy];
  for (let i = 0; i < 5000; i++) {
    const v = t1.view; if (!v || v.status !== 'playing') break;
    const p = ps.find((x) => x.view && x.view.me === v.order[v.turn]), w = p.view;
    const R = { discard: [w.top], color: w.color, pending: w.pending };
    const ok = w.hand.map((_, k) => k).filter((k) => (!w.drew || k === w.hand.length - 1) && E.canPlay(w.hand[k], R));
    if (ok.length) await p.call('play', { i: ok[0], color: 'g', called: true }); else if (w.drew) await p.call('pass'); else await p.call('draw');
    await sleep(1);
  }
  await sleep(200);
  assert(t1.view.status === 'over', 'round finished');
  const lb = await amy.call('leaderboard', { game: 'all' });
  const rows = (lb.rows || lb.list || []).map((x) => x.name);
  assert(!rows.includes(mk.name) && !rows.includes('tp_amy'), 'test rounds stay out of Ranks: ' + rows);

  // removing it deletes the account
  const dr = await boss.call('adminDropTester', { key: mk.key });
  assert(dr.ok && (await boss.call('adminTesters')).list.length === 0, 'removed');
  assert(!(await boss.call('adminDropTester', { key: 'tp_amy' })).ok, 'only test players can be removed');
  assert((await phone().ready, (await boss.call('checkName', { name: mk.name })).available), 'name free again');

  console.log('test players: admin only, PIN sign-in, every power and back, kept out of Ranks, removable: ok');
  process.exit(0);
})().catch((e) => { console.error('test players test FAILED:', e.message); process.exit(1); });
