// Every button that waits for the server shows it is working at once: on a phone with 300 ms to the server,
// the tapped button is busy (or changed, or the screen moved on) within 100 ms. Real browser at 390x844.
const fs = require('fs');
const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => p && fs.existsSync(p));
let chromium = null; try { ({ chromium } = require('playwright-core')); } catch (e) {}
if (!CHROME || !chromium) { console.log('busy: skipped (needs Chrome and playwright-core)'); process.exit(0); }
Object.assign(process.env, { PORT: '3952', RATE_LIMIT: '100000', EMAIL_TEST: '1', QUICK_WAIT_MS: '600000', QUICK_COUNT_MS: '200', BOT_SPEED: '0.02', READY_DEAL_MS: '600000', EMAIL_GATE: '0' });
delete process.env.REDIS_URL; delete process.env.STORE_URL; delete process.env.PLAY_FIRST;
const S = require('../server.js');
const Mailer = require('../mailer.js');
const { io } = require('socket.io-client');
const URL = 'http://localhost:3952', LAT = 300, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error(m); };
const ok = (m) => console.log('  ok ' + m);
const tok = () => Math.random().toString(36).slice(2).padEnd(12, 'x') + Math.random().toString(36).slice(2, 10);
const until = async (fn, ms, what) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await sleep(60); } throw new Error('timed out: ' + what); };
function client() {
  const s = io(URL, { transports: ['websocket'], forceNew: true });
  const p = { s, token: tok(), call: (ev, d) => new Promise((r) => s.emit(ev, d || {}, r)) };
  s.on('state', (v) => { p.view = v; });
  p.ready = new Promise((r) => s.on('connect', async () => { await p.call('hello', { token: p.token }); r(); }));
  return p;
}
async function user(name) {
  const c = client(); await c.ready;
  const st = await c.call('signupStart', { name, email: name + '@example.com' });
  c.sess = await c.call('emailVerify', { id: st.id, code: Mailer.outbox.filter((m) => m.to === name + '@example.com').slice(-1)[0].code });
  return c;
}
// the browser's messages reach the server LAT ms late (a phone on mobile data); test clients are not slowed
S.io.on('connection', (sock) => {
  if (!/Chrome/.test(sock.handshake.headers['user-agent'] || '')) return;
  const orig = sock.onevent; sock.onevent = function (packet) { setTimeout(() => orig.call(this, packet), LAT); };
});
// tap, then watch the button for 100 ms: busy, its text changed, or it left the page (the next screen is up)
const TAP = `(sel) => new Promise((res) => {
  const el = document.querySelector(sel); if (!el) return res({ missing: sel });
  const text = el.textContent, t0 = performance.now();
  el.click();
  const look = () => {
    const ms = Math.round(performance.now() - t0);
    if (el.getAttribute('aria-busy') === 'true') return res({ ms, how: 'busy' });
    if (!el.isConnected || el.closest('[hidden]')) return res({ ms, how: 'moved on' });
    if (el.textContent !== text) return res({ ms, how: 'changed' });
    if (ms > 100) return res({ ms, how: 'nothing' });
    setTimeout(look, 4);
  };
  look();
})`;
(async () => {
  await S.ready;
  const browser = await chromium.launch({ executablePath: CHROME });
  try {
    const host = await user('bz_host'), amy = await user('bz_amy');
    // one finished game, so Home shows Play now
    const t0 = await host.call('create', {}); await amy.call('join', { code: t0.code });
    await until(() => host.view && host.view.players.length === 2, 3000, 'seated'); await host.call('start');
    await until(() => host.view.status === 'playing', 3000, 'dealt');
    const t = S.tables.get(host.view.code), me = host.view.me;
    t.s.hands[me] = ['r9']; t.s.discard.push('r3'); t.s.color = 'r'; t.s.pending = 0; t.s.drew = false; t.s.turn = t.s.order.indexOf(me); t.s.turnAt = Date.now(); S._broadcast(t);
    await until(() => host.view.hand.length === 1 && host.view.order[host.view.turn] === me, 3000, 'turn');
    await host.call('play', { i: 0, color: 'r', called: true }); await until(() => host.view.status === 'over', 3000, 'over');
    await host.call('endGame'); await amy.call('leave'); host.s.disconnect();

    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const items = { 'lc-sound': 'off', 'lc-install': 'done', 'lc-coach-done': '1', 'lc-pw-intro': '1', 'lc-rew-seen': '1', 'lc-keep-asks': JSON.stringify({ n: 1, at: Date.now() }), 'lc-signed-up': String(Date.now() - 30 * 864e5), 'lc-session': host.sess.session, 'lc-me': JSON.stringify({ name: 'bz_host', key: 'bz_host', slug: 'bz_host', protect: 'email' }) };
    await ctx.addInitScript((it) => { if (!sessionStorage.getItem('qa')) { for (const [k, v] of Object.entries(it)) localStorage.setItem(k, v); sessionStorage.setItem('qa', '1'); } }, items);
    const pg = await ctx.newPage(); const errs = []; pg.on('pageerror', (e) => errs.push(e.message));
    const tap = async (name, sel) => { const r = await pg.evaluate(`(${TAP})(${JSON.stringify(sel)})`); assert(!r.missing, `${name}: no ${sel}`); assert(r.how !== 'nothing', `${name}: nothing showed within 100 ms`); ok(`${name}: ${r.how} in ${r.ms} ms`); return r; };

    await pg.goto(URL + '/'); await until(() => pg.evaluate(() => !!document.querySelector('#nowGo')), 8000, 'Home');
    await sleep(1200);
    await tap('Play now', '#nowGo');
    await sleep(1500); await pg.goto(URL + '/'); await until(() => pg.evaluate(() => !!document.querySelector('#rowFriends')), 8000, 'Home again'); await sleep(1000);
    await tap('Open your table', '#rowFriends');
    await until(() => pg.evaluate(() => /#[A-Z]{4}/.test(location.hash) && !!document.querySelector('#copyBtn')), 8000, 'lobby');
    await tap('Copy link', '#copyBtn');
    const code = await pg.evaluate(() => location.hash.slice(1));
    const amy2 = amy; await amy2.call('join', { code });
    await until(() => pg.evaluate(() => { const b = document.querySelector('#startBtn'); return b && !b.disabled && !b.getAttribute('aria-disabled'); }), 8000, 'Deal ready');
    await tap('Deal', '#startBtn');
    await until(() => pg.evaluate(() => !!document.querySelector('#hand .hcard')), 8000, 'dealt');
    // amy wins; the host sees the round end and taps I'm in
    await until(() => amy2.view && amy2.view.status === 'playing', 3000, 'amy sees the deal');
    const tb = S.tables.get(code), aid = amy2.view.me;
    tb.s.hands[aid] = ['g9']; tb.s.discard.push('g3'); tb.s.color = 'g'; tb.s.pending = 0; tb.s.drew = false; tb.s.turn = tb.s.order.indexOf(aid); tb.s.turnAt = Date.now(); S._broadcast(tb);
    await until(() => amy2.view.order[amy2.view.turn] === aid && amy2.view.hand.length === 1, 3000, 'amy turn');
    await amy2.call('play', { i: 0, color: 'g', called: true });
    await until(() => pg.evaluate(() => !!document.querySelector('#readyBtn')), 8000, 'round over');
    await sleep(800);
    await tap('I’m in', '#readyBtn');
    assert(!errs.length, 'page errors: ' + errs.join(' | '));
    console.log('busy: every server-waiting button answers at once ok');
  } finally { await browser.close(); }
  process.exit(0);
})().catch((e) => { console.error('FAIL busy:', e.message); process.exit(1); });
