// The sign-up sheet on a slow connection: a saved first screen can be tapped before the server answers.
// The sheet then opens before we know email is on; once the answer comes it must show the email field,
// and Continue must work instead of failing on a missing field (seen in a replay: 11 taps, nothing happened).
const fs = require('fs');
const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => p && fs.existsSync(p));
let chromium = null; try { ({ chromium } = require('playwright-core')); } catch (e) {}
if (!CHROME || !chromium) { console.log('signup-sheet: skipped (needs Chrome and playwright-core)'); process.exit(0); }

Object.assign(process.env, { PORT: '3970', RATE_LIMIT: '100000', EMAIL_TEST: '1', PLAY_FIRST: '0' });
delete process.env.REDIS_URL; delete process.env.STORE_URL; delete process.env.POSTHOG_KEY;
const S = require('../server.js');
const Mailer = require('../mailer.js');
const URL = 'http://localhost:3970', sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error(m); };
const ok = (m) => console.log('ok · ' + m);

(async () => {
  await S.ready;
  const browser = await chromium.launch({ executablePath: CHROME });
  try {
    const ctx = await browser.newContext({ viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true });
    const pg = await ctx.newPage(); pg.setDefaultTimeout(6000);
    const errs = []; pg.on('pageerror', (e) => errs.push(e.message));
    await pg.goto(URL + '/'); await pg.waitForSelector('#h1Friends', { state: 'visible' }); await sleep(800); // this visit saves a paint of the first screen

    // reopen on a slow connection: the server answers 3 seconds late
    let slow = true; S.io.use((sock, next) => (slow ? setTimeout(next, 3000) : next()));
    await pg.reload();
    await pg.waitForSelector('#h1Friends', { state: 'visible' });
    await pg.click('#h1Friends');
    await pg.waitForSelector('#siName', { state: 'visible' });
    const early = await pg.evaluate(() => !!document.querySelector('#siEmail'));
    await pg.fill('#siName', 'aleem77');
    // the server answers: the sheet now asks for the email too, and keeps the username typed so far
    await pg.waitForSelector('#siEmail', { state: 'visible', timeout: 8000 });
    slow = false;
    assert(await pg.inputValue('#siName') === 'aleem77', 'the typed username survives the redraw');
    ok(`a sheet opened before the server answered (email field: ${early}) gains the email field when it answers`);

    await pg.fill('#siEmail', 'aleem@example.com');
    await pg.click('#siGo');
    await pg.waitForSelector('#siCode', { state: 'visible' });
    assert(Mailer.outbox.some((m) => m.to === 'aleem@example.com'), 'a code was sent');
    assert(!errs.length, 'no page errors: ' + errs.join(' | '));
    ok('Continue sends the code with no errors');
  } finally { await browser.close(); }
  process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
