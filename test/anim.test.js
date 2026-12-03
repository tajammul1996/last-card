// The shuffle-and-deal and the power animations, in a real browser at 360×640:
// the turn clock (and bots) wait for the deal; once an animation ends the board is exactly the server's state
// (nothing left floating, no card left hidden, same hand and pile); a tap jumps to the end; a Swap's new card
// lands where the old one was; the pile only "pops" when someone plays; less motion means fades, no flying cards.
const fs = require('fs');
const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => p && fs.existsSync(p));
let chromium = null; try { ({ chromium } = require('playwright-core')); } catch (e) {}

Object.assign(process.env, { PORT: '3983', EMAIL_TEST: '1', ADMIN_NAMES: 'an_admin', RATE_LIMIT: '100000', READY_DEAL_MS: '600000', BOT_SPEED: '0.02' });
delete process.env.REDIS_URL; delete process.env.STORE_URL; delete process.env.POSTHOG_KEY;
const S = require('../server.js');
const Accounts = require('../accounts.js');
const Mailer = require('../mailer');
const { io } = require('socket.io-client');
const URL = 'http://localhost:3983', sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DEAL_MS = 2050;
const assert = (c, m) => { if (!c) throw new Error(m); };
const tok = () => Math.random().toString(36).slice(2).padEnd(12, 'x') + Math.random().toString(36).slice(2, 10);
const until = async (fn, ms, what) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await sleep(25); } throw new Error('timed out: ' + what); };

function client() {
  const s = io(URL, { transports: ['websocket'], forceNew: true });
  const p = { s, call: (ev, d) => new Promise((r) => s.emit(ev, d || {}, r)) };
  s.on('state', (v) => { p.view = v; });
  p.ready = new Promise((r) => s.on('connect', async () => { await p.call('hello', { token: tok() }); r(); }));
  return p;
}
async function emailUser(name) {
  const c = client(); await c.ready;
  const r = await c.call('signupStart', { name, email: name + '@example.com' });
  const v = await c.call('emailVerify', { id: r.id, code: Mailer.outbox.filter((m) => m.to === name + '@example.com').slice(-1)[0].code });
  return { c, sess: v };
}

let browser;
async function open(sess, code, o = {}) {
  const ctx = await browser.newContext({ viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true, reducedMotion: o.reduce ? 'reduce' : 'no-preference' });
  await ctx.addInitScript((it) => { for (const [k, v] of Object.entries(it)) localStorage.setItem(k, v); }, { 'lc-session': sess.session, 'lc-me': JSON.stringify({ name: sess.name, key: sess.key, slug: sess.slug || sess.key }), 'lc-sound': 'off', 'lc-coach-done': '1', 'lc-pw-intro': '1', 'lc-pw-tip': '1', 'lc-install': 'done', 'lc-keep-asks': JSON.stringify({ n: 9, at: Date.now() }) });
  const pg = await ctx.newPage(); pg.setDefaultTimeout(4000);
  pg.errs = []; pg.on('pageerror', (e) => pg.errs.push(e.message));
  await pg.goto(URL + '/#' + code); await sleep(2500);
  // while the deal runs, keep a note of the most flying cards seen at once
  // and which versions made the pile move (a pop, or a card flying onto it)
  await pg.evaluate(() => {
    window.__maxFx = 0; window.__pileV = [];
    new MutationObserver((ms) => ms.forEach((m) => { m.addedNodes.forEach((n) => n.classList && n.classList.contains('fxa') && (n.__at = Math.round(performance.now()))); })).observe(document.body, { childList: true });
    setInterval(() => {
      window.__maxFx = Math.max(window.__maxFx, document.querySelectorAll('.fxa').length);
      const c = document.querySelector('#gMain .discard .card'), v = window.__lcfx().v;
      if (c && (c.classList.contains('pop') || getComputedStyle(c).visibility === 'hidden') && !window.__pileV.includes(v)) window.__pileV.push(v);
    }, 30);
  });
  return { ctx, pg };
}
// what the screen shows, next to what the server holds
const board = (pg) => pg.evaluate(() => ({
  ...window.__lcfx(), fx: document.querySelectorAll('.fxa').length,
  hidden: [...document.querySelectorAll('#hand .card, #hand .hcard, #gMain .discard .card')].filter((e) => getComputedStyle(e).visibility === 'hidden').length,
  cards: document.querySelectorAll('#hand .hcard').length, pop: document.querySelectorAll('#gMain .discard .card.pop').length,
}));
async function settled(pg, s, me, what) {
  await until(async () => (await board(pg)).running === 0, 4000, what + ': animation ends');
  await sleep(150);
  const b = await board(pg);
  if (b.fx) console.log(await pg.evaluate(() => [...document.querySelectorAll('.fxa')].map((e) => 'born ' + e.__at + ' now ' + Math.round(performance.now()) + ' op ' + getComputedStyle(e).opacity + ' ' + e.innerHTML.slice(0, 60)).join('\n')));
  assert(b.fx === 0, what + ': nothing left floating (' + b.fx + ') ' + pg.errs.join(' | '));
  assert(b.hidden === 0, what + ': no card left hidden (' + b.hidden + ')');
  assert(b.v === s.v, what + ': same version as the server ' + b.v + ' vs ' + s.v);
  assert(b.cards === s.hands[me].length && b.hand === s.hands[me].slice().sort().join(), what + ': hand matches the server ' + b.hand + ' vs ' + s.hands[me]);
  assert(b.top === s.discard[s.discard.length - 1], what + ': pile matches the server');
  return b;
}

(async () => {
  await S.ready;
  if (!CHROME || !chromium) { console.log('anim: skipped (needs Chrome and playwright-core)'); process.exit(0); }
  browser = await chromium.launch({ executablePath: CHROME });
  await Accounts._legacy('an_admin'); const boss = client(); await boss.ready; await boss.call('login', { name: 'an_admin', pin: '1234', mode: 'back' });
  const tr = await boss.call('adminMakeTester', { friends: 50 });
  const A = client(); await A.ready; const aSess = await A.call('login', { name: tr.name, pin: tr.pin, mode: 'back' });
  const B = await emailUser('an_meera');
  const { code } = await A.call('create'); await B.c.call('join', { code });
  const a = await open(aSess, code);
  const t = S.tables.get(code), s = t.s;

  // ---- the deal: shuffle, cards fly, the clock and the bots wait for it ----
  const ub = [...t.players.keys()].find((k) => k !== aSess.key && t.players.get(k).name === 'an_meera') || null;
  const t0 = Date.now();
  await A.call('start'); await B.c.call('ready').catch(() => {});
  await until(() => s.status === 'playing', 3000, 'dealt');
  const ua = A.view ? A.view.me : null;
  assert(s.turnAt - t0 >= DEAL_MS - 50 && s.turnAt - Date.now() <= DEAL_MS + 50, 'the turn starts when the deal ends: turnAt is ' + (s.turnAt - Date.now()) + ' ms away');
  await until(async () => (await board(a.pg)).v === s.v, 2000, 'the page has the deal');
  await sleep(250);
  let b = await board(a.pg);
  assert(b.fx > 0 && b.hidden > 0, 'cards are flying and the real ones wait under them: ' + JSON.stringify(b));
  assert(b.left === 45, 'the clock has not started during the deal: ' + b.left);
  await sleep(1000);
  assert((await board(a.pg)).left === 45, 'still full a second in');
  await sleep(1000);
  assert((await a.pg.evaluate(() => window.__maxFx)) >= 8, 'the shuffle and deal drew cards on screen');
  b = await settled(a.pg, s, ua, 'deal');
  assert(Date.now() - t0 < 4200, 'the deal is over in about 2 s');
  console.log('ok · deal: clock waits ' + DEAL_MS + ' ms, board matches the server after it');

  // ---- powers ----
  const rig = (o) => { Object.assign(s, { drew: false, pending: 0, ...o }); s.turnAt = Date.now(); s.v = (s.v || 0) + 1; S._broadcast(t); };
  const pw = () => { s.powers[ua].left = 2; s.powers[ua].used = []; };
  const usePower = async (k) => {
    await a.pg.click('[data-a="pw"]'); await sleep(500);
    if (await a.pg.isVisible(`[data-pw="${k}"]`)) await a.pg.click(`[data-pw="${k}"]`);
    await sleep(300);
  };
  // Swap: the new card lands where the old one was, and the pile does not pop (nobody played)
  pw(); s.hands[ua] = ['r5', 'g7', 'b3', 'y2', 'r9', 'g1', 'b8']; s.discard.push('y6'); rig({ turn: s.order.indexOf(ua), color: 'y' });
  await sleep(900);
  await usePower('swap');
  const slot = 2, before = await a.pg.evaluate((k) => document.querySelectorAll('#hand .hcard')[k].getBoundingClientRect().left, slot);
  const v0 = s.v; await a.pg.click(`#hand .hcard >> nth=${slot}`);
  await until(() => s.v > v0, 2000, 'swap applied');
  await until(async () => (await board(a.pg)).v === s.v, 2000, 'page has the swap');
  await sleep(200);
  b = await board(a.pg);
  assert(b.fx > 0, 'the swap is shown moving: ' + JSON.stringify(b));
  const at = await a.pg.evaluate(() => { const h = [...document.querySelectorAll('#hand .hcard')]; return h.findIndex((e) => e.classList.contains('pwf')); });
  assert(at === slot, 'the new card sits where the old one was: slot ' + at);
  const after = await a.pg.evaluate((k) => document.querySelectorAll('#hand .hcard')[k].getBoundingClientRect().left, slot);
  assert(Math.abs(after - before) < 2, 'the hand did not shift');
  await settled(a.pg, s, ua, 'swap');
  assert(!(await a.pg.evaluate((v) => window.__pileV.includes(v), s.v)), 'the pile does not move after a power');
  console.log('ok · swap: lands in the old slot, pile still, board matches');

  // a tap jumps to the end: Wild, then tap at once
  pw(); s.hands[ua] = ['r5', 'g7', 'b3', 'r2', 'r9', 'g1', 'b8']; s.discard.push('y4'); rig({ turn: s.order.indexOf(ua), color: 'y' });
  await sleep(900);
  const v1 = s.v; await usePower('wild');
  await until(() => s.v > v1, 2000, 'wild applied');
  await until(async () => (await board(a.pg)).running > 0, 2000, 'wild animation starts');
  await a.pg.evaluate(() => document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
  b = await board(a.pg);
  assert(b.running === 0 && b.fx === 0 && b.hidden === 0, 'a tap ends it at once: ' + JSON.stringify(b));
  await settled(a.pg, s, ua, 'wild after tap');
  console.log('ok · wild: a tap skips to the end');

  // Shield: the other player stacks +2 on you, you block it
  pw(); s.hands[ua] = ['r5', 'g7', 'b3', 'r2', 'r9', 'g1', 'b8']; s.hands[s.order.find((k) => k !== ua)] = ['gD', 'y3', 'b4', 'r6', 'g9']; s.discard.push('g5');
  const other = s.order.find((k) => k !== ua);
  rig({ turn: s.order.indexOf(other), color: 'g' }); await sleep(400);
  const r = await B.c.call('play', { i: 0, called: true }); assert(r && !r.error, 'they play +2: ' + JSON.stringify(r));
  const vp = s.v; await until(async () => a.pg.evaluate((v) => window.__pileV.includes(v), vp), 2000, 'a real play makes the pile move');
  await sleep(700);
  const v2 = s.v; await usePower('shield');
  await until(() => s.v > v2 && s.pending === 0, 2000, 'shield applied');
  await until(async () => (await board(a.pg)).v === s.v, 2000, 'page has the shield');
  await sleep(150);
  assert((await board(a.pg)).fx > 0, 'the shield is shown');
  await settled(a.pg, s, ua, 'shield');
  console.log('ok · shield: shown, board matches; the pile pops only for a real play');

  // ---- less motion: fades only, nothing flies; and the bots wait for the deal ----
  const C = await emailUser('an_cat'), D = await emailUser('an_dan');
  const r2 = await C.c.call('create'); await D.c.call('join', { code: r2.code });
  const c = await open(C.sess, r2.code, { reduce: true });
  const t2 = S.tables.get(r2.code), s2 = t2.s;
  // the other seat is a bot from here on
  const dk = [...t2.players.keys()].find((k) => k !== C.sess.key);
  const v3 = s2.v || 0; const t3 = Date.now();
  const st = await C.c.call('start'); await D.c.call('ready').catch(() => {});
  await until(() => s2.status === 'playing', 3000, 'second table dealt: ' + JSON.stringify(st) + ' ' + s2.status);
  const dealtV = s2.v, me2 = C.c.view.me;
  t2.players.get(dk).bot = { style: 'steady' }; t2.botMode = true;
  s2.turn = s2.order.indexOf(dk); s2.v++; S._broadcast(t2); // the bot goes first; turnAt stays where the deal set it
  const vBot = s2.v;
  await until(() => s2.v > vBot, 6000, 'bot moves');
  const waited = Date.now() - t3;
  assert(waited >= DEAL_MS - 100, 'the bot waited for the deal: moved after ' + waited + ' ms');
  await sleep(600);
  assert((await c.pg.evaluate(() => window.__maxFx)) === 0, 'less motion: no flying cards at all');
  await settled(c.pg, s2, me2, 'less motion');
  console.log('ok · less motion: fades only; bots wait ' + waited + ' ms for the deal');
  void v3; void dealtV; void ub;

  assert(!a.pg.errs.length && !c.pg.errs.length, 'no page errors: ' + a.pg.errs.concat(c.pg.errs).join(' | '));
  await browser.close();
  console.log('anim: all passed');
  process.exit(0);
})().catch(async (e) => { console.error('anim FAILED:', e.message); try { await browser.close(); } catch (x) {} process.exit(1); });
