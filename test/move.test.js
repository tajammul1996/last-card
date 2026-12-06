// The old Render address forwards to the new one keeping the link: a personal /t/name path, the query
// (UTM tags, ?by=, ?src=push) and a table code in the hash.
const fs = require('fs');
const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => p && fs.existsSync(p));
let chromium = null; try { ({ chromium } = require('playwright-core')); } catch (e) {}
if (!CHROME || !chromium) { console.log('move: skipped (needs Chrome and playwright-core)'); process.exit(0); }

Object.assign(process.env, { PORT: '3976', PUBLIC_HOST: 'saylastcard.test', RATE_LIMIT: '100000' });
delete process.env.REDIS_URL; delete process.env.STORE_URL; delete process.env.POSTHOG_KEY;
const S = require('../server.js');
const OLD = 'http://last-card-old.onrender.com:3976';
const assert = (c, m) => { if (!c) throw new Error(m); };

(async () => {
  await S.ready;
  const browser = await chromium.launch({ executablePath: CHROME, args: ['--host-resolver-rules=MAP last-card-old.onrender.com 127.0.0.1'] });
  // where the old address sends the phone (the new address isn't served here, so just note it)
  const landed = async (path, seed) => {
    const ctx = await browser.newContext();
    if (seed) await ctx.addInitScript(() => { localStorage.setItem('lc-token', 'abcdefabcdefabcdef1234'); });
    const pg = await ctx.newPage();
    await pg.route('https://saylastcard.test/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: 'ok' }));
    await pg.goto(OLD + path);
    for (let i = 0; i < 60 && !/saylastcard\.test/.test(pg.url()); i++) await new Promise((r) => setTimeout(r, 100));
    const to = pg.url(); // the address bar, hash included
    await ctx.close();
    return to;
  };
  let to = await landed('/t/tara?by=Tara&utm_source=whatsapp&utm_medium=invite&utm_campaign=personal_link');
  assert(to === 'https://saylastcard.test/t/tara?by=Tara&utm_source=whatsapp&utm_medium=invite&utm_campaign=personal_link', 'personal link keeps its path and tags: ' + to);
  to = await landed('/?utm_source=reddit#ABCD');
  assert(to === 'https://saylastcard.test/?utm_source=reddit#ABCD', 'table link keeps its tags and code: ' + to);
  to = await landed('/?src=push&utm_source=push#ABCD', true);
  const u = new URL(to);
  assert(u.pathname === '/' && u.search === '?src=push&utm_source=push' && /^#handoff=[a-f0-9]{32}&back=%23ABCD$/.test(u.hash), 'signed-in phone: sign-in handed over, push flag, tags and code kept: ' + to);
  await browser.close();
  console.log('move: old address keeps the link · all passed');
  process.exit(0);
})().catch((e) => { console.error('move FAILED:', e.message); process.exit(1); });
