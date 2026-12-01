// Staying up to date, in a real browser: the server is deployed as version A, then B, then C.
// The app must move to the new version by itself (no bar), never mid-round, never in a loop, and still open offline.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const PORT = 3986, URL = 'http://localhost:' + PORT;
const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => p && fs.existsSync(p));
let chromium = null; try { ({ chromium } = require('playwright-core')); } catch (e) {}
if (!CHROME || !chromium) { console.log('update: skipped (needs Chrome and playwright-core)'); process.exit(0); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error(m); };
let srv = null;
function deploy(version) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, PORT: String(PORT), RENDER_GIT_COMMIT: version.repeat(7), RATE_LIMIT: '100000' };
    delete env.REDIS_URL; delete env.STORE_URL; delete env.POSTHOG_KEY;
    srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    srv.stdout.on('data', (d) => { if (/listening/.test(String(d))) resolve(); });
    srv.on('exit', (c) => { if (c) reject(new Error('server exited ' + c)); });
    setTimeout(() => reject(new Error('server did not start')), 15000);
  });
}
async function stop() { if (srv) { srv.kill('SIGKILL'); await new Promise((r) => srv.once('exit', r)); srv = null; } }
const ev = (pg, fn) => pg.evaluate(fn).catch(() => null); // a reload can land mid-call
const until = async (fn, ms, what) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await sleep(100); } throw new Error('timed out: ' + what); };

(async () => {
  const browser = await chromium.launch({ executablePath: CHROME });
  try {
    await deploy('a');
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await ctx.addInitScript(() => { try { localStorage.setItem('lc-sound', 'off'); localStorage.setItem('lc-install', 'done'); localStorage.setItem('lc-pw-intro', '1'); localStorage.setItem('lc-coach-done', '1'); } catch (e) {} });
    const page = await ctx.newPage();
    const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    let loads = 0; page.on('framenavigated', (f) => { if (f === page.mainFrame()) loads++; });
    let heard = null; // the server version the phone last heard about
    page.on('websocket', (ws) => { ws.on('framereceived', (f) => { const m = /"build":"(\w+)"/.exec(String(f.payload)); if (m) heard = m[1]; }); });
    const ver = () => ev(page, () => window.LC_V);
    await page.goto(URL);
    await until(() => ev(page, () => !!(navigator.serviceWorker && navigator.serviceWorker.controller)), 10000, 'offline worker in control');
    assert((await ver()) === 'aaaaaaa', 'running A');

    // 1. deploy B while the app sits on Home: it updates itself, once
    await stop(); loads = 0; await deploy('b');
    await until(async () => (await ver()) === 'bbbbbbb', 20000, 'moved to B by itself');
    assert(loads === 1, 'one reload, got ' + loads);
    assert(!(await page.$('#updateBar')), 'no "new version" bar');
    await sleep(3000);
    assert(loads === 1 && (await ver()) === 'bbbbbbb', 'no reload loop');

    // 2. offline, the saved copy still opens
    await ctx.setOffline(true);
    await page.reload(); await page.waitForLoadState('domcontentloaded');
    assert((await ver()) === 'bbbbbbb', 'opens offline from the saved copy');
    await ctx.setOffline(false);
    await page.reload(); await until(() => ev(page, () => !!document.querySelector('#haPractice, #practiceRow')), 10000, 'back online');

    // 3. deploy C in the middle of a practice round: nothing happens until the round is left
    await sleep(1500); // let the home screen settle (sheets that open by themselves on start)
    await until(async () => { await ev(page, () => { const b = document.querySelector('#practiceRow'); b.click(); }); await sleep(500); return ev(page, () => !document.querySelector('#practice').hidden); }, 8000, 'practice sheet');
    await page.click('#prStart');
    await until(() => ev(page, () => !!document.querySelector('.t2-seats')), 5000, 'practice round');
    await stop(); loads = 0; await deploy('c');
    await until(() => heard === 'ccccccc', 30000, 'phone hears about C');
    await sleep(5000);
    assert(loads === 0 && (await ver()) === 'bbbbbbb', 'no reload mid-round');
    await page.click('#menuBtn'); await sleep(400);
    await page.click('#menuHome'); // End practice
    await until(async () => (await ver()) === 'ccccccc', 15000, 'moved to C after leaving the round');
    assert(loads === 1, 'one reload after the round, got ' + loads);

    // 4. a page that can't become the server's version (old and new servers overlapping): one try, then it stays put
    const ctx2 = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
    const p2 = await ctx2.newPage();
    // this page always says it is version Z, whatever the server sends, so the versions never agree
    await p2.addInitScript(() => { Object.defineProperty(window, 'LC_V', { get: () => 'zzzzzzz', set() {} }); });
    let loads2 = 0; p2.on('framenavigated', (f) => { if (f === p2.mainFrame()) loads2++; });
    await p2.goto(URL + '/');
    await sleep(9000);
    assert(loads2 === 2, 'reloaded once, then stopped: ' + loads2 + ' loads');

    assert(!errors.length, 'page errors: ' + errors.join(' | '));
    console.log('update: moves to the new version by itself, no bar, one reload, waits out a round, opens offline, no loop: ok');
    await browser.close(); await stop(); process.exit(0);
  } catch (e) {
    console.error('update test FAILED:', e.message);
    await browser.close().catch(() => {}); await stop(); process.exit(1);
  }
})();
