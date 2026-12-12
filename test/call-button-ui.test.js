// On a phone, with two cards on your turn, the Last card! button shows above your hand; tapping it calls,
// and playing your card after that leaves you safe from a catch.
const fs = require('fs');
const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => p && fs.existsSync(p));
let chromium = null; try { ({ chromium } = require('playwright-core')); } catch (e) {}
if (!CHROME || !chromium) { console.log('call-button-ui: skipped (needs Chrome and playwright-core)'); process.exit(0); }

Object.assign(process.env, { PORT: '3968', RATE_LIMIT: '100000', EMAIL_TEST: '1', QUICK_WAIT_MS: '300', QUICK_COUNT_MS: '200', BOT_SPEED: '0.05', READY_DEAL_MS: '600000' });
delete process.env.REDIS_URL; delete process.env.STORE_URL; delete process.env.PLAY_FIRST; delete process.env.POSTHOG_KEY;
const S = require('../server.js');
const URL = 'http://localhost:3968', sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error(m); };
const until = async (fn, ms, what) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await sleep(80); } throw new Error('timed out: ' + what); };

(async () => {
  await S.ready;
  const browser = await chromium.launch({ executablePath: CHROME });
  try {
    const ctx = await browser.newContext({ viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true });
    await ctx.addInitScript(() => { try { localStorage.setItem('lc-sound', 'off'); localStorage.setItem('lc-coach-done', '1'); localStorage.setItem('lc-pw-intro', '1'); localStorage.setItem('lc-install', 'done'); } catch (e) {} });
    const pg = await ctx.newPage(); pg.setDefaultTimeout(5000);
    await pg.route('**/static/array.js', (r) => r.abort());
    const errs = []; pg.on('pageerror', (e) => errs.push(e.message));
    await pg.goto(URL + '/'); await sleep(1500);
    await pg.click('#h1Play'); await pg.waitForSelector('#siName', { state: 'visible' });
    await pg.fill('#siName', 'cb_amy'); await sleep(400); await pg.click('#siGo');
    let t = null;
    await until(() => (t = [...S.tables.values()].find((x) => [...x.players.values()].some((p) => p.name === 'cb_amy'))), 6000, 'seated');
    await until(() => t.s.status === 'playing', 8000, 'dealt');
    const me = [...t.players.values()].find((p) => p.name === 'cb_amy').id;
    t.s.hands[me] = ['y2', 'r5']; t.s.discard.push('y7'); t.s.color = 'y'; t.s.pending = 0; t.s.drew = false; t.s.unsafe = null;
    t.s.turn = t.s.order.indexOf(me); t.s.turnAt = Date.now(); S._broadcast(t);
    await pg.waitForSelector('[data-a="arm"]', { state: 'visible', timeout: 4000 });
    assert(/Last card!/.test(await pg.textContent('[data-a="arm"]')), 'the button says Last card!');
    await pg.click('[data-a="arm"]');
    await until(() => pg.evaluate(() => (document.querySelector('[data-a="arm"]') || {}).getAttribute && document.querySelector('[data-a="arm"]').getAttribute('aria-pressed') === 'true'), 3000, 'called');
    const cards = await pg.$$('#hand .hcard'); await cards[0].click();
    await until(() => (t.s.hands[me] || []).length === 1, 3000, 'played');
    assert(t.s.unsafe !== me, 'calling first keeps you safe from a catch');
    assert(!errs.length, 'no page errors: ' + errs.join(' | '));
    console.log('call-button-ui: Last card! shows on a phone, calls, and keeps you safe');
  } finally { await browser.close(); }
  process.exit(0);
})().catch((e) => { console.error('call-button-ui FAILED:', e.message); process.exit(1); });
