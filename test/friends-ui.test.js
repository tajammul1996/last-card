// Friends in a real browser (390x844): people you played with on Home (real players only), Add friend, a request
// accepted from the Friends tab with the ask to turn on pings, a friend's table with Count me in, a table ping,
// the avatar picker, the lobby listing who was pinged, and a friend's profile. SHOTS=<dir> saves screenshots.
const fs = require('fs');
const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => p && fs.existsSync(p));
let chromium = null; try { ({ chromium } = require('playwright-core')); } catch (e) {}
if (!CHROME || !chromium) { console.log('friends-ui: skipped (needs Chrome and playwright-core)'); process.exit(0); }
Object.assign(process.env, { PORT: '3995', RATE_LIMIT: '100000', EMAIL_TEST: '1', QUICK_WAIT_MS: '300', QUICK_COUNT_MS: '200', BOT_SPEED: '0.02', READY_DEAL_MS: '600000', POSTHOG_KEY: 'phc_test', ANALYTICS_MEMORY: '1', EMAIL_GATE: '0' });
delete process.env.REDIS_URL; delete process.env.STORE_URL; delete process.env.PLAY_FIRST;
const S = require('../server.js');
const Accounts = require('../accounts.js');
const Mailer = require('../mailer.js');
const { io } = require('socket.io-client');
const URL = 'http://localhost:3995', sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error(m); };
const ok = (m) => console.log('  ok ' + m);
const tok = () => Math.random().toString(36).slice(2).padEnd(12, 'x') + Math.random().toString(36).slice(2, 10);
const until = async (fn, ms, what) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await sleep(60); } throw new Error('timed out: ' + what); };
const SHOT = process.env.SHOTS || '';
const shot = async (pg, n) => { if (SHOT) await pg.screenshot({ path: `${SHOT}/fr-${n}.png` }); };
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
async function winNow(c) {
  const t = S.tables.get(c.view.code), me = c.view.me;
  t.s.hands[me] = ['r9']; t.s.discard.push('r3'); t.s.color = 'r'; t.s.pending = 0; t.s.drew = false; t.s.turn = t.s.order.indexOf(me); t.s.turnAt = Date.now(); S._broadcast(t);
  await until(() => c.view.hand && c.view.hand.length === 1 && c.view.order[c.view.turn] === me, 3000, 'rigged turn');
  await c.call('play', { i: 0, color: 'r', called: true }); await until(() => c.view.status === 'over', 3000, 'over');
}
let browser;
(async () => {
  await S.ready;
  browser = await chromium.launch({ executablePath: CHROME });
  const ay = await user('ayesha'), ka = await user('kabir'), me = await user('meera');
  // a round together, then a Play now game for ayesha with computer players
  const t0 = await ay.call('create', {}); await ka.call('join', { code: t0.code }); await me.call('join', { code: t0.code });
  await until(() => ay.view && ay.view.players.length === 3, 3000, 'seated'); await ay.call('start'); await until(() => ay.view.status === 'playing', 3000, 'dealt');
  await winNow(ay); await ay.call('endGame'); await ka.call('leave'); await me.call('leave'); ay.view = null;
  await ay.call('playNow'); await until(() => ay.view && ay.view.status === 'playing', 6000, 'Play now');
  const botNames = [...S.tables.get(ay.view.code).players.values()].filter((p) => p.bot).map((p) => p.name);
  await winNow(ay); await ay.call('leave');

  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const items = { 'lc-sound': 'off', 'lc-install': 'done', 'lc-coach-done': '1', 'lc-pw-intro': '1', 'lc-rew-seen': '1', 'lc-keep-asks': JSON.stringify({ n: 1, at: Date.now() }), 'lc-signed-up': String(Date.now() - 30 * 864e5), 'lc-session': ay.sess.session, 'lc-me': JSON.stringify({ name: 'ayesha', key: 'ayesha', slug: 'ayesha', protect: 'email' }) };
  await ctx.addInitScript((it) => { if (!sessionStorage.getItem('qa')) { for (const [k, v] of Object.entries(it)) localStorage.setItem(k, v); sessionStorage.setItem('qa', '1'); } }, items);
  const pg = await ctx.newPage(); pg.setDefaultTimeout(6000);
  const errs = []; pg.on('pageerror', (e) => errs.push(e.message));
  await pg.goto(URL + '/'); await sleep(2500);

  // 1. Home: people you played with, real players only
  await pg.waitForSelector('.frpw #pwChoose');
  assert(/Add (kabir and meera|meera and kabir)\?/.test(await pg.textContent('#pwT')), 'one card: Add kabir and meera?');
  await pg.click('#pwChoose');
  const listed = await pg.$$eval('.frpw .frrow b', (els) => els.map((e) => e.textContent).sort());
  assert(listed.join() === 'kabir,meera', 'people you played with: ' + listed);
  assert(botNames.length >= 2, 'ayesha also played computer players (' + botNames + '), and none is listed'); // a computer player can share a real player's name, so compare by count
  assert(!(await pg.$('.seat [data-fradd], .t2-tag [data-fradd]')), 'no Add friend on seats');
  await shot(pg, '1-played-with');
  ok('Home lists the real people you played with, no computer players');

  // 2. Add friend → Requested; kabir accepts
  // the tap shows it's working straight away (no waiting on the server to look alive)
  const busy = await pg.evaluate(() => { const b = document.querySelector('.frpw [data-fradd="kabir"]'); b.click(); return { busy: b.getAttribute('aria-busy'), text: b.textContent }; });
  assert(busy.busy === 'true' && /Sending/.test(busy.text), 'Add friend shows Sending… at once: ' + JSON.stringify(busy));
  await pg.waitForSelector('.frpw .chip-wait');
  assert((await ka.call('friendAnswer', { key: 'ayesha', accept: true })).ok, 'kabir accepts');
  await until(() => pg.evaluate(() => /kabir accepted/.test(document.body.textContent)), 3000, 'accepted toast');
  ok('Add friend shows Sending… at once, then Requested; the acceptance shows up');

  // 3. meera asks; Friends tab shows the request; Accept → friends, with the ask to turn on pings
  await me.call('friendAsk', { key: 'ayesha' });
  await until(() => pg.evaluate(() => !document.querySelector('#frDot').hidden), 3000, 'request dot on the Friends tab');
  await pg.click('#tabbar a[data-tab="friends"]'); await pg.waitForSelector('#homeFriends [data-fracc="meera"]');
  await shot(pg, '2-friends-request');
  const acc = await pg.evaluate(() => { const b = document.querySelector('#homeFriends [data-fracc="meera"]'); b.click(); return b.getAttribute('aria-busy'); });
  assert(acc === 'true', 'Accept shows it’s working at once');
  await pg.waitForSelector('#frSheet:not([hidden]) #frSheetT');
  assert(/You and meera are friends/.test(await pg.textContent('#frSheetT')), 'friends now');
  await shot(pg, '3-friends-now');
  await pg.click('#frSheet [data-close="frSheet"]');
  ok('a request answered from the Friends tab, then the ask to turn on pings');

  // 4. kabir opens a table: ayesha gets a ping; the Friends tab offers Watch and Count me in
  const kt = await ka.call('create', {});
  assert(kt.pinged.some((x) => x.key === 'ayesha' && x.how === 'app'), 'ayesha pinged in the app: ' + JSON.stringify(kt.pinged));
  await until(() => pg.evaluate(() => /kabir opened a table/.test(document.body.textContent)), 3000, 'ping toast');
  await shot(pg, '4-ping-toast');
  await me.call('join', { code: kt.code }); await ka.call('start'); await until(() => ka.view.status === 'playing', 3000, 'kabir dealt');
  await pg.click('#tabbar a[data-tab="friends"]'); await sleep(300); await pg.click('#tabbar a[data-tab="friends"]');
  await pg.waitForSelector(`#homeFriends [data-frin="${kt.code}"]`);
  await shot(pg, '5-friends-tab');
  const cin = await pg.evaluate((code) => { const b = document.querySelector(`#homeFriends [data-frin="${code}"]`); b.click(); return b.getAttribute('aria-busy'); }, kt.code);
  assert(cin === 'true', 'Count me in shows it’s working at once');
  await until(() => pg.evaluate(() => location.hash.length === 5), 4000, 'at kabir’s table');
  await until(() => { const p = [...S.tables.get(kt.code).players.values()].find((x) => x.account === 'ayesha'); return p && !p.watchOnly; }, 3000, 'counted in');
  await sleep(600); await shot(pg, '6-counted-in');
  ok('a friend’s table: ping, then Count me in from the Friends tab');

  // 5. avatar: pick one from You
  await ka.call('endGame'); await sleep(400);
  await pg.goto(URL + '/#you'); await sleep(2000);
  await pg.evaluate(() => document.querySelectorAll('.sheet:not([hidden])').forEach((x) => { x.hidden = true; })); // kabir's “game over” summary from the table he just ended
  await pg.click('#youAv'); await pg.waitForSelector('#frSheet:not([hidden]) [data-avpick="moon"]');
  await pg.click('[data-avpick="moon"]'); await shot(pg, '7-avatar-picker');
  await pg.click('#avSave'); await sleep(500);
  assert((await Accounts.prefsOf('ayesha')).av === 'moon', 'avatar saved');
  await shot(pg, '8-you');
  ok('avatar picked from You');

  // 6. open a table from Home: the lobby lists who was pinged
  await pg.goto(URL + '/'); await sleep(2000);
  await pg.click('#rowFriends'); await pg.waitForSelector('.frpinged');
  const pinged = await pg.$$eval('.frpinged .frrow b', (els) => els.map((e) => e.textContent).sort());
  assert(pinged.join() === 'kabir,meera', 'pinged: ' + pinged);
  await shot(pg, '9-lobby-pinged');
  ok('opening a table pings friends; the lobby lists them');

  // 7. a friend's profile
  await pg.goto(URL + '/#friends'); await sleep(2000);
  await pg.click('#homeFriends [data-frprof="kabir"]'); await pg.waitForSelector('#frSheet:not([hidden]) #prInvite');
  assert(await pg.$('#prMute') && await pg.$('#prUnfriend') && await pg.$('#prBlock'), 'mute, unfriend, block');
  await shot(pg, '10-profile');
  ok('a friend’s profile: invite, mute, unfriend, block');

  assert(!errs.length, 'page errors: ' + errs.join(' | '));
  console.log('friends-ui: played-with, add, accept, pings ask, ping toast, count me in, avatar, lobby pinged, profile: ok');
  await browser.close(); process.exit(0);
})().catch(async (e) => { console.error('FAIL', e.message); try { await browser.close(); } catch (x) {} process.exit(1); });
