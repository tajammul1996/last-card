// Player accounts (name + 4-digit PIN) and the all-games leaderboard.
// Kept in a permanent Redis store (STORE_URL, e.g. Upstash). Without one, everything lives in memory.
const crypto = require('crypto');

const SESSION_TTL = 180 * 24 * 3600; // seconds
const LOCK_AFTER = 5;                 // wrong PINs before a name is locked
const LOCK_SECONDS = 600;
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{1,17}$/u;      // older names (spaces allowed) keep working
const NEW_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N}._-]{2,17}$/u;    // new usernames: 3–18, no spaces
const Mailer = require('./mailer');
const ALL = 'all';
const GAMES = { lastcard: 'Last Card' };

let r = null;
const mem = { kv: new Map(), z: new Map() };

const K = {
  acct: (k) => 'lc:acct:' + k,
  sess: (t) => 'lc:sess:' + t,
  fail: (k) => 'lc:fail:' + k,
  wins: (g, w) => `lc:lb:${g}:wins` + (w ? ':' + w : ''),
  played: (g, w) => `lc:lb:${g}:played` + (w ? ':' + w : ''),
  last: 'lc:lb:last',
};
// Weeks start Monday 00:00 UTC (05:30 in India). 1970-01-01 was a Thursday, hence the +3.
const weekId = (t = Date.now()) => 'w' + Math.floor((Math.floor(t / 864e5) + 3) / 7);
const WEEK_TTL = 6 * 7 * 24 * 3600;

const keyOf = (name) => String(name || '').trim().replace(/\s+/g, ' ').toLowerCase();
const cleanName = (name) => String(name || '').trim().replace(/\s+/g, ' ');

async function init(url) {
  if (!url) { console.log('Accounts: no STORE_URL, keeping accounts in memory only.'); return false; }
  // Upstash only accepts TLS: accept a pasted redis:// URL and upgrade it
  if (/^redis:\/\//.test(url) && /\.upstash\.io(:\d+)?(\/|$)/.test(url)) url = 'rediss://' + url.slice('redis://'.length);
  const { createClient } = require('redis');
  const c = createClient({ url, socket: { connectTimeout: 8000, reconnectStrategy: (n) => Math.min(n * 500, 5000) } });
  c.on('error', (e) => console.error('accounts store:', e.message));
  try {
    await Promise.race([c.connect(), new Promise((_, rej) => setTimeout(() => rej(new Error('connect timeout')), 9000))]);
    r = c;
    console.log('Accounts: permanent store connected.');
    return true;
  } catch (e) {
    console.error('Accounts store unavailable, using memory:', e.message);
    return false;
  }
}

// ---- tiny storage layer so the same code runs with or without Redis ----
// Display names never change, so keep them in memory: the leaderboard then needs no per-player reads.
const names = new Map(); // account key -> display name
const avs = new Map(); // account key -> chosen avatar (none: the page draws one from the name, like everyone's)
const hiddenOnline = new Set(); // accounts that switched off "Show when I'm online"
// a name made with "play first" (just a username, no email yet): it's on Ranks like everyone,
// counts for whoever brought it after its first finished game, collects no rewards of its own until it has an email,
// and is freed after a week without a game
const isGuest = (a) => !!(a && a.guest && !a.email && !a.hash && !a.tester);
function noteName(k, v) {
  if (!v || !v.name || !k.startsWith('lc:acct:')) return;
  names.set(k.slice(8), v.name);
  if (v.av) avs.set(k.slice(8), v.av); else avs.delete(k.slice(8));
  if (v.hideOnline) hiddenOnline.add(k.slice(8)); else hiddenOnline.delete(k.slice(8));
}
async function get(k) {
  if (r) { const v = await r.get(k); const o = v ? JSON.parse(v) : null; noteName(k, o); return o; }
  const e = mem.kv.get(k); if (!e) return null;
  if (e.exp && e.exp < Date.now()) { mem.kv.delete(k); return null; }
  return e.v;
}
async function set(k, v, { ex, nx } = {}) {
  noteName(k, v);
  if (r) {
    const opts = {}; if (ex) opts.EX = ex; if (nx) opts.NX = true;
    return (await r.set(k, JSON.stringify(v), opts)) === 'OK';
  }
  if (nx && (await get(k)) !== null) return false;
  mem.kv.set(k, { v, exp: ex ? Date.now() + ex * 1000 : 0 });
  return true;
}
async function del(k) { if (r) await r.del(k); else mem.kv.delete(k); }
async function incrFail(k) {
  if (r) { const n = await r.incr(k); if (n === 1) await r.expire(k, LOCK_SECONDS); return n; }
  const n = ((await get(k)) || 0) + 1; await set(k, n, { ex: LOCK_SECONDS }); return n;
}
async function zincr(k, member, by) {
  if (r) return r.zIncrBy(k, by, member);
  const z = mem.z.get(k) || new Map(); mem.z.set(k, z); z.set(member, (z.get(member) || 0) + by);
  return z.get(member);
}
async function expire(k, sec) { if (r) await r.expire(k, sec); }
async function hset(k, field, v) {
  if (r) return r.hSet(k, field, String(v));
  const h = (await get(k)) || {}; h[field] = v; await set(k, h);
}
async function hdel(k, field) {
  if (r) return r.hDel(k, field);
  const h = await get(k); if (h && typeof h === 'object') { delete h[field]; await set(k, h); }
}
async function hgetall(k) {
  if (r) { const h = await r.hGetAll(k); const o = {}; for (const [a, b] of Object.entries(h)) o[a] = Number(b); return o; }
  return (await get(k)) || {};
}
async function zall(k, limit) {
  if (r) {
    const rows = await r.zRangeWithScores(k, 0, limit - 1, { REV: true });
    return new Map(rows.map((x) => [x.value, x.score]));
  }
  return new Map([...(mem.z.get(k) || new Map())].sort((a, b) => b[1] - a[1]).slice(0, limit));
}

// scrypt is slow on purpose (~40 ms). The async form runs it off the game loop, so a burst of sign-ins
// never freezes the tables that are playing.
const hashPin = (pin, salt) => new Promise((res, rej) => crypto.scrypt(String(pin), salt, 32, (e, k) => (e ? rej(e) : res(k.toString('hex')))));

/**
 * Sign in, or claim a new name. Returns { ok, session, name, created } or { ok:false, error }.
 */
const NAME_ERR = 'Use 2–18 letters or numbers (spaces, dots and dashes are fine).';
const NEW_NAME_ERR = 'Usernames are 3–18 letters or numbers, no spaces. _ . - are fine.';
const fixName = (name) => { const f = name.replace(/\s+/g, '_').replace(/[^\p{L}\p{N}._-]/gu, '').slice(0, 18); return NEW_NAME_RE.test(f) ? f : null; };
// how an account is kept safe: 'email' (codes by email), 'pin' (older accounts), or 'none' (played with just a username)
const protectOf = (a) => (a.email ? 'email' : a.hash ? 'pin' : 'none');
const maskEmail = (e) => { const [u, d] = String(e).split('@'); return (u.length <= 2 ? u[0] + '•' : u[0] + '•••' + u[u.length - 1]) + '@' + d; };

/** Free names close to the one asked for, e.g. "John" -> "John R", "John 7", "Johnny". */
async function suggestNames(name, n = 3) {
  const base = name.split(' ')[0].replace(/[^\p{L}\p{N}._-]/gu, '').slice(0, 13) || 'player';
  const letters = 'ABCDEFGHJKLMNPRSTVW';
  const pool = [
    `${base}_${letters[crypto.randomInt(letters.length)].toLowerCase()}`, `${base}${crypto.randomInt(2, 99)}`,
    `${base}_${crypto.randomInt(10, 99)}`, `${base}.${letters[crypto.randomInt(letters.length)].toLowerCase()}`, `${base}${crypto.randomInt(100, 999)}`,
  ];
  const out = [];
  for (const c of pool) {
    if (out.length >= n) break;
    if (!NEW_NAME_RE.test(c) || out.some((o) => keyOf(o) === keyOf(c))) continue;
    if (!(await get(K.acct(keyOf(c))))) out.push(c);
  }
  return out;
}

/** Live check while someone types: is the name valid, and is it free? */
async function checkName(rawName) {
  const name = cleanName(rawName);
  if (!NAME_RE.test(name)) return { ok: true, valid: false, error: name.length < 3 ? NEW_NAME_ERR : NAME_ERR, fix: fixName(name) };
  const key = keyOf(name);
  const acct = await liveAcct(key);
  if (!acct && !NEW_NAME_RE.test(name)) return { ok: true, valid: false, error: /\s/.test(name) ? 'No spaces in usernames.' : NEW_NAME_ERR, fix: fixName(name) };
  if (!acct && (await get(holdKey(key)))) return { ok: true, valid: true, available: false, held: true, name, suggestions: await suggestNames(name) };
  if (!acct) return { ok: true, valid: true, available: true, name };
  // a little about the player, so "Welcome back" shows the right person (all of it is on the public leaderboard anyway)
  const wins = await zscore(K.wins(ALL), key), last = r ? Number(await r.hGet(K.last, key)) || null : ((await hgetall(K.last))[key] || null);
  return { ok: true, valid: true, available: false, name: acct.name, wins: Math.round(wins || 0), last, reset: !!acct.reset, protect: protectOf(acct), emailHint: acct.email ? maskEmail(acct.email) : null, suggestions: await suggestNames(acct.name) };
}
async function zscore(k, member) {
  if (r) return (await r.zScore(k, member)) || 0;
  const z = mem.z.get(k); return (z && z.get(member)) || 0;
}

// ---------- feedback: ideas, problems and PIN resets, with admin replies ----------
// lc:fb:<id> holds one thread; lc:fb:all (and lc:fb:u:<account>) list them newest-updated first.
const FB_KEEP = 500;
const FB_KINDS = ['idea', 'problem', 'other', 'pin'];
const FB_STATUS = ['new', 'seen', 'planned', 'fixed', 'wontdo', 'done'];
async function zadd(k, member, score) {
  if (r) return r.zAdd(k, { score, value: member });
  const z = mem.z.get(k) || new Map(); mem.z.set(k, z); z.set(member, score);
}
async function zrem(k, member) { if (r) return r.zRem(k, member); const z = mem.z.get(k); if (z) z.delete(member); }
async function zcard(k) { if (r) return r.zCard(k); const z = mem.z.get(k); return z ? z.size : 0; }
async function fbSave(t) {
  await set('lc:fb:' + t.id, t);
  await zadd('lc:fb:all', t.id, t.updated);
  if (t.key) await zadd('lc:fb:u:' + t.key, t.id, t.updated);
  // what still needs the admin's eye, counted without reading every thread
  if (r) { if (t.adminUnread) await r.sAdd('lc:fb:todo', t.id); else await r.sRem('lc:fb:todo', t.id); }
  else { const s = mem.kv.get('fbtodo') || new Set(); mem.kv.set('fbtodo', s); if (t.adminUnread) s.add(t.id); else s.delete(t.id); }
}
async function fbTodo() { if (r) return r.sCard('lc:fb:todo'); const s = mem.kv.get('fbtodo'); return s ? s.size : 0; }
async function fbCreate({ key, name, kind, text, code, device }) {
  const now = Date.now();
  const t = { id: now.toString(36) + crypto.randomBytes(3).toString('hex'), key: key || null, name, kind: FB_KINDS.includes(kind) ? kind : 'other',
    status: 'new', at: now, updated: now, code: code || null, device: device || null, msgs: [{ from: 'user', text, at: now }], unread: false, adminUnread: true };
  await fbSave(t);
  if ((await zcard('lc:fb:all')) > FB_KEEP) { // drop the oldest
    const old = [...(await zall('lc:fb:all', 100000)).keys()].slice(FB_KEEP);
    for (const id of old) { const o = await get('lc:fb:' + id); await zrem('lc:fb:all', id); if (o && o.key) await zrem('lc:fb:u:' + o.key, id); await del('lc:fb:' + id); if (r) await r.sRem('lc:fb:todo', id); else { const s = mem.kv.get('fbtodo'); if (s) s.delete(id); } }
  }
  return t;
}
async function fbGet(id) { return typeof id === 'string' && /^[a-z0-9]{6,24}$/.test(id) ? get('lc:fb:' + id) : null; }
async function fbList(key, limit = 50) {
  const ids = [...(await zall(key ? 'lc:fb:u:' + key : 'lc:fb:all', limit)).keys()];
  if (!ids.length) return [];
  if (r) return (await r.mGet(ids.map((id) => 'lc:fb:' + id))).map((v) => { try { return v ? JSON.parse(v) : null; } catch (e) { return null; } }).filter(Boolean);
  return (await Promise.all(ids.map((id) => get('lc:fb:' + id)))).filter(Boolean);
}
async function fbUpdate(id, fn) {
  const t = await fbGet(id); if (!t) return null;
  if (fn(t) === false) return t;
  t.updated = Date.now(); await fbSave(t);
  return t;
}

// ---------- forgotten PINs ----------
// The admin approves a reset; then the next sign-in with that name picks a new PIN (within a day).
const RESET_MS = 24 * 3600_000;
async function allowPinReset(rawName) {
  const key = keyOf(cleanName(rawName));
  const acct = await get(K.acct(key)); if (!acct) return null;
  acct.reset = Date.now(); await set(K.acct(key), acct);
  return acct.name;
}
async function setNewPin(rawName, pin) {
  const key = keyOf(cleanName(rawName));
  const acct = await get(K.acct(key));
  if (!acct || !acct.reset || Date.now() - acct.reset > RESET_MS) return { ok: false, error: 'This PIN reset has expired. Ask the admin again.' };
  if (!/^\d{4}$/.test(String(pin || ''))) return { ok: false, error: 'Your PIN is 4 digits.' };
  acct.salt = crypto.randomBytes(12).toString('hex'); acct.hash = await hashPin(pin, acct.salt); delete acct.reset;
  await set(K.acct(key), acct); await del(K.fail(key));
  const session = crypto.randomBytes(24).toString('hex');
  await set(K.sess(session), key, { ex: SESSION_TTL });
  return { ok: true, session, key, name: acct.name, created: false, newPin: true, since: acct.created || 0 };
}

/**
 * mode 'new': claim a name that nobody has (names are unique, ignoring case and extra spaces).
 * mode 'back': sign in to an existing name with its PIN.
 * Returns { ok, session, key, name, created } or { ok:false, error, taken?, notFound?, suggestions? }.
 */
async function newSession(key, acct, created) {
  const session = crypto.randomBytes(24).toString('hex');
  await set(K.sess(session), acct.aid ? key + '#' + acct.aid : key, { ex: SESSION_TTL });
  return { ok: true, session, key, name: acct.name, created: !!created, since: acct.created || Date.now(), protect: protectOf(acct), pending: acct.pendingEmail ? maskEmail(acct.pendingEmail) : null, tester: !!acct.tester };
}
async function login(rawName, pin, mode, { playFirst, ref, token } = {}) {
  const name = cleanName(rawName);
  if (mode === 'guest') { // a new username, no PIN: add an email later to keep it
    if (!NEW_NAME_RE.test(name)) return { ok: false, error: /\s/.test(name) ? 'No spaces in usernames.' : NEW_NAME_ERR, fix: fixName(name) };
    const key = keyOf(name);
    if (playFirst && (await get(holdKey(key)))) return { ok: false, taken: true, error: `@${name} was just picked by someone else.`, suggestions: await suggestNames(name) };
    await liveAcct(key); // a play-first name left a week without a game is free again
    // play first: just a username. It plays like any other, stays off Ranks and earns no rewards until it has an email,
    // and is freed after a week without a game. aid ties this phone's session to this account and no later one.
    const fresh = playFirst ? { name, created: Date.now(), guest: true, aid: crypto.randomBytes(6).toString('hex') } : { name, created: Date.now() };
    if (!(await set(K.acct(key), fresh, { nx: true }))) return { ok: false, taken: true, error: `@${name} is taken. Pick another.`, suggestions: await suggestNames(name) };
    if (playFirst) { await attachRef(fresh, key, ref, token); if (fresh.ref || fresh.refSkip) await set(K.acct(key), fresh); } // who brought them: counted once they add an email
    noteJoined(key, fresh.created);
    return newSession(key, fresh, true);
  }
  if (!NAME_RE.test(name)) return { ok: false, error: NAME_ERR };
  if (mode === 'new' && !NEW_NAME_RE.test(name)) return { ok: false, error: /\s/.test(name) ? 'No spaces in usernames.' : NEW_NAME_ERR, fix: fixName(name) };
  if (!/^\d{4}$/.test(String(pin || ''))) return { ok: false, error: 'Your PIN is 4 digits.' };
  const key = keyOf(name);
  const fails = (await get(K.fail(key))) || 0;
  if (fails >= LOCK_AFTER) return { ok: false, error: `Too many wrong PINs for ${name}. Try again in 10 minutes.` };
  let acct = await get(K.acct(key));
  let created = false;
  if (mode === 'new') {
    if (acct) return { ok: false, taken: true, error: `“${acct.name}” is already taken. Pick a different name.`, suggestions: await suggestNames(acct.name) };
    const salt = crypto.randomBytes(12).toString('hex');
    const fresh = { name, salt, hash: await hashPin(pin, salt), created: Date.now() };
    if (!(await set(K.acct(key), fresh, { nx: true }))) // someone claimed it a moment ago
      return { ok: false, taken: true, error: `“${name}” was just taken. Pick a different name.`, suggestions: await suggestNames(name) };
    acct = fresh; created = true;
    noteJoined(key, fresh.created);
  } else if (!acct) {
    return { ok: false, notFound: true, error: `No player called “${name}” yet.` };
  } else if (!acct.hash) {
    return { ok: false, error: acct.email ? `${acct.name} signs in with an email code.` : `${acct.name} isn’t protected yet. Open Last Card on the phone you first used and add your email.` };
  }
  if (!created) {
    const ok = crypto.timingSafeEqual(Buffer.from(await hashPin(pin, acct.salt), 'hex'), Buffer.from(acct.hash, 'hex'));
    if (!ok) {
      const n = await incrFail(K.fail(key));
      const left = LOCK_AFTER - n;
      return { ok: false, error: left > 0 ? `Wrong PIN for ${acct.name}. ${left} ${left === 1 ? 'try' : 'tries'} left.` : `Too many wrong PINs for ${acct.name}. Try again in 10 minutes.` };
    }
    await del(K.fail(key));
  }
  return newSession(key, acct, created);
}

// ---------- play first: names without an email are held for a week after their last game ----------
const GUEST_HOLD_MS = Number(process.env.GUEST_HOLD_MS) || 7 * 864e5; // GUEST_HOLD_MS: tests use seconds
async function lastPlayed(key) { return r ? Number(await r.hGet(K.last, key)) || 0 : Number((await hgetall(K.last))[key]) || 0; }
async function staleGuest(key, acct) {
  if (!isGuest(acct)) return false;
  return Date.now() - Math.max(Number(acct.created) || 0, Number(acct.seen) || 0, await lastPlayed(key)) > GUEST_HOLD_MS;
}
/** The account for a name, or null if there is none, or it was a play-first name left a week (then it's freed). */
async function liveAcct(key) {
  const acct = await get(K.acct(key));
  if (!acct || !(await staleGuest(key, acct))) return acct;
  await freeName(key, acct);
  return null;
}
async function freeName(key, acct) {
  await del(K.acct(key));
  names.delete(key); lbCache.clear();
  const wk = Math.floor((Math.floor(Date.now() / 864e5) + 3) / 7);
  for (const g of [ALL, ...Object.keys(GAMES)]) for (const w of [null, ...[0, 1, 2, 3, 4, 5, 6].map((i) => 'w' + (wk - i))]) { await zrem(K.wins(g, w), key); await zrem(K.played(g, w), key); }
  await hdel(K.last, key); await zrem(K_BROUGHT, key); await zrem(JOINED, key);
  if (acct && acct.ref) await zrem(K_REFS(acct.ref), key);
  await dropFriendsOf(key); // a freed name leaves everyone's friends; whoever takes it next starts with none
}
// a play-first name stays held while it's being used, even without finishing a game
async function noteSeen(key) {
  const a = await get(K.acct(key));
  if (isGuest(a) && Date.now() - (Number(a.seen) || 0) > 864e5) { a.seen = Date.now(); await set(K.acct(key), a); }
}

// ---------- email: add one to keep your username, then sign in anywhere with a code ----------
const CODE_TTL = 600, CODE_TRIES = 5;
const emailKey = (e) => 'lc:email:' + crypto.createHash('sha256').update(e).digest('hex').slice(0, 32);
const cleanEmail = (e) => { const x = String(e || '').trim().toLowerCase(); return /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/.test(x) && x.length <= 254 ? x : null; };
const codeHash = (id, code) => crypto.createHash('sha256').update(id + ':' + code).digest('hex');
/** Send a 6-digit code. purpose 'add': to a new address for this account. 'signin': to the address on file for a username or email. */
async function emailStart({ purpose, key, who }) {
  if (!Mailer.enabled()) return { ok: false, error: 'Email sign-in isn’t switched on yet.' };
  let acctKey, email, acct;
  if (purpose === 'confirm') { // the email typed at sign-up, waiting for its code
    acct = key && (await get(K.acct(key))); if (!acct) return { ok: false, error: 'Sign in first.' };
    if (!acct.pendingEmail) return { ok: false, error: 'Nothing to confirm.' };
    email = acct.pendingEmail; acctKey = key;
  } else if (purpose === 'add') {
    acct = key && (await get(K.acct(key))); if (!acct) return { ok: false, error: 'Sign in first.' };
    email = cleanEmail(who); if (!email) return { ok: false, error: 'That doesn’t look like an email address.' };
    const owner = await get(emailKey(email));
    if (owner && owner !== key) { const oa = await get(K.acct(owner)); return { ok: false, emailTaken: true, owner: oa ? oa.name : null, error: oa ? `This email already belongs to @${oa.name}.` : 'That email is already on another username.' }; }
    acctKey = key;
  } else {
    const asEmail = cleanEmail(who);
    if (asEmail) { acctKey = await get(emailKey(asEmail)); if (!acctKey) return { ok: false, error: 'No username uses that email.' }; }
    else acctKey = keyOf(cleanName(String(who || '').replace(/^@/, '')));
    acct = acctKey && (await get(K.acct(acctKey)));
    if (!acct) return { ok: false, error: 'No player with that username.' };
    if (!acct.email) return { ok: false, error: acct.hash ? `${acct.name} signs in with a PIN.` : `${acct.name} has no email yet.` };
    email = acct.email;
  }
  return sendCode(email, acct.name, { purpose: purpose === 'confirm' ? 'add' : purpose, key: acctKey });
}
// at most 3 codes per address per 10 minutes; the code itself is only kept as a hash
async function sendCode(email, name, payload) {
  const sentKey = 'lc:codesent:' + emailKey(email).slice(9);
  const recent = (await get(sentKey)) || [];
  const now = Date.now(), fresh = recent.filter((t) => now - t < 600_000);
  if (fresh.length >= 3) return { ok: false, error: 'We’ve sent a few codes already. Wait a few minutes and try again.' };
  const id = crypto.randomBytes(12).toString('hex'), code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
  await set('lc:code:' + id, { ...payload, email, hash: codeHash(id, code), tries: 0 }, { ex: CODE_TTL });
  await set(sentKey, [...fresh, now], { ex: 600 });
  if (!(await Mailer.sendCode(email, code, name))) return { ok: false, error: 'We couldn’t send the email. Try again in a moment.' };
  return { ok: true, id, to: maskEmail(email) };
}

// ---------- new players sign up with a username and an email ----------
// The username is held for 10 minutes while they find the code. Invited players (their friends are waiting)
// get the account straight away with the email marked "to confirm", and type the code after their first round.
const holdKey = (key) => 'lc:hold:' + key;
// Every new account confirms its email first: a code, then the account (no "add it later", invited or not).
async function signupStart({ name: rawName, email: rawEmail, ref }) {
  if (!Mailer.enabled()) return { ok: false, error: 'Email sign-up isn’t switched on yet.' };
  const name = cleanName(rawName);
  if (!NEW_NAME_RE.test(name)) return { ok: false, field: 'name', error: /\s/.test(name) ? 'No spaces in usernames.' : NEW_NAME_ERR, fix: fixName(name) };
  const key = keyOf(name);
  if (await liveAcct(key)) return { ok: false, field: 'name', taken: true, error: `@${name} is taken. Pick another.`, suggestions: await suggestNames(name) };
  const email = cleanEmail(rawEmail);
  if (!email) return { ok: false, field: 'email', error: 'That doesn’t look like an email address.' };
  const owner = await get(emailKey(email));
  if (owner) { const oa = await get(K.acct(owner)); return { ok: false, field: 'email', emailTaken: true, owner: oa ? oa.name : null, error: oa ? `This email already belongs to @${oa.name}.` : 'That email is already on another username.' }; }
  const held = await get(holdKey(key));
  if (held && held !== email) return { ok: false, field: 'name', taken: true, error: `@${name} was just picked by someone else.`, suggestions: await suggestNames(name) };
  const sent = await sendCode(email, name, { purpose: 'signup', key, name, ref: ref || null });
  if (!sent.ok) return sent;
  await set(holdKey(key), email, { ex: CODE_TTL });
  return { ...sent, name };
}
/** Check a code. 'add' saves the email on the account; 'signin' starts a session. */
async function emailVerify({ id, code, key, token }) {
  if (typeof id !== 'string' || !/^[a-f0-9]{24}$/.test(id)) return { ok: false, error: 'That code has expired. Ask for a new one.' };
  const c = await get('lc:code:' + id);
  if (!c) return { ok: false, error: 'That code has expired. Ask for a new one.' };
  if (!/^\d{6}$/.test(String(code || ''))) return { ok: false, error: 'The code is 6 digits.' };
  if (codeHash(id, String(code)) !== c.hash) {
    c.tries++;
    if (c.tries >= CODE_TRIES) { await del('lc:code:' + id); return { ok: false, error: 'Too many wrong codes. Ask for a new one.' }; }
    await set('lc:code:' + id, c, { ex: CODE_TTL });
    return { ok: false, error: `That code isn’t right. ${CODE_TRIES - c.tries} ${CODE_TRIES - c.tries === 1 ? 'try' : 'tries'} left.` };
  }
  await del('lc:code:' + id);
  if (c.purpose === 'signup') {
    if (await liveAcct(c.key)) return { ok: false, error: `@${c.name} was just taken. Go back and pick another username.` };
    if (await get(emailKey(c.email))) return { ok: false, error: 'That email is already on another username.' };
    const fresh = { name: c.name, created: Date.now(), email: c.email };
    await attachRef(fresh, c.key, c.ref, token);
    if (!(await set(K.acct(c.key), fresh, { nx: true }))) return { ok: false, error: `@${c.name} was just taken. Go back and pick another username.` };
    await set(emailKey(c.email), c.key); await del(holdKey(c.key)); noteJoined(c.key, fresh.created);
    return newSession(c.key, fresh, true);
  }
  const acct = await get(K.acct(c.key)); if (!acct) return { ok: false, error: 'That player no longer exists.' };
  if (c.purpose === 'add') {
    if (key !== c.key) return { ok: false, error: 'Sign in as that player first.' };
    const owner = await get(emailKey(c.email));
    if (owner && owner !== c.key) return { ok: false, error: 'That email is already on another username.' };
    if (acct.email && acct.email !== c.email) await del(emailKey(acct.email));
    acct.email = c.email; delete acct.pendingEmail; await set(K.acct(c.key), acct); await set(emailKey(c.email), c.key);
    return { ok: true, added: true, to: maskEmail(c.email), protect: 'email' };
  }
  await del(K.fail(c.key));
  return newSession(c.key, acct, false);
}
/** A username with nothing protecting it can pick a PIN instead (when email isn't switched on). */
async function setPinOnce(key, pin) {
  const acct = key && (await get(K.acct(key))); if (!acct) return { ok: false, error: 'Sign in first.' };
  if (acct.hash || acct.email) return { ok: false, error: 'Your username is already protected.' };
  if (!/^\d{4}$/.test(String(pin || ''))) return { ok: false, error: 'Your PIN is 4 digits.' };
  acct.salt = crypto.randomBytes(12).toString('hex'); acct.hash = await hashPin(pin, acct.salt);
  await set(K.acct(key), acct);
  return { ok: true, protect: 'pin' };
}
async function accountInfo(key) {
  const a = key && (await get(K.acct(key))); if (!a) return null;
  return { protect: protectOf(a), emailHint: a.email ? maskEmail(a.email) : null };
}

async function fromSession(token) {
  if (typeof token !== 'string' || !/^[a-f0-9]{48}$/.test(token)) return null;
  const v = await get(K.sess(token));
  if (!v) return null;
  const [key, aid] = String(v).split('#');
  const acct = await get(K.acct(key));
  if (acct && aid && acct.aid !== aid) return null; // the name was freed and someone else has it now
  return acct ? { key, name: acct.name, since: acct.created || 0, protect: protectOf(acct), pending: acct.pendingEmail ? maskEmail(acct.pendingEmail) : null, tester: !!acct.tester } : null;
}
async function logout(token) { if (typeof token === 'string' && /^[a-f0-9]{48}$/.test(token)) await del(K.sess(token)); }

/** One finished game: the winner gets a win, everyone who played gets a game played. */
// With a single game, its board and the all-games board are the same, so only the all-games one is written.
const boardOf = (g) => (!g || Object.keys(GAMES).length === 1 ? ALL : g);
async function recordResult(game, winnerKey, playerKeys, min = 2) {
  const ps = [...new Set(playerKeys.filter(Boolean))];
  if (ps.length < min) return false;
  const w = weekId(), g = boardOf(game), now = Date.now();
  lbCache.clear();
  if (r) { // one round trip
    const m = r.multi();
    for (const wk of [null, w]) {
      if (winnerKey) m.zIncrBy(K.wins(g, wk), 1, winnerKey);
      for (const p of ps) m.zIncrBy(K.played(g, wk), 1, p);
    }
    m.expire(K.wins(g, w), WEEK_TTL); m.expire(K.played(g, w), WEEK_TTL);
    m.hSet(K.last, Object.fromEntries(ps.map((p) => [p, String(now)])));
    await m.exec();
    return true;
  }
  for (const wk of [null, w]) {
    if (winnerKey) await zincr(K.wins(g, wk), winnerKey, 1);
    for (const p of ps) await zincr(K.played(g, wk), p, 1);
  }
  for (const p of ps) await hset(K.last, p, now);
  return true;
}

/** Ranked rows for one game ('all' = every game) and period ('week' | 'all'), plus your own row wherever you are. */
const lbCache = new Map(); // board+period -> { at, rows }
const LB_CACHE_MS = 30_000;
async function rankedRows(g, period) {
  const ck = g + ':' + period, hit = lbCache.get(ck);
  if (hit && Date.now() - hit.at < LB_CACHE_MS) return hit.rows;
  const wk = period === 'week' ? weekId() : null;
  const [wins, played, last] = await Promise.all([zall(K.wins(g, wk), 500), zall(K.played(g, wk), 500), hgetall(K.last)]);
  let keys = [...new Set([...played.keys(), ...wins.keys()])];
  const missing = keys.filter((k) => !names.has(k));
  if (missing.length && r) {
    const vals = await r.mGet(missing.map(K.acct));
    vals.forEach((v, i) => { try { const a = v && JSON.parse(v); if (a && a.name) noteName(K.acct(missing[i]), a); } catch (e) {} });
  } else for (const k of missing) await get(K.acct(k));
  const rows = keys.map((k) => {
    const w = wins.get(k) || 0, p = Math.max(played.get(k) || 0, w);
    return { key: k, name: names.get(k) || k, wins: w, played: p, last: last[k] || null };
  });
  rows.sort(byRank);
  rows.forEach((x, i) => { x.rank = i + 1; });
  lbCache.set(ck, { at: Date.now(), rows });
  return rows;
}
const byRank = (a, b) => b.wins - a.wins || (b.wins / (b.played || 1)) - (a.wins / (a.played || 1)) || b.played - a.played || a.name.localeCompare(b.name);
async function leaderboard(game, limit = 50, period = 'all', mineKey = null) {
  const g = boardOf(game), per = period === 'week' ? 'week' : 'all';
  const rows = (await rankedRows(g, per)).map((x) => ({ ...x }));
  const mine = mineKey ? rows.find((x) => x.key === mineKey) || null : null;
  const out = rows.slice(0, limit);
  out.mine = mine;
  return out;
}

// ---------- turn alerts: push subscriptions per account, and the server's VAPID keys ----------
const PUSH_TTL = 180 * 24 * 3600;
const hashOf = (s) => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 16);
async function savePush(acctKey, sub) {
  if (!acctKey || !sub || !sub.endpoint) return false;
  const k = 'lc:push:' + acctKey, f = hashOf(sub.endpoint), v = JSON.stringify(sub);
  if (r) { await r.hSet(k, f, v); await r.expire(k, PUSH_TTL); }
  else { const m = mem.kv.get(k) || {}; m[f] = v; mem.kv.set(k, m); }
  return true;
}
async function pushSubs(acctKey) {
  const k = 'lc:push:' + acctKey;
  const all = r ? await r.hGetAll(k) : mem.kv.get(k) || {};
  return Object.values(all).map((v) => { try { return JSON.parse(v); } catch (e) { return null; } }).filter(Boolean);
}
async function dropPush(acctKey, endpoint) {
  const k = 'lc:push:' + acctKey;
  if (r) await r.hDel(k, hashOf(endpoint)); else { const m = mem.kv.get(k); if (m) delete m[hashOf(endpoint)]; }
}
async function meta(key, make) {
  const k = 'lc:meta:' + key;
  let v = r ? await r.get(k) : mem.kv.get(k);
  if (!v && make) { v = JSON.stringify(make()); if (r) await r.set(k, v, { NX: true }); else mem.kv.set(k, v); v = r ? await r.get(k) : v; }
  return v ? JSON.parse(v) : null;
}
async function setMeta(key, val) {
  const k = 'lc:meta:' + key, v = JSON.stringify(val);
  if (r) await r.set(k, v); else mem.kv.set(k, v);
}

// ---------- recent table chat for the admin screen ----------
// The last 300 messages from every table, kept 14 days, so admins can spot problems and feature asks
// even after a table has closed.
const CHAT_LOG = 'lc:chatlog', CHAT_LOG_MAX = 300, CHAT_LOG_DAYS = 14;
const memChat = [];
// Messages wait here and go to the store together every 15 s: 3 commands per batch instead of 3 per message.
let chatBuf = [], chatTimer = null;
async function flushChat() {
  clearTimeout(chatTimer); chatTimer = null;
  if (!chatBuf.length || !r) return;
  const batch = chatBuf; chatBuf = [];
  try { await r.multi().lPush(CHAT_LOG, batch).lTrim(CHAT_LOG, 0, CHAT_LOG_MAX - 1).expire(CHAT_LOG, CHAT_LOG_DAYS * 86400).exec(); }
  catch (e) { chatBuf = batch.concat(chatBuf).slice(-CHAT_LOG_MAX); }
}
async function logChat(m) {
  const v = JSON.stringify({ code: m.code, name: m.name, text: m.text, at: m.at });
  if (r) { chatBuf.push(v); if (chatBuf.length > CHAT_LOG_MAX) chatBuf.shift(); if (!chatTimer) chatTimer = setTimeout(flushChat, 15_000); }
  else { memChat.unshift(v); memChat.length = Math.min(memChat.length, CHAT_LOG_MAX); }
}
async function chatLog(n = 80) {
  const list = r ? chatBuf.slice().reverse().concat(await r.lRange(CHAT_LOG, 0, n - 1)).slice(0, n) : memChat.slice(0, n);
  const cutoff = Date.now() - CHAT_LOG_DAYS * 86400e3;
  return list.map((v) => { try { return JSON.parse(v); } catch (e) { return null; } }).filter((m) => m && m.at > cutoff);
}

// ---------- usage counters for the admin screen ----------
// Counters per day (India time by default, STATS_TZ_MIN to change) (rounds, deals, signups, practice) plus a set of who played each day.
const TZ_MIN = Number(process.env.STATS_TZ_MIN || 330);
const dayId = (t = Date.now()) => new Date(t + TZ_MIN * 60000).toISOString().slice(0, 10);
const lastDays = (n) => Array.from({ length: n }, (_, i) => dayId(Date.now() - (n - 1 - i) * 864e5));
const STAT_TTL = 120 * 24 * 3600;
async function bumpStat(name, by = 1) {
  const k = 'lc:stat:' + name, d = dayId();
  if (r) { await r.hIncrBy(k, d, by); await r.hIncrBy(k, 'all', by); return; }
  const m = mem.kv.get(k) || {}; m[d] = (m[d] || 0) + by; m.all = (m.all || 0) + by; mem.kv.set(k, m);
}
const activeSeen = new Set();
async function markActive(acctKey) {
  if (!acctKey) return;
  const k = 'lc:stat:active:' + dayId();
  if (activeSeen.has(k + acctKey)) return;
  if (activeSeen.size > 20000) activeSeen.clear();
  activeSeen.add(k + acctKey);
  noteSeen(acctKey).catch(() => {});
  if (r) { await r.sAdd(k, acctKey); await r.expire(k, STAT_TTL); return; }
  const s = mem.kv.get(k) || new Set(); s.add(acctKey); mem.kv.set(k, s);
}
async function stats() {
  const days = lastDays(7), today = days[6], out = { days };
  for (const name of ['rounds', 'deals', 'signups', 'practice']) {
    const all = r ? await r.hGetAll('lc:stat:' + name) : mem.kv.get('lc:stat:' + name) || {};
    const per = days.map((d) => Number(all[d] || 0));
    out[name] = { today: per[6], week: per.reduce((a, b) => a + b, 0), all: Number(all.all || 0), per };
  }
  const sets = days.map((d) => 'lc:stat:active:' + d);
  if (r) {
    out.active = { today: await r.sCard(sets[6]), week: (await r.sUnion(sets)).length };
    out.players = await r.zCard(K.played('all'));
  } else {
    const u = new Set(); sets.forEach((k) => (mem.kv.get(k) || new Set()).forEach((x) => u.add(x)));
    out.active = { today: (mem.kv.get(sets[6]) || new Set()).size, week: u.size };
    out.players = (mem.z.get(K.played('all')) || new Map()).size;
  }
  out.today = today;
  return out;
}

// ---------- new players for the admin screen ----------
// lc:joined lists every account by when it was made. Accounts from before the list existed are added once, from a scan.
const JOINED = 'lc:joined';
function noteJoined(key, at) { zadd(JOINED, key, at || Date.now()).catch(() => {}); }
let joinedFill = null;
function fillJoined() {
  if (!joinedFill) joinedFill = (async () => {
    if (await meta('joined-filled')) return;
    if (r) {
      let batch = [];
      const flush = async () => {
        if (!batch.length) return;
        const vals = await r.mGet(batch), adds = [];
        vals.forEach((v, i) => { try { const a = v && JSON.parse(v); if (a && a.name && a.created) adds.push({ score: Number(a.created), value: batch[i].slice(8) }); } catch (e) {} });
        if (adds.length) await r.zAdd(JOINED, adds, { NX: true });
        batch = [];
      };
      for await (const k of r.scanIterator({ MATCH: 'lc:acct:*', COUNT: 500 })) {
        for (const key of Array.isArray(k) ? k : [k]) { batch.push(key); if (batch.length >= 200) await flush(); }
      }
      await flush();
    } else {
      for (const [k, e] of mem.kv) if (k.startsWith('lc:acct:') && e.v && e.v.created) await zadd(JOINED, k.slice(8), e.v.created);
    }
    await setMeta('joined-filled', Date.now());
  })().catch((e) => { joinedFill = null; throw e; });
  return joinedFill;
}
/** Accounts made in the last `days` days, newest first, with how far each one got. */
async function newPlayers(days = 7, limit = 500) {
  await fillJoined();
  const since = Date.now() - days * 864e5;
  let keys;
  if (r) keys = (await r.zRangeWithScores(JOINED, '+inf', since, { BY: 'SCORE', REV: true, LIMIT: { offset: 0, count: limit } })).map((x) => x.value);
  else keys = [...(mem.z.get(JOINED) || new Map())].filter(([, t]) => t >= since).sort((a, b) => b[1] - a[1]).slice(0, limit).map(([k]) => k);
  if (!keys.length) return [];
  const accts = r ? (await r.mGet(keys.map(K.acct))).map((v) => { try { return v && JSON.parse(v); } catch (e) { return null; } }) : await Promise.all(keys.map((k) => get(K.acct(k))));
  const [wins, played, last] = await Promise.all([
    Promise.all(keys.map((k) => zscore(K.wins(ALL), k))), Promise.all(keys.map((k) => zscore(K.played(ALL), k))),
    r ? r.hmGet(K.last, keys).then((a) => a.map((x) => Number(x) || 0)) : hgetall(K.last).then((h) => keys.map((k) => h[k] || 0)),
  ]);
  // which days each one opened the game, from the daily active lists
  const dayKeys = lastDays(Math.min(days, 120)).map((d) => 'lc:stat:active:' + d);
  const seen = await Promise.all(dayKeys.map((dk) => (r ? r.smIsMember(dk, keys) : Promise.resolve(keys.map((k) => ((mem.kv.get(dk) || new Set()).has(k) ? 1 : 0))))));
  return keys.map((k, i) => {
    const a = accts[i] || {};
    const days = seen.reduce((n, row) => n + (row[i] ? 1 : 0), 0);
    return { name: a.name || k, ref: a.ref ? names.get(a.ref) || a.ref : null, joined: Number(a.created) || 0, protect: protectOf(a), email: a.email ? maskEmail(a.email) : null, games: Math.round(Math.max(played[i], wins[i])), wins: Math.round(wins[i]), lastGame: last[i] || 0, activeDays: days };
  });
}

// ---------- friend rewards ----------
// A new account remembers who brought it: first from the server's own record of the link this phone opened
// (see setInvite), else whoever shared the link, else the table's host. It counts for them once, when the new
// player finishes their first game, email or not (Dec 14 2026: play-first friends rarely add one, so requiring it
// meant almost no friend ever counted). Counts unlock a badge and a card back at 1, 3, 10 and 50.
// The inviter collects (level, powers, backs) only once they have an email. Phones are remembered (hashed) so an
// account made on the inviter's own phone doesn't count.
const LEVELS = [
  { n: 1, id: 'dealer', name: 'Dealer', back: 'midnight' }, { n: 3, id: 'boss', name: 'Table Boss', back: 'sunset' },
  { n: 10, id: 'legend', name: 'Legend', back: 'gold' }, { n: 50, id: 'fame', name: 'Hall of Fame', back: 'holo' },
];
const BACKS = ['classic', 'midnight', 'sunset', 'gold', 'holo'];
const levelOf = (n) => LEVELS.filter((x) => n >= x.n).pop() || null;
const backsFor = (n) => ['classic', ...LEVELS.filter((x) => n >= x.n).map((x) => x.back)];
const K_BROUGHT = 'lc:brought', K_REFS = (k) => 'lc:refs:' + k;
const devKey = (token) => 'lc:dev:' + crypto.createHash('sha256').update('dev:' + token).digest('hex').slice(0, 24);
async function addDevice(token, key) {
  if (!token || !key) return;
  if (r) { await r.sAdd(devKey(token), key); await r.expire(devKey(token), 400 * 864e2); return; }
  const s0 = mem.kv.get(devKey(token)) || new Set(); s0.add(key); mem.kv.set(devKey(token), s0);
}
async function onDevice(token, key) {
  if (!token) return false;
  if (r) return !!(await r.sIsMember(devKey(token), key));
  const s0 = mem.kv.get(devKey(token)); return !!(s0 && s0.has && s0.has(key));
}
async function attachRef(acct, newKey, ref, token) {
  if (!ref || typeof ref !== 'object') ref = {};
  // the server's record comes first: the page's ?by= name can be typed by anyone, and a personal link opened
  // while its owner's table is closed never saves one on the page at all
  const inv = await getInvite(token).catch(() => null);
  for (const raw of [inv && inv.key, ref.by, ref.host]) {
    const k = raw && keyOf(cleanName(String(raw).replace(/^@/, '').slice(0, 30)));
    const by = k && k !== newKey ? await get(K.acct(k)) : null;
    if (!by || by.tester) continue;
    if (await onDevice(token, k)) { acct.refSkip = 'same_phone'; return; }
    acct.ref = k; acct.refAt = Date.now();
    await zadd(K_REFS(k), newKey, acct.refAt);
    return;
  }
}
// For analytics: how many games someone has finished.
async function playedCount(key) { return key ? Math.round(await zscore(K.played(ALL), key)) : 0; }
// Who invited a device: written by the server when that device opens an invitation, read back on its next visit,
// so a first round days later is still credited. Kept a week, keyed by a hash of the device token; never sent to the page.
const invKey = (token) => 'lc:inv:' + crypto.createHash('sha256').update('inv:' + token).digest('hex').slice(0, 24);
const INVITE_TTL = 7 * 86400;
async function setInvite(token, x) { if (token && x && x.key) await set(invKey(token), { key: x.key, code: x.code || null, at: x.at }, { ex: INVITE_TTL }); }
async function getInvite(token) {
  const x = token ? await get(invKey(token)) : null;
  return x && typeof x.key === 'string' && Number(x.at) > Date.now() - INVITE_TTL * 1000 ? x : null;
}
/**
 * A player finished a game: if someone brought them and it hasn't counted yet, count it now.
 * Returns the count for the inviter, null when there's nothing to count now or ever (no inviter, already counted),
 * or false when it may count later (onlyIfPlayed and no finished game yet), so callers don't stop checking.
 */
async function creditRef(key, { onlyIfPlayed } = {}) {
  const a = await get(K.acct(key));
  if (!a || !a.ref || a.refDone) return null;
  if (onlyIfPlayed && !a.refPlayed && !(await playedCount(key))) return false;
  // once per friend, even when two rounds end at the same moment: whoever sets this key first counts it
  // (keyed by when the account was made, so a freed play-first name taken by someone new can still count)
  if (!(await set('lc:refcounted:' + key + ':' + (Number(a.created) || 0), Date.now(), { nx: true }))) return null;
  a.refDone = Date.now(); a.refPlayed = a.refPlayed || a.refDone; await set(K.acct(key), a);
  // the new total comes back from the increment itself: two friends finishing the same game get 1 and 2, not 2 and 2
  const n = Math.round(Number(await zincr(K_BROUGHT, a.ref, 1)));
  const lv = LEVELS.find((x) => x.n === n) || null;
  const inv = await get(K.acct(a.ref));
  return { ref: a.ref, friend: a.name, n, level: lv, email: !!(inv && hasMail(inv)) };
}
/** Admin backfill: friends brought by someone, with a finished game, who never counted (e.g. under the old email rule). */
async function stuckFriends() {
  const out = [];
  const check = async (key, a) => {
    if (!a || !a.ref || a.refDone || a.tester) return;
    const games = await playedCount(key);
    if (!games && !a.refPlayed) return;
    const by = await get(K.acct(a.ref));
    if (!by || by.tester) return;
    out.push({ friend: key, name: a.name || key, inviter: a.ref, games });
  };
  if (r) {
    for await (const k of r.scanIterator({ MATCH: 'lc:acct:*', COUNT: 500 })) {
      const keys = Array.isArray(k) ? k : [k];
      const vals = await r.mGet(keys);
      for (let i = 0; i < keys.length; i++) { let a = null; try { a = vals[i] && JSON.parse(vals[i]); } catch (e) {} await check(keys[i].slice(8), a); }
    }
  } else {
    for (const [k, e] of [...mem.kv]) if (k.startsWith('lc:acct:') && (!e.exp || e.exp > Date.now())) await check(k.slice(8), e.v);
  }
  return out.sort((x, y) => x.inviter.localeCompare(y.inviter) || x.friend.localeCompare(y.friend));
}
// Test players (made from Admin → Players) count as the friends the admin picked (0, 1, 3, 10 or 50; 50 by default)
// and as having a confirmed email, unless made with "no email" to try the add-your-email path.
const TEST_LEVELS = [0, 1, 3, 10, 50];
const friendsOf = async (a, key) => (a.tester ? (TEST_LEVELS.includes(a.testFriends) ? a.testFriends : 50) : Math.round(await zscore(K_BROUGHT, key)));
const hasMail = (a) => !!(a.email || (a.tester && !a.testNoEmail));
async function perksOf(key) {
  const a = await get(K.acct(key)); if (!a) return { n: 0, lvl: null, back: 'classic', email: false };
  const n = await friendsOf(a, key), lv = hasMail(a) ? levelOf(n) : null;
  return { n, lvl: lv ? lv.id : null, back: hasMail(a) && backsFor(n).includes(a.back) ? a.back : 'classic', email: hasMail(a) };
}
async function setBack(key, back) {
  const a = await get(K.acct(key)); if (!a) return { ok: false, error: 'Sign in first.' };
  if (!BACKS.includes(back)) return { ok: false, error: 'No such card back.' };
  if (!hasMail(a) && back !== 'classic') return { ok: false, error: 'Add your email to use your rewards.' };
  const n = await friendsOf(a, key);
  if (!backsFor(n).includes(back)) return { ok: false, error: 'Bring more friends to unlock that one.' };
  a.back = back; await set(K.acct(key), a);
  return { ok: true, back };
}
/** Your rewards screen: the count, your level, your back, and everyone you brought (counted or not yet). */
async function myFriends(key) {
  const a = await get(K.acct(key)); if (!a) return { ok: false };
  const n = await friendsOf(a, key);
  let rows;
  if (r) rows = (await r.zRangeWithScores(K_REFS(key), 0, 99, { REV: true })).map((x) => [x.value, x.score]);
  else rows = [...(mem.z.get(K_REFS(key)) || new Map())].sort((x, y) => y[1] - x[1]).slice(0, 100);
  const accts = await Promise.all(rows.map(([k]) => get(K.acct(k))));
  const games = await Promise.all(rows.map(([k]) => zscore(K.played(ALL), k)));
  const list = rows.map(([k, at], i) => ({ name: (accts[i] || {}).name || k, joined: at, counted: !!(accts[i] || {}).refDone, games: Math.round(games[i] || 0) }));
  const lv = levelOf(n), next = LEVELS.find((x) => x.n > n) || null;
  return { ok: true, n, email: hasMail(a), tester: !!a.tester, level: lv ? { id: lv.id, name: lv.name } : null, next: next ? { id: next.id, name: next.name, n: next.n, back: next.back } : null,
    back: hasMail(a) && backsFor(n).includes(a.back) ? a.back : 'classic', backs: hasMail(a) ? backsFor(n) : ['classic'], list };
}


// ---------- friends: people who played together and both said yes ----------
// lc:fr:<a> friends (score = since), lc:frin:<a> requests to a (score = sent), lc:frout:<a> requests a sent,
// lc:blk:<a> who a blocked, lc:mute:<a> friends a won't take table pings from.
// Only people who finished a round together can ask, and that list only ever holds signed-in people,
// so a computer player can never be asked, listed or pinged.
const K_FR = (k) => 'lc:fr:' + k, K_FRIN = (k) => 'lc:frin:' + k, K_FROUT = (k) => 'lc:frout:' + k, K_BLK = (k) => 'lc:blk:' + k, K_MUTE = (k) => 'lc:mute:' + k;
const REQ_KEEP_MS = 14 * 864e5, FRIENDS_MAX = 200;
const AVATARS = ['heart', 'diamond', 'spade', 'club', 'star', 'moon', 'bolt', 'crown', 'flame', 'leaf', 'sun', 'wave'];
const avOf = (key) => avs.get(key) || null;
const isFriend = async (a, b) => (await zscore(K_FR(a), b)) > 0;
const blocked = async (a, b) => (await zscore(K_BLK(a), b)) > 0 || (await zscore(K_BLK(b), a)) > 0;
const freshReqs = async (k) => [...(await zall(k, 200))].filter(([, at]) => Date.now() - at < REQ_KEEP_MS);
async function makeFriends(a, b) {
  const now = Date.now();
  await zadd(K_FR(a), b, now); await zadd(K_FR(b), a, now);
  await zrem(K_FRIN(a), b); await zrem(K_FRIN(b), a); await zrem(K_FROUT(a), b); await zrem(K_FROUT(b), a);
}
/** Ask someone you played with to be friends. Asking someone who already asked you makes you friends. */
async function friendAsk(from, to) {
  if (!from || !to || from === to) return { ok: false, error: 'That doesn’t work.' };
  const [a, b] = await Promise.all([get(K.acct(from)), get(K.acct(to))]);
  if (!a || !b) return { ok: false, error: 'We couldn’t find that player.' };
  if (await isFriend(from, to)) return { ok: true, state: 'friends' };
  if (await blocked(from, to)) return { ok: false, error: 'You can’t add this player.' };
  if (!(await isMate(from, to))) return { ok: false, error: 'You can add people after you’ve played together.' };
  if ((await zcard(K_FR(from))) >= FRIENDS_MAX) return { ok: false, error: `You have ${FRIENDS_MAX} friends, the most there can be.` };
  if (Date.now() - (await zscore(K_FRIN(from), to)) < REQ_KEEP_MS) { await makeFriends(from, to); return { ok: true, state: 'friends', mutual: true }; }
  await zadd(K_FROUT(from), to, Date.now()); await zadd(K_FRIN(to), from, Date.now());
  return { ok: true, state: 'requested' };
}
/** Accept or quietly decline a request (declining tells nobody). */
async function friendAnswer(me, from, accept) {
  const at = await zscore(K_FRIN(me), from);
  if (!at || Date.now() - at >= REQ_KEEP_MS) { await zrem(K_FRIN(me), from); return { ok: false, error: 'That request has ended.' }; }
  if (!accept) { await zrem(K_FRIN(me), from); return { ok: true, state: 'none' }; }
  if (await blocked(me, from)) return { ok: false, error: 'You can’t add this player.' };
  await makeFriends(me, from);
  return { ok: true, state: 'friends' };
}
async function unfriend(a, b) {
  await zrem(K_FR(a), b); await zrem(K_FR(b), a); await zrem(K_MUTE(a), b); await zrem(K_MUTE(b), a);
  await zrem(K_FRIN(a), b); await zrem(K_FRIN(b), a); await zrem(K_FROUT(a), b); await zrem(K_FROUT(b), a);
  return { ok: true };
}
async function block(a, b, on = true) {
  if (!on) { await zrem(K_BLK(a), b); return { ok: true }; }
  if (!(await get(K.acct(b)))) return { ok: false, error: 'We couldn’t find that player.' };
  await unfriend(a, b); await zadd(K_BLK(a), b, Date.now());
  return { ok: true };
}
async function mute(a, b, on) { if (on) await zadd(K_MUTE(a), b, Date.now()); else await zrem(K_MUTE(a), b); return { ok: true }; }
const mutedBy = async (receiver, sender) => (await zscore(K_MUTE(receiver), sender)) > 0;
async function namesFor(keys) {
  const missing = keys.filter((k) => !names.has(k));
  if (missing.length && r) { const vals = await r.mGet(missing.map(K.acct)); vals.forEach((v, i) => { try { const a = v && JSON.parse(v); if (a && a.name) noteName(K.acct(missing[i]), a); } catch (e) {} }); }
  else for (const k of missing) await get(K.acct(k));
  return keys.filter((k) => names.has(k)).map((k) => ({ key: k, name: names.get(k), av: avOf(k) }));
}
/** Your friends, requests to you, requests you sent (still open), who you muted and blocked. */
async function friendsList(key) {
  const fr = await zall(K_FR(key), FRIENDS_MAX), inn = await freshReqs(K_FRIN(key)), out = await freshReqs(K_FROUT(key));
  const muted = new Set((await zall(K_MUTE(key), FRIENDS_MAX)).keys()), blk = await zall(K_BLK(key), 200);
  const last = r ? (fr.size ? await r.hmGet(K.last, [...fr.keys()]) : []).map((x) => Number(x) || 0) : await hgetall(K.last).then((h) => [...fr.keys()].map((k) => h[k] || 0));
  const lastOf = new Map([...fr.keys()].map((k, i) => [k, last[i] || 0]));
  const friends = (await namesFor([...fr.keys()])).map((x) => ({ ...x, since: fr.get(x.key), muted: muted.has(x.key), lastGame: lastOf.get(x.key) || 0 }));
  const incoming = (await namesFor(inn.map(([k]) => k))).map((x) => ({ ...x, at: inn.find(([k]) => k === x.key)[1] }));
  return { friends, incoming, outgoing: out.map(([k]) => k), blocked: await namesFor([...blk.keys()]) };
}
async function friendKeys(key) { return [...(await zall(K_FR(key), FRIENDS_MAX)).keys()]; }
/** Where you and someone else stand: friends, requested (you asked), incoming (they asked), blocked, or none. */
async function friendState(me, other) {
  if (await isFriend(me, other)) return 'friends';
  if ((await zscore(K_BLK(me), other)) > 0) return 'blocked';
  if (Date.now() - (await zscore(K_FROUT(me), other)) < REQ_KEEP_MS) return 'requested';
  if (Date.now() - (await zscore(K_FRIN(me), other)) < REQ_KEEP_MS) return 'incoming';
  return 'none';
}
async function dropFriendsOf(key) {
  for (const k of await friendKeys(key)) await zrem(K_FR(k), key);
  for (const [k] of await zall(K_FROUT(key), 200)) await zrem(K_FRIN(k), key);
  for (const [k] of await zall(K_FRIN(key), 200)) await zrem(K_FROUT(k), key);
  for (const kk of [K_FR(key), K_FRIN(key), K_FROUT(key), K_BLK(key), K_MUTE(key)]) { if (r) await r.del(kk); else mem.z.delete(kk); }
}
/** A player's own settings: avatar, show when online, table pings from friends. */
async function setProfile(key, { av, hideOnline, pingsOff } = {}) {
  const a = await get(K.acct(key)); if (!a) return { ok: false, error: 'Sign in first.' };
  if (av !== undefined) { if (av !== null && !AVATARS.includes(av)) return { ok: false, error: 'Pick one of the avatars.' }; if (av) a.av = av; else delete a.av; }
  if (hideOnline !== undefined) { if (hideOnline) a.hideOnline = true; else delete a.hideOnline; }
  if (pingsOff !== undefined) { if (pingsOff) a.pingsOff = true; else delete a.pingsOff; }
  await set(K.acct(key), a);
  return { ok: true, av: a.av || null, hideOnline: !!a.hideOnline, pingsOff: !!a.pingsOff };
}
async function prefsOf(key) { const a = await get(K.acct(key)); return a ? { av: a.av || null, hideOnline: !!a.hideOnline, pingsOff: !!a.pingsOff, since: a.created || 0, name: a.name } : null; }
/** Someone's profile, as another player sees it. */
async function profile(viewer, key) {
  const a = await get(K.acct(key)); if (!a || a.tester) return null;
  if (viewer && viewer !== key && (await zscore(K_BLK(key), viewer)) > 0) return null;
  const [wins, played, n] = await Promise.all([zscore(K.wins(ALL), key), zscore(K.played(ALL), key), friendsOf(a, key)]);
  const lv = hasMail(a) ? levelOf(n) : null;
  const together = viewer && viewer !== key ? await zscore('lc:mates:' + viewer, key) : 0;
  return { key, name: a.name, av: a.av || null, since: a.created || 0, wins: Math.round(wins), games: Math.round(Math.max(played, wins)), level: lv ? { id: lv.id, name: lv.name } : null,
    lastTogether: together || 0, state: viewer && viewer !== key ? await friendState(viewer, key) : 'me', muted: viewer ? await mutedBy(viewer, key) : false };
}
/** A table ping from one friend to another: at most `max` a day for each pair. */
async function pingAllowed(from, to, max = 3) {
  const day = Math.floor(Date.now() / 864e5), k = `lc:tping:${from}:${to}:${day}`;
  if (r) { const n = await r.incr(k); if (n === 1) await r.expire(k, 2 * 86400); return n <= max; }
  const e = mem.kv.get(k); const n = (e ? e.v : 0) + 1; mem.kv.set(k, { v: n, exp: Date.now() + 2 * 864e5 }); return n <= max;
}

// ---------- form: each player's last 10 results (W/L), so Play now can match the computer players to them ----------
const K_FORM = (key) => 'lc:form:' + key;
async function formOf(key) { return String((await get(K_FORM(key))) || ''); }
async function noteForm(key, won) { const f = ((await formOf(key)) + (won ? 'W' : 'L')).slice(-10); await set(K_FORM(key), f); return f; }

// ---------- test players: made by an admin to try every power; kept out of ranks and new-player lists ----------
const TESTERS = 'testers';
async function testers() {
  const keys = (await meta(TESTERS)) || [];
  const accts = await Promise.all(keys.map((k) => get(K.acct(k))));
  return keys.map((k, i) => accts[i] && accts[i].tester ? { key: k, name: accts[i].name, created: accts[i].created || 0, friends: TEST_LEVELS.includes(accts[i].testFriends) ? accts[i].testFriends : 50, noEmail: !!accts[i].testNoEmail } : null).filter(Boolean);
}
async function makeTester({ friends, noEmail } = {}) {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  for (let tries = 0; tries < 8; tries++) {
    const name = 'test_' + Array.from({ length: 4 }, () => chars[crypto.randomInt(chars.length)]).join(''), key = keyOf(name);
    const pin = String(crypto.randomInt(10000)).padStart(4, '0'), salt = crypto.randomBytes(12).toString('hex');
    const acct = { name, salt, hash: await hashPin(pin, salt), created: Date.now(), tester: true, testFriends: TEST_LEVELS.includes(Number(friends)) ? Number(friends) : 50, ...(noEmail ? { testNoEmail: true } : {}) };
    if (!(await set(K.acct(key), acct, { nx: true }))) continue;
    const keys = (await meta(TESTERS)) || []; keys.push(key); await setMeta(TESTERS, keys.slice(-20));
    return { ok: true, key, name, pin, friends: acct.testFriends, noEmail: !!acct.testNoEmail };
  }
  return { ok: false, error: 'Couldn’t make one. Try again.' };
}
async function dropTester(rawKey) {
  const key = String(rawKey || ''); const a = await get(K.acct(key));
  if (!a || !a.tester) return { ok: false, error: 'That isn’t a test player.' };
  await del(K.acct(key));
  await setMeta(TESTERS, ((await meta(TESTERS)) || []).filter((k) => k !== key));
  return { ok: true };
}
/** Ranks → Inviters: who has brought the most friends. */
async function inviters(limit = 50, mineKey = null) {
  const rows = [...(await zall(K_BROUGHT, 500))].filter(([, n]) => n > 0);
  const missing = rows.map(([k]) => k).filter((k) => !names.has(k));
  for (const k of missing) await get(K.acct(k));
  const out = rows.map(([k, n], i) => { const lv = levelOf(n); return { key: k, name: names.get(k) || k, n: Math.round(n), rank: i + 1, lvl: lv ? lv.id : null }; });
  const res = out.slice(0, limit); res.mine = mineKey ? out.find((x) => x.key === mineKey) || null : null;
  return res;
}

// ---------- personal table links: saylastcard.com/t/<slug> ----------
// The slug is the account key with spaces as dashes. New usernames have no spaces, so slug == key.
const slugOf = (key) => String(key || '').replace(/ /g, '-');
async function findBySlug(raw) {
  let slug = ''; try { slug = decodeURIComponent(String(raw || '')).trim().toLowerCase(); } catch (e) { return null; }
  if (!slug || slug.length > 40) return null;
  for (const key of [slug, slug.replace(/-/g, ' ')]) {
    if (names.has(key)) return { key, name: names.get(key) };
    const a = await get(K.acct(key));
    if (a) return { key, name: a.name };
  }
  return null;
}
const nameOfKey = (key) => names.get(key) || null;

// ---------- people you've played with (for "Ping" in the invite sheet) ----------
const MATES_KEEP = 30, MATES_TTL = 120 * 24 * 3600;
async function noteMates(keys) {
  const ks = [...new Set(keys.filter(Boolean))]; if (ks.length < 2) return;
  const now = Date.now();
  if (r) {
    const m = r.multi();
    for (const k of ks) {
      m.zAdd('lc:mates:' + k, ks.filter((o) => o !== k).map((o) => ({ score: now, value: o })));
      m.zRemRangeByRank('lc:mates:' + k, 0, -(MATES_KEEP + 1)); m.expire('lc:mates:' + k, MATES_TTL);
    }
    await m.exec();
  } else for (const k of ks) for (const o of ks) if (o !== k) await zadd('lc:mates:' + k, o, now);
}
async function mates(key, n = 12) {
  const rows = await zall('lc:mates:' + key, n);
  const keys = [...rows.keys()];
  const missing = keys.filter((k) => !names.has(k));
  if (missing.length && r) { const vals = await r.mGet(missing.map(K.acct)); vals.forEach((v, i) => { try { const a = v && JSON.parse(v); if (a && a.name) names.set(missing[i], a.name); } catch (e) {} }); }
  return keys.map((k) => ({ key: k, name: names.get(k) || k, slug: slugOf(k), last: rows.get(k) }));
}
async function isMate(key, other) { return (await zscore('lc:mates:' + key, other)) > 0; }

const persistent = () => !!r;
async function close() { if (r) { try { await flushChat(); await r.quit(); } catch (e) {} } }

// tests only: an account made under the older rules (names with spaces, PIN 1234)
// tests: an account as older versions made it (PIN 1234), with any extra fields (pendingEmail, ref, …)
async function _legacy(name, extra = {}) { const salt = 'testsalt'; await set(K.acct(keyOf(name)), { name, salt, hash: await hashPin('1234', salt), created: Date.now(), ...extra }); }

module.exports = { AVATARS, avOf, isHidden: (k) => hiddenOnline.has(k), namesFor, friendAsk, friendAnswer, unfriend, block, mute, mutedBy, friendsList, friendKeys, friendState, setProfile, prefsOf, profile, pingAllowed, isFriend, liveAcct, GUEST_HOLD_MS, _legacy, emailStart, emailVerify, setPinOnce, accountInfo, emailOn: () => Mailer.enabled(), slugOf, findBySlug, nameOfKey, noteMates, mates, isMate, init, login, checkName, fromSession, logout, recordResult, leaderboard, keyOf, persistent, close, savePush, pushSubs, dropPush, meta, setMeta, logChat, chatLog, allowPinReset, setNewPin, fbCreate, fbGet, fbList, fbUpdate, fbTodo, FB_STATUS, bumpStat, markActive, stats, newPlayers, signupStart, addDevice, creditRef, stuckFriends, playedCount, setInvite, getInvite, perksOf, setBack, myFriends, inviters, formOf, noteForm, testers, makeTester, dropTester, LEVELS, GAMES };
