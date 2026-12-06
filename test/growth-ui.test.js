// Growth changes in a real browser at 360x640: UTM tags kept as first and latest touch, a push reopen keeps its tags,
// every link we hand out carries source tags (the screen still shows the short link), shares are counted on the
// server, a tagged personal link credits its owner, old links still open, and the dead-link page offers Play now.
const fs = require('fs');
const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => p && fs.existsSync(p));
let chromium = null; try { ({ chromium } = require('playwright-core')); } catch (e) {}
if (!CHROME || !chromium) { console.log('growth-ui: skipped (needs Chrome and playwright-core)'); process.exit(0); }

Object.assign(process.env, { PORT: '3978', RATE_LIMIT: '100000', POSTHOG_KEY: 'phc_test', ANALYTICS_MEMORY: '1', QUICK_WAIT_MS: '300', QUICK_COUNT_MS: '200' });
delete process.env.REDIS_URL; delete process.env.STORE_URL;
const S = require('../server.js');
const Accounts = require('../accounts.js');
const Analytics = require('../analytics');
const { io } = require('socket.io-client');
const URL = 'http://localhost:3978', sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error(m); };
const ok = (m) => console.log('ok · ' + m);
const tok = () => Math.random().toString(36).slice(2).padEnd(12, 'x') + Math.random().toString(36).slice(2, 10);
const until = async (fn, ms, what) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await sleep(100); } throw new Error('timed out: ' + what); };
const ev = (name, who) => Analytics.memory.filter((e) => e.event === name && (!who || e.distinctId === who));

let browser;
async function page(sess, path) {
  const ctx = await browser.newContext({ viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: URL });
  const items = { 'lc-sound': 'off', 'lc-coach-done': '1', 'lc-pw-intro': '1', 'lc-install': 'done', 'lc-signed-up': String(Date.now() - 30 * 864e5), 'lc-keep-asks': JSON.stringify({ n: 9, at: Date.now() }) };
  if (sess) { items['lc-session'] = sess.session; items['lc-me'] = JSON.stringify({ name: sess.name, key: sess.key, slug: sess.slug || sess.key, protect: 'pin' }); }
  await ctx.addInitScript((it) => { try { if (!sessionStorage.getItem('qa-init')) { for (const [k, v] of Object.entries(it)) localStorage.setItem(k, v); sessionStorage.setItem('qa-init', '1'); } } catch (e) {} }, items);
  const pg = await ctx.newPage();
  pg.setDefaultTimeout(4000);
  await pg.route('**/static/array.js', (r) => r.abort()); // no PostHog script in tests: the game carries on without it
  pg.errs = []; pg.on('pageerror', (e) => pg.errs.push(e.message));
  await pg.goto(URL + path); await sleep(2200);
  return { ctx, pg };
}
const ls = (pg, k) => pg.evaluate((key) => { try { return JSON.parse(localStorage.getItem(key)); } catch (e) { return null; } }, k);

(async () => {
  await S.ready;
  browser = await chromium.launch({ executablePath: CHROME });
  await Accounts._legacy('Tara');
  const c = io(URL, { transports: ['websocket'], forceNew: true });
  const call = (e, d) => new Promise((r) => c.emit(e, d || {}, r));
  await new Promise((r) => c.on('connect', r)); await call('hello', { token: tok() });
  const tara = await call('login', { name: 'Tara', pin: '1234', mode: 'back' });
  c.close();

  // ---- first touch kept, latest touch replaced; the server records the landing ----
  const A = await page(tara, '/?utm_source=reddit&utm_medium=post&utm_campaign=dec_launch');
  let f = await ls(A.pg, 'lc-attr-first'), l = await ls(A.pg, 'lc-attr-last');
  assert(f && f.utm_source === 'reddit' && l && l.utm_campaign === 'dec_launch', 'first visit kept: ' + JSON.stringify([f, l]));
  await until(() => ev('landing_page_viewed', 'tara').some((e) => e.properties.landing_utm_source === 'reddit'), 3000, 'landing on the server');
  await A.pg.goto(URL + '/?utm_source=discord&utm_medium=community'); await sleep(1800);
  f = await ls(A.pg, 'lc-attr-first'); l = await ls(A.pg, 'lc-attr-last');
  assert(f.utm_source === 'reddit' && l.utm_source === 'discord', 'first touch never overwritten, latest replaced: ' + JSON.stringify([f.utm_source, l.utm_source]));
  const lp = ev('landing_page_viewed', 'tara').slice(-1)[0].properties;
  assert(lp.$set_once.first_utm_source === 'reddit' && lp.$set.last_utm_source === 'discord' && lp.path_type === 'home', 'person gets first and latest: ' + JSON.stringify([lp.$set_once, lp.$set]));
  ok('UTM: first touch kept, latest touch replaced, landing recorded on the server');

  // ---- a push reopen drops only its own src flag ----
  await A.pg.goto(URL + '/?src=push&utm_source=push_test'); await sleep(1800);
  const search = await A.pg.evaluate(() => location.search);
  assert(search === '?utm_source=push_test', 'push reopen keeps the tags: ' + search);
  ok('push reopen keeps the rest of the query');

  // ---- every link we hand out is tagged; the screen shows it short ----
  await A.pg.goto(URL + '/'); await sleep(1800);
  const wa = decodeURIComponent(await A.pg.getAttribute('#waBtn', 'href'));
  assert(/\/t\/tara\?by=Tara&utm_source=whatsapp&utm_medium=invite&utm_campaign=personal_link/.test(wa), 'home WhatsApp link tagged: ' + wa);
  await A.pg.evaluate(() => document.getElementById('createBtn').click());
  await A.pg.waitForSelector('#lbWa', { state: 'attached' });
  const lbWa = decodeURIComponent(await A.pg.getAttribute('#lbWa', 'href'));
  assert(/utm_source=whatsapp&utm_medium=invite/.test(lbWa) && /by=Tara/.test(lbWa), 'lobby WhatsApp link tagged: ' + lbWa);
  const qr = decodeURIComponent(await A.pg.getAttribute('#lbQr img', 'src'));
  assert(/utm_source=qr/.test(qr), 'QR code tagged: ' + qr);
  const copyLabel = await A.pg.textContent('#copyBtn');
  assert(!/utm_|by=/.test(copyLabel), 'the button still shows the short link: ' + copyLabel);
  const before = ev('invite_shared', 'tara').length;
  await A.pg.click('#copyBtn'); await sleep(400);
  const copied = await A.pg.evaluate(() => navigator.clipboard.readText());
  assert(/utm_source=copy&utm_medium=invite/.test(copied), 'copied link tagged: ' + copied);
  await until(() => ev('invite_shared', 'tara').length === before + 1, 2000, 'share counted on the server');
  const sh = ev('invite_shared', 'tara').slice(-1)[0].properties;
  assert(sh.method === 'copy' && sh.from === 'lobby' && sh.table_code && ev('invite_created', 'tara').length >= 1, 'invite_shared + invite_created from the server: ' + JSON.stringify(sh));
  ok('WhatsApp, QR and Copy links tagged; shares counted on the server');

  // ---- the tagged link, opened by a new phone: the owner is credited and remembered ----
  const B = await page(null, copied.replace(/^https?:\/\/[^/]+/, ''));
  await B.pg.waitForSelector('#inviteBody h1');
  assert(!(await B.pg.evaluate(() => Object.keys(localStorage).some((k) => /came|inviter/.test(k)))), 'who invited is kept on the server, not in the page');
  const op = ev('invite_opened').slice(-1)[0].properties;
  assert(op.inviter === 'tara' && op.utm_source === 'copy' && op.is_reload === false && op.already_seated === false, 'invite_opened credits the sharer with the source: ' + JSON.stringify(op));
  await B.pg.reload(); await sleep(2000);
  assert(ev('invite_opened').slice(-1)[0].properties.is_reload === true, 'a reload is marked as one');
  ok('tagged link opened by a new phone: inviter and source recorded, reload marked');

  // ---- old links (no tags, table code in the hash) still open ----
  const code = [...S.tables.values()].find((t) => [...t.players.values()].some((p) => p.account === 'tara')).code;
  await B.pg.goto(URL + '/#' + code); await sleep(1800);
  const h1 = await B.pg.textContent('#inviteBody h1');
  assert(/Tara/.test(h1), 'old table link opens the invitation: ' + h1);
  ok('old /#CODE links still open the table');

  // ---- the dead-link page: Play now added, the old choices kept, the choice counted ----
  await B.pg.goto(URL + '/#QZQZ'); await sleep(1800);
  for (const id of ['#invHome2', '#invNew', '#invPlay', '#invCode']) assert(await B.pg.isVisible(id), 'recovery choice shown: ' + id);
  await B.pg.click('#invPlay'); await sleep(600);
  assert(await B.pg.isVisible('#signin'), 'Play now asks for a name first, as on Home: ' + JSON.stringify(await B.pg.evaluate(() => ({ hidden: document.getElementById('signin').hidden, view: document.body.className, hash: location.hash }))) + B.pg.errs.join('|') + await B.pg.evaluate(() => [...document.querySelectorAll('[id]')].filter((e) => e.offsetParent && /sheet|signin|auth|first/i.test(e.id)).map((e) => e.id).join(',')));
  await until(() => ev('invite_recovery_chosen').some((e) => e.properties.choice === 'play_now' && e.properties.table_code === 'QZQZ'), 2000, 'recovery choice on the server');
  assert((await ls(B.pg, 'lc-recovery')).choice === 'play_now', 'the page remembers the choice for its next visit');
  // the same for Open my table, which used to lose its name sheet when signed out
  await B.pg.goto(URL + '/?again=1#QZQX'); await sleep(1800);
  await B.pg.click('#invNew'); await sleep(600);
  assert(await B.pg.isVisible('#signin'), 'Open my table asks for a name first too');
  // signed in: straight to a Play now table, whose round says where it came from
  await A.pg.goto(URL + '/#QZQY'); await sleep(1800);
  await A.pg.click('#invPlay');
  await until(() => [...S.tables.values()].some((t) => t.pn && [...t.players.values()].some((p) => p.account === 'tara')), 4000, 'a Play now table');
  await until(() => ev('round_started', 'tara').some((e) => e.properties.after_recovery === 'play_now'), 8000, 'round after recovery');
  ok('dead-link page: Play now added next to the old choices; the choice and the next round are counted');

  const errs = A.pg.errs.concat(B.pg.errs);
  assert(!errs.length, 'no page errors: ' + errs.join(' | '));
  await browser.close();
  console.log('growth-ui: all passed');
  process.exit(0);
})().catch(async (e) => { console.error('growth-ui FAILED:', e.message); try { await browser.close(); } catch (x) {} process.exit(1); });
