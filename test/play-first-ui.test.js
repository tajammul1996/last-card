// Play first in a real browser at 360x640: the first screen says who each button plays with and that no email is
// needed; Play now asks for a username only and goes straight to the table; after a win the round-over sheet asks to
// keep the name and win (email) and offers the free seat to a friend (counted as a share); Ranks shows where you'd be.
// A friend's link also takes just a username.
const fs = require('fs');
const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => p && fs.existsSync(p));
let chromium = null; try { ({ chromium } = require('playwright-core')); } catch (e) {}
if (!CHROME || !chromium) { console.log('play-first-ui: skipped (needs Chrome and playwright-core)'); process.exit(0); }

Object.assign(process.env, { PORT: '3967', RATE_LIMIT: '100000', EMAIL_TEST: '1', QUICK_WAIT_MS: '300', QUICK_COUNT_MS: '200', BOT_SPEED: '0.05', READY_DEAL_MS: '600000', POSTHOG_KEY: 'phc_test', ANALYTICS_MEMORY: '1' });
delete process.env.REDIS_URL; delete process.env.STORE_URL; delete process.env.PLAY_FIRST;
const S = require('../server.js');
const Mailer = require('../mailer.js');
const Analytics = require('../analytics');
const { io } = require('socket.io-client');
const URL = 'http://localhost:3967', sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error(m); };
const ok = (m) => console.log('  ok ' + m);
const tok = () => Math.random().toString(36).slice(2).padEnd(12, 'x') + Math.random().toString(36).slice(2, 10);
const until = async (fn, ms, what) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await sleep(80); } throw new Error('timed out: ' + what); };

let browser;
async function page(path = '/') {
  const ctx = await browser.newContext({ viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true });
  await ctx.addInitScript(() => { try { if (!sessionStorage.getItem('qa-init')) { localStorage.setItem('lc-sound', 'off'); localStorage.setItem('lc-coach-done', '1'); localStorage.setItem('lc-pw-intro', '1'); localStorage.setItem('lc-install', 'done'); sessionStorage.setItem('qa-init', '1'); } } catch (e) {} });
  const pg = await ctx.newPage(); pg.setDefaultTimeout(5000);
  await pg.route('**/static/array.js', (r) => r.abort());
  pg.errs = []; pg.on('pageerror', (e) => pg.errs.push(e.message));
  await pg.goto(URL + path); await sleep(1800);
  return { ctx, pg };
}

(async () => {
  await S.ready;
  browser = await chromium.launch({ executablePath: CHROME });
  try {
    // 1. first screen
    const { pg } = await page('/');
    const play = await pg.textContent('#h1Play'), friends = await pg.textContent('#h1Friends'), note = await pg.textContent('.h-note');
    assert(/Play now/.test(play) && /players online/i.test(play), 'Play now says who you play: ' + play);
    assert(/Play with friends/.test(friends) && /Send a link/.test(friends), 'friends says how: ' + friends);
    assert(/No email needed/.test(note), 'no email needed to start: ' + note);
    ok('first screen: who each button plays with, no email to start');

    // 2. Play now: a username only, then the table
    await pg.click('#h1Play');
    await pg.waitForSelector('#siName', { state: 'visible' });
    assert(!(await pg.$('#siEmail')), 'no email field');
    assert(/No email needed/.test(await pg.textContent('#signin')), 'the sheet says no email is needed');
    await pg.fill('#siName', 'pfui_amy'); await sleep(500);
    await pg.click('#siGo');
    await until(() => pg.evaluate(() => document.querySelector('#signin').hidden), 5000, 'sheet closed');
    let t = null;
    await until(() => (t = [...S.tables.values()].find((x) => x.pn && [...x.players.values()].some((p) => p.name === 'pfui_amy'))), 5000, 'sat at a Play now table');
    await until(() => t.s.status === 'playing', 6000, 'dealt');
    ok('Play now asks for a username only and goes to the table');

    // 3. win the round: keep your name and win, and send the free seat
    const me = [...t.players.values()].find((p) => p.name === 'pfui_amy').id;
    t.s.hands[me] = ['r9']; t.s.discard.push('r3'); t.s.color = 'r'; t.s.pending = 0; t.s.drew = false; t.s.turn = t.s.order.indexOf(me); t.s.turnAt = Date.now(); S._broadcast(t);
    await pg.waitForSelector('#hand .hcard', { state: 'visible' }); await sleep(600);
    await pg.click('#hand .hcard');
    await until(() => t.s.status === 'over', 4000, 'round over');
    await pg.waitForSelector('#seatWa', { state: 'attached', timeout: 6000 });
    const sheet = await pg.textContent('.over-sheet');
    assert(/A seat opens next round/.test(sheet), 'the free seat is offered');
    assert(/Keep @pfui_amy and this win/.test(sheet) && /show on Ranks/.test(sheet), 'keep your name and win: ' + sheet.slice(0, 400));
    await until(() => pg.evaluate(() => /unranked/.test((document.querySelector('.ov-rec') || {}).textContent || '')), 4000, 'the chip says add email to rank');
    const href = await pg.getAttribute('#seatWa', 'href');
    assert(/wa\.me/.test(href) && /utm_source%3Dwhatsapp/.test(href) && new RegExp(t.code).test(href), 'a WhatsApp link to this table: ' + href);
    await pg.evaluate(() => { const a = document.querySelector('#seatWa'); a.removeAttribute('href'); a.click(); });
    await until(() => Analytics.memory.some((e) => e.event === 'invite_shared' && e.properties.from === 'seat_round_over'), 3000, 'share counted');
    ok('round over: keep your name and win, send the free seat (counted)');

    // 4. Ranks: where you'd be, with an Add email button
    await pg.click('#overBoard');
    await pg.waitForSelector('#mineKeep', { state: 'visible' });
    assert(/You’d be #\d+/.test(await pg.textContent('#mineRow')), 'your row says where you would be');
    assert(!pg.errs.length, 'no page errors: ' + pg.errs.join(' | '));
    ok('Ranks: where you would be, Add email');

    // 5. a friend's link: just a username, then you're at the table
    const h = io(URL, { transports: ['websocket'], forceNew: true });
    const call = (e, d) => new Promise((r) => h.emit(e, d || {}, r));
    await new Promise((r) => h.on('connect', r)); await call('hello', { token: tok() });
    const st = await call('signupStart', { name: 'pfui_host', email: 'pfhost@example.com' });
    await call('emailVerify', { id: st.id, code: Mailer.outbox.filter((m) => m.to === 'pfhost@example.com').slice(-1)[0].code });
    const made = await call('create', { from: 'home' });
    assert(made.ok && made.code, 'host table: ' + JSON.stringify(made));
    const F = await page('/#' + made.code);
    await F.pg.waitForSelector('#siName', { state: 'visible', timeout: 6000 }).catch(async () => { const b = await F.pg.$('#invJoin, #invGo, .inv-join, #joinBtn'); if (b) await b.click(); await F.pg.waitForSelector('#siName', { state: 'visible' }); });
    assert(!(await F.pg.$('#siEmail')), 'no email field on the invite either');
    await F.pg.fill('#siName', 'pfui_bea'); await sleep(500);
    await F.pg.click('#siGo');
    const ht = S.tables.get(made.code);
    await until(() => [...ht.players.values()].some((p) => p.name === 'pfui_bea'), 6000, 'friend at the table');
    assert(!F.pg.errs.length, 'no page errors on the invite: ' + F.pg.errs.join(' | '));
    h.close();
    ok('a friend’s link takes just a username');
  } finally { await browser.close(); }
  console.log('play-first-ui: all good');
  process.exit(0);
})().catch((e) => { console.error('play-first-ui FAILED:', e.message); process.exit(1); });
