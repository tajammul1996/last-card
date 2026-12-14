// Friends: people who finished a round together can ask; the other accepts (declining tells nobody).
// Friends see where each other are (playing, online, offline; "Show when I'm online" off reads as offline),
// opening your table pings them once (in the app if online, at most 3 a day from the same friend, never when muted),
// you can watch a friend's table and ask to be dealt in next round, and unfriend, block and freed names clean up.
// Computer players are never on any list: only signed-in people are recorded as having played together.
Object.assign(process.env, { PORT: '3994', RATE_LIMIT: '100000', EMAIL_TEST: '1', QUICK_WAIT_MS: '300', QUICK_COUNT_MS: '200', BOT_SPEED: '0.02', READY_DEAL_MS: '300', POSTHOG_KEY: 'phc_test', ANALYTICS_MEMORY: '1', EMAIL_GATE: '0', GUEST_HOLD_MS: '2500' });
delete process.env.REDIS_URL; delete process.env.STORE_URL; delete process.env.PLAY_FIRST;
const S = require('../server.js');
const Accounts = require('../accounts.js');
const Mailer = require('../mailer.js');
const Analytics = require('../analytics');
const { io } = require('socket.io-client');
const URL = 'http://localhost:3994', sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error(m); };
const ok = (m) => console.log('  ok ' + m);
const tok = () => Math.random().toString(36).slice(2).padEnd(12, 'x') + Math.random().toString(36).slice(2, 10);
const until = async (fn, ms, what) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await sleep(30); } throw new Error('timed out: ' + what); };
const codeFor = (to) => Mailer.outbox.filter((m) => m.to === to).slice(-1)[0].code;
function client(token) {
  const s = io(URL, { transports: ['websocket'], forceNew: true });
  const p = { s, token: token || tok(), ev: {}, call: (ev, d) => new Promise((r) => s.emit(ev, d || {}, r)) };
  s.on('state', (v) => { p.view = v; });
  for (const e of ['friendRequest', 'friendAccepted', 'friendTable']) s.on(e, (m) => { (p.ev[e] = p.ev[e] || []).push(m); });
  p.ready = new Promise((r) => s.on('connect', async () => { p.hello = await p.call('hello', { token: p.token }); r(); }));
  return p;
}
async function user(name) {
  const c = client(); await c.ready;
  const st = await c.call('signupStart', { name, email: name + '@example.com' });
  c.login = await c.call('emailVerify', { id: st.id, code: codeFor(name + '@example.com') });
  assert(c.login.ok, 'signed up ' + name);
  return c;
}
async function winNow(c) {
  const t = S.tables.get(c.view.code), me = c.view.me;
  t.s.hands[me] = ['r9']; t.s.discard.push('r3'); t.s.color = 'r'; t.s.pending = 0; t.s.drew = false; t.s.turn = t.s.order.indexOf(me); t.s.turnAt = Date.now(); S._broadcast(t);
  await until(() => c.view.hand && c.view.hand.length === 1 && c.view.order[c.view.turn] === me, 3000, 'rigged turn');
  assert((await c.call('play', { i: 0, color: 'r', called: true })).ok, 'played the last card');
  await until(() => c.view.status === 'over', 3000, 'round over');
}
// a friends' table: host opens, the others join, one round is played to the end
async function playTogether(host, others) {
  const cr = await host.call('create', {}); assert(cr.ok, 'table opened');
  for (const o of others) assert((await o.call('join', { code: cr.code })).ok, 'joined');
  await until(() => host.view && host.view.players.length === others.length + 1, 3000, 'all seated');
  assert((await host.call('start')).ok, 'dealt');
  await until(() => host.view.status === 'playing', 3000, 'playing');
  await winNow(host);
  return cr.code;
}
async function closeTable(host) { await host.call('endGame'); await sleep(100); for (const c of [host]) c.view = null; }
const friendsOf = async (c) => (await c.call('friends')).friends.map((f) => f.key).sort().join(',');

(async () => {
  await S.ready;
  const ay = await user('fr_ayesha'), ka = await user('fr_kabir'), me = await user('fr_meera'), zo = await user('fr_zoya');

  // 1. after a round together, each sees the others under "people you played with"; computer players never are
  await playTogether(ay, [ka, me]);
  await closeTable(ay);
  await ay.call('playNow'); await until(() => ay.view && ay.view.status === 'playing', 6000, 'Play now dealt');
  const bots = [...S.tables.get(ay.view.code).players.values()].filter((p) => p.bot);
  assert(bots.length >= 2, 'a Play now table with computer players');
  await winNow(ay); await ay.call('leave'); ay.view = null;
  const pw = await ay.call('playedWith');
  assert(pw.ok && pw.list.map((x) => x.key).sort().join(',') === 'fr_kabir,fr_meera' && pw.list.every((x) => x.state === 'none'), 'played with: the two people, no computer players: ' + JSON.stringify(pw.list));
  for (const b of bots) {
    const r = await ay.call('friendAsk', { key: b.name.toLowerCase() });
    assert(!r.ok, 'a computer player can’t be asked: ' + b.name);
  }
  assert(!(await ay.call('friendAsk', { key: 'fr_zoya' })).ok, 'someone you never played with can’t be asked');
  ok('people you played with: real players only; computer players and strangers can’t be asked');

  // 2. ask, accept: both are friends and both are told
  let r = await ay.call('friendAsk', { key: 'fr_kabir' });
  assert(r.ok && r.state === 'requested', 'requested');
  await until(() => (ka.ev.friendRequest || []).some((x) => x.key === 'fr_ayesha'), 2000, 'kabir told');
  const kf = await ka.call('friends');
  assert(kf.incoming.length === 1 && kf.incoming[0].key === 'fr_ayesha' && kf.friends.length === 0, 'request waiting for kabir');
  assert((await ka.call('friendAnswer', { key: 'fr_ayesha', accept: true })).ok, 'accepted');
  await until(() => (ay.ev.friendAccepted || []).some((x) => x.key === 'fr_kabir'), 2000, 'ayesha told');
  assert(await friendsOf(ay) === 'fr_kabir' && await friendsOf(ka) === 'fr_ayesha', 'friends both ways');
  ok('ask and accept: friends both ways, both told');

  // 3. declining tells nobody; asking each other makes friends at once
  r = await ay.call('friendAsk', { key: 'fr_meera' });
  assert((await me.call('friendAnswer', { key: 'fr_ayesha', accept: false })).ok, 'declined');
  assert(!(ay.ev.friendAccepted || []).some((x) => x.key === 'fr_meera') && (await ay.call('playedWith')).list.find((x) => x.key === 'fr_meera').state === 'requested', 'ayesha still sees Requested; nothing tells her');
  r = await me.call('friendAsk', { key: 'fr_ayesha' });
  assert(r.ok && r.state === 'requested', 'meera asks after declining: a new request');
  r = await ay.call('friendAsk', { key: 'fr_meera' });
  assert(r.ok && r.state === 'friends' && r.mutual, 'asking each other: friends');
  ok('declining is quiet; asking each other makes friends at once');

  // 4. where friends are: playing (with the table), online, offline; hiding reads as offline
  const kt = await ka.call('create', {});
  let fl = (await ay.call('friends')).friends;
  let k = fl.find((x) => x.key === 'fr_kabir');
  assert(k.status === 'playing' && k.table.code === kt.code && k.table.host === 'fr_kabir', 'kabir is at his table: ' + JSON.stringify(k));
  assert(fl.find((x) => x.key === 'fr_meera').status === 'online', 'meera online');
  assert((await ka.call('setProfile', { hideOnline: true })).ok, 'kabir hides');
  k = (await ay.call('friends')).friends.find((x) => x.key === 'fr_kabir');
  assert(k.status === 'offline' && !k.table, 'hidden reads as offline: ' + JSON.stringify(k));
  await ka.call('setProfile', { hideOnline: false });
  await ka.call('endGame'); ka.view = null;
  ok('presence: playing with the table, online, offline; hidden reads as offline');

  // 5. opening a table pings friends once, in the app; muted friends aren't pinged; at most 3 a day from the same friend
  const before = (ka.ev.friendTable || []).length;
  const t1 = await ay.call('create', {});
  assert(t1.ok && t1.pinged.map((x) => x.key + ':' + x.how).sort().join() === 'fr_kabir:app,fr_meera:app', 'both friends pinged in the app: ' + JSON.stringify(t1.pinged));
  await until(() => (ka.ev.friendTable || []).length === before + 1 && ka.ev.friendTable.slice(-1)[0].code === t1.code, 2000, 'kabir got the ping');
  const again = await ay.call('create', {});
  assert(again.again && (ka.ev.friendTable || []).length === before + 1, 'back to the same table: no second ping');
  assert((await me.call('friendMute', { key: 'fr_ayesha', on: true })).ok, 'meera mutes ayesha');
  for (let i = 0; i < 3; i++) { await ay.call('endGame'); await sleep(50); const t = await ay.call('create', {}); if (i < 2) assert(t.pinged.length === 1 && t.pinged[0].how === 'app', 'pinged: ' + JSON.stringify(t.pinged)); else assert(t.pinged[0].how === 'limit', 'the 4th table today: over the limit: ' + JSON.stringify(t.pinged)); }
  assert(Analytics.memory.some((e) => e.event === 'friends_pinged' && e.distinctId === 'fr_ayesha'), 'friends_pinged tracked');
  await ay.call('endGame'); ay.view = null;
  ok('a table pings friends once; muted friends skipped; at most 3 a day from the same friend');

  // 6. watch a friend's table, then count me in: dealt from the next round, not before
  const kt2 = await ka.call('create', {});
  assert((await me.call('join', { code: kt2.code })).ok, 'meera joins kabir');
  await ka.call('start'); await until(() => ka.view && ka.view.status === 'playing', 3000, 'kabir dealt');
  const w = await ay.call('join', { code: kt2.code, via: 'friends', watch: true });
  assert(w.ok, 'watching');
  await until(() => ay.view && ay.view.code === kt2.code, 2000, 'ayesha sees the table');
  assert(ay.view.players.find((p) => p.id === ay.view.me).watchOnly, 'marked as watching');
  await winNow(ka);
  await ka.call('ready', { on: true }); await me.call('ready', { on: true }); await ka.call('start').catch(() => {});
  await until(() => ka.view.status === 'playing' && ka.view.round === 2, 4000, 'round 2 dealt');
  assert(!ka.view.order.includes(ay.view.me), 'watching: not dealt in');
  assert((await ay.call('countMeIn')).ok, 'count me in');
  await winNow(ka); await ka.call('start').catch(() => {});
  await until(() => ka.view.status === 'playing' && ka.view.round === 3, 4000, 'round 3 dealt');
  assert(ka.view.order.includes(ay.view.me), 'dealt in after Count me in');
  await ay.call('leave'); await me.call('leave'); await ka.call('endGame');
  ok('watch a friend’s table; count me in deals you from the next round');

  // 7. avatars: one of the set or none; shown on your seat; computer players have none set, like most people
  assert(!(await ay.call('setProfile', { av: 'skull' })).ok, 'only avatars from the set');
  assert((await ay.call('setProfile', { av: 'moon', at: 'signup' })).ok, 'avatar set');
  await ay.call('playNow'); await until(() => ay.view && ay.view.status === 'playing', 6000, 'dealt');
  const ps = ay.view.players;
  assert(ps.find((p) => p.id === ay.view.me).av === 'moon' && ps.filter((p) => p.id !== ay.view.me).every((p) => p.av === null && p.bot === undefined), 'my avatar on my seat; computer players look like anyone without one: ' + JSON.stringify(ps));
  await ay.call('leave'); ay.view = null;
  const pr = await ka.call('profile', { key: 'fr_ayesha' });
  assert(pr.ok && pr.profile.av === 'moon' && pr.profile.state === 'friends' && pr.profile.lastTogether > 0, 'a friend’s profile: ' + JSON.stringify(pr.profile));
  ok('avatars: picked from the set, shown on seats and profiles');

  // 8. unfriend and block
  assert((await ka.call('friendRemove', { key: 'fr_ayesha' })).ok, 'unfriended');
  assert(await friendsOf(ay) === 'fr_meera' && await friendsOf(ka) === '', 'gone both ways');
  assert((await me.call('friendBlock', { key: 'fr_ayesha' })).ok, 'meera blocks ayesha');
  assert(await friendsOf(ay) === '', 'blocking also unfriends');
  assert(!(await ay.call('friendAsk', { key: 'fr_meera' })).ok, 'a blocked player can’t ask');
  assert(!(await ay.call('profile', { key: 'fr_meera' })).ok, 'nor see the profile');
  assert(!(await me.call('playedWith')).list.some((x) => x.key === 'fr_ayesha'), 'the blocker no longer sees them under played with');
  ok('unfriend and block clean up both ways');

  // 9. a freed play-first name leaves everyone's friends
  const g = client(); await g.ready; const gl = await g.call('login', { name: 'fr_guest', mode: 'guest' });
  assert(gl.ok, 'play-first name');
  await playTogether(zo, [g]);
  await zo.call('endGame');
  assert((await zo.call('friendAsk', { key: 'fr_guest' })).ok && (await g.call('friendAnswer', { key: 'fr_zoya', accept: true })).ok, 'friends with a play-first name');
  assert(await friendsOf(zo) === 'fr_guest', 'zoya has the friend');
  await sleep(2800);
  const chk = await zo.call('checkName', { name: 'fr_guest' });
  assert(chk.available, 'name freed');
  assert(await friendsOf(zo) === '', 'the freed name left zoya’s friends');
  ok('a freed play-first name leaves everyone’s friends');

  console.log('friends: played-with real players only, ask/accept/decline, presence and hiding, table pings with limits and mute, watch and count me in, avatars, unfriend/block, freed names: ok');
  process.exit(0);
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
