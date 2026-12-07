// Ranks list everyone who finishes a round, Play now included: a round a computer player wins still counts as a
// game played for the people in it (no win, and no "+1" chip), so a Play now player shows up even before their
// first win. Computer players never appear. A person's win counts as before.
process.env.PORT = 3975;
process.env.RATE_LIMIT = 100000;
process.env.QUICK_WAIT_MS = 200;
process.env.QUICK_COUNT_MS = 100;
process.env.BOT_SPEED = 0.02;
process.env.READY_DEAL_MS = 200;
delete process.env.REDIS_URL; delete process.env.STORE_URL; delete process.env.POSTHOG_KEY;
const S = require('../server.js');
const Bots = require('../bots.js');
const { io } = require('socket.io-client');
const URL = 'http://localhost:3975';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tok = () => Math.random().toString(36).slice(2).padEnd(12, 'x') + Math.random().toString(36).slice(2, 10);
const assert = (c, m) => { if (!c) throw new Error(m); };
const until = async (fn, ms, what) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await sleep(20); } throw new Error('timed out: ' + what); };

(async () => {
  await S.ready;
  const s = io(URL, { transports: ['websocket'], forceNew: true });
  const p = { recorded: [] };
  const call = (ev, d) => new Promise((r) => s.emit(ev, d || {}, r));
  s.on('state', (v) => { p.view = v; });
  s.on('recorded', (m) => p.recorded.push(m));
  await new Promise((r) => s.on('connect', r));
  await call('hello', { token: tok() });
  await call('login', { name: 'rk_amy', mode: 'guest' });
  const r = await call('playNow');
  assert(r.ok, 'play now');
  await until(() => p.view && p.view.status === 'playing', 5000, 'dealt');
  const t = S.tables.get(r.code), st = t.s, me = p.view.me;

  // round 1: the computer player whose turn is next has one playable card left, and plays it
  const botId = st.order.find((id) => id !== me);
  for (const id of st.order) st.hands[id] = id === botId ? ['r9'] : ['b1', 'b2', 'b3', 'g4', 'y5'];
  st.discard.push('r3'); st.color = 'r'; st.pending = 0; st.drew = false; st.turn = st.order.indexOf(botId); st.turnAt = Date.now();
  st.v++; S._broadcast(t);
  await until(() => st.status === 'over', 15000, 'computer player goes out');
  assert(st.winner === botId, 'a computer player won');
  await sleep(300);
  let lb = await call('leaderboard', { game: 'all' });
  let mine = lb.rows.find((x) => x.name === 'rk_amy');
  assert(mine && mine.wins === 0 && mine.played === 1, 'the round I played counts, with no win: ' + JSON.stringify(mine));
  assert(!lb.rows.some((x) => Bots.NAME_SET.has(x.name)), 'computer players never on Ranks');
  assert(p.recorded.length === 0, 'no "+1" chip when a computer player won');
  const wk = await call('leaderboard', { game: 'all', period: 'week' });
  assert(wk.rows.some((x) => x.name === 'rk_amy' && x.played === 1), 'on this week’s board too');
  console.log('ok · a Play now round a computer player won puts me on Ranks: 0 wins, 1 played');

  // round 2: I go out, and that counts as a win as before
  await call('ready', { on: true });
  await until(() => st.status === 'playing' && st.round === 2, 8000, 'round 2');
  for (const id of st.order) st.hands[id] = id === me ? ['r9'] : ['b1', 'b2', 'b3', 'g4', 'y5'];
  st.discard.push('r3'); st.color = 'r'; st.pending = 0; st.drew = false; st.turn = st.order.indexOf(me); st.turnAt = Date.now();
  st.v++; S._broadcast(t);
  await until(() => p.view.order[p.view.turn] === me && p.view.hand.length === 1, 3000, 'my turn');
  await call('play', { i: 0, called: true });
  await until(() => st.status === 'over', 3000, 'I go out');
  await until(() => p.recorded.length === 1, 3000, '+1 chip');
  lb = await call('leaderboard', { game: 'all' });
  mine = lb.rows.find((x) => x.name === 'rk_amy');
  assert(mine.wins === 1 && mine.played === 2, 'my win counts: ' + JSON.stringify(mine));
  console.log('ok · my own win counts as before, with the +1 chip');
  console.log('ranks: all passed');
  process.exit(0);
})().catch((e) => { console.error('ranks FAILED:', e.message); process.exit(1); });
