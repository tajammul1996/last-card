// A closed table's note survives a restart (a Render deploy): it's kept in Redis for a day.
// Covers a table the host ended and one everyone left; a link opened after the restart still says why.
const { spawn, execSync } = require('child_process');
const { io } = require('socket.io-client');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PORT = 4113, URL = 'http://localhost:' + PORT, RPORT = 6393;
const env = { ...process.env, PORT, REDIS_URL: 'redis://127.0.0.1:' + RPORT, RATE_LIMIT: 1000 };
delete env.STORE_URL; delete env.POSTHOG_KEY;
const assert = (c, m) => { if (!c) throw new Error(m); };
const tok = () => Math.random().toString(36).slice(2).padEnd(12, 'x') + Math.random().toString(36).slice(2, 10);
const start = () => new Promise((res) => {
  const p = spawn('node', ['server.js'], { env, cwd: __dirname + '/..' });
  p.stdout.on('data', (d) => { if (String(d).includes('listening')) res(p); });
  p.stderr.on('data', (d) => process.stdout.write('  [server!] ' + d));
});
function phone(name) {
  const s = io(URL, { transports: ['websocket'], forceNew: true, reconnection: false });
  const p = { s };
  p.call = (ev, d) => new Promise((r) => s.emit(ev, d || {}, r));
  p.ready = new Promise((r) => s.on('connect', async () => { await p.call('hello', { token: tok() }); if (name) await p.call('login', { name, pin: '1234', mode: 'new' }); r(); }));
  return p;
}
(async () => {
  execSync(`redis-server --port ${RPORT} --daemonize yes --save "" --appendonly no`);
  await sleep(300); execSync(`redis-cli -p ${RPORT} flushall`);
  let srv = await start();
  try {
    const ana = phone('Ana'); await ana.ready;
    const a = await ana.call('create', { from: 'home' });
    await ana.call('endGame'); await sleep(100);
    const bo = phone('Bora'); await bo.ready;
    const b = await bo.call('create', { from: 'home' });
    await bo.call('leave'); await sleep(100);
    const keys = execSync(`redis-cli -p ${RPORT} keys "lc:closed:*"`).toString().trim().split('\n').filter(Boolean);
    const ttl = Number(execSync(`redis-cli -p ${RPORT} ttl lc:closed:${a.code}`).toString().trim());
    assert(keys.length === 2 && ttl > 23 * 3600 && ttl <= 24 * 3600, 'both notes kept in Redis for a day: ' + keys + ' ttl ' + ttl);
    ana.s.close(); bo.s.close();

    srv.kill(); await new Promise((r) => srv.on('exit', r));
    srv = await start();
    const cy = phone(null); await cy.ready;
    const ra = await cy.call('open', { code: a.code, via: 'link' });
    const rb = await cy.call('peek', { code: b.code });
    assert(ra.ok && !ra.exists && ra.closed && ra.closed.reason === 'ended' && ra.closed.players.includes('Ana'), 'ended note after restart: ' + JSON.stringify(ra.closed));
    assert(rb.ok && !rb.exists && rb.closed && rb.closed.reason === 'empty', 'everyone-left note after restart: ' + JSON.stringify(rb.closed));
    const never = await cy.call('open', { code: 'QQQQ', via: 'link' });
    assert(never.ok && !never.exists && !never.closed, 'a code that never existed has no note');
    cy.s.close();
    console.log('closed: notes survive a restart · all passed');
  } finally {
    srv.kill();
    execSync(`redis-cli -p ${RPORT} shutdown nosave || true`);
  }
  process.exit(0);
})().catch((e) => { console.error('closed FAILED:', e.message); try { execSync(`redis-cli -p ${RPORT} shutdown nosave || true`); } catch (x) {} process.exit(1); });
