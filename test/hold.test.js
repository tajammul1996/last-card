// Losing signal on your turn: the turn is held, then skipped for you (nobody presses Skip),
// others see when it will happen, and when you come back you're told and your cards are safe.
process.env.PORT = 3992;
process.env.RATE_LIMIT = 100000;
process.env.HOLD_MS = '900';
process.env.OFF_SKIP_MS = '300';
process.env.DEAL_MS = '0'; // this is about holding a turn, not the deal animation
delete process.env.REDIS_URL; delete process.env.STORE_URL;
const { ready } = require('../server.js');
const { io } = require('socket.io-client');
const URL = 'http://localhost:3992';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tok = () => Math.random().toString(36).slice(2).padEnd(12, 'x') + Math.random().toString(36).slice(2, 10);
const assert = (c, m) => { if (!c) throw new Error(m); };
function phone(name, token, session) {
  const s = io(URL, { transports: ['websocket'], forceNew: true });
  const p = { s, name, token: token || tok(), session };
  s.on('state', (v) => { p.view = v; });
  p.call = (ev, d) => new Promise((r) => s.emit(ev, d || {}, r));
  p.ready = new Promise((r) => s.on('connect', async () => {
    await p.call('hello', { token: p.token, session: p.session });
    if (!p.session) { const l = await p.call('login', { name, mode: 'guest' }); p.session = l.session; }
    r();
  }));
  return p;
}
const nameOf = (v, id) => (v.players.find((x) => x.id === id) || {}).name;
(async () => {
  await ready;
  const [a, b, c] = [phone('hold_a'), phone('hold_b'), phone('hold_c')];
  await Promise.all([a.ready, b.ready, c.ready]);
  const { code } = await a.call('create');
  await b.call('join', { code }); await c.call('join', { code });
  await a.call('start'); await sleep(80);
  const by = { hold_a: a, hold_b: b, hold_c: c };
  const curName = () => nameOf(a.view, a.view.order[a.view.turn]);
  const victim = by[curName()], others = [a, b, c].filter((p) => p !== victim);
  const hand = victim.view.hand.length, turnAt = a.view.turnAt;

  // the player whose turn it is drops
  victim.s.disconnect(); await sleep(120);
  const w = others[0].view;
  assert(w.order[w.turn] === victim.view.me, 'still their turn right after dropping');
  assert(w.skipAt > Date.now() && w.skipAt - Date.now() <= 900, 'others see when the skip will happen');
  assert(!w.players.find((x) => x.name === victim.name).online, 'shown offline');
  await sleep(1000);
  const w2 = others[0].view;
  assert(w2.turnAt !== turnAt && w2.order[w2.turn] !== victim.view.me, 'skipped for them without anyone pressing Skip');
  assert(/offline and got skipped/.test(w2.log[w2.log.length - 1].msg), 'log says why');
  assert(!w2.skipAt, 'no countdown once skipped');

  // back on the same seat: told once, cards safe
  const back = phone(victim.name, victim.token, victim.session);
  await back.ready; const oa = await back.call('open', { code }); await sleep(120); if (!back.view) console.log('open ack', JSON.stringify(oa));
  const m = back.view.missed;
  assert(m && m.skips >= 1 && m.away >= 900, 'told they were skipped and for how long: ' + JSON.stringify(m));
  assert(back.view.hand.length === hand + (m.took || 0), 'cards as they left them');
  await back.call('seenMissed'); await sleep(60);
  assert(!back.view.missed, 'cleared once seen');

  // someone online but slow is never skipped automatically
  const cur2 = by[curName()] || back; const t2 = a.view.turnAt;
  await sleep(600);
  assert(a.view.turnAt === t2, 'an online player keeps their turn');
  console.log('hold test passed');
  process.exit(0);
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
