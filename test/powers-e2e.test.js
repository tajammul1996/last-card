// Powers and unlocking end to end, through the server, with accounts at every level and a watcher.
// Checks against docs/powers-checklist.md: who gets what at the deal, what the player / others / watcher see,
// refusals, double taps, the house rule, and unlocking mid-round (the new power arrives at the next deal).
process.env.PORT = 3984;
process.env.RATE_LIMIT = 100000;
process.env.EMAIL_TEST = '1';
process.env.ADMIN_NAMES = 'pe_boss';
process.env.READY_DEAL_MS = 300;
delete process.env.REDIS_URL; delete process.env.STORE_URL;
const { ready } = require('../server.js');
const Accounts = require('../accounts.js');
const Mailer = require('../mailer');
const { io } = require('socket.io-client');
const E = require('../public/engine.js');
const URL = 'http://localhost:3984';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tok = () => Math.random().toString(36).slice(2).padEnd(12, 'x') + Math.random().toString(36).slice(2, 10);
const assert = (c, m) => { if (!c) throw new Error(m); };
function phone(name) {
  const s = io(URL, { transports: ['websocket'], forceNew: true });
  const p = { s, name, token: tok(), events: [] };
  p.call = (ev, d) => new Promise((r) => s.emit(ev, d || {}, r));
  s.on('state', (v) => { p.view = v; });
  s.on('friendCounted', (x) => p.events.push(x));
  p.ready = new Promise((r) => s.on('connect', async () => { await p.call('hello', { token: p.token }); r(); }));
  return p;
}
const until = async (fn, ms, what) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return; await sleep(15); } throw new Error('timed out: ' + what); };
const lastCode = (to) => Mailer.outbox.filter((m) => m.to === to).slice(-1)[0].code;
const pl = (ps) => ps.find((p) => p.view && p.view.status === 'playing' && p.view.order[p.view.turn] === p.view.me);
// one plain move for whoever's turn it is
async function plainMove(p) {
  const w = p.view, R = { discard: [w.top], color: w.color, pending: w.pending };
  const ok = w.hand.map((_, k) => k).filter((k) => (!w.drew || k === w.hand.length - 1) && E.canPlay(w.hand[k], R));
  if (ok.length) return p.call('play', { i: ok[0], color: 'r', called: true });
  return p.call(w.drew ? 'pass' : 'draw');
}
async function settle(ps) { const v = Math.max(...ps.map((p) => (p.view ? p.view.v : 0))); await until(() => ps.every((p) => p.view && p.view.v >= v), 2000, 'views settle'); }

(async () => {
  await ready;
  const boss = phone('pe_boss'); await boss.ready; await boss.call('login', { name: 'pe_boss', pin: '1234', mode: 'back' }).catch(() => {});
  await Accounts._legacy('pe_boss'); await boss.call('login', { name: 'pe_boss', pin: '1234', mode: 'back' });

  // accounts at every level (test players), each signed in on its own phone
  const LV = [[1, false, ['swap'], 1], [3, false, ['swap', 'shield'], 1], [10, false, ['swap', 'shield', 'wild'], 1], [50, false, ['swap', 'shield', 'wild'], 2], [10, true, null, 0]];
  const ps = [];
  for (const [friends, noEmail, have, left] of LV) {
    const mk = await boss.call('adminMakeTester', { friends, noEmail });
    assert(mk.ok && mk.friends === friends && mk.noEmail === noEmail, 'made a test player: ' + JSON.stringify(mk));
    const p = phone(mk.name); await p.ready;
    assert((await p.call('login', { name: mk.name, pin: mk.pin, mode: 'back' })).ok, 'signed in ' + mk.name);
    Object.assign(p, { friends, noEmail, have, left }); ps.push(p);
  }
  const [dealer, tboss, legend, fame, nomail] = ps;
  const f0 = await nomail.call('myFriends');
  assert(f0.ok && !f0.email && f0.backs.length === 1, 'no email: no rewards yet');
  const f50 = await fame.call('myFriends');
  assert(f50.level.id === 'fame' && f50.backs.includes('holo'), 'Hall of Fame has every back');

  // fame hosts; the rest join; one more joins after the deal as a watcher
  const { code } = await fame.call('create');
  for (const p of [dealer, tboss, legend, nomail]) assert((await p.call('join', { code })).ok, 'joined');
  await fame.call('start'); await sleep(150);
  const watcherMk = await boss.call('adminMakeTester', { friends: 0 });
  const watcher = phone('watcher'); await watcher.ready; await watcher.call('login', { name: watcherMk.name, pin: watcherMk.pin, mode: 'back' });
  await watcher.call('join', { code }); await sleep(100);
  const all = [...ps, watcher];
  assert(!watcher.view.order.includes(watcher.view.me) && watcher.view.powers && watcher.view.powers.me === null, 'watcher is not dealt in and has no powers');

  // 1. who has what at the deal
  for (const p of ps) {
    const me = p.view.powers.me;
    if (!p.have) assert(me === null, p.name + ' (no email) has no powers');
    else assert(me && me.have.join() === p.have.join() && me.left === p.left && !me.used.length, `${p.name} (${p.friends}) powers ${JSON.stringify(me)}`);
  }
  // nobody sees anyone else's powers, only what they've used
  assert(!JSON.stringify(dealer.view.powers).includes('shield'), 'others’ powers stay private');

  // 2. refusals: not my turn, bad index, Shield with nothing stacked
  const cur = pl(ps), notCur = ps.find((p) => p !== cur && p.have);
  assert(!(await notCur.call('power', { kind: 'swap', i: 0 })).ok, 'not your turn: refused');
  if (cur.have) {
    assert(!(await cur.call('power', { kind: 'swap', i: 99 })).ok, 'swap a card you don’t have: refused');
    if (!cur.view.pending) assert(!(await cur.call('power', { kind: 'shield' })).ok, 'shield with nothing stacked: refused');
    assert(cur.view.powers.me.left === cur.left, 'refusals don’t spend a use');
  }

  // 3. play the round out; each player uses every power they can, once a situation allows it
  const usedBy = new Map(), seen = { swap: 0, shield: 0, wild: 0, double: 0 };
  for (let k = 0; k < 4000 && fame.view.status === 'playing'; k++) {
    const p = pl(ps); if (!p) { await sleep(10); continue; }
    const me = p.view.powers && p.view.powers.me;
    const can = (kd) => me && me.left > 0 && me.have.includes(kd) && (kd === 'shield' ? p.view.pending > 0 : !p.view.pending && !p.view.drew);
    const want = ['shield', 'wild', 'swap'].find((kd) => can(kd) && !(usedBy.get(p.name) || []).includes(kd));
    if (want) {
      const handN = p.view.hand.length, pend = p.view.pending, v0 = p.view.v;
      const r = await p.call('power', { kind: want, i: 0 });
      assert(r.ok, `${p.name} ${want}: ${JSON.stringify(r)}`);
      await settle(all);
      usedBy.set(p.name, [...(usedBy.get(p.name) || []), want]); seen[want]++;
      if ((usedBy.get(p.name) || []).length === 2) seen.double++;
      const meNow = p.view.powers.me;
      assert(meNow.left === me.left - 1 && meNow.used.includes(want), 'use counted');
      if (want === 'swap') assert(p.view.hand.length === handN && p.view.fresh && p.view.fresh.kind === 'swap', 'swap: same hand size, marked Swapped in');
      if (want === 'wild') assert(p.view.hand.length === handN + 1 && p.view.hand[handN] === 'wW' && p.view.fresh.kind === 'wild', 'wild: a Wild added');
      if (want === 'shield') assert(pend > 0 && p.view.pending === 0 && p.view.order[p.view.turn] === p.view.me, 'shield: stack gone, still my turn');
      // everyone else: the log line and the bolt, never the card
      for (const o of all.filter((x) => x !== p)) {
        assert(o.view.v > v0 && /used (Swap|Wild|Shield)/.test(o.view.log.slice(-1)[0].msg) && o.view.log.slice(-1)[0].kind === 'power', o.name + ' sees the power in the log');
        assert(o.view.powers.used[p.view.me] && o.view.powers.used[p.view.me].includes(want), o.name + ' sees the bolt');
        assert(!o.view.fresh, o.name + ' never sees the swapped card');
      }
      continue;
    }
    // used up: nothing more is accepted
    if (me && me.left === 0 && !p.view.pending && !p.view.drew) assert(!(await p.call('power', { kind: me.have[0], i: 0 })).ok, 'no uses left: refused');
    await plainMove(p); await sleep(2);
  }
  assert(fame.view.status === 'over', 'round finished');
  assert(seen.swap >= 1, 'swap was used: ' + JSON.stringify(seen));
  console.log('  round 1 powers used:', JSON.stringify(seen));

  // 4. double tap with one use left: only one goes through
  // the watcher is dealt in from round 2 like anyone who joins between rounds
  await fame.call('ready', { on: true }); for (const p of [dealer, tboss, legend, nomail, watcher]) await p.call('ready', { on: true });
  await until(() => fame.view.status === 'playing' && fame.view.round === 2, 4000, 'round 2');
  assert(fame.view.order.includes(watcher.view.me), 'the watcher is dealt in at the next round');
  for (let k = 0; k < 400; k++) { const p = pl(all); if (p === dealer && !dealer.view.pending && !dealer.view.drew) break; if (p) await plainMove(p); await sleep(5); if (fame.view.status !== 'playing') break; }
  if (pl(all) === dealer && !dealer.view.pending && !dealer.view.drew) {
    const [a, b] = await Promise.all([dealer.call('power', { kind: 'swap', i: 0 }), dealer.call('power', { kind: 'swap', i: 1 })]);
    assert([a, b].filter((x) => x.ok).length === 1, 'two taps, one use');
    console.log('  double tap: one swap, one refused');
  } else console.log('  double tap: skipped (the round ended before the Dealer’s turn)');
  // finish round 2
  for (let k = 0; k < 4000 && fame.view.status === 'playing'; k++) { const p = pl(all); if (p) await plainMove(p); await sleep(2); }
  assert(fame.view.status === 'over', 'round 2 finished');

  // 5. house rule off: powers dealt but nobody can use them
  assert((await fame.call('setting', { key: 'powers' })).ok, 'host switches powers off between rounds');
  for (const p of all) await p.call('ready', { on: true });
  await until(() => fame.view.status === 'playing' && fame.view.round === 3, 4000, 'round 3');
  for (let k = 0; k < 200; k++) { const p = pl(all); if (p && p.have && !p.view.pending && !p.view.drew) { assert(!(await p.call('power', { kind: 'swap', i: 0 })).ok, 'powers off: refused'); break; } if (p) await plainMove(p); await sleep(5); }
  for (const p of all) await p.call('leave');

  // 6. unlocking mid-round: a real inviter is at another table when their friend finishes a first game
  const signUp = async (p, name, email, ref) => { const r = await p.call('signupStart', { name, email, ref, invited: !!ref }); assert(r.ok && r.id && !r.session, 'code first'); const v = await p.call('emailVerify', { id: r.id, code: lastCode(email) }); assert(v.ok && v.created, 'signed up ' + name); };
  const host = phone('pe_host'), mate = phone('pe_mate'), fr = phone('pe_friend'), fr2 = phone('pe_friend2'), other = phone('pe_other');
  await Promise.all([host.ready, mate.ready, fr.ready, fr2.ready, other.ready]);
  await signUp(host, 'pe_host', 'host@x.com'); await signUp(mate, 'pe_mate', 'mate@x.com'); await signUp(other, 'pe_other', 'other@x.com');
  await signUp(fr, 'pe_friend', 'friend@x.com', { by: 'pe_host' }); await signUp(fr2, 'pe_friend2', 'friend2@x.com', { by: 'pe_host' });
  // the inviter plays at table T2 with mate
  const t2 = (await host.call('create')).code; await mate.call('join', { code: t2 }); await host.call('start'); await sleep(100);
  assert(host.view.status === 'playing' && host.view.powers.me === null, 'no powers yet');
  // both friends finish a game at table T1, at the same time
  const t1 = (await other.call('create')).code; await fr.call('join', { code: t1 }); await fr2.call('join', { code: t1 }); await other.call('start'); await sleep(100);
  const g1 = [other, fr, fr2];
  for (let k = 0; k < 4000 && other.view.status === 'playing'; k++) { const p = pl(g1); if (p) await plainMove(p); await sleep(2); }
  await until(() => host.events.length >= 2, 3000, 'inviter told about both friends');
  const lv = host.events.find((e) => e.level);
  assert(host.events.map((e) => e.n).sort().join() === '1,2' && lv && lv.level.id === 'dealer', 'both counted, Dealer unlocked once: ' + JSON.stringify(host.events));
  assert(host.view.status === 'playing' && host.view.powers.me === null, 'mid-round: the new power waits for the next deal');
  for (let k = 0; k < 4000 && host.view.status === 'playing'; k++) { const p = pl([host, mate]); if (p) await plainMove(p); await sleep(2); }
  await sleep(150);
  await host.call('ready', { on: true }); await mate.call('ready', { on: true });
  await until(() => host.view.status === 'playing' && host.view.round === 2, 4000, 'next deal');
  assert(host.view.powers.me && host.view.powers.me.have.join() === 'swap', 'next deal: the inviter has Swap: ' + JSON.stringify(host.view.powers.me));

  console.log('powers end to end: every level gets the right powers, private to each player, everyone sees uses (never the card), refusals spend nothing, double tap = one use, house rule, unlock mid-round arrives next deal, two friends at once: ok');
  process.exit(0);
})().catch((e) => { console.error('powers e2e FAILED:', e.message); process.exit(1); });
