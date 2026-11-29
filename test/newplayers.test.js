// Admin "New players": everyone who made an account recently, newest first, including accounts made
// before the list existed (they're picked up once from a scan). Only admins can see it.
process.env.PORT = 3990;
process.env.RATE_LIMIT = 100000;
process.env.ADMIN_NAMES = 'np_boss';
delete process.env.REDIS_URL; delete process.env.STORE_URL;
const Accounts = require('../accounts.js');
const { ready } = require('../server.js');
const { io } = require('socket.io-client');
const URL = 'http://localhost:3990';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tok = () => Math.random().toString(36).slice(2).padEnd(12, 'x') + Math.random().toString(36).slice(2, 10);
const assert = (c, m) => { if (!c) throw new Error(m); };
function phone(name) {
  const s = io(URL, { transports: ['websocket'], forceNew: true });
  const p = { s, name };
  p.call = (ev, d) => new Promise((r) => s.emit(ev, d || {}, r));
  p.ready = new Promise((r) => s.on('connect', async () => { await p.call('hello', { token: tok() }); await p.call('login', { name, mode: 'guest' }); r(); }));
  return p;
}
(async () => {
  await ready;
  await Accounts._legacy('np_old'); // an account from before the list existed
  const [boss, a, b] = [phone('np_boss'), phone('np_amy'), phone('np_ben')];
  await Promise.all([boss.ready, a.ready, b.ready]);
  // amy and ben play a round
  const { code } = await a.call('create'); await b.call('join', { code }); await a.call('start'); await sleep(50);

  const no = await a.call('adminNewPlayers', { days: 7 });
  assert(!no.ok && no.error === 'Not allowed.', 'players must not see the list');

  const r = await boss.call('adminNewPlayers', { days: 7 });
  assert(r.ok && r.days === 7, 'admin gets the list');
  const names = r.list.map((x) => x.name);
  assert(names.includes('np_amy') && names.includes('np_ben'), 'new accounts listed: ' + names);
  assert(names.includes('np_old'), 'older accounts picked up by the scan');
  assert(!names.includes('np_boss'), 'admins left out');
  assert(r.list.every((x, i, l) => i === 0 || l[i - 1].joined >= x.joined), 'newest first');
  const amy = r.list.find((x) => x.name === 'np_amy');
  assert(amy.protect === 'none' && amy.games === 0 && typeof amy.activeDays === 'number', 'details: ' + JSON.stringify(amy));
  assert(r.list.find((x) => x.name === 'np_old').protect === 'pin', 'pin accounts marked');
  assert(!JSON.stringify(r.list).includes('salt') && !JSON.stringify(r.list).includes('hash'), 'no secrets sent');

  const bad = await boss.call('adminNewPlayers', { days: 9999 });
  assert(bad.ok && bad.days === 7, 'odd day counts fall back to 7');
  const m = await boss.call('adminNewPlayers', { days: 30 });
  assert(m.ok && m.days === 30 && m.list.length === r.list.length, '30 days works');

  console.log('new players: admin only, newest first, older accounts back-filled, admins left out, no secrets: ok');
  process.exit(0);
})().catch((e) => { console.error('new players test FAILED:', e.message); process.exit(1); });
