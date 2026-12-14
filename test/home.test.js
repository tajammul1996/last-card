// Home, in a real browser: the one "Now" card picks the right thing for each player, and pop-ups follow the rules:
// at most one per open, none on a first visit or sign-up day, none when a game / invite / table / email code is waiting.
const fs = require('fs');
const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => p && fs.existsSync(p));
let chromium = null; try { ({ chromium } = require('playwright-core')); } catch (e) {}
if (!CHROME || !chromium) { console.log('home: skipped (needs Chrome and playwright-core)'); process.exit(0); }

Object.assign(process.env, { PORT: '3987', EMAIL_TEST: '1', PLAY_FIRST: '0', ADMIN_NAMES: 'hm_admin', READY_DEAL_MS: '600000', RATE_LIMIT: '100000', QUICK_WAIT_MS: '600000', EMAIL_GATE: '0' }); // the email gate has its own test; here PIN players need several games to set up Home's states
delete process.env.REDIS_URL; delete process.env.STORE_URL; delete process.env.POSTHOG_KEY;
const S = require('../server.js');
const Accounts = require('../accounts.js');
const Mailer = require('../mailer');
const E = require('../public/engine.js');
const { io } = require('socket.io-client');
const URL = 'http://localhost:3987', sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error(m); };
const tok = () => Math.random().toString(36).slice(2).padEnd(12, 'x') + Math.random().toString(36).slice(2, 10);

function client() {
  const s = io(URL, { transports: ['websocket'], forceNew: true });
  const p = { s, token: tok(), call: (ev, d) => new Promise((r) => s.emit(ev, d || {}, r)) };
  s.on('state', (v) => { p.view = v; });
  p.ready = new Promise((r) => s.on('connect', async () => { await p.call('hello', { token: p.token }); r(); }));
  return p;
}
async function emailUser(name) {
  const c = client(); await c.ready;
  const r = await c.call('signupStart', { name, email: name + '@example.com' });
  const v = await c.call('emailVerify', { id: r.id, code: Mailer.outbox.filter((m) => m.to === name + '@example.com').slice(-1)[0].code });
  return { c, sess: v };
}
async function pinUser(name, extra) { await Accounts._legacy(name, extra); const c = client(); await c.ready; const v = await c.call('login', { name, pin: '1234', mode: 'back' }); return { c, sess: v }; }
async function playRound(ps) {
  const host = ps[0]; const { code } = await host.call('create');
  for (const p of ps.slice(1)) await p.call('join', { code });
  await sleep(50); await host.call('start'); await sleep(80);
  for (let i = 0; i < 4000; i++) {
    const v = host.view; if (!v || v.status !== 'playing') break;
    const p = ps.find((x) => x.view && x.view.me === v.order[v.turn]); if (!p) { await sleep(5); continue; }
    const w = p.view, R = { discard: [w.top], color: w.color, pending: w.pending };
    const ok = w.hand.map((_, k) => k).filter((k) => (!w.drew || k === w.hand.length - 1) && E.canPlay(w.hand[k], R));
    if (ok.length) await p.call('play', { i: ok[0], color: 'g', called: true }); else await p.call(w.drew ? 'pass' : 'draw');
  }
  for (const p of ps) await p.call('leave');
  return code;
}

let browser;
const DAY = 864e5;
const settled = { 'lc-sound': 'off', 'lc-install': 'done', 'lc-coach-done': '1' };
async function open(sess, ls, opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const items = { ...settled, ...(ls || {}) };
  if (sess) { items['lc-session'] = sess.session; items['lc-me'] = JSON.stringify({ name: sess.name, key: sess.key, slug: sess.slug || sess.key, protect: sess.protect || 'pin', pending: sess.pending || null }); }
  await ctx.addInitScript((it) => { try { if (!sessionStorage.getItem('qa-init')) { for (const [k, v] of Object.entries(it)) localStorage.setItem(k, v); sessionStorage.setItem('qa-init', '1'); } } catch (e) {} }, items);
  const pg = await ctx.newPage();
  const errs = []; pg.on('pageerror', (e) => errs.push(e.message));
  await pg.goto(URL + (opts.path || '/'));
  if (opts.offline) { await sleep(2000); await ctx.setOffline(true); await pg.reload(); }
  await sleep(opts.wait || 3500);
  const st = await pg.evaluate(() => ({
    kind: (document.querySelector('#nowBox') || {}).dataset ? document.querySelector('#nowBox').dataset.kind : null,
    pops: document.body.dataset.pops || '',
    sheets: [...document.querySelectorAll('.sheet:not([hidden])')].map((s) => s.id),
    gold: document.querySelectorAll('#nowBox .btn.gold').length,
  }));
  return { ctx, pg, errs, ...st };
}
async function check(name, sess, ls, want, opts) {
  const r = await open(sess, ls, opts);
  try {
    assert(!r.errs.length, `${name}: page errors ${r.errs.join(' | ')}`);
    assert(r.kind === want.kind, `${name}: Now card is "${r.kind}", want "${want.kind}"`);
    if (want.kind !== 'first' && want.kind !== 'confirm') assert(r.gold === 1, `${name}: one gold button on the Now card, got ${r.gold}`);
    const n = r.pops ? Number(r.pops.split(':')[0]) : 0;
    assert(n <= 1, `${name}: at most one pop-up, got ${r.pops}`);
    if (want.pop) {
      assert(r.pops === '1:' + want.pop, `${name}: pop-up "${want.pop}" expected, got "${r.pops}"`);
      assert(r.sheets.length === 1, `${name}: one sheet open, got ${r.sheets}`);
    } else assert(!r.pops && !r.sheets.length, `${name}: no pop-up expected, got "${r.pops}" / ${r.sheets}`);
    if (want.then) await want.then(r.pg);
    console.log('  ok', name);
  } finally { await r.ctx.close(); }
}

(async () => {
  await S.ready;
  browser = await chromium.launch({ executablePath: CHROME });
  try {
    const amy = await emailUser('amy'), ben = await emailUser('ben'), cat = await emailUser('cat'), dan = await emailUser('dan');
    const fresh = await emailUser('newbie');
    const pin3 = await pinUser('oldtimer');
    for (let i = 0; i < 3; i++) await playRound([pin3.c, dan.c]);
    await playRound([amy.c, ben.c]); await playRound([dan.c, cat.c]);
    const pend = await pinUser('pending_p', { pendingEmail: 'pend@example.com' });
    // cat is mid-game at amy's table; ben gets an invite to it
    const live = (await amy.c.call('create')).code; await cat.c.call('join', { code: live }); await amy.c.call('start'); await sleep(100);
    const old = String(Date.now() - 30 * DAY), seen = { 'lc-pw-intro': '1', 'lc-keep-asks': JSON.stringify({ n: 9, at: Date.now() }), 'lc-rew-seen': '1' };

    await check('first visit: the hero, no pop-up', null, {}, {
      kind: 'first',
      then: async (pg) => {
        assert(await pg.isHidden('#tabbar'), 'no tab bar before signing in');
        assert(!(await pg.$('#homeOld:not([hidden])')), 'old Home blocks stay hidden');
        await pg.click('#h1Play'); await sleep(400);
        assert(await pg.isVisible('#signin'), 'Play now asks for a username first');
        // a phone reloads the page while they fetch the code from their email: they come back to the code box
        await pg.fill('#siName', 'reloader'); await pg.fill('#siEmail', 'reloader@example.com'); await sleep(700);
        await pg.click('#siGo'); await pg.waitForSelector('#siCode', { timeout: 4000 });
        await pg.reload(); await sleep(2500);
        assert(await pg.isVisible('#siCode'), 'the code step survives a reload');
      },
    });
    await check('sign-up day: Play now, no pop-up', fresh.sess, { 'lc-signed-up': String(Date.now()) }, { kind: 'play' });
    await check('no games yet: no powers intro', fresh.sess, { 'lc-signed-up': old }, { kind: 'play' });
    await check('3 games, no email: the email ask, once', pin3.sess, { 'lc-signed-up': old }, { kind: 'play', pop: 'email' });
    await check('email asked this week: the powers intro instead', pin3.sess, { 'lc-signed-up': old, 'lc-keep-asks': JSON.stringify({ n: 1, at: Date.now() - DAY }) }, { kind: 'play', pop: 'powers_intro' });
    await check('a game played, intro unseen: the powers intro', dan.sess, { 'lc-signed-up': old }, { kind: 'play', pop: 'powers_intro' });
    await check('everything seen: nothing pops', dan.sess, { ...seen, 'lc-signed-up': old }, { kind: 'play' });
    await check('a seat in a game: Back to the table, no pop-up', cat.sess, { 'lc-signed-up': old }, { kind: 'game' });
    await check('an invite: Join, no pop-up; ✕ dismisses it', ben.sess, { 'lc-signed-up': old, 'lc-invite': JSON.stringify({ code: live, host: 'amy', at: Date.now() }) }, {
      kind: 'invite',
      then: async (pg) => { await pg.click('#nowX'); await sleep(300); assert((await pg.getAttribute('#nowBox', 'data-kind')) === 'play', 'dismissed invite falls back to Play now'); },
    });
    await check('own table with friends: Go to your table', amy.sess, { 'lc-signed-up': old }, { kind: 'table' });
    await check('email waiting for its code: the code box, no pop-up', pend.sess, { 'lc-signed-up': old }, { kind: 'confirm' });
    await check('offline: Practice', dan.sess, { ...seen, 'lc-signed-up': old }, { kind: 'offline' }, { offline: true });
    console.log('home: all good');
  } finally { await browser.close(); }
  process.exit(0);
})().catch(async (e) => { console.error('home FAILED:', e.message); try { await browser.close(); } catch (x) {} process.exit(1); });
