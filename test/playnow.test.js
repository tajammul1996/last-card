// Play now: real people first, then computer players who play like people. Wins against them count; theirs don't.
process.env.PORT = 3987;
process.env.RATE_LIMIT = 100000;
process.env.QUICK_WAIT_MS = 1500;
process.env.QUICK_COUNT_MS = 300;
process.env.BOT_SPEED = 0.02;
process.env.READY_DEAL_MS = 300;
process.env.ADMIN_NAMES = 'pn_boss';
delete process.env.REDIS_URL; delete process.env.STORE_URL;
const { ready, tables } = require('../server.js');
const { io } = require('socket.io-client');
const E = require('../public/engine.js');
const Bots = require('../bots.js');
const URL = 'http://localhost:3987';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tok = () => Math.random().toString(36).slice(2).padEnd(12, 'x') + Math.random().toString(36).slice(2, 10);
const assert = (c, m) => { if (!c) throw new Error(m); };
function phone(token) {
  const s = io(URL, { transports: ['websocket'], forceNew: true });
  const p = { s, recorded: [], reacts: [], token: token || tok() };
  p.call = (ev, d) => new Promise((r) => s.emit(ev, d || {}, r));
  s.on('state', (v) => { p.view = v; });
  s.on('recorded', (m) => p.recorded.push(m));
  s.on('react', (m) => p.reacts.push(m));
  p.ready = new Promise((r) => s.on('connect', async () => { p.hello = await p.call('hello', { token: p.token, session: p.session }); r(); }));
  return p;
}
const until = async (fn, ms = 8000, what = 'condition') => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return; await sleep(20); } throw new Error('timed out: ' + what); };
// play my turns with a simple strategy until the round ends
async function playOut(people, ms = 60000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = people[0].view; if (!v || v.status !== 'playing') return;
    const p = people.find((x) => x.view && x.view.status === 'playing' && x.view.order[x.view.turn] === x.view.me);
    if (p) {
      const w = p.view, R = { discard: [w.top], color: w.color, pending: w.pending };
      const ok = w.hand.map((_, k) => k).filter((k) => (!w.drew || k === w.hand.length - 1) && E.canPlay(w.hand[k], R));
      if (ok.length) await p.call('play', { i: ok[0], color: 'g', called: true }); else if (w.drew) await p.call('pass'); else await p.call('draw');
    }
    await sleep(5);
  }
  throw new Error('round did not finish');
}
(async () => {
  await ready;
  // the brain on its own: picks real moves, human-ish delays, skill from form
  const s0 = { status: 'playing', order: ['a', 'b'], turn: 0, dir: 1, hands: { a: ['r5', 'y7', 'wW'], b: ['g1'] }, discard: ['r2'], color: 'r', pending: 0, deck: ['b1'], settings: { stack: true } };
  const m0 = Bots.choose(s0, 'a', { style: 'steady' }, 0.5);
  assert(m0.type === 'play' && m0.i === 0, 'plays a matching card and keeps the Wild: ' + JSON.stringify(m0));
  const ds = Array.from({ length: 200 }, () => Bots.delay(s0, 'a', { style: 'steady' }, m0));
  assert(Math.min(...ds) >= 800 && Math.max(...ds) <= 12000 && new Set(ds).size > 150, 'varied human pace');
  assert(Bots.skillFor(['WWWWWWWWLW']) > 0.7 && Bots.skillFor(['LLLLLLLLWL']) < 0.35 && Bots.skillFor([]) === 0.2 && Bots.skillFor(['WL']) === 0.2, 'skill follows form; new players (under 3 games) get the gentle level');
  assert(new Set(Bots.pick(3, new Set(), null).map((b) => b.name)).size === 3, 'three different players');

  const boss = phone(), A = phone(), B = phone(), C = phone(), D = phone();
  await Promise.all([boss.ready, A.ready, B.ready, C.ready, D.ready]);
  await boss.call('login', { name: 'pn_boss', mode: 'guest' });
  for (const [p, n] of [[A, 'pn_amy'], [B, 'pn_ben'], [C, 'pn_cat'], [D, 'pn_dan']]) p.session = (await p.call('login', { name: n, mode: 'guest' })).session;

  // 1. alone: seats fill with computer players, then it deals
  let r = await A.call('playNow');
  assert(r.ok && r.code, 'play now: ' + JSON.stringify(r));
  await until(() => A.view && A.view.quick, 2000, 'finding view');
  assert(A.view.pn && A.view.quick.seats === 4 && A.view.players.length === 1, 'finding players, alone at first');
  await until(() => A.view.status === 'playing', 5000, 'dealt');
  const v = A.view;
  assert(v.order.length === 4 && v.players.length === 4, '4 seats: ' + v.order.length);
  const others = v.players.filter((p) => p.id !== v.me);
  assert(others.every((p) => Bots.NAME_SET.has(p.name) && p.online && p.signedIn && !('bot' in p)), 'they look like signed-in people online: ' + JSON.stringify(others));
  assert(!JSON.stringify(v).includes('"bot"') && !JSON.stringify(v).includes('stay'), 'nothing in the view gives them away');

  // 2. play it out; computer players move by themselves
  await playOut([A]);
  await until(() => A.view.status === 'over', 4000, 'round over');
  const won = A.view.winner === A.view.me;
  await sleep(300);
  const lb = await A.call('leaderboard', { game: 'all' });
  const names = lb.rows.map((x) => x.name);
  assert(!names.some((n) => Bots.NAME_SET.has(n)), 'computer players never in Ranks');
  if (won) assert(A.recorded.length === 1 && A.recorded[0].rank && names.includes('pn_amy'), 'my win counts, with my rank this week');
  else {
    const mine = lb.rows.find((x) => x.name === 'pn_amy');
    assert(A.recorded.length === 0 && mine && mine.wins === 0 && mine.played === 1, 'a computer player won: no win and no +1 chip, but the round I played puts me on Ranks: ' + JSON.stringify(mine));
  }
  console.log('  round 1:', won ? 'person won, recorded' : 'computer player won: my game counted, no win');

  // 3. next round: they tap in once I do; it deals itself
  await A.call('ready', { on: true });
  await until(() => A.view.status === 'playing' && A.view.round === 2, 8000, 'round 2 dealt');
  assert(A.view.order.length === 4, 'four again in round 2');

  // 4. gone offline: everything waits for the person
  const t = tables.get(r.code);
  A.s.disconnect(); await sleep(200);
  const v1 = t.s.v; await sleep(1200);
  assert(t.s.v === v1, 'no moves while nobody is here');
  // the table is closed when the last person leaves for good
  const A2 = phone(A.token); A2.session = A.session; await A2.ready;
  const j = await A2.call('join', { code: r.code }); assert(j.ok, 'back in: ' + JSON.stringify(j));
  await A2.call('leave'); await sleep(100);
  assert(!tables.has(r.code), 'table closed once no people are left');

  // 5. two people tapping together land at the same table; a computer player makes room
  const rb = await B.call('playNow'); await sleep(50); const rc = await C.call('playNow');
  assert(rb.code === rc.code, 'same table');
  await until(() => B.view.status === 'playing', 5000, 'B dealt');
  const people = B.view.players.filter((p) => !Bots.NAME_SET.has(p.name)).length;
  assert(people === 2 && B.view.order.length === 4, '2 people + 2 computer players');
  await playOut([B, C]);
  await until(() => B.view.status === 'over', 4000, 'over');
  const ad = await boss.call('adminOverview');
  const row = ad.tables.find((x) => x.code === rb.code);
  assert(row && row.players.filter((p) => / · computer$/.test(p.name)).length === 2, 'admin sees which are computer players');
  await B.call('leave'); await C.call('leave');

  // 6. cancel while finding
  const rd = await D.call('playNow'); await D.call('leave'); await sleep(50);
  assert(!tables.has(rd.code), 'cancel closes it');

  // 7. own table, nobody came: fill the seats
  await D.call('create'); await sleep(50);
  assert((await D.call('fillSeats')).ok, 'fill seats');
  await until(() => D.view.status === 'playing', 9000, 'own table dealt');
  assert(D.view.order.length === 4 && !D.view.pn, 'own table, 4 seats');

  // house rule "Fill empty seats with players online": the lonely-lobby button switched it on at D's table
  const ownCode = D.view.code, t3 = tables.get(ownCode);
  assert(t3.s.settings.fill === true && D.view.settings.fill === true, 'filling is on, and everyone can see it');
  await playOut([D]); await until(() => D.view.status === 'over', 4000, 'own table round over');
  for (const [p, n] of [[B, 'pn_ben'], [C, 'pn_cat']]) assert((await p.call('join', { code: ownCode })).ok, n + ' joins');
  const comp = () => D.view.players.filter((p) => Bots.NAME_SET.has(p.name)).length;
  await D.call('ready', { on: true }); await B.call('ready', { on: true }); await C.call('ready', { on: true });
  await until(() => D.view.status === 'playing' && D.view.round === 2, 8000, 'own table round 2');
  assert(D.view.order.length === 4 && comp() === 1, 'friends took two seats; one stays filled: ' + comp());
  assert(!(await B.call('setting', { key: 'fill' })).ok, 'only the host can change it');
  // the host switches it off mid-round: nothing changes until the round ends, then they leave
  assert((await D.call('setting', { key: 'fill' })).ok && D.view.settings.fill === false, 'switched off');
  assert(comp() === 1 && D.view.order.length === 4, 'mid-round: nobody is pulled out');
  await playOut([D, B, C]); await until(() => D.view.status === 'over', 4000, 'round 2 over');
  await until(() => comp() === 0, 4000, 'they leave once the round is over');
  await D.call('ready', { on: true }); await B.call('ready', { on: true }); await C.call('ready', { on: true });
  await until(() => D.view.status === 'playing' && D.view.round === 3, 8000, 'round 3');
  assert(comp() === 0 && D.view.order.length === 3 && !t3.botMode, 'round 3: friends only');
  for (const p of [B, C, D]) await p.call('leave');

  // a friends' table never gets them unless the host asks
  const F = phone(), G2 = phone(); await Promise.all([F.ready, G2.ready]);
  F.session = (await F.call('login', { name: 'pn_fay', mode: 'guest' })).session; G2.session = (await G2.call('login', { name: 'pn_gus', mode: 'guest' })).session;
  const fc = (await F.call('create')).code; await G2.call('join', { code: fc }); await sleep(50);
  assert(!F.view.settings.fill, 'off by default at a friends’ table');
  await F.call('start'); await sleep(100);
  assert(F.view.order.length === 2, 'two friends, two seats');
  await playOut([F, G2]); await F.call('ready', { on: true }); await G2.call('ready', { on: true });
  await until(() => F.view.status === 'playing' && F.view.round === 2, 8000, 'friends round 2');
  assert(F.view.order.length === 2 && !F.view.players.some((p) => Bots.NAME_SET.has(p.name)), 'still just the two of them');
  await G2.call('leave'); await F.call('leave');
  // switched on in the lobby: the host can deal alone and the empty seats fill at the deal
  await F.call('create'); await sleep(50);
  assert((await F.call('setting', { key: 'fill' })).ok, 'host switches it on');
  assert((await F.call('start')).ok, 'deal alone'); await sleep(100);
  assert(F.view.status === 'playing' && F.view.order.length === 4, 'seats filled at the deal');
  await F.call('leave');
  // Play now tables: always on
  const rp = await G2.call('playNow'); await sleep(50);
  const sp = await G2.call('setting', { key: 'fill' });
  assert(!sp.ok && G2.view.settings.fill === true, 'Play now tables always fill: ' + JSON.stringify(sp));
  await G2.call('leave');

  console.log('play now: smart moves, human pace, skill from form, fills to 4, looks like people, wins count, theirs don’t, waits when you’re away, same table for two, cancel, fill own table, fill house rule (off by default, host only, off = leave after the round, deal alone when on, Play now always on): ok');
  process.exit(0);
})().catch((e) => { console.error('play now test FAILED:', e.message); process.exit(1); });
