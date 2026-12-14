// The UX audit fixes, in a real browser at 360×640 (the smallest common phone):
// compressed first load and an invite-shaped loading screen, someone else's turn, your turn held while offline,
// joining between rounds, 6+ players in one row, Practice's Start in view, no red name error while typing,
// a locked PIN that offers a way back in, no empty buttons, and no email pop-up after an early round.
const fs = require('fs');
const http = require('http');
const zlib = require('zlib');
const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => p && fs.existsSync(p));
let chromium = null; try { ({ chromium } = require('playwright-core')); } catch (e) {}
if (!CHROME || !chromium) { console.log('ux: skipped (needs Chrome and playwright-core)'); process.exit(0); }

Object.assign(process.env, { PORT: '3988', EMAIL_TEST: '1', RATE_LIMIT: '100000', READY_DEAL_MS: '600000', HOLD_MS: '30000', EMAIL_GATE: '0' }); // the email gate has its own test; the PIN host here opens several tables
delete process.env.REDIS_URL; delete process.env.STORE_URL; delete process.env.POSTHOG_KEY;
const S = require('../server.js');
const Accounts = require('../accounts.js');
const Mailer = require('../mailer');
const E = require('../public/engine.js');
const { io } = require('socket.io-client');
const URL = 'http://localhost:3988', sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error(m); };
const tok = () => Math.random().toString(36).slice(2).padEnd(12, 'x') + Math.random().toString(36).slice(2, 10);
const until = async (fn, ms, what) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await sleep(100); } throw new Error('timed out: ' + what); };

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
  return { c, sess: v, name };
}
async function pinUser(name, extra) { await Accounts._legacy(name, extra); const c = client(); await c.ready; const v = await c.call('login', { name, pin: '1234', mode: 'back' }); return { c, sess: v, name }; }
// the other players take a moment (as people do), so their turn is on screen long enough to check on a slow machine
function autoplay(ps, think = 700) {
  let on = true;
  (async () => {
    while (on) {
      for (const p of ps) {
        let w = p.view; if (!w || w.status !== 'playing' || w.order[w.turn] !== w.me) continue;
        await sleep(think); w = p.view; if (!on || !w || w.status !== 'playing' || w.order[w.turn] !== w.me) continue;
        const R = { discard: [w.top], color: w.color, pending: w.pending };
        const ok = w.hand.map((_, k) => k).filter((k) => (!w.drew || k === w.hand.length - 1) && E.canPlay(w.hand[k], R));
        if (ok.length) await p.call('play', { i: ok[0], color: 'r', called: true }); else await p.call(w.drew ? 'pass' : 'draw');
      }
      await sleep(150);
    }
  })();
  return () => { on = false; };
}
async function playOut(ps) { for (let i = 0; i < 4000; i++) { const v = ps[0].view; if (!v || v.status !== 'playing') return; await sleep(20); } }
function get(path, enc) {
  return new Promise((resolve, reject) => http.get(URL + path, { headers: enc ? { 'accept-encoding': enc } : {} }, (res) => { const b = []; res.on('data', (d) => b.push(d)); res.on('end', () => resolve({ res, body: Buffer.concat(b) })); }).on('error', reject));
}

let browser;
async function page(sess, ls, o = {}) {
  const ctx = await browser.newContext({ viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true });
  const items = { 'lc-sound': 'off', 'lc-coach-done': '1', 'lc-pw-intro': '1', 'lc-install': 'done', 'lc-signed-up': String(Date.now() - 30 * 864e5), 'lc-keep-asks': JSON.stringify({ n: 9, at: Date.now() }), ...(ls || {}) };
  if (sess) { items['lc-session'] = sess.session; items['lc-me'] = JSON.stringify({ name: sess.name, key: sess.key, slug: sess.slug || sess.key, protect: sess.protect || 'pin', pending: sess.pending || null }); }
  await ctx.addInitScript((it) => {
    try { if (!sessionStorage.getItem('qa-init')) { for (const [k, v] of Object.entries(it)) localStorage.setItem(k, v); sessionStorage.setItem('qa-init', '1'); } } catch (e) {}
    // the test can cut the connection: open sockets close and new ones fail until it's restored
    const WS = window.WebSocket, open = [];
    window.__net = { down() { this.off = true; open.forEach((w) => { try { w.close(); } catch (e) {} }); }, up() { this.off = false; } };
    window.WebSocket = function (u, p) { const w = new WS(window.__net.off ? 'ws://127.0.0.1:9/' : u, p); open.push(w); return w; };
    window.WebSocket.prototype = WS.prototype; Object.assign(window.WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  }, items);
  const pg = await ctx.newPage();
  pg.setDefaultTimeout(8000);
  await pg.route('**/socket.io/**', (r) => pg.__off ? r.abort() : r.continue());
  pg.errs = []; pg.on('pageerror', (e) => pg.errs.push(e.message));
  if (o.path !== null) { await pg.goto(URL + (o.path || '/')); await sleep(o.wait || 2500); }
  return { ctx, pg };
}
const vis = (pg, sel) => pg.isVisible(sel).catch(() => false);
const myTurn = (pg) => pg.evaluate(() => !!document.querySelector('#turnBox.mine')).catch(() => false);
async function takeTurn(pg) { // play a card if one fits (picking a colour for a Wild), else draw or keep
  if (await vis(pg, '#picker')) { await pg.click('#picker button[data-col="r"]').catch(() => {}); return; }
  const play = await pg.$('#hand button[aria-label$="playable"]');
  if (play) await play.click().catch(() => {}); else await pg.click('#drawBtn').catch(() => {});
  await sleep(400);
  if (await vis(pg, '#picker')) await pg.click('#picker button[data-col="r"]').catch(() => {});
}

(async () => {
  await S.ready;
  browser = await chromium.launch({ executablePath: CHROME });
  try {
    // 1. compressed text, and the invite says so from the first paint
    { const br = await get('/', 'gzip, deflate, br'), gz = await get('/app.js?v=x', 'gzip'), raw = await get('/');
      assert(br.res.headers['content-encoding'] === 'br', 'the page goes out with brotli');
      assert(zlib.brotliDecompressSync(br.body).length === raw.body.length, 'brotli body is the page');
      assert(gz.res.headers['content-encoding'] === 'gzip' && gz.body.length < raw.body.length, 'scripts go out gzipped');
      assert(!raw.res.headers['content-encoding'], 'no compression unless asked for');
      assert(br.body.length < raw.body.length * 0.35, `about a quarter of the bytes (${br.body.length} of ${raw.body.length})`);
      const { ctx, pg } = await page(null, {}, { path: null });
      await pg.goto(URL + '/#ABCD', { waitUntil: 'domcontentloaded' });
      assert((await pg.textContent('#bootSk .bs-inv b')) === 'Table ABCD', 'loading screen names the table');
      await ctx.close(); console.log('  ok compression and invite loading screen'); }

    // 2. someone else's turn, a tap on Draw, the round played out, no email pop-up after an early round
    const host = await pinUser('uxhost'), mate = await emailUser('uxmate');
    { const { ctx, pg } = await page(host.sess);
      await pg.click('#rowFriends'); await until(() => pg.evaluate(() => /^#[A-Z]{4}$/.test(location.hash)), 5000, 'table opened');
      const code = await pg.evaluate(() => location.hash.slice(1));
      await mate.c.call('join', { code }); await sleep(500);
      const stop = autoplay([mate.c]);
      await pg.evaluate(() => { const b = document.querySelector('#startBtn, #readyBtn'); if (b) b.click(); }); await mate.c.call('ready').catch(() => {});
      await until(() => pg.evaluate(() => !!document.querySelector('#drawPile')), 8000, 'round dealt');
      let checked = false, theirH = 0;
      for (let i = 0; i < 600 && !checked; i++) {
        if (await pg.evaluate(() => !!document.querySelector('#gMain.theirs'))) {
          // the turn box can be mid-redraw for a frame under load: read it once it has text
          await until(() => pg.evaluate(() => ((document.querySelector('#turnBox') || {}).textContent || '').trim().length > 0), 2000, 'turn box drawn');
          const t = await pg.textContent('#turnBox');
          assert(/uxmate is playing/.test(t) && /You’re next/.test(t), 'turn box says who is playing and where you are: ' + t);
          assert(await pg.$('#turnBox .t2-who-av .av'), 'with their avatar');
          theirH = await pg.evaluate(() => { const t = document.querySelector('.t2-tag.me'); return t && t.getBoundingClientRect().height; });
          const op = await pg.evaluate(() => getComputedStyle(document.querySelector('#hand')).opacity);
          assert(Number(op) < 0.8, 'your hand rests on their turn');
          await pg.click('#drawPile'); await sleep(200);
          assert(/Wait for your turn/.test(await pg.textContent('#toasts')), 'a tap on the pile says wait');
          checked = true;
        } else if (await myTurn(pg)) { await takeTurn(pg); await sleep(100); } else await sleep(100);
      }
      assert(checked, 'saw their turn');
      // 3. your turn, then the connection drops: the turn is held, the clock paused, nothing tappable
      await until(() => myTurn(pg), 30000, 'my turn again');
      const mineH = await pg.evaluate(() => { const t = document.querySelector('.t2-tag.me'); return t && t.getBoundingClientRect().height; });
      assert(theirH && Math.abs(mineH - theirH) < 1, `your seat tile keeps its size on your turn (${theirH} → ${mineH})`);
      pg.__off = true; await pg.evaluate(() => window.__net.down());
      await until(() => pg.evaluate(() => !!document.querySelector('#gMain.held')), 8000, 'held state');
      const tb = await pg.textContent('#turnBox');
      assert(/Your turn is held/.test(tb) && /Get back within \d+ s/.test(tb), 'held turn box: ' + tb);
      const left = Number(await pg.textContent('#heldSec')); assert(left > 20 && left <= 30, 'about 30 s to get back: ' + left);
      assert(await pg.evaluate(() => getComputedStyle(document.querySelector('#hand')).pointerEvents === 'none'), 'hand can’t be tapped while held');
      await sleep(600); // the bar drops in
      const bar = await pg.evaluate(() => { const c = document.querySelector('#conn'), m = document.querySelector('#menuBtn'); return { c: !c.hidden && c.getBoundingClientRect().top, m: m.getBoundingClientRect().bottom, st: c.style.top, cls: c.className, mt: m.getBoundingClientRect().top }; });
      assert(bar.c === false || bar.c >= bar.m, `connection bar sits under the header (${JSON.stringify(bar)})`);
      pg.__off = false; await pg.evaluate(() => window.__net.up());
      await until(() => pg.evaluate(() => !document.querySelector('#gMain.held')), 15000, 'back online');
      // play the round out; no email pop-up for a player with fewer than 3 rounds
      for (let i = 0; i < 2000; i++) {
        if (await pg.evaluate(() => !!document.querySelector('#readyBtn, #winT'))) break;
        if (i === 1999) throw new Error('round never ended');
        if (await myTurn(pg)) await takeTurn(pg); else await sleep(100);
      }
      await sleep(3000);
      assert(await pg.isHidden('#keepSheet'), 'no email pop-up after an early round');
      stop();
      // 4. someone joins between rounds: no result for them, one button
      const nu = await emailUser('uxnew');
      const p2 = await page(nu.sess, {}, { path: '/#' + code, wait: 3000 });
      if (await vis(p2.pg, '#invJoin')) { await p2.pg.click('#invJoin'); await sleep(2500); }
      const sheet = await p2.pg.textContent('.over-sheet');
      assert(/You’re in, uxnew/.test(sheet), 'newcomer sheet: ' + sheet.slice(0, 120));
      assert(!/ wins/.test(sheet), 'no winner shown to someone who didn’t play');
      assert(/Deal me in/.test(await p2.pg.textContent('#readyBtn')), 'one button: Deal me in');
      assert(!(await p2.pg.$('#alertAsk')), 'no notification ask before their first round');
      assert(!p2.pg.errs.length && !pg.errs.length, 'page errors: ' + p2.pg.errs.concat(pg.errs).join(' | '));
      await p2.ctx.close(); await ctx.close(); console.log('  ok their turn, held turn, early-round email, newcomer'); }

    // 5. six players on a phone: one row, without you, names only for who's playing and who's next
    { const h = await emailUser('uxsix'); const { ctx, pg } = await page(h.sess);
      await pg.click('#rowFriends'); await until(() => pg.evaluate(() => /^#[A-Z]{4}$/.test(location.hash)), 5000, 'table');
      const code = await pg.evaluate(() => location.hash.slice(1)); const fr = [];
      for (let i = 0; i < 5; i++) { const f = await emailUser('uxsix_friend_' + 'abcde'[i]); await f.c.call('join', { code }); fr.push(f); }
      await sleep(600); await pg.evaluate(() => { const b = document.querySelector('#startBtn, #readyBtn'); if (b) b.click(); });
      for (const f of fr) await f.c.call('ready').catch(() => {});
      await until(() => pg.evaluate(() => !!document.querySelector('#seatStrip')), 8000, 'seat row');
      const st = await pg.evaluate(() => [...document.querySelectorAll('#seatStrip .t2-chip')].map((c) => ({ named: !!c.querySelector('.t2-who'), cur: c.classList.contains('cur'), nx: c.classList.contains('nx'), you: /\bYou\b/.test(c.textContent) })));
      assert(st.length === 5, '5 others in the row, got ' + st.length);
      assert(!st.some((c) => c.you), 'you are not in the row');
      assert(st.every((c) => c.named === (c.cur || c.nx)), 'names only for who is playing and who is next');
      const over = await pg.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
      assert(!over, 'no sideways scrolling');
      await ctx.close(); console.log('  ok six players in one row'); }

    // 5b. larger text (150%) with an 18-letter name: no sideways scrolling, the header stays on one line
    { const h = await emailUser('uxlongername18chr'); const { ctx, pg } = await page(h.sess);
      await pg.evaluate(() => { document.documentElement.style.fontSize = '150%'; }); await sleep(300);
      const r = await pg.evaluate(() => ({ sw: document.documentElement.scrollWidth, w: innerWidth, logo: document.querySelector('#home .logo').getBoundingClientRect().height }));
      assert(r.sw <= r.w + 1, `no sideways scrolling at 150% text (${r.sw} > ${r.w})`);
      assert(r.logo < 60, 'logo on one line: ' + r.logo);
      await ctx.close(); console.log('  ok larger text'); }

    // 6. Practice: Start is on screen without scrolling the sheet
    { const h = await emailUser('uxprac'); const { ctx, pg } = await page(h.sess);
      await pg.click('#rowPractice'); await sleep(600);
      const r = await pg.evaluate(() => { const b = document.querySelector('#prStart').getBoundingClientRect(); return b.bottom <= innerHeight && b.top >= 0; });
      assert(r, 'Start practice in view at 360×640');
      await ctx.close(); console.log('  ok practice start in view'); }

    // 7. sign-up: no red error while the name is still short
    { const { ctx, pg } = await page(null);
      await pg.click('#h1Play'); await sleep(400); await pg.fill('#siName', 'Ne'); await sleep(900);
      assert(!(await pg.evaluate(() => document.querySelector('#siHint').classList.contains('bad'))), 'a 2-letter name isn’t an error yet');
      await ctx.close(); console.log('  ok no early name error'); }

    // 8. a locked PIN offers a way back in instead of more guessing
    { await Accounts._legacy('uxlocked');
      for (let i = 0; i < 5; i++) { const c = client(); await c.ready; await c.call('login', { name: 'uxlocked', pin: '9999', mode: 'back' }); c.s.close(); }
      const { ctx, pg } = await page(null, { 'lc-known': JSON.stringify([{ name: 'uxlocked', at: Date.now() }]) });
      await pg.click('#h1Play'); await sleep(400);
      await pg.click('text=Continue as uxlocked'); await sleep(1200); // known on this phone: the PIN step
      if (await vis(pg, '#siPin')) { await pg.fill('#siPin', '1111'); await sleep(1500); if (await vis(pg, '#siGo')) { await pg.click('#siGo').catch(() => {}); await sleep(1200); } }
      const body = await pg.textContent('#siBody');
      assert(/PIN locked for now/.test(body), 'locked view: ' + body.slice(0, 160));
      assert(await vis(pg, '#siForgot') && !(await vis(pg, '#siGo')), 'reset button instead of Sign in');
      await ctx.close(); console.log('  ok locked PIN'); }

    // 9. an unconfirmed email before a code is sent: no empty buttons
    { const p = await pinUser('uxpend', { pendingEmail: 'uxpend@example.com' }); const { ctx, pg } = await page(p.sess);
      const empty = await pg.evaluate(() => [...document.querySelectorAll('button')].filter((b) => b.getClientRects().length && !b.closest('[hidden]') && !b.textContent.trim() && !b.getAttribute('aria-label')).map((b) => b.className));
      assert(!empty.length, 'empty buttons: ' + empty.join(', '));
      await ctx.close(); console.log('  ok no empty buttons'); }
    console.log('ux: all good');
  } finally { await browser.close(); }
  process.exit(0);
})().catch(async (e) => { console.error('ux FAILED:', e.message); try { await browser.close(); } catch (x) {} process.exit(1); });
