// Desktop fit: at common laptop and monitor sizes (the page height a browser actually leaves), the whole game fits
// without scrolling: every card and its key number, the draw pile and the Last card! button are on screen, and the
// hand sits under the piles. Round over keeps the email box in view, and your table shows the link and QR code first.
const fs = require('fs');
const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => p && fs.existsSync(p));
let chromium = null; try { ({ chromium } = require('playwright-core')); } catch (e) {}
if (!CHROME || !chromium) { console.log('desktop-fit: skipped (needs Chrome and playwright-core)'); process.exit(0); }

Object.assign(process.env, { PORT: '3958', RATE_LIMIT: '100000', EMAIL_TEST: '1', QUICK_WAIT_MS: '300', QUICK_COUNT_MS: '200', READY_DEAL_MS: '600000', DEAL_MS: '200' });
delete process.env.REDIS_URL; delete process.env.STORE_URL; delete process.env.PLAY_FIRST; delete process.env.POSTHOG_KEY; delete process.env.BOT_SPEED;
const S = require('../server.js');
const URL = 'http://localhost:3958', sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error(m); };
const until = async (fn, ms, what) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await sleep(80); } throw new Error('timed out: ' + what); };

// inner page sizes: 1024×768, 1920 at 150% scaling, 1366×768, 1920 at 125%, 1920×1080
const SIZES = [[1024, 650], [1280, 609], [1366, 657], [1536, 730], [1920, 969]];

(async () => {
  await S.ready;
  const browser = await chromium.launch({ executablePath: CHROME });
  let n = 0;
  try {
    for (const [w, h] of SIZES) {
      const ctx = await browser.newContext({ viewport: { width: w, height: h } });
      await ctx.addInitScript(() => { try { localStorage.setItem('lc-sound', 'off'); localStorage.setItem('lc-install', 'done'); } catch (e) {} });
      const pg = await ctx.newPage(); pg.setDefaultTimeout(6000);
      const errs = []; pg.on('pageerror', (e) => errs.push(e.message));
      await pg.goto(URL + '/'); await sleep(1200);
      await pg.click('#h1Play'); await pg.waitForSelector('#siName', { state: 'visible' });
      const name = 'dfit' + (n++) + 'x';
      await pg.fill('#siName', name); await sleep(300); await pg.click('#siGo');
      let t = null;
      await until(() => (t = [...S.tables.values()].find((x) => [...x.players.values()].some((p) => p.name === name))), 8000, 'seated');
      await until(() => t.s.status === 'playing', 10000, 'dealt'); await sleep(2300);
      const me = [...t.players.values()].find((p) => p.name === name).id;
      const deal = (hand) => { t.s.hands[me] = hand; t.s.discard.push('y7'); t.s.color = 'y'; t.s.pending = 0; t.s.drew = false; t.s.unsafe = null; t.s.turn = t.s.order.indexOf(me); t.s.turnAt = Date.now(); S._broadcast(t); };
      const fit = () => pg.evaluate(() => {
        const vh = innerHeight, vw = innerWidth, g = document.querySelector('#gMain'), r = (s) => { const e = document.querySelector(s); return e && e.getBoundingClientRect(); };
        const cards = [...document.querySelectorAll('#hand .card')].map((e) => e.getBoundingClientRect()), keys = [...document.querySelectorAll('#hand kbd')].map((e) => e.getBoundingClientRect());
        const arm = r('[data-a="arm"]'), draw = r('#drawPile'), hand = r('#hand');
        const handMid = cards.length ? (cards[0].left + cards[cards.length - 1].right) / 2 : 0, piles = r('.ring-center .piles');
        return { vh, vw, scrolls: g.scrollHeight - g.clientHeight, lowCard: Math.max(...cards.map((c) => c.bottom)), lowKey: Math.max(...keys.map((k) => k.bottom)), keys: keys.length,
          arm: arm && arm.bottom, draw: draw && [draw.top, draw.bottom], handMid, pileMid: piles ? (piles.left + piles.right) / 2 : 0, handR: hand && hand.right };
      });
      // two cards: the Last card! moment
      deal(['y2', 'r5']); await sleep(1100);
      let m = await fit();
      const at = `${w}×${h}`;
      assert(m.scrolls <= 1, `${at}: the game area doesn't scroll (${m.scrolls}px over)`);
      assert(m.lowCard <= m.vh && m.lowKey <= m.vh, `${at}: cards and key numbers on screen (card ${Math.round(m.lowCard)}, key ${Math.round(m.lowKey)}, page ${m.vh})`);
      assert(m.arm && m.arm <= m.vh, `${at}: Last card! button on screen`);
      assert(m.draw && m.draw[0] >= 0 && m.draw[1] <= m.vh, `${at}: draw pile on screen`);
      assert(Math.abs(m.handMid - m.pileMid) < 90, `${at}: a short hand sits under the piles (hand ${Math.round(m.handMid)}, piles ${Math.round(m.pileMid)})`);
      // a big hand after a +4 stack: still on screen, first nine keyed
      deal(['r3', 'y5', 'g7', 'b1', 'yS', 'w', 'r9', 'g2', 'b4', 'r1', 'y8', 'gR', 'b6', 'r7', 'y3', 'g9']); await sleep(1100);
      m = await fit();
      assert(m.scrolls <= 1 && m.lowCard <= m.vh && m.lowKey <= m.vh, `${at}: a 16-card hand fits (card ${Math.round(m.lowCard)}, page ${m.vh})`);
      assert(m.keys === 9, `${at}: the first nine cards show their key (${m.keys})`);
      // round over: the email box is in view without scrolling
      deal(['y2']); await sleep(900);
      await pg.keyboard.press('1');
      await until(() => t.s.status !== 'playing', 5000, 'round over');
      await until(() => pg.evaluate(() => !!document.querySelector('.over-sheet input[type=email]')), 5000, 'email box');
      await sleep(400);
      const ov = await pg.evaluate(() => { const i = document.querySelector('.over-sheet input[type=email]').getBoundingClientRect(), c = document.querySelector('.over-sheet .sheet-card'); return { b: i.bottom, vh: innerHeight, inner: c.scrollTop }; });
      assert(ov.b <= ov.vh && ov.inner === 0, `${at}: round over shows the email box without scrolling (bottom ${Math.round(ov.b)}, page ${ov.vh})`);
      if (w >= 1280) assert(await pg.isVisible('#seatCopy'), `${at}: the seat can be sent by copying the link`);
      assert(!errs.length, `${at}: no page errors: ` + errs.join(' | '));
      await ctx.close();
      console.log(`  ok ${at}`);
    }
    // your table on a computer: copy link is the main button and the QR code is already showing
    { const ctx = await browser.newContext({ viewport: { width: 1366, height: 657 } });
      await ctx.addInitScript(() => { try { localStorage.setItem('lc-sound', 'off'); localStorage.setItem('lc-install', 'done'); } catch (e) {} });
      const pg = await ctx.newPage(); pg.setDefaultTimeout(6000);
      await pg.goto(URL + '/'); await sleep(1200);
      await pg.click('#h1Friends'); await pg.waitForSelector('#siName', { state: 'visible' });
      await pg.fill('#siName', 'dfithost'); await sleep(300); await pg.click('#siGo');
      await pg.waitForSelector('#copyBtn', { state: 'visible' });
      const l = await pg.evaluate(() => { const y = (s) => document.querySelector(s).getBoundingClientRect().top; const q = document.querySelector('#lbQr'); return { copy: y('#copyBtn'), wa: y('#lbWa'), qr: q && getComputedStyle(q).display !== 'none' && q.getBoundingClientRect().height > 100 }; });
      assert(l.copy < l.wa, 'copy link comes before WhatsApp on a computer');
      assert(l.qr, 'the QR code shows without a click on a computer');
      await ctx.close(); console.log('  ok your table: link and QR first'); }
    console.log('desktop-fit: the game fits at laptop sizes; round over and your table work on a computer');
  } finally { await browser.close(); }
  process.exit(0);
})().catch((e) => { console.error('desktop-fit FAILED:', e.message); process.exit(1); });
