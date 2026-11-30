// New players sign up with a username and an email (code first, or play first when joining a friend),
// and friend rewards: who brought whom, counted after the friend's first finished game, levels and card backs.
process.env.PORT = 3989;
process.env.RATE_LIMIT = 100000;
process.env.EMAIL_TEST = '1';
delete process.env.REDIS_URL; delete process.env.STORE_URL;
const { ready } = require('../server.js');
const Mailer = require('../mailer');
const { io } = require('socket.io-client');
const URL = 'http://localhost:3989';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tok = () => Math.random().toString(36).slice(2).padEnd(12, 'x') + Math.random().toString(36).slice(2, 10);
const assert = (c, m) => { if (!c) throw new Error(m); };
function phone(token) {
  const s = io(URL, { transports: ['websocket'], forceNew: true });
  const p = { s, token: token || tok(), events: [] };
  p.call = (ev, d) => new Promise((r) => s.emit(ev, d || {}, r));
  s.on('state', (v) => { p.view = v; });
  s.on('friendCounted', (x) => p.events.push(x));
  p.ready = new Promise((r) => s.on('connect', async () => { p.hello = await p.call('hello', { token: p.token }); r(); }));
  return p;
}
const lastCode = (to) => Mailer.outbox.filter((m) => m.to === to).slice(-1)[0].code;
// sign up the normal way: username + email, then the code
async function signUp(p, name, email, ref) {
  const r = await p.call('signupStart', { name, email, ref });
  assert(r.ok && r.id && !r.session, 'code sent first: ' + JSON.stringify(r));
  const v = await p.call('emailVerify', { id: r.id, code: lastCode(email) });
  assert(v.ok && v.created && v.protect === 'email', 'account made with the email: ' + JSON.stringify(v));
  return v;
}
const E = require('../public/engine.js');
async function playRound(host, players) {
  const ps = [host, ...players];
  const { code } = await host.call('create');
  for (const p of players) await p.call('join', { code });
  await sleep(50); await host.call('start'); await sleep(80);
  for (let i = 0; i < 5000; i++) {
    const v = host.view; if (!v || v.status !== 'playing') break;
    const p = ps.find((x) => x.view && x.view.me === v.order[v.turn]), w = p.view;
    const R = { discard: [w.top], color: w.color, pending: w.pending };
    const ok = w.hand.map((_, k) => k).filter((k) => (!w.drew || k === w.hand.length - 1) && E.canPlay(w.hand[k], R));
    if (ok.length) await p.call('play', { i: ok[0], color: 'g', called: true }); else if (w.drew) await p.call('pass'); else await p.call('draw');
    await sleep(1);
  }
  await sleep(150);
  for (const p of players) await p.call('leave');
  await host.call('leave'); await sleep(50);
  return code;
}
(async () => {
  await ready;
  const host = phone(), amy = phone(), ben = phone(), twin = phone(host.token);
  await Promise.all([host.ready, amy.ready, ben.ready, twin.ready]);

  // the inviter signs up with an email
  await signUp(host, 'su_host', 'host@x.com');

  // checks before any code goes out
  let r = await amy.call('signupStart', { name: 'su host', email: 'a@x.com' });
  assert(!r.ok && r.field === 'name', 'username rules');
  r = await amy.call('signupStart', { name: 'su_host', email: 'a@x.com' });
  assert(!r.ok && r.taken && r.suggestions.length, 'taken name, with free ones');
  r = await amy.call('signupStart', { name: 'su_amy', email: 'nope' });
  assert(!r.ok && r.field === 'email', 'bad email');
  r = await amy.call('signupStart', { name: 'su_amy', email: 'HOST@x.com' });
  assert(!r.ok && r.emailTaken && r.owner === 'su_host', 'email already used, says by whom');

  // a held name reads as taken for someone else while the code is out
  r = await amy.call('signupStart', { name: 'su_amy', email: 'amy@x.com', ref: { host: 'su_host' } });
  assert(r.ok && r.id, 'code out');
  const chk = await ben.call('checkName', { name: 'su_amy' });
  assert(!chk.available && chk.held, 'held while amy checks her email');
  assert(!(await ben.call('signupStart', { name: 'su_amy', email: 'ben@x.com' })).ok, 'ben cannot take it');
  const bad = await amy.call('emailVerify', { id: r.id, code: '000000' === lastCode('amy@x.com') ? '111111' : '000000' });
  assert(!bad.ok && /tries left/.test(bad.error), 'wrong code');
  const v = await amy.call('emailVerify', { id: r.id, code: lastCode('amy@x.com') });
  assert(v.ok && v.created && v.protect === 'email' && v.name === 'su_amy', 'amy is in');

  // an invited player plays first: account now, email confirmed after the round
  r = await ben.call('signupStart', { name: 'su_ben', email: 'ben@x.com', later: true, ref: { by: 'su_amy', host: 'su_host' } });
  assert(r.ok && r.session && r.protect === 'none' && /^b•/.test(r.pending) && r.confirm && r.confirm.id, 'ben plays first: ' + JSON.stringify(r));
  const hb = await ben.call('hello', { token: ben.token, session: r.session });
  assert(hb.account.pending, 'pending email comes back on hello');

  // the same phone as the inviter doesn't count
  r = await twin.call('signupStart', { name: 'su_twin', email: 'twin@x.com', later: true, ref: { host: 'su_host' } });
  assert(r.ok, 'twin made');

  // before any game: brought, not counted
  let f = await host.call('myFriends');
  assert(f.ok && f.n === 0 && f.list.length === 1 && f.list[0].name === 'su_amy' && !f.list[0].counted, 'amy listed, not counted yet: ' + JSON.stringify(f));
  f = await amy.call('myFriends');
  assert(f.list.length === 1 && f.list[0].name === 'su_ben', 'ben credited to amy, who shared the link');

  // a round finishes: amy counts for su_host, ben for amy, twin for nobody
  await playRound(host, [amy, ben, twin]);
  f = await host.call('myFriends');
  assert(f.n === 1 && f.level && f.level.id === 'dealer' && f.list[0].counted && f.backs.includes('midnight') && f.next.id === 'boss', 'host is a Dealer: ' + JSON.stringify(f));
  assert(host.events.some((e) => e.friend === 'su_amy' && e.level && e.level.id === 'dealer'), 'host told about the unlock');
  f = await amy.call('myFriends');
  assert(f.n === 1 && f.email && f.level.id === 'dealer', 'amy counted ben');
  // counted once only
  await playRound(host, [amy, ben]);
  assert((await host.call('myFriends')).n === 1, 'counted once');

  // card backs: locked ones refused, unlocked one shows on the deck at the host's table
  assert(!(await host.call('setBack', { back: 'sunset' })).ok, 'sunset needs 3');
  assert((await host.call('setBack', { back: 'midnight' })).ok, 'midnight unlocked');
  const { code } = await host.call('create'); await amy.call('join', { code }); await sleep(150);
  await host.call('chat', { text: 'hi' }); await sleep(300); await host.call('chat', { text: 'hi again' }); await sleep(150);
  assert(amy.view.deckBack === 'midnight', 'friends see the host back: ' + amy.view.deckBack);
  const hp = amy.view.players.find((p) => p.name === 'su_host');
  assert(hp.lvl === 'dealer', 'badge on the host seat');

  // powers at the deal: the host (a Dealer with an email) gets Swap; it works on their turn and everyone sees it
  await host.call('start'); await sleep(150);
  assert(host.view.powers && host.view.powers.me && host.view.powers.me.have.join() === 'swap' && host.view.powers.me.left === 1, 'host has Swap: ' + JSON.stringify(host.view.powers));
  for (let k = 0; k < 40 && host.view.order[host.view.turn] !== host.view.me; k++) {
    const w = amy.view; await amy.call(w.drew ? 'pass' : 'draw'); await sleep(20);
  }
  const hand0 = host.view.hand.length;
  const pr = await host.call('power', { kind: 'swap', i: 0 }); await sleep(80);
  assert(pr.ok && host.view.hand.length === hand0 && host.view.powers.me.left === 0 && host.view.fresh && host.view.fresh.kind === 'swap', 'swap used: ' + JSON.stringify(pr));
  assert(amy.view.powers.used[host.view.me] && /used Swap/.test(amy.view.log.slice(-1)[0].msg), 'amy sees it');
  assert(!(await host.call('power', { kind: 'swap', i: 0 })).ok, 'once a round');
  // the host can switch powers off between rounds
  assert(!(await host.call('setting', { key: 'powers' })).ok, 'not mid-round');

  // rewards need an email: ben has a count but no confirmed email yet
  await sleep(50);
  f = await ben.call('myFriends');
  assert(f.ok && !f.email && f.backs.length === 1, 'no email, no rewards yet');
  // ben confirms his email with the code from sign-up
  const cf = await ben.call('emailVerify', { id: (await ben.call('emailStart', { purpose: 'confirm' })).id, code: lastCode('ben@x.com') });
  assert(cf.ok && cf.added, 'ben confirmed his email');

  // Inviters ranking
  const inv = await host.call('inviters');
  assert(inv.ok && inv.rows.length === 2 && inv.rows.every((x) => x.n === 1) && inv.mine && inv.mine.n === 1, 'inviters: ' + JSON.stringify(inv));

  // admin list shows who brought them
  console.log('signup + friend rewards: email first, held names, typo-proof checks, play first then confirm, referrals by sharer or host, same phone skipped, counted once after a game, levels, backs, inviters: ok');
  process.exit(0);
})().catch((e) => { console.error('signup test FAILED:', e.message); process.exit(1); });
