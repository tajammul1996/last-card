// Friends at Play now, in a real browser at 360x640: the waiting screen offers to send the table and hold a seat,
// then shows the hold with Start now; in the game a header button opens "Bring a friend to this game"; when a friend
// opens the link mid-round, everyone seated hears they're here and take a seat next round.
const fs = require('fs');
const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => p && fs.existsSync(p));
let chromium = null; try { ({ chromium } = require('playwright-core')); } catch (e) {}
if (!CHROME || !chromium) { console.log('friend-seat-ui: skipped (needs Chrome and playwright-core)'); process.exit(0); }

Object.assign(process.env, { PORT: '3964', RATE_LIMIT: '100000', EMAIL_TEST: '1', QUICK_COUNT_MS: '200', BOT_SPEED: '0.05', READY_DEAL_MS: '600000', QUICK_HOLD_MS: '60000', QUICK_WAIT_MS: '8000', POSTHOG_KEY: 'phc_test', ANALYTICS_MEMORY: '1' });
delete process.env.REDIS_URL; delete process.env.STORE_URL; delete process.env.PLAY_FIRST;
const S = require('../server.js');
const Mailer = require('../mailer.js');
const Analytics = require('../analytics');
const { io } = require('socket.io-client');
const URL = 'http://localhost:3964', sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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

const SHOT = process.env.SHOTS || '';
const shot = async (pg, n) => { if (SHOT) await pg.screenshot({ path: `${SHOT}/fs-${n}.png` }); };
(async () => {
  await S.ready;
  browser = await chromium.launch({ executablePath: CHROME });
  try {
    const { pg } = await page('/');
    await pg.click('#h1Play'); await pg.waitForSelector('#siName', { state: 'visible' });
    await pg.fill('#siName', 'fsui_amy'); await sleep(500); await pg.click('#siGo');
    // 1. waiting: send the table, we hold a seat
    await pg.waitForSelector('#pnSend', { state: 'visible', timeout: 6000 });
    assert(/Got a friend free/.test(await pg.textContent('.pn-find')), 'the waiting screen offers to send the table');
    const href = await pg.getAttribute('#pnSend', 'href');
    assert(/wa\.me/.test(href) && /utm_source%3Dwhatsapp/.test(href), 'a WhatsApp link: ' + href);
    await sleep(300); await shot(pg, '1-waiting');
    await pg.evaluate(() => { const a = document.querySelector('#pnSend'); a.removeAttribute('href'); a.click(); });
    await pg.waitForSelector('#pnStart', { state: 'visible' });
    assert(/Holding a seat for your friend/.test(await pg.textContent('.pn-find')) && /left/.test(await pg.textContent('#pnHoldLeft')), 'the hold shows with its time left');
    await until(() => Analytics.memory.some((e) => e.event === 'invite_shared' && e.properties.from === 'seat_waiting'), 3000, 'waiting share counted');
    await sleep(1200); await shot(pg, '2-holding');
    ok('waiting screen: send the table, then the hold with Start now');

    // 2. Start now, then the in-game invite button
    await pg.click('#pnStart');
    let t = null;
    await until(() => (t = [...S.tables.values()].find((x) => x.pn && [...x.players.values()].some((p) => p.name === 'fsui_amy'))) && t.s.status === 'playing', 6000, 'dealt');
    await pg.waitForSelector('#gInvite', { state: 'visible', timeout: 6000 });
    await pg.click('#gInvite');
    await pg.waitForSelector('#inviteSheet:not([hidden])');
    assert(/Bring a friend to this game/.test(await pg.textContent('#isT')), 'the sheet: bring a friend to this game');
    await sleep(500); await shot(pg, '3-invite-sheet');
    await pg.evaluate(() => { const a = document.querySelector('#isWa'); a.removeAttribute('href'); a.click(); });
    await until(() => Analytics.memory.some((e) => e.event === 'invite_shared' && e.properties.from === 'seat_game'), 3000, 'game share counted');
    await pg.click('#inviteSheet [data-close="inviteSheet"]');
    ok('in the game: a header button brings a friend to this game');

    // 3. the friend opens the link mid-round: everyone seated hears it
    const f = io(URL, { transports: ['websocket'], forceNew: true });
    const call = (e, d) => new Promise((r) => f.emit(e, d || {}, r));
    await new Promise((r) => f.on('connect', r)); await call('hello', { token: tok() });
    assert((await call('login', { name: 'fsui_bea', mode: 'guest' })).ok, 'friend signed in');
    assert((await call('join', { code: t.code })).ok, 'friend joined');
    await pg.waitForSelector('.toast:has-text("fsui_bea is here")', { timeout: 5000 });
    await sleep(300); await shot(pg, '4-friend-here');
    assert(!pg.errs.length, 'no page errors: ' + pg.errs.join(' | '));
    f.close();
    ok('a friend arriving mid-round is announced');
  } finally { await browser.close(); }
  console.log('friend-seat-ui: all good');
  process.exit(0);
})().catch((e) => { console.error('friend-seat-ui FAILED:', e.message); process.exit(1); });
