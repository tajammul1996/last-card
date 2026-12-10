// Play now with a friend: "Send" while we look for players holds a seat for up to QUICK_HOLD_MS; the friend who
// taps the link takes it and the deal starts; Start now skips the wait; an expired hold goes to a computer player.
// A friend who arrives mid-round watches, and takes a computer player's seat when the round ends.
// Each invite moment is counted with its own source.
Object.assign(process.env, { PORT: '3965', RATE_LIMIT: '100000', EMAIL_TEST: '1', QUICK_WAIT_MS: '400', QUICK_COUNT_MS: '200', QUICK_HOLD_MS: '4000', BOT_SPEED: '0.02', READY_DEAL_MS: '300', POSTHOG_KEY: 'phc_test', ANALYTICS_MEMORY: '1' });
delete process.env.REDIS_URL; delete process.env.STORE_URL; delete process.env.PLAY_FIRST;
const S = require('../server.js');
const Analytics = require('../analytics');
const { io } = require('socket.io-client');
const URL = 'http://localhost:3965', sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error(m); };
const ok = (m) => console.log('  ok ' + m);
const tok = () => Math.random().toString(36).slice(2).padEnd(12, 'x') + Math.random().toString(36).slice(2, 10);
const until = async (fn, ms, what) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await sleep(25); } throw new Error('timed out: ' + what); };
const ev = (name, who) => Analytics.memory.filter((e) => e.event === name && (!who || e.distinctId === who));

async function player(name) {
  const s = io(URL, { transports: ['websocket'], forceNew: true });
  const p = { s, name, call: (e, d) => new Promise((r) => s.emit(e, d || {}, r)) };
  s.on('state', (v) => { p.view = v; });
  await new Promise((r) => s.on('connect', r));
  await p.call('hello', { token: tok() });
  const l = await p.call('login', { name, mode: 'guest' });
  assert(l.ok, 'login ' + name + ': ' + JSON.stringify(l));
  return p;
}
const tableOf = (p) => S.tables.get(p.view.code);
const bots = (t) => [...t.players.values()].filter((x) => x.bot);
const people = (t) => [...t.players.values()].filter((x) => !x.bot);

(async () => {
  await S.ready;

  // 1. Send while looking: a seat is held, then the friend takes it and the deal starts
  const amy = await player('fs_amy');
  assert((await amy.call('playNow')).ok, 'play now');
  await until(() => amy.view && amy.view.quick, 2000, 'finding players');
  await amy.call('shared', { method: 'whatsapp', from: 'seat_waiting', link: 'x' });
  const h = await amy.call('holdSeat');
  assert(h.ok && h.hold > Date.now(), 'seat held: ' + JSON.stringify(h));
  await until(() => amy.view.quick && amy.view.quick.hold, 1000, 'the view says held');
  const t1 = tableOf(amy);
  await sleep(900); // past the normal wait: computer players fill in, but one seat stays free
  assert(t1.s.status === 'lobby' && t1.players.size <= 3, 'the held seat stays free: ' + t1.players.size);
  const bea = await player('fs_bea');
  const j = await bea.call('join', { code: t1.code });
  assert(j.ok, 'friend joins: ' + JSON.stringify(j));
  await until(() => t1.s.status === 'playing', 4000, 'dealt after the friend arrived');
  assert(people(t1).every((p) => t1.s.order.includes(p.id)) && t1.s.order.length === 4 && bots(t1).length === 2, 'both people dealt in, two computer players');
  const st = ev('play_now_started').filter((e) => e.properties.held_seat);
  assert(st.length && st.every((e) => e.properties.friend_came === true), 'play_now_started says a friend came: ' + JSON.stringify(st.map((e) => e.properties)));
  assert(ev('seat_held').length === 1, 'seat_held counted');
  ok('Send holds a seat; the friend takes it and the deal starts');

  // 2. Start now skips the wait
  const cal = await player('fs_cal');
  await cal.call('playNow'); await until(() => cal.view && cal.view.quick, 2000, 'finding (cal)');
  await cal.call('holdSeat');
  const t2 = tableOf(cal);
  const sn = await cal.call('startNow');
  assert(sn.ok, 'start now');
  await until(() => t2.s.status === 'playing', 2000, 'dealt after Start now');
  assert(t2.s.order.length === 4 && bots(t2).length === 3, 'computer players fill every other seat');
  ok('Start now deals straight away');

  // 3. a hold nobody uses ends with a computer player in the seat
  const dan = await player('fs_dan');
  await dan.call('playNow'); await until(() => dan.view && dan.view.quick, 2000, 'finding (dan)');
  await dan.call('holdSeat');
  const t3 = tableOf(dan);
  await until(() => t3.s.status === 'playing', 7000, 'dealt when the hold ran out');
  assert(t3.s.order.length === 4, 'four at the table');
  ok('an unused hold goes to a computer player');

  // 4. a friend who comes mid-round watches, then takes a computer player's seat next round
  const eve = await player('fs_eve');
  await eve.call('playNow'); await until(() => eve.view && eve.view.status === 'playing', 4000, 'eve dealt');
  const t4 = tableOf(eve);
  await eve.call('shared', { method: 'whatsapp', from: 'seat_game', link: 'x' });
  const fay = await player('fs_fay');
  assert((await fay.call('join', { code: t4.code })).ok, 'fay joins mid-round');
  const fayId = [...t4.players.values()].find((p) => p.name === 'fs_fay').id;
  assert(!t4.s.order.includes(fayId), 'fay watches this round');
  // end the round: eve plays her last card
  const me = eve.view.me;
  t4.s.hands[me] = ['r9']; t4.s.discard.push('r3'); t4.s.color = 'r'; t4.s.pending = 0; t4.s.drew = false; t4.s.turn = t4.s.order.indexOf(me); t4.s.turnAt = Date.now(); S._broadcast(t4);
  await until(() => eve.view.hand && eve.view.hand.length === 1 && eve.view.order[eve.view.turn] === me, 3000, 'rigged');
  assert((await eve.call('play', { i: 0, color: 'r', called: true })).ok, 'last card');
  await until(() => t4.s.status === 'over', 3000, 'round over');
  await until(() => bots(t4).length === 2, 4000, 'a computer player leaves to make room');
  await eve.call('ready'); await fay.call('ready');
  await until(() => t4.s.status === 'playing' && t4.s.round === 2, 8000, 'round 2 dealt');
  assert(t4.s.order.includes(fayId) && t4.s.order.length === 4, 'fay has a seat: ' + t4.s.order.length);
  ok('a friend who arrives mid-round takes a computer player’s seat next round');

  // 5. each invite moment has its own source
  const from = ev('invite_shared').map((e) => e.properties.from);
  assert(from.includes('seat_waiting') && from.includes('seat_game'), 'sources: ' + from.join(','));
  ok('invites from the waiting screen and the game are counted separately');

  console.log('friend-seat: all good');
  process.exit(0);
})().catch((e) => { console.error('friend-seat FAILED:', e.message); process.exit(1); });
