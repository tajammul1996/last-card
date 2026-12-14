/* Last Card phone + desktop client. Talks to server.js over Socket.IO; rules come from engine.js. */
(function () {
'use strict';
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function store(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
function load(k) { try { return localStorage.getItem(k) || ''; } catch (e) { return ''; } }
// Chrome 83 and older throw "Partial keyframes are not supported" unless every keyframe lists the same properties.
// There (only there), such an animation becomes one with no effect and the same timing, so what waits on it still runs.
const oldChrome = ((navigator.userAgent.match(/Chrome\/(\d+)/) || [])[1] | 0) > 0 && ((navigator.userAgent.match(/Chrome\/(\d+)/) || [])[1] | 0) < 84;
if (oldChrome && window.Element && Element.prototype.animate && !Element.prototype.animate.lcSafe) {
  const orig = Element.prototype.animate;
  const safe = function (frames, opts) {
    try { return orig.call(this, frames, opts); } catch (e) {
      const o = typeof opts === 'number' ? { duration: opts } : opts || {};
      return orig.call(this, [{}, {}], { duration: +o.duration || 0, delay: +o.delay || 0 });
    }
  };
  safe.lcSafe = true; Element.prototype.animate = safe;
}
const ICON = {
  back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>',
  share: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="M8.6 13.5l6.8 4M15.4 6.5l-6.8 4"/></svg>',
  rank: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 21V11M16 21V7M12 21V3M4 21h16"/></svg>',
  trophy: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#ffc94a" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0V4zM17 6h3v2a3 3 0 0 1-3 3M7 6H4v2a3 3 0 0 0 3 3"/></svg>',
};
const ICON_BOT = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="8" width="16" height="12" rx="3"/><path d="M12 4v4M9 13h.01M15 13h.01"/></svg>';
const IDLE_SKIP_S = 45;
const BOOT_AT = window.LC_BOOT || Date.now();
const isWide = () => matchMedia('(min-width:1024px)').matches;

/* ---------- identity ---------- */
const HAD_TOKEN = /^[a-zA-Z0-9]{16,64}$/.test(load('lc-token') || ''); // a returning device (read before a new one is made)
let token = load('lc-token');
if (!/^[a-zA-Z0-9]{16,64}$/.test(token)) { token = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join(''); store('lc-token', token); }
let session = load('lc-session'), me = null, build = null, last = null, ready = false;
// the signed-in player is kept on the phone too, so Home can be drawn before the server answers
function saveMe() { store('lc-me', me && session ? JSON.stringify({ name: me.name, key: me.key, slug: me.slug, protect: me.protect, admin: !!me.admin, av: me.av || null }) : ''); }
try { const c = session && JSON.parse(load('lc-me') || 'null'); if (c && c.name) me = c; } catch (e) {}

/* ---------- view state ---------- */
let fbItems = [], fbUnread = 0, fbFrom = 'home', fbView = 'list', fbOpenId = null, fbKind = 'idea', fbDraft = '', fbQueued = null; // feedback
let idleTimer = null, idleAt = 0; // idle-close countdown
let admData = null, admTimer = null, admTab = 'tables', adminWatching = null; // admin (see below)
let view = 'home', curCode = null, G = null, boardFrom = 'home', boardGame = 'all', boardPeriod = 'week';
let armedCall = false, seenV = -1, lastTopV = '', pendingWild = null, scrollToPlayable = false;
let chatMsgs = [], unread = 0, afterSignIn = null, recorded = null, authJoinLabel = '', myRefs = null;
let welcomeName = ''; // a brand-new player: Home says Welcome until their first game
// offline the Socket.IO script may be missing: a stand-in keeps the app (and practice) working
const socket = typeof io === 'function' ? io({ transports: ['websocket', 'polling'] }) : { connected: false, on() {}, emit() {}, timeout() { return this; } };

/* ---------- sound (made in the browser, no files) ---------- */
const Snd = {
  ctx: null, on: load('lc-sound') !== 'off',
  unlock() { if (!this.ctx) { try { this.ctx = new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { return; } } if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {}); },
  tone(f, at, dur, type, vol) {
    const c = this.ctx, t = c.currentTime + at, o = c.createOscillator(), g = c.createGain();
    o.type = type || 'sine'; o.frequency.setValueAtTime(f, t);
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(vol || 0.1, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g); g.connect(c.destination); o.start(t); o.stop(t + dur + 0.05);
  },
  play(name) {
    if (!this.on) return; this.unlock(); if (!this.ctx || this.ctx.state !== 'running') return;
    try {
      if (name === 'shuffle') { for (let i = 0; i < 10; i++) this.tone(2400 + Math.random() * 1600, i * 0.045, 0.03, 'triangle', 0.018); }
      else if (name === 'deal') { this.tone(1700 + Math.random() * 300, 0, 0.035, 'triangle', 0.022); }
      else if (name === 'power') { [783.99, 1174.66, 1567.98].forEach((f, i) => this.tone(f, i * 0.06, 0.4, 'sine', 0.045)); }
      else if (name === 'turn') { this.tone(659.25, 0, 0.55, 'sine', 0.07); this.tone(987.77, 0.14, 0.8, 'sine', 0.055); }
      else if (name === 'chat') { this.tone(1046.5, 0, 0.12, 'sine', 0.05); this.tone(1318.5, 0.06, 0.14, 'sine', 0.04); }
      else if (name === 'nudge') { this.tone(880, 0, 0.18, 'triangle', 0.08); this.tone(880, 0.22, 0.18, 'triangle', 0.08); }
      else if (name === 'win') { [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => this.tone(f, i * 0.12, 0.3, 'triangle', 0.14)); [523.25, 659.25, 783.99, 1046.5].forEach((f) => this.tone(f, 0.55, 1.3, 'triangle', 0.08)); this.tone(1318.5, 0.55, 1.3, 'sine', 0.05); }
      else if (name === 'flick') { this.tone(1900, 0, 0.05, 'triangle', 0.035); }
      else if (name === 'skip') { this.tone(196, 0, 0.2, 'sine', 0.13); this.tone(131, 0.05, 0.25, 'sine', 0.09); }
      else if (name === 'reverse') { [440, 587.33, 783.99].forEach((f, i) => this.tone(f, i * 0.07, 0.22, 'sine', 0.05)); }
      else if (name === 'wild') { [1046.5, 1318.5, 1568, 2093].forEach((f, i) => this.tone(f, i * 0.05, 0.35, 'sine', 0.032)); }
      else if (name === 'thud') { this.tone(82, 0, 0.4, 'sine', 0.2); this.tone(130, 0, 0.16, 'triangle', 0.07); }
      else if (name === 'roundover') { [783.99, 987.77, 1174.66].forEach((f, i) => this.tone(f, i * 0.11, 0.45, 'triangle', 0.09)); }
    } catch (e) {}
  },
};
document.addEventListener('pointerdown', () => { if (Snd.on) Snd.unlock(); }, { passive: true }); // making the audio context costs ~50 ms on a slow phone: only when sound is on
function confetti(n) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const cols = ['var(--red)', 'var(--yellow)', 'var(--green)', 'var(--blue)', 'var(--gold)'];
  for (let i = 0; i < n; i++) {
    const d = document.createElement('div'); d.className = 'confetti';
    d.style.left = Math.random() * 100 + 'vw'; d.style.background = cols[i % cols.length];
    d.style.animationDuration = 1.8 + Math.random() * 1.8 + 's'; d.style.animationDelay = Math.random() * 0.6 + 's';
    document.body.appendChild(d); setTimeout(() => d.remove(), 4500);
  }
}
function buzz() { try { navigator.vibrate && navigator.vibrate(60); } catch (e) {} }

/* ---------- small renderers ---------- */
function hue(s) { let h = 0; for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return h % 360; }
// avatars: one of 12 drawn for Last Card. Nobody who hasn't picked one (computer players included) looks any
// different: they get one from their name. Chosen ones arrive with seats and lists and are remembered here.
const AV_G = {
  heart: '<path d="M12 20s-7-4.4-7-9.5A4 4 0 0 1 12 8a4 4 0 0 1 7 2.5C19 15.6 12 20 12 20z" fill="currentColor"/>',
  diamond: '<path d="M12 3l7 9-7 9-7-9z" fill="currentColor"/>',
  spade: '<path d="M12 3s-7 5.5-7 10a3.5 3.5 0 0 0 6 2.4L10 20h4l-1-4.6A3.5 3.5 0 0 0 19 13c0-4.5-7-10-7-10z" fill="currentColor"/>',
  club: '<circle cx="12" cy="8" r="3.4" fill="currentColor"/><circle cx="7.8" cy="13.2" r="3.4" fill="currentColor"/><circle cx="16.2" cy="13.2" r="3.4" fill="currentColor"/><path d="M11 13h2l1.2 7h-4.4z" fill="currentColor"/>',
  star: '<path d="M12 3l2.6 5.6 6.1.7-4.5 4.2 1.2 6L12 16.6 6.6 19.5l1.2-6L3.3 9.3l6.1-.7z" fill="currentColor"/>',
  moon: '<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z" fill="currentColor"/>',
  bolt: '<path d="M13 2L4 14h7l-1 8 9-12h-7z" fill="currentColor"/>',
  crown: '<path d="M3 8l4.5 4L12 5l4.5 7L21 8l-2 11H5z" fill="currentColor"/>',
  flame: '<path d="M12 3c2 4 6 6 6 11a6 6 0 0 1-12 0c0-3 2-4.5 3-7 1 2 2 2.5 3 2.5V3z" fill="currentColor"/>',
  leaf: '<path d="M5 19C5 10 11 5 20 5c0 9-5 15-14 15z" fill="currentColor"/><path d="M6 19l8-8" stroke="rgba(0,0,0,.35)" stroke-width="2" stroke-linecap="round"/>',
  sun: '<circle cx="12" cy="12" r="4.5" fill="currentColor"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>',
  wave: '<path d="M3 10c3 0 3-3 6-3s3 3 6 3 3-3 6-3M3 16c3 0 3-3 6-3s3 3 6 3 3-3 6-3" stroke="currentColor" stroke-width="2.6" fill="none" stroke-linecap="round"/>',
};
const AV_C = { heart: '#d9363b', diamond: '#2b6de0', spade: '#3a4a5c', club: '#1d8a52', star: '#b88a0e', moon: '#6d4fd6', bolt: '#d0601a', crown: '#a8741a', flame: '#c2185b', leaf: '#13897b', sun: '#c07f0d', wave: '#0e7fbf' };
const AV_LIST = Object.keys(AV_G);
const avMap = new Map(); // lower-case name -> chosen avatar
// friends state (declared up here: Home paints before the friends code further down has run)
let lastPinged = null, frData = null, frAt = 0, stripSeq = 0, tabSeq = 0;
const FR_IC = {
  bell: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10 21h4"/></svg>',
  pen: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z"/></svg>',
};

function noteAv(key, av) { if (!key) return; key = String(key).toLowerCase(); if (av && AV_G[av]) avMap.set(key, av); else avMap.delete(key); }
const avOfKey = (key, name) => avMap.get(String(key || name || '').toLowerCase()) || AV_LIST[hue(String(key || name || '?').toLowerCase()) % AV_LIST.length];
function avatarFor(key, name, opts) {
  opts = opts || {};
  const dot = opts.online === undefined ? '' : `<i class="dot ${opts.online ? 'on' : ''}"></i>`;
  const bot = opts.bot ? '<i class="botb"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="8" width="16" height="12" rx="3"/><path d="M12 4v4"/></svg></i>' : '';
  const g = opts.av && AV_G[opts.av] ? opts.av : avOfKey(key, name);
  return `<span class="av ${opts.size || ''}" style="background:${AV_C[g]}" aria-hidden="true"><svg class="avg" viewBox="0 0 24 24">${AV_G[g]}</svg>${dot}${bot}</span>`;
}
function playerOf(u) { return G && G.players.find((p) => p.id === u); }
function nameOf(u) { const p = playerOf(u); return p ? p.name : (G && G.gone && G.gone[u]) || 'Player'; }
function isOnline(u) { const p = playerOf(u); return !!(p && p.online); }
function isHost() { return !!G && G.host === G.me; }
function av(u, size, withDot) { const p = playerOf(u); return avatarFor(nameOf(u).toLowerCase(), nameOf(u), { size, online: withDot && !(p && p.bot) ? isOnline(u) : undefined, bot: !!(p && p.bot) }); }
function fmt(msg) {
  const meId = G && G.me, Y = '\u0001';
  let t = String(msg).replace(/\{\{([^}]+)\}\}/g, (_, u) => (u === meId ? Y : nameOf(u)));
  if (!t.includes(Y)) return t;
  t = t.replace(/\u0001 draws (\d+) and is skipped/g, Y + ' draw $1 and are skipped')
    .replace(/\u0001 played their last card and wins/g, Y + ' played your last card and win')
    .replace(/\u0001 is the last one standing and wins/g, Y + ' are the last one standing and win')
    .replace(/\u0001 took too long and was skipped/g, Y + ' took too long and were skipped')
    .replace(/\u0001 (draws|goes|wins)\b/g, (m0, v) => Y + ' ' + v.slice(0, -1).replace(/oe$/, 'o'))
    .replace(/\u0001 is\b/g, Y + ' are').replace(/\u0001 was\b/g, Y + ' were');
  return t.replace(/(^|[.!?·:]\s*)\u0001/g, (m0, p) => p + 'You').replace(/\u0001/g, 'you');
}
function count(u) { return (G.counts && G.counts[u]) || 0; }
function listNames(a) { return a.length <= 1 ? a.join('') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1]; }
function ago(ts) {
  if (!ts) return '—';
  const d = Math.floor((Date.now() - ts) / 864e5);
  if (d <= 0) return 'Today'; if (d === 1) return 'Yesterday'; if (d < 7) return new Date(ts).toLocaleDateString([], { weekday: 'short' });
  return new Date(ts).toLocaleDateString([], { day: 'numeric', month: 'short' });
}
function toastSpot() {
  const box = $('#toasts'); if (!box) return;
  const sheet = [...document.querySelectorAll('.sheet')].some((x) => !x.hidden && x.getClientRects().length > 0); // sheets are fixed, so no offsetParent
  if (sheet) { box.style.top = ''; box.style.bottom = ''; return; } // a sheet is open: up by the header, clear of it
  const tb = view === 'game' && !isWide() && ($('#turnBox') || $('#actions'));
  if (tb) { const r = tb.getBoundingClientRect(); box.style.top = 'auto'; box.style.bottom = Math.max(12, window.innerHeight - r.top + 10) + 'px'; }
  else { box.style.top = ''; box.style.bottom = ''; }
}
// with the keyboard up (the visible part of the page shrinks), the field and the sheet's main button stay in view
function keepFieldInView() {
  const a = document.activeElement; if (!a || !/^(INPUT|TEXTAREA)$/.test(a.tagName)) return;
  const card = a.closest('.sheet-card'); if (!card) return;
  const vv = window.visualViewport, vh = vv ? vv.height : window.innerHeight;
  card.style.maxHeight = Math.round(vh - 8) + 'px';
  const go = card.querySelector('.btn.gold:not([hidden]), button[type=submit]:not([hidden])');
  const target = go && go.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_PRECEDING ? go : a;
  try { target.scrollIntoView({ block: 'end', behavior: 'auto' }); a.scrollIntoView({ block: 'nearest', behavior: 'auto' }); } catch (e) {}
}
if (window.visualViewport) window.visualViewport.addEventListener('resize', () => setTimeout(keepFieldInView, 50));
window.addEventListener('resize', () => setTimeout(keepFieldInView, 50));
document.addEventListener('focusin', (e) => { if (e.target.closest && e.target.closest('.sheet-card')) setTimeout(keepFieldInView, 350); });
document.addEventListener('focusout', (e) => { const c = e.target.closest && e.target.closest('.sheet-card'); if (c) setTimeout(() => { if (!c.contains(document.activeElement)) c.style.maxHeight = ''; }, 200); });
// any sheet opening or closing moves toasts out of its way
try { new MutationObserver(() => toastSpot()).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['hidden'] }); } catch (e) {}
function toast(msg, kind, html) {
  const el = document.createElement('div'); el.className = 'toast ' + (kind || '');
  if (html) el.innerHTML = html; else el.textContent = msg;
  const box = $('#toasts'); toastSpot(); box.appendChild(el);
  while (box.children.length > (view === 'game' ? 1 : 3)) box.firstChild.remove();
  // a toast with a button stays long enough to use, and stays while a finger or the keyboard is on it
  const ms = html && /class="tbtn"/.test(html) ? 15000 : kind === 'admalert' || kind === 'fbreply' ? 9000 : kind === 'away' ? 7000 : kind === 'win' ? 4200 : kind === 'chatmsg' ? 4000 : 2800;
  let tm = setTimeout(() => el.remove(), ms);
  const hold = () => clearTimeout(tm), go = () => { clearTimeout(tm); tm = setTimeout(() => el.remove(), 4000); };
  el.addEventListener('pointerenter', hold); el.addEventListener('focusin', hold); el.addEventListener('pointerleave', go); el.addEventListener('focusout', go);
}
const SHAPE = { b: '<circle cx="6" cy="6" r="5"/>', r: '<path d="M6 .5 11.5 6 6 11.5.5 6z"/>', y: '<path d="M6 1 11.5 11H.5z"/>', g: '<rect x="1" y="1" width="10" height="10" rx="1.5"/>' };
const shapeSVG = (col) => (SHAPE[col] ? `<svg class="sh" viewBox="0 0 12 12" aria-hidden="true">${SHAPE[col]}</svg>` : '');
function cardHTML(c, o) {
  o = o || {};
  const col = cc(c), v = cv(c), wild = col === 'w', lab = label(c), tag = o.tag || 'div', ul = v === '6' || v === '9' ? ' ul' : '';
  const mid = wild ? (v === 'F' ? '+4' : '') : lab;
  return `<${tag} class="card ${o.cls || ''}${col === 'y' ? ' inky' : ''}"${tag === 'div' ? ' role="img"' : ''} style="--w:${typeof o.w === 'string' ? o.w : (o.w || 64) + 'px'};--c:${CVAR[col]}" ${o.attrs || ''} aria-label="${esc(o.aria || cardName(c))}"><span class="face"><span class="ring ${wild ? 'ring-wild' : ''}"></span><span class="mid${wild ? ' mid-wild' : ''}${ul}">${esc(mid)}</span>${wild && v !== 'F' ? '<span class="corner tl"><i class="wdot"></i></span><span class="corner br"><i class="wdot"></i></span>' : `<span class="corner tl"><span class="${ul.trim()}">${esc(lab)}</span>${shapeSVG(col)}</span><span class="corner br${ul}">${esc(lab)}</span>`}</span></${tag}>`;
}
function backHTML(w, cls, kind) {
  const ww = typeof w === 'string' ? w : w + 'px';
  if (kind && BACK_ART[kind]) return `<div class="card back art ${cls || ''}" style="--w:${ww}"><span class="face">${backSVG(kind)}</span></div>`;
  return `<div class="card back ${cls || ''}" style="--w:${ww}"><span class="face"><span class="ring"></span><span class="wordmark">Last<br>Card</span></span></div>`;
}
/* ---------- friend rewards: card backs and badges ----------
   Each back reads the same after a half turn. Ids get a fresh suffix per drawing so two on one page never clash. */
const BACK_ART = {"midnight": "<defs><radialGradient id=\"mnG$U\" cx=\"50%\" cy=\"50%\" r=\"75%\"><stop offset=\"0\" stop-color=\"#1d4a73\"/><stop offset=\".55\" stop-color=\"#0d2741\"/><stop offset=\"1\" stop-color=\"#061220\"/></radialGradient></defs><rect width=\"100\" height=\"152\" fill=\"url(#mnG$U)\"/><circle cx=\"18\" cy=\"30\" r=\"0.9\" fill=\"#fbf3dc\" opacity=\"0.9\"/><circle cx=\"30\" cy=\"18\" r=\"0.6\" fill=\"#fbf3dc\" opacity=\"0.9\"/><circle cx=\"76\" cy=\"22\" r=\"0.8\" fill=\"#fbf3dc\" opacity=\"0.9\"/><circle cx=\"64\" cy=\"40\" r=\"0.5\" fill=\"#fbf3dc\" opacity=\"0.9\"/><circle cx=\"22\" cy=\"52\" r=\"0.5\" fill=\"#fbf3dc\" opacity=\"0.9\"/><circle cx=\"84\" cy=\"46\" r=\"0.7\" fill=\"#fbf3dc\" opacity=\"0.9\"/><circle cx=\"40\" cy=\"30\" r=\"0.4\" fill=\"#fbf3dc\" opacity=\"0.9\"/><circle cx=\"12\" cy=\"70\" r=\"0.6\" fill=\"#fbf3dc\" opacity=\"0.9\"/><circle cx=\"88\" cy=\"64\" r=\"0.4\" fill=\"#fbf3dc\" opacity=\"0.9\"/><circle cx=\"82\" cy=\"122\" r=\"0.9\" fill=\"#fbf3dc\" opacity=\"0.9\"/><circle cx=\"70\" cy=\"134\" r=\"0.6\" fill=\"#fbf3dc\" opacity=\"0.9\"/><circle cx=\"24\" cy=\"130\" r=\"0.8\" fill=\"#fbf3dc\" opacity=\"0.9\"/><circle cx=\"36\" cy=\"112\" r=\"0.5\" fill=\"#fbf3dc\" opacity=\"0.9\"/><circle cx=\"78\" cy=\"100\" r=\"0.5\" fill=\"#fbf3dc\" opacity=\"0.9\"/><circle cx=\"16\" cy=\"106\" r=\"0.7\" fill=\"#fbf3dc\" opacity=\"0.9\"/><circle cx=\"60\" cy=\"122\" r=\"0.4\" fill=\"#fbf3dc\" opacity=\"0.9\"/><circle cx=\"88\" cy=\"82\" r=\"0.6\" fill=\"#fbf3dc\" opacity=\"0.9\"/><circle cx=\"12\" cy=\"88\" r=\"0.4\" fill=\"#fbf3dc\" opacity=\"0.9\"/><path d=\"M28 36.8L28.89 39.10L31.2 40L28.89 40.89L28 43.2L27.10 40.89L24.8 40L27.10 39.10Z\" fill=\"#fbf3dc\"/><path d=\"M72 108.8L72.89 111.10L75.2 112L72.89 112.89L72 115.2L71.10 112.89L68.8 112L71.10 111.10Z\" fill=\"#fbf3dc\"/><path d=\"M80 32L80.56 33.44L82 34L80.56 34.56L80 36L79.44 34.56L78 34L79.44 33.44Z\" fill=\"#ffc94a\"/><path d=\"M20 116L20.56 117.44L22 118L20.56 118.56L20 120L19.44 118.56L18 118L19.44 117.44Z\" fill=\"#ffc94a\"/><rect x=\"6.5\" y=\"6.5\" width=\"87\" height=\"139\" rx=\"6\" fill=\"none\" stroke=\"#ffc94a\" stroke-width=\".9\" opacity=\".55\"/><path d=\"M12 22 Q12 12 22 12\" stroke=\"#ffc94a\" stroke-width=\"1.1\" fill=\"none\" opacity=\".8\"/><circle cx=\"12.5\" cy=\"12.5\" r=\"1.4\" fill=\"#ffc94a\"/><g transform=\"rotate(180 50 76)\"><path d=\"M12 22 Q12 12 22 12\" stroke=\"#ffc94a\" stroke-width=\"1.1\" fill=\"none\" opacity=\".8\"/><circle cx=\"12.5\" cy=\"12.5\" r=\"1.4\" fill=\"#ffc94a\"/></g><g transform=\"translate(100 0) scale(-1 1)\"><path d=\"M12 22 Q12 12 22 12\" stroke=\"#ffc94a\" stroke-width=\"1.1\" fill=\"none\" opacity=\".8\"/><circle cx=\"12.5\" cy=\"12.5\" r=\"1.4\" fill=\"#ffc94a\"/></g><g transform=\"translate(0 152) scale(1 -1)\"><path d=\"M12 22 Q12 12 22 12\" stroke=\"#ffc94a\" stroke-width=\"1.1\" fill=\"none\" opacity=\".8\"/><circle cx=\"12.5\" cy=\"12.5\" r=\"1.4\" fill=\"#ffc94a\"/></g><circle cx=\"50\" cy=\"76\" r=\"22\" fill=\"#081a2c\" stroke=\"#ffc94a\" stroke-width=\"1.3\"/><circle cx=\"50\" cy=\"76\" r=\"25.5\" fill=\"none\" stroke=\"#ffc94a\" stroke-width=\".5\" stroke-dasharray=\"1.2 2.2\" opacity=\".8\"/><mask id=\"mnM$U\"><rect width=\"100\" height=\"152\" fill=\"#fff\"/><circle cx=\"56\" cy=\"71\" r=\"11\" fill=\"#000\"/></mask><circle cx=\"50\" cy=\"76\" r=\"12\" fill=\"#ffc94a\" mask=\"url(#mnM$U)\"/><path d=\"M60 63.6L60.67 65.32L62.4 66L60.67 66.67L60 68.4L59.32 66.67L57.6 66L59.32 65.32Z\" fill=\"#fbf3dc\"/>", "sunset": "<defs><linearGradient id=\"ssSky$U\" x1=\"0\" y1=\"0\" x2=\"0\" y2=\"1\"><stop offset=\"0\" stop-color=\"#2a0f3d\"/><stop offset=\".3\" stop-color=\"#7a1f6b\"/><stop offset=\".5\" stop-color=\"#ff6b4a\"/><stop offset=\".5\" stop-color=\"#1d1236\"/><stop offset=\"1\" stop-color=\"#0d0a24\"/></linearGradient><linearGradient id=\"ssSun$U\" x1=\"0\" y1=\"0\" x2=\"0\" y2=\"1\"><stop offset=\"0\" stop-color=\"#ffe27a\"/><stop offset=\"1\" stop-color=\"#ff5f6d\"/></linearGradient><clipPath id=\"ssTop$U\"><rect width=\"100\" height=\"76\"/></clipPath></defs><rect width=\"100\" height=\"152\" fill=\"url(#ssSky$U)\"/><circle cx=\"14\" cy=\"14\" r=\"0.6\" fill=\"#ffe9d6\" opacity=\"0.8\"/><circle cx=\"30\" cy=\"24\" r=\"0.5\" fill=\"#ffe9d6\" opacity=\"0.8\"/><circle cx=\"82\" cy=\"12\" r=\"0.7\" fill=\"#ffe9d6\" opacity=\"0.8\"/><circle cx=\"70\" cy=\"28\" r=\"0.4\" fill=\"#ffe9d6\" opacity=\"0.8\"/><circle cx=\"90\" cy=\"34\" r=\"0.5\" fill=\"#ffe9d6\" opacity=\"0.8\"/><circle cx=\"86\" cy=\"138\" r=\"0.6\" fill=\"#ffe9d6\" opacity=\"0.8\"/><circle cx=\"70\" cy=\"128\" r=\"0.5\" fill=\"#ffe9d6\" opacity=\"0.8\"/><circle cx=\"18\" cy=\"140\" r=\"0.7\" fill=\"#ffe9d6\" opacity=\"0.8\"/><circle cx=\"30\" cy=\"124\" r=\"0.4\" fill=\"#ffe9d6\" opacity=\"0.8\"/><circle cx=\"10\" cy=\"118\" r=\"0.5\" fill=\"#ffe9d6\" opacity=\"0.8\"/><g clip-path=\"url(#ssTop$U)\"><circle cx=\"50\" cy=\"76\" r=\"27\" fill=\"url(#ssSun$U)\"/><rect x=\"20\" y=\"56.0\" width=\"60\" height=\"0.8\" fill=\"#5a1450\"/><rect x=\"20\" y=\"59.6\" width=\"60\" height=\"1.25\" fill=\"#5a1450\"/><rect x=\"20\" y=\"63.2\" width=\"60\" height=\"1.70\" fill=\"#5a1450\"/><rect x=\"20\" y=\"66.8\" width=\"60\" height=\"2.15\" fill=\"#5a1450\"/></g><path d=\"M0 72 L14 67 L26 71 L38 66 L50 70 L62 65 L74 70 L86 67 L100 71 L100 76 L0 76Z\" fill=\"#2a0f3d\"/><rect x=\"0\" y=\"75.5\" width=\"100\" height=\"1\" fill=\"#ffb347\" opacity=\".9\"/><rect x=\"28.0\" y=\"80\" width=\"44\" height=\"1.6\" rx=\".8\" fill=\"#ffb347\" opacity=\"0.75\"/><rect x=\"32.0\" y=\"86\" width=\"36\" height=\"1.6\" rx=\".8\" fill=\"#ffb347\" opacity=\"0.65\"/><rect x=\"35.0\" y=\"92\" width=\"30\" height=\"1.6\" rx=\".8\" fill=\"#ffb347\" opacity=\"0.55\"/><rect x=\"39.0\" y=\"98\" width=\"22\" height=\"1.6\" rx=\".8\" fill=\"#ffb347\" opacity=\"0.44\"/><rect x=\"42.0\" y=\"104\" width=\"16\" height=\"1.6\" rx=\".8\" fill=\"#ffb347\" opacity=\"0.35\"/><rect x=\"45.0\" y=\"110\" width=\"10\" height=\"1.6\" rx=\".8\" fill=\"#ffb347\" opacity=\"0.25\"/><rect x=\"6.5\" y=\"6.5\" width=\"87\" height=\"139\" rx=\"6\" fill=\"none\" stroke=\"#ffe9d6\" stroke-width=\".8\" opacity=\".5\"/><text x=\"50\" y=\"138\" text-anchor=\"middle\" font-family=\"Bricolage Grotesque, sans-serif\" font-weight=\"800\" font-size=\"8\" letter-spacing=\"2\" fill=\"#ffd9a0\" opacity=\".9\">LAST CARD</text><text x=\"50\" y=\"20\" text-anchor=\"middle\" font-family=\"Bricolage Grotesque, sans-serif\" font-weight=\"800\" font-size=\"8\" letter-spacing=\"2\" fill=\"#ffd9a0\" opacity=\".9\" transform=\"rotate(180 50 17.3)\">LAST CARD</text>", "gold": "<defs><radialGradient id=\"gdG$U\" cx=\"50%\" cy=\"50%\" r=\"70%\"><stop offset=\"0\" stop-color=\"#174463\"/><stop offset=\"1\" stop-color=\"#0a1d2c\"/></radialGradient><linearGradient id=\"gdF$U\" x1=\"0\" y1=\"0\" x2=\"1\" y2=\"1\"><stop offset=\"0\" stop-color=\"#fff1b8\"/><stop offset=\".45\" stop-color=\"#ffc94a\"/><stop offset=\"1\" stop-color=\"#b8862a\"/></linearGradient><clipPath id=\"gdC$U\"><rect x=\"7\" y=\"7\" width=\"86\" height=\"138\" rx=\"5\"/></clipPath></defs><rect width=\"100\" height=\"152\" fill=\"url(#gdG$U)\"/><g clip-path=\"url(#gdC$U)\"><line x1=\"50\" y1=\"76\" x2=\"170.0\" y2=\"76.0\" stroke=\"#ffc94a\" stroke-width=\"1.1\" opacity=\"0.5\"/><line x1=\"50\" y1=\"76\" x2=\"168.17\" y2=\"96.83\" stroke=\"#ffc94a\" stroke-width=\"0.45\" opacity=\"0.3\"/><line x1=\"50\" y1=\"76\" x2=\"162.76\" y2=\"117.04\" stroke=\"#ffc94a\" stroke-width=\"1.1\" opacity=\"0.5\"/><line x1=\"50\" y1=\"76\" x2=\"153.92\" y2=\"136.0\" stroke=\"#ffc94a\" stroke-width=\"0.45\" opacity=\"0.3\"/><line x1=\"50\" y1=\"76\" x2=\"141.92\" y2=\"153.13\" stroke=\"#ffc94a\" stroke-width=\"1.1\" opacity=\"0.5\"/><line x1=\"50\" y1=\"76\" x2=\"127.13\" y2=\"167.92\" stroke=\"#ffc94a\" stroke-width=\"0.45\" opacity=\"0.3\"/><line x1=\"50\" y1=\"76\" x2=\"110.00\" y2=\"179.92\" stroke=\"#ffc94a\" stroke-width=\"1.1\" opacity=\"0.5\"/><line x1=\"50\" y1=\"76\" x2=\"91.04\" y2=\"188.76\" stroke=\"#ffc94a\" stroke-width=\"0.45\" opacity=\"0.3\"/><line x1=\"50\" y1=\"76\" x2=\"70.83\" y2=\"194.17\" stroke=\"#ffc94a\" stroke-width=\"1.1\" opacity=\"0.5\"/><line x1=\"50\" y1=\"76\" x2=\"50.00\" y2=\"196.0\" stroke=\"#ffc94a\" stroke-width=\"0.45\" opacity=\"0.3\"/><line x1=\"50\" y1=\"76\" x2=\"29.16\" y2=\"194.17\" stroke=\"#ffc94a\" stroke-width=\"1.1\" opacity=\"0.5\"/><line x1=\"50\" y1=\"76\" x2=\"8.95\" y2=\"188.76\" stroke=\"#ffc94a\" stroke-width=\"0.45\" opacity=\"0.3\"/><line x1=\"50\" y1=\"76\" x2=\"-9.99\" y2=\"179.92\" stroke=\"#ffc94a\" stroke-width=\"1.1\" opacity=\"0.5\"/><line x1=\"50\" y1=\"76\" x2=\"-27.13\" y2=\"167.92\" stroke=\"#ffc94a\" stroke-width=\"0.45\" opacity=\"0.3\"/><line x1=\"50\" y1=\"76\" x2=\"-41.92\" y2=\"153.13\" stroke=\"#ffc94a\" stroke-width=\"1.1\" opacity=\"0.5\"/><line x1=\"50\" y1=\"76\" x2=\"-53.92\" y2=\"136.00\" stroke=\"#ffc94a\" stroke-width=\"0.45\" opacity=\"0.3\"/><line x1=\"50\" y1=\"76\" x2=\"-62.76\" y2=\"117.04\" stroke=\"#ffc94a\" stroke-width=\"1.1\" opacity=\"0.5\"/><line x1=\"50\" y1=\"76\" x2=\"-68.17\" y2=\"96.83\" stroke=\"#ffc94a\" stroke-width=\"0.45\" opacity=\"0.3\"/><line x1=\"50\" y1=\"76\" x2=\"-70.0\" y2=\"76.00\" stroke=\"#ffc94a\" stroke-width=\"1.1\" opacity=\"0.5\"/><line x1=\"50\" y1=\"76\" x2=\"-68.17\" y2=\"55.16\" stroke=\"#ffc94a\" stroke-width=\"0.45\" opacity=\"0.3\"/><line x1=\"50\" y1=\"76\" x2=\"-62.76\" y2=\"34.95\" stroke=\"#ffc94a\" stroke-width=\"1.1\" opacity=\"0.5\"/><line x1=\"50\" y1=\"76\" x2=\"-53.92\" y2=\"15.99\" stroke=\"#ffc94a\" stroke-width=\"0.45\" opacity=\"0.3\"/><line x1=\"50\" y1=\"76\" x2=\"-41.92\" y2=\"-1.13\" stroke=\"#ffc94a\" stroke-width=\"1.1\" opacity=\"0.5\"/><line x1=\"50\" y1=\"76\" x2=\"-27.13\" y2=\"-15.92\" stroke=\"#ffc94a\" stroke-width=\"0.45\" opacity=\"0.3\"/><line x1=\"50\" y1=\"76\" x2=\"-10.00\" y2=\"-27.92\" stroke=\"#ffc94a\" stroke-width=\"1.1\" opacity=\"0.5\"/><line x1=\"50\" y1=\"76\" x2=\"8.95\" y2=\"-36.76\" stroke=\"#ffc94a\" stroke-width=\"0.45\" opacity=\"0.3\"/><line x1=\"50\" y1=\"76\" x2=\"29.16\" y2=\"-42.17\" stroke=\"#ffc94a\" stroke-width=\"1.1\" opacity=\"0.5\"/><line x1=\"50\" y1=\"76\" x2=\"49.99\" y2=\"-44.0\" stroke=\"#ffc94a\" stroke-width=\"0.45\" opacity=\"0.3\"/><line x1=\"50\" y1=\"76\" x2=\"70.83\" y2=\"-42.17\" stroke=\"#ffc94a\" stroke-width=\"1.1\" opacity=\"0.5\"/><line x1=\"50\" y1=\"76\" x2=\"91.04\" y2=\"-36.76\" stroke=\"#ffc94a\" stroke-width=\"0.45\" opacity=\"0.3\"/><line x1=\"50\" y1=\"76\" x2=\"109.99\" y2=\"-27.92\" stroke=\"#ffc94a\" stroke-width=\"1.1\" opacity=\"0.5\"/><line x1=\"50\" y1=\"76\" x2=\"127.13\" y2=\"-15.92\" stroke=\"#ffc94a\" stroke-width=\"0.45\" opacity=\"0.3\"/><line x1=\"50\" y1=\"76\" x2=\"141.92\" y2=\"-1.13\" stroke=\"#ffc94a\" stroke-width=\"1.1\" opacity=\"0.5\"/><line x1=\"50\" y1=\"76\" x2=\"153.92\" y2=\"16.00\" stroke=\"#ffc94a\" stroke-width=\"0.45\" opacity=\"0.3\"/><line x1=\"50\" y1=\"76\" x2=\"162.76\" y2=\"34.95\" stroke=\"#ffc94a\" stroke-width=\"1.1\" opacity=\"0.5\"/><line x1=\"50\" y1=\"76\" x2=\"168.17\" y2=\"55.16\" stroke=\"#ffc94a\" stroke-width=\"0.45\" opacity=\"0.3\"/></g><path d=\"M7 13 A 6 6 0 0 0 13 7\" stroke=\"#ffc94a\" stroke-width=\".9\" fill=\"none\" opacity=\"0.7\"/><path d=\"M7 17 A 10 10 0 0 0 17 7\" stroke=\"#ffc94a\" stroke-width=\".9\" fill=\"none\" opacity=\"0.56\"/><path d=\"M7 21 A 14 14 0 0 0 21 7\" stroke=\"#ffc94a\" stroke-width=\".9\" fill=\"none\" opacity=\"0.43\"/><path d=\"M7 25 A 18 18 0 0 0 25 7\" stroke=\"#ffc94a\" stroke-width=\".9\" fill=\"none\" opacity=\"0.30\"/><path d=\"M7 7 L7 25 A18 18 0 0 0 25 7Z\" fill=\"#ffc94a\" opacity=\".12\"/><g transform=\"rotate(180 50 76)\"><path d=\"M7 13 A 6 6 0 0 0 13 7\" stroke=\"#ffc94a\" stroke-width=\".9\" fill=\"none\" opacity=\"0.7\"/><path d=\"M7 17 A 10 10 0 0 0 17 7\" stroke=\"#ffc94a\" stroke-width=\".9\" fill=\"none\" opacity=\"0.56\"/><path d=\"M7 21 A 14 14 0 0 0 21 7\" stroke=\"#ffc94a\" stroke-width=\".9\" fill=\"none\" opacity=\"0.43\"/><path d=\"M7 25 A 18 18 0 0 0 25 7\" stroke=\"#ffc94a\" stroke-width=\".9\" fill=\"none\" opacity=\"0.30\"/><path d=\"M7 7 L7 25 A18 18 0 0 0 25 7Z\" fill=\"#ffc94a\" opacity=\".12\"/></g><g transform=\"translate(100 0) scale(-1 1)\"><path d=\"M7 13 A 6 6 0 0 0 13 7\" stroke=\"#ffc94a\" stroke-width=\".9\" fill=\"none\" opacity=\"0.7\"/><path d=\"M7 17 A 10 10 0 0 0 17 7\" stroke=\"#ffc94a\" stroke-width=\".9\" fill=\"none\" opacity=\"0.56\"/><path d=\"M7 21 A 14 14 0 0 0 21 7\" stroke=\"#ffc94a\" stroke-width=\".9\" fill=\"none\" opacity=\"0.43\"/><path d=\"M7 25 A 18 18 0 0 0 25 7\" stroke=\"#ffc94a\" stroke-width=\".9\" fill=\"none\" opacity=\"0.30\"/><path d=\"M7 7 L7 25 A18 18 0 0 0 25 7Z\" fill=\"#ffc94a\" opacity=\".12\"/></g><g transform=\"translate(0 152) scale(1 -1)\"><path d=\"M7 13 A 6 6 0 0 0 13 7\" stroke=\"#ffc94a\" stroke-width=\".9\" fill=\"none\" opacity=\"0.7\"/><path d=\"M7 17 A 10 10 0 0 0 17 7\" stroke=\"#ffc94a\" stroke-width=\".9\" fill=\"none\" opacity=\"0.56\"/><path d=\"M7 21 A 14 14 0 0 0 21 7\" stroke=\"#ffc94a\" stroke-width=\".9\" fill=\"none\" opacity=\"0.43\"/><path d=\"M7 25 A 18 18 0 0 0 25 7\" stroke=\"#ffc94a\" stroke-width=\".9\" fill=\"none\" opacity=\"0.30\"/><path d=\"M7 7 L7 25 A18 18 0 0 0 25 7Z\" fill=\"#ffc94a\" opacity=\".12\"/></g><rect x=\"4.5\" y=\"4.5\" width=\"91\" height=\"143\" rx=\"7\" fill=\"none\" stroke=\"url(#gdF$U)\" stroke-width=\"1.6\"/><rect x=\"7.5\" y=\"7.5\" width=\"85\" height=\"137\" rx=\"5\" fill=\"none\" stroke=\"#ffc94a\" stroke-width=\".6\" opacity=\".8\"/><path d=\"M50 46 L76 76 L50 106 L24 76Z\" fill=\"#0a1d2c\" stroke=\"url(#gdF$U)\" stroke-width=\"2\"/><path d=\"M50 52 L70 76 L50 100 L30 76Z\" fill=\"none\" stroke=\"#ffc94a\" stroke-width=\".6\"/><text x=\"50\" y=\"82.5\" text-anchor=\"middle\" font-family=\"Bricolage Grotesque, sans-serif\" font-weight=\"800\" font-size=\"17\" fill=\"url(#gdF$U)\">LC</text>", "holo": "<defs><linearGradient id=\"hoG$U\" x1=\"0\" y1=\"0\" x2=\"1\" y2=\"1\"><stop offset=\"0\" stop-color=\"#8f6bff\"/><stop offset=\".25\" stop-color=\"#4fc3f7\"/><stop offset=\".45\" stop-color=\"#7ef0d4\"/><stop offset=\".65\" stop-color=\"#ffe17a\"/><stop offset=\".85\" stop-color=\"#ff8ad8\"/><stop offset=\"1\" stop-color=\"#8f6bff\"/></linearGradient><radialGradient id=\"hoR$U\" cx=\"50%\" cy=\"50%\" r=\"60%\"><stop offset=\"0\" stop-color=\"#fff\" stop-opacity=\".55\"/><stop offset=\"1\" stop-color=\"#fff\" stop-opacity=\"0\"/></radialGradient></defs><rect width=\"100\" height=\"152\" fill=\"url(#hoG$U)\"/><rect x=\"-60\" y=\"-20\" width=\"5\" height=\"200\" fill=\"#fff\" opacity=\"0.1\" transform=\"rotate(28 50 76)\"/><rect x=\"-46\" y=\"-20\" width=\"5\" height=\"200\" fill=\"#fff\" opacity=\"0.16\" transform=\"rotate(28 50 76)\"/><rect x=\"-32\" y=\"-20\" width=\"5\" height=\"200\" fill=\"#fff\" opacity=\"0.22\" transform=\"rotate(28 50 76)\"/><rect x=\"-18\" y=\"-20\" width=\"5\" height=\"200\" fill=\"#fff\" opacity=\"0.1\" transform=\"rotate(28 50 76)\"/><rect x=\"-4\" y=\"-20\" width=\"5\" height=\"200\" fill=\"#fff\" opacity=\"0.16\" transform=\"rotate(28 50 76)\"/><rect x=\"10\" y=\"-20\" width=\"5\" height=\"200\" fill=\"#fff\" opacity=\"0.22\" transform=\"rotate(28 50 76)\"/><rect x=\"24\" y=\"-20\" width=\"5\" height=\"200\" fill=\"#fff\" opacity=\"0.1\" transform=\"rotate(28 50 76)\"/><rect x=\"38\" y=\"-20\" width=\"5\" height=\"200\" fill=\"#fff\" opacity=\"0.16\" transform=\"rotate(28 50 76)\"/><rect x=\"52\" y=\"-20\" width=\"5\" height=\"200\" fill=\"#fff\" opacity=\"0.22\" transform=\"rotate(28 50 76)\"/><rect x=\"66\" y=\"-20\" width=\"5\" height=\"200\" fill=\"#fff\" opacity=\"0.1\" transform=\"rotate(28 50 76)\"/><rect x=\"80\" y=\"-20\" width=\"5\" height=\"200\" fill=\"#fff\" opacity=\"0.16\" transform=\"rotate(28 50 76)\"/><rect x=\"94\" y=\"-20\" width=\"5\" height=\"200\" fill=\"#fff\" opacity=\"0.22\" transform=\"rotate(28 50 76)\"/><rect x=\"108\" y=\"-20\" width=\"5\" height=\"200\" fill=\"#fff\" opacity=\"0.1\" transform=\"rotate(28 50 76)\"/><rect x=\"122\" y=\"-20\" width=\"5\" height=\"200\" fill=\"#fff\" opacity=\"0.16\" transform=\"rotate(28 50 76)\"/><rect x=\"136\" y=\"-20\" width=\"5\" height=\"200\" fill=\"#fff\" opacity=\"0.22\" transform=\"rotate(28 50 76)\"/><rect x=\"150\" y=\"-20\" width=\"5\" height=\"200\" fill=\"#fff\" opacity=\"0.1\" transform=\"rotate(28 50 76)\"/><rect width=\"100\" height=\"152\" fill=\"url(#hoR$U)\"/><rect x=\"6.5\" y=\"6.5\" width=\"87\" height=\"139\" rx=\"6\" fill=\"none\" stroke=\"#fff\" stroke-width=\"1\" opacity=\".85\"/><polygon points=\"50.00,52.00 53.44,67.69 66.97,59.03 58.31,72.56 74.00,76.00 58.31,79.44 66.97,92.97 53.44,84.31 50.00,100.00 46.56,84.31 33.03,92.97 41.69,79.44 26.00,76.00 41.69,72.56 33.03,59.03 46.56,67.69\" fill=\"#fff\" opacity=\".92\"/><polygon points=\"50.00,52.00 53.44,67.69 66.97,59.03 58.31,72.56 74.00,76.00 58.31,79.44 66.97,92.97 53.44,84.31 50.00,100.00 46.56,84.31 33.03,92.97 41.69,79.44 26.00,76.00 41.69,72.56 33.03,59.03 46.56,67.69\" fill=\"none\" stroke=\"#5b3fd6\" stroke-width=\".8\" opacity=\".6\" transform=\"translate(0 0)\"/><text x=\"50\" y=\"80.5\" text-anchor=\"middle\" font-family=\"Bricolage Grotesque, sans-serif\" font-weight=\"800\" font-size=\"11\" fill=\"#3b2aa8\">LC</text><path d=\"M22 22L23.12 24.88L26 26L23.12 27.12L22 30L20.88 27.12L18 26L20.88 24.88Z\" fill=\"#fff\"/><path d=\"M78 122L79.12 124.88L82 126L79.12 127.12L78 130L76.88 127.12L74 126L76.88 124.88Z\" fill=\"#fff\"/><path d=\"M80 27.6L80.67 29.32L82.4 30L80.67 30.67L80 32.4L79.32 30.67L77.6 30L79.32 29.32Z\" fill=\"#fff\"/><path d=\"M20 119.6L20.67 121.32L22.4 122L20.67 122.67L20 124.4L19.32 122.67L17.6 122L19.32 121.32Z\" fill=\"#fff\"/><path d=\"M30 98.2L30.50 99.49L31.8 100L30.50 100.50L30 101.8L29.49 100.50L28.2 100L29.49 99.49Z\" fill=\"#fff\"/><path d=\"M70 50.2L70.50 51.49L71.8 52L70.50 52.50L70 53.8L69.49 52.50L68.2 52L69.49 51.49Z\" fill=\"#fff\"/>"};
let backUid = 0;
function backSVG(kind) { const a = BACK_ART[kind]; if (!a) return ''; const u = 'k' + (++backUid); return `<svg viewBox="0 0 100 152" preserveAspectRatio="none" aria-hidden="true">${a.replace(/\$U/g, u)}</svg>`; }
const BACK_NAMES = { classic: 'Classic', midnight: 'Midnight', sunset: 'Sunset', gold: 'Gold', holo: 'Holo' };
const LEVELS = [
  { n: 1, id: 'dealer', name: 'Dealer', back: 'midnight', bg: '#d39a62' }, { n: 3, id: 'boss', name: 'Table Boss', back: 'sunset', bg: '#cfd9e2' },
  { n: 10, id: 'legend', name: 'Legend', back: 'gold', bg: '#ffc94a' }, { n: 50, id: 'fame', name: 'Hall of Fame', back: 'holo', bg: 'linear-gradient(135deg,#b69cff,#6ee7f2 50%,#ffc94a)' },
];
const LV = Object.fromEntries(LEVELS.map((x) => [x.id, x]));
const STAR_SVG = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2.5l2.9 6 6.6.9-4.8 4.6 1.2 6.5L12 17.4l-5.9 3.1 1.2-6.5L2.5 9.4l6.6-.9z"/></svg>';
function badgeHTML(lvl, cls, off) { const l = LV[lvl]; if (!l) return ''; return `<span class="bdg ${cls || ''} ${off ? 'off' : ''}" style="background:${off ? '' : l.bg}" role="img" aria-label="${l.name} badge">${STAR_SVG}</span>`; }
function miniBack(kind, w) { return `<span class="mback" style="--w:${w}px">${kind === 'classic' ? backHTML(w) : backHTML(w, '', kind)}</span>`; }
// powers from card backs (see engine.js): one use per round, on your own turn; Shield only when cards stack on you
const BOLT = '<svg class="bolt" width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M13.5 2 4 14h7l-1.5 8L20 10h-7z"/></svg>';
const POWER_INFO = {
  swap: { name: 'Swap', back: 'midnight', lvl: 'dealer', line: 'Trade one card in your hand for a fresh one from the deck.' },
  shield: { name: 'Shield', back: 'sunset', lvl: 'boss', line: 'Cards stacked on you? Block them. You take none.' },
  wild: { name: 'Wild', back: 'gold', lvl: 'legend', line: 'Add a Wild card to your hand.' },
  double: { name: 'Double', back: 'holo', lvl: 'fame', line: 'Use two powers each game instead of one.' },
};
const POWERS_BY_LVL = { dealer: ['swap'], boss: ['swap', 'shield'], legend: ['swap', 'shield', 'wild'], fame: ['swap', 'shield', 'wild'] };
let swapMode = false, swapSlot = null; // swapSlot: where the card you gave up sat, so the new one lands there
function powerState() {
  if (!G || G.status !== 'playing' || G.admin || !G.powers || !G.powers.me || (G.settings && G.settings.powers === false)) return null;
  const p = G.powers.me, myTurn = G.order[G.turn] === G.me;
  const can = (k) => myTurn && p.left > 0 && p.have.includes(k) && (k === 'shield' ? G.pending > 0 : !(G.pending > 0) && !G.drew);
  return { p, myTurn, usable: p.have.filter(can) };
}
// the newest move, if it was someone using a power: { u, k }
function lastPower() {
  const lg = (G && G.log || []).slice(-1)[0];
  const m = lg && lg.kind === 'power' && /^\{\{([^}]+)\}\} used (\w+)/.exec(lg.msg);
  return m ? { u: m[1], k: m[2] } : null;
}
let pwBusy = false;
async function usePower(k) {
  if (pwBusy) return; // a double tap must not spend two uses (Hall of Fame has two)
  if (k === 'swap') { swapMode = true; render(); return; }
  pwBusy = true;
  const r = await send('power', { kind: k }, true);
  pwBusy = false;
  if (!r.ok) toast(r.error || 'Couldn’t use that power.');
}
function openPowerPick(usable) {
  closeSheets();
  const p = G.powers.me, card = $('#backSheetCard');
  card.innerHTML = `<span class="grab" aria-hidden="true"></span>
    <div><h2 id="bkT">Use a power</h2><p class="note" style="margin:4px 0 0">You can use <b style="color:var(--ink)">${p.left} more</b> this game.</p></div>
    ${p.have.map((k) => { const i = POWER_INFO[k], ok = usable.includes(k); return `<button type="button" class="pickrow ${ok ? '' : 'off'}" data-pw="${k}" ${ok ? '' : 'aria-disabled="true"'}>${miniBack(i.back, 30)}<span class="t"><b>${BOLT}${i.name}</b><span>${k === 'shield' && !ok ? 'Shows up when cards are stacked on you' : i.line}</span></span></button>`; }).join('')}
    <button class="linkbtn" data-close="backSheet" style="min-height:44px;color:var(--soft);align-self:center">Not now</button>`;
  card.querySelectorAll('[data-pw]').forEach((b) => { b.onclick = () => { if (!usable.includes(b.dataset.pw)) return; $('#backSheet').hidden = true; usePower(b.dataset.pw); }; });
  $('#backSheet').hidden = false;
}
// first time you have a power on your turn: a tip over the turn bar, pointing at the button
let pwTipAt = 0;
function powerTip() {
  const ps = powerState();
  if (pwTipAt && G && G.turnAt === pwTipAt && ps && ps.myTurn) { placeCoach(); return true; }
  if (pwTipAt) { pwTipAt = 0; hideCoach(); }
  if (!ps || !ps.myTurn || !ps.usable.length || load('lc-pw-tip') || isWide()) return false;
  const i = POWER_INFO[ps.usable[0]]; store('lc-pw-tip', '1'); pwTipAt = G.turnAt;
  $('#coachText').innerHTML = `<b>⚡ You have ${esc(i.name)}</b> ${esc(i.line)} Once this game.`;
  $('#coach').hidden = false; $('#coach').classList.add('to-right'); $('#coach').classList.remove('no-arrow'); placeCoach();
  return true;
}
const lvlOf = (u) => { const p = G && (G.players || []).find((x) => x.id === u); return p && p.lvl; };

/* ---------- server calls ---------- */
// calls made while the connection is still coming up wait for it (up to 12 s) instead of failing at once
let connReady = false; const readyWaiters = [];
function whenReady(ms) {
  if (socket.connected && connReady) return Promise.resolve(true);
  if (!socket.once) return Promise.resolve(false);
  return new Promise((r) => { const f = () => { clearTimeout(t); r(true); }; const t = setTimeout(() => { const i = readyWaiters.indexOf(f); if (i >= 0) readyWaiters.splice(i, 1); r(false); }, ms); readyWaiters.push(f); });
}
function send(ev, data, quiet, ms) {
  if (practice && curCode === PRACTICE && !/^(hello|version)$/.test(ev)) return Promise.resolve(practiceAct(ev, data || {})); // the connection itself still talks to the server
  // watching as admin is look-only: nothing that would touch the table leaves this phone
  if (adminWatching && !/^(admin|hello|vapid|pushSub|leaderboard|login|logout|checkName)/.test(ev)) return Promise.resolve({ ok: false });
  return new Promise(async (res) => {
    if (!(socket.connected && (connReady || ev === 'hello')) && (ev === 'hello' || !(await whenReady(12000)))) { if (!quiet) toast('Not connected yet. Hang on a second.'); return res({ ok: false, error: 'Not connected yet. Hang on a second.', net: true }); }
    const tk = netWait(1);
    socket.timeout(ms || 15000).emit(ev, data || {}, (err, r) => {
      netWait(-1, tk);
      if (err) { if (!quiet) toast('The server didn’t answer. Try again.'); return res({ ok: false, error: 'The server didn’t answer. Try again.', net: true }); }
      if (r && !r.ok && r.error && !quiet) toast(r.error);
      res(r || { ok: false });
    });
  });
}

// A button that waits keeps its size and colour; a spinner and what it's doing replace the label.
// After 7 s it says "Still trying…". If the server can't be reached it says "Try again" and works again.
async function withBusy(btn, verb, fn) {
  if (!btn) return fn();
  if (btn.dataset.busy) return new Promise(() => {}); // a second tap while waiting does nothing
  const html = btn.innerHTML, w = btn.offsetWidth;
  btn.dataset.busy = '1'; btn.classList.add('is-busy'); btn.classList.remove('is-failed'); btn.setAttribute('aria-busy', 'true');
  if (w) btn.style.minWidth = w + 'px';
  btn.innerHTML = `<i class="spin" aria-hidden="true"></i><span>${esc(verb)}</span>`;
  const slow = setTimeout(() => { const sp = btn.querySelector('span'); if (sp && btn.dataset.busy) sp.textContent = 'Still trying…'; }, 7000);
  let r;
  try { r = await fn(); } finally { clearTimeout(slow); delete btn.dataset.busy; btn.classList.remove('is-busy'); btn.removeAttribute('aria-busy'); }
  if (!btn.isConnected) return r;
  const restore = () => { btn.classList.remove('is-failed'); btn.innerHTML = html; btn.style.minWidth = ''; };
  if (r && r.ok === false && r.net) {
    btn.classList.add('is-failed');
    btn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/></svg><span>Try again</span>';
    setTimeout(() => { if (btn.classList.contains('is-failed') && !btn.dataset.busy) restore(); }, 3500);
  } else restore();
  return r;
}

/* ---------- screens + routing ---------- */
const SHEETS = ['frSheet', 'backSheet', 'signin', 'picker', 'menu', 'rules', 'howto', 'practice', 'iosInstall', 'leaveSheet', 'joinSheet', 'startSheet', 'inviteSheet', 'keepSheet', 'admThread'];
function closeSheets(except) { for (const id of SHEETS) if (id !== except) $('#' + id).hidden = true; $('#reactPop').hidden = true; }
function show(v) {
  if (v === 'game') welcomeName = '';
  if (v !== 'game' && practice) endPractice();
  if (v !== 'game' && adminWatching) adminLeave();
  if (v !== 'game' && idleTimer) { clearInterval(idleTimer); idleTimer = null; $('#idleWarn').hidden = true; }
  if (v !== 'admin') clearTimeout(admTimer);
  view = v;
  document.body.classList.toggle('in-game', v === 'game');
  for (const id of ['home', 'invite', 'board', 'game', 'admin', 'feedback']) $('#' + id).hidden = id !== v;
  const tabs = (v === 'home' && !!me) || v === 'board';
  $('#tabbar').hidden = !tabs; document.body.classList.toggle('has-tabs', tabs);
  if (v === 'board') paintTabs('rank');
  if (v !== 'game') { closeSheets('signin'); $('#chat').classList.remove('open'); }
  window.scrollTo(0, 0);
}
function setHash(h) { const want = h ? '#' + h : ''; if (location.hash !== want || location.pathname !== '/') history.replaceState(null, '', '/' + want); }
function pathSlug() { const m = /^\/t\/([^/]{1,60})\/?$/.exec(location.pathname); return m ? m[1] : null; }
function hashCode() { const m = /^#([A-Za-z]{4})$/.exec(location.hash || ''); return m ? m[1].toUpperCase() : null; }
function route() {
  if (!ready) return;
  const code = hashCode(), slug = pathSlug();
  if (slug && !code) openHome(slug);
  else if (code) openTable(code);
  else if (location.hash === '#leaderboard') showBoard(view === 'game' ? 'game' : 'home');
  else if (location.hash === '#admin' && me && me.admin) showAdmin();
  else if (location.hash === '#feedback' && me) showFeedback('home');
  else if (location.hash === '#you') showHome('you');
  else if (location.hash === '#friends' && me) showHome('friends');
  else showHome();
}
window.addEventListener('hashchange', route);
document.addEventListener('click', (e) => {
  const c = e.target.closest('[data-close]'); if (c) { $('#' + c.dataset.close).hidden = true; if (c.dataset.close === 'picker') pendingWild = null; }
  const h = e.target.closest('[data-howto]'); if (h) { e.preventDefault(); closeSheets(); $('#howto').hidden = false; }
  for (const id of SHEETS) if (e.target.id === id) $('#' + id).hidden = true; // tap outside a sheet closes it
  if (!e.target.closest('#reactPop,#reactBtn')) $('#reactPop').hidden = true;
});

/* ---------- sign-in ----------
   One flow for everyone: type your name, and the app works out whether you're new or back.
   (The old "I'm new / I've played before" choice made people pick wrong and create a second name.)
   Names used on this phone show as one-tap buttons, and claiming a new name on a phone that
   already played as someone else asks once whether that's you. */
let authStep = 'name', authName = '', authInfo = null, guardOk = false, checkTimer = null, emailTimer = null, checkSeq = 0, emailOn = false, playFirst = false, authEmail = '', typoSeen = '';
// common slips in the part after @, fixed with one tap before any code goes out
const DOMAIN_FIX = { 'gmial.com': 'gmail.com', 'gmai.com': 'gmail.com', 'gmal.com': 'gmail.com', 'gamil.com': 'gmail.com', 'gnail.com': 'gmail.com', 'gmail.co': 'gmail.com', 'gmail.con': 'gmail.com', 'gmaill.com': 'gmail.com', 'gmail.cm': 'gmail.com', 'gmali.com': 'gmail.com',
  'hotmial.com': 'hotmail.com', 'hotmal.com': 'hotmail.com', 'hotmail.co': 'hotmail.com', 'hotmail.con': 'hotmail.com', 'yaho.com': 'yahoo.com', 'yahooo.com': 'yahoo.com', 'yahoo.con': 'yahoo.com', 'yhoo.com': 'yahoo.com',
  'outlok.com': 'outlook.com', 'outloo.com': 'outlook.com', 'outlook.co': 'outlook.com', 'iclod.com': 'icloud.com', 'icoud.com': 'icloud.com', 'icloud.co': 'icloud.com', 'rediffmial.com': 'rediffmail.com', 'redifmail.com': 'rediffmail.com' };
function emailTypo(v) { const m = /^([^@\s]+)@([^@\s]+)$/.exec(String(v || '').trim().toLowerCase()); return m && DOMAIN_FIX[m[2]] ? m[1] + '@' + DOMAIN_FIX[m[2]] : null; }
const looksEmail = (v) => /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/i.test(String(v || '').trim());
// who brought this player: whoever shared the link (?by=) and the table's host, remembered for 14 days
const REF_BY = (() => { try { return new URLSearchParams(location.search).get('by'); } catch (e) { return null; } })();
/* ---------- attribution: where this visit came from ----------
   The link's UTM tags and the referring site. The first visit on this device is kept once and never overwritten;
   the latest tagged visit replaces the last one. Both go to the server with hello, which records them. */
const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'];
const LANDING = (() => {
  const out = {};
  try { const q = new URLSearchParams(location.search); for (const k of UTM_KEYS) { const v = q.get(k); if (v) out[k] = v.slice(0, 60); } } catch (e) {}
  try { const r = document.referrer ? new URL(document.referrer) : null; if (r && r.host !== location.host) out.referrer = r.host.slice(0, 60); } catch (e) {}
  out.path = location.pathname.indexOf('/t/') === 0 ? 'personal' : /^#[A-Za-z]{4}$/.test(location.hash) ? 'table' : location.pathname === '/' ? 'home' : 'other';
  return out;
})();
(() => {
  const tagged = UTM_KEYS.some((k) => LANDING[k]), now = Date.now(), { path, ...touch } = LANDING;
  if (!load('lc-attr-first')) store('lc-attr-first', JSON.stringify({ ...touch, at: now }));
  if (tagged) store('lc-attr-last', JSON.stringify({ ...touch, at: now }));
})();
const jsonOf = (k) => { try { return JSON.parse(load(k) || 'null'); } catch (e) { return null; } };
let landingSent = false;
// what the server needs from this page load: sent with every hello, the landing itself only once
function visitInfo() {
  const nav = performance.getEntriesByType ? performance.getEntriesByType('navigation')[0] : null;
  const landing = landingSent ? null : { ...LANDING, reload: !!(nav && nav.type === 'reload'), newDevice: !HAD_TOKEN };
  landingSent = true;
  return { attr: { first: jsonOf('lc-attr-first'), last: jsonOf('lc-attr-last') }, landing, recovery: jsonOf('lc-recovery') };
}
// a link to hand out, tagged with how it was shared and who shared it (the screen shows it without the tags)
function tagLink(link, source) {
  try {
    const u = new URL(link);
    if (me && !u.searchParams.get('by')) u.searchParams.set('by', me.name);
    u.searchParams.set('utm_source', source); u.searchParams.set('utm_medium', 'invite');
    u.searchParams.set('utm_campaign', u.pathname.indexOf('/t/') === 0 ? 'personal_link' : 'table_invite');
    return u.toString();
  } catch (e) { return link; }
}
const linkType = (link) => (/\/t\//.test(link) ? 'personal' : 'table');
// a share button was used: the server counts it (invite_shared, and invite_created the first time)
function shared(method, from, link) { try { socket.emit('shared', { method, from, link: linkType(link || '') }); } catch (e) {} }
// opening a link: a reload of this page, or a link this phone has opened before, isn't a fresh invitation
let firstOpen = true;
function openMeta(id) {
  let seen = jsonOf('lc-opened'); if (!Array.isArray(seen)) seen = [];
  const before = seen.includes(id);
  store('lc-opened', JSON.stringify([id, ...seen.filter((x) => x !== id)].slice(0, 30)));
  const nav = performance.getEntriesByType ? performance.getEntriesByType('navigation')[0] : null;
  const reload = firstOpen && !!(nav && nav.type === 'reload'); firstOpen = false;
  return { reload, before, by: REF_BY ? REF_BY.slice(0, 30) : null };
}
function refInfo() { let x = null; try { x = JSON.parse(load('lc-ref') || 'null'); } catch (e) {} return x && Date.now() - (x.at || 0) < 14 * 864e5 ? { by: x.by || null, host: x.host || null } : null; }
function noteRef(host) { if (me) return; const old = refInfo() || {}; store('lc-ref', JSON.stringify({ by: REF_BY || old.by || null, host: host || old.host || null, at: Date.now() })); }
if (REF_BY) noteRef(null);
const CHEV = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>';
function knownNames() {
  let k = []; try { k = JSON.parse(load('lc-known') || '[]'); } catch (e) {}
  if (!Array.isArray(k)) k = [];
  const nick = load('lc-nick'); if (nick && !k.some((x) => x.name.toLowerCase() === nick.toLowerCase())) k.push({ name: nick, at: 0 });
  return k.filter((x) => x && typeof x.name === 'string').slice(0, 4);
}
function rememberName(name) {
  const k = knownNames().filter((x) => x.name.toLowerCase() !== name.toLowerCase());
  k.unshift({ name, at: Date.now() }); store('lc-known', JSON.stringify(k.slice(0, 4)));
}
function daysAgo(t) {
  if (!t) return '';
  const d = Math.floor((Date.now() - t) / 86400000);
  return d <= 0 ? 'today' : d === 1 ? 'yesterday' : d < 14 ? `${d} days ago` : new Date(t).toLocaleDateString([], { day: 'numeric', month: 'short' });
}
function resetAuth() { authStep = 'name'; authName = ''; authInfo = null; guardOk = false; authEmail = ''; typoSeen = ''; }
function renderAuth() {
  const go = $('#siGo'), body = $('#siBody'); go.hidden = false; go.disabled = false; $('#siErr').textContent = '';
  $('#haPractice').hidden = authStep !== 'name'; $('#haNote').hidden = authStep !== 'name' || !emailOn || playFirst;
  const nm = esc(authName), key = authName.toLowerCase();
  const alt = $('#siAfter'); if (alt) alt.innerHTML = '';
  if (authStep === 'name' && emailOn && !playFirst) {
    const known = knownNames(), inv = view === 'invite';
    body.innerHTML = `${known.length ? `<section class="known" aria-labelledby="knT"><h3 class="known-h" id="knT">Played on this phone</h3>${known.map((k) => `<button type="button" class="known-btn" data-known="${esc(k.name)}">${avatarFor(k.name.toLowerCase(), k.name)}<span class="t"><b>Continue as ${esc(k.name)}</b>${k.at ? `<span>Last here ${daysAgo(k.at)}</span>` : ''}</span>${CHEV}</button>`).join('')}</section><div class="or-line" aria-hidden="true"><span>or someone new</span></div>` : ''}
      <label class="fld" for="siName">Pick a username
        <input id="siName" class="inp" maxlength="18" placeholder="sam_k" autocomplete="username" autocapitalize="none" spellcheck="false" enterkeyhint="next" aria-describedby="siHint" value="${nm}">
      </label>
      <p class="hint" id="siHint" role="status">3+ letters or numbers, no spaces.</p>
      <div id="siFix"></div>
      <label class="fld" for="siEmail">Your email
        <input id="siEmail" class="inp" type="email" inputmode="email" maxlength="254" placeholder="you@example.com" autocomplete="email" autocapitalize="none" spellcheck="false" enterkeyhint="go" aria-describedby="siEHint" value="${esc(authEmail)}">
      </label>
      <p class="hint" id="siEHint" role="status">We email you a code to sign in on any phone. No password, no spam.</p>
      <div id="siEFix"></div>`;
    go.textContent = authJoinLabel && !me && inv ? authJoinLabel : 'Continue';
    if (alt) alt.innerHTML = `${inv ? '<p class="note" style="margin:0 0 4px;text-align:center">We email you a 6-digit code. Type it in and you’re at the table.</p>' : ''}<p class="si-alt">Played before? <button type="button" class="linkbtn" id="siSignIn">Sign in</button></p>`;
    if (authName) liveCheck();
    if (authEmail) checkEmailField();
  } else if (authStep === 'name' || authStep === 'signin') {
    const known = knownNames();
    body.innerHTML = `${known.length ? `<section class="known" aria-labelledby="knT"><h3 class="known-h" id="knT">Played on this phone</h3>${known.map((k) => `<button type="button" class="known-btn" data-known="${esc(k.name)}">${avatarFor(k.name.toLowerCase(), k.name)}<span class="t"><b>Continue as ${esc(k.name)}</b>${k.at ? `<span>Last here ${daysAgo(k.at)}</span>` : ''}</span>${CHEV}</button>`).join('')}</section><div class="or-line" aria-hidden="true"><span>or someone else</span></div>` : ''}
      <label class="fld" for="siName">${authStep === 'signin' ? 'Your username or email' : !me && view === 'invite' ? 'Pick a username to join' : !me && view === 'home' ? 'Pick a username' : emailOn ? 'Your username, or email' : 'Your username'}
        <input id="siName" class="inp" maxlength="${emailOn ? 254 : 18}" placeholder="${emailOn ? 'sam_k or you@email.com' : 'sam_k'}" autocomplete="username" autocapitalize="none" spellcheck="false" enterkeyhint="next" aria-describedby="siHint" value="${nm}">
      </label>
      <p class="hint" id="siHint" role="status">${authStep === 'signin' ? 'We’ll email a code to the address on your account.' : 'New here? Pick a username: 3+ letters or numbers, no spaces.'}</p>${authStep === 'name' && playFirst ? '<p class="note pf-note">No email needed to play. Add it after the game to keep your name and wins.</p>' : ''}
      <div id="siFix"></div>`;
    go.textContent = authStep === 'signin' ? 'Continue' : authJoinLabel && !me && view === 'invite' ? authJoinLabel : 'Continue';
    if (authStep === 'signin' && alt) alt.innerHTML = '<p class="si-alt">New here? <button type="button" class="linkbtn" id="siSignUp">Pick a username</button></p>';
    if (authStep === 'name' && playFirst && alt) alt.innerHTML = '<p class="si-alt">Played before? <button type="button" class="linkbtn" id="siSignIn">Sign in</button></p>';
    if (authName) liveCheck();
  } else if (authStep === 'emailAsk') {
    const i = authInfo || {};
    const stats = [i.wins ? `${i.wins} win${i.wins === 1 ? '' : 's'}` : '', i.last ? `last played ${daysAgo(i.last)}` : ''].filter(Boolean).join(' · ');
    body.innerHTML = `<div class="who-big">${avatarFor(key, authName, { size: 'lg' })}<div><h3>Welcome back, ${nm}</h3>${stats ? `<p>${esc(stats)}</p>` : ''}</div></div>
      <p style="margin:0;font-size:16px;line-height:1.45;color:var(--soft)">We’ll email a 6-digit code to <b style="color:var(--ink)">${esc(i.emailHint || 'your email')}</b>.</p>
      <div class="auth-links"><button type="button" class="linkbtn muted" id="siOther">Not ${nm}? Use a different name</button></div>`;
    go.textContent = 'Email me a code';
  } else if (authStep === 'code') {
    const i = authInfo || {};
    body.innerHTML = `<div><h3 style="font-size:24px;margin:0 0 6px">Check your email</h3><p style="margin:0;font-size:16px;line-height:1.45;color:var(--soft)">We sent a 6-digit code to <b style="color:var(--ink)">${esc(i.signup ? i.email : i.to || 'your email')}</b>. It works for 10 minutes.</p></div>
      <label class="fld" for="siCode">6-digit code
        <input id="siCode" class="inp pin-inp" maxlength="6" inputmode="numeric" pattern="[0-9]*" autocomplete="one-time-code" placeholder="••••••">
      </label>
      <p class="note" style="margin:0">It fills in by itself from the email on most phones. It can take a minute, so check spam too.</p>
      <div class="helpbox" id="siNoMail" ${Date.now() - (i.sentAt || Date.now()) >= 45000 ? '' : 'hidden'}><b>No email yet?</b><span>Look in Spam or Promotions for “Last Card”. Check <b>${esc(i.signup ? i.email : i.to || '')}</b> is right, or send a new code.</span></div>
      <div class="auth-links"><button type="button" class="linkbtn" id="siResend" disabled>Send a new code</button><button type="button" class="linkbtn muted" id="${i.signup ? 'siChangeEmail' : 'siOther'}">${i.signup ? 'Wrong email? Change it' : 'Use a different name or email'}</button></div>`;
    go.textContent = i.signup ? (view === 'invite' && afterSignIn ? 'Confirm and join' : 'Confirm') : 'Sign in';
    codeClock();
    if (i.signup && alt) alt.innerHTML = `<p class="si-alt">@${nm} is held for you while you check.</p>`;
  } else if (authStep === 'locked') {
    body.innerHTML = `<div class="helpbox" role="alert"><b>@${nm} has no email yet</b><span>Open Last Card on the phone you usually play on and add your email there. Then sign in here with it.</span></div>
      <div id="siHelp"><button type="button" class="btn block" id="siNoPhone" style="min-height:52px">I can’t get to that phone</button>
      <p class="note" style="margin:8px 0 0">We’ll pass it to the admin, who can move @${nm} to this phone.</p></div>
      <div class="auth-links"><button type="button" class="linkbtn muted" id="siOther">Start fresh with a new username</button></div>`;
    go.hidden = true;
  } else if (authStep === 'back' || authStep === 'reset') {
    const i = authInfo || {}, reset = authStep === 'reset';
    const stats = [i.wins ? `${i.wins} win${i.wins === 1 ? '' : 's'}` : '', i.last ? `last played ${daysAgo(i.last)}` : ''].filter(Boolean).join(' · ');
    if (!reset && i.lockedUntil > Date.now()) {
      const at = new Date(i.lockedUntil).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      body.innerHTML = `<div class="who-big">${avatarFor(key, authName, { size: 'lg' })}<div><h3>PIN locked for now</h3><p>Too many wrong PINs for ${nm}. You can try again at ${esc(at)}.</p></div></div>
        <button type="button" class="btn gold block" id="siForgot" style="min-height:52px">Ask the admin to reset my PIN</button>
        <p class="note" style="margin:0">They’ll reset it, then you pick a new PIN here. Your wins stay safe.</p><div id="siHelp"></div>
        <div class="auth-links"><button type="button" class="linkbtn muted" id="siOther">Not ${nm}? Use a different name</button></div>`;
      go.hidden = true;
      return;
    }
    body.innerHTML = `<div class="who-big">${avatarFor(key, authName, { size: 'lg' })}<div><h3>Welcome back, ${nm}</h3>${stats ? `<p>${esc(stats)}</p>` : ''}</div></div>
      <label class="fld" for="siPin">${reset ? 'Choose a new 4-digit PIN' : 'Your 4-digit PIN'}
        <input id="siPin" class="inp pin-inp" maxlength="4" inputmode="numeric" pattern="[0-9]*" autocomplete="${reset ? 'new-password' : 'current-password'}" placeholder="••••" type="password">
      </label>
      ${reset ? '<p class="note" style="margin:0">The admin reset your PIN. Pick a new one and you’re in.</p>' : ''}
      <div class="auth-links">${reset ? '' : '<button type="button" class="linkbtn" id="siForgot">Forgot your PIN? Ask the admin to reset it</button>'}<button type="button" class="linkbtn muted" id="siOther">Not ${nm}? Use a different name</button></div>`;
    go.textContent = reset ? 'Save new PIN and play' : 'Sign in';
  } else if (authStep === 'new') {
    body.innerHTML = `<div class="who-big">${avatarFor(key, authName, { size: 'lg' })}<div><h3>Hi ${nm}, you’re new!</h3><p class="okline">Nobody has this name yet</p></div></div>
      <p class="tipbox">Played before under another name? <button type="button" class="linkbtn" id="siOther">Type that name instead</button> so your wins stay together.</p>
      <label class="fld" for="siPin">Choose a 4-digit PIN
        <input id="siPin" class="inp pin-inp" maxlength="4" inputmode="numeric" pattern="[0-9]*" autocomplete="new-password" placeholder="••••" type="password">
      </label>
      <p class="note" style="margin:0">You’ll need it to sign in on another phone. Pick something you’ll remember.</p>`;
    go.textContent = `Make “${authName}” mine`;
  } else if (authStep === 'guard') {
    const other = knownNames().find((k) => k.name.toLowerCase() !== key);
    body.innerHTML = `<div class="who-big">${avatarFor(other.name.toLowerCase(), other.name, { size: 'lg' })}<div><h3>This phone has played as ${esc(other.name)}</h3></div></div>
      <p style="margin:0;font-size:16px;line-height:1.45;color:var(--soft)">Is that you? Sign in as ${esc(other.name)} to keep your wins in one place. A new name starts from zero.</p>
      <button type="button" class="btn gold block" id="gdYes" data-known="${esc(other.name)}" style="min-height:54px">Yes, I’m ${esc(other.name)}</button>
      <button type="button" class="btn block" id="gdNo" style="min-height:54px">No, I’m ${nm}, someone else</button>
      <p class="note" style="text-align:center;margin:0">Sharing a phone is fine. Each person keeps their own name and PIN.</p>`;
    go.hidden = true;
  }
}
// the code step: "Send a new code" unlocks after 30 s; after 45 s with no code, a hint about spam and typos
let codeTick = null;
function codeClock() {
  clearInterval(codeTick);
  const tick = () => {
    const i = authInfo || {}, b = $('#siResend'); if (authStep !== 'code' || !b) { clearInterval(codeTick); return; }
    const left = Math.ceil((30000 - (Date.now() - (i.sentAt || 0))) / 1000);
    b.disabled = left > 0; b.textContent = left > 0 ? `Send a new code · 0:${String(left).padStart(2, '0')}` : 'Send a new code';
    const h = $('#siNoMail'); if (h && Date.now() - (i.sentAt || 0) >= 45000) h.hidden = false;
  };
  tick(); codeTick = setInterval(tick, 1000);
}
// a sign-up waiting for its code survives a reload (the invite stays too): 10 minutes, like the code
let authIntent = ''; // what a signed-out player tapped (play_now / friends), kept with a sign-up in progress
const INTENTS = { play_now: () => playNow('first_visit'), friends: () => createTable('first_visit') };
function saveSignup() { try { sessionStorage.setItem('lc-su', JSON.stringify({ name: authName, info: authInfo, at: Date.now(), intent: authIntent || '' })); } catch (e) {} }
function dropSignup() { try { sessionStorage.removeItem('lc-su'); } catch (e) {} }
function restoreSignup() {
  if (me || !emailOn) return false;
  let x = null; try { x = JSON.parse(sessionStorage.getItem('lc-su') || 'null'); } catch (e) {}
  if (!x || !x.info || Date.now() - x.at > 10 * 60000) { dropSignup(); return false; }
  authName = x.name; authInfo = x.info; authEmail = x.info.email || ''; authStep = 'code';
  if (x.intent && INTENTS[x.intent] && !afterSignIn) { authIntent = x.intent; afterSignIn = INTENTS[x.intent]; }
  return true;
}
function setHint(kind, text) {
  const h = $('#siHint'), inp = $('#siName'); if (!h) return;
  h.className = 'hint ' + (kind || ''); h.textContent = text || '';
  inp.classList.toggle('bad', kind === 'bad'); inp.setAttribute('aria-invalid', kind === 'bad' ? 'true' : 'false');
}
// while typing: say which way this will go, so nobody is surprised on the next screen
async function liveCheck() {
  const inp = $('#siName'); if (!inp) return;
  const name = inp.value.trim().replace(/^@/, '');
  $('#siFix').innerHTML = '';
  const signup = authStep === 'name' && emailOn;
  if (signup && name.includes('@')) { setHint('bad', 'That looks like an email. Put it in the email box below, or tap Sign in.'); return; }
  if (emailOn && name.includes('@')) { setHint('', 'We’ll email you a code to sign in.'); return; }
  if (name.length < 2) { setHint('', name ? '' : signup ? '3+ letters or numbers, no spaces.' : authStep === 'signin' ? 'We’ll email a code to the address on your account.' : 'New here? Pick a username: 3+ letters or numbers, no spaces.'); return; }
  const seq = ++checkSeq, step = authStep;
  const r = await send('checkName', { name }, true);
  if (seq !== checkSeq || !r.ok || authStep !== step) return;
  if (!r.valid && name.length < 3 && !/\s/.test(name)) { setHint('', '3+ letters or numbers, no spaces.'); return; } // still typing
  if (!r.valid) { setHint('bad', r.error); if (r.fix) { $('#siFix').innerHTML = `<button type="button" class="fixchip" data-fix="${esc(r.fix)}">Use @${esc(r.fix)}</button>`; } }
  else if (step === 'signin') setHint(r.available ? 'bad' : 'ok', r.available ? `No player called @${r.name} yet.` : `Welcome back, ${r.name}.`);
  else if (r.available) setHint('ok', signup ? `@${r.name} is free` : `@${r.name} is free. Continue to start playing.`);
  else if (signup) {
    setHint('bad', `@${r.name} is taken. Try one of these:`);
    const free = (r.suggestions || []).slice(0, 3);
    $('#siFix').innerHTML = `${free.length ? `<div class="namechips">${free.map((n) => `<button type="button" class="fixchip" data-fix="${esc(n)}">${esc(n)}</button>`).join('')}</div>` : ''}<p class="si-alt" style="text-align:left">Is it yours? <button type="button" class="linkbtn" id="siItsMe" data-name="${esc(r.name)}">Sign in as @${esc(r.name)}</button></p>`;
  } else {
    setHint('ok', `@${r.name} has played before. If it’s yours, continue to sign in. Or pick a free one:`);
    // a few free names close to the one they typed
    const base = r.name.replace(/[^a-z0-9_]/gi, '').slice(0, 14), cands = [base + (2 + Math.floor(Math.random() * 8)), base + '_' + 'kmrsx'[Math.floor(Math.random() * 5)], base + 'x'];
    const res = await Promise.all(cands.map((n) => send('checkName', { name: n }, true)));
    if (seq !== checkSeq || authStep !== 'name') return;
    const free = res.filter((x) => x.ok && x.valid && x.available).map((x) => x.name);
    $('#siFix').innerHTML = free.length ? `<div class="namechips">${free.map((n) => `<button type="button" class="fixchip" data-fix="${esc(n)}">${esc(n)}</button>`).join('')}</div>` : '';
  }
}
// the email box: a typo check while typing
function setEHint(kind, text) { const h = $('#siEHint'), inp = $('#siEmail'); if (!h) return; h.className = 'hint ' + (kind || ''); h.textContent = text; inp.classList.toggle('bad', kind === 'bad'); inp.setAttribute('aria-invalid', kind === 'bad' ? 'true' : 'false'); }
function checkEmailField() {
  const inp = $('#siEmail'); if (!inp) return;
  const v = inp.value.trim(), fix = emailTypo(v), box = $('#siEFix');
  inp.classList.toggle('warn', !!fix); inp.classList.remove('bad');
  box.innerHTML = fix ? `<div class="typo" role="status"><span>Did you mean <b>@${esc(fix.split('@')[1])}</b>?</span><button type="button" id="siTypoFix" data-fix-email="${esc(fix)}">Use ${esc(fix.split('@')[1])}</button></div>` : '';
  setEHint('', 'We email you a code to sign in on any phone. No password, no spam.');
}
async function goSignup() {
  const name = $('#siName').value.trim().replace(/^@/, ''), email = $('#siEmail').value.trim(), err = $('#siErr');
  authName = name; authEmail = email;
  if (name.length < 3) { setHint('bad', 'Pick a username first: 3+ letters or numbers.'); $('#siName').focus(); return; }
  if (!looksEmail(email)) { setEHint('bad', email ? 'That doesn’t look like an email address.' : 'Add your email so you can sign in on any phone.'); $('#siEmail').focus(); return; }
  const fix = emailTypo(email);
  if (fix && typoSeen !== email) { typoSeen = email; checkEmailField(); return; } // one more tap sends it as typed
  const invited = view === 'invite' && !!afterSignIn;
  const r = await withBusy($('#siGo'), 'Sending code…', () => send('signupStart', { name, email, invited, ref: refInfo() }, true));
  if (r.busy) return;
  if (!r.ok) {
    track('signup_refused', { reason: r.emailTaken ? 'email_taken' : r.taken ? 'name_taken' : r.field || 'other' });
    if (r.emailTaken) {
      setEHint('bad', r.error);
      $('#siEFix').innerHTML = `<div class="etaken">${r.owner ? `<button type="button" class="btn gold block" id="siItsMe" data-name="${esc(r.owner)}" style="min-height:52px">Sign in as @${esc(r.owner)}</button>` : ''}<button type="button" class="btn block" id="siOtherEmail" style="min-height:48px">Use a different email</button></div>`;
      return;
    }
    if (r.field === 'name') {
      setHint('bad', r.error);
      const free = (r.suggestions || []).slice(0, 3);
      $('#siFix').innerHTML = r.fix ? `<button type="button" class="fixchip" data-fix="${esc(r.fix)}">Use @${esc(r.fix)}</button>` : free.length ? `<div class="namechips">${free.map((n) => `<button type="button" class="fixchip" data-fix="${esc(n)}">${esc(n)}</button>`).join('')}</div>` : '';
      return;
    }
    if (r.field === 'email') { setEHint('bad', r.error); return; }
    err.textContent = r.error || 'Couldn’t do that. Try again.'; return;
  }
  authName = r.name; authInfo = { id: r.id, to: r.to, email, signup: true, sentAt: Date.now() }; authStep = 'code'; saveSignup(); renderAuth();
  setTimeout(() => { const c = $('#siCode'); if (c) c.focus(); }, 30);
}
async function goName(name, picked = false) {
  name = (name || '').trim().replace(/^@/, '');
  if (emailOn && name.includes('@')) { await sendSignInCode(name); return; }
  if (name.length < 2) { $('#siErr').textContent = 'Type a username first.'; const n = $('#siName'); if (n) n.focus(); return; }
  const r = await withBusy($('#siGo'), 'Checking…', () => send('checkName', { name }, true));
  if (!r.ok) { $('#siErr').textContent = 'Couldn’t check that name. Try again.'; return; }
  if (!r.valid) { authName = name; setHint('bad', r.error); track('signin_name_checked', { result: 'invalid', picked_known: picked }); return; }
  track('signin_name_checked', { result: r.available ? 'new' : r.reset ? 'reset' : 'returning', picked_known: picked });
  authName = r.name; authInfo = r;
  if (r.available && authStep === 'signin') { setHint('bad', `No player called @${r.name} yet.`); return; }
  if (r.available) {
    // a new username: no PIN, straight in (after checking once if this phone already has a player)
    if (!guardOk && knownNames().some((k) => k.name.toLowerCase() !== r.name.toLowerCase())) { authStep = 'guard'; renderAuth(); const y = $('#gdYes'); if (y) y.focus(); return; }
    await claimUsername(r.name); return;
  }
  authStep = r.reset ? 'reset' : r.protect === 'email' && emailOn ? 'emailAsk' : r.protect === 'none' ? 'locked' : 'back';
  renderAuth();
  setTimeout(() => { const p = $('#siPin'); if (p) p.focus(); }, 30);
}
async function claimUsername(name) {
  const r = await withBusy($('#siGo'), 'Signing in…', () => send('login', { name, mode: 'guest', ref: refInfo(), known: knownNames().filter((k) => k.name.toLowerCase() !== name.toLowerCase()).length }, true));
  if (!r.ok) { authStep = 'name'; renderAuth(); setHint('bad', r.error || 'Couldn’t claim that. Try again.'); if (r.fix) $('#siFix').innerHTML = `<button type="button" class="fixchip" data-fix="${esc(r.fix)}">Use @${esc(r.fix)}</button>`; return; }
  finishSignIn(r);
}
async function sendSignInCode(who) {
  const r = await withBusy($('#siGo'), 'Sending code…', () => send('emailStart', { purpose: 'signin', who }, true));
  if (!r.ok) { $('#siErr').textContent = r.error || 'Couldn’t send a code. Try again.'; return; }
  authInfo = { ...(authInfo || {}), id: r.id, to: r.to, who, sentAt: Date.now() }; authStep = 'code'; renderAuth();
  setTimeout(() => { const c = $('#siCode'); if (c) c.focus(); }, 30);
}
function finishSignIn(r) {
  if (r.created) { store('lc-signed-up', String(Date.now())); store('lc-av-ask', '1'); }
  me = { name: r.name, key: r.key, slug: r.slug, protect: r.protect, pending: r.pending || null, admin: !!r.admin, tester: !!r.tester }; myRefs = null; store('lc-ref', ''); session = r.session; store('lc-session', session); store('lc-nick', r.name); last = r.last || last; saveMe();
  rememberName(r.name); resetAuth(); dropSignup(); loadFb(); phWho();
  $('#signin').hidden = true;
  // a new player: the next screen says welcome (Home's greeting, or "You're in" at a table), so no toast on top of it
  if (r.created) welcomeName = r.name;
  else toast(r.newPin ? `New PIN saved. Welcome back, ${r.name}!` : `Signed in as ${r.name}`);
  authIntent = '';
  const then = afterSignIn; afterSignIn = null;
  if (then) then(); else rerender();
  if (!r.created) maybeAskOnOpen();
  else if (!then) setTimeout(() => { if (view === 'home') openAvatarPicker('signup'); }, 500); // a new player picks their look (one heading into a game is asked on Home later)
}
$('#siBody').addEventListener('input', (e) => {
  if (e.target.id === 'siName') { authName = e.target.value; clearTimeout(checkTimer); checkTimer = setTimeout(liveCheck, 350); }
  if (e.target.id === 'siEmail') { authEmail = e.target.value; clearTimeout(emailTimer); emailTimer = setTimeout(checkEmailField, 400); if ($('#siEFix .etaken')) $('#siEFix').innerHTML = ''; }
  if (e.target.id === 'siPin') { e.target.value = e.target.value.replace(/\D/g, '').slice(0, 4); if (e.target.value.length === 4 && authStep === 'back') $('#siForm').requestSubmit(); }
  if (e.target.id === 'siCode') { e.target.value = e.target.value.replace(/\D/g, '').slice(0, 6); if (e.target.value.length === 6) $('#siForm').requestSubmit(); }
});
$('#siBody').addEventListener('click', async (e) => {
  const k = e.target.closest('[data-known]'); if (k) { if (k.id === 'gdYes') track('signin_guard_answered', { answer: 'same_person' }); goName(k.dataset.known, true); return; }
  if (e.target.closest('#siOther')) { dropSignup(); authStep = 'name'; authName = ''; authInfo = null; renderAuth(); setTimeout(() => $('#siName').focus(), 30); return; }
  const tf = e.target.closest('[data-fix-email]'); if (tf) { const i = $('#siEmail'); i.value = tf.dataset.fixEmail; authEmail = i.value; checkEmailField(); i.focus(); return; }
  const im = e.target.closest('#siItsMe'); if (im) { track('signin_from_signup', {}); authStep = 'signin'; authName = im.dataset.name; renderAuth(); goName(im.dataset.name, true); return; }
  if (e.target.closest('#siOtherEmail')) { const i = $('#siEmail'); i.value = ''; authEmail = ''; checkEmailField(); i.focus(); return; }
  if (e.target.closest('#siChangeEmail')) { dropSignup(); authStep = 'name'; authInfo = null; renderAuth(); setTimeout(() => { const i = $('#siEmail'); if (i) { i.focus(); i.select(); } }, 30); return; }
  if (e.target.closest('#siNoPhone')) {
    const b = $('#siNoPhone'); b.disabled = true;
    const r = await send('forgotPin', { name: authName, why: 'phone' }, true);
    $('#siHelp').innerHTML = `<p class="hint ${r.ok ? 'ok' : 'bad'}" role="status">${r.ok ? `Sent. Once the admin allows it, sign in with @${esc(authName)} here and pick a PIN. Then add your email.` : esc(r.error || 'Couldn’t send that. Try again.')}</p>`;
    return;
  }
  if (e.target.closest('#gdNo')) { track('signin_guard_answered', { answer: 'someone_else' }); guardOk = true; await claimUsername(authName); return; }
  const fx = e.target.closest('[data-fix]'); if (fx) { const n = $('#siName'); n.value = fx.dataset.fix; authName = fx.dataset.fix; liveCheck(); n.focus(); return; }
  if (e.target.closest('#siResend')) {
    const b = $('#siResend'); b.disabled = true;
    if (authInfo && authInfo.signup) { const r = await send('signupStart', { name: authName, email: authInfo.email, invited: view === 'invite', ref: refInfo() }, true); if (r.ok) { authInfo.id = r.id; authInfo.sentAt = Date.now(); saveSignup(); toast('New code sent'); $('#siNoMail').hidden = true; codeClock(); } else { $('#siErr').textContent = r.error || 'Couldn’t send a new code.'; b.disabled = false; } return; }
    await sendSignInCode((authInfo && authInfo.who) || authName); toast('New code sent'); return;
  }
  if (e.target.closest('#siForgot')) {
    const b = $('#siForgot'); b.disabled = true;
    const r = await send('forgotPin', { name: authName }, true);
    b.outerHTML = `<p class="hint ${r.ok ? 'ok' : 'bad'}" role="status">${r.ok ? 'Sent. Once the admin resets it, sign in with your name here and you’ll pick a new PIN.' : esc(r.error || 'Couldn’t send that. Try again.')}</p>`;
  }
});
$('#siAfter').addEventListener('click', (e) => {
  if (e.target.closest('#siSignIn')) { track('signin_link_tapped', {}); authStep = 'signin'; authName = ''; renderAuth(); setTimeout(() => $('#siName').focus(), 30); }
  if (e.target.closest('#siSignUp')) { authStep = 'name'; authName = ''; renderAuth(); setTimeout(() => $('#siName').focus(), 30); }
});
function openSignIn(then) {
  afterSignIn = then || null; authJoinLabel = ''; authIntent = '';
  closeSheets();
  if (!$('#signin').contains($('#siForm'))) $('#siTitle').after($('#siForm'));
  if (me) {
    $('#siTitle').textContent = 'Your account';
    $('#siBody').innerHTML = `<div class="idchip">${avatarFor(me.name.toLowerCase(), me.name)}<span class="tx">Signed in as<b>${esc(me.name)}</b></span></div>
      ${needsKeep() ? `<div class="keep-card"><span class="t"><b>Keep @${esc(me.name)} yours</b><span>${emailOn ? 'Add your email to sign in on any phone.' : 'Pick a PIN to sign in on another phone.'}</span></span><button type="button" class="btn sm light" id="keepBtn">${emailOn ? 'Add email' : 'Pick a PIN'}</button></div>` : `<p class="note" style="margin:0">${me.protect === 'email' ? 'Signs in with a code to your email.' : 'Signs in with your PIN.'}</p>`}
      <p class="note">Wins from every game you finish signed in go on the leaderboard.</p>`;
    const kb = $('#keepBtn'); if (kb) kb.onclick = () => openKeep('account');
    $('#siGo').hidden = false; $('#siGo').textContent = 'Switch to another name';
  } else { $('#siTitle').textContent = 'Who’s playing?'; resetAuth(); restoreSignup(); renderAuth(); track('signin_shown', { known_names: knownNames().length, trigger: then ? (curCode || view === 'invite' ? 'join' : 'create') : 'account' }); }
  $('#signin').hidden = false;
  setTimeout(() => { const n = $('#siName'); if (n && !n.value && !knownNames().length) n.focus(); }, 50);
}
$('#siForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (me) { await switchUser(); openSignIn(afterSignIn); return; }
  const err = $('#siErr'); err.textContent = '';
  if (authStep === 'name' && emailOn && !playFirst) { if (!$('#siEmail')) { renderAuth(); return; } await goSignup(); return; } // a sheet drawn before the server answered has no email field yet
  if (authStep === 'name' || authStep === 'signin') { await goName($('#siName').value); return; }
  if (authStep === 'guard' || authStep === 'locked') return;
  if (authStep === 'emailAsk') { await sendSignInCode(authName); return; }
  if (authStep === 'code') {
    const code = $('#siCode').value;
    if (!/^\d{6}$/.test(code)) { err.textContent = 'Enter the 6-digit code from the email.'; $('#siCode').focus(); return; }
      const r = await withBusy($('#siGo'), 'Checking code…', () => send('emailVerify', { id: authInfo.id, code, known: knownNames().length }, true));
    if (!r.ok) { err.textContent = r.error || 'That code didn’t work.'; const c = $('#siCode'); c.value = ''; c.focus(); return; }
    finishSignIn(r); return;
  }
  const pin = $('#siPin').value;
  if (!/^\d{4}$/.test(pin)) { err.textContent = authStep === 'back' ? 'Enter your 4-digit PIN.' : 'Choose a 4-digit PIN (numbers only).'; $('#siPin').focus(); return; }
  // a new name on a phone that already has a player: check once that it's really someone else
  if (authStep === 'new' && !guardOk && knownNames().some((k) => k.name.toLowerCase() !== authName.toLowerCase())) { authStep = 'guard'; renderAuth(); const y = $('#gdYes'); if (y) y.focus(); return; }
  const r = await withBusy($('#siGo'), 'Signing in…', () => send('login', { name: authName, pin, mode: authStep === 'new' ? 'new' : authStep === 'reset' ? 'reset' : 'back', known: knownNames().filter((k) => k.name.toLowerCase() !== authName.toLowerCase()).length }, true));
  if (!r.ok) {
    if (r.taken) { authStep = 'name'; renderAuth(); setHint('bad', r.error); return; }
    // locked after too many wrong PINs: stop the guessing and offer the way back in
    if (/Too many wrong PINs/.test(r.error || '')) { authInfo = { ...(authInfo || {}), lockedUntil: Date.now() + 10 * 60000 }; renderAuth(); return; }
    err.textContent = r.error || 'Couldn’t sign in. Try again.';
    const p = $('#siPin'); if (p) { p.value = ''; p.focus(); }
    return;
  }
  finishSignIn(r);
});
async function switchUser() {
  await send('logout', { session }, true);
  if (ph) { try { ph.reset(); phSuper(); } catch (e) {} }
  me = null; session = ''; store('lc-session', ''); store('lc-me', ''); last = null;
  if (view === 'game') { curCode = null; G = null; setHash(''); }
  $('#signin').hidden = true;
  route();
}
function needSignIn(then) { if (me) { then(); return; } openSignIn(then); }
function rerender() { if (view === 'admin') showAdmin(); else if (view === 'home') showHome(); else if (view === 'invite' && inviteInfo) showInvite(inviteInfo); else if (view === 'board') showBoard(boardFrom); else render(); }


/* ---------- usage analytics (PostHog) ----------
   Only runs when the server has a PostHog key. Started after the first hello, never for admins.
   Replays hide everything typed, plus chat, feedback, pop-ups and the admin page. */
let ph = null, phQueue = [], phStarted = false;
const PH_MASK = '#chat, #msgs, #feedback, #toasts, #admin, #admThread, #fbBody, .ph-mask';
const isStandalone = () => { try { return matchMedia('(display-mode: standalone)').matches || navigator.standalone === true; } catch (e) { return false; } };
function platformName() {
  const ua = navigator.userAgent;
  return /iPhone|iPod/.test(ua) ? 'iphone' : /iPad/.test(ua) || (/Mac/.test(ua) && navigator.maxTouchPoints > 1) ? 'ipad' : /Android/.test(ua) ? 'android' : /Mac OS X/.test(ua) ? 'mac' : /Windows/.test(ua) ? 'windows' : /Linux/.test(ua) ? 'linux' : 'other';
}
function track(event, props) {
  if (me && me.admin) return;
  if (ph) { try { ph.capture(event, props || {}); } catch (e) {} } else if (phQueue.length < 40) phQueue.push([event, props || {}]);
}
function phSuper() { if (ph) ph.register({ platform: platformName(), installed: isStandalone(), app_version: build || null }); }
function phWho() {
  if (!ph) return;
  if (me && me.admin) { try { ph.stopSessionRecording(); ph.opt_out_capturing(); } catch (e) {} return; }
  // An admin session on this device opts PostHog out, and PostHog remembers that. Undo it for anyone else.
  try { if (ph.has_opted_out_capturing && ph.has_opted_out_capturing()) { ph.opt_in_capturing(); ph.startSessionRecording && ph.startSessionRecording(); } } catch (e) {}
  if (me && me.key && ph.get_distinct_id() !== me.key) ph.identify(me.key);
}
function startAnalytics(cfg) {
  if (!cfg || phStarted || (me && me.admin)) { if (!cfg) phQueue = []; return; }
  phStarted = true;
  // analytics wait until the game is up and the phone is idle; no session replay on slow or data-saving connections
  const cn = navigator.connection || {}, slowNet = !!cn.saveData || /(^|-)2g|3g/.test(cn.effectiveType || '');
  const go = () => {
  const s = document.createElement('script');
  s.async = true; s.crossOrigin = 'anonymous'; s.src = cfg.assets + '/static/array.js';
  s.onload = () => {
    const p = window.posthog; if (!p || !p.init) return;
    p.init(cfg.key, {
      api_host: cfg.host, autocapture: false, capture_pageview: true, capture_pageleave: false, // one page view per load, so PostHog's setup check and web analytics see the app disable_surveys: true,
      persistence: 'localStorage', person_profiles: 'always', bootstrap: { distinctID: cfg.deviceId },
      session_recording: { maskAllInputs: true, maskTextSelector: PH_MASK }, disable_session_recording: slowNet,
      loaded: (x) => { ph = x; phSuper(); phWho(); phQueue.splice(0).forEach(([e, pr]) => track(e, pr)); },
    });
  };
  s.onerror = () => { phQueue = []; }; // blocked (ad blocker): the game carries on without it
  document.head.appendChild(s);
  };
  if (window.requestIdleCallback) requestIdleCallback(go, { timeout: 5000 }); else setTimeout(go, 2500);
}
let openedAt = 0;
function trackOpened() {
  const q = new URLSearchParams(location.search);
  track('app_opened', { from: q.get('src') === 'push' ? 'push' : hashCode() ? 'link' : isStandalone() ? 'home_icon' : 'direct', installed: isStandalone(), signed_in: !!me });
  openedAt = Date.now();
  if (q.get('src')) { q.delete('src'); const rest = q.toString(); try { history.replaceState(null, '', location.pathname + (rest ? '?' + rest : '') + location.hash); } catch (e) {} }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && phStarted && Date.now() - openedAt > 30 * 60000) trackOpened(); });
window.addEventListener('error', (e) => { track('client_error', { message: String((e && e.message) || 'error').slice(0, 120), screen: view }); });

/* ---------- connection ---------- */
socket.on('connect', async () => {
  offSince = 0; setTimeout(() => { if (view === 'game' && G) { render(); awayNote(); } }, 900);
  everConnected = true; heard(); connPaint();
  const r = await send('hello', { token, session, installed: isStandalone(), ...visitInfo() }, true);
  if (r.build) { if (!build) build = (window.LC_V && window.LC_V !== '__V__' ? window.LC_V : '') || r.build; noteServerBuild(r.build); } // an older saved copy of the app updates itself
  if (r.ok) { const was = emailOn + ':' + playFirst; me = r.account || null; if (me) noteAv(me.name, me.av); emailOn = !!r.emailOn; playFirst = !!r.playFirst; emailGate = !!r.emailGate; if (!r.sessionValid) { session = ''; store('lc-session', ''); } last = r.last || null; saveMe(); store('lc-last-c', me ? JSON.stringify({ at: Date.now(), key: me.key, last }) : '');
    // the sign-up sheet opened before the server said whether email is on: draw it again so its fields match
    if (was !== emailOn + ':' + playFirst && !me && !$('#signin').hidden && authStep === 'name') renderAuth(); }
  if (r.ok) { connReady = true; readyWaiters.splice(0).forEach((f) => f()); }
  if (r.ok && !phStarted) { startAnalytics(r.analytics); if (r.analytics) { trackOpened(); reportUpdate(); } } else phWho();
  ready = true; $('#homeNote').textContent = '';
  if (view === 'game' && curCode && !hashCode() && !practice && !adminWatching) setHash(curCode);
  setOffline(false);
  syncPush(); loadFb();
  if (adminWatching && me && me.admin) adminWatch(adminWatching);
  else if (!practice) route();
  maybeAskOnOpen();
});
socket.on('disconnect', () => { connReady = false; offSince = Date.now(); logAtOff = G && !G.practice ? { code: curCode, n: (G.log || []).length, round: G.round } : null; setTimeout(connPaint, 1600); });
/* One bar at the top for connection trouble, never over your cards:
   weak (a move is taking over 3 s, or nothing heard from the server for 15 s), offline (reconnecting), back online.
   Before the first connection it says the connection is slow after 4 s. */
let everConnected = false, lastHeard = Date.now(), connShown = '', connBackT = null, offSince = 0, logAtOff = null;
// your turn while the connection is down: the server holds it HOLD_S after you dropped, then skips you
const HOLD_S = 30;
function heldNow() {
  if (!G || G.practice || G.status !== 'playing' || G.order[G.turn] !== G.me || view !== 'game') return null;
  if (socket.connected || !offSince) return null;
  return { left: Math.max(0, HOLD_S - Math.floor((Date.now() - offSince) / 1000)) };
}
// back online: say what happened at the table while you were gone (skips have their own sheet)
function awayNote() {
  const a = logAtOff; logAtOff = null;
  if (!a || !G || a.code !== curCode || G.round !== a.round || G.missed) return;
  const fresh = (G.log || []).slice(a.n).map((l) => fmt(l.msg)).filter(Boolean).slice(-2);
  if (!fresh.length) return;
  toast('While you were away: ' + fresh.join(' · ') + (G.order[G.turn] === G.me ? '. Your turn.' : '.'), 'away');
}
const waits = new Set();
function heard() { lastHeard = Date.now(); }
function netWait(d, tk) { if (d > 0) { const t = { at: Date.now() }; waits.add(t); return t; } waits.delete(tk); heard(); connPaint(); }
if (socket.io) socket.io.on('ping', () => { heard(); connPaint(); });
if (socket.onAny) socket.onAny(heard);
function connState() {
  const now = Date.now();
  if (!socket.connected) return everConnected ? 'off' : now - BOOT_AT > 4000 ? 'slow' : '';
  for (const w of waits) if (now - w.at > 3000) return 'weak';
  return now - lastHeard > 15000 ? 'weak' : '';
}
function connPaint() {
  const st = connState(), el = $('#conn');
  if (st === connShown) return;
  const was = connShown; connShown = st; clearTimeout(connBackT);
  if (!st) {
    if (was === 'off' || was === 'weak') { setConn('back', 'Back online'); connBackT = setTimeout(() => { if (!connShown) el.hidden = true; }, 1800); }
    else el.hidden = true;
    return;
  }
  setConn(st, st === 'weak' ? (view === 'game' && G && G.status === 'playing' ? 'Weak signal · your move may be slow' : 'Weak signal · this may be slow') : st === 'off' ? 'Offline · reconnecting…' : 'Slow connection · still connecting');
}
function setConn(kind, text) {
  const el = $('#conn');
  el.className = 'cn-' + kind; el.hidden = false;
  // at the table the bar sits under the header, so the menu and chat stay in reach
  const hd = view === 'game' && !isWide() && $('#menuBtn');
  el.style.top = hd ? Math.round(hd.getBoundingClientRect().bottom + 8) + 'px' : '';
  el.innerHTML = `${kind === 'back' ? '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>' : kind === 'weak' ? '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" aria-hidden="true"><path d="M4 20v-3M9 20v-6"/><path d="M14 20v-9M19 20V8" opacity=".3"/></svg>' : '<i class="spin" aria-hidden="true"></i>'}<span>${esc(text)}</span>${kind === 'off' || kind === 'slow' ? '<button type="button" id="connRetry">Retry</button>' : ''}`;
  const b = $('#connRetry'); if (b) b.onclick = () => { if (socket.disconnect) { socket.disconnect(); socket.connect(); } else location.reload(); };
}
setInterval(() => {
  connPaint();
  const h = heldNow(), was = !!document.querySelector('#gMain.held');
  if (!!h !== was && view === 'game' && G) render();
  else if (h) { const e = $('#heldSec'); if (e) e.textContent = h.left; const t = $('#heldHint'); if (t) t.textContent = heldHint(h); }
}, 1000);
const heldHint = (h) => h.left > 0 ? `Reconnecting… Get back within ${h.left} s and nothing is lost.` : 'Reconnecting… The table may have skipped you; your cards are safe.';
socket.on('connect_error', () => {
  if (ready) return;
  $('#homeNote').textContent = 'Waking up the game server. This can take up to a minute the first time.';
  const w = $('#invWait'); if (w) w.textContent = 'Waking up the game server. This can take up to a minute the first time.';
});
// the server sends a table's state just before it confirms a join, so keep the latest per table
const latest = {}, latestChat = {};
socket.on('state', (s) => { if (!s) return; latest[s.code] = s; for (const p of s.players || []) if (p.signedIn) noteAv(p.name, p.av); if (s.code === curCode) onState(s); });
// who came out on top when a table closes: only someone strictly ahead (a tie, or 0–0, names nobody;
// standings list the host first on a tie only because they sat down first)
function endHeadline(st, meName) {
  const top = st[0], next = st[1];
  if (!top || !top.wins) return 'Game over';
  if (next && next.wins === top.wins) return 'It’s a tie';
  return top.name === meName ? 'You won the most rounds' : esc(top.name) + ' won the most rounds';
}
socket.on('ended', (m) => {
  if (!m || m.code !== curCode) return;
  curCode = null; G = null; setHash(''); closeSheets(); hideIdle(); $('#chat').classList.remove('open'); showHome();
  const meName = me && me.name;
  const el = document.createElement('div'); el.className = 'sheet'; el.style.position = 'fixed'; el.style.zIndex = '50';
  el.innerHTML = `<div class="sheet-card" role="dialog" aria-modal="true" aria-labelledby="endT">
    <span class="grab" aria-hidden="true"></span>
    <div><p class="eyebrow">${m.reason === 'idle' ? `Table ${esc(m.code)} closed: nobody played for 10 minutes` : (m.by === meName ? 'You ended the game' : esc(m.by) + ' ended the game') + (m.midRound ? ` during round ${m.rounds}` : ` after ${m.rounds} round${m.rounds === 1 ? '' : 's'}`)}</p><h2 id="endT">${endHeadline(m.standings, meName)}</h2></div>
    <ol class="standings">${m.standings.map((p) => `<li>${avatarFor(p.name.toLowerCase(), p.name, { size: 'sm' })}<span class="nm">${esc(p.name)}${p.name === meName ? ' (you)' : ''}</span><span class="w">${p.wins} ★</span></li>`).join('')}</ol>
    <button class="btn gold block" style="min-height:54px">Done</button>
  </div>`;
  el.querySelector('button').onclick = () => el.remove();
  el.addEventListener('click', (e) => { if (e.target === el) el.remove(); });
  document.body.appendChild(el);
  if (m.by !== meName) Snd.play('roundover');
});
// ---------- closing idle tables ----------
function hideIdle() { clearInterval(idleTimer); idleTimer = null; $('#idleWarn').hidden = true; }
socket.on('idleWarn', (m) => {
  if (!m || m.code !== curCode || adminWatching) return;
  if (!m.closesAt) { if (!$('#idleWarn').hidden && m.by && m.by !== (me && me.name)) toast(`${m.by} kept the table open`); hideIdle(); return; }
  idleAt = Date.now() + (m.closesAt - (m.now || Date.now()));
  const tick = () => {
    const left = Math.max(0, Math.round((idleAt - Date.now()) / 1000));
    $('#iwClock').textContent = Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0');
    $('#iwClock').setAttribute('aria-label', `${Math.ceil(left / 60)} minute${left > 60 ? 's' : ''} left`);
  };
  $('#iwNote').textContent = G && G.status === 'playing' ? 'Nobody has played or chatted for 8 minutes.' : 'Nobody has dealt or chatted for 8 minutes.';
  tick(); clearInterval(idleTimer); idleTimer = setInterval(tick, 1000);
  $('#idleWarn').hidden = false; buzz();
});
$('#iwKeep').onclick = () => { hideIdle(); send('keepOpen', {}, true); };
$('#iwLeave').onclick = () => { hideIdle(); leaveNow(); };

socket.on('left', (m) => { if (m && m.code === curCode) { toast('You were removed from the table'); curCode = null; G = null; setHash(''); showHome(); } });
socket.on('react', (m) => { if (m && m.code === curCode && view === 'game' && ['😂', '😱', '😤', '👏'].includes(m.e)) floatEmoji(m.e, m.by); });
socket.on('recorded', (m) => { if (m && m.code === curCode) { recorded = m; if (G && G.status === 'over') render(); } });
socket.on('nudged', (m) => { if (m && m.code === curCode) { Snd.play('nudge'); buzz(); toast(`${nameOf(m.by)} is waiting for you to deal`, 'call'); } });
socket.on('presence', (m) => {
  if (!m || m.code !== curCode || !G) return;
  if (m.type === 'looking') {
    if (me && m.name === me.name) return;
    const isNew = !arrivals.has(m.key); arrivals.set(m.key, { name: m.name, at: Date.now() });
    if (G.status === 'lobby' && view === 'game') render();
    if (isNew && view === 'game') toast(`${m.name || 'Someone'} opened your link`, '');
    return;
  }
  if (m.type === 'joined') {
    // someone who opened the link signed out has no name yet: when a person joins, that's them
    let hit = false; for (const [k, a] of arrivals) if (a.name === m.name) { arrivals.delete(k); hit = true; }
    if (!hit) { const anon = [...arrivals].filter(([, a]) => !a.name).sort((x, y) => x[1].at - y[1].at)[0]; if (anon) arrivals.delete(anon[0]); }
    if (G.status === 'lobby' && view === 'game') setTimeout(render, 0);
  }
  if (m.id === G.me || (me && m.name === me.name)) return;
  const text = m.type === 'joined' ? (m.status === 'playing' ? `${m.name} is watching · dealt in next round` : `${m.name} joined the table${m.status === 'lobby' ? '' : ' · dealt in next round'}`) : `${m.name} left the table`;
  chatMsgs.push({ sys: true, text, at: Date.now() }); if (chatMsgs.length > 60) chatMsgs.shift();
  renderChat();
  // the chat keeps the line; a toast only when it's news (not computer seats filling a Play now table, not mid-deal)
  const quiet = m.type === 'joined' && G && (G.pn || (G.status === 'playing' && Date.now() - (dealtAt || 0) < 6000));
  if (view === 'game' && !quiet) { toast(text, m.type === 'joined' ? 'win' : ''); if (m.type === 'joined') Snd.play('chat'); }
});
socket.on('chatHistory', (m) => { if (!m) return; latestChat[m.code] = m.list; if (m.code === curCode) { chatMsgs = Array.isArray(m.list) ? m.list.slice(-60) : []; renderChat(); } });
socket.on('chat', (m) => {
  if (!m || m.code !== curCode || !m.text) return;
  chatMsgs.push(m); if (chatMsgs.length > 60) chatMsgs.shift();
  renderChat();
  if (G && m.by !== G.me) {
    Snd.play('chat');
    const visible = isWide() || $('#chat').classList.contains('open');
    if (!visible) { unread++; updateBadge(); toast('', 'chatmsg', `<b>${esc(nameOf(m.by))}:</b> ${esc(m.text)}`); }
  }
});
/* ---------- staying up to date ----------
   When the server runs a newer version than this page, the app updates itself: right away on Home,
   in a lobby or between rounds; mid-round, during the Play now countdown, or while you're typing,
   it waits for the next safe moment. At most once per version (old and new servers overlap during
   a deploy, so the versions can disagree for a minute) and three times per session, so it can't loop. */
let serverBuild = null, updateWanted = false, updateBusy = false, updateTimer = null;
function noteServerBuild(b) {
  serverBuild = b;
  if (!build || b === build) { updateWanted = false; return; }
  updateWanted = true;
  maybeUpdate();
  clearInterval(updateTimer); updateTimer = setInterval(maybeUpdate, 2000);
}
function updateSafe() {
  if (view === 'game' && G) {
    if (G.practice) return G.status !== 'playing';
    if (G.status === 'playing') return false;
    if (G.status === 'lobby' && G.quick) return false; // finding players / dealing in 3
    if (G.status === 'over' && G.dealAt) return false; // the next round is about to deal
  }
  // half-typed: a sign-up, chat, feedback, a code
  const typing = [...document.querySelectorAll('input:not([type=hidden]):not([type=checkbox]):not([readonly]), textarea')]
    .some((el) => el.offsetParent !== null && String(el.value || '').trim() && el.defaultValue !== el.value);
  return !typing;
}
function updateWhere() {
  if (Date.now() - (window.LC_BOOT || 0) < 15000) return 'open';
  if (view === 'game' && G) return G.practice ? 'practice' : G.status === 'over' ? 'after_round' : 'lobby';
  return view || 'home';
}
function maybeUpdate() {
  if (!updateWanted || updateBusy) return;
  if (updateSafe()) hardRefresh(updateWhere());
}
async function hardRefresh(where) {
  updateBusy = true;
  let n = 0, seen = null;
  try { n = Number(sessionStorage.getItem('lc-upd-n') || 0); seen = sessionStorage.getItem('lc-upd-' + serverBuild); } catch (e) { n = 99; }
  if (seen || n >= 3) { updateWanted = false; clearInterval(updateTimer); updateBusy = false; track('app_update_skipped', { running: build, server: serverBuild, reason: seen ? 'tried_this_version' : 'too_many' }); return; }
  try { sessionStorage.setItem('lc-upd-' + serverBuild, '1'); sessionStorage.setItem('lc-upd-n', String(n + 1)); } catch (e) {}
  store('lc-updated', JSON.stringify({ from: build, to: serverBuild, where, at: Date.now() }));
  try {
    // a real hard refresh: new offline worker, saved page dropped, then reload from the network
    if ('serviceWorker' in navigator) { const reg = await navigator.serviceWorker.getRegistration(); if (reg) await Promise.race([reg.update().catch(() => {}), new Promise((r) => setTimeout(r, 2500))]); }
    if ('caches' in window) for (const k of await caches.keys()) await (await caches.open(k)).delete('/');
  } catch (e) {}
  location.reload();
}
// after an update: say it happened (and whether the new version is the one now running)
function reportUpdate() {
  const raw = load('lc-updated'); if (!raw) return;
  store('lc-updated', '');
  try {
    const u = JSON.parse(raw);
    track('app_updated', { from_version: u.from, to_version: u.to, where: u.where, now_running: build, landed: build === u.to, seconds: Math.round(((window.LC_BOOT || Date.now()) - u.at) / 1000) });
  } catch (e) {}
}
// back from the background: check the version again (the connection may have stayed up through a deploy)
let hiddenAt = 0;
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); return; }
  if (hiddenAt && Date.now() - hiddenAt > 60_000 && socket.connected) { const r = await send('version', {}, true); if (r && r.build) noteServerBuild(r.build); }
});

/* ---------- home ---------- */
$('#acctBtn').onclick = () => { if (me && matchMedia('(min-width:1024px)').matches) { showHome('you'); return; } if (!me && view === 'home' && $('#homeAuthSlot #siName')) $('#siName').focus(); else openSignIn(); };
async function refreshLast() { const r = await send('hello', { token, session, installed: isStandalone(), ...visitInfo() }, true); if (r.ok) last = r.last || null; }
let homeTab = 'play';
function paintTabs(tab) { $$('#tabbar a, #topNav a[data-tab]').forEach((a) => { if (a.dataset.tab === tab) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); }); }
const onTab = (e) => {
  const a = e.target.closest('a[data-tab]'); if (!a) return; e.preventDefault();
  if (a.dataset.tab === 'rank') showBoard('home'); else showHome(a.dataset.tab);
};
$('#tabbar').addEventListener('click', onTab); $('#topNav').addEventListener('click', onTab);
function showHome(tab) {
  homeTab = tab === 'you' ? 'you' : tab === 'friends' && me ? 'friends' : 'play';
  show('home'); setHash(homeTab === 'play' ? '' : homeTab);
  paintTabs(homeTab);
  $('#homePlay').hidden = homeTab !== 'play'; $('#homeYou').hidden = homeTab !== 'you'; $('#homeFriends').hidden = homeTab !== 'friends';
  if (homeTab === 'you') paintYou();
  if (homeTab === 'friends') paintFriendsTab();
  const ab = $('#acctBtn');
  if (me) { ab.className = 'acct'; ab.innerHTML = `<span aria-hidden="true">${avatarFor(me.name.toLowerCase(), me.name)}</span>` + esc(me.name) + '<span class="sr">, your account</span>'; ab.removeAttribute('aria-label'); }
  else { ab.className = 'acct out'; ab.textContent = 'Sign in'; ab.removeAttribute('aria-label'); }
  const hadGame = lastGameSeen || load('lc-had-last') === '1' || (last && !last.mine);
  $('#home').classList.toggle('out', !me);
  $('#tabbar').hidden = !me; document.body.classList.toggle('has-tabs', !!me); $$('#topNav .tn-in').forEach((a) => { a.hidden = !me; });
  $('#greet').textContent = !me ? 'Card games with your friends' : hadGame ? 'Ready for a round?' : `Welcome, ${me.name}`;
  const gs = $('#greetSub'); gs.hidden = !!me && hadGame;
  gs.textContent = !me ? 'Free, no download, no password.' : 'Jump into a game, or play with friends.';
  $('#homeSteps').hidden = !!me || offline;
  $('#adminBtn').hidden = !(me && me.admin);
  paintFbDots();
  $('#homeErr').textContent = '';
  // signed out: the sign-in form sits right on the page instead of hiding behind a header button
  const authBox = $('#homeAuth');
  authBox.hidden = !!me; $('#newGameBox').hidden = !me;
  // the sign-in form lives in its sheet; Home's first-visit screen opens it (a sign-up waiting for its code reopens it)
  if (!$('#signin').contains($('#siForm'))) $('#siTitle').after($('#siForm'));
  paintKeepHome(); paintRewHome();
  if (rewardQueue.length) setTimeout(maybeShowReward, 600);
  const box = $('#rejoinBox');
  if (last && me && !last.mine) {
    const others = (last.players || []).filter((n) => n !== me.name);
    const chip = last.status === 'playing' ? (last.yourTurn ? 'Your turn' : `Round ${last.round || 1}`) : last.status === 'over' ? 'Round over' : 'In the lobby';
    const sub = others.length ? (last.status === 'playing' ? `Round ${last.round || 1} with ` : 'With ') + listNames(others.slice(0, 3)) + (others.length > 3 ? ` and ${others.length - 3} more` : '') : 'Just you so far';
    box.innerHTML = `<section class="rejoin2" aria-labelledby="rjT">
      <div class="rj-top"><span id="rjT" class="rj-eye">${last.status === 'playing' ? 'Still playing' : 'Your last table'}</span><span class="rj-chip ${last.yourTurn ? 'hot' : ''}">${esc(chip)}</span></div>
      <div class="rj-mid"><span class="rj-code">${esc(last.code)}</span><span class="stack-av" aria-hidden="true">${others.slice(0, 4).map((n) => avatarFor(n.toLowerCase(), n, { size: 'sm' })).join('')}</span></div>
      <p class="rj-sub">${esc(sub)}</p>
      <button class="btn gold block" id="rejoinBtn" style="min-height:52px;font-size:16px">${last.host && last.host !== me.name ? `Back to ${esc(last.host)}’s table` : 'Back to the table'}</button>
    </section>`;
    $('#rejoinBtn').onclick = () => openTable(last.code, 'rejoin');
  } else box.innerHTML = '';
  paintInvite();
  paintMyTable();
  // offline: only practice is possible
  $('#offlineBox').hidden = !offline;
  $('#lbh').closest('section').hidden = offline;
  if (offline) { $('#homeAuth').hidden = true; $('#newGameBox').hidden = true; box.innerHTML = ''; }
  $('#practiceRow').classList.toggle('hot', offline);
  paintInstall();
  if (!offline) loadHomeBoard();
  paintNow();
  if (homeTab === 'play') paintFriendStrip();
  if (me && homeTab === 'play' && load('lc-av-ask') === '1' && !$$('.sheet:not([hidden])').length) setTimeout(() => { if (view === 'home' && load('lc-av-ask') === '1') openAvatarPicker('signup'); }, 900);
}
$('#practiceRow').onclick = () => openPracticeSetup();
$('#haPractice').onclick = () => openPracticeSetup();

/* ---------- Home: one "Now" card, then short rows ----------
   The card shows the single most useful thing right now, with one gold button:
   a game you're in › an invite › your table with friends waiting › confirm your email › offline › Play now. */
let nowKind = null, homeRefs = null, lastGroup = null, nowSeen = '';
function homeKind() {
  if (offline) return 'offline';
  if (!me) return 'first';
  if (me.pending && emailOn) return 'confirm';
  if (last && !last.mine) return 'game';
  if (invitePeek) return 'invite';
  if (last && last.mine && last.players && last.players.length) return 'table';
  // friends (known from the last friends load, refreshed every paint): playing → join them; all offline → open your table
  const f = frData && Date.now() - frAt < 60000 ? frData : null;
  if (f && friendTables(f.friends).length) return 'friends';
  if (f && f.friends.length && !(last && last.mine) && !f.friends.some((x) => x.status !== 'offline')) return 'nobody';
  return 'play';
}
const HI = {
  people: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.5a3.5 3.5 0 0 1 0 7M21.5 20a6.5 6.5 0 0 0-4-6"/></svg>',
  play: '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13a1 1 0 0 0 1.5.9l10.4-6.5a1 1 0 0 0 0-1.8L9.5 4.6A1 1 0 0 0 8 5.5z"/></svg>',
  bot: ICON_BOT.replace('width="24" height="24"', 'width="20" height="20"'),
  kbd: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="6" width="18" height="12" rx="2"/><path d="M7 10h.01M11 10h.01M15 10h.01M7 14h10"/></svg>',
  wa: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a8.5 8.5 0 0 1-12.6 7.4L3 21l1.6-5.2A8.5 8.5 0 1 1 21 12z"/></svg>',
  off: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M2 8.8a15 15 0 0 1 4.2-2.6M10.7 5.1A15 15 0 0 1 22 8.8M5 12.9a10 10 0 0 1 5.2-2.7M12 18h.01M2 2l20 20"/></svg>',
  shield: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l7 3v5c0 4.5-3 8.5-7 10-4-1.5-7-5.5-7-10V6z"/><path d="M9 12l2 2 4-4"/></svg>',
};
const hrow = (id, ic, t, sub, extra) => `<button type="button" class="hrow" id="${id}"><span class="ic">${HI[ic]}</span><span class="t"><b>${t}</b>${sub ? `<span>${sub}</span>` : ''}</span>${extra || '<span class="hchev" aria-hidden="true">›</span>'}</button>`;
function paintNow() {
  if (view !== 'home' || homeTab !== 'play') return;
  const k = homeKind(); nowKind = k;
  const box = $('#nowBox'), rows = $('#homeRows'), played = myStats ? myStats.played : null;
  if (me && (!myStats || !myStats.at)) loadMyStats().then(() => { if (view === 'home') paintNow(); });
  const gw = $('#greet').parentElement;
  gw.hidden = !(k === 'play' && me);
  if (me) { $('#greet').textContent = welcomeName === me.name ? `Welcome, ${me.name}` : `Hi ${me.name}`; $('#greetSub').textContent = welcomeName === me.name ? `@${me.name} is yours.` : ''; $('#greetSub').hidden = welcomeName !== me.name; }
  let card = '', list = [], lines = '', links = true;
  if (k === 'first') {
    const fan = [['r7', 40, 18, -12], ['wW', 112, 2, 0], ['b2', 190, 18, 12]].map(([c, x, y, r]) => `<span style="position:absolute;left:${x}px;top:${y}px;transform:rotate(${r}deg)">${cardHTML(c, { w: 72 })}</span>`).join('');
    card = `<section class="hero1" aria-labelledby="h1T"><div class="fan3" aria-hidden="true">${fan}</div>
      <h1 id="h1T">Match colours.<br>Call “Last card!”<br>Win.</h1>
      <p>A quick card game for your phone. Free, nothing to install.</p>
      <button class="btn gold block h1b" id="h1Play">${HI.play}<span class="t"><b>Play now</b><span>With players online. Starts in seconds.</span></span></button>
      <button class="btn block h1b" id="h1Friends">${HI.people}<span class="t"><b>Play with friends</b><span>Send a link. They join with one tap.</span></span></button></section>
      <p class="h-note">${playFirst ? 'Just a username to start. No email needed to play.' : 'Username and email next, about 20 seconds.'}</p>`;
  } else if (k === 'offline') {
    card = `<section class="now calm" role="status"><p class="eye">${HI.off}You’re offline</p><h2>Practice while you wait</h2><p>Tables come back when you reconnect.</p><button class="btn gold block" id="nowGo">${HI.bot}Practice</button></section>`;
    links = false;
  } else if (k === 'confirm') {
    $('#keepHome').innerHTML = '';
    card = keepCardHTML('now');
    list = [hrow('rowPractice', 'bot', 'Practice', 'Works without confirming')];
    links = false;
  } else if (k === 'game') {
    const others = (last.players || []).filter((n) => n !== me.name);
    const chip = last.status === 'playing' ? (last.yourTurn ? '<span class="hot">Your turn</span>' : '') : '';
    const host = last.host && last.host !== me.name ? last.host : null;
    const where = last.status === 'playing' ? `Round ${last.round || 1}` : last.status === 'over' ? 'Between rounds' : 'In the lobby';
    card = `<section class="now" aria-labelledby="nowT"><p class="eye">${last.status === 'playing' ? 'Still playing' : 'Your last table'} ${chip}</p>
      <div class="nwho"><span class="stackav" aria-hidden="true">${others.slice(0, 3).map((n) => avatarFor(n.toLowerCase(), n)).join('')}</span><span><h2 id="nowT" style="font-size:22px">${host ? `${esc(host)}’s table` : `Table ${esc(last.code)}`}</h2><p>${where}${others.length ? ' · with ' + esc(listNames(others.slice(0, 3))) + (others.length > 3 ? ` +${others.length - 3}` : '') : ''}</p></span></div>
      <button class="btn gold block" id="nowGo">Back to the table</button></section>`;
  } else if (k === 'invite') {
    const i = invitePeek.info || {}, n = (i.players || []).length, st = i.status === 'lobby' ? 'in the lobby' : i.status === 'playing' ? `round ${i.round} is on` : 'between rounds';
    card = `<section class="now teal" aria-labelledby="nowT"><p class="eye">You’re invited</p><button class="x" id="nowX" type="button" aria-label="Dismiss ${esc(invitePeek.host)}’s invite">✕</button>
      <div class="nwho">${avatarFor(invitePeek.host.toLowerCase(), invitePeek.host, { size: 'md' })}<span><h2 id="nowT" style="font-size:22px">${esc(invitePeek.host)} is waiting for you</h2><p>${n} player${n === 1 ? '' : 's'} · ${st}</p></span></div>
      <button class="btn gold block" id="nowGo">Join ${esc(invitePeek.host)}’s table</button></section>`;
  } else if (k === 'table') {
    const ps = last.players || [];
    card = `<section class="now" aria-labelledby="nowT"><p class="eye">Your table is open</p>
      <div class="nwho"><span class="stackav" aria-hidden="true">${ps.slice(0, 3).map((n) => avatarFor(n.toLowerCase(), n)).join('')}</span><span><h2 id="nowT" style="font-size:22px">${esc(listNames(ps.slice(0, 3)))}${ps.length > 3 ? ` +${ps.length - 3}` : ''} ${ps.length === 1 ? 'is' : 'are'} waiting</h2><p>${last.status === 'playing' ? `Round ${last.round || 1} is on` : 'Deal when you’re back'}</p></span></div>
      <button class="btn gold block" id="nowGo">Go to your table</button></section>`;
  } else if (k === 'friends') {
    const t = friendTables(frData.friends)[0], mid = t.status === 'playing';
    const who = t.players.slice(0, 3).map((p) => esc(p.name)).join(', ') + (t.players.length > 3 ? ` +${t.players.length - 3}` : '');
    card = `<section class="now live" aria-labelledby="nowT"><p class="eye">Friends playing now</p>
      <div class="nwho"><span class="stackav" aria-hidden="true">${t.players.slice(0, 3).map((p) => avatarFor(p.key, p.name, { av: p.av })).join('')}</span><span><h2 id="nowT" style="font-size:22px">${t.pn ? `${esc(t.friends[0].name)}’s game` : `${esc(t.host || t.friends[0].name)}’s table`}</h2><p>${who} · ${mid ? `round ${t.round || 1}` : t.status === 'over' ? 'between rounds' : 'about to start'}</p></span></div>
      ${t.full ? '<p class="note" style="margin:0">The table is full right now.</p>' : mid ? `<button class="btn gold block" data-frin="${esc(t.code)}">Count me in</button><button class="btn block" data-frwatch="${esc(t.code)}">Watch</button>` : `<button class="btn gold block" data-frjoin="${esc(t.code)}">Join</button>`}</section>`;
  } else if (k === 'nobody') {
    const n = frData.friends.length;
    card = `<section class="now" aria-labelledby="nowT"><p class="eye">Your ${n === 1 ? 'friend is' : n + ' friends are'} offline</p><h2 id="nowT">Open your table</h2>
      <p>We’ll ping your friends. The link works for anyone new too.</p>
      <button class="btn gold block" id="nowGo">Open table and ping friends</button><p class="err" id="nowErr" role="alert"></p></section>`;
  } else {
    card = `<section class="now" aria-labelledby="nowT"><p class="eye">Play now</p><h2 id="nowT">Jump into a game</h2>
      <p>${played === 0 ? 'You’ll sit with players online. A game takes about 5 minutes.' : 'A game in seconds with players online.'}</p>
      <button class="btn gold block" id="nowGo">${HI.play}Play now</button><p class="err" id="nowErr" role="alert"></p></section>`;
  }
  if (k === 'friends' || k === 'nobody') {
    list.push(hrow('rowPlayNow', 'play', 'Play now', 'With players online, in seconds'));
    if (k === 'friends') list.push(hrow('rowFriends', 'people', 'Open your table', 'Your friends get a ping'));
    list.push(hrow('rowPractice', 'bot', 'Practice', 'Against the computer, even offline'));
  } else if (['play', 'game', 'invite'].includes(k)) {
    const open = !!(last && last.mine);
    list.push(`<div class="hrow-wrap">${hrow('rowFriends', 'people', frData && frData.friends.length ? 'Open your table' : 'Play with friends', open ? 'Your table is open · waiting for friends' : frData && frData.friends.length ? 'Your friends get a ping' : 'Send a link. They join with one tap.', ' ')}<a class="wa-sq" id="rowWa" href="${waHref(shareText(me.name, tagLink(myLink(), 'whatsapp')))}" target="_blank" rel="noopener" aria-label="Send your link on WhatsApp">${HI.wa}</a></div>`);
    list.push(hrow('rowPractice', 'bot', 'Practice', 'Against the computer, even offline'));
  } else if (k === 'table') {
    list.push(hrow('rowPlayNow', 'play', 'Play now instead', 'A game with players online'), hrow('rowPractice', 'bot', 'Practice', 'Learn the cards, no one watching'));
  }
  // slim lines, only when they've been earned
  if (k === 'play' && me) {
    if (needsKeep() && emailOn && !me.pending) {
      const w = myStats && myStats.wins;
      lines += `<button type="button" class="hline gold" id="lineKeep">${HI.shield}<span class="t"><b>${w ? `Keep your ${w} win${w === 1 ? '' : 's'} safe` : `Keep @${esc(me.name)} yours`}</b><span>Add an email so ${w ? 'they follow' : 'it follows'} you to any phone. Unlocks friend rewards too.</span></span><span class="hchev" aria-hidden="true">›</span></button>`;
    }
    const f = null; // friend rewards moved to You (UX audit Dec 14): Home keeps one thing to do now
    if (f && f.email && (played > 0 || f.n > 0)) {
      const pill = (t) => `<span class="pwbtn mini">${BOLT}${t}</span>`;
      if (!f.level) lines += `<button type="button" class="hline" id="lineRew">${miniBack('midnight', 30)}<span class="t"><b>Bring a friend, unlock ${pill('Swap')}</b><span>${f.n} / ${f.next ? f.next.n : 1} · a friend counts after their first game</span></span><span class="hchev" aria-hidden="true">›</span></button>`;
      else {
        const mine = POWERS_BY_LVL[f.level.id].map((x) => POWER_INFO[x].name), left = f.next ? f.next.n - f.n : 0;
        lines += `<button type="button" class="hline" id="lineRew">${miniBack(f.back, 30)}<span class="t"><b>${esc(f.level.name)} ${badgeHTML(f.level.id)} ${pill(f.next ? `${mine[mine.length - 1]} ready` : 'Double ready')}</b>${f.next ? `<span class="bar" aria-hidden="true"><i style="width:${Math.round((100 * f.n) / f.next.n)}%"></i></span><span>${left} more friend${left === 1 ? '' : 's'} unlock${left === 1 ? 's' : ''} ${POWER_INFO[LVL_POWER[f.next.id]].name}</span>` : '<span>Every power unlocked</span>'}</span><span class="hchev" aria-hidden="true">›</span></button>`;
      }
    }
    if (played >= 3 && !$('#installBox').hidden) lines += `<div class="hline plain"><img src="/icons/icon-192.png" alt="" width="30" height="30" style="border-radius:8px"><span class="t"><b>Get the app</b><span>Full screen, opens in a tap</span></span><button type="button" class="btn sm light" id="lineInstall">Install</button><button type="button" class="install-x" id="lineInstallX" aria-label="Not now" style="position:static">✕</button></div>`;
  }
  box.innerHTML = card; box.dataset.kind = k;
  rows.innerHTML = (list.length ? `<div class="hrows">${list.join('')}</div>` : '') + lines +
    (links ? `<div class="hlinks">${k === 'first' ? `<button type="button" id="linkPractice">${HI.bot}Practice first</button>` : ''}<button type="button" id="linkCode">${HI.kbd}Join with code</button></div>` : '');
  if (k === 'confirm') wireKeepCard('now');
  // wiring
  const on = (id, f) => { const el = $('#' + id); if (el) el.onclick = f; };
  on('h1Play', () => { track('first_visit_tapped', { choice: 'play_now' }); needSignIn(INTENTS.play_now); authIntent = 'play_now'; });
  on('h1Friends', () => { track('first_visit_tapped', { choice: 'friends' }); needSignIn(INTENTS.friends); authIntent = 'friends'; });
  on('nowGo', (e) => {
    const b = e.currentTarget;
    if (k === 'offline') openPracticeSetup();
    else if (k === 'game') openTable(last.code, 'rejoin');
    else if (k === 'invite') openTable(invitePeek.code, 'invite_card');
    else if (k === 'table' || k === 'nobody') createTable(k === 'nobody' ? 'friends' : 'home', b);
    else playNow('home', b);
  });
  on('nowX', () => { clearInvite(); paintNow(); });
  on('rowFriends', (e) => createTable('home', e.currentTarget));
  on('rowWa', () => { shared('whatsapp', 'home', myLink()); createTable('whatsapp'); });
  on('rowRematch', () => { const b = $('#rematchBtn'); if (b) b.click(); });
  on('rowPractice', () => openPracticeSetup());
  on('rowPlayNow', (e) => playNow('home', e.currentTarget));
  on('linkPractice', () => openPracticeSetup());
  on('linkCode', () => $('#joinOpen').click());
  on('lineKeep', () => openKeep('home'));
  on('lineRew', () => { store('lc-rew-seen', '1'); track('rewards_card_tapped', { friends: homeRefs ? homeRefs.n : 0, email: true, from: 'home_line' }); openRewards(); });
  on('lineInstall', () => $('#installBtn').click());
  on('lineInstallX', () => { $('#installX').click(); paintNow(); });
  if (nowSeen !== k) { nowSeen = k; track('home_now_shown', { kind: k }); }
  // a sign-up waiting for its code (the page reloaded): straight back to the code
  if (k === 'first' && !paintNow.restored && $('#signin').hidden && emailOn) { // emailOn is known once the server has answered
    paintNow.restored = true;
    let su = null; try { su = JSON.parse(sessionStorage.getItem('lc-su') || 'null'); } catch (e) {}
    if (su && Date.now() - su.at < 10 * 60000) openSignIn();
  }
}

/* ---------- offline ---------- */
let offline = false;
function setOffline(v) { if (offline === v) return; offline = v; if (view === 'home') showHome(); }
window.addEventListener('offline', () => setOffline(true));
window.addEventListener('online', () => { if (socket.connected) setOffline(false); });
setTimeout(() => { if (!socket.connected && (!navigator.onLine || typeof io !== 'function')) { offline = true; if (view === 'home' || !ready) showHome(); } }, 2500);

/* ---------- install as an app ---------- */
let installEvt = null;
const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; paintInstall(); });
window.addEventListener('appinstalled', () => { track('app_installed', { platform: platformName() }); installEvt = null; store('lc-install', 'done'); paintInstall(); });
function paintInstall() {
  const show = !standalone() && !load('lc-install') && (!!installEvt || isIOS());
  $('#installBox').hidden = !show;
}
$('#installBtn').onclick = async () => {
  if (installEvt) { installEvt.prompt(); const r = await installEvt.userChoice.catch(() => null); if (r && r.outcome === 'accepted') store('lc-install', 'done'); installEvt = null; paintInstall(); }
  else if (isIOS()) { closeSheets(); $('#iosInstall').hidden = false; }
};
$('#installX').onclick = () => { store('lc-install', 'dismissed'); paintInstall(); };
if ('serviceWorker' in navigator) window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));

/* ---------- your-turn alerts ---------- */
function pushSupported() { return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && (!isIOS() || standalone()); }
function b64ToBytes(b64) { const p = '='.repeat((4 - (b64.length % 4)) % 4); const raw = atob((b64 + p).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(raw, (c) => c.charCodeAt(0)); }
async function enablePush() {
  if (!pushSupported()) return false;
  try {
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') return false;
    const reg = await navigator.serviceWorker.ready;
    const k = await send('vapid', {}, true);
    if (!k.ok || !k.key) return false;
    const sub = (await reg.pushManager.getSubscription()) || (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(k.key) }));
    const r = await send('pushSub', { sub: sub.toJSON(), fresh: load('lc-push') !== 'on', from: view === 'admin' ? 'admin' : view === 'game' ? (G && G.status === 'over' ? 'round_over' : 'menu') : 'home' }, true);
    if (r.ok) store('lc-push', 'on');
    return !!r.ok;
  } catch (e) { return false; }
}
// keep the server's copy of this phone's alert address up to date (it changes, and accounts can switch)
async function syncPush() {
  if (!pushSupported() || Notification.permission !== 'granted' || load('lc-push') !== 'on' || !me) return;
  try { const reg = await navigator.serviceWorker.ready; const sub = await reg.pushManager.getSubscription(); if (sub) send('pushSub', { sub: sub.toJSON() }, true); else enablePush(); } catch (e) {}
}
$('#alertBtn').onclick = async () => {
  if (load('lc-push') === 'on' && Notification.permission === 'granted') {
    store('lc-push', 'off');
    try { const reg = await navigator.serviceWorker.ready; const sub = await reg.pushManager.getSubscription(); if (sub) await sub.unsubscribe(); } catch (e) {}
  } else if (!(await enablePush())) toast(Notification.permission === 'denied' ? 'Alerts are blocked in your browser settings for this site.' : 'Couldn’t turn on alerts.');
  renderMenu();
};
$('#approveBtn').onclick = () => send('setting', { key: 'approve' });
async function loadHomeBoard() {
  const r = await send('leaderboard', { game: 'all', period: 'all', limit: 5 }, true);
  if (!r.ok) return;
  for (const x of r.rows || []) noteAv(x.name, x.av);
  const mine = r.mine, top = r.rows;
  const lead = top[0];
  $('#myRank').hidden = !mine && (!me || !top.length);
  $('#myRank').innerHTML = mine
    ? `<b>#${mine.rank}</b><span>You · <strong style="color:var(--ink)">${mine.wins} win${mine.wins === 1 ? '' : 's'}</strong> in ${mine.played} game${mine.played === 1 ? '' : 's'}${lead && lead.name !== mine.name ? `<br>${lead.wins - mine.wins === 0 ? 'Level with ' + esc(lead.name) : (lead.wins - mine.wins) + ' behind ' + esc(lead.name)}` : mine.rank === 1 ? '<br>You’re on top' : ''}</span>`
    : `<span>${me ? 'Finish a round to get on the board.' : 'Sign in and finish a round to get on the board.'}</span>`;
  $('#topList').innerHTML = top.length ? top.map((x) => `<li class="${x.me ? 'me' : ''}"><span class="rk">${x.rank}</span><span class="nm">${esc(x.name)}${x.me ? ' (you)' : ''}${x.online ? ONDOT : ''}</span><span class="w">${x.wins}</span></li>`).join('') : `<li><span class="nm" style="color:var(--muted)">No wins yet. ${me ? 'Finish a round to be first.' : 'Sign in and finish a round to be first.'}</span></li>`;
}
/* ---------- one table, one link: saylastcard.com/t/<you> ---------- */
function slugFor(name) { return String(name || '').trim().replace(/\s+/g, ' ').toLowerCase().replace(/ /g, '-'); }
function myLink() { return me ? location.origin + '/t/' + encodeURIComponent(me.slug || slugFor(me.name)) : ''; }
function shareText(host, link) { return `Come play Last Card with ${host}. Tap to join: ${link}`; }
function waHref(text) { return 'https://wa.me/?text=' + encodeURIComponent(text); }
function paintMyTable() {
  if (!me) return;
  const link = myLink(), open = !!(last && last.mine);
  $('#myLink').innerHTML = esc(location.host) + '/t/<b>' + esc(me.slug || slugFor(me.name)) + '</b> · same link every time';
  $('#waBtn').href = waHref(shareText(me.name, tagLink(link, 'whatsapp')));
  const st = $('#mtStatus'); st.classList.toggle('open', open); st.classList.toggle('wait', !connReady);
  st.lastElementChild.textContent = !connReady ? 'Connecting' : open ? (last.players && last.players.length ? `Open · ${last.players.length + 1} at the table` : 'Open · waiting for friends') : 'Not open yet';
  $('#newGameBox').classList.toggle('closed', !open);
  $('#createLbl').textContent = open ? 'Go to your table' : 'Open table';
  paintLastGame();  paintNow();
}
// your last game: the people you played with most recently, one tap from a rematch
// grey rows in the shape of what's coming, so nothing jumps when it arrives
const SK = {
  lastGame: () => `<section class="lastgame sk-wrap" aria-busy="true" aria-label="Loading your last game"><span class="sk" style="width:140px;height:12px"></span><div class="lg-who"><span class="sk" style="width:84px;height:40px;border-radius:999px"></span><div style="flex:1;display:flex;flex-direction:column;gap:8px"><span class="sk" style="height:14px"></span><span class="sk" style="width:65%;height:12px"></span></div></div><span class="sk" style="height:50px;border-radius:14px"></span></section>`,
  rows: (n, h) => Array.from({ length: n }, (_, i) => `<li class="sk-row" aria-hidden="true" style="min-height:${h || 52}px"><span class="sk" style="width:36px;height:36px;border-radius:999px"></span><span class="sk" style="width:${[120, 90, 140, 100, 80, 110][i % 6]}px;height:14px"></span><span style="flex:1"></span><span class="sk" style="width:48px;height:14px"></span></li>`).join(''),
};
var lastGameSeen = false;
async function paintLastGame() {
  const box = $('#lastGameBox');
  if (!me || offline) { box.innerHTML = ''; return; }
  if (!box.innerHTML.trim() && (lastGameSeen || load('lc-had-last') === '1')) box.innerHTML = SK.lastGame();
  const r = await send('mates', {}, true);
  if (r.ok) { lastGameSeen = !!r.list.length; store('lc-had-last', r.list.length ? '1' : ''); }
  if (!r.ok && box.querySelector('.sk-wrap')) box.innerHTML = '';
  const place = (first) => { const ng = $('#newGameBox'); ng.classList.toggle('soft', first && !(last && last.mine)); if (first) ng.before(box); else ng.after(box); };
  if (view !== 'home' || !r.ok || !r.list.length) { if (r.ok) { box.innerHTML = ''; place(false); if (lastGroup) { lastGroup = null; paintNow(); } } return; }
  const top = r.list[0].last, group = r.list.filter((m) => top - m.last < 3 * 3600_000).slice(0, 5);
  const here = new Set(last && last.players ? last.players : []);
  if (group.every((m) => here.has(m.name))) { box.innerHTML = ''; place(false); if (lastGroup) { lastGroup = null; paintNow(); } return; }
  lastGroup = { names: group.map((m) => m.name), online: group.filter((m) => m.online).length }; setTimeout(paintNow, 0);
  place(true);
  const names = group.map((m) => m.name);
  box.innerHTML = `<section class="lastgame" aria-labelledby="lgT">
    <div class="lg-top"><h2 class="lg-h" id="lgT">Last game · ${esc(daysAgoText(top))}</h2>${group.some((m) => m.online) ? `<span style="font-size:13px;font-weight:700;color:var(--ok)">${group.filter((m) => m.online).length} online now</span>` : ''}</div>
    <div class="lg-who"><span class="stack" aria-hidden="true">${group.slice(0, 3).map((m) => avatarFor(m.key, m.name)).join('')}</span><b>${esc(listNames(names.slice(0, 3)))}${names.length > 3 ? ` +${names.length - 3}` : ''}</b></div>
    <button class="btn rematch block" id="rematchBtn">Rematch: open table and ping ${group.length === 1 ? esc(names[0]) : 'all ' + group.length}</button>
  </section>`;
  // open the table first, then ping everyone at once (not one by one)
  $('#rematchBtn').onclick = async () => {
    const b = $('#rematchBtn');
    track('rematch_tapped', { people: group.length });
    const r = await withBusy(b, 'Opening your table…', async () => ({ ok: await createTable('rematch') }));
    if (!r.ok) return;
    const res = await Promise.all(group.map((m) => send('ping', { key: m.key }, true)));
    const n = res.filter((x) => x.ok).length;
    toast(n ? `Pinged ${n === group.length ? (n === 1 ? names[0] : 'all ' + n) : n}. They’ll get a buzz.` : 'Your table is open.', n ? 'win' : '');
  };
}
const YI = {
  fr: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18 14.2A6.5 6.5 0 0 1 21.5 20"/></svg>',
  rew: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 2L4 14h7l-1 8 9-12h-7z"/></svg>',
  fb: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/></svg>',
  mail: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/></svg>',
  code: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="6" width="18" height="12" rx="2"/><path d="M7 10h.01M11 10h.01M15 10h.01M7 14h10"/></svg>',
  bot: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="8" width="16" height="12" rx="3"/><path d="M12 4v4M9 13h.01M15 13h.01"/></svg>',
  book: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5v14zM20 17v4H6.5"/></svg>',
  adm: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/></svg>',
};
const CHEV_S = '<svg class="ychev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>';
function yRow(id, ic, t, sub, extra) { return `<button type="button" id="${id}"><span class="yi">${YI[ic]}</span><span class="yt"><b>${t}</b>${sub ? `<span>${sub}</span>` : ''}</span>${extra || ''}${CHEV_S}</button>`; }
function paintYou() {
  const box = $('#homeYou');
  if (!me) {
    box.innerHTML = `<div class="you-head"><span class="av lg">?</span><div><h1>Not signed in</h1><span>Pick a username to keep your wins.</span></div></div>
      <button class="btn gold block" id="youSignIn" style="min-height:56px">Sign in or pick a username</button>
      <nav class="you-list" aria-label="More">${yRow('youCode', 'code', 'Join with a code', 'For a friend’s 4-letter code')}${yRow('youPractice', 'bot', 'Practice vs computer', 'Any time, even offline')}${yRow('youRules', 'book', 'How to play', '2-minute rules')}</nav>`;
  } else {
    const how = me.protect === 'email' ? 'Signs in with a code to your email' : me.protect === 'pin' ? 'Signs in with a PIN' : 'Not protected yet';
    const pushOk = pushSupported(), pushOn = pushOk && Notification.permission === 'granted' && load('lc-push') === 'on';
    const tog = (id, on, label) => `<button type="button" class="ytog" id="${id}" role="switch" aria-checked="${on}" aria-label="${label}"><i></i></button>`;
    box.innerHTML = `<div class="you-head"><button type="button" class="you-avbtn" id="youAv" aria-label="Change your avatar">${avatarFor(me.name.toLowerCase(), me.name, { size: 'lg' })}<span class="pen">${FR_IC.pen}</span></button><div><h1>${esc(me.name)} <span id="yBadge"></span></h1><span id="yHow">${how}</span></div></div>
      <div class="ystats" id="yStats" aria-busy="true">${['Wins', 'Games', 'Win rate', 'Rank'].map((l) => `<div class="ystat"><b><span class="sk" style="width:34px;height:20px"></span></b><span>${l}</span></div>`).join('')}</div>
      ${needsKeep() ? `<div class="keep-card"><span class="t"><b>Keep @${esc(me.name)} yours</b><span>${emailOn ? 'Add your email to sign in on any phone.' : 'Pick a PIN to sign in on another phone.'}</span></span><button type="button" class="btn sm light" id="youEmail">${emailOn ? 'Add email' : 'Pick a PIN'}</button></div>` : ''}
      <h2 class="ygrp">Friends and rewards</h2>
      <nav class="you-list" aria-label="Friends and rewards">
        ${yRow('youFriends', 'fr', 'Friends', '<span id="yFrN">See who’s playing</span>')}
        ${yRow('youRew', 'rew', 'Rewards', '<span id="yRewSub">Bring friends, earn powers</span>', load('lc-rew-new') === '1' ? '<span class="ydot" aria-label="New"></span>' : '')}
        <button type="button" id="yBack"><span class="yi yi-back" id="yBackMini">${miniBack('classic', 22)}</span><span class="yt"><b>Card back</b><span id="yBackName">Classic</span></span>${CHEV_S}</button>
      </nav>
      <h2 class="ygrp">Alerts and privacy</h2>
      <div class="you-list yset">
        ${pushOk ? `<div class="yrow"><span class="yt"><b>Your turn</b><span>When the app is closed</span></span>${tog('youPush', pushOn, 'Your turn alerts')}</div>` : ''}
        <div class="yrow"><span class="yt"><b>Friends open a table</b><span>At most 3 a day from each friend</span></span>${tog('youFrPing', true, 'Pings when friends open a table')}</div>
        <div class="yrow"><span class="yt"><b>Show when I’m online</b><span>Friends can see you and join</span></span>${tog('youShow', true, 'Show when I’m online')}</div>
        <div class="yrow"><b>Sounds</b>${tog('youSnd', Snd.on, 'Sounds')}</div>
      </div>
      <h2 class="ygrp">Help</h2>
      <nav class="you-list" aria-label="Help">
        ${yRow('youRules', 'book', 'How to play', '')}
        ${yRow('youFb', 'fb', 'Ideas &amp; problems', fbUnread ? `${fbUnread} new repl${fbUnread === 1 ? 'y' : 'ies'}` : '', fbUnread ? '<span class="ydot" aria-label="New"></span>' : '')}
        ${me.admin ? yRow('youAdmin', 'adm', 'Admin', 'Tables, numbers, messages') : ''}
      </nav>
      <button class="linkbtn yout" id="youSwitch">Sign out</button>`;
    send('leaderboard', { game: 'all', period: 'all', limit: 1 }, true).then((r) => {
      const el = $('#yStats'); if (!el || !r.ok) return;
      const m = r.mine || { wins: 0, played: 0 };
      const v = [m.wins || 0, m.played || 0, m.played ? Math.round((100 * m.wins) / m.played) + '%' : '–', m.rank ? '#' + m.rank : '–'];
      el.removeAttribute('aria-busy');
      el.querySelectorAll('.ystat b').forEach((b, i) => { b.textContent = v[i]; });
    });
  }
  if (me) paintFriends();
  const yb = $('#yBack'); if (yb) yb.onclick = () => openBacks();
  if (me) {
    const ya = $('#youAv'); if (ya) ya.onclick = () => openAvatarPicker('profile');
    const yf = $('#youFriends'); if (yf) yf.onclick = () => showHome('friends');
    const yr = $('#youRew'); if (yr) yr.onclick = () => { track('rewards_opened', { from: 'you' }); openRewards(); };
    send('profile', {}, true).then((r) => {
      if (!r.ok || view !== 'home' || homeTab !== 'you') return;
      const p = r.profile, sh = $('#youShow'), pg = $('#youFrPing'), n = $('#yFrN');
      if (n) n.textContent = p.friends ? `${p.friends} friend${p.friends === 1 ? '' : 's'}` : 'Add people you played with';
      // switches flip at once and flip back (with a note) only if the server says no
      const flip = (el, key) => { el.onclick = async () => { const on = el.getAttribute('aria-checked') !== 'true'; el.setAttribute('aria-checked', String(on)); const x = await send('setProfile', { [key]: !on }, true); if (!x.ok) { el.setAttribute('aria-checked', String(!on)); toast(x.error || 'Couldn’t save that. Try again.'); } }; };
      if (sh) { sh.setAttribute('aria-checked', String(!p.hideOnline)); flip(sh, 'hideOnline'); }
      if (pg) { pg.setAttribute('aria-checked', String(!p.pingsOff)); flip(pg, 'pingsOff'); }
    });
  }
  const sn = $('#youSnd'); if (sn) sn.onclick = () => { Snd.on = !Snd.on; store('lc-sound', Snd.on ? 'on' : 'off'); sn.setAttribute('aria-checked', String(Snd.on)); $('#soundBtn').setAttribute('aria-pressed', String(Snd.on)); if (Snd.on) Snd.play('turn'); };
  const pu = $('#youPush'); if (pu) pu.onclick = async () => {
    if (pu.getAttribute('aria-checked') === 'true') { store('lc-push', 'off'); try { const reg = await navigator.serviceWorker.ready; const sub = await reg.pushManager.getSubscription(); if (sub) await sub.unsubscribe(); } catch (e) {} }
    else if (!(await enablePush())) toast(Notification.permission === 'denied' ? 'Alerts are blocked in your browser settings for this site.' : 'Couldn’t turn on alerts.');
    pu.setAttribute('aria-checked', String(Notification.permission === 'granted' && load('lc-push') === 'on'));
  };
  const on = (id, fn) => { const el = $('#' + id); if (el) el.onclick = fn; };
  on('youSignIn', () => openSignIn());
  on('youEmail', () => openKeep('you'));
  on('youFb', () => showFeedback('home'));
  on('youCode', () => $('#joinOpen').click());
  on('youPractice', () => openPracticeSetup());
  on('youRules', () => { closeSheets(); $('#howto').hidden = false; });
  on('youAdmin', () => showAdmin());
  on('youSwitch', async () => { await switchUser(); showHome(); });
}
$('#inviteBtn').onclick = () => needSignIn(async () => { if (await createTable('invite')) openInviteSheet(); });
$('#waBtn').onclick = (e) => {
  if (!me) { e.preventDefault(); needSignIn(() => {}); return; }
  shared('whatsapp', 'home', myLink()); createTable('whatsapp');
};
$('#copyMine').onclick = () => needSignIn(() => { shared('copy', 'home', myLink()); copyLink(tagLink(myLink(), 'copy')); createTable('copy'); });

// the invite sheet: WhatsApp, other apps, copy, QR, and people you've played with
let matesCache = null;
async function openInviteSheet(from = 'sheet') {
  if (!G) return;
  const link = inviteLink(), host = G.home ? G.home.name : G.pn && me ? me.name : nameOf(G.host), mineTable = G.home && me && G.home.slug === (me.slug || slugFor(me.name));
  const text = shareText(host, tagLink(link, 'whatsapp'));
  const card = $('#isCard');
  card.innerHTML = `<span class="grab" aria-hidden="true"></span>
    <button class="iconbtn sheet-close" data-close="inviteSheet" aria-label="Close"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    <h2 id="isT">${G.pn ? 'Bring a friend to this game' : mineTable ? 'Invite to your table' : `Invite to ${esc(host)}’s table`}</h2>${G.pn ? '<p class="note" style="margin:-4px 0 0">They take a seat from a player online when the round ends.</p>' : ''}
    <div class="is-msg">${esc(host)}’s Last Card table is open. Tap to sit down: <b>${esc(link.replace(/^https?:\/\//, ''))}</b></div>
    <a class="btn wa block" id="isWa" href="${esc(waHref(text))}" target="_blank" rel="noopener"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a8.5 8.5 0 0 1-12.6 7.4L3 21l1.6-5.2A8.5 8.5 0 1 1 21 12z"/></svg>Send on WhatsApp</a>
    <div class="is-grid">
      <button class="btn" id="isShare" type="button" ${navigator.share ? '' : 'hidden'}>${ICON.share}Other apps</button>
      <button class="btn" id="isCopy" type="button"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/></svg>Copy link</button>
      <button class="btn" id="isQrBtn" type="button" aria-expanded="false"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><path d="M14 14h3v3M21 14v7h-7"/></svg>QR code</button>
    </div>
    <div class="is-qr" id="isQr" hidden><img alt="QR code for ${esc(link)}" src="/qr.svg?u=${encodeURIComponent(tagLink(link, 'qr'))}"><p class="note" style="margin:0">Friends in the room can point their camera here.</p></div>
    <div id="isMates"></div>`;
  closeSheets(); $('#inviteSheet').hidden = false;
  $('#isWa').onclick = () => shared('whatsapp', from, link);
  $('#isShare').onclick = async () => { try { await navigator.share({ title: 'Last Card', text: `${host}’s Last Card table is open. Tap to sit down.`, url: tagLink(link, 'share') }); shared('share_sheet', from, link); } catch (e) {} };
  $('#isCopy').onclick = () => { shared('copy', from, link); copyLink(tagLink(link, 'copy')); };
  $('#isQrBtn').onclick = () => { const q = $('#isQr'); q.hidden = !q.hidden; $('#isQrBtn').setAttribute('aria-expanded', String(!q.hidden)); if (!q.hidden) shared('qr', from, link); };
  if (!me) return;
  if (load('lc-had-last') === '1') $('#isMates').innerHTML = `<p class="is-h">Played with recently</p><ul class="mates" aria-busy="true">${SK.rows(3, 52)}</ul>`;
  const r = await send('mates', {}, true);
  if (!r.ok || !r.list.length || $('#inviteSheet').hidden) { if ($('#isMates')) $('#isMates').innerHTML = ''; return; }
  const here = new Set((G.players || []).map((p) => p.name));
  const list = r.list.filter((m) => !here.has(m.name)).slice(0, 6);
  if (!list.length) { $('#isMates').innerHTML = ''; return; }
  $('#isMates').innerHTML = `<p class="is-h">Played with recently</p><ul class="mates">${list.map((m) => `<li>${avatarFor(m.key, m.name)}<span class="t"><b>${esc(m.name)}</b><span>${m.online ? 'Online now' : 'Played ' + esc(daysAgoText(m.last))}</span></span><button class="ping" type="button" data-ping="${esc(m.key)}">Ping</button></li>`).join('')}</ul>`;
  $$('#isMates [data-ping]').forEach((b) => { b.onclick = async () => {
    const x = await withBusy(b, 'Pinging…', () => send('ping', { key: b.dataset.ping }));
    if (x.ok) { b.textContent = 'Pinged'; b.classList.add('done'); b.disabled = true; }
  }; });
}
function daysAgoText(t) { const d = Math.floor((Date.now() - t) / 864e5); return d <= 0 ? 'today' : d === 1 ? 'yesterday' : d < 7 ? d + ' days ago' : d < 14 ? 'last week' : Math.round(d / 7) + ' weeks ago'; }

// someone opened your link or knocked: the lobby lists them live
const arrivals = new Map(); // key -> { name, at }
function arrivalsHTML() {
  const now = Date.now();
  for (const [k, a] of arrivals) if (now - a.at > 5 * 60_000 || (G && G.players.some((p) => a.name && p.name === a.name))) arrivals.delete(k);
  if (!arrivals.size) return '';
  return `<ul class="arrivals" aria-live="polite">${[...arrivals.values()].map((a) => `<li><span class="ghost" aria-hidden="true">${a.name ? esc(a.name[0].toUpperCase()) : '?'}</span><span class="t"><b>${a.name ? esc(a.name) : 'Someone'}</b><span>Opened the link · getting ready</span></span><span class="dots" aria-hidden="true"><i></i><i></i><i></i></span></li>`).join('')}</ul>`;
}

// a personal link: the owner's table if it's open, otherwise a page to tell them you're here
let knockPoll = null;
async function openHome(slug, via = 'link') {
  clearInterval(knockPoll); knockPoll = null;
  joinVia = via;
  const r = await send('openHome', { slug, via, ...openMeta('t/' + String(slug).toLowerCase()) }, true);
  if (!r.ok) { showHome(); toast(r.error || 'Couldn’t open that link.'); return; }
  if (r.unknown) { showHome(); toast('That link doesn’t match a player. Check it with your friend.'); return; }
  if (r.exists && r.seated) { enterGame(r.code); return; }
  if (r.exists) { showInvite(r.info); return; }
  if (r.host.mine) { if (me) { if (!(await createTable('own_link'))) showHome(); } else { showHome(); } return; }
  showKnock(r.host);
}
function showKnock(host) {
  keepSignInForm(); noteRef(host.name); // their table is closed, but signing up from here still credits them
  show('invite'); history.replaceState(null, '', '/t/' + encodeURIComponent(host.slug));
  const body = $('#inviteBody');
  body.innerHTML = `<a class="logo" href="/" style="flex-grow:0">Last <span>Card</span></a>
    <div class="knock-hero">${avatarFor(host.slug.replace(/-/g, ' '), host.name, { size: 'lg' })}
      <h1>${esc(host.name)}’s table</h1>
      <span class="knock-pill">${host.online ? `${esc(host.name)} is online, not at the table yet` : 'Not open right now'}</span></div>
    <section class="knock-card" aria-labelledby="kcT">
      <p id="kcT" style="font-weight:800;font-size:17px">Up for a game?</p>
      <p class="note" style="font-size:15px;color:var(--soft)" id="kcNote">We’ll tell ${esc(host.name)} you’re here. When the table opens, this page takes you in.</p>
      <button class="btn gold block" id="knockBtn" style="min-height:56px;font-size:17px">Tell ${esc(host.name)} I’m in</button>
    </section>
    <p class="note" style="text-align:center">This link always leads to ${esc(host.name)}’s table. It never expires.</p>
    <div class="inv-foot">
      <button class="linkbtn" id="kPractice" style="align-self:center">Practice while you wait</button>
      <button class="linkbtn" id="kHome" style="align-self:center;color:var(--soft)">${me ? 'Go to my own table' : 'Go to home'}</button>
    </div>`;
  $('#kPractice').onclick = () => { showHome(); openPracticeSetup(); };
  $('#kHome').onclick = () => showHome();
  $('#knockBtn').onclick = async () => {
    const b = $('#knockBtn');
    const r = await withBusy(b, 'Knocking…', () => send('knock', { slug: host.slug }));
    if (!r.ok) return;
    b.disabled = true;
    b.textContent = `${host.name} knows you’re here`;
    $('#kcNote').textContent = `Keep this page open. You’ll go to the table as soon as ${host.name} opens it.`;
    // check every 8 seconds for 10 minutes
    let tries = 0; clearInterval(knockPoll);
    knockPoll = setInterval(async () => {
      if (view !== 'invite' || ++tries > 75) { clearInterval(knockPoll); knockPoll = null; return; }
      const x = await send('openHome', { slug: host.slug, via: 'knock_wait' }, true);
      if (x.ok && x.exists) { clearInterval(knockPoll); knockPoll = null; if (x.seated) enterGame(x.code); else showInvite(x.info); }
    }, 8000);
  };
}
socket.on('knock', (m) => {
  Snd.play('chat'); buzz();
  const who = m && m.name ? esc(m.name) : 'A friend';
  if (view === 'game' && G && G.home && me && G.home.slug === (me.slug || slugFor(me.name))) { toast('', 'admalert', `${who} wants to join. They’re waiting on your link.`); return; }
  toast('', 'admalert', `${who} is at your link and wants to play.<button class="tbtn" data-open-mine="1">Open my table</button>`);
});
// ---------- friend rewards ----------
async function loadRefs(force) {
  if (!me) return null;
  if (myRefs && !force && Date.now() - myRefs.at < 60000) return myRefs;
  const r = await send('myFriends', {}, true);
  if (r.ok) myRefs = Object.assign(r, { at: Date.now() });
  return r.ok ? myRefs : null;
}
const nextLine = (f) => !f.next ? 'You’ve unlocked every card back and power.' : `${f.n === 0 ? 'Bring your first friend' : `<b>${f.next.n - f.n} more friend${f.next.n - f.n === 1 ? '' : 's'}</b>`} ${f.n === 0 ? 'to become a' : 'makes you'} ${f.next.name} and unlocks ${BACK_NAMES[f.next.back]} with <b style="color:var(--pw-soft)">⚡ ${POWER_INFO[LVL_POWER[f.next.id]].name}</b>.`;
// You: the Rewards row shows the level; the detail lives in a sheet
async function paintFriends() {
  const f = await loadRefs(); if (!f || !$('#youRew')) return;
  const lv = f.level && f.email ? f.level : null;
  $('#yBadge').innerHTML = lv ? badgeHTML(lv.id) : '';
  if (lv) $('#yHow').textContent = f.tester ? `Test player · ${lv.name}` : `${lv.name} · brought ${f.n} friend${f.n === 1 ? '' : 's'}`;
  const sub = $('#yRewSub');
  if (sub) sub.textContent = !f.email && f.n ? `${f.n} friend${f.n === 1 ? '' : 's'} brought · add email to collect` : lv ? `${lv.name} · ${f.n} friend${f.n === 1 ? '' : 's'} brought` : f.n ? `${f.n} friend${f.n === 1 ? '' : 's'} brought` : 'Bring friends, earn powers';
  $('#yBackName').textContent = BACK_NAMES[f.back];
  $('#yBackMini').innerHTML = miniBack(f.back, 22);
}
async function openRewards() {
  closeSheets();
  const card = $('#frSheetCard');
  card.innerHTML = `<span class="grab" aria-hidden="true"></span><h2 id="frSheetT">Rewards</h2>${SK.rows(3, 44)}`;
  $('#frSheet').hidden = false;
  const f = await loadRefs(true);
  if ($('#frSheet').hidden) return;
  if (!f) { card.innerHTML += '<p class="err">Couldn’t load your rewards. Try again.</p>'; return; }
  if (load('lc-rew-new')) { store('lc-rew-new', ''); paintFbDots(); const d = $('#youRew .ydot'); if (d) d.remove(); }
  store('lc-rew-seen', '1');
  const pct = f.next ? Math.round((100 * f.n) / f.next.n) : 100;
  const shown = f.list.slice(0, 8);
  card.innerHTML = `<span class="grab" aria-hidden="true"></span>
    <button class="iconbtn sheet-close" data-close="frSheet" aria-label="Close"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    <div class="fr-head"><h2 id="frSheetT">Friends you brought</h2><span class="fr-n">${f.n}</span></div>
    <div class="fr-levels">${LEVELS.map((l) => `<div class="fr-lv ${f.n >= l.n && f.email ? '' : 'off'}">${badgeHTML(l.id, 'lg', !(f.n >= l.n && f.email))}<b>${l.name}</b><span class="fr-pw">${BOLT}${POWER_INFO[LVL_POWER[l.id]].name}</span><span>${l.n} friend${l.n === 1 ? '' : 's'}</span></div>`).join('')}</div>
    ${f.email ? `<div class="fr-prog"><div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}" aria-label="Progress to the next level"><i style="width:${pct}%"></i></div><p>${nextLine(f)}</p></div>`
      : `<div class="fr-noemail"><p>Friend rewards need an email on your account, so they can’t be lost.${f.n ? ` You’ve already brought ${f.n}.` : ''}</p><button class="btn gold sm" id="frEmail">Add email</button></div>`}
    ${shown.length ? `<ul class="fr-list">${shown.map((x) => `<li>${avatarFor(x.name.toLowerCase(), x.name, { size: 'sm' })}<span class="t"><b>${esc(x.name)}</b><span>Joined ${daysAgo(x.joined)}${x.games ? ` · ${x.games} game${x.games === 1 ? '' : 's'}` : ' · no game finished yet'}</span></span>${x.counted ? '<span class="fr-ok">Counts ✓</span>' : '<span class="fr-wait">After 1 game</span>'}</li>`).join('')}</ul>${f.list.length > shown.length ? `<p class="note" style="margin:0">and ${f.list.length - shown.length} more</p>` : ''}`
      : '<p class="note" style="margin:0">Share your table link. When a friend makes an account through it and finishes a game, they count for you.</p>'}
    <button class="btn wa-btn block" id="frInvite">${WA_IC}Invite a friend</button>
    <button class="linkbtn" id="frHow" style="align-self:center;min-height:44px;color:var(--pw-soft)">How powers work</button>`;
  const fe = $('#frEmail'); if (fe) fe.onclick = () => openKeep('rewards');
  $('#frHow').onclick = () => { closeSheets(); showIntro(true); };
  $('#frInvite').onclick = () => { track('rewards_invite_tapped', {}); closeSheets(); needSignIn(async () => { if (await createTable('rewards')) openInviteSheet(); }); };
}
async function openBacks() {
  closeSheets();
  const card = $('#backSheetCard');
  card.innerHTML = `<span class="grab" aria-hidden="true"></span><h2 id="bkT">Your card back</h2>${SK.rows(2, 120)}`;
  $('#backSheet').hidden = false;
  const f = await loadRefs(true); if (!f) { card.innerHTML += '<p class="err">Couldn’t load your card backs. Try again.</p>'; return; }
  let pick = f.back;
  const need = (back) => { const l = LEVELS.find((x) => x.back === back); return l ? l : null; };
  const paint = () => {
    card.innerHTML = `<span class="grab" aria-hidden="true"></span>
      <button class="iconbtn sheet-close" data-close="backSheet" aria-label="Close"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
      <div><h2 id="bkT">Your card back</h2><p class="note" style="margin:4px 0 0">Everyone at a table you host sees it on the deck.</p></div>
      <div class="bk-grid" role="radiogroup" aria-labelledby="bkT">${Object.keys(BACK_NAMES).map((k) => {
        const l = need(k), open = f.backs.includes(k), left = l ? l.n - f.n : 0;
        const sub = k === 'classic' ? 'Everyone has it' : open ? `${l.name}${k === f.back ? ' · in use' : ''}` : !f.email && f.n >= (l ? l.n : 0) ? `${l.name} · add email` : `${l.name} · ${left} more friend${left === 1 ? '' : 's'}`;
        return `<button type="button" class="bk-opt ${k === pick ? 'sel' : ''} ${open ? '' : 'lk'}" role="radio" aria-checked="${k === pick}" data-back="${k}" ${open ? '' : 'aria-disabled="true"'}>${open ? '' : '<span class="lock" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg></span>'}${miniBack(k, 54)}<b>${BACK_NAMES[k]}</b><span>${sub}</span></button>`;
      }).join('')}</div>
      ${f.email ? '' : '<p class="note" style="margin:0">Card backs need an email on your account. <button class="linkbtn" id="bkEmail">Add email</button></p>'}
      <p class="err" id="bkErr" role="alert"></p>
      <button class="btn gold block" id="bkUse" style="min-height:54px" ${pick === f.back ? 'disabled' : ''}>${pick === f.back ? `Using ${BACK_NAMES[pick]}` : `Use ${BACK_NAMES[pick]}`}</button>`;
    card.querySelectorAll('[data-back]').forEach((b) => { b.onclick = () => { if (!f.backs.includes(b.dataset.back)) { $('#bkErr').textContent = f.email ? 'Bring more friends to unlock that one.' : 'Add your email to use card backs.'; return; } pick = b.dataset.back; paint(); }; });
    const be = $('#bkEmail'); if (be) be.onclick = () => openKeep('rewards');
    $('#bkUse').onclick = async () => {
      const r = await withBusy($('#bkUse'), 'Saving…', () => send('setBack', { back: pick }, true));
      if (r.busy) return;
      if (!r.ok) { $('#bkErr').textContent = r.error || 'Couldn’t save that.'; return; }
      f.back = r.back; if (myRefs) myRefs.back = r.back; $('#backSheet').hidden = true; toast(`${BACK_NAMES[r.back]} is your card back`);
      if (view === 'home' && homeTab === 'you') paintFriends();
    };
  };
  paint();
}
// Home: one card that says the feature exists and how close you are. "New" until it's tapped.
async function paintRewHome() {
  const box = $('#rewHome'); if (!box) return;
  if (!me) { box.innerHTML = ''; return; }
  const f = await loadRefs(); if (!f || view !== 'home') return;
  if (homeRefs !== f) { homeRefs = f; setTimeout(paintNow, 0); }
  const isNew = !load('lc-rew-seen'), prev = LEVELS.filter((x) => f.n >= x.n).pop(), base = prev ? prev.n : 0;
  let art, title, sub, pct = 0, dim = false, chip = '';
  const pill = (t) => `<span class="pwbtn mini">${BOLT}${t}</span>`;
  const nextPw = f.next ? POWER_INFO[LVL_POWER[f.next.id]].name : '';
  const mine = f.email && f.level ? POWERS_BY_LVL[f.level.id].map((k) => POWER_INFO[k].name) : [];
  if (!f.email) { art = 'midnight'; dim = true; title = 'Bring friends, earn powers'; sub = f.n ? `You’ve brought ${f.n}. Add your email to collect your rewards.` : 'Add your email to start earning.'; }
  else if (!f.next) { art = f.back; title = `${esc(f.level.name)} · ${f.n} friends`; chip = pill('Double ready'); sub = 'Every power unlocked.'; pct = 100; }
  else if (!f.n) { art = 'midnight'; title = `Bring a friend, unlock ${pill('Swap')}`; sub = `Trade a card you don’t want, once a game · 0 / ${f.next.n}`; }
  else { const left = f.next.n - f.n; art = f.back; title = `${esc(f.level ? f.level.name : 'Friends')} · ${f.n} friend${f.n === 1 ? '' : 's'}`; chip = pill(`${mine[mine.length - 1]} ready`); sub = `${left} more unlock${left === 1 ? 's' : ''} ${nextPw}`; pct = Math.round((100 * f.n) / f.next.n); }
  box.innerHTML = `<button type="button" class="rewcard ${dim ? 'dim' : ''}" id="rewCard" aria-label="Friend rewards: ${esc(title.replace(/<[^>]+>/g, ''))}. ${esc(chip.replace(/<[^>]+>/g, ''))} ${esc(sub)}">
    ${miniBack(art, 40)}<span class="t"><span class="top"><b>${title}</b>${f.email && f.level ? badgeHTML(f.level.id) : ''}${isNew ? '<span class="newpill">New</span>' : ''}</span>
    <span class="sub">${chip}${sub}</span>${f.email ? `<span class="bar" aria-hidden="true"><i style="width:${pct}%"></i></span>` : ''}</span><span class="rw-chev" aria-hidden="true">›</span></button>`;
  $('#rewCard').onclick = () => {
    store('lc-rew-seen', '1'); track('rewards_card_tapped', { friends: f.n, email: f.email });
    if (!f.email) { const k = $('#keep_now'); if (k) { k.scrollIntoView({ block: 'center', behavior: reducedMotion() ? 'auto' : 'smooth' }); const i = k.querySelector('.k-email,.k-code,.k-send'); if (i) setTimeout(() => i.focus(), 300); } else openKeep('rewards'); return; }
    openRewards();
  };
}
/* ---------- powers intro: once, the next time you open the app; again from You ----------
   1. card backs got powers  2. the four powers  3a. you have one (try it)  3b. one friend away (invite) */
const LVL_POWER = { dealer: 'swap', boss: 'shield', legend: 'wild', fame: 'double' };
async function showIntro(again) {
  store('lc-pw-intro', '1');
  const f = await loadRefs(); if (!f) return;
  track('powers_intro_shown', { again: !!again, has_power: !!(f.email && f.level) });
  const card = $('#backSheetCard'), have = f.email && f.level ? POWERS_BY_LVL[f.level.id] : [];
  const dots = (i) => `<span class="dots" aria-label="Step ${i + 1} of 3">${[0, 1, 2].map((k) => `<i class="${k === i ? 'on' : ''}"></i>`).join('')}</span>`;
  const head = (i, skip) => `<div class="in-head">${dots(i)}${skip ? '<button class="linkbtn" data-close="backSheet" style="color:var(--muted);min-height:40px">Skip</button>' : ''}</div>`;
  const step = (i) => {
    if (i === 0) card.innerHTML = `${head(0, true)}
      <div class="in-fan"><span class="in-glow" aria-hidden="true"></span><span class="in-a">${miniBack('midnight', 108)}</span><span class="in-b">${miniBack('sunset', 118)}</span><span class="pwbtn in-pill">${BOLT}Power</span></div>
      <h2 id="bkT" class="in-h">Card backs just got powers</h2><p class="in-p">Bring friends, unlock a back, and use its power in your games.</p>
      <button class="btn gold block in-go" data-step="1">Show me</button>`;
    if (i === 1) card.innerHTML = `${head(1, true)}<h2 id="bkT" class="in-h" style="text-align:left">${have.length ? 'Your powers' : 'Four powers to unlock'}</h2>
      <div class="in-list">${LEVELS.map((l) => { const k = LVL_POWER[l.id], info = POWER_INFO[k], mine = f.email && f.n >= l.n, next = !mine && f.next && f.next.id === l.id; return `<div class="in-row ${mine ? 'mine' : next ? 'next' : ''}">${miniBack(l.back, 30)}<span class="t"><b>${BOLT}${info.name}</b><span>${info.line}</span></span><span class="r">${mine ? 'Yours ✓' : `${l.n} friend${l.n === 1 ? '' : 's'}`}</span></div>`; }).join('')}</div>
      <p class="note" style="margin:0">A friend counts once they finish a game with you. One power each game, and everyone sees it.</p>
      <button class="btn gold block in-go" data-step="2">Next</button>`;
    if (i === 2) {
      if (have.length) {
        const k = have[have.length - 1] === 'wild' ? 'wild' : have[0], info = POWER_INFO[k];
        card.innerHTML = `${head(2)}
          <div class="in-demo" aria-hidden="true"><span class="in-arrow">${BOLT}${info.name}</span><span class="d1">${cardHTML('y1', { w: 56 })}</span><span class="d2">${cardHTML('r2', { w: 56 })}</span><span class="d3">${cardHTML('g7', { w: 56 })}</span><span class="d4">${cardHTML('wW', { w: 52 })}<span class="in-tag">${k === 'wild' ? 'From your power' : 'Swapped in'}</span></span></div>
          <h2 id="bkT" class="in-h">You have ${esc(have.map((x) => POWER_INFO[x].name).join(have.length > 2 ? ', ' : ' and ').replace(/, ([^,]*)$/, ' and $1'))}</h2>
          <p class="in-p">On your turn, tap <b style="color:var(--pw-soft)">⚡ ${info.name}</b> above your hand. ${esc(info.line)} Then play as normal.${f.level.id === 'fame' ? ' With Double you get two a game.' : ' Once each game.'}</p>
          <button class="btn block in-try" id="inTry">${ICON_BOT}Try it in practice first</button>
          <button class="btn gold block" data-close="backSheet">Let’s play</button>`;
      } else if (!f.email) {
        card.innerHTML = `${head(2)}<div class="in-fan small"><span class="in-glow" aria-hidden="true"></span><span>${miniBack('midnight', 100)}</span><span class="pwbtn in-pill2">${BOLT}Swap</span></div>
          <h2 id="bkT" class="in-h">Add your email to start</h2><p class="in-p">Powers and card backs need an email on your account, so they can’t be lost. Then bring one friend for Swap.</p>
          <button class="btn gold block" id="inEmail">Add email</button><button class="linkbtn" data-close="backSheet" style="min-height:44px;color:var(--soft);align-self:center">Maybe later</button>`;
      } else {
        const left = f.next ? f.next.n - f.n : 1;
        card.innerHTML = `${head(2)}<div class="in-fan small"><span class="in-glow" aria-hidden="true"></span><span>${miniBack('midnight', 100)}</span><span class="pwbtn in-pill2">${BOLT}Swap</span></div>
          <h2 id="bkT" class="in-h">${left === 1 ? 'One friend away from Swap' : `${left} friends away from Swap`}</h2><p class="in-p">Send your link. When a friend joins and finishes a game, Midnight and Swap are yours.</p>
          <button class="btn wa-btn block" id="inInvite">${WA_IC}Invite a friend</button><button class="linkbtn" data-close="backSheet" style="min-height:44px;color:var(--soft);align-self:center">Maybe later</button>`;
      }
    }
    card.querySelectorAll('[data-step]').forEach((b) => { b.onclick = () => step(+b.dataset.step); });
    const tr = $('#inTry'); if (tr) tr.onclick = () => { $('#backSheet').hidden = true; track('powers_try_practice', { from: 'intro' }); openPracticeSetup(); };
    const ie = $('#inEmail'); if (ie) ie.onclick = () => openKeep('powers');
    const ii = $('#inInvite'); if (ii) ii.onclick = () => { $('#backSheet').hidden = true; track('rewards_invite_tapped', { from: 'intro' }); needSignIn(async () => { if (await createTable('powers')) openInviteSheet(); }); };
    if (!reducedMotion()) card.querySelectorAll('.in-a,.in-b,.in-pill,.d4').forEach((el, k) => el.animate([{ opacity: 0, transform: 'translateY(24px) scale(.9)' }, { opacity: 1, transform: '' }], { duration: 420, delay: 80 + k * 110, easing: 'cubic-bezier(.2,.8,.2,1.2)', fill: 'backwards' }));
  };
  closeSheets(); step(0); $('#backSheet').hidden = false;
}
// someone you brought finished their first game. A new level gets its own moment, but never mid-turn.
let rewardQueue = [];
setInterval(() => { if (rewardQueue.length) maybeShowReward(); }, 1500); // a queued unlock shows as soon as nothing is in the way
socket.on('friendCounted', (x) => {
  myRefs = null; store('lc-rew-new', '1'); paintFbDots(); if (view === 'home' && homeTab !== 'you') paintRewHome();
  if (!x.level) { toast(`${x.friend} finished their first game. You’ve brought ${x.n} friend${x.n === 1 ? '' : 's'}.`); if (view === 'home' && homeTab === 'you') paintFriends(); return; }
  rewardQueue.push(x); maybeShowReward();
});
function maybeShowReward() {
  if (!rewardQueue.length || (G && G.status === 'playing' && view === 'game') || !$('#backSheet').hidden) return;
  if (view === 'home' && ['game', 'invite'].includes(nowKind)) return; // a game or an invite comes first; the unlock waits
  if (view === 'home') notePopup('unlock');
  const x = rewardQueue.shift(), l = LEVELS.find((v) => v.id === x.level.id) || LEVELS[0];
  const prevBack = (myRefs && myRefs.back) || 'classic', nxt = LEVELS.find((v) => v.n > x.n);
  // the server says whether these rewards can be collected (a confirmed email, or a test player): don't guess from how you sign in
  const hasEmail = typeof x.email === 'boolean' ? x.email : !!(me && me.protect === 'email');
  const card = $('#backSheetCard');
  const conf = [[8, 4, '#ffc94a', 20], [22, 2, '#ff8a3d', -30], [38, 5, '#6ee7f2', 45], [62, 3, '#e0457b', 10], [76, 6, '#ffc94a', -15], [90, 4, '#8fe0b5', 35], [6, 16, '#e0457b', -40], [92, 15, '#ff8a3d', 25]];
  card.innerHTML = `<span class="grab" aria-hidden="true"></span>
    <div class="rw-conf" aria-hidden="true">${conf.map(([x0, y0, c, r]) => `<i style="left:${x0}%;top:${y0}%;background:${c};transform:rotate(${r}deg)"></i>`).join('')}</div>
    <div class="rw">
      <p class="rw-who">${avatarFor(x.friend.toLowerCase(), x.friend, { size: 'sm' })}${esc(x.friend)} finished their first game</p>
      ${badgeHTML(l.id, 'xl')}
      <h2 id="bkT">You’re a ${esc(l.name)}</h2>
      <p class="note" style="margin:0;font-size:15px">You’ve brought ${x.n} friend${x.n === 1 ? '' : 's'} to Last Card.</p>
      <div class="rw-backs">${miniBack(prevBack, 50)}<span aria-hidden="true">→</span>${miniBack(l.back, 70)}</div>
      <p class="note" style="margin:0;font-size:15px"><b style="color:var(--pw-soft)">${BOLT.replace('class="bolt"', 'class="bolt" style="vertical-align:-3px"')} New power: ${POWER_INFO[LVL_POWER[l.id]].name}.</b> ${esc(POWER_INFO[LVL_POWER[l.id]].line)}</p>
      ${hasEmail ? `<button class="btn gold block" id="rwUse" style="min-height:54px">Use ${BACK_NAMES[l.back]}</button>${l.id !== 'fame' ? `<button class="btn block in-try" id="rwTry">${ICON_BOT}Try ${POWER_INFO[LVL_POWER[l.id]].name} in practice</button>` : ''}<button class="linkbtn" data-close="backSheet" style="min-height:44px;color:var(--soft)">Keep ${BACK_NAMES[prevBack]} for now</button>${l.id === 'fame' ? '<p class="note" style="margin:0">You keep Swap, Shield and Wild, and now use two each game.</p>' : l.id !== 'dealer' ? '<p class="note" style="margin:0">You keep your other powers. One power each game.</p>' : ''}`
        : `<button class="btn gold block" id="rwEmail" style="min-height:54px">${me && me.pending ? 'Confirm your email to collect it' : 'Add email to collect it'}</button><p class="note" style="margin:0">Rewards need an email on your account, so they can’t be lost.</p>`}
      ${nxt ? `<p class="note" style="margin:0">${nxt.n - x.n} more friend${nxt.n - x.n === 1 ? '' : 's'} to ${esc(nxt.name)}</p>` : ''}
    </div>`;
  $('#backSheet').hidden = false;
  if (!reducedMotion()) card.querySelectorAll('.rw-conf i').forEach((i, k) => i.animate([{ transform: i.style.transform + ' translateY(-30px)', opacity: 0 }, { transform: i.style.transform, opacity: 1 }], { duration: 600 + k * 60, easing: 'ease-out' }));
  const u = $('#rwUse'); if (u) u.onclick = async () => { const r = await withBusy(u, 'Saving…', () => send('setBack', { back: l.back }, true)); if (r.ok) { $('#backSheet').hidden = true; myRefs = null; toast(`${BACK_NAMES[l.back]} is your card back`); } };
  const tr = $('#rwTry'); if (tr) tr.onclick = () => { $('#backSheet').hidden = true; myRefs = null; track('powers_try_practice', { from: 'unlock' }); loadRefs().then(() => openPracticeSetup()); };
  const e = $('#rwEmail'); if (e) e.onclick = () => {
    // the code box is already on screen after a round (or on Home): go there instead of a new sheet
    const box = $('#keep_over') || $('#keep_now');
    if (me && me.pending && box) { $('#backSheet').hidden = true; box.scrollIntoView({ block: 'center', behavior: reducedMotion() ? 'auto' : 'smooth' }); const f = box.querySelector('.k-code,.k-send'); if (f) setTimeout(() => f.focus(), 300); return; }
    openKeep('rewards');
  };
  track('reward_shown', { level: l.id });
}
socket.on('pinged', (m) => {
  if (!m || !m.slug) return;
  Snd.play('chat'); buzz();
  toast('', 'admalert', `${esc(m.name)} is up for a game.<button class="tbtn" data-goto-home="${esc(m.slug)}">Join</button>`);
});
document.addEventListener('click', (e) => {
  const a = e.target.closest('[data-open-mine]'); if (a) { a.closest('.toast').remove(); createTable('knock'); }
  const b = e.target.closest('[data-goto-home]'); if (b) { b.closest('.toast').remove(); openHome(b.dataset.gotoHome, 'ping'); }
});

let afterConfirm = null;
// the email gate: a player with a finished game and no email adds one before their next game, then carries on
let emailGate = false, gateInfo = null;
function emailGateOpen(r, retry) {
  gateInfo = { kind: r.kind || 'name', entry: r.entry || 'other', games: r.games || 0 };
  afterConfirm = retry; openKeep('gate', null, 'email');
}
async function confirmFirst(retry) {
  const r = await send('emailStart', { purpose: 'confirm' }, true);
  if (!r.ok) { toast(r.error || 'Couldn’t send a code. Try again.'); return; }
  store('lc-confirm', JSON.stringify({ id: r.id, at: Date.now() }));
  afterConfirm = retry; openKeep('play', { id: r.id, to: r.to }, 'code');
}
async function createTable(from = 'home', btn) {
  closeSheets();
  const r = await withBusy(btn || (from === 'rematch' ? null : $('#createBtn')), 'Opening…', () => send('create', { from, hadInvite: !!invitePeek }, true));
  if (r.busy) return false;
  if (r.ok) { clearInvite(); if (r.pinged) { lastPinged = { code: r.code, list: r.pinged }; if (r.pinged.length) toast(`Pinged ${r.pinged.filter((x) => x.how === 'app' || x.how === 'push').length} of your friends`); } enterGame(r.code); return true; }
  if (r.needConfirm) { confirmFirst(() => createTable(from)); return false; }
  if (r.needEmail) { emailGateOpen(r, () => createTable(from)); return false; }
  $('#homeErr').textContent = r.error || 'Couldn’t open your table.';
  return false;
}
// Play now: a table with other players in seconds, no link needed
async function playNow(from = 'home', btn) {
  closeSheets(); $('#pnErr').textContent = '';
  const r = await withBusy(btn || (from === 'home' ? $('#playNowBtn') : null), 'Finding…', () => send('playNow', { from }, true));
  if (r.busy) return false;
  if (r.ok) { enterGame(r.code); return true; }
  if (r.needConfirm) { confirmFirst(() => playNow(from)); return false; }
  if (r.needEmail) { emailGateOpen(r, () => playNow(from)); return false; }
  $('#pnErr').textContent = r.error || 'Couldn’t start a game. Try again.'; if (r.error) toast(r.error);
  return false;
}
$('#playNowBtn').onclick = () => needSignIn(() => playNow());
// Starting a table while a friend's invite is waiting asks once, because people kept opening a table
// of their own by mistake instead of joining the one they were invited to.
$('#createBtn').onclick = () => needSignIn(() => {
  const inv = invitePeek;
  if (!inv) { createTable(); return; }
  $('#startCard').innerHTML = `<span class="grab" aria-hidden="true"></span>
    <div style="display:flex;align-items:center;gap:12px">${avatarFor(inv.host.toLowerCase(), inv.host)}<h2 id="ssT" style="margin:0">${esc(inv.host)} is waiting for you</h2></div>
    <p style="margin:0;font-size:16px;line-height:1.45;color:var(--soft)">${esc(inv.host)} invited you to table <b style="color:var(--ink)">${esc(inv.code)}</b>. A new table is a separate game, so you won’t be playing with them.</p>
    <button class="btn gold block" id="ssJoin" style="min-height:54px">Join ${esc(inv.host)}’s table instead</button>
    <button class="btn block" id="ssNew" style="min-height:54px">Open my own table</button>
    <p class="note" style="text-align:center;margin:0">${esc(inv.host)}’s invite stays on your home screen while their table is open.</p>`;
  closeSheets(); $('#startSheet').hidden = false;
  $('#ssJoin').onclick = () => { track('start_while_invited', { choice: 'join_instead' }); closeSheets(); openTable(inv.code, 'invite_card'); };
  $('#ssNew').onclick = () => { track('start_while_invited', { choice: 'own_table' }); createTable('start_confirm'); };
});

// join a friend's table by code, with a preview of whose table it is before you go in
let jsSeq = 0, jsInfo = null;
$('#joinOpen').onclick = () => {
  closeSheets(); $('#codeInp').value = ''; $('#jsRes').innerHTML = JOIN_HINT; $('#jsAct').innerHTML = ''; jsInfo = null; paintCode('');
  $('#joinSheet').hidden = false; setTimeout(() => $('#codeInp').focus(), 50);
};
const MISS_ICON = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 9v4M12 17h.01M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/></svg>';
function closedLine(c) {
  if (!c) return '';
  const mins = Math.max(1, Math.round(c.ago / 60000)), when = mins < 60 ? `${mins} min ago` : `${Math.round(mins / 60)} h ago`;
  if (c.reason === 'empty') return `It closed ${when}, after everyone left.`;
  return c.reason === 'idle' ? `It closed ${when} after nobody played for 10 minutes.` : `The game ended ${when}${c.winner ? `, and ${c.winner} won` : ''}.`;
}
const JOIN_HINT = '<p class="note" style="margin:0">You join as soon as the 4th letter is in.</p>';
function paintCode(code, state) {
  const box = $('#codeBox'); box.className = 'codebox ' + (state || '');
  box.innerHTML = [0, 1, 2, 3].map((i) => `<span class="${code[i] ? '' : 'e'} ${i === code.length && !state ? 'cur' : ''}">${code[i] ? esc(code[i]) : '–'}</span>`).join('');
}
async function jsCheck() {
  const inp = $('#codeInp'); const code = inp.value;
  jsInfo = null; $('#jsAct').innerHTML = ''; paintCode(code);
  if (code.length < 4) { $('#jsRes').innerHTML = JOIN_HINT; return; }
  const seq = ++jsSeq;
  $('#jsRes').innerHTML = '<p class="note" style="margin:0">Looking for that table…</p>';
  const r = await send('peek', { code }, true);
  if (seq !== jsSeq) return;
  if (!r.ok) { $('#jsRes').innerHTML = `<p class="err">${esc(r.error || 'Couldn’t check that code. Try again.')}</p>`; return; }
  if (!r.exists) {
    track('join_code_checked', { result: r.closed ? 'closed' : 'not_found' });
    paintCode(code, 'bad');
    $('#jsRes').innerHTML = `<p class="err" role="alert" style="margin:0">${r.closed ? `Table ${esc(code)} has closed. ${esc(closedLine(r.closed))} Ask your friend for a new link.` : `No table called ${esc(code)}. Check the letters with your friend; the table may have closed.`}</p>`;
    $('#jsAct').innerHTML = '<button type="button" class="btn gold block" id="jsClear" style="min-height:52px">Clear and try again</button>';
    $('#jsClear').onclick = () => { inp.value = ''; jsCheck(); inp.focus(); };
    return;
  }
  const i = r.info; jsInfo = i;
  track('join_code_checked', { result: i.full ? 'full' : 'found' });
  paintCode(code, 'ok');
  const host = i.host || 'Someone';
  const st = i.status === 'lobby' ? 'in the lobby' : i.status === 'playing' ? `round ${i.round} is on` : 'between rounds';
  $('#jsRes').innerHTML = `<div class="js-found">${avatarFor(host.toLowerCase(), host)}<span class="t"><b>${esc(host)}’s table</b><span>${i.players.length} player${i.players.length === 1 ? '' : 's'} · ${st}${i.full ? ' · full' : ''}</span></span></div>`;
  if (i.full && !r.seated) { $('#jsAct').innerHTML = '<button type="button" class="btn block" disabled style="min-height:56px">This table is full</button>'; return; }
  // found it: go straight in
  $('#jsAct').innerHTML = `<button type="submit" class="btn gold block is-busy" style="min-height:56px;font-size:17px"><i class="spin" aria-hidden="true"></i><span>Joining ${esc(host)}’s table…</span></button>`;
  setTimeout(() => { if (jsInfo === i && !$('#joinSheet').hidden) { closeSheets(); openTable(i.code, 'code'); } }, 450);
}
$('#codeInp').addEventListener('input', (e) => { e.target.value = e.target.value.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4); jsCheck(); });
$('#joinForm').addEventListener('submit', (e) => {
  e.preventDefault();
  if (!jsInfo) { if ($('#codeInp').value.length < 4) $('#jsRes').innerHTML = '<p class="err">Enter all 4 letters of the code.</p>'; return; }
  closeSheets(); openTable(jsInfo.code, 'code');
});

// ---------- an invite you haven't acted on yet stays on home ----------
let invitePeek = null; // { code, host, players, status } while that table is open
function rememberInvite(info) { if (info && info.host) store('lc-invite', JSON.stringify({ code: info.code, host: info.host, at: Date.now() })); }
function clearInvite() { invitePeek = null; try { localStorage.removeItem('lc-invite'); } catch (e) {} const b = $('#inviteBox'); if (b) b.innerHTML = ''; }
async function paintInvite() {
  const box = $('#inviteBox');
  let inv = null; try { inv = JSON.parse(load('lc-invite') || 'null'); } catch (e) {}
  if (!inv || !me || offline || Date.now() - inv.at > 6 * 3600_000 || (last && last.code === inv.code)) { const had = !!invitePeek; invitePeek = null; box.innerHTML = ''; if (had) paintNow(); return; }
  const r = await send('peek', { code: inv.code }, true);
  if (view !== 'home') return;
  if (!r.ok || !r.exists || r.seated || r.info.full) { if (r.ok) { clearInvite(); paintNow(); } return; }
  const i = r.info, host = i.host || inv.host;
  invitePeek = { code: i.code, host, info: i }; paintNow();
  const st = i.status === 'lobby' ? 'in the lobby' : i.status === 'playing' ? `round ${i.round} is on` : 'between rounds';
  box.innerHTML = `<section class="inv2" aria-labelledby="ivT">
    <span class="eye" id="ivT">You’re invited</span>
    <button class="x" id="ivX" type="button" aria-label="Dismiss ${esc(host)}’s invite"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    <div class="who">${avatarFor(host.toLowerCase(), host)}<div><b>${esc(host)} is waiting for you</b><span>Table ${esc(i.code)} · ${i.players.length} player${i.players.length === 1 ? '' : 's'} · ${st}</span></div></div>
    <button class="btn gold block" id="ivJoin" style="min-height:52px;font-size:16px">Join ${esc(host)}’s table</button>
  </section>`;
  $('#ivJoin').onclick = () => openTable(i.code, 'invite_card');
  $('#ivX').onclick = clearInvite;
}

/* ---------- invite (opened from a link) ---------- */
let inviteInfo = null;
let joinVia = 'link';
async function openTable(code, via = 'link') {
  joinVia = via;
  const r = await send('open', { code, via, ...openMeta(code) }, true);
  if (!r.ok) { showHome(); toast(r.error || 'Couldn’t open that table.'); return; }
  if (!r.exists) { showInvite({ code, missing: true, closed: r.closed }); return; }
  if (r.seated) { enterGame(code); return; }
  showInvite(r.info);
}
// The name form can sit inside an invitation; take it back before that page is redrawn, or it's lost with it
// (then signing in from a second link in the same visit failed).
function keepSignInForm() { const f = $('#siForm'); if (f && !$('#signin').contains(f)) $('#siTitle').after(f); }
function showInvite(info) {
  keepSignInForm();
  if (curCode && curCode !== info.code) { curCode = null; G = null; }
  inviteInfo = info; show('invite'); setHash(info.code);
  const body = $('#inviteBody');
  if (info.missing) {
    // An old or mistyped link: say what happened, and always offer a way on.
    const c = info.closed;
    if ((load('lc-invite') || '').indexOf('"' + info.code + '"') >= 0) clearInvite();
    body.innerHTML = `<button class="btn sm" id="invHome" style="align-self:flex-start">‹ Home</button>
      <div class="inv-hero"><span class="closed-ic" aria-hidden="true"><svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4M3 20h11V4H3zM10 12h.01"/></svg></span>
        <h1>${c ? `Table ${esc(info.code)} has closed` : `No open table called ${esc(info.code)}`}</h1>
        <p class="note" style="font-size:16px;line-height:1.5">${c ? esc(closedLine(c)) + ' Old links stop working once a table closes.' : 'The link may be old, or a letter may be off. Tables close once a game ends or nobody plays for 10 minutes.'}</p></div>
      ${c && c.players.length ? `<div class="closed-card">${avatarFor((c.winner || c.players[0]).toLowerCase(), c.winner || c.players[0])}<span class="t"><b>${c.winner ? esc(c.winner) + ' won the most rounds' : c.tie ? 'It was a tie' : 'Nobody finished a round'}</b><span>${c.rounds} round${c.rounds === 1 ? '' : 's'} with ${esc(listNames(c.players.slice(0, 4)))}</span></span></div>` : ''}
      <div class="inv-foot">
        <button class="btn light block" id="invHome2" style="min-height:56px;font-size:17px">Go to home</button>
        <button class="btn block" id="invNew" style="min-height:54px">Open my table</button>
        <button class="btn block" id="invPlay" style="min-height:54px">Play now with anyone online</button>
        <button class="linkbtn" id="invCode" style="align-self:center;color:var(--soft)">Type a code instead</button>
        <p class="note" style="text-align:center">Ask your friend for their personal link. It never expires.</p>
      </div>`;
    // which way on people choose is counted on the server; their next rounds say so (after_recovery)
    const chose = (choice) => { store('lc-recovery', JSON.stringify({ choice, at: Date.now() })); try { socket.emit('recovery', { choice, code: info.code, reason: c ? c.reason : null }); } catch (e) {} };
    $('#invHome').onclick = $('#invHome2').onclick = () => { chose('home'); showHome(); };
    // signed out, the name sheet opens over this page (going home first used to close it again)
    const then = (fn) => (me ? (showHome(), fn()) : needSignIn(() => { showHome(); fn(); }));
    $('#invNew').onclick = () => { chose('new_table'); then(() => createTable('closed_page')); };
    $('#invPlay').onclick = () => { chose('play_now'); then(() => playNow('closed_page')); };
    $('#invCode').onclick = () => { chose('code'); showHome(); $('#joinOpen').click(); };
    return;
  }
  const host = info.host || 'Someone';
  const live = info.status === 'playing';
  const status = info.status === 'lobby' ? 'waiting in the lobby' : live ? `round ${info.round} is on` : 'between rounds';
  const joinLabel = info.full ? 'This table is full' : info.approve ? (live ? `Ask ${host} to let you watch` : `Ask ${host} to let you in`) : live ? 'Watch now, join next round' : `Join ${host}’s table`;
  const joinNote = info.full ? '' : info.approve ? `${host} lets people in. They’ll see your request.` : live ? 'You’ll see the table, not anyone’s cards. You’re dealt in when this round ends.' : '';
  const there = info.players.length;
  body.innerHTML = `
    <a class="logo" href="/" style="flex-grow:0">Last <span>Card</span></a>
    <div class="inv-hero">
      <p class="note" style="font-size:16px;color:var(--soft)">You’re invited to play</p>
      <h1>${esc(host.charAt(0).toUpperCase() + host.slice(1))}’s table${info.full ? ' is full' : ''}</h1>
      ${info.full ? `<p class="note" style="font-size:15px">All 10 seats are taken right now. Ask ${esc(host)} to tell you when one opens.</p>`
        : `<div class="inv-who"><span class="stack-av" aria-hidden="true">${info.players.slice(0, 4).map((n) => avatarFor(n.toLowerCase(), n)).join('')}</span><span class="note">${there} there · ${esc(status)}</span></div>`}
    </div>
    <section class="card-box inv-box">
      ${info.full ? `<button class="btn gold block" id="invMine" style="min-height:56px;font-size:17px">Open your own table</button>`
        : `${me ? `<div class="idchip">${avatarFor(me.name.toLowerCase(), me.name, { size: 'sm' })}<span class="tx">Joining as<b>${esc(me.name)}</b></span><button class="linkbtn" id="invSwitch">Not you?</button></div>
      <button class="btn gold block" id="invJoin" style="min-height:56px;font-size:17px">${esc(joinLabel)}</button>` : '<div id="invAuthSlot"></div>'}
      ${joinNote ? `<p class="note" style="text-align:center;margin:0">${esc(joinNote)}</p>` : ''}`}
      <p class="err" id="invErr" role="alert"></p>
    </section>
    <button class="btn inv-not" id="invOwn">Not now · go to Home</button>`;
  rememberInvite(info); noteRef(info.host);
  $('#invOwn').onclick = () => { track('invite_dismissed', { table_code: info.code }); showHome(); };
  const im = $('#invMine'); if (im) im.onclick = () => { showHome(); needSignIn(() => createTable('full_page')); };
  const sw = $('#invSwitch'); if (sw) sw.onclick = async () => { await switchUser(); };
  const doJoin = async () => {
    const btn = $('#invJoin') || $('#siGo');
    const r = await withBusy(btn, 'Joining…', () => send('join', { code: info.code, via: joinVia }, true));
    if (r.busy) return;
    if (r.ok) { clearInvite(); enterGame(info.code); }
    else if (r.waiting) showWaiting(info, r.host);
    else if (r.needLogin) { me = null; openSignIn(doJoin); }
    else if (r.needConfirm) confirmFirst(doJoin);
    else if (r.needEmail) emailGateOpen(r, doJoin);
    else if ($('#invErr')) $('#invErr').textContent = r.error || 'Couldn’t join. Try again.';
  };
  const ij = $('#invJoin'); if (ij) ij.onclick = () => needSignIn(doJoin);
  // signed out: pick a username right here; joining follows straight after
  if (!me && !info.full) { afterSignIn = doJoin; authJoinLabel = joinLabel; resetAuth(); restoreSignup(); $('#invAuthSlot').appendChild($('#siForm')); renderAuth(); }
}

// waiting for the host to let you in
let waitingFor = null;
function showWaiting(info, host) {
  waitingFor = info.code;
  $('#inviteBody').innerHTML = `<a class="logo" href="/" style="flex-grow:0">Last <span>Card</span></a>
    <div class="inv-hero" style="padding-top:40px">
      ${avatarFor(host.toLowerCase(), host, { size: 'lg' })}
      <h1>Asked ${esc(host)} to let you in</h1>
      <p class="note" style="font-size:15px">Table <b style="color:var(--ink);letter-spacing:.12em">${esc(info.code)}</b>. Keep this page open, you’ll go straight in.</p>
      <div class="wait-dots" aria-hidden="true"><i></i><i></i><i></i></div>
    </div>
    <div class="inv-foot"><button class="btn block" id="waitCancel">Cancel</button></div>`;
  $('#waitCancel').onclick = async () => { waitingFor = null; await withBusy($('#waitCancel'), 'Cancelling…', () => send('cancelJoin', { code: info.code }, true)); showInvite(info); };
}
socket.on('admitted', async (m) => {
  if (!m || m.code !== waitingFor) return;
  waitingFor = null;
  const r = await send('join', { code: m.code, via: joinVia }, true);
  if (r.ok) { enterGame(m.code); toast(`${m.host} let you in`, 'win'); } else if (r.needEmail) emailGateOpen(r, async () => { const x = await send('join', { code: m.code, via: joinVia }, true); if (x.ok) enterGame(m.code); }); else toast(r.error || 'Couldn’t join. Try again.');
});
socket.on('declined', (m) => {
  if (!m || m.code !== waitingFor) return;
  waitingFor = null;
  $('#inviteBody').innerHTML = `<a class="logo" href="/" style="flex-grow:0">Last <span>Card</span></a>
    <div class="inv-hero" style="padding-top:40px"><h1>${esc(m.host)} didn’t let you in this time</h1><p class="note" style="font-size:15px">You can ask again, or start your own table.</p></div>
    <div class="inv-foot"><button class="btn gold block" id="decAgain">Ask again</button><button class="btn block" id="decHome">Open my own table</button></div>`;
  $('#decAgain').onclick = () => openTable(m.code);
  $('#decHome').onclick = () => showHome();
});

/* ---------- leaderboard ---------- */
const ONDOT = '<i class="ondot" title="Online now"></i><span class="sr"> (online now)</span>';
async function showBoard(from) {
  boardFrom = from || 'home'; show('board');
  $('#board').classList.toggle('from-tab', boardFrom === 'home');
  if (boardFrom === 'home') setHash('leaderboard');
  $$('#lbPeriod button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.period === boardPeriod)));
  $('#board').classList.toggle('inv', boardPeriod === 'inviters');
  if (boardPeriod === 'inviters') return showInviters();
  $('#lbRows').innerHTML = SK.rows(8, 56); $('#lbRows').setAttribute('aria-busy', 'true');
  const r = await send('leaderboard', { game: boardGame, period: boardPeriod, limit: 50 }, true);
  $('#lbRows').removeAttribute('aria-busy');
  if (view !== 'board') return;
  if (!r.ok) { $('#lbRows').innerHTML = '<li class="lbrow"><span></span><span class="nm"><b>Couldn’t load the leaderboard. Try again.</b></span><span></span></li>'; return; }
  const games = Object.assign({ all: 'All games' }, r.games || {});
  $('#lbGames').hidden = Object.keys(games).length <= 2;
  $('#lbGames').innerHTML = Object.entries(games).map(([k, v]) => `<button data-g="${esc(k)}" aria-pressed="${k === r.game}">${esc(v)}</button>`).join('');
  const pct = (x) => (x.played ? Math.round((100 * x.wins) / x.played) : 0) + '%';
  const nm = (x) => (x.me ? 'You' : esc(x.name)) + (x.online && !x.me ? ONDOT : '');
  for (const x of r.rows || []) noteAv(x.name, x.av);
  const top = r.rows.slice(0, 3);
  const order = top.length === 3 && !isWide() ? [1, 0, 2] : top.map((_, i) => i);
  $('#podium').innerHTML = order.map((i) => {
    const x = top[i];
    return `<div class="pod p${i + 1}"><span class="rkn">${i + 1}</span>${avatarFor(x.name.toLowerCase(), x.name, { size: i === 0 ? 'md' : '', online: x.online || undefined })}<span class="nm">${nm(x)}</span><span class="dnm"><b>${nm(x)}</b><small>${x.played} games · ${pct(x)} won</small></span><span class="dw">${x.wins}</span><div class="blk"><span class="pk">#${i + 1}</span><b>${x.wins}</b><small>win${x.wins === 1 ? '' : 's'} · ${pct(x)}</small></div></div>`;
  }).join('');
  const row = (x) => `<span class="rk">${x.rank}</span><span class="nm"><b>${nm(x)}</b><small>${x.played} game${x.played === 1 ? '' : 's'} · ${pct(x)} won</small></span><span class="w">${x.wins}</span><span class="xc">${x.played}</span><span class="xc">${pct(x)}</span><span class="xc last">${ago(x.last)}</span>`;
  const rest = isWide() ? r.rows : r.rows.slice(3);
  $('#lbRows').innerHTML = rest.length ? rest.map((x) => `<li class="lbrow ${x.me ? 'me' : ''}">${row(x)}</li>`).join('')
    : (r.rows.length ? '' : `<li class="lbrow"><span></span><span class="nm"><b>No wins ${boardPeriod === 'week' ? 'this week' : 'yet'}</b><small>Finish a round while signed in and you’ll show up here.</small></span><span></span></li>`);
  $('#lbRows').setAttribute('start', isWide() ? '1' : '4');
  const showMine = r.mine && (!isWide() || r.mine.rank > 8);
  $('#mineBar').hidden = !showMine;
  { const tb = $('#tabbar'); $('#mineBar').style.bottom = tb && !tb.hidden && getComputedStyle(tb).display !== 'none' ? tb.offsetHeight + 'px' : ''; } // above the tab bar, not under it
  if (showMine) $('#mineRow').innerHTML = `<span class="rk" style="color:var(--gold)">#${r.mine.rank}</span><span class="nm"><b>You · ${esc(r.mine.name)}</b><small>${r.mine.played} games · ${pct(r.mine)} won</small></span><span class="w">${r.mine.wins}</span><span class="xc">${r.mine.played}</span><span class="xc">${pct(r.mine)}</span><span class="xc last">${ago(r.mine.last)}</span>`;
  $('#lbNote').textContent = (me ? '' : 'Sign in to get on the board. ') + 'A round counts when someone wins by playing their last card.';
}
$('#lbGames').addEventListener('click', (e) => { const b = e.target.closest('[data-g]'); if (b) { boardGame = b.dataset.g; showBoard(boardFrom); } });
// who has brought the most friends (counted after each friend's first game)
async function showInviters() {
  $('#podium').innerHTML = ''; $('#lbGames').hidden = true; $('#mineBar').hidden = true;
  $('#lbRows').innerHTML = SK.rows(6, 56); $('#lbRows').setAttribute('aria-busy', 'true');
  const r = await send('inviters', {}, true);
  $('#lbRows').removeAttribute('aria-busy');
  if (view !== 'board' || boardPeriod !== 'inviters') return;
  if (!r.ok) { $('#lbRows').innerHTML = '<li class="lbrow"><span></span><span class="nm"><b>Couldn’t load that. Try again.</b></span><span></span></li>'; return; }
  $('#lbRows').setAttribute('start', '1');
  $('#lbRows').innerHTML = r.rows.length ? r.rows.map((x) => `<li class="lbrow ${x.me ? 'me' : ''}"><span class="rk">${x.rank}</span><span class="nm"><b>${x.me ? 'You' : esc(x.name)} ${x.lvl ? badgeHTML(x.lvl) : ''}</b><small>${x.lvl ? esc(LV[x.lvl].name) + ' · ' : ''}${x.n} friend${x.n === 1 ? '' : 's'}</small></span><span class="w">${x.n}</span></li>`).join('')
    : '<li class="lbrow"><span></span><span class="nm"><b>Nobody yet</b><small>Bring a friend who finishes a game and you’ll be first here.</small></span><span></span></li>';
  $('#lbNote').textContent = 'Friends brought who finished a game. All time.' + (r.mine ? '' : me ? ' Bring a friend to get on this list.' : '');
}
$('#lbPeriod').addEventListener('click', (e) => { const b = e.target.closest('[data-period]'); if (b) { boardPeriod = b.dataset.period; showBoard(boardFrom); } });
$('#boardBack').onclick = () => { if (boardFrom === 'game' && curCode) { show('game'); setHash(curCode); render(); } else showHome(); };

/* ---------- game shell ---------- */
function enterGame(code) {
  if (curCode !== code) {
    curCode = code; G = null; seenV = -1; lastTopV = ''; armedCall = false; chatMsgs = []; unread = 0; recorded = null; updateBadge(); renderChat();
    $('#gMain').innerHTML = '<div class="center"><p class="note">Loading the table…</p></div>';
  }
  show('game'); setHash(code); $('#gCode').textContent = code;
  if (!G && latest[code]) {
    if (latestChat[code]) { chatMsgs = latestChat[code].slice(-60); renderChat(); }
    onState(latest[code]);
  } else if (G) render();
}
async function goHomeKeepSeat(why) {
  closeSheets(); curCode = null; G = null;
  await send('away', { why: why === 'break' ? 'break' : 'home' }, true);
  await refreshLast(); showHome();
  if (last) toast('Your seat is saved. Tap Rejoin to go back.');
}
$('#menuBtn').onclick = () => { closeSheets(); menuOpen = null; renderMenu(); $('#menu').hidden = false; };
$('#gTtl').onclick = () => { if (G && !G.admin) $('#menuBtn').click(); };
$('#menuHome').onclick = goHomeKeepSeat;
$('#menuBoard').onclick = () => { closeSheets(); showBoard('game'); };
async function leaveNow() { closeSheets(); hideIdle(); const code = curCode; curCode = null; G = null; last = null; await send('leave', {}, true); toast('You left table ' + code); showHome(); }
// Leaving always asks first. Mid-round you can take a break instead (keep your seat; your turns get skipped).
const LV_ICON = {
  ok: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12l5 5 9-11"/></svg>',
  out: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 17l-5-5 5-5M5 12h11M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4"/></svg>',
  pause: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 8h1a4 4 0 0 1 0 8h-1M2 8h16v9a4 4 0 0 1-4 4H6a4 4 0 0 1-4-4zM6 1v3M10 1v3M14 1v3"/></svg>',
};
function openLeave() {
  if (!G || G.practice) { leaveNow(); return; }
  closeSheets();
  const seated = G.order.includes(G.me), others = G.players.filter((p) => p.id !== G.me);
  const nextHost = isHost() && others.length ? (G.order.filter((u) => u !== G.me).find((u) => isOnline(u)) || others[0].id) : null;
  const hostLine = nextHost ? `<p class="note" style="text-align:center;margin:0">${esc(nameOf(nextHost))} becomes the host.</p>` : '';
  const close = '<button class="iconbtn sheet-close" data-close="leaveSheet" aria-label="Close"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>';
  if (G.status === 'playing' && seated) {
    const n = count(G.me), lastTwo = G.order.length === 2;
    $('#leaveCard').innerHTML = `<span class="grab" aria-hidden="true"></span>${close}
      <div><h2 id="lvTitle">Round ${G.round || 1} is still going</h2><p class="note" style="margin:4px 0 0">You have ${n} card${n === 1 ? '' : 's'}. What would you like to do?</p></div>
      <button class="lv-opt" id="lvBreak" type="button"><span class="ic">${LV_ICON.pause}</span><span class="tx"><b>Take a break</b><span>Keep your seat and cards. Your turns are skipped until you’re back.</span></span></button>
      <button class="lv-opt out" id="lvGo" type="button"><span class="ic">${LV_ICON.out}</span><span class="tx"><b>Leave the table</b><span>${lastTwo ? `${esc(nameOf(G.order.find((u) => u !== G.me)))} is the last one left, so they win this round.` : 'Your cards go back in the deck and the round carries on without you. It doesn’t count as a loss.'}</span></span></button>
      <button class="btn light block" data-close="leaveSheet" style="min-height:52px">Keep playing</button>${hostLine}`;
  } else {
    $('#leaveCard').innerHTML = `<span class="grab" aria-hidden="true"></span>${close}
      <h2 id="lvTitle">Leave table ${esc(G.code || curCode)}?</h2>
      <ul class="lv-list">
        ${G.round ? `<li>${LV_ICON.ok}Your wins stay on the leaderboard.</li>` : ''}
        ${others.length ? `<li>${LV_ICON.ok}The others ${G.status === 'lobby' ? 'can still play' : 'keep playing'} without you.</li>` : `<li>${LV_ICON.ok}You’re the only one here, so the table closes.</li>`}
        ${others.length ? `<li>${LV_ICON.ok}Changed your mind? The same link brings you back while the table is open.</li>` : ''}
      </ul>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px"><button class="btn" data-close="leaveSheet" style="min-height:54px">Stay</button><button class="btn leave-red" id="lvGo" style="min-height:54px">Leave</button></div>${hostLine}
      ${isHost() && others.length && G.status === 'over' ? '<button class="linkbtn" id="endBtn" style="align-self:center;min-height:44px;color:var(--soft)">End the game for everyone</button>' : ''}`;
  }
  $('#leaveSheet').hidden = false;
  const go = $('#lvGo'); if (go) go.onclick = leaveNow;
  const br = $('#lvBreak'); if (br) br.onclick = () => goHomeKeepSeat('break');
  const eb = $('#leaveCard #endBtn'); if (eb) wireEnd(eb);
  setTimeout(() => { const f = $('#leaveCard .lv-opt, #leaveCard [data-close]'); if (f) f.focus({ preventScroll: true }); }, 0);
}
$('#menuLeave').onclick = openLeave;
$('#soundBtn').onclick = () => { Snd.on = !Snd.on; store('lc-sound', Snd.on ? 'on' : 'off'); $('#soundBtn').setAttribute('aria-pressed', String(Snd.on)); if (Snd.on) Snd.play('turn'); };
$('#reactBtn').onclick = () => {
  const p = $('#reactPop'); p.hidden = !p.hidden; $('#reactBtn').setAttribute('aria-expanded', String(!p.hidden));
  const a = !isWide() && ($('#actions.t2-acts') || $('#handwrap'));
  if (a && !p.hidden) { const r = a.getBoundingClientRect(); p.style.top = 'auto'; p.style.right = 'auto'; p.style.left = '50%'; p.style.transform = 'translateX(-50%)'; p.style.bottom = (window.innerHeight - r.top + 10) + 'px'; }
  else { p.style.top = p.style.right = p.style.left = p.style.transform = p.style.bottom = ''; }
};
$('#reactPop').addEventListener('click', (e) => { const b = e.target.closest('[data-e]'); if (b) { send('react', { e: b.dataset.e }); $('#reactPop').hidden = true; } });
function floatEmoji(e, by) {
  const el = document.createElement('div'); el.className = 'floater';
  el.style.left = 15 + Math.random() * 60 + '%'; el.textContent = e;
  const s = document.createElement('small'); s.textContent = by ? nameOf(by) : ''; el.appendChild(s);
  document.body.appendChild(el); setTimeout(() => el.remove(), 2300);
}
$('#rules').addEventListener('click', (e) => {
  const b = e.target.closest('[data-set]'); if (!b) return;
  if (b.getAttribute('aria-disabled') === 'true') { toast(G && G.pn && b.dataset.set === 'fill' ? 'Play now tables always fill empty seats.' : `Only ${G ? nameOf(G.host) : 'the host'} can change the house rules.`); return; }
  send('setting', { key: b.dataset.set });
});
function paintRules() {
  if (!G) return;
  const st = G.settings || {}, host = isHost();
  $$('#rules [data-set]').forEach((b) => {
    const k = b.dataset.set, on = k === 'powers' ? st.powers !== false : k === 'fill' ? !!(st.fill || G.pn) : !!st[k];
    b.setAttribute('aria-pressed', String(on));
    const locked = !host || (k === 'fill' && G.pn) || (k === 'approve' && G.pn) || (['stack', 'drawUntil'].includes(k) && G.status !== 'lobby');
    b.setAttribute('aria-disabled', String(locked));
    if (k === 'approve') b.hidden = !host;
  });
  $('#fillNote').textContent = G.pn ? 'Always on at Play now tables.' : 'When the cards are dealt, empty seats (up to 4) go to players online. Friends who arrive take a seat next round. Switch it off and they leave when the round ends.';
  const who = $('#rulesWho'); who.hidden = host; if (!host) who.textContent = `Only ${nameOf(G.host)} (host) can change these.`;
}
$('#menuRules').onclick = () => { closeSheets(); paintRules(); $('#rules').hidden = false; };

function renderMenu() {
  if (!G) return;
  const host = isHost(), pr = !!G.practice;
  $('#menuTitle').textContent = pr ? 'Practice' : 'Table ' + G.code;
  $('#approveBtn').hidden = !host || pr;
  $('#menuHostH').hidden = !host || pr;
  $('#menuInvite').hidden = pr; $('#menuRules').hidden = pr;
  $('#menuPeopleH').textContent = pr ? 'At the table' : `At the table · ${G.players.length}`;
  $('#approveBtn').setAttribute('aria-pressed', String(!!(G.settings && G.settings.approve)));
  const canAlert = pushSupported() && !pr;
  $('#alertBtn').hidden = !canAlert;
  if (canAlert) {
    const perm = Notification.permission;
    $('#alertBtn').setAttribute('aria-pressed', String(perm === 'granted' && load('lc-push') === 'on'));
    $('#alertNote').textContent = perm === 'denied' ? 'Blocked in your browser settings for this site.' : 'A notification when it’s your turn and the app is closed.';
  }
  $('#menuBoard').hidden = pr; $('#menuLeave').hidden = pr;
  $('#menuHome').textContent = pr ? 'End practice' : 'Back home';
  $('#menuHomeNote').textContent = pr ? 'Practice games don’t count on the leaderboard.' : 'Home keeps your seat while you’re away. Leave table gives it up.';
  $('#soundBtn').setAttribute('aria-pressed', String(Snd.on));
  $('#menuNote').textContent = host ? 'You’re the host: you deal each round and can remove players.' : 'You can remove players who have gone offline so the game keeps moving.';
  const canEnd = !pr && (host || !isOnline(G.host));
  const eb = $('#menuEnd'); eb.hidden = !canEnd;
  if (canEnd && !eb.dataset.wired) { eb.dataset.wired = '1'; wireEnd(eb); }
  $('#menuEndNote').hidden = !canEnd;
  $('#menuEndNote').textContent = host ? 'Ends the game for everyone, even mid-round. Wins so far are kept on the leaderboard.' : `${nameOf(G.host)} (host) is offline, so you can end the game for everyone.`;
  $('#menuNote').hidden = pr;
  $('#menuPlayers').innerHTML = G.players.map((p) => {
    if (pr) return `<li>${av(p.id, '')}<span class="nm">${esc(p.name)}${p.id === G.me ? (p.name === 'You' ? '' : ' (you)') : ' <small style="color:var(--muted);font-weight:600">computer</small>'}<br><small style="color:var(--muted);font-weight:500">${count(p.id)} cards</small></span></li>`;
    const inRound = G.status !== 'lobby' && G.order.includes(p.id);
    const btns = [];
    // one quiet options button per player; the actions show only when you ask for them
    if (p.id !== G.me && host && menuOpen === p.id) btns.push(`<button class="btn sm" data-host="${esc(p.id)}">Make host</button>`, `<button class="btn sm" data-rm="${esc(p.id)}">Remove</button>`);
    else if (p.id !== G.me && host) btns.push(`<button class="iconbtn more" data-more="${esc(p.id)}" aria-label="Options for ${esc(p.name)}"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg></button>`);
    else if (p.id !== G.me && !p.online) btns.push(`<button class="btn sm" data-rm="${esc(p.id)}">Remove</button>`);
    return `<li>${av(p.id, '', true)}<span class="nm">${esc(p.name)}${p.id === G.me ? ' (you)' : ''}${p.id === G.host ? ' · host' : ''}<br><small style="color:var(--muted);font-weight:500">${p.online ? 'Online' : 'Offline'} · ${inRound ? count(p.id) + ' cards' : 'Waiting for next round'}${p.signedIn ? '' : ' · not signed in'}</small></span>${btns.join('')}</li>`;
  }).join('');
}
let menuOpen = null;
$('#menuInvite').onclick = () => { closeSheets(); openInviteSheet(); };
$('#menuPlayers').addEventListener('click', (e) => {
  const mo = e.target.closest('[data-more]'); if (mo) { menuOpen = mo.dataset.more; renderMenu(); return; }
  const rm = e.target.closest('[data-rm]'); if (rm) { rm.disabled = true; send('remove', { id: rm.dataset.rm }); return; }
  const mh = e.target.closest('[data-host]'); if (mh) { mh.disabled = true; send('makeHost', { id: mh.dataset.host }); }
});

/* ---------- chat ---------- */
function updateBadge() { refreshPeek(); const b = $('#chatBadge'); b.hidden = !unread; b.textContent = unread > 9 ? '9+' : String(unread); $('#chatBtn').setAttribute('aria-label', unread ? `Open chat, ${unread} unread` : 'Open chat'); }
function chatName(m) { return playerOf(m.by) ? nameOf(m.by) : m.name || nameOf(m.by); }
function renderChat() {
  const box = $('#msgs');
  if (!chatMsgs.length) { box.innerHTML = `<p class="note" style="margin:auto 0 0">${adminWatching ? 'No messages at this table yet.' : 'No messages yet. Say hi, or tap a quick reply below.'}</p>`; return; }
  const mine = G && G.me;
  box.innerHTML = chatMsgs.map((m) => {
    if (m.sys) return `<div class="msg sys">${esc(m.text)}</div>`;
    const hh = new Date(m.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    return `<div class="msg ${m.by === mine ? 'mine' : ''}">${m.by === mine ? '' : `<span class="who">${esc(chatName(m))}</span>`}<span class="txt">${esc(m.text)}</span><time>${esc(hh)}</time></div>`;
  }).join('');
  box.scrollTop = box.scrollHeight;
}
function openChat() { closeSheets(); $('#chat').classList.add('open'); unread = 0; updateBadge(); renderChat(); setTimeout(() => { $('#msgs').scrollTop = 1e6; $('#chatInp').focus({ preventScroll: true }); }, 0); }
$('#chatBtn').onclick = openChat;
// on the round-over sheet: the newest message, so people can sort out "one more?" without hunting for chat
const ICON_CHAT = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20.5l1.4-4.9A8 8 0 1 1 21 12z"/></svg>';
function chatPeekHTML() {
  const last = chatMsgs.filter((m) => !m.sys).slice(-1)[0];
  const text = last ? `<b>${esc(last.by === (G && G.me) ? 'You' : chatName(last))}:</b> ${esc(last.text)}` : 'One more round? Ask the table';
  return `<button class="chatpeek" id="overChat" aria-label="Open chat">${ICON_CHAT}<span class="tx">${text}</span><span class="go">Chat${unread ? ` <i>${unread > 9 ? '9+' : unread}</i>` : ''}</span></button>`;
}
function refreshPeek() { const p = $('#overChatN'); if (p) p.textContent = 'Chat' + (unread ? ' · ' + (unread > 9 ? '9+' : unread) : ''); }
$('#chatClose').onclick = () => $('#chat').classList.remove('open');
$('#chatForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const inp = $('#chatInp'), text = inp.value.trim(); if (!text) return;
  const r = await send('chat', { text }); if (r.ok) inp.value = '';
});
$('#quick').addEventListener('click', (e) => { const b = e.target.closest('[data-q]'); if (b) send('chat', { text: b.dataset.q, quick: true }); });

/* ---------- game state ---------- */
function onState(s) {
  const prev = G; G = s; G.clockSkew = Date.now() - s.now;
  if (!prev) renderChat(); // names in chat history need the player list
  const lg = (G.log || []).slice(-1)[0];
  if (view === 'game' && seenV >= 0 && lg && lg.v > seenV && ['call', 'catch', 'win'].includes(lg.kind) && isWide()) toast(fmt(lg.msg), lg.kind);
  seenV = G.v || 0;
  const mine = G.status === 'playing' && G.order[G.turn] === G.me;
  const wasMine = prev && prev.status === 'playing' && prev.order[prev.turn] === prev.me && prev.round === G.round;
  if (prev && mine && !wasMine) { buzz(); Snd.play('turn'); scrollToPlayable = true; }
  if (G.status === 'playing') recorded = null;
  flipRing = !!(prev && prev.status === 'playing' && G.status === 'playing' && prev.round === G.round && prev.dir !== G.dir);
  if (flipRing) revMark = { round: G.round, turnAt: G.turnAt };
  const sameRound = !!(prev && prev.status === 'playing' && G.status === 'playing' && prev.round === G.round);
  qAdvance = sameRound && !flipRing && prev.turn !== G.turn;
  const fx = sameRound ? fxFrom(prev) : null;
  const lgNew = (G.log || []).slice(-1)[0], pwNew = sameRound && lgNew && lgNew.kind === 'power' && lgNew.v > (prev.v || 0) ? lastPower() : null;
  if (fx && pwNew) fx.draws = {}; // a Wild from a power isn't a card from the draw pile
  const dealNew = G.status === 'playing' && (!prev || prev.status !== 'playing' || prev.round !== G.round) && !!prev && view === 'game' && G.order.length > 1;
  dealFx = dealNew;
  const from = fx && fx.played ? playedFromRect(fx.by) : null;
  fxFlying = !!from && !reducedMotion();
  if (G.status === 'playing' && (!prev || prev.status !== 'playing' || prev.round !== G.round)) { dealtAt = Date.now(); $$('#toasts .toast.win').forEach((t) => t.remove()); } // a fresh deal clears "joined" toasts
  if (prev && prev.status === 'playing' && G.status === 'over' && G.order.includes(G.me)) { if (G.winner === G.me) { Snd.play('win'); confetti(90); } else { Snd.play('roundover'); confetti(40); } }
  render();
  fxFlying = false;
  if (fx && view === 'game') runFx(fx, from);
  // an animation must never get in the way of the game: if one fails, jump to the real board
  if (dealNew && view === 'game') {
    // the dealt cards stay hidden from this frame on; the shuffle is built one frame later so the table paints first
    const hid = reducedMotion() ? [] : $$('#hand .hcard .card, #gMain .discard .card');
    hid.forEach((e) => { e.style.visibility = 'hidden'; }); fxDone(() => { hid.forEach((e) => { e.style.visibility = ''; }); dealFx = false; });
    const wait = {}; fxTimers.push(wait);
    requestAnimationFrame(() => { if (!fxTimers.includes(wait)) return; fxTimers = fxTimers.filter((x) => x !== wait); try { playDeal(); } catch (e) { skipFx(); setTimeout(() => { throw e; }); } });
  } else dealFx = false;
  if (pwNew && view === 'game') {
    // the new card stays hidden from this frame on; the flight is built one frame later so the board paints first
    const fresh = pwNew.u === G.me && $('#hand .hcard.pwf .card');
    if (fresh && !reducedMotion()) { fresh.style.visibility = 'hidden'; fxDone(() => { fresh.style.visibility = ''; }); }
    const go = () => { try { playPower(pwNew.u, pwNew.k.toLowerCase(), prev); } catch (e) { skipFx(); setTimeout(() => { throw e; }); } };
    const wait = {}; fxTimers.push(wait); // a tap in between clears it: no animation then
    requestAnimationFrame(() => { if (!fxTimers.includes(wait)) return; fxTimers = fxTimers.filter((x) => x !== wait); go(); });
  }
  maybeMissed();
}
// back after losing signal and being skipped: say so once, and that your cards are safe
let missedShown = '', dealtAt = 0;
function maybeMissed() {
  const m = G && G.missed; if (!m || view !== 'game' || G.practice) return;
  const k = curCode + ':' + m.away; if (missedShown === k) return; missedShown = k;
  const sec = Math.max(1, Math.round(m.away / 1000)), away = sec < 60 ? sec + ' s' : Math.floor(sec / 60) + ' min' + (sec % 60 ? ' ' + (sec % 60) + ' s' : '');
  const n = (G.hand || []).length;
  const el = document.createElement('div'); el.className = 'sheet'; el.style.position = 'fixed'; el.style.zIndex = '55';
  el.innerHTML = `<div class="sheet-card" role="dialog" aria-modal="true" aria-labelledby="msT">
    <span class="grab" aria-hidden="true"></span>
    <span class="ms-ic" aria-hidden="true"><svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 8.5a15 15 0 0 1 20 0M5.5 12a10 10 0 0 1 13 0M9 15.5a5 5 0 0 1 6 0M12 19h.01"/></svg></span>
    <h2 id="msT">You were skipped while offline</h2>
    <p class="note" style="margin:0">You were away for ${away}${m.skips > 1 ? ` and missed ${m.skips} turns` : ''}.</p>
    <div class="ms-ok"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg><span>${m.took ? `You took the ${m.took} cards stacked on you. You have ${n} now.` : `Your ${n} card${n === 1 ? ' is' : 's are'} just as you left ${n === 1 ? 'it' : 'them'}.`}</span></div>
    <button class="btn gold block" style="min-height:56px">Back to the game</button>
  </div>`;
  const close = () => { el.remove(); send('seenMissed', {}, true); };
  el.querySelector('button').onclick = close;
  el.addEventListener('click', (e) => { if (e.target === el) close(); });
  document.body.appendChild(el);
}
function render() {
  if (updateWanted) setTimeout(maybeUpdate, 0);
  if (view !== 'game' || !G) return;
  const st = G.settings || {};
  document.body.classList.toggle('practice', !!G.practice);
  if (G.practice) {
    $('#gCode').textContent = 'Practice'; $('#gH1').textContent = 'Practice table';
    const n = G.players.length - 1;
    $('#gSub').textContent = `vs ${n} computer${n === 1 ? '' : 's'} · ${G.practice.level[0].toUpperCase() + G.practice.level.slice(1)}`;
    renderTable(); renderWatchers(); renderRequests();
    if (!$('#menu').hidden) renderMenu();
    coachUpdate();
    return;
  }
  if (G.admin) {
    $('#gSub').textContent = (G.status === 'lobby' ? 'Lobby' : 'Round ' + (G.round || 1)) + ' · admin view';
    renderWatchers();
    if (G.status === 'lobby') renderAdminLobby(); else renderTable();
    return;
  }
  renderWatchers(); renderRequests();
  setTimeout(toastSpot, 0); // the turn box moves (Shield button, stacks): keep toasts clear of it
  // the power picker closes by itself once it can't be used (turn passed, round over)
  if (!$('#backSheet').hidden && $('#backSheetCard [data-pw]')) { const ps = powerState(); if (!ps || !ps.myTurn || !ps.usable.length) $('#backSheet').hidden = true; }
  const hn = nameOf(G.host);
  $('#gCode').textContent = G.pn ? 'Play now table' : (hn.charAt(0).toUpperCase() + hn.slice(1)) + '’s table'; $('#gH1').textContent = $('#gCode').textContent;
  $('#gSub').innerHTML = esc(G.status === 'lobby' ? (G.quick ? (G.quick.startAt ? 'Table ready' : 'Finding players') : G.pn ? 'Lobby' : 'Lobby · ' + (isHost() ? 'you’re the host' : 'hosted by ' + hn)) : G.status === 'over' ? 'Round ' + (G.round || 1) + ' is over' : 'Round ' + (G.round || 1) + ' · ' + (st.stack ? 'Stacking on' : 'No stacking') + (st.drawUntil ? ' · Draw until you can play' : '')) + (G.status === 'playing' ? ' <span class="info" aria-hidden="true">i</span>' : '');
  if (G.status === 'lobby') renderLobby(); else renderTable();
  if (!$('#menu').hidden) renderMenu();
  powerTip();
  paintRules();
}

/* ---------- lobby ---------- */
// a link shared by someone other than the host carries their name, so they get the credit for who it brings
function inviteLink() {
  const by = me && G.host !== G.me ? '?by=' + encodeURIComponent(me.name) : '';
  return G.home ? location.origin + '/t/' + encodeURIComponent(G.home.slug) + by : location.origin + '/' + by + '#' + G.code;
}
// a copy button says Copied on the spot, then goes back (the lobby may redraw it anyway)
function copiedMark(b) { if (!b || b.dataset.copied) return; const html = b.innerHTML; b.dataset.copied = '1'; b.innerHTML = '<span>Copied ✓</span>'; setTimeout(() => { if (b.isConnected) { b.innerHTML = html; delete b.dataset.copied; } }, 1600); }
function copyLink(link) { try { navigator.clipboard.writeText(link).then(() => toast('Link copied. Paste it in your group chat.'), () => toast(link)); } catch (e) { toast(link); } }
function hostWaitHTML(what) {
  const hn = esc(nameOf(G.host));
  return isOnline(G.host) ? `<p class="note">Waiting for <b style="color:var(--ink)">${hn}</b> (host) to ${what}</p>`
    : `<p class="note">${hn} (host) looks offline.</p><button class="btn gold" data-claim="1">Take over as host</button>`;
}
const QR_IC = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><path d="M14 14h3v3M21 14v7h-7"/></svg>';
const WA_IC = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a8.5 8.5 0 0 1-12.6 7.4L3 21l1.6-5.2A8.5 8.5 0 1 1 21 12z"/></svg>';
const COPY_IC = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/></svg>';
// Play now: seats filling one by one, then a short countdown to the deal
const PN_TIPS = ['Tap <b>Last card</b> when you’re down to one, or you’ll draw 2.', 'Stack a +2 on a +2 to pass the cards on.', 'Wild cards go on anything. You pick the next colour.', 'Forgot to call? Tap <b>Say Last card</b> fast, before someone catches you.'];
let pnTick = null;
function pnElapsed() { const s = Math.max(0, Math.floor((Date.now() + clockSkew - G.quick.at) / 1000)); return '0:' + String(Math.min(s, 59)).padStart(2, '0'); }
function renderFinding() {
  const q = G.quick, others = G.players.filter((p) => p.id !== G.me), want = (q.seats || 4) - 1;
  if (G.now) clockSkew = G.now - Date.now();
  if (q.startAt) {
    $('#gMain').innerHTML = `<div class="pn-find" role="status">
        <p class="eyebrow pn-ok" style="margin:0">Table ready</p>
        <span class="pn-num" id="pnNum" aria-live="polite">${Math.max(1, Math.ceil((q.startAt - (Date.now() + clockSkew)) / 1000))}</span>
        <p class="note" style="margin:-8px 0 4px">Dealing…</p>
        <ul class="plist">${[G.me, ...others.map((p) => p.id)].map((u) => { const p = playerOf(u); return `<li class="${u === G.me ? 'me' : ''}">${av(u, '')}<span class="nm">${u === G.me ? 'You' : esc(nameOf(u))}${p && p.lvl ? ' ' + badgeHTML(p.lvl) : ''}</span></li>`; }).join('')}</ul>
      </div>
      <div class="dealbar"><p class="note lb-rules">House rules: ${G.settings.stack ? 'stacking on' : 'no stacking'}${G.settings.powers === false ? '' : ' · powers on'}</p></div>`;
  } else {
    const seen = renderFinding.seen || (renderFinding.seen = new Set());
    const slots = Array.from({ length: want }, (_, i) => {
      const p = others[i];
      if (!p && G.quick.hold && !G.quick.startAt && i === want - 1) return `<div class="pn-slot s${i} held"><span class="emp"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0M19 8v6M16 11h6"/></svg></span><span class="nm">Your friend</span></div>`;
      if (!p) return `<div class="pn-slot s${i}"><span class="emp"><span class="think" aria-hidden="true"><i></i><i></i><i></i></span></span><span class="nm">Looking…</span></div>`;
      const fresh = !seen.has(p.id); seen.add(p.id);
      return `<div class="pn-slot s${i} ${fresh ? 'new' : ''}">${av(p.id, '')}<span class="nm">${esc(p.name)}</span><span class="jn">joined</span></div>`;
    }).join('');
    $('#gMain').innerHTML = `<div class="pn-find">
        <div class="pn-radar" aria-hidden="true"><span class="rg r1"></span><span class="rg r2"></span><span class="rg r3"></span><span class="pn-me">${av(G.me, '')}</span>${slots}</div>
        <div><h2>Finding players</h2><p class="note" style="margin:6px 0 0" id="pnCount" role="status">${Math.min(others.length, want)} of ${want} found · ${pnElapsed()}</p></div>
        ${G.pn && me ? holdHTML() : `<p class="note pn-tip">Tip: ${PN_TIPS[(G.code.charCodeAt(0) + G.code.charCodeAt(3)) % PN_TIPS.length]}</p>`}
      </div>
      <div class="dealbar">${G.pn ? '<button class="btn block" id="pnCancel">Cancel</button>' : '<p class="note lb-rules">Friends who arrive later take a seat next round.</p>'}</div>`;
    const ps = $('#pnSend'); if (ps) ps.onclick = () => { shared('whatsapp', 'seat_waiting', inviteLink()); send('holdSeat', {}); };
    const pst = $('#pnStart'); if (pst) pst.onclick = () => withBusy(pst, 'Starting…', () => send('startNow', {}, true));
    const cb = $('#pnCancel'); if (cb) cb.onclick = () => { track('play_now_cancelled', { seconds: Math.round((Date.now() + clockSkew - G.quick.at) / 1000), found: others.length }); clearInterval(pnTick); curCode = null; G = null; last = null; send('leave', {}, true); showHome(); };
  }
  clearInterval(pnTick);
  pnTick = setInterval(() => {
    if (!G || G.status !== 'lobby' || !G.quick || view !== 'game') { clearInterval(pnTick); pnTick = null; return; }
    const n = $('#pnNum'), c = $('#pnCount');
    if (n) n.textContent = Math.max(1, Math.ceil((G.quick.startAt - (Date.now() + clockSkew)) / 1000));
    if (c) c.textContent = `${Math.min(G.players.length - 1, want)} of ${want} found · ${pnElapsed()}`;
    const h = $('#pnHoldLeft'); if (h) h.textContent = holdLeft();
  }, 500);
}
// Play now, finding players: send this table to a friend; we hold a seat for them for a little while
const holdLeft = () => { const ms = Math.max(0, G.quick.hold - (Date.now() + clockSkew)); return `0:${String(Math.ceil(ms / 1000)).padStart(2, '0')} left · they take it when they tap your link`; };
function holdHTML() {
  if (G.quick.startAt) return '';
  if (G.quick.hold) return `<section class="seat-ask"><span class="t"><b>Holding a seat for your friend</b><span id="pnHoldLeft">${holdLeft()}</span></span><button class="btn sm" id="pnStart" type="button">Start now</button></section>`;
  return `<section class="seat-ask"><span class="t"><b>Got a friend free?</b><span>Send this table. We’ll hold a seat for 30 seconds.</span></span>
    <a class="btn sm wa-btn" id="pnSend" href="${waHref(shareText(me.name, tagLink(inviteLink(), 'whatsapp')))}" target="_blank" rel="noopener" aria-label="Send this table on WhatsApp">${WA_IC}Send</a></section>`;
}
let lobbySince = { code: null, at: 0 }, fillTimer = null;
function renderLobby() {
  if (G.quick) { renderFinding(); return; }
  const ps = G.players, st = G.settings || {}, host = isHost(), alone = ps.length < 2;
  if (lobbySince.code !== G.code) lobbySince = { code: G.code, at: Date.now() };
  const lonely = host && alone && !st.fill && Date.now() - lobbySince.at >= 30_000;
  clearTimeout(fillTimer);
  if (host && alone && !lonely) fillTimer = setTimeout(() => { if (G && G.status === 'lobby' && view === 'game') render(); }, 30_000 - (Date.now() - lobbySince.at) + 50);
  const ruleText = `House rules: ${st.stack ? 'stacking +2/+4' : 'no stacking'} · ${st.drawUntil ? 'draw until you can play' : 'draw one card'}${st.powers === false ? ' · powers off' : ''}${st.fill ? ' · empty seats filled' : ''}`;
  const link = inviteLink(), short = link.replace(/^https?:\/\//, '');
  const codeB = `<b class="lb-code">${esc(G.code)}</b>`;
  const rows = `<ul class="plist">${ps.map((p) => `<li>${av(p.id, '', true)}<span class="nm">${p.id === G.me ? 'You' : esc(p.name)}${p.lvl ? ' ' + badgeHTML(p.lvl) : ''}</span><span class="tag">${p.id === G.host ? 'Host' : p.online ? (p.signedIn ? 'Ready' : 'Not signed in') : 'Away'}</span></li>`).join('')}</ul>${arrivalsHTML()}`;
  const table = `<section aria-labelledby="plh" class="lb-sec"><p class="eyebrow" id="plh">At the table · ${ps.length}</p>${rows}</section>`;
  const qrBox = `<div class="is-qr lb-qr" id="lbQr" hidden><img alt="QR code for your link" src="/qr.svg?u=${encodeURIComponent(tagLink(link, 'qr'))}"><p class="note" style="margin:0">Friends in the room can point their camera here.</p></div>`;
  let top;
  if (host && alone) {
    top = `${pingedHTML(link)}<section class="card-box gold-box lb-send" aria-labelledby="invh">
        <h2 id="invh">Send your link</h2>
        <a class="btn lb-wa" id="lbWa" href="${waHref(shareText(nameOf(G.host), tagLink(link, 'whatsapp')))}" target="_blank" rel="noopener">${WA_IC}Send on WhatsApp</a>
        <div class="lb-row2"><button class="btn lb-o" id="copyBtn">${COPY_IC}<span>Copy ${esc(short)}</span></button><button class="btn lb-o" id="qrBtn" aria-label="QR code" aria-expanded="false">${QR_IC}</button></div>
        ${qrBox}
        <div id="lbNudge"></div>
        <p class="note" style="margin:0">Or they type code ${codeB} in Join with code.</p>
      </section>${lonely ? `<section class="card-box lb-fill" aria-labelledby="fillT"><h2 id="fillT">Waiting for friends</h2><p>Your link is out. Want to start now? We’ll fill the empty seats with players online. Friends who arrive take a seat next round.</p><button class="btn gold block" id="fillBtn">Start with players online</button></section>` : ''}${table}`;
  } else if (host) {
    top = `${table}${pingedHTML(link)}<section class="card-box lb-more" aria-labelledby="invh">
        <div class="lb-head"><h2 id="invh">Invite more</h2><span class="note">Code ${codeB} · or share link</span></div>
        <div class="lb-row3"><a class="btn lb-o" id="lbWa" href="${waHref(shareText(nameOf(G.host), tagLink(link, 'whatsapp')))}" target="_blank" rel="noopener">${WA_IC}WhatsApp</a><button class="btn lb-o" id="copyBtn">${COPY_IC}Copy link</button><button class="btn lb-o" id="qrBtn" aria-label="QR code" aria-expanded="false">${QR_IC}</button></div>
        ${qrBox}
        <div id="lbNudge"></div>
      </section>`;
  } else {
    const hostOn = isOnline(G.host);
    top = `<section class="card-box lb-wait" role="status">
        <span class="stack-av lb-avs" aria-hidden="true">${ps.slice(0, 5).map((p) => av(p.id, '')).join('')}</span>
        <h2>${hostOn ? `Waiting for ${esc(nameOf(G.host))} to deal` : `${esc(nameOf(G.host))} looks offline`}</h2>
        <p class="note" style="margin:0">${hostOn ? 'You’re in. Cards come as soon as the host deals.' : 'You can take over as host and deal the cards yourself.'}</p>
        ${hostOn ? '' : '<button class="btn gold" data-claim="1">Take over as host</button>'}
      </section>${table}`;
  }
  $('#gMain').innerHTML = `
    <div class="lobby">${top}</div>
    <div class="dealbar">
      <p class="note lb-rules">${esc(ruleText)}${host ? ' · <button class="linkbtn" id="rulesBtn">Change</button>' : ''}</p>
      ${host ? `${alone ? '' : '<p class="note lb-rules">Anyone who joins later is dealt in next round.</p>'}<button class="btn ${alone && !st.fill ? 'lb-dis' : 'gold'}" id="startBtn" ${alone && !st.fill ? 'aria-disabled="true"' : ''}>${st.fill && ps.length < 4 ? `Deal cards · ${4 - ps.length} empty seat${4 - ps.length === 1 ? '' : 's'} filled` : alone ? 'Deal cards · needs 1 more player' : `Deal cards · ${ps.length} players`}</button>`
        : `<button class="btn lb-o" id="shareBtn">${WA_IC}Invite more</button>`}
    </div>`;
  const sh = $('#shareBtn'); if (sh) sh.onclick = () => openInviteSheet();
  const cb = $('#copyBtn'); if (cb) cb.onclick = () => { copiedMark(cb); copyLink(tagLink(link, 'copy')); setTimeout(() => shared('copy', 'lobby', link), 0); }; // the button answers first; counting the share waits a frame
  const wa = $('#lbWa'); if (wa) wa.onclick = () => shared('whatsapp', 'lobby', link);
  const qb = $('#qrBtn'); if (qb) qb.onclick = () => { const q = $('#lbQr'); q.hidden = !q.hidden; qb.setAttribute('aria-expanded', String(!q.hidden)); if (!q.hidden) shared('qr', 'lobby', link); };
  const rb = $('#rulesBtn'); if (rb) rb.onclick = () => { closeSheets(); paintRules(); $('#rules').hidden = false; };
  if (host && me) loadRefs().then((f) => {
    const el = $('#lbNudge'); if (!el || !f || !f.email || !f.next) return;
    const prev = LEVELS.filter((x) => f.n >= x.n).pop(), base = prev ? prev.n : 0, left = f.next.n - f.n;
    el.innerHTML = `<div class="lb-nudge">${miniBack(f.next.back, 30)}<span class="t"><span><b>${left} more friend${left === 1 ? '' : 's'}</b> unlock${left === 1 ? 's' : ''} ${BACK_NAMES[f.next.back]}</span><span class="bar" aria-hidden="true"><i style="width:${Math.round((100 * f.n) / f.next.n)}%"></i></span></span><span class="muted">${f.n} / ${f.next.n}</span></div><p class="note" style="margin:6px 0 0">Friends count once they finish a game with you.</p>`;
  });
  const fb = $('#fillBtn'); if (fb) fb.onclick = async () => { const r = await withBusy(fb, 'Filling seats…', () => send('fillSeats', {}, true)); if (!r.ok && !r.net) toast(r.error || 'Couldn’t fill the seats.'); };
  const sb = $('#startBtn'); if (sb) sb.onclick = async () => { if (G.players.length < 2 && !(G.settings && G.settings.fill)) { toast('Send your link first. You need one more player to deal.'); return; } const r = await withBusy(sb, 'Dealing…', () => send('start', {}, true)); if (r && r.ok === false && !r.net && r.error) toast(r.error); };
  wireClaim();
}
// ---------- ready-up: everyone taps in, the round deals itself ----------
let readyTick = null, clockSkew = 0;
function readyStatus() {
  const ready = G.ready || [], n = ready.length, all = G.players.filter((p) => p.online).length;
  if (G.dealAt) { const s = Math.max(0, Math.ceil((G.dealAt - (Date.now() + clockSkew)) / 1000)); return { t: s > 0 ? `${n} of ${all} in · deals in 0:${String(s).padStart(2, '0')}` : 'Dealing…', hot: true }; }
  if (n >= 1) return { t: `${n} of ${all} in · needs 2`, hot: false };
  return { t: 'Tap in for the next round', hot: false };
}
function readyHTML() {
  const ready = new Set(G.ready || []), mine = ready.has(G.me), st = readyStatus();
  const ppl = G.players.slice(0, 7).map((p) => `<span class="rd-p ${ready.has(p.id) ? 'in' : ''} ${p.online ? '' : 'off'}" title="${p.id === G.me ? 'You' : esc(p.name)}${ready.has(p.id) ? ' · in' : ''}">${av(p.id, 'sm')}${ready.has(p.id) ? '<i class="rd-tick" aria-hidden="true"><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l5 5 9-10"/></svg></i>' : ''}</span>`).join('');
  return `<section class="ready-box" aria-label="Next round">
    <div class="rd-row"><div class="rd-ppl">${ppl}</div><span id="rdStatus" class="${st.hot ? 'hot' : ''}" role="status">${esc(st.t)}</span></div>
    <button class="btn ${mine ? 'rd-on' : 'gold'} block ov-go" id="readyBtn" aria-pressed="${mine}">${mine ? 'You’re in · tap to wait' : 'I’m in, deal me'}</button>
  </section>`;
}
function startReadyTick() {
  clearInterval(readyTick); readyTick = null;
  if (!G || G.status !== 'over' || G.practice) return;
  if (G.now) clockSkew = G.now - Date.now();
  readyTick = setInterval(() => {
    const el = $('#rdStatus'); if (!el || !G || G.status !== 'over') { clearInterval(readyTick); readyTick = null; return; }
    const st = readyStatus(); el.textContent = st.t; el.className = st.hot ? 'hot' : '';
  }, 500);
}

// ---------- keep your username: add an email (or a PIN when email is off) ----------
let keepLater = false, keepInfo = null, keepAskedOpen = false, keepRoundAsked = '';
function needsKeep() { return !!me && !me.tester && (me.protect === 'none' || (emailOn && me.protect === 'pin')); }
// ask once when the app opens (not mid-game); then after every finished round until they add one
// Pop-ups when the app opens, at most one: an unlock (it waits in its own queue) › the email ask › the powers intro.
// None on a first visit or the day you sign up, and none when Home's Now card is a game, an invite, your waiting
// table or the email code: those already are the one thing to do.
let popsShown = 0;
const signupDay = () => Date.now() - Number(load('lc-signed-up') || 0) < 864e5;
const nowBlocks = () => ['game', 'invite', 'table', 'confirm', 'offline'].includes(nowKind);
function popupAllowed() { return !!me && view === 'home' && !curCode && !popsShown && !signupDay() && !nowBlocks() && !$$('.sheet:not([hidden])').length; }
function notePopup(kind) { popsShown++; document.body.dataset.pops = popsShown + ':' + kind; track('home_popup_shown', { kind, now: nowKind || null }); }
function maybeAskOnOpen() {
  if (!me || view !== 'home' || curCode || keepAskedOpen) return;
  keepAskedOpen = true;
  setTimeout(async () => {
    if (!popupAllowed() || rewardQueue.length) return;
    const st = await loadMyStats();
    if (!popupAllowed() || rewardQueue.length) return;
    let a = { n: 0, at: 0 }; try { a = JSON.parse(load('lc-keep-asks') || '{"n":0,"at":0}'); } catch (e) {}
    if (needsKeep() && emailOn && st.played >= 3 && Date.now() - a.at >= 7 * 864e5) {
      store('lc-keep-asks', JSON.stringify({ n: a.n + 1, at: Date.now() })); notePopup('email'); openKeep('open'); return;
    }
    if (!load('lc-pw-intro') && st.played >= 1) { notePopup('powers_intro'); showIntro(); }
  }, 1200);
}
const SHIELD_IC = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l7 3v5c0 4.5-3 8.5-7 10-4-1.5-7-5.5-7-10V6z"/><path d="M9 12l2 2 4-4"/></svg>';
// your own numbers, for "Don't lose your 57 wins"
let myStats = null;
async function loadMyStats() {
  if (myStats && Date.now() - myStats.at < 60000) return myStats;
  const r = await send('leaderboard', { game: 'all', period: 'all', limit: 1 }, true);
  const m = (r.ok && r.mine) || {};
  myStats = { wins: m.wins || 0, played: m.played || 0, rank: m.rank || null, at: Date.now() };
  if (r.ok && me) store('lc-stats-c', JSON.stringify({ key: me.key, wins: myStats.wins, played: myStats.played, rank: myStats.rank }));
  return myStats;
}
function confirmInfo() { let c = null; try { c = JSON.parse(load('lc-confirm') || 'null'); } catch (e) {} return c && Date.now() - c.at < 9 * 60000 ? c : null; }
// a small card with the email field right in it: on Home, and after a round
function keepCardHTML(where, won) {
  if (!me) return '';
  if (me.pending) {
    const c = confirmInfo();
    return `<section class="keep2" id="keep_${where}" aria-labelledby="kt_${where}"><div class="k-top">${SHIELD_IC}<div><b id="kt_${where}">Confirm your email</b><p>${c ? `Type the code we sent to ${esc(me.pending)}.` : `We’ll send a code to ${esc(me.pending)}.`} It keeps @${esc(me.name)} yours on any phone.</p></div></div>
      ${c ? `<input class="inp pin-inp k-code" maxlength="6" inputmode="numeric" pattern="[0-9]*" autocomplete="one-time-code" placeholder="••••••" aria-label="6-digit code">` : `<button class="btn gold block k-send" style="min-height:52px">Send me the code</button>`}
      <p class="err k-err" role="alert"></p>
      <div class="k-links">${c ? '<button class="linkbtn k-resend">Send a new code</button>' : '<span></span>'}<button class="linkbtn muted k-change">Change email</button></div></section>`;
  }
  if (!needsKeep() || !emailOn) return '';
  const pf = playFirst && me.protect === 'none';
  const title = won ? (pf ? `Keep @${esc(me.name)} and this win` : 'Keep this win safe') : `Keep @${esc(me.name)} yours`;
  const line = emailGate && where === 'over' ? 'Add your email so they’re yours on any phone. You’ll need it before you start your next game.' : pf ? 'Add your email so they’re yours on any phone. Names without one are freed after a week without a game.'
    : won ? 'Add your email so your wins follow you to any phone.' : where === 'home' ? 'Your wins and rank are only on this phone. Add an email to sign in anywhere.' : 'Add your email so your wins follow you to any phone.';
  return `<section class="keep2" id="keep_${where}" aria-labelledby="kt_${where}"><div class="k-top">${SHIELD_IC}<div><b id="kt_${where}">${title}</b><p>${line}</p></div></div>
    <form class="k-row k-form"><input class="inp k-email" type="email" inputmode="email" autocomplete="email" maxlength="254" placeholder="you@example.com" aria-label="Your email"><button class="btn gold">Send code</button></form>
    <p class="err k-err" role="alert"></p></section>`;
}
let keepDraft = null; // { where, v, focus } so a redraw of the round-over sheet doesn't wipe what's typed
function wireKeepCard(where) {
  const box = $('#keep_' + where); if (!box) return;
  const field = box.querySelector('.k-email,.k-code');
  if (field) {
    if (keepDraft && keepDraft.where === where && keepDraft.kind === field.className) { field.value = keepDraft.v; if (keepDraft.focus) { field.focus(); try { field.setSelectionRange(field.value.length, field.value.length); } catch (e) {} } }
    const save = () => { keepDraft = { where, kind: field.className, v: field.value, focus: document.activeElement === field }; };
    field.addEventListener('input', save); field.addEventListener('focus', save); field.addEventListener('blur', () => setTimeout(() => { if (keepDraft && keepDraft.where === where) keepDraft.focus = document.activeElement === field || (document.activeElement === document.body && keepDraft.focus); }, 0));
  }
  const err = box.querySelector('.k-err');
  const f = box.querySelector('.k-form');
  if (f) f.onsubmit = async (e) => {
    e.preventDefault();
    const v = box.querySelector('.k-email').value.trim(), fix = emailTypo(v);
    if (!looksEmail(v)) { err.textContent = 'That doesn’t look like an email address.'; return; }
    if (fix && box.dataset.typo !== v) { box.dataset.typo = v; err.innerHTML = `Did you mean <button type="button" class="linkbtn k-fix">${esc(fix)}</button>?`; box.querySelector('.k-fix').onclick = () => { box.querySelector('.k-email').value = fix; err.textContent = ''; }; return; }
    const r = await withBusy(f.querySelector('.btn'), 'Sending…', () => send('emailStart', { purpose: 'add', who: v }, true));
    if (r.busy) return;
    if (!r.ok) { err.textContent = r.error || 'Couldn’t send a code.'; return; }
    track('keep_started', { from: where }); openKeep(where, { id: r.id, to: r.to });
  };
  const code = box.querySelector('.k-code');
  if (code) code.oninput = async () => {
    code.value = code.value.replace(/\D/g, '').slice(0, 6);
    if (code.value.length !== 6) return;
    const c = confirmInfo(); if (!c) return;
    code.disabled = true; err.textContent = 'Checking code…';
    const r = await send('emailVerify', { id: c.id, code: code.value }, true);
    code.disabled = false; err.textContent = '';
    if (!r.ok) { err.textContent = r.error || 'That code didn’t work.'; code.value = ''; code.focus(); return; }
    store('lc-confirm', ''); me.protect = 'email'; me.pending = null; saveMe(); myRefs = null;
    keepInfo = { to: r.to }; openKeep(where, null, 'done');
    rerender();
  };
  const sendNew = async () => {
    const r = await withBusy(box.querySelector('.k-send') || box.querySelector('.k-resend'), 'Sending…', () => send('emailStart', { purpose: 'confirm' }, true));
    if (r.net) return;
    if (!r.ok) { err.textContent = r.error || 'Couldn’t send a code.'; return; }
    store('lc-confirm', JSON.stringify({ id: r.id, at: Date.now() })); toast('Code sent to ' + r.to);
    box.outerHTML = keepCardHTML(where); wireKeepCard(where); const k = $('#keep_' + where + ' .k-code'); if (k) k.focus();
  };
  const sb = box.querySelector('.k-send'); if (sb) sb.onclick = sendNew;
  const rs = box.querySelector('.k-resend'); if (rs && rs.textContent) rs.onclick = sendNew;
  const ch = box.querySelector('.k-change'); if (ch) ch.onclick = () => openKeep(where);
}
function paintKeepHome() { const b = $('#keepHome'); if (b) b.innerHTML = ''; } // Home A: the Now card holds the code box, a slim line holds the ask
function maybeAskAfterRound() {
  if (!G || G.practice || G.admin || G.status !== 'over' || !needsKeep() || !G.order.includes(G.me)) return;
  const k = G.code + ':' + G.round; if (keepRoundAsked === k) return; keepRoundAsked = k;
  // the sheet pops up after a round only once you've played 3 rounds, and then once a week at most;
  // the rest of the time the ask is the small card on the result and the line on Home
  const last = Number(load('lc-keep-round-at') || 0);
  if (Date.now() - last < 7 * 864e5) return;
  loadMyStats().then((st) => {
    if (!st || st.played < 3) return;
    setTimeout(() => { if (G && G.status === 'over' && needsKeep() && $('#keepSheet').hidden) { store('lc-keep-round-at', String(Date.now())); openKeep('round_over'); } }, 1600);
  });
}
function openKeep(from, preset, startStep) {
  track('keep_shown', { from, method: emailOn ? 'email' : 'pin' });
  closeSheets();
  if (preset) keepInfo = preset;
  const card = $('#keepSheetCard');
  const gate = from === 'gate' && !!gateInfo;
  const paint = (step) => {
    const nm = esc(me.name);
    card.innerHTML = `<span class="grab" aria-hidden="true"></span>
      <button class="iconbtn sheet-close" data-close="keepSheet" aria-label="Close"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
      ${step === 'email' ? `<span style="color:var(--gold)">${SHIELD_IC}</span><div><h3 id="kpT" style="font-size:26px;margin:0 0 6px">${gate ? (me.protect === 'pin' ? `Keep ${nm} safe to keep playing` : 'Add your email to keep playing') : me.pending ? 'Change your email' : me.protect === 'pin' ? `Keep ${nm} safe` : `Keep @${nm} yours`}</h3><p style="margin:0;color:var(--soft);line-height:1.45">${me.protect === 'pin' ? 'Sign in on any phone with a code. Your name, wins and PIN all stay.' : gate ? `Right now @${nm} only lives on this ${matchMedia('(pointer: fine)').matches ? 'browser' : 'phone'}. Add your email to keep it, then your game starts.` : `Right now @${nm} only lives on this phone. Lose the phone or clear the browser and it’s gone.`}</p></div>
        <div class="kstats" id="kpStats" aria-label="Your numbers"><div><b>–</b><span>Wins</span></div><div><b>–</b><span>Games</span></div><div><b>–</b><span>Rank</span></div></div>
        <form id="kpForm" style="display:flex;flex-direction:column;gap:12px"><label class="fld" for="kpEmail">Your email<input id="kpEmail" class="inp" type="email" inputmode="email" autocomplete="email" placeholder="you@example.com" maxlength="254"></label>
        <p class="err" id="kpErr" role="alert"></p><button class="btn gold block" style="min-height:54px">Send code</button>
        <p class="note" style="text-align:center;margin:0">Only used to sign you in. Never shown to other players.${gate ? '' : ' Friend rewards need an email too.'}</p>
        ${gate ? `<div style="display:flex;justify-content:space-between;gap:12px"><button type="button" class="linkbtn" id="kpHome" style="color:var(--soft);min-height:44px">${gateInfo.entry === 'join' ? 'Not now' : 'Back to Home'}</button><button type="button" class="linkbtn" id="kpPractice" style="min-height:44px">Practice instead</button></div>`
          : `<button type="button" class="linkbtn" id="kpLater" style="align-self:center;color:var(--soft);min-height:44px">${from === 'open' ? 'Remind me tomorrow' : 'Not now'}</button>`}</form>`
      : step === 'code' ? `<div><h3 id="kpT" style="font-size:24px;margin:0 0 6px">Check your email</h3><p style="margin:0;font-size:16px;line-height:1.45;color:var(--soft)">We sent a 6-digit code to <b style="color:var(--ink)">${esc(keepInfo.to)}</b>. It works for 10 minutes.</p></div>
        <form id="kpForm" style="display:flex;flex-direction:column;gap:12px"><label class="fld" for="kpCode">6-digit code<input id="kpCode" class="inp pin-inp" maxlength="6" inputmode="numeric" pattern="[0-9]*" autocomplete="one-time-code" placeholder="••••••"></label>
        <p class="err" id="kpErr" role="alert"></p><button class="btn gold block" style="min-height:54px">Confirm</button>
        <div style="display:flex;justify-content:space-between;gap:12px"><button type="button" class="linkbtn" id="kpResend" style="min-height:44px" disabled>Send a new code in 0:30</button><button type="button" class="linkbtn" id="kpBack" style="min-height:44px">Use a different email</button></div>
        <p class="note" id="kpSpam" style="margin:0" hidden>No email yet? Check spam, or check the address is right.</p>
        ${gate ? '<p class="note" style="margin:0;text-align:center">Your game starts as soon as the code is in.</p>' : ''}</form>`
      : step === 'pin' ? `<div class="who-big">${avatarFor(me.name.toLowerCase(), me.name, { size: 'lg' })}<div><h3 id="kpT">Keep @${nm} yours</h3><p>Pick a PIN to sign in on another phone.</p></div></div>
        <form id="kpForm" style="display:flex;flex-direction:column;gap:12px"><label class="fld" for="kpPin">Choose a 4-digit PIN<input id="kpPin" class="inp pin-inp" maxlength="4" inputmode="numeric" pattern="[0-9]*" autocomplete="new-password" type="password" placeholder="••••"></label>
        <p class="err" id="kpErr" role="alert"></p><button class="btn gold block" style="min-height:54px">Save PIN</button></form>`
      : `<span class="big-ok"><svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></span>
        <div style="text-align:center"><h3 id="kpT" style="font-size:26px;margin:0 0 6px">@${nm} is yours</h3><p style="margin:0;color:var(--soft);line-height:1.45">${me.protect === 'email' ? `Sign in on any phone with <b style="color:var(--ink)">${esc(keepInfo && keepInfo.to ? keepInfo.to : 'your email')}</b> and a code.${myStats && myStats.wins ? ` Your ${myStats.wins} win${myStats.wins === 1 ? '' : 's'} come with you.` : ''}` : 'Sign in on another phone with your PIN.'}</p>
        ${me.protect === 'email' ? '<p class="note" style="margin:8px 0 0">Friend rewards are on: bring a friend to earn your first badge.</p>' : ''}</div>
        ${afterConfirm ? '<button class="btn gold block" style="min-height:54px" disabled>Taking you there…</button>' : '<button class="btn gold block" data-close="keepSheet" style="min-height:54px">Done</button>'}`}`;
    const cx = card.querySelector('.sheet-close');
    if (cx && gate && step !== 'done') cx.addEventListener('click', () => { if (afterConfirm) { track('email_gate_left', { how: 'closed', entry: gateInfo.entry, kind: gateInfo.kind }); afterConfirm = null; } });
    const f = $('#kpForm'); if (!f) return;
    const err = $('#kpErr');
    if (step === 'email') {
      const left = (how) => { track('email_gate_left', { how, entry: gateInfo.entry, kind: gateInfo.kind }); afterConfirm = null; $('#keepSheet').hidden = true; };
      $('#kpEmail').addEventListener('input', () => { if ($('#kpAsOwner')) err.textContent = ''; });
      if (gate) { $('#kpHome').onclick = () => { left('home'); if (view !== 'invite') showHome(); }; $('#kpPractice').onclick = () => { left('practice'); showHome(); openPracticeSetup(); }; }
      else $('#kpLater').onclick = () => { track('keep_skipped', { from }); $('#keepSheet').hidden = true; };
      loadMyStats().then((m) => { const el = $('#kpStats'); if (!el) return; const v = [m.wins, m.played, m.rank ? '#' + m.rank : '–']; el.querySelectorAll('b').forEach((b, i) => { b.textContent = v[i]; }); if (m.wins && !gate && !me.pending && me.protect !== 'pin') $('#kpT').textContent = `Don’t lose your ${m.wins} win${m.wins === 1 ? '' : 's'}`; });
      f.onsubmit = async (e) => {
      e.preventDefault(); const b = f.querySelector('.btn.gold:not(#kpAsOwner)');
      const v = $('#kpEmail').value.trim(), fix = emailTypo(v);
      if (fix && f.dataset.typo !== v) { f.dataset.typo = v; err.innerHTML = `Did you mean <button type="button" class="linkbtn" id="kpFix">${esc(fix)}</button>?`; $('#kpFix').onclick = () => { $('#kpEmail').value = fix; err.textContent = ''; }; return; }
      const r = await withBusy(b, 'Sending code…', () => send('emailStart', { purpose: 'add', who: $('#kpEmail').value }, true));
      if (r.busy) return;
      if (!r.ok) {
        err.textContent = r.error || 'Couldn’t send a code.';
        if (r.emailTaken && r.owner) { // their email is on another name: offer that one, and say this name's wins stay here
          err.innerHTML = `${esc(r.error)}<br><button type="button" class="btn gold block" id="kpAsOwner" style="min-height:52px;margin-top:10px">Sign in as @${esc(r.owner)}</button><span class="note" style="display:block;margin-top:8px">@${nm}’s wins stay with @${nm}. They don’t move to @${esc(r.owner)}.</span>`;
          $('#kpAsOwner').onclick = async () => { const then = afterConfirm; afterConfirm = null; $('#keepSheet').hidden = true; track('email_gate_left', { how: 'other_name', entry: gate ? gateInfo.entry : from }); await switchUser(); openSignIn(then); authStep = 'signin'; authName = r.owner; renderAuth(); goName(r.owner, true); };
        }
        return;
      }
      keepInfo = { id: r.id, to: r.to, resend: { purpose: 'add', who: $('#kpEmail').value } }; paint('code');
    }; }
    if (step === 'code') {
      setTimeout(() => $('#kpCode').focus(), 40);
      $('#kpBack').onclick = () => paint('email');
      // a new code after 30 s; after 45 s a hint to check spam and the address
      const rs = $('#kpResend'), t0 = Date.now(), tick = setInterval(() => {
        if (!document.body.contains(rs)) { clearInterval(tick); return; }
        const left = 30 - Math.floor((Date.now() - t0) / 1000);
        if (left > 0) rs.textContent = `Send a new code in 0:${String(left).padStart(2, '0')}`; else { rs.disabled = false; rs.textContent = 'Send a new code'; }
        if (Date.now() - t0 > 45000) $('#kpSpam').hidden = false;
      }, 1000);
      rs.onclick = async () => {
        const again = await send('emailStart', (keepInfo && keepInfo.resend) || { purpose: me.pending ? 'confirm' : 'add' }, true);
        if (!again.ok) { err.textContent = again.error || 'Couldn’t send a new code.'; return; }
        keepInfo.id = again.id; keepInfo.to = again.to || keepInfo.to; clearInterval(tick); toast('New code sent'); paint('code');
      };
      $('#kpCode').oninput = (e) => { e.target.value = e.target.value.replace(/\D/g, '').slice(0, 6); if (e.target.value.length === 6) f.requestSubmit(); };
      f.onsubmit = async (e) => {
        e.preventDefault(); const b = f.querySelector('.btn.gold');
        const r = await withBusy(b, 'Checking code…', () => send('emailVerify', { id: keepInfo.id, code: $('#kpCode').value }, true));
        if (r.busy) return;
        if (!r.ok) { err.textContent = r.error || 'That code didn’t work.'; $('#kpCode').value = ''; return; }
        keepInfo.to = r.to || keepInfo.to; me.protect = 'email'; me.pending = null; store('lc-confirm', ''); saveMe(); myRefs = null; track('keep_done', { from }); paint('done'); paintFbDots(); if (G && G.status === 'over') render(); else if (view === 'home') showHome(homeTab);
        if (afterConfirm) { const f = afterConfirm; afterConfirm = null; setTimeout(() => { $('#keepSheet').hidden = true; f(); }, 900); }
      };
    }
    if (step === 'pin') {
      setTimeout(() => $('#kpPin').focus(), 40);
      $('#kpPin').oninput = (e) => { e.target.value = e.target.value.replace(/\D/g, '').slice(0, 4); };
      f.onsubmit = async (e) => {
        e.preventDefault(); const r = await withBusy(f.querySelector('.btn.gold'), 'Saving…', () => send('setPin', { pin: $('#kpPin').value }, true)); if (r.net) return;
        if (!r.ok) { err.textContent = r.error || 'Couldn’t save that.'; return; }
        me.protect = 'pin'; paint('done'); if (G && G.status === 'over') render();
      };
    }
  };
  paint(startStep || (preset ? 'code' : emailOn ? 'email' : 'pin'));
  $('#keepSheet').hidden = false;
}

function wireOver() {
  wireKeepCard('over');
  const pn = $('#pwNudgeWa'); if (pn) pn.onclick = () => shared('whatsapp', 'powers_nudge', inviteLink());
  const sw = $('#seatWa'); if (sw) sw.onclick = () => shared('whatsapp', 'seat_round_over', inviteLink());
  const sc = $('#seatCopy'); if (sc) sc.onclick = () => { shared('copy', 'seat_round_over', inviteLink()); copyLink(tagLink(inviteLink(), 'copy')); };
  if (rewardQueue.length) setTimeout(maybeShowReward, 1500);
  const ob = $('#overBoard'); if (ob) ob.onclick = () => showBoard('game');
  const oc = $('#overChat'); if (oc) oc.onclick = openChat;
  const po = $('#prOpen'); if (po) po.onclick = () => { endPractice(); showHome(); needSignIn(() => createTable('practice')); };
  const ko = $('#keepOpen'); if (ko) ko.onclick = () => openKeep('round_over');
  const rb = $('#readyBtn'); if (rb) rb.onclick = () => { const on = !(G.ready || []).includes(G.me); withBusy(rb, on ? 'Counting you in…' : 'Taking you out…', () => send('ready', { on }, true)); };
  startReadyTick();
  const ol = $('#overLeave'); if (ol) ol.onclick = openLeave;
  const ps = $('#prSetup'); if (ps) ps.onclick = () => openPracticeSetup();
  const ph = $('#prHome'); if (ph) ph.onclick = () => { endPractice(); showHome(); };
  const ay = $('#alertYes'); if (ay) ay.onclick = async () => { store('lc-push-asked', '1'); $('#alertAsk').remove(); const ok = await enablePush(); toast(ok ? 'Turn alerts are on' : 'Alerts are off. You can turn them on from the menu.'); };
  const an = $('#alertNo'); if (an) an.onclick = () => { store('lc-push-asked', '1'); $('#alertAsk').remove(); };
}

/* ---------- watching ---------- */
function watchers() { return G && G.status === 'playing' && !G.practice ? G.players.filter((p) => !G.order.includes(p.id)) : []; }
function watchPanelHTML() {
  if (G.admin) return adminPanelHTML();
  const mine = G.players.find((p) => p.id === G.me);
  if (mine && mine.watchOnly) return `<section class="watch-panel" aria-label="You’re watching">
    <div class="wtop"><span class="pill" role="status">Watching</span></div>
    <p>You’re watching${G.host && nameOf(G.host) ? ' ' + esc(nameOf(G.host)) + '’s table' : ''}. Count me in, and you’re dealt in from the next round.</p>
    <div class="row2"><button class="btn gold" id="wpIn">Count me in</button><button class="btn" id="wpLeave">Leave table</button></div>
  </section>`;
  const others = watchers().filter((p) => p.id !== G.me).map((p) => p.name);
  return `<section class="watch-panel" aria-label="You’re watching">
    <div class="wtop"><span class="pill" role="status"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>Watching</span>${others.length ? `<span class="note">with ${esc(listNames(others.slice(0, 3)))}</span>` : ''}</div>
    <p>You’re in${me ? ', ' + esc(me.name) : ''}. You’re dealt in when this round ends. Meanwhile you can watch and chat, but not see anyone’s cards.</p>
    <div class="row2"><button class="btn light" id="wpChat">Say hi in chat</button><button class="btn" id="wpLeave">Leave table</button></div>
  </section>`;
}
function wireWatchPanel() {
  const c = $('#wpChat'); if (c) c.onclick = () => (isWide() ? $('#chatInp').focus() : openChat());
  const l = $('#wpLeave'); if (l) l.onclick = openLeave;
  const wi = $('#wpIn'); if (wi) wi.onclick = async () => { const r = await withBusy(wi, 'Counting you in…', () => send('countMeIn', {}, true)); if (r.ok) toast('You’re in from the next round'); };
  const ab = $('#wpAdmBack'); if (ab) ab.onclick = () => showAdmin();
  const nx = $('#wpNext'); if (nx) nx.onclick = () => adminNext();
}
function renderWatchers() {
  const w = watchers(), b = $('#watchBtn');
  // at a Play now table, people who arrive mid-round are friends someone sent the table to: say so, once each
  const arrived = G && G.pn && G.order.includes(G.me) ? w.filter((p) => p.id !== G.me) : [];
  renderWatchers.told = renderWatchers.told || new Set();
  for (const p of arrived) if (!renderWatchers.told.has(G.code + p.id)) { renderWatchers.told.add(G.code + p.id); toast(`${p.name} is here · they take a seat when this round ends`, 'chatmsg'); }
  const gi = $('#gInvite'); if (gi) gi.hidden = !(G && G.pn && !G.practice && me && G.status !== 'lobby' && G.players.some((p) => p.id === G.me));
  b.hidden = !w.length;
  $('#watchN').textContent = w.length;
  b.setAttribute('aria-label', `${w.length} watching`);
  const pop = $('#watchPop');
  if (!w.length) { pop.hidden = true; return; }
  pop.innerHTML = `<h3>Watching · dealt in next round</h3>${w.map((p) => `<span class="w">${avatarFor(p.name.toLowerCase(), p.name, { size: 'sm' })}${esc(p.name)}${p.id === G.me ? ' (you)' : ''}</span>`).join('')}`;
}
$('#gInvite').onclick = () => openInviteSheet('seat_game');
$('#watchBtn').onclick = (e) => { e.stopPropagation(); const p = $('#watchPop'); p.hidden = !p.hidden; $('#watchBtn').setAttribute('aria-expanded', String(!p.hidden)); };
document.addEventListener('click', (e) => { if (!e.target.closest('#watchPop,#watchBtn')) $('#watchPop').hidden = true; });

/* ---------- join requests (host) ---------- */
function renderRequests() {
  const bar = $('#reqBar'), reqs = (G && !G.practice && G.requests) || [];
  bar.hidden = !reqs.length;
  bar.innerHTML = reqs.map((r) => `<div class="req"><span class="t"><b>${esc(r.name)}</b> wants to join</span><button class="btn sm" data-admit="${esc(r.key)}" data-ok="0">Not now</button><button class="btn gold sm" data-admit="${esc(r.key)}" data-ok="1">Let in</button></div>`).join('');
}
$('#reqBar').addEventListener('click', (e) => {
  const b = e.target.closest('[data-admit]'); if (!b) return;
  b.disabled = true; send('admit', { key: b.dataset.admit, allow: b.dataset.ok === '1' });
});
socket.on('joinRequest', (m) => { if (m && m.code === curCode) { Snd.play('chat'); buzz(); } });

function wireClaim() { $$('#gMain [data-claim]').forEach((b) => { b.onclick = () => send('claimHost'); }); }

/* ---------- table ---------- */
function turnLeft() { if (G && G.practice) return IDLE_SKIP_S; return Math.min(IDLE_SKIP_S, Math.max(0, IDLE_SKIP_S - Math.floor((Date.now() - G.clockSkew - (G.turnAt || 0)) / 1000))); }
function clockText(sec) { return G && G.practice ? '' : '0:' + String(sec).padStart(2, '0'); }
function renderTable() {
  const prevScroll = $('#hand') ? $('#hand').scrollLeft : 0;
  const meId = G.me, seated = G.order.includes(meId), hand = G.hand || [];
  const myTurn = G.status === 'playing' && G.order[G.turn] === meId;
  if (hand.length !== 2 || !myTurn) armedCall = false;
  const top = G.top, cur = CVAR[G.color] || 'transparent', curU = G.order[G.turn];
  let pill, hint = '';
  if (G.status === 'over') { pill = `<span class="pill">${esc(nameOf(G.winner))} wins!</span>`; }
  else if (myTurn) {
    pill = `<span class="pill mine">Your turn <span class="clock" id="turnClock">${clockText(turnLeft())}</span></span>`;
    hint = G.pending > 0 ? `Stack a ${cv(top) === 'D' ? '+2 or +4' : '+4'}, or tap the pile to draw ${G.pending}.` : G.drew ? 'Play the card you drew, or pass.' : (isWide() ? 'Click a glowing card or press its number. Press D to draw.' : 'Play a glowing card, or tap the pile to draw.');
  } else {
    pill = `<span class="pill">${esc(nameOf(curU))}’s turn <span class="clock" id="turnClock">${clockText(turnLeft())}</span></span>`;
    const n = G.order.length, step = G.dir || 1;
    const who = (u) => (u === meId ? 'you' : nameOf(u));
    const n1 = G.order[mod(G.turn + step, n)], n2 = G.order[mod(G.turn + 2 * step, n)];
    const upNext = n < 3 || n2 === curU ? `${who(n1)[0].toUpperCase() + who(n1).slice(1)} ${n1 === meId ? 'are' : 'is'} next` : `${who(n1)[0].toUpperCase() + who(n1).slice(1)} ${n1 === meId ? 'are' : 'is'} next, then ${who(n2)}`;
    hint = G.pending > 0 ? `${nameOf(curU)} must stack or draw ${G.pending}.` : isOnline(curU) ? upNext : `${nameOf(curU)} seems to be offline.`;
  }
  const R = { discard: [top], color: G.color, pending: G.pending };
  const playable = myTurn ? hand.filter((c, i) => (!G.drew || i === hand.length - 1) && canPlay(c, R)).length : 0;
  const wide = isWide(), small = window.innerHeight < 760;
  if (!wide) { renderPhoneTable({ prevScroll, seated, hand, myTurn, hint, R, small }); return; }
  const ring = ringHTML(myTurn);
  lastTopV = topKey(); flipRing = false;
  $('#gMain').innerHTML = `
    <div class="center" style="gap:8px;padding-top:4px">
      ${ring}
      <div class="status wstatus" style="min-height:0"><div class="srow" role="status">${pill}<div class="actions" id="actions"></div></div><span class="hint2">${esc(hint)}</span><p class="lastmove ${lastPower() ? 'pw' : ''}" aria-live="polite">${lastPower() ? BOLT : ''}${esc(lastMoveText())}</p></div>
    </div>
    ${seated ? `<div class="handwrap" id="handwrap"><div class="handlabel"><span>Your hand · ${hand.length}</span><span id="swipeHint">${myTurn && G.status === 'playing' ? `<span class="play">${playable} playable</span>` : G.wins[meId] ? G.wins[meId] + '★ wins' : ''}</span></div><button class="scrollbtn l" id="scrL" aria-label="Scroll hand left" hidden>‹</button><div class="hand" id="hand"></div><button class="scrollbtn r" id="scrR" aria-label="Scroll hand right" hidden>›</button></div>`
      : watchPanelHTML()}
    ${G.status === 'over' && !G.admin ? overHTML() : ''}`;
  renderActions();
  if (seated) renderHand(hand, myTurn, prevScroll, R);
  $('#drawPile').onclick = doDraw;
  const nb = $('#nextBtn'); if (nb) nb.onclick = () => withBusy(nb, 'Dealing…', () => send('start', {}, true));
  wireOver();
  const ob = $('#overBoard'); if (ob) ob.onclick = () => showBoard('game');
  wireEnd();
  const nu = $('#nudgeBtn'); if (nu) nu.onclick = async () => { const r = await withBusy(nu, 'Nudging…', () => send('nudge', {}, true)); if (r.ok) toast(`Nudged ${nameOf(G.host)}`); };
  wireClaim();
}
/* ---------- phone table: an "Up next" queue on top, the piles in the middle, your hand below ---------- */
const ORD = (k) => (k === 1 ? 'next' : k === 2 ? '2nd' : k === 3 ? '3rd' : k + 'th');
function upNextOrder() {
  const n = G.order.length, step = G.dir === -1 ? -1 : 1, ups = [];
  for (let i = 1; i < n; i++) ups.push(G.order[mod(G.turn + i * step, n)]);
  return ups;
}
function lastMoveText() {
  const lg = (G.log || []).slice(-1)[0];
  if (!lg) return '';
  return fmt(lg.msg).replace(/ · play now goes (anti)?clockwise/, ' · order reversed');
}
// Everyone sits in one fixed row, left to right in play order; only the highlight moves.
// A Reverse flips the row once so left to right is still the order of play. No scrolling: up to 10 fit.
// Phone table: name tags for everyone else in play order, the piles, one turn box, your hand, two buttons.
function skipLeft() { return G && G.skipAt ? Math.max(0, Math.ceil((G.skipAt + G.clockSkew - Date.now()) / 1000)) : 0; }
function seatsHTML() {
  if (!isWide() && G.order.length >= 5) return stripHTML();
  const n = G.order.length, playing = G.status === 'playing', curU = G.order[G.turn], step = G.dir === -1 ? -1 : 1;
  const mi = G.order.indexOf(G.me), from = mi >= 0 ? mi : mod(G.turn - step, n);
  const others = []; for (let i = 1; i <= n; i++) { const u = G.order[mod(from + i * step, n)]; if (u !== G.me && !others.includes(u)) others.push(u); }
  const nextU = playing ? G.order[mod(G.turn + step, n)] : null;
  const revTag = playing && n > 2 && revMark && revMark.round === G.round && revMark.turnAt === G.turnAt;
  // you sit at the end of the row: everyone else in the order they play after you, then you
  const row = mi >= 0 ? others.concat(G.me) : others;
  const lp = lastPower();
  const tags = row.map((u) => {
    const isCur = playing && u === curU, c = count(u), off = !isOnline(u), me = u === G.me, glow = lp && lp.u === u && !me;
    let sub = c === 1 ? 'Last card!' : c + ' cards', cls = c === 1 ? 'warn' : '';
    if (me) { if (isCur) { sub = 'Your turn'; cls = 'now'; } }
    else if (isCur) {
      if (G.practice || !off) sub = '<span class="think" aria-hidden="true"><i></i><i></i><i></i></span>';
      if (G.practice) {}
      else if (off && G.skipAt) sub = 'skips in <span id="skipClock">0:' + String(skipLeft()).padStart(2, '0') + '</span>';
      cls = off ? 'warn' : 'now';
    } else if (off && !G.practice) { sub = 'offline'; cls = 'warn'; }
    else if (playing && u === nextU) { sub = 'next'; cls = c === 1 ? 'warn' : ''; }
    if (glow) { sub = '⚡ ' + lp.k; cls = 'pw'; }
    const aria = `${me ? 'You' : esc(nameOf(u))}, ${c} card${c === 1 ? '' : 's'}${isCur ? ', playing now' : ''}${off && !me ? ', offline' : ''}`;
    const usedPw = G.powers && G.powers.used && G.powers.used[u];
    return `<li class="t2-tag ${isCur ? 'cur' : ''} ${off && !me ? 'off' : ''} ${me ? 'me' : ''} ${glow ? 'pwglow' : ''}" data-u="${esc(u)}" aria-label="${aria}${usedPw ? ', used ' + usedPw.map((k) => POWER_INFO[k] ? POWER_INFO[k].name : k).join(' and ') : ''}"${isCur ? ' aria-current="true"' : ''}><span class="qavw">${av(u, '', false)}<span class="qct ${c === 1 ? 'one' : ''}" aria-hidden="true">${c}</span>${lvlOf(u) ? badgeHTML(lvlOf(u), 'onav') : ''}${usedPw ? `<span class="pwu" aria-hidden="true">${BOLT}</span>` : ''}</span><span class="t2-who"><b>${me ? 'You' : esc(nameOf(u))}</b><span class="t2-sub ${cls}" aria-hidden="true">${sub}</span></span></li>`;
  }).join('');
  const cols = row.length === 4 ? 'c4' : row.length === 2 ? 'c2' : '';
  return `<section class="t2-seats ${row.length > 6 ? 'many' : ''}" aria-label="Seats, in play order">
    <div class="t2-lbl"><span>Play order <svg width="14" height="10" viewBox="0 0 16 10" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 5h13M10 1l4 4-4 4"/></svg></span>${revTag ? '<span class="t2-rev">⇄ Order reversed</span>' : ''}</div>
    <ol class="t2-grid ${cols} ${flipRing ? 'flip' : ''}">${tags}</ol>
  </section>`;
}
function stripHTML() {
  const n = G.order.length, playing = G.status === 'playing', step = G.dir === -1 ? -1 : 1;
  const start = playing ? G.turn : Math.max(0, G.order.indexOf(G.me));
  const curU = playing ? G.order[G.turn] : null, nextU = playing ? G.order[mod(G.turn + step, n)] : null, lp = lastPower();
  const row = []; for (let i = 0; i < n; i++) { const u = G.order[mod(start + i * step, n)]; if (u !== G.me) row.push(u); }
  const chips = row.map((u) => {
    const c = count(u), off = !isOnline(u) && !G.practice, cur = u === curU, nx = u === nextU, glow = lp && lp.u === u;
    const named = cur || nx;
    const sub = cur ? (off ? 'offline' : '<span class="think" aria-hidden="true"><i></i><i></i><i></i></span>') : nx ? 'next' : '';
    return `<li class="t2-chip ${cur ? 'cur' : ''} ${nx ? 'nx' : ''} ${off ? 'off' : ''} ${glow ? 'pwglow' : ''}" data-u="${esc(u)}" aria-label="${esc(nameOf(u))}, ${c} card${c === 1 ? '' : 's'}${cur ? ', playing now' : nx ? ', next' : ''}${off ? ', offline' : ''}"${cur ? ' aria-current="true"' : ''}>
      <span class="qavw">${av(u, '', true)}<span class="qct ${c === 1 ? 'one' : ''}" aria-hidden="true">${c}</span></span>${named ? `<span class="t2-who"><b>${esc(nameOf(u))}</b><span class="t2-sub">${sub}</span></span>` : ''}</li>`;
  }).join('');
  return `<section class="t2-seats strip" aria-label="Seats, in play order">
    <div class="t2-lbl"><span>Play order · ${n} players</span></div>
    <ol class="t2-strip" id="seatStrip" tabindex="0" aria-label="Players, in play order">${chips}</ol>
  </section>`;
}
// the newest log line, if it says you were caught without calling Last card
function caughtNow() {
  const lg = (G.log || []).slice(-1)[0];
  return !!(lg && lg.kind === 'catch' && lg.msg.includes('caught {{' + G.me + '}}'));
}
function turnBoxText(myTurn, seated) {
  const curU = G.order[G.turn], playing = G.status === 'playing', hand = G.hand || [];
  const R = { discard: [G.top], color: G.color, pending: G.pending };
  if (G.status === 'over') return { title: G.winner === G.me ? 'You win!' : nameOf(G.winner) + ' wins!', hint: '' };
  if (myTurn) {
    const ps = powerState(), lp = lastPower();
    if (swapMode) return { title: 'Pick a card to swap', hint: 'It goes back in the deck. You get the top card. Then play as normal.' };
    if (G.fresh && G.fresh.uid === G.me) return G.fresh.kind === 'wild' ? { title: 'A Wild for you', hint: 'Play it now, or keep it for later.' } : { title: 'You got ' + (cv(G.fresh.card) === 'W' ? 'a Wild' : cardName(G.fresh.card)), hint: 'Nice swap. Now play a card or draw.' };
    if (lp && lp.u === G.me && lp.k === 'Shield' && !(G.pending > 0)) return { title: 'Blocked!', hint: 'Now play as normal: match the colour or number.' };
    if (G.pending > 0) return { title: '+' + G.pending + ' stacked on you', hint: ps && ps.usable.includes('shield') ? `Play a ${cv(G.top) === 'D' ? '+2' : '+4'}, take ${G.pending}, or block it with Shield. Then play as normal.` : `Play a ${cv(G.top) === 'D' ? '+2 or +4' : '+4'} to pass it on, or take ${G.pending} from the deck.`, urgent: true };
    if (G.drew) {
      const ok = hand.length && canPlay(hand[hand.length - 1], R);
      return ok ? { title: 'Play it or keep it', hint: 'Only the card you just drew can go now.' } : { title: 'No match', hint: 'The card you drew doesn’t match. Keep it to end your turn.' };
    }
    if (hand.length === 2) return { title: 'Your turn', hint: armedCall ? 'Called. Now play a card.' : 'Call Last card first, then play.' };
    const lg = (G.log || []).slice(-1)[0];
    if (G.order.length === 2 && lg && /goes again|is skipped/.test(lg.msg) && lg.msg.startsWith('{{' + G.me + '}}')) return { title: 'Your turn', hint: 'With two players, Skip and Reverse give you another turn.' };
    return { title: 'Your turn', hint: 'Match the colour or number.' };
  }
  if (!playing) return { title: '', hint: '' };
  if (seated && caughtNow()) return { title: 'Caught! +2 cards', hint: 'You played your second-last card without calling Last card. Tap it before you play next time.', urgent: true };
  const n = G.order.length, step = G.dir === -1 ? -1 : 1;
  let place = 0; for (let i = 1; i < n; i++) if (G.order[mod(G.turn + i * step, n)] === G.me) { place = i; break; }
  const between = []; for (let i = 1; i < place; i++) between.push(nameOf(G.order[mod(G.turn + i * step, n)]));
  const title = `${nameOf(curU)} is ${G.practice ? 'thinking' : 'playing'}`;
  const line = !seated ? 'You’re dealt in next round' : place === 1 ? 'You’re next' : `You’re ${ORD(place)}` + (between.length && between.length <= 2 ? ' · after ' + listNames(between) : between.length ? ` · ${place - 1} to go` : '');
  let hint = G.pending > 0 ? `${nameOf(curU)} must stack or take ${G.pending}. ${line}.` : line + '.';
  let thinking = true;
  if (!G.practice && !isOnline(curU)) { thinking = false; hint = G.skipAt ? `${nameOf(curU)}’s signal dropped. We’ll hold the turn, then skip them.` : `${nameOf(curU)} seems to be offline.`; }
  else if (seated && hand.length === 1) hint = 'One card to go. Play it on your turn to win.';
  else { const lp = lastPower(); if (lp && lp.u === curU) hint = `They just used ${lp.k}. ${line}.`; else { const one = G.order.find((u) => u !== curU && u !== G.me && count(u) === 1); if (one) hint += ` ${nameOf(one)} has one card left.`; } }
  return { title, hint, who: curU, thinking };
}
// what can go on the pile right now: "Blue or 4", "Blue to match" after a Wild, "+2 or +4 only" during a stack
function matchHint() {
  if (!G || !G.top || !COLORS[G.color]) return '';
  const v = cv(G.top);
  if (G.pending > 0) return v === 'D' ? '+2 or +4 only' : '+4 only';
  if (v === 'W' || v === 'F') return COLORS[G.color] + ' to match';
  return COLORS[G.color] + ' or ' + ({ S: 'Skip', R: 'Reverse', D: '+2' }[v] || label(G.top));
}
// the last few moves, newest last and brightest
function feedLines(k) {
  return (G.log || []).slice(-k).map((lg) => (lg.kind === 'power' ? '\u26A1 ' : '') + fmt(lg.msg.replace(/^(\{\{[^}]+\}\}) draws (\d+)$/, '$1 took $2'))
    .replace(/ · play now goes (anti)?clockwise/, ' · order reversed')
    .replace(/ without a Last card call · \+2 cards$/, ' · +2 cards'));
}
function tableScale() { const h = window.innerHeight; return h < 700 ? 0.7 : h < 780 ? 0.82 : G.order.length > 4 ? 0.88 : 1; }
function ringHTMLTurn(busy) {
  const left = turnLeft(), rc = left <= 5 ? '#ff6b6b' : left <= 15 ? '#ff9a52' : 'var(--ink)';
  return `<span class="t2-ring" id="turnRing" style="--p:${Math.round(100 * left / IDLE_SKIP_S)};--rc:${rc};color:${rc}" ${busy ? 'hidden' : ''}><b id="turnSec" aria-label="${left} seconds left">${left}</b></span><span class="t2-clock" id="turnBusy" ${busy ? '' : 'hidden'}><i class="spin" aria-hidden="true"></i>Sending…</span>`;
}
function renderPhoneTable({ prevScroll, seated, hand, myTurn, R }) {
  const top = G.top, playing = G.status === 'playing';
  const k = tableScale(), P = Math.round(104 * k), D = Math.round(84 * k), small = k < 0.75;
  const fresh = lastTopV !== topKey() && !dealFx;
  const held = heldNow();
  const tb = held ? { title: 'Your turn is held', hint: heldHint(held) } : turnBoxText(myTurn, seated);
  const busy = pendingPlay && pendingPlay.v === G.v;
  const theirs = seated && playing && !myTurn;
  $('#gMain').classList.toggle('held', !!held); $('#gMain').classList.toggle('theirs', theirs);
  const take = myTurn && G.pending > 0, keep = myTurn && G.drew;
  const dlabel = take ? `Take ${G.pending}` : keep ? 'Keep it' : small ? `Draw · ${G.deckCount}` : `Draw · ${G.deckCount} left`;
  const over = G.status === 'over' && !G.admin && overReady();
  const feed = feedLines(over || small || (!isWide() && G.order.length >= 5) ? 1 : window.innerHeight >= 830 ? 3 : 2);
  $('#gMain').innerHTML = `
    ${over ? '' : seatsHTML()}
    <div class="center t2-mid ${over ? 'won' : ''}">
      ${over ? '' : `<div class="piles">
        <div class="pilecol">
          <button class="drawpile ${myTurn && !G.drew ? 'can' : ''}" id="drawPile" aria-label="Last Card deck: draw a card, ${G.deckCount} left" style="width:${D + 6}px;height:${Math.round(D * 1.52) + 6}px"><span aria-hidden="true">${backHTML(D, 'shadow', G.deckBack)}${backHTML(D, '', G.deckBack)}</span></button>
          ${seated && playing ? `<button class="drawbtn ${take ? 'take' : keep ? 'keep' : ''}" id="drawBtn" data-a="${keep ? 'pass' : 'draw'}" ${myTurn ? '' : 'disabled'}><i class="spin" aria-hidden="true"></i><span>${dlabel}</span></button>` : `<span class="pilelbl">${G.deckCount} left</span>`}
        </div>
        <div class="pilecol discard-wrap">
          ${G.pending > 0 ? `<span class="stackb">+${G.pending}</span>` : ''}
          <div class="discard">${top ? cardHTML(top, { w: P, cls: fresh && !fxFlying ? 'pop' : '' }) : ''}</div>
          <span class="matchchip ${G.pending > 0 ? 'hot' : ''}" style="--cur:${G.pending > 0 ? '#ff8a3d' : CVAR[G.color] || 'transparent'}"><i></i>${esc(matchHint())}</span>
        </div>
      </div>`}
      ${over ? `<div class="discard wincard">${top ? cardHTML(top, { w: 74 }) : ''}</div><p class="t2-wonline">${esc(winLine())}</p>` : `<ul class="t2-feed ${fresh ? 'new' : ''}" aria-label="Last moves" aria-live="polite">${feed.map((t) => t.startsWith('\u26A1 ') ? `<li class="pwl">${BOLT}<span class="sr">Power: </span>${esc(t.slice(2))}</li>` : `<li>${esc(t)}</li>`).join('')}</ul>`}
    </div>
    ${playing && tb.title ? `<div class="t2-turn ${myTurn ? 'mine' : ''} ${held ? 'held' : ''} ${tb.urgent ? 'urgent' : ''}" id="turnBox" role="${tb.urgent ? 'alert' : 'status'}">
      ${tb.who ? `<span class="t2-who-av">${av(tb.who, '')}</span>` : ''}<span class="t2-tx"><b class="t2-title">${esc(tb.title)}${tb.who && tb.thinking ? ' <span class="think" aria-hidden="true"><i></i><i></i><i></i></span>' : ''}</b>${tb.hint ? `<span class="t2-hint" ${held ? 'id="heldHint"' : ''}>${esc(tb.hint)}</span>` : ''}</span>
      ${held ? `<span class="t2-ring paused" aria-label="Held for ${held.left} more seconds"><b id="heldSec">${held.left}</b></span>` : myTurn && !G.practice ? ringHTMLTurn(busy) : ''}
    </div>` : ''}
    ${seated && !over ? `<div class="t2-acts" id="actions"></div>
      <div class="handwrap q2 ${myTurn ? 'myturn' : ''}" id="handwrap"><button class="scrollbtn l" id="scrL" aria-label="Scroll hand left" hidden>‹</button><div class="hand" id="hand"></div><button class="scrollbtn r" id="scrR" aria-label="Scroll hand right" hidden>›</button></div>`
      : over ? '' : watchPanelHTML()}
    ${over ? overHTML() : ''}`;
  lastTopV = topKey(); flipRing = false; qAdvance = false;
  if (!over) wireWatchPanel();
  renderActions();
  if (seated && !over) renderHand(hand, myTurn, prevScroll, R);
  const dp = $('#drawPile'); if (dp) dp.onclick = doDraw;
  wireDrawBtn();
  const nb = $('#nextBtn'); if (nb) nb.onclick = () => withBusy(nb, 'Dealing…', () => send('start', {}, true));
  wireOver();
  wireEnd();
  const nu = $('#nudgeBtn'); if (nu) nu.onclick = async () => { const r = await withBusy(nu, 'Nudging…', () => send('nudge', {}, true)); if (r.ok) toast(`Nudged ${nameOf(G.host)}`); };
  wireClaim();
}
function wireDrawBtn() {
  const t = $('#drawBtn'); if (!t) return;
  t.onclick = async () => {
    if (t.disabled || t.classList.contains('wait')) return;
    const a = t.dataset.a;
    if (a === 'draw' && G.drew) return;
    const lbl = t.querySelector('span'), was = lbl.textContent;
    const tm = setTimeout(() => { t.classList.add('wait'); lbl.textContent = a === 'pass' ? 'Keeping…' : G.pending > 0 ? 'Taking…' : 'Drawing…'; }, 250);
    const r = await send(a); clearTimeout(tm);
    if (!r.ok && t.isConnected) { t.classList.remove('wait'); lbl.textContent = was; }
  };
}
// the winning card shows on its own for a moment before the results come up
let overAt = { k: '', at: 0 };
function overReady() {
  const k = G.code + ':' + G.round;
  if (overAt.k !== k) { overAt = { k, at: Date.now() }; if (!reducedMotion()) { setTimeout(() => { if (G && G.status === 'over' && view === 'game') render(); }, 1300); return false; } }
  return reducedMotion() || Date.now() - overAt.at >= 1250;
}
function winLine() {
  const lg = [...(G.log || [])].reverse().find((l) => / played .+(last card|wins)/.test(l.msg) || l.kind === 'win');
  if (lg && G.top && / played /.test(lg.msg)) return `${G.winner === G.me ? 'You' : nameOf(G.winner)} played ${cardName(G.top)}, ${G.winner === G.me ? 'your' : 'their'} last card`;
  return lg ? fmt(lg.msg) : '';
}
/* ---------- card effects ----------
   Worked out from what changed between two states, so they look the same for everyone.
   Every played card flies from the player to the pile; Skip, Reverse, Wild, +2 and +4 add one move that
   shows who it hits. Each plays once, never blocks a tap, and is skipped when the phone asks for less motion. */
const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
function fxFrom(prev) {
  const played = (G.pile || 0) > (prev.pile || 0);
  const by = prev.order[prev.turn];
  const draws = {};
  for (const u of G.order) { const d = ((G.counts || {})[u] || 0) - ((prev.counts || {})[u] || 0); if (d > 0 && !(played && u === by)) draws[u] = d; }
  const n = prev.order.length, step = prev.dir === -1 ? -1 : 1;
  return { played, by, card: played ? G.top : null, draws, next: prev.order[mod(prev.turn + step, n)] };
}
function avEl(u) { return $(`#gMain [data-u="${CSS.escape(u)}"] .av`); }
function centerOf(r) { return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }
function playedFromRect(u) {
  if (u === G.me) {
    if (lastTap && Date.now() - lastTap.at < 20000) return lastTap.rect;
    const h = $('#hand'); return h ? h.getBoundingClientRect() : null;
  }
  const a = avEl(u); return a ? a.getBoundingClientRect() : null;
}
// where cards for player u should land: your hand for you, otherwise their picture
function targetRect(u) {
  if (u === G.me) { const h = $('#hand'); if (h) { const r = h.getBoundingClientRect(); return { left: r.right - 90, top: r.top + 10, width: 70, height: r.height - 20 }; } }
  const a = avEl(u); return a ? a.getBoundingClientRect() : null;
}
function fxLayer(html, x, y, w, h) {
  const el = document.createElement('div'); el.className = 'fxl'; el.innerHTML = html || '';
  Object.assign(el.style, { left: x - w / 2 + 'px', top: y - h / 2 + 'px', width: w + 'px', height: h + 'px' });
  document.body.appendChild(el); return el;
}
function runFx(fx, from) {
  if (reducedMotion() || !document.body.animate) return;
  const pile = $('#gMain .discard .card'), drawEl = $('#drawPile');
  const v = fx.card ? cv(fx.card) : '', wild = fx.card ? cc(fx.card) === 'w' : false, heavy = v === 'F';
  const land = fx.played && pile && from ? 420 : 0;
  if (fx.played && pile && from) flyIn(pile, from, heavy);
  if (fx.played && pile) {
    setTimeout(() => {
      const p = $('#gMain .discard .card') || pile; const c = centerOf(p.getBoundingClientRect());
      if (heavy) { shakeTable(); Snd.play('thud'); }
      if (v === 'S') { shock(c, CVAR[cc(fx.card)]); stampOn(fx.next, c); Snd.play('skip'); }
      else if (v === 'R') {
        p.animate([{ transform: 'rotate(0)' }, { transform: 'rotate(180deg)' }], { duration: 450, easing: 'ease-in-out' });
        if (G.order.length > 2) orbit(c); else stampOn(fx.next, c);
        Snd.play(G.order.length > 2 ? 'reverse' : 'skip');
      }
      if (wild) {
        const o = p.querySelector('.ring');
        if (o) o.animate([{ transform: 'translate(-50%,-50%) rotate(0deg)' }, { transform: 'translate(-50%,-50%) rotate(720deg)' }], { duration: 800, easing: 'cubic-bezier(.2,.6,.2,1)' });
        setTimeout(() => wash(c, CVAR[G.color]), heavy ? 120 : 520);
        if (!heavy) Snd.play('wild');
      }
    }, land);
  }
  // cards drawn: fly backs from the draw pile to whoever took them
  const after = fx.played && (v === 'D' || v === 'F') ? land + (heavy ? 650 : 250) : land;
  Object.entries(fx.draws).forEach(([u, k]) => {
    const hit = fx.played && (v === 'D' || v === 'F') && u === fx.next;
    tossTo(u, k, drawEl, after, () => {
      bump(u);
      if (hit) { stampOn(u, null); if (u === G.me) buzz(); }
    });
  });
}
function flyIn(pile, from, heavy) {
  const r = pile.getBoundingClientRect();
  const ghost = pile.cloneNode(true);
  Object.assign(ghost.style, { position: 'fixed', left: r.left + 'px', top: r.top + 'px', margin: '0', zIndex: '40', pointerEvents: 'none' });
  document.body.appendChild(ghost); pile.style.visibility = 'hidden';
  const a0 = centerOf(from), b0 = centerOf(r), s0 = Math.max(0.3, Math.min(1, from.width / r.width));
  const a = ghost.animate([
    { transform: `translate(${a0.x - b0.x}px,${a0.y - b0.y}px) scale(${s0}) rotate(-18deg)`, opacity: 0.7 },
    { transform: `scale(${heavy ? 1.14 : 1.05})`, opacity: 1, offset: 0.8 },
    { transform: 'none', opacity: 1 }], { duration: heavy ? 480 : 420, easing: 'cubic-bezier(.2,.7,.3,1)' });
  const done = () => { ghost.remove(); pile.style.visibility = ''; };
  a.onfinish = done; a.oncancel = done;
}
function shakeTable() {
  const m = $('#gMain'); if (!m) return;
  m.animate([{ transform: 'none' }, { transform: 'translate(-6px,3px)' }, { transform: 'translate(6px,-3px)' }, { transform: 'translate(-4px,2px)' }, { transform: 'translate(3px,-1px)' }, { transform: 'none' }], { duration: 280, easing: 'linear' });
}
function shock(c, color) {
  const el = fxLayer('', c.x, c.y, 150, 150); el.classList.add('fx-shock'); el.style.borderColor = color;
  el.animate([{ transform: 'scale(.35)', opacity: 0.95 }, { transform: 'scale(2)', opacity: 0 }], { duration: 450, easing: 'ease-out' }).onfinish = () => el.remove();
}
function orbit(c) {
  const el = fxLayer(`<svg viewBox="0 0 200 200" width="100%" height="100%"><path d="M 104 8 A 92 92 0 0 1 192 100" fill="none" stroke="#ffc94a" stroke-width="4" stroke-linecap="round"/><polygon points="90,8 105,0 105,16" fill="#ffc94a"/><path d="M 96 192 A 92 92 0 0 1 8 100" fill="none" stroke="#ffc94a" stroke-width="4" stroke-linecap="round"/><polygon points="110,192 95,184 95,200" fill="#ffc94a"/></svg>`, c.x, c.y, 200, 200);
  el.animate([{ transform: 'rotate(0)', opacity: 0 }, { opacity: 1, offset: 0.12 }, { transform: 'rotate(-300deg)', opacity: 1, offset: 0.8 }, { transform: 'rotate(-360deg)', opacity: 0 }], { duration: 750, easing: 'ease-in-out' }).onfinish = () => el.remove();
}
/* ---------- shuffle, deal and powers ----------
   They start from the server's new state: the board underneath is already drawn as it really is, and these
   play on top. A tap anywhere jumps to the end; nothing waits for them. Less motion: short fades. */
let dealFx = false, fxRun = [], fxTimers = [], fxEnd = [];
const DEAL_MS_C = 2050, DEAL_MS_NEXT_C = 800; // same as the server's DEAL_MS / DEAL_MS_NEXT: practice waits for the deal too
const dealWait = (s) => (s.round > 1 ? DEAL_MS_NEXT_C : DEAL_MS_C);
const topKey = () => G ? `${G.round}:${G.pile}:${G.top}` : '';
function fxAt(html, r) {
  const el = document.createElement('div'); el.className = 'fxa'; el.innerHTML = html || '';
  Object.assign(el.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
  document.body.appendChild(el); return el;
}
function fxAnim(el, frames, o) { const a = el.animate(frames, { fill: 'both', easing: 'cubic-bezier(.2,.8,.2,1)', ...o }); fxRun.push(a); a.onfinish = () => { fxRun = fxRun.filter((x) => x !== a); if (o && o.remove !== false) el.remove(); }; return a; }
function fxLater(ms, f) { const t = setTimeout(() => { fxTimers = fxTimers.filter((x) => x !== t); f(); }, ms); fxTimers.push(t); }
function fxDone(f) { fxEnd.push(f); }
// anything left on screen once its moment has passed goes away
const fxSweep = () => {
  $$('.fxa').forEach((e) => { if (!e.getAnimations().some((a) => a.playState === 'running')) e.remove(); });
  if (!fxRun.length && !fxTimers.length) { const ends = fxEnd; fxEnd = []; ends.forEach((f) => { try { f(); } catch (e) {} }); }
};
function skipFx() {
  const r = fxRun, ts = fxTimers, ends = fxEnd; fxRun = []; fxTimers = []; fxEnd = [];
  ts.forEach(clearTimeout); r.forEach((a) => { try { a.finish(); } catch (e) {} });
  $$('.fxa').forEach((e) => e.remove()); ends.forEach((f) => { try { f(); } catch (e) {} });
  dealFx = false;
}
document.addEventListener('pointerdown', () => { if (fxRun.length || fxTimers.length) skipFx(); }, true);
// read-only peek for the browser tests
window.__lcfx = () => ({ running: fxRun.length + fxTimers.length, dealing: dealFx, v: G && G.v, top: G && G.top, hand: G && G.hand ? G.hand.slice().sort().join() : '', left: G && G.status === 'playing' ? turnLeft() : null });
const shrinkTo = (from, r, k) => ({ left: r.left + r.width / 2 - (from.width * k) / 2, top: r.top + r.height / 2 - (from.height * k) / 2 });
// reveal a real card that was hidden under the animation: it turns face up
function turnUp(el, delay) {
  fxLater(delay, () => { el.style.visibility = ''; if (!reducedMotion()) fxAnim(el, [{ transform: 'scaleX(.02)' }, { transform: 'none' }], { duration: 110, easing: 'ease-out', remove: false }); });
}
function flipAway(ghost, delay) { fxAnim(ghost, [{ transform: ghost.dataset.t || 'none' }, { transform: (ghost.dataset.t || '') + ' scaleX(.02)' }], { duration: 110, delay, easing: 'ease-in' }); }
function playDeal() {
  skipFx(); dealFx = true;
  const deck = $('#drawPile'), pile = $('#gMain .discard .card'), cards = [...$$('#hand .hcard')].map((h) => h.querySelector('.card') || h);
  const hide = [...cards, pile].filter(Boolean);
  if (!deck || reducedMotion() || !document.body.animate) { hide.forEach((e) => e.animate && e.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 300 })); dealFx = false; return; }
  hide.forEach((e) => { e.style.visibility = 'hidden'; }); fxDone(() => hide.forEach((e) => { e.style.visibility = ''; }));
  fxDone(() => { dealFx = false; });
  const dr = (deck.querySelector('.card:last-child') || deck).getBoundingClientRect(), bw = Math.round(dr.width), box = { left: dr.left, top: dr.top, width: dr.width, height: dr.height };
  const back = () => backHTML(bw, '', G.deckBack);
  // round 2 on: no shuffle and a quicker deal (the server waits DEAL_MS_NEXT, not DEAL_MS)
  const quick = (G.round || 1) > 1, T = (ms) => quick ? Math.round(60 + (ms - 850) * 0.45) : ms;
  // 1 · shuffle: two halves split and riffle back together
  if (!quick) fxLater(300, () => Snd.play('shuffle'));
  for (let i = 0; i < (quick ? 0 : 8); i++) {
    const left = i % 2 === 0, k = i >> 1, el = fxAt(back(), box), dx = left ? -48 : 48, r = left ? -8 : 8;
    const back0 = (200 + k * 70 + (left ? 0 : 35)) / 500;
    fxAnim(el, [{ transform: `translateY(${-k * 2}px)` }, { transform: `translate(${dx}px,${6 - k * 2}px) rotate(${r}deg)`, offset: 0.26 }, { transform: `translate(${dx}px,${6 - k * 2}px) rotate(${r}deg)`, offset: back0 }, { transform: `translateY(${-k * 3}px)`, offset: Math.min(1, back0 + 0.2) }, { transform: `translateY(${-k * 3}px)` }], { duration: 550, delay: 300 });
  }
  // 2 · deal: face down, one at a time, round the table in play order
  const n = G.order.length, gap = 800 / (7 * n), mine = G.order.includes(G.me);
  for (let lap = 0; lap < 7; lap++) for (let j = 0; j < n; j++) {
    const u = G.order[(G.turn + j) % n], t = T(850 + (lap * n + j) * gap);
    // each card is made when it sets off, so no single frame has to build them all
    if (u === G.me && mine) {
      const c = cards[lap]; if (!c) continue;
      const flipAt = T(1700 + lap * 30);
      fxLater(t, () => {
        const tr = c.getBoundingClientRect(), k = tr.width / bw, to = shrinkTo(box, tr, k);
        const el = fxAt(back(), box); const end = `translate(${to.left - box.left}px,${to.top - box.top}px) scale(${k})`;
        el.dataset.t = end; el.style.transformOrigin = 'center';
        fxAnim(el, [{ transform: 'none' }, { transform: end, offset: Math.max(0.02, Math.min(0.95, 300 / (flipAt - t))) }, { transform: end }], { duration: Math.max(60, flipAt - t), remove: false });
        fxLater(Math.max(60, flipAt - t), () => { flipAway(el, 0); });
      });
      turnUp(c, flipAt + 110);
    } else {
      const a = avEl(u); if (!a) continue;
      fxLater(t, () => {
        const to = shrinkTo(box, a.getBoundingClientRect(), 0.42), el = fxAt(back(), box);
        fxAnim(el, [{ transform: 'none' }, { transform: `translate(${to.left - box.left}px,${to.top - box.top}px) scale(.42) rotate(-10deg)`, opacity: 1, offset: 0.92 }, { transform: `translate(${to.left - box.left}px,${to.top - box.top}px) scale(.42) rotate(-10deg)`, opacity: 0 }], { duration: 280 });
      });
    }
    if (n < 5 || j === 0) fxLater(t, () => Snd.play('deal'));
  }
  // 3 · the first card turns up onto the pile
  if (pile) {
    fxLater(T(1750), () => {
      const pr = pile.getBoundingClientRect(), k = pr.width / bw, to = shrinkTo(box, pr, k), el = fxAt(back(), box);
      el.dataset.t = `translate(${to.left - box.left}px,${to.top - box.top}px) scale(${k})`;
      fxAnim(el, [{ transform: 'none' }, { transform: el.dataset.t }], { duration: 150, remove: false });
      fxLater(150, () => flipAway(el, 0));
    });
    turnUp(pile, T(2010));
  }
  fxLater(T(2800), fxSweep);
  // 4 · who goes first
  fxLater(T(2050), () => {
    dealFx = false;
    const a = avEl(G.order[G.turn]); if (!a) return;
    const ring = fxAt('<i class="fx-ring gold"></i>', a.getBoundingClientRect());
    fxAnim(ring, [{ transform: 'scale(1)', opacity: 1 }, { transform: 'scale(1.6)', opacity: 0 }], { duration: 600, easing: 'ease-out' });
  });
}
// a power: what it did travels across the table
function playPower(u, k, prev) {
  if (!['swap', 'wild', 'shield'].includes(k)) return;
  Snd.play('power'); fxLater(2700, fxSweep);
  const deck = $('#drawPile'), pileEl = $('#gMain .discard .card'), you = u === G.me;
  const less = reducedMotion() || !document.body.animate;
  const dr = deck && (deck.querySelector('.card:last-child') || deck).getBoundingClientRect();
  const wiggle = (at) => fxLater(at, () => { if (deck && deck.animate) deck.animate([{ transform: 'none' }, { transform: 'rotate(-5deg) translateX(-6px)' }, { transform: 'rotate(4deg) translateX(5px)' }, { transform: 'none' }], { duration: 230 }); });
  const seat = !you && avEl(u) ? avEl(u).getBoundingClientRect() : null;
  const freshEl = you ? $('#hand .hcard.pwf .card') || $('#hand .hcard.pwf') : null;
  if (less) { if (freshEl && freshEl.animate) freshEl.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 300 }); return; }
  if (k === 'swap' && you && swapSlot && dr && freshEl) {
    const r0 = swapSlot.rect, old = fxAt(cardHTML(swapSlot.code, { w: r0.width }), r0), bw = dr.width;
    freshEl.style.visibility = 'hidden'; fxDone(() => { freshEl.style.visibility = ''; });
    // your card lifts, turns face down, goes into the deck
    fxAnim(old, [{ transform: 'none' }, { transform: 'translateY(-44px) scale(1.06)', offset: 0.65 }, { transform: 'translateY(-44px) scale(1.06) scaleX(.02)' }], { duration: 340 });
    const down = fxAt(backHTML(r0.width, '', G.deckBack), r0), k0 = bw / r0.width, to = shrinkTo(r0, dr, k0);
    fxAnim(down, [{ transform: 'translateY(-44px) scale(1.06) scaleX(.02)', opacity: 1 }, { transform: 'translateY(-44px) scale(1.06)', offset: 0.2 }, { transform: `translate(${to.left - r0.left}px,${to.top - r0.top}px) scale(${k0})`, offset: 0.95 }, { transform: `translate(${to.left - r0.left}px,${to.top - r0.top}px) scale(${k0})`, opacity: 0 }], { duration: 480, delay: 340 });
    wiggle(820);
    // the top card comes back to the same place and turns over
    fxLater(1050, () => {
      const fe = $('#hand .hcard.pwf .card') || freshEl, fr = fe.getBoundingClientRect(), k1 = fr.width / bw, to2 = shrinkTo(dr, fr, k1), up = fxAt(backHTML(bw, '', G.deckBack), dr);
      up.dataset.t = `translate(${to2.left - dr.left}px,${to2.top - dr.top}px) scale(${k1})`;
      fxAnim(up, [{ transform: 'none' }, { transform: up.dataset.t }], { duration: 360, remove: false });
      fxLater(360, () => flipAway(up, 0));
    });
    turnUp(freshEl, 1520);
    fxLater(1520, () => { const ring = fxAt('<i class="fx-ring"></i>', freshEl.getBoundingClientRect()); fxAnim(ring, [{ transform: 'scale(.8)', opacity: 1 }, { transform: 'scale(1.5)', opacity: 0 }], { duration: 500 }); });
    swapSlot = null;
  } else if (k === 'wild' && you && freshEl) {
    const btn = $('[data-a="pw"]') || $('#hand'), br = btn.getBoundingClientRect(), fr = freshEl.getBoundingClientRect();
    freshEl.style.visibility = 'hidden'; fxDone(() => { freshEl.style.visibility = ''; });
    const burst = fxAt('<i class="fx-ring"></i>', { left: br.left + br.width / 2 - 40, top: br.top + br.height / 2 - 40, width: 80, height: 80 });
    fxAnim(burst, [{ transform: 'scale(.3)', opacity: 1 }, { transform: 'scale(1.6)', opacity: 0 }], { duration: 400, easing: 'ease-out' });
    // it grows out of the button, rises, then flies to its place in your hand (measured when it sets off)
    const apex = { left: br.left + br.width / 2 - fr.width / 2 - 40, top: br.top - 110 - fr.height / 2, width: fr.width, height: fr.height };
    const el = fxAt(cardHTML('wW', { w: fr.width }), apex), ox = br.left + br.width / 2 - (apex.left + apex.width / 2), oy = br.top + br.height / 2 - (apex.top + apex.height / 2);
    fxAnim(el, [{ transform: `translate(${ox}px,${oy}px) scale(.3) rotate(-30deg)`, opacity: 0 }, { transform: 'scale(1.15)', opacity: 1, offset: 0.6 }, { transform: 'scale(1.15)' }], { duration: 500, delay: 50, remove: false });
    fxLater(560, () => {
      const fe = $('#hand .hcard.pwf .card') || freshEl, f2 = fe.getBoundingClientRect();
      fxAnim(el, [{ transform: 'scale(1.15)' }, { transform: `translate(${f2.left - apex.left}px,${f2.top - apex.top}px)` }], { duration: 450 });
    });
    turnUp(freshEl, 1010);
  } else if (k === 'shield') {
    const target = you ? $('#hand') : $(`#gMain [data-u="${CSS.escape(u)}"]`); if (!target) return;
    const tr = target.getBoundingClientRect(), n = (prev && prev.pending) || 2;
    const sh = fxAt('<i class="fx-shield"></i>', { left: tr.left - 6, top: tr.top - 6, width: tr.width + 12, height: tr.height + 12 });
    fxAnim(sh, [{ transform: 'scale(.85)', opacity: 0 }, { transform: 'none', opacity: 1, offset: 0.12 }, { transform: 'none', opacity: 1, offset: 0.55 }, { transform: 'scale(1.04)', opacity: 1, offset: 0.6 }, { transform: 'none', opacity: 1, offset: 0.75 }, { transform: 'none', opacity: 0 }], { duration: 2000 });
    const pr = pileEl ? pileEl.getBoundingClientRect() : tr, from = { left: pr.right - 24, top: pr.top - 12, width: 48, height: 30 };
    const badge = fxAt(`<span class="fx-pend">+${n}</span>`, from);
    const hx = tr.left + tr.width / 2 - 24 - from.left, hy = (you ? tr.top + 10 : tr.top + tr.height / 2 - 15) - from.top;
    fxAnim(badge, [{ transform: 'scale(1)' }, { transform: 'scale(1.3)', offset: 0.3 }, { transform: `translate(${hx}px,${hy}px) scale(1.5)`, offset: 0.7, easing: 'cubic-bezier(.6,0,.9,.4)' }, { transform: `translate(${hx + 120}px,${hy - 160}px) scale(.8) rotate(40deg)`, opacity: 0 }], { duration: 1500, delay: 200 });
    fxLater(1250, () => {
      const st = fxAt(`<span class="fx-blocked">Blocked +${n}</span>`, { left: tr.left + tr.width / 2 - 70, top: (you ? tr.top - 46 : tr.bottom + 6), width: 140, height: 40 });
      fxAnim(st, [{ transform: 'scale(1.6) rotate(-8deg)', opacity: 0 }, { transform: 'rotate(-8deg)', opacity: 1, offset: 0.12 }, { transform: 'rotate(-8deg)', opacity: 1, offset: 0.85 }, { transform: 'rotate(-8deg)', opacity: 0 }], { duration: 1500 });
      if (target.animate) target.animate([{ transform: 'none' }, { transform: 'translateY(3px)' }, { transform: 'none' }], { duration: 180 });
    });
  } else if (seat && dr && (k === 'swap' || k === 'wild')) {
    const bw = dr.width, s0 = shrinkTo(dr, seat, 0.42);
    const ring = fxAt('<i class="fx-ring"></i>', { left: seat.left - 8, top: seat.top - 8, width: seat.width + 16, height: seat.height + 16 });
    fxAnim(ring, [{ transform: 'scale(.9)', opacity: 0 }, { transform: 'none', opacity: 1, offset: 0.2 }, { transform: 'none', opacity: 1, offset: 0.8 }, { transform: 'none', opacity: 0 }], { duration: 2200 });
    const at = `translate(${s0.left - dr.left}px,${s0.top - dr.top}px) scale(.42)`;
    if (k === 'swap') {
      const a = fxAt(backHTML(bw, '', G.deckBack), dr);
      fxAnim(a, [{ transform: at, opacity: 0 }, { transform: at, opacity: 1, offset: 0.05 }, { transform: 'none', opacity: 1, offset: 0.95 }, { transform: 'none', opacity: 0 }], { duration: 420, delay: 400 });
      wiggle(820);
      const b = fxAt(backHTML(bw, '', G.deckBack), dr);
      fxAnim(b, [{ transform: 'none', opacity: 0 }, { transform: 'none', opacity: 1, offset: 0.05 }, { transform: at, opacity: 1, offset: 0.95 }, { transform: at, opacity: 0 }], { duration: 420, delay: 1060 });
    } else {
      const b = fxAt(backHTML(bw, '', G.deckBack), dr), above = `translate(${s0.left - dr.left + 30}px,${s0.top - dr.top - 70}px) scale(.42)`;
      fxAnim(b, [{ transform: above + ' scale(.6)', opacity: 0 }, { transform: above + ' scale(1.6)', opacity: 1, offset: 0.35 }, { transform: at, opacity: 1, offset: 0.9 }, { transform: at, opacity: 0 }], { duration: 900, delay: 400 });
      fxLater(1250, () => bump(u));
    }
  }
}
function wash(c, color) {
  const el = fxLayer('', c.x, c.y, 200, 200); el.classList.add('fx-wash'); el.style.setProperty('--wc', color);
  el.animate([{ transform: 'scale(.2)', opacity: 0.6 }, { transform: 'scale(5)', opacity: 0 }], { duration: 700, easing: 'ease-out' }).onfinish = () => el.remove();
}
// a red ⊘ lands on the player who misses their turn, and they grey out for a moment
function stampOn(u, fromC) {
  const own = avEl(u), alt = u === G.me ? $('#turnBox .t2-title') || $('.hbar .pill') : null;
  const sub = $(`#gMain .t2-tag[data-u="${CSS.escape(u)}"] .t2-sub`);
  if (sub) { const was = sub.innerHTML, wc = sub.className; sub.textContent = 'Skipped'; sub.className = 't2-sub skip'; setTimeout(() => { if (sub.isConnected && sub.textContent === 'Skipped') { sub.innerHTML = was; sub.className = wc; } }, 1800); }
  const tr = own ? own.getBoundingClientRect() : alt ? alt.getBoundingClientRect() : null; if (!tr) return;
  const t = own ? centerOf(tr) : { x: tr.right + 22, y: tr.top + tr.height / 2 };
  const el = fxLayer('<span class="fx-stamp"><svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round"><circle cx="10" cy="10" r="7"/><path d="M5 15L15 5"/></svg></span>' + (sub ? '' : '<span class="fx-skipped">Skipped</span>'), t.x, t.y, 34, 34);
  const f = fromC || { x: t.x, y: t.y - 40 };
  el.animate([{ transform: `translate(${f.x - t.x}px,${f.y - t.y}px) scale(1.8)`, opacity: 0 }, { opacity: 1, offset: 0.15 }, { transform: 'scale(.9)', opacity: 1, offset: 0.8 }, { transform: 'none', opacity: 1 }], { duration: fromC ? 420 : 300, easing: 'cubic-bezier(.2,.7,.3,1)' });
  const a = avEl(u); if (a) a.classList.add('fx-dim');
  setTimeout(() => {
    el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 300 }).onfinish = () => el.remove();
    const b = avEl(u); if (b) b.classList.remove('fx-dim');
  }, 1500);
}
function tossTo(u, k, drawEl, delay, onDone) {
  if (!drawEl) return;
  const n = Math.min(k, 6);
  for (let i = 0; i < n; i++) {
    setTimeout(() => {
      const tr = targetRect(u), src = drawEl.getBoundingClientRect(); if (!tr) return;
      const a0 = centerOf(src), b0 = centerOf(tr);
      const el = fxLayer('<span class="fx-back"><i></i></span>', a0.x, a0.y, 30, 45);
      Snd.play('flick');
      el.animate([{ transform: 'none', opacity: 1 }, { transform: `translate(${b0.x - a0.x}px,${b0.y - a0.y}px) scale(.6) rotate(14deg)`, opacity: 1, offset: 0.9 }, { transform: `translate(${b0.x - a0.x}px,${b0.y - a0.y}px) scale(.5) rotate(14deg)`, opacity: 0 }], { duration: 380, easing: 'cubic-bezier(.3,.6,.3,1)' }).onfinish = () => { el.remove(); if (i === n - 1 && onDone) onDone(); };
    }, delay + i * 110);
  }
}
function bump(u) {
  const b = $(`#gMain [data-u="${CSS.escape(u)}"] .qct`) || $(`#gMain [data-u="${CSS.escape(u)}"] .ct`);
  if (b && b.animate) b.animate([{ transform: 'scale(1)', background: 'var(--red)', color: '#fff' }, { transform: 'scale(1.45)', background: 'var(--red)', color: '#fff', offset: 0.3 }, { transform: 'scale(1)' }], { duration: 650, easing: 'ease-out' });
}
function wireEnd(b) {
  b = b || $('#endBtn');
  const peek = $('#overChat'); if (peek) peek.onclick = openChat;
  if (!b) return;
  let armed = false, timer = null; const label = b.textContent;
  b.onclick = async () => {
    if (!armed) { armed = true; b.textContent = 'Tap again to end for everyone'; b.classList.add('call'); timer = setTimeout(() => { armed = false; b.textContent = label; b.classList.remove('call'); }, 3000); return; }
    clearTimeout(timer); b.classList.remove('call');
    const r = await withBusy(b, 'Ending…', () => send('endGame', {}, true));
    armed = false; if (b.isConnected) b.textContent = label;
    if (!r.ok) toast(r.error || 'Couldn’t end the game');
  };
}
function doDraw() {
  if (!G || G.status !== 'playing') return;
  if (G.order[G.turn] !== G.me) { toast('Wait for your turn'); return; }
  if (G.drew) { toast('You already drew. Play it or pass.'); return; }
  send('draw');
}
function updateHandEdges() {
  const el = $('#hand'), wrap = $('#handwrap'); if (!el || !wrap) return;
  const fan = el.classList.contains('fan'), max = el.scrollWidth - el.clientWidth, l = !fan && el.scrollLeft > 4, r = !fan && el.scrollLeft < max - 4;
  wrap.classList.toggle('more-l', l); wrap.classList.toggle('more-r', r);
  $('#scrL').hidden = !l; $('#scrR').hidden = !r;
}
let handOrder = [], flipRing = false, revMark = null, qAdvance = false, fxFlying = false, lastTap = null;
/* Seats sit on an ellipse in play order, you at the bottom. Seats never move when play reverses;
   only the flow of the ring and the arrow towards the next player change direction. */
// On a computer the ring fills whatever height is left between the header and your hand (CSS),
// and the cards in the middle size themselves to the ring so no seat ever sits on top of them.
function ringHTML(myTurn) {
  const n = G.order.length, mi = G.order.indexOf(G.me), base = mi < 0 ? 0 : mi;
  const playing = G.status === 'playing', curU = G.order[G.turn];
  const nextU = playing ? G.order[mod(G.turn + (G.dir || 1), n)] : null;
  const RX = 44, RY = 41;
  const pos = (k) => { const a = Math.PI / 2 + (k * 2 * Math.PI) / n; return { x: 50 + RX * Math.cos(a), y: 50 + RY * Math.sin(a), a }; };
  const lp = lastPower();
  const seats = G.order.map((u, idx) => {
    const k = mod(idx - base, n), p = pos(k), c = count(u), isMe = u === G.me, glow = lp && lp.u === u && !isMe;
    const usedPw = G.powers && G.powers.used && G.powers.used[u];
    const cls = ['seat', playing && u === curU ? 'turn' : '', playing && u === nextU && u !== curU ? 'next' : '', playing && c === 1 ? 'one' : '', !isOnline(u) ? 'off' : '', isMe ? 'me' : '', glow ? 'pwglow' : ''].join(' ');
    const sub = glow ? '⚡ ' + lp.k : !isOnline(u) ? 'Offline' : playing && u === curU ? (isMe ? 'Your turn' : 'Playing') : playing && u === nextU ? 'Next' : playing && c === 1 ? 'Last card!' : G.wins[u] ? G.wins[u] + '★' : '';
    return `<div class="${cls}" data-u="${esc(u)}" style="left:${p.x.toFixed(2)}%;top:${p.y.toFixed(2)}%"><span class="avw">${av(u, '', false)}<span class="ct" aria-label="${c} cards">${c}</span>${usedPw ? `<span class="pwu" aria-label="Used ${usedPw.map((x) => POWER_INFO[x] ? POWER_INFO[x].name : x).join(' and ')}">${BOLT}</span>` : ''}</span><span class="nm">${isMe ? 'You' : esc(nameOf(u))}</span><span class="sub">${esc(sub)}</span></div>`;
  }).join('');
  let chev = '';
  if (playing && n > 1) {
    // an arrow on the ring between the current player and the next one, pointing the way play goes
    const kc = mod(G.order.indexOf(curU) - base, n), step = G.dir === -1 ? -1 : 1;
    const a = Math.PI / 2 + ((kc + step / 2) * 2 * Math.PI) / n;
    const x = 50 + RX * Math.cos(a), y = 50 + RY * Math.sin(a);
    const tangent = (Math.atan2(RY * Math.cos(a), -RX * Math.sin(a)) * 180) / Math.PI + (step === 1 ? 0 : 180);
    chev = `<span class="chev" style="left:${x.toFixed(2)}%;top:${y.toFixed(2)}%;--r:${tangent.toFixed(1)}deg" aria-hidden="true"></span>`;
  }
  const cur = CVAR[G.color] || 'transparent', top = G.top;
  const revTag = playing && revMark && revMark.round === G.round && revMark.turnAt === G.turnAt;
  return `<div class="ringwrap ${flipRing ? 'flip' : ''}" role="group" aria-label="Players in turn order, play goes ${G.dir === 1 ? 'clockwise' : 'anticlockwise'}">
    <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><ellipse class="ring-path ${playing ? (G.dir === 1 ? 'cw' : 'ccw') : 'idle'}" cx="50" cy="50" rx="${RX}" ry="${RY}" pathLength="100"/></svg>
    ${chev}${seats}
    <div class="ring-center">
      ${revTag ? '<span class="revtag">⇄ Direction reversed</span>' : ''}
      <div class="piles">
        <button class="drawpile ${myTurn && !G.drew ? 'can' : ''}" id="drawPile" aria-label="Draw a card${isWide() ? ' (D)' : ''}, ${G.deckCount} left" style="width:calc(var(--dw) + 6px);height:calc(var(--dw) * 1.52 + 6px)">${backHTML('var(--dw)', 'shadow', G.deckBack)}${backHTML('var(--dw)', '', G.deckBack)}</button>
        <div class="discard-wrap">
          ${G.pending > 0 ? `<span class="stackb">+${G.pending}</span>` : ''}
          <div class="discard" style="--cur:${cur}">${top ? cardHTML(top, { w: 'var(--cw)', cls: lastTopV !== topKey() && !fxFlying && !dealFx ? 'pop' : '' }) : ''}</div>
        </div>
      </div>
      <span class="dirlbl"><span class="curcol" style="--cur:${cur}"><i></i>${COLORS[G.color] || ''}</span>· ${G.dir === 1 ? '↻ clockwise' : '↺ anticlockwise'}</span>
    </div>
  </div>`;
}
function renderHand(hand, myTurn, prevScroll, R) {
  const el = $('#hand');
  let idx = hand.map((c, i) => i).sort((a, b) => CORD.indexOf(cc(hand[a])) - CORD.indexOf(cc(hand[b])) || VORD.indexOf(cv(hand[a])) - VORD.indexOf(cv(hand[b])));
  const pwFresh = myTurn && G.fresh && G.fresh.uid === G.me && !swapMode;
  if (myTurn && G.drew) { const li = hand.length - 1; idx.splice(idx.indexOf(li), 1); idx.unshift(li); }
  else if (myTurn && G.status === 'playing' && !swapMode) {
    const ok = idx.filter((i) => canPlay(hand[i], R));
    idx = ok.concat(idx.filter((i) => !ok.includes(i)));
    if (pwFresh) { const li = hand.length - 1; idx.splice(idx.indexOf(li), 1); const at = G.fresh.kind === 'swap' && swapSlot && swapSlot.round === G.round ? Math.min(swapSlot.k, idx.length) : 0; idx.splice(at, 0, li); }
  }
  handOrder = idx;
  // computers: short laptop screens (1366×768, 1280×720 and 1920 at 150% leave 600–660 px of page) get smaller cards so the whole hand fits
  const wh = window.innerHeight, wide = isWide(), w = wide ? (wh < 640 ? 62 : wh < 720 ? 68 : wh < 820 ? 74 : 88) : window.innerWidth < 370 || window.innerHeight < 760 ? 66 : window.innerHeight >= 800 ? 80 : 74;
  if (pendingPlay && pendingPlay.v !== G.v) pendingPlay = null;
  el.innerHTML = idx.map((i, k) => {
    const c = hand[i]; let cls = '';
    const ok = myTurn && G.status === 'playing' && !swapMode && (!G.drew || i === hand.length - 1) && canPlay(c, R);
    if (myTurn && G.status === 'playing' && !swapMode) cls = ok ? 'ok' : 'no';
    if (swapMode) cls = 'swappable';
    if (myTurn && G.drew && i === hand.length - 1) cls += ' fresh';
    let tag = '';
    if (pwFresh && i === hand.length - 1) { cls += ' fresh pwf'; tag = ` data-tag="${G.fresh.kind === 'wild' ? 'From your power' : 'Swapped in'}"`; }
    if (pendingPlay && pendingPlay.i === i) cls += ' sending';
    return `<div class="hcard ${cls}"${tag}>${cardHTML(c, { w, tag: 'button', attrs: `data-i="${i}"`, aria: cardName(c) + (ok ? ', playable' : '') + (wide && k < 9 ? `, key ${k + 1}` : '') })}${k < 9 ? `<kbd>${k + 1}</kbd>` : ''}</div>`;
  }).join('');
  {
    const gap = wide ? 10 : 6, avail = el.clientWidth - (wide ? 40 : 32), n = idx.length;
    // phones: up to 14 cards sit in a fan you can see all at once; more than that scroll sideways.
    // When cards overlap a lot, the number moves to the corner so every card can still be read.
    // A card needs at least 30 px showing to be tapped reliably: when a fan can't give that, the hand scrolls
    // with 40 px of each card showing instead.
    const fanRoom = avail - 30, fanVis = n > 1 ? (fanRoom - w) / (n - 1) : w;
    const fan = !wide && n > 1 && n <= 14 && !G.admin && fanVis >= 30;
    const room = fan ? fanRoom : avail; // the fan's outer cards lean out a little
    let ov = gap; if (n > 1 && n * w + (n - 1) * gap > room) ov = Math.max(-w * (wide ? 0.6 : fan ? 0.78 : 0.4), (room - w) / (n - 1) - w);
    if (!wide && !fan && n > 1) ov = Math.max(ov, 40 - w);
    if (fan) ov = Math.min(ov, -w * 0.4);
    el.style.setProperty('--ov', ov + 'px');
    el.classList.toggle('fan', fan);
    el.classList.toggle('one', n === 1);
    el.classList.toggle('dense', !wide && w + ov < w * 0.56);
    el.classList.toggle('busy', !!pendingPlay);
    const rot = n > 1 ? Math.min(4, 22 / (n - 1)) : 0;
    if (fan) [...el.children].forEach((c, k) => { const d = k - (n - 1) / 2; c.style.setProperty('--rot', (d * rot).toFixed(1) + 'deg'); c.style.setProperty('--arc', Math.round(Math.abs(d) * rot * 0.9) + 'px'); });
    if (fan) prevScroll = 0;
  }
  el.style.scrollBehavior = 'auto'; el.scrollLeft = prevScroll; el.style.scrollBehavior = '';
  if (scrollToPlayable && myTurn) {
    scrollToPlayable = false;
    const first = el.querySelector('.hcard.ok');
    if (first && (first.offsetLeft < el.scrollLeft || first.offsetLeft + w > el.scrollLeft + el.clientWidth)) el.scrollLeft = Math.max(0, first.offsetLeft - 24);
  }
  el.onscroll = updateHandEdges; updateHandEdges();
  $('#scrL').onclick = () => { el.scrollLeft -= el.clientWidth * 0.7; };
  $('#scrR').onclick = () => { el.scrollLeft += el.clientWidth * 0.7; };
  el.onclick = async (e) => {
    const b = e.target.closest('.card'); if (!b) return;
    if (swapMode) { if (pwBusy) return; swapMode = false; pwBusy = true;
      const card = b.closest('.hcard'); swapSlot = { round: G.round, k: [...$$('#hand .hcard')].indexOf(card), code: G.hand[+b.dataset.i], rect: (card.querySelector('.card') || card).getBoundingClientRect() };
      const r = await send('power', { kind: 'swap', i: +b.dataset.i }, true); pwBusy = false; if (!r.ok) { toast(r.error || 'Couldn’t swap that card.'); render(); } return; }
    tryPlay(+b.dataset.i, b);
  };
}
function tryPlay(i, el) {
  if (!G || G.status !== 'playing') return;
  const hand = G.hand || [], c = hand[i]; if (!c) return;
  if (G.order[G.turn] !== G.me) { toast('Wait for your turn'); return; }
  const ok = (!G.drew || i === hand.length - 1) && canPlay(c, { discard: [G.top], color: G.color, pending: G.pending });
  if (!ok) {
    if (el) { el.classList.remove('shake'); void el.offsetWidth; el.classList.add('shake'); }
    toast(G.drew ? 'You can only play the card you just drew' : G.pending > 0 ? 'Stack a draw card or take the cards' : 'That card doesn’t match'); return;
  }
  if (el) lastTap = { rect: el.getBoundingClientRect(), at: Date.now() };
  if (cc(c) === 'w') {
    pendingWild = { i }; closeSheets();
    const held = { r: 0, y: 0, g: 0, b: 0 }; hand.forEach((x, k) => { if (k !== i && held[cc(x)] !== undefined) held[cc(x)]++; });
    const most = Math.max(...Object.values(held));
    $$('#picker button[data-col]').forEach((b) => { const k = held[b.dataset.col]; b.querySelector('small').textContent = k ? `You hold ${k}${k === most ? ' · most' : ''}` : 'You hold none'; b.classList.toggle('most', k > 0 && k === most); });
    $('#picker').hidden = false; $('#picker button[data-col]').focus(); return; }
  doPlay(i, null);
}
// The card you tap lifts with a spinner and the rest of your hand waits until the server answers.
// No answer in 6 s (or a refusal): the card drops back and says so, so a lost tap is never silent.
// (On a dead line the tap can still arrive later, so the message doesn't claim it failed.)
let pendingPlay = null;
async function doPlay(i, col) {
  if (pendingPlay) return;
  const local = practice && curCode === PRACTICE;
  if (!local) { pendingPlay = { i, v: G.v, at: Date.now() }; markSending(); }
  const r = await send('play', { i, color: col, called: armedCall }, true, 6000);
  const was = pendingPlay; pendingPlay = null;
  if (r.ok) { armedCall = false; return; }
  if (was && G && G.v === was.v) { markSending(); bounceToast(r.net || !r.error ? 'No answer yet. If your card doesn’t land, tap it again.' : r.error); }
  else if (r.error && !r.net) toast(r.error);
}
function markSending() {
  const h = $('#hand'); if (!h) return;
  h.classList.toggle('busy', !!pendingPlay);
  $$('#hand .hcard').forEach((c) => { const b = c.querySelector('[data-i]'); c.classList.toggle('sending', !!pendingPlay && b && +b.dataset.i === pendingPlay.i); });
  const bz = $('#turnBusy'), ck = $('#turnRing') || $('#turnClock'); if (bz && ck && $('#turnBox.mine')) { bz.hidden = !pendingPlay; ck.hidden = !!pendingPlay; }
}
function bounceToast(msg) { toast('', 'bounce', `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/></svg><span>${esc(msg)}</span>`); buzz && buzz(); }
$('#picker').addEventListener('click', (e) => { const b = e.target.closest('button[data-col]'); if (b && pendingWild) { const p = pendingWild; pendingWild = null; $('#picker').hidden = true; doPlay(p.i, b.dataset.col); } });

function renderActions() {
  const el = $('#actions'); if (!el || !G) return;
  if (G.status !== 'playing' || G.admin) { el.innerHTML = ''; return; }
  const meId = G.me, hand = G.hand || [], myTurn = G.order[G.turn] === meId, seated = G.order.includes(meId);
  if (el.classList.contains('t2-acts')) { phoneActions(el, myTurn, hand, seated); return; }
  const b = [];
  if (myTurn && G.drew) b.push('<button class="btn" data-a="pass">Pass</button>');
  if (myTurn && hand.length === 2) b.push(`<button class="btn call ${armedCall ? 'armed' : ''}" data-a="arm" aria-pressed="${armedCall}">${armedCall ? 'Last card! ✓' : 'Last card!'}${isWide() ? ' (L)' : ''}</button>`);
  if (G.unsafe === meId) b.push('<button class="btn call" data-a="late">Say Last card!</button>');
  if (seated && G.unsafe && G.unsafe !== meId) b.push(`<button class="btn catch" data-a="catch">Catch ${esc(nameOf(G.unsafe))} · +2</button>`);
  if (seated && !myTurn && turnLeft() === 0) b.push(`<button class="btn sm" data-a="skip">Skip ${esc(nameOf(G.order[G.turn]))}</button>`);
  const ps = powerState();
  if (swapMode && !(ps && ps.usable.includes('swap'))) swapMode = false;
  if (ps && ps.myTurn) ps.usable.forEach((k) => b.push(`<button class="pwbtn" data-a="pw" data-k="${k}">${BOLT}${k === 'shield' ? 'Shield · take none' : POWER_INFO[k].name}</button>`));
  if (swapMode) { b.length = 0; b.push(`<span class="swapbar">${BOLT}<b>Tap a card to swap it</b><button class="btn sm" data-a="swapcancel">Cancel</button></span>`); }
  el.innerHTML = b.join('');
  el.onclick = (e) => {
    const t = e.target.closest('button'); if (!t) return; const a = t.dataset.a;
    if (a === 'pw') { usePower(t.dataset.k); return; }
    if (a === 'swapcancel') { swapMode = false; render(); return; }
    if (a === 'arm') toggleCall();
    else if (a === 'late') send('lateCall');
    else send(a);
  };
}
// phones: the slot above your hand. Last card! at two cards on your turn, quick reactions while you wait,
// otherwise the size of your hand. Catch, late call and Skip take the slot when they apply.
function phoneActions(el, myTurn, hand, seated) {
  const extra = [];
  if (G.unsafe === G.me) extra.push('<button class="btn call" data-a="late">Say Last card!</button>');
  if (seated && G.unsafe && G.unsafe !== G.me) extra.push(`<button class="btn catch" data-a="catch">Catch ${esc(nameOf(G.unsafe))} · +2</button>`);
  if (seated && !myTurn && turnLeft() === 0 && isOnline(G.order[G.turn]) && !G.practice) extra.push(`<button class="btn" data-a="skip">Skip ${esc(nameOf(G.order[G.turn]))}</button>`);
  const canCall = myTurn && hand.length === 2 && !G.drew;
  const ps = powerState();
  if (swapMode && !(ps && ps.usable.includes('swap'))) swapMode = false;
  if (swapMode) {
    el.innerHTML = `<div class="swapbar">${BOLT}<b>Tap a card to swap it</b><button class="btn sm" data-a="swapcancel">Cancel</button></div>`;
    el.onclick = (e) => { if (e.target.closest('[data-a="swapcancel"]')) { swapMode = false; render(); } };
    return;
  }
  let chip = '', shieldBtn = '';
  if (ps && ps.myTurn) {
    if (ps.usable.includes('shield')) shieldBtn = `<button class="pwbtn big" data-a="pw" data-k="shield">${BOLT}Shield · take none</button>`;
    const rest = ps.usable.filter((k) => k !== 'shield');
    if (rest.length) chip = `<button class="pwbtn" data-a="pw" data-k="${rest.length > 1 ? 'pick' : rest[0]}" aria-label="Use a power${rest.length > 1 ? '' : ': ' + POWER_INFO[rest[0]].name}">${BOLT}${rest.length > 1 ? 'Power' : POWER_INFO[rest[0]].name}</button>`;
    else if (ps.p.left === 0 && ps.p.used.length && !(G.pending > 0)) chip = `<span class="pwbtn used" aria-label="Power used this game">${BOLT}Used</span>`;
  }
  const n = hand.length, lbl = `<div class="handlbl ${chip ? 'has-pw' : ''}"><span>Your hand · ${n} card${n === 1 ? '' : 's'}</span>${chip}</div>`;
  let main;
  if (canCall) main = (armedCall ? '<button class="lcdone" data-a="arm" aria-pressed="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>Last card called</button>' : '<button class="lcbtn" data-a="arm" aria-pressed="false">Last card!</button>');
  if (canCall && chip) main = `<div class="slot-row">${main}${chip}</div>`;
  else if (canCall) { /* keep the Last card! button: on your turn with two cards it is the one thing to tap */ }
  else if (extra.length) main = '';
  else if (!myTurn && n > 1 && !G.practice) main = '<div class="t2-reacts" role="group" aria-label="Quick reactions"><button data-e="😂" aria-label="Laugh">😂</button><button data-e="😱" aria-label="Shock">😱</button><button data-e="😤" aria-label="Annoyed">😤</button><button data-e="👏" aria-label="Clap">👏</button></div>';
  else main = lbl;
  el.innerHTML = `${extra.length ? `<div class="t2-extra">${extra.join('')}</div>` : ''}${shieldBtn}${main}`;
  el.onclick = (e) => {
    const pb = e.target.closest('[data-a="pw"]'); if (pb) { if (pb.dataset.k === 'pick') openPowerPick(powerState().usable); else usePower(pb.dataset.k); return; }
    const r = e.target.closest('[data-e]'); if (r) { send('react', { e: r.dataset.e }); r.animate && r.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.35)' }, { transform: 'scale(1)' }], { duration: 300 }); return; }
    const t = e.target.closest('button'); if (!t || t.disabled) return; const a = t.dataset.a;
    if (a === 'arm') { toggleCall(); return; }
    if (a === 'late') { send('lateCall'); return; }
    send(a);
  };
}
function toggleCall() { if (!G) return; const myTurn = G.order[G.turn] === G.me; if (!myTurn || (G.hand || []).length !== 2) return; armedCall = !armedCall; renderActions(); const h = $('#turnBox .t2-hint'); if (h) h.textContent = turnBoxText(true, true).hint; if (armedCall && isWide()) toast('Called! Now play your card.', 'call'); }
setInterval(() => {
  if (view !== 'game' || !G || G.status !== 'playing') return;
  const c = $('#turnClock'); if (c) c.textContent = clockText(turnLeft());
  const tb = $('#turnBar'); if (tb) { const left = turnLeft(); tb.style.width = Math.round(100 * left / IDLE_SKIP_S) + '%'; tb.classList.toggle('low', left <= 10); }
  const rg = $('#turnRing'); if (rg) { const left = turnLeft(), rc = left <= 5 ? '#ff6b6b' : left <= 15 ? '#ff9a52' : 'var(--ink)'; rg.style.setProperty('--p', Math.round(100 * left / IDLE_SKIP_S)); rg.style.setProperty('--rc', rc); rg.style.color = rc; const sc = $('#turnSec'); sc.textContent = left; sc.setAttribute('aria-label', left + ' seconds left'); }
  const sk = $('#skipClock'); if (sk) sk.textContent = '0:' + String(skipLeft()).padStart(2, '0');
  const hadSkip = !!$('#actions [data-a="skip"]'), needSkip = G.order.includes(G.me) && G.order[G.turn] !== G.me && turnLeft() === 0 && (isWide() || (isOnline(G.order[G.turn]) && !G.practice));
  if (hadSkip !== needSkip) renderActions();
}, 1000);

// someone at the table used a power and you don't have one: the reason to bring a friend, once a day
let pwNudgeKey = '';
function pwNudgeHTML() {
  if (!me || G.practice || !G.powers || G.powers.me || !G.order.includes(G.me)) return '';
  const used = Object.entries(G.powers.used || {}).find(([u]) => u !== G.me);
  if (!used) return '';
  const k = G.code + ':' + G.round, today = new Date().toDateString();
  if (pwNudgeKey !== k) { if (load('lc-pw-nudge') === today) return ''; store('lc-pw-nudge', today); pwNudgeKey = k; track('powers_nudge_shown', {}); }
  const pw = POWER_INFO[used[1][0]] || POWER_INFO.swap;
  return `<section class="pw-nudge"><div class="pn-top">${miniBack(pw.back, 32)}<span><b>${esc(nameOf(used[0]))} used ${pw.name} this round</b><span>Bring one friend and Swap is yours too.</span></span></div>
    <a class="btn wa-btn block" id="pwNudgeWa" href="${waHref(shareText(nameOf(G.host), tagLink(inviteLink(), 'whatsapp')))}" target="_blank" rel="noopener">${WA_IC}Invite a friend</a></section>`;
}
// Play now, round over: a computer player gives up their seat next round to anyone who opens this table's link
function seatHTML() {
  if (!me || G.practice || !G.pn || !G.order.includes(G.me)) return '';
  return `<section class="seat-ask"><span class="t"><b>A seat opens next round</b><span>Send it to a friend.</span></span>
    <button class="btn sm seat-copy" id="seatCopy" type="button">${COPY_IC}Copy link</button>
    <a class="btn sm wa-btn" id="seatWa" href="${waHref(shareText(me.name, tagLink(inviteLink(), 'whatsapp')))}" target="_blank" rel="noopener" aria-label="Send the seat on WhatsApp">${WA_IC}Send</a></section>`;
}
// joined between rounds: you're in, here's who's here, one button
function newcomerHTML() {
  const others = G.players.filter((p) => p.id !== G.me), host = G.players.find((p) => p.id === G.host);
  return `<div class="sheet over-sheet fresh-in"><div class="sheet-card" role="dialog" aria-labelledby="winT">
    <span class="grab" aria-hidden="true"></span>
    <div class="ov-head"><span class="stackav" aria-hidden="true">${others.slice(0, 3).map((p) => av(p.id, 'sm')).join('')}</span><div><p class="eyebrow">${host && host.id !== G.me ? esc(host.name) + '’s table' : 'Table ' + esc(G.code)}</p><h2 id="winT">You’re in${me ? ', ' + esc(me.name) : ''}</h2></div></div>
    <p class="note" style="margin:0">The next round starts when everyone taps Deal me in.</p>
    ${readyHTML().replace('I’m in, deal me', 'Deal me in')}
    <div class="ov-btns two"><button class="btn ov-b" id="overChat">${ICON_CHAT}<span id="overChatN">Say hi${unread ? ' · ' + (unread > 9 ? '9+' : unread) : ''}</span></button><button class="btn ov-b out" id="overLeave">${LV_ICON.out}Leave</button></div>
    <p class="note" style="margin:0;text-align:center;font-size:13px">Match the colour or number. Say “Last card!” when you have one left.</p>
  </div></div>`;
}
function overHTML() {
  const ps = G.order.slice().sort((a, b) => (G.wins[b] || 0) - (G.wins[a] || 0) || count(a) - count(b));
  const nm = (u) => (u === G.me ? 'You' : esc(nameOf(u)));
  const left = (u) => (count(u) ? count(u) + ' left' + (count(u) === 1 ? ' · one card away' : '') : 'out');
  const head = (eyebrow, title, extra) => `<div class="ov-head">${av(G.winner, 'md')}<div><p class="eyebrow">${eyebrow}</p><h2 id="winT" class="${G.winner === G.me ? 'me' : ''}">${title}</h2></div>${extra || ''}</div>`;
  const title = G.winner === G.me ? 'You win!' : esc(nameOf(G.winner)) + ' wins';
  if (G.practice) {
    const close = ps.find((u) => u !== G.winner && count(u) === 1);
    const byLeft = G.order.slice().sort((a, b) => count(a) - count(b));
    return `<div class="sheet over-sheet"><div class="sheet-card" role="dialog" aria-labelledby="winT">
    <span class="grab" aria-hidden="true"></span>
    ${head('Practice · round ' + (G.round || 1), title)}
    ${close ? `<p class="ov-close">${close === G.me ? 'You were' : esc(nameOf(close)) + ' was'} one card away.</p>` : ''}
    <div class="ov-stand"><div class="ov-th"><span>Player</span><span>Cards left</span></div>
      ${byLeft.map((u) => `<div class="ov-row">${av(u, 'sm')}<b>${nm(u)}</b><span class="ov-n ${count(u) ? '' : 'out'}">${count(u) || 'out'}</span></div>`).join('')}</div>
    <button class="btn gold block ov-go" id="nextBtn">Play again</button>
    <div class="ov-btns two"><button class="btn ov-b" id="prSetup">Change computers</button><button class="btn ov-b" id="prHome">Back to Home</button></div>
    <div class="ov-nudge"><span>Ready for real friends?</span><button class="btn light sm" id="prOpen">Open your table</button></div>
  </div></div>`;
  }
  if (!G.order.includes(G.me)) return newcomerHTML(); // joined after that round: no winner, no score, no asks
  const askAlerts = pushSupported() && Notification.permission === 'default' && !load('lc-push-asked');
  const rec = recorded && recorded.round === G.round ? recorded : null;
  const keep = (needsKeep() || !!(me && me.pending)) && G.order.includes(G.me);
  const headH = head('Round ' + (G.round || 1), title, rec ? `<span class="ov-rec">${ICON.trophy}+1${rec.rank ? (rec.unranked ? ' · unranked' : ' · #' + rec.rank + (rec.week ? ' this week' : '')) : ''}</span>` : '');
  const standH = `<div class="ov-stand"><div class="ov-th"><span>Player</span><span>Round wins</span></div>
      ${ps.map((u) => `<div class="ov-row">${av(u, 'sm')}<b>${nm(u)}</b><span class="ov-left">${left(u)}</span><span class="ov-n">${G.wins[u] || 0}</span></div>`).join('')}</div>`;
  const askH = pwNudgeHTML() || seatHTML();
  const btnsH = `<div class="ov-btns"><button class="btn ov-b" id="overBoard">${ICON.rank || ''}Ranks</button><button class="btn ov-b" id="overChat">${ICON_CHAT}<span id="overChatN">Chat${unread ? ' · ' + (unread > 9 ? '9+' : unread) : ''}</span></button><button class="btn ov-b out" id="overLeave">${LV_ICON.out.replace('width="22" height="22"', 'width="18" height="18"')}Leave</button></div>`;
  const keepH = keep && emailOn ? keepCardHTML('over', G.winner === G.me) : keep ? `<div class="keep-card" id="keepCard"><span class="t"><b>Keep @${esc(me.name)} yours</b><span>Pick a PIN so you can sign in on another phone.</span></span><button class="btn sm light" id="keepOpen">Pick a PIN</button></div>` : '';
  const alertH = askAlerts && !keep ? `<div class="alert-ask" id="alertAsk"><span class="t"><b>Get a nudge on your turn?</b><span>Only for your turn and round results.</span></span><button class="btn sm" id="alertNo">Not now</button><button class="btn sm light" id="alertYes">Turn on</button></div>` : '';
  // computers: two columns, so the email box and the seat link sit beside the results instead of below the fold
  const side = askH + keepH + alertH;
  if (isWide() && side.trim()) {
    return `<div class="sheet over-sheet"><div class="sheet-card ov-wide" role="dialog" aria-labelledby="winT">
    ${headH}
    <div class="ov-cols"><div class="ov-l">${standH}${readyHTML()}${btnsH}</div><div class="ov-r">${keepH}${askH}${alertH}</div></div>
  </div></div>`;
  }
  return `<div class="sheet over-sheet"><div class="sheet-card" role="dialog" aria-labelledby="winT">
    <span class="grab" aria-hidden="true"></span>
    ${headH}
    ${standH}
    ${askH}
    ${readyHTML()}
    ${btnsH}
    ${keepH}
    ${alertH}
  </div></div>`;
}

/* ---------- feedback: ideas and problems, answered by the admin ---------- */
const FB_ICON = {
  idea: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18h6M10 22h4M12 2a7 7 0 0 0-4 12.7c.6.5 1 1.3 1 2.1V17h6v-.2c0-.8.4-1.6 1-2.1A7 7 0 0 0 12 2z"/></svg>',
  problem: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 9v4M12 17h.01M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/></svg>',
  other: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/></svg>',
};
const FB_KIND = { idea: 'Idea', problem: 'Problem', other: 'Other', pin: 'PIN reset' };
const FB_STAT = { new: 'Sent', seen: 'Seen', planned: 'Planned', fixed: 'Fixed', wontdo: 'Not planned', done: 'Done' };
const kchip = (k) => `<span class="kchip ${k}">${FB_KIND[k] || 'Other'}</span>`;
const schip = (s) => `<span class="schip ${s}">${FB_STAT[s] || s}</span>`;
function whenText(t) {
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return 'just now'; if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60); if (h < 24) return `${h} h ago`;
  return daysAgo(t);
}
function paintFbDots() {
  const on = fbUnread > 0;
  $('#fbBtn').hidden = true; $('#fbDot').hidden = !on; $('#menuFbDot').hidden = !on;
  $('#youDot').hidden = !(on || needsKeep() || load('lc-rew-new') === '1');
  const md = $('#menuBtnDot'); if (md) md.hidden = !on;
  $('#fbBtn').setAttribute('aria-label', on ? `Feedback, ${fbUnread} new repl${fbUnread === 1 ? 'y' : 'ies'}` : 'Feedback');
}
async function loadFb() {
  if (!me) { fbItems = []; fbUnread = 0; paintFbDots(); return; }
  const r = await send('fbMine', {}, true);
  if (!r.ok) return;
  fbItems = r.items; fbUnread = r.unread; paintFbDots();
  if (view === 'feedback') renderFb();
}
function showFeedback(from, openId) {
  needSignIn(() => {
    fbFrom = from || (view === 'game' ? 'game' : 'home');
    closeSheets(); show('feedback');
    if (fbFrom === 'home') setHash('feedback');
    fbView = openId ? 'thread' : 'list'; fbOpenId = openId || null;
    renderFb(); loadFb();
  });
}
$('#fbBtn').onclick = () => showFeedback('home');
$('#menuFb').onclick = () => showFeedback('game');
$('#fbBack').onclick = () => {
  if (fbView !== 'list') { fbView = 'list'; fbOpenId = null; renderFb(); return; }
  if (fbFrom === 'game' && curCode) { show('game'); setHash(curCode); render(); } else showHome();
};
function renderFb() {
  const body = $('#fbBody'), chip = $('#fbHeadChip'); chip.innerHTML = '';
  if (fbView === 'compose') {
    $('#fbTitle').textContent = 'New message';
    const here = curCode && fbFrom === 'game' ? curCode : null;
    body.innerHTML = `<form id="fbForm" style="display:flex;flex-direction:column;gap:16px">
      <fieldset style="margin:0;padding:0;border:0;display:flex;flex-direction:column;gap:8px"><legend class="fb-h" style="margin-bottom:8px">What is it?</legend>
        <div class="fb-kinds">${['idea', 'problem', 'other'].map((k) => `<button type="button" data-k="${k}" aria-pressed="${k === fbKind}">${FB_ICON[k]}${FB_KIND[k]}</button>`).join('')}</div></fieldset>
      <label class="fld" for="fbText">${fbKind === 'problem' ? 'What happened?' : fbKind === 'idea' ? 'Your idea' : 'Your message'}
        <textarea id="fbText" class="fb-ta" maxlength="1000" placeholder="${fbKind === 'problem' ? 'What were you doing just before?' : fbKind === 'idea' ? 'What would make Last Card better?' : 'Anything at all'}">${esc(fbDraft)}</textarea></label>
      <span class="note" id="fbCount" style="margin-top:-8px">${fbDraft.length} / 1000</span>
      <div class="fb-info"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8h.01M11 12h1v5h1"/></svg><span>Sent as <b>${esc(me ? me.name : '')}</b>${here ? `, with table <b>${esc(here)}</b>` : ''} and your device type, so the admin can look into it. Only the admin sees this.</span></div>
      <p class="err" id="fbErr" role="alert"></p>
      <button class="btn gold block" type="submit" style="min-height:56px;font-size:17px">Send to admin</button>
    </form>`;
    return;
  }
  if (fbView === 'thread') {
    const t = fbItems.find((x) => x.id === fbOpenId);
    if (!t) { $('#fbTitle').textContent = 'Feedback'; body.innerHTML = '<p class="note">Loading…</p>'; return; }
    $('#fbTitle').textContent = 'Your ' + (t.kind === 'pin' ? 'PIN reset' : (FB_KIND[t.kind] || 'message').toLowerCase());
    chip.innerHTML = schip(t.status);
    const order = ['new', 'seen', t.status === 'wontdo' ? 'wontdo' : 'planned', t.status === 'wontdo' ? '' : 'fixed'];
    const idx = { new: 0, seen: 1, planned: 2, wontdo: 2, fixed: 3, done: 3 }[t.status] || 0;
    const steps = t.kind === 'pin' ? '' : `<ol class="fb-steps" aria-label="Progress">${['Sent', 'Seen', t.status === 'wontdo' ? 'Not planned' : 'Planned', 'Fixed'].map((l, i) => `<li class="${i <= idx ? 'on' : ''} ${i === idx ? 'cur' : ''}" ${i === idx ? 'aria-current="step"' : ''}><i></i>${l}</li>`).join('')}</ol>`;
    const msgs = t.msgs.map((m, i) => {
      if (m.from === 'status') return `<p class="sysline">Marked as ${esc(FB_STAT[m.text] || m.text)} · ${whenText(m.at)}</p>`;
      const mine = m.from === 'user';
      return `<div class="bub ${mine ? 'me' : 'them'}">${mine ? '' : '<span class="by">Last Card admin</span>'}${esc(m.text)}</div><span class="bub-t ${mine ? 'r' : ''}">${whenText(m.at)}${i === 0 && t.code ? ' · table ' + esc(t.code) : ''}</span>`;
    }).join('');
    const seenLine = t.status !== 'new' && !t.msgs.some((m) => m.from === 'admin') ? '<p class="sysline">Seen by the admin</p>' : '';
    body.innerHTML = `${steps}<div class="fb-thread">${msgs}${seenLine}</div>
      <form class="fb-replyrow" id="fbReplyForm"><label class="sr" for="fbReply">Reply</label><input id="fbReply" class="inp" maxlength="1000" placeholder="Reply to the admin…" autocomplete="off"><button class="btn gold" type="submit">Send</button></form>`;
    if (t.unread) { t.unread = false; fbUnread = Math.max(0, fbUnread - 1); paintFbDots(); send('fbRead', { id: t.id }, true); }
    return;
  }
  $('#fbTitle').textContent = 'Feedback';
  body.innerHTML = `<section class="fb-intro"><p>Got an idea, or something broke? The person who runs Last Card reads every message and answers here.</p>
      <button class="btn gold block" id="fbNew" style="min-height:52px;font-size:16px">Write a message</button></section>
    ${fbItems.length ? `<h2 class="fb-h">Your messages</h2>` + fbItems.map((t) => {
      const lastAdmin = [...t.msgs].reverse().find((m) => m.from === 'admin');
      const sub = t.unread ? `<span class="sub hot">Admin replied · ${whenText(lastAdmin ? lastAdmin.at : t.updated)}</span>` : lastAdmin ? `<span class="sub">Admin replied · ${whenText(lastAdmin.at)}</span>` : t.status === 'seen' ? '<span class="sub">Seen by the admin</span>' : `<span class="sub">Sent ${whenText(t.at)}</span>`;
      return `<button class="fb-item ${t.unread ? 'unread' : ''}" data-fb="${t.id}"><span class="row">${kchip(t.kind)}${schip(t.status)}${t.unread ? '<span class="udot" aria-label="New reply"></span>' : ''}</span><b>${esc(t.msgs[0].text.length > 90 ? t.msgs[0].text.slice(0, 88) + '…' : t.msgs[0].text)}</b>${sub}</button>`;
    }).join('') : '<p class="note" style="text-align:center">Nothing sent yet. Your messages and the admin’s answers show up here.</p>'}`;
}
$('#fbBody').addEventListener('click', (e) => {
  if (e.target.closest('#fbNew')) { fbView = 'compose'; renderFb(); setTimeout(() => $('#fbText').focus(), 30); return; }
  const it = e.target.closest('[data-fb]'); if (it) { fbView = 'thread'; fbOpenId = it.dataset.fb; renderFb(); window.scrollTo(0, 0); return; }
  const k = e.target.closest('[data-k]'); if (k) { fbDraft = $('#fbText').value; fbKind = k.dataset.k; renderFb(); $('#fbText').focus(); }
});
$('#fbBody').addEventListener('input', (e) => { if (e.target.id === 'fbText') { fbDraft = e.target.value; $('#fbCount').textContent = fbDraft.length + ' / 1000'; } });
$('#fbBody').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (e.target.id === 'fbForm') {
    const text = $('#fbText').value.trim();
    if (text.length < 2) { $('#fbErr').textContent = 'Write a few words first.'; return; }
    const b = e.target.querySelector('[type=submit]');
    const r = await withBusy(b, 'Sending…', () => send('fbSend', { kind: fbKind, text }, true));
    if (r.net) return;
    if (!r.ok) { $('#fbErr').textContent = r.error || 'Couldn’t send. Try again.'; return; }
    fbDraft = ''; fbItems.unshift(r.item); fbView = 'thread'; fbOpenId = r.item.id; renderFb();
    toast('Sent. The admin gets it straight away.');
  } else if (e.target.id === 'fbReplyForm') {
    const inp = $('#fbReply'), text = inp.value.trim(); if (!text) return;
    const r = await withBusy(e.target.querySelector('[type=submit]'), 'Sending…', () => send('fbReply', { id: fbOpenId, text }, true));
    if (r.net) return;
    if (!r.ok) { toast(r.error || 'Couldn’t send. Try again.'); return; }
    fbItems = fbItems.map((x) => (x.id === r.item.id ? r.item : x)); renderFb();
  }
});
// a reply or status change from the admin: a dot, and a pop-up (held back while it's your turn)
socket.on('fbUpdate', (m) => {
  if (!m) return;
  loadFb();
  if (!m.text) return;
  fbQueued = m; flushFbToast();
});
function flushFbToast() {
  if (!fbQueued) return;
  const myTurnNow = view === 'game' && G && G.status === 'playing' && G.order[G.turn] === G.me;
  if (myTurnNow || view === 'feedback') { if (view === 'feedback') fbQueued = null; else setTimeout(flushFbToast, 2500); return; }
  const m = fbQueued; fbQueued = null;
  Snd.play('chat');
  toast('', 'fbreply', `<span><b>The admin replied</b><br>“${esc(m.text.length > 60 ? m.text.slice(0, 58) + '…' : m.text)}”</span><button class="linkbtn" data-fbopen="${esc(m.id)}">Read</button>`);
}
$('#toasts').addEventListener('click', (e) => { const b = e.target.closest('[data-fbopen]'); if (b) { b.closest('.toast').remove(); showFeedback(view === 'game' ? 'game' : 'home', b.dataset.fbopen); } });

/* ---------- admin ----------
   Only accounts named in ADMIN_NAMES on the server get this. Watching is silent: the server keeps
   admins out of the table's room and player list, and sends them the same view a watcher gets. */
function ago(ms) {
  const s = Math.max(0, Math.round(ms / 1000)); if (s < 60) return s + 's';
  const m = Math.floor(s / 60); if (m < 60) return m + 'm';
  const h = Math.floor(m / 60); return h < 48 ? h + 'h ' + (m % 60) + 'm' : Math.floor(h / 24) + 'd';
}
function showAdmin() {
  if (!me || !me.admin) { showHome(); return; }
  show('admin'); setHash('admin');
  if (admData) renderAdmin(); else admSkeleton();
  admPoll();
  if (admTab === 'players' || window.matchMedia('(min-width:1024px)').matches) loadNewPlayers();
}
// before the first numbers arrive: grey blocks in the shape of each section, so nothing jumps
function admSkeleton() {
  const sk = (w, h, r) => `<span class="sk" style="width:${w};height:${h}px;border-radius:${r || 8}px"></span>`;
  $('#admCards').innerHTML = Array.from({ length: 6 }, () => `<div class="adm-card" aria-hidden="true">${sk('40px', 28)}${sk('90px', 13)}${sk('70px', 11)}</div>`).join('');
  $('#admCards').setAttribute('aria-busy', 'true');
  $('#admTN').textContent = '';
  $('#admTables').innerHTML = Array.from({ length: 2 }, () => `<article class="adm-t sk-art" aria-hidden="true"><div class="tc">${sk('64px', 22)}${sk('80px', 18, 999)}</div><div class="tm">${sk('70%', 14)}${sk('50%', 12)}</div>${sk('84px', 44, 14)}</article>`).join('');
  $('#admUsage').innerHTML = `<div aria-hidden="true" style="display:flex;flex-direction:column;gap:10px">${Array.from({ length: 5 }, () => sk('100%', 16)).join('')}</div>`;
  $('#admTop').innerHTML = SK.rows(5, 44);
  $('#admServer').innerHTML = `<div aria-hidden="true" style="display:flex;flex-direction:column;gap:8px">${sk('80%', 13)}${sk('60%', 13)}</div>`;
  $('#admChat').innerHTML = SK.rows(4, 52);
  $('#admLive span').textContent = 'Loading…'; $('#admLive').classList.add('stale');
}
async function admPoll() {
  clearTimeout(admTimer);
  if (view !== 'admin') return;
  const r = await send('adminOverview', {}, true);
  if (view !== 'admin') return;
  $('#admLive').classList.toggle('stale', !r.ok);
  $('#admLive span').textContent = r.ok ? 'Live · updates every 5 seconds' : 'Reconnecting…';
  if (r.ok) { admData = r; $('#admCards').removeAttribute('aria-busy'); renderAdmin(); }
  else if (r.error === 'Not allowed.') { me.admin = false; showHome(); return; }
  admTimer = setTimeout(admPoll, 5000);
}
function admTableHTML(t) {
  const chip = t.status === 'playing' ? 'Round ' + t.round : t.status === 'over' ? 'Between rounds' : 'Lobby';
  const ps = t.players.map((p) => {
    const sub = t.status === 'playing' && !p.watching ? `${p.cards} card${p.cards === 1 ? '' : 's'}` : p.watching ? 'watching' : p.host ? 'host' : '';
    return `<li class="${p.turn ? 'turn' : ''}${p.watching ? ' w' : ''}">${avatarFor(p.name.toLowerCase(), p.name, { size: 'sm', online: p.online })}${esc(p.name)}${sub ? ` <small>${sub}</small>` : ''}</li>`;
  }).join('');
  let line;
  if (t.status === 'playing') {
    const tp = t.players.find((p) => p.turn);
    line = [tp ? `${esc(tp.name)}’s turn for ${ago(t.turnFor)}` : '', t.pending ? `+${t.pending} stacked` : '', `${t.deck} in deck`].filter(Boolean).join(' · ');
  } else if (t.status === 'over') line = `${esc(t.winner || 'Someone')} won round ${t.round} · waiting for ${esc(t.host)} to deal`;
  else line = `Hosted by ${esc(t.host)} · ${t.players.length} of 10 seated`;
  const meta = [`Open ${ago(t.openFor)}`, `Last move ${ago(t.idleFor)} ago`, t.requests ? `${t.requests} waiting to join` : '', t.approve ? 'Host approves joiners' : ''].filter(Boolean);
  return `<article class="adm-t" aria-label="Table ${esc(t.code)}">
    <div class="tc"><span class="code">${esc(t.code)}</span><span class="adm-chip s-${t.status}">${chip}</span></div>
    <div class="tm"><ul class="adm-ps" aria-label="Players">${ps}</ul><p class="line" style="margin:0">${line}</p>${t.last ? `<p class="line" style="margin:0;color:var(--muted)">${esc(fmt(t.last))}</p>` : ''}</div>
    <div class="ta">${meta.map((m) => `<span>${m}</span>`).join('')}</div>
    <button class="btn light" data-watch="${esc(t.code)}" aria-label="Watch table ${esc(t.code)}">Watch</button>
  </article>`;
}
function renderAdmin() {
  const d = admData; if (!d) return;
  const L = d.live, S = d.stats;
  const card = (n, l, sub, hot) => `<div class="adm-card${hot ? ' hot' : ''}"><b>${n}</b><span>${l}</span><small>${sub || '&nbsp;'}</small></div>`;
  $('#admCards').innerHTML = card(L.playing, 'Games playing', L.over ? `${L.over} between rounds` : '', L.playing > 0)
    + card(L.lobby, 'In a lobby', 'waiting to deal')
    + card(L.online, 'Online now', 'signed in, app open')
    + card(L.atTables, 'At tables', L.watching ? `${L.watching} watching` : '')
    + card(L.waiting, 'Waiting to join', L.waiting ? 'needs the host’s OK' : '')
    + card(S ? S.rounds.today : '–', 'Rounds today', S ? `${S.rounds.week} this week` : '');
  $('#admTN').textContent = d.tables.length ? `${d.tables.length} open · busiest first` : '';
  $('#admTables').innerHTML = d.tables.length ? d.tables.map(admTableHTML).join('')
    : '<p class="adm-empty">No tables open right now. They show up here as soon as someone creates one.</p>';
  if (S) {
    const row = (l, o, all) => `<tr><th scope="row">${l}</th><td>${o.today}</td><td>${o.week}</td><td>${all === undefined ? o.all : all}</td></tr>`;
    const max = Math.max(1, ...S.rounds.per);
    const bars = S.days.map((day, i) => {
      const n = S.rounds.per[i], isToday = i === S.days.length - 1;
      const lab = isToday ? 'Today' : new Date(day + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'short' });
      return `<div class="${isToday ? 'today' : ''}"><b>${n}</b><i style="height:${Math.round((n / max) * 80)}%"></i><small>${lab}</small></div>`;
    }).join('');
    $('#admUsage').innerHTML = `<table class="adm-use"><thead><tr><th scope="col"><span class="sr">Metric</span></th><th scope="col">Today</th><th scope="col">7 days</th><th scope="col">All time</th></tr></thead><tbody>
      ${row('Rounds finished', S.rounds)}${row('Rounds dealt', S.deals)}${row('Active players', S.active, Math.max(S.players, S.active.week))}${row('New players <button class="linkbtn" data-tab-go="players">See who</button>', S.signups)}${row('Practice games', S.practice)}
      </tbody></table>
      <p class="note" style="margin:14px 0 0">Rounds finished, last 7 days</p>
      <div class="adm-bars" role="img" aria-label="Rounds finished per day: ${S.rounds.per.join(', ')}">${bars}</div>`;
  } else $('#admUsage').innerHTML = '<p class="note">Usage numbers need the account store. It isn’t reachable right now.</p>';
  $('#admTop').innerHTML = (d.top || []).length ? d.top.map((x, i) => `<li><span class="r">${i + 1}</span>${avatarFor(x.name.toLowerCase(), x.name, { size: 'sm' })}<span class="n">${esc(x.name)}</span><span>${x.wins} win${x.wins === 1 ? '' : 's'}</span></li>`).join('')
    : '<li class="note">No wins yet this week.</li>';
  const sv = d.server;
  $('#admServer').innerHTML = `<p>Up ${ago(sv.uptime * 1000)} · build ${esc(String(sv.build || '').slice(0, 10))}</p><p>Memory ${Math.round(sv.mem / 1048576)} MB · ${sv.sockets} connection${sv.sockets === 1 ? '' : 's'}</p><p>Tables ${sv.saved ? 'saved to Key Value' : 'in memory only'} · accounts ${sv.accounts ? 'saved' : 'in memory only'}</p>`;
  const open = new Set(d.tables.map((t) => t.code));
  $('#admChat').innerHTML = (d.chat || []).length ? d.chat.map((m) => {
    const fb = FEEDBACK.test(m.text);
    const cd = open.has(m.code) ? `<button class="cd" data-watch="${esc(m.code)}" aria-label="Watch table ${esc(m.code)}">${esc(m.code)}</button>` : `<span class="cd">${esc(m.code)}</span>`;
    return `<li class="${fb ? 'fb' : ''}"><span class="h">${cd}<b>${esc(m.name)}</b><span>${ago(d.now - m.at)} ago</span>${fb ? '<span class="fbt">Might be feedback</span>' : ''}</span><span class="x">${esc(m.text)}</span></li>`;
  }).join('') : '<li class="note">No messages yet. Table chat shows up here as people talk.</li>';
  admSetTab(admTab);
  admAlertsUI(d.alerts || 'start');
  paintAdmTodo(d.fbTodo || 0);
}
function admAlertsUI(v) {
  $$('.adm-alerts [data-alert]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.alert === v)));
  const pushOn = pushSupported() && Notification.permission === 'granted' && load('lc-push') === 'on';
  $('#admAlertNote').textContent = v === 'off' ? 'No alerts about new games.'
    : pushOn ? 'A pop-up while the app is open, a phone alert when it isn’t.'
    : pushSupported() ? 'Pop-ups only while the app is open. Tap your choice again to allow phone alerts.'
    : 'Pop-ups only while the app is open. Install the app to get phone alerts.';
}
$('.adm-alerts').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-alert]'); if (!b) return;
  const v = b.dataset.alert; admAlertsUI(v);
  const r = await send('adminPref', { alerts: v });
  if (r.ok && admData) admData.alerts = r.alerts;
  if (v !== 'off' && pushSupported() && !(Notification.permission === 'granted' && load('lc-push') === 'on')) await enablePush();
  admAlertsUI(r.ok ? r.alerts : v);
});
socket.on('adminAlert', (m) => {
  if (!m || !me || !me.admin) return;
  if (view === 'admin') admPoll();
  Snd.play('chat');
  toast('', 'admalert', `<span>${esc(m.text)}</span><button class="linkbtn" data-adm-watch="${esc(m.code)}">Watch</button>`);
});
$('#toasts').addEventListener('click', (e) => {
  const b = e.target.closest('[data-adm-watch]'); if (!b) return;
  b.closest('.toast').remove();
  if (practice) endPractice();
  else if (curCode && curCode !== adminWatching) send('away', {}, true);
  adminWatch(b.dataset.admWatch);
});
// words that usually mean someone hit a problem or wants something, so those messages stand out
const FEEDBACK = /\b(bug|bugs|broken|issue|problem|error|crash\w*|stuck|frozen|freez\w*|lag\w*|glitch\w*|not working|doesn'?t work|isn'?t working|can'?t|cannot|won'?t|feature|add|wish|should|please|pls|option|setting|why)\b/i;
$('#admChat').addEventListener('click', (e) => { const b = e.target.closest('[data-watch]'); if (b) adminWatch(b.dataset.watch); });

// ---------- admin inbox: feedback threads, replies, statuses, PIN resets ----------
let admFb = [], admFbFilter = 'needs', admFbTodo = -1, admFbOpenId = null, admFbStatus = null;
const needsReply = (t) => t.adminUnread || (t.kind === 'pin' ? t.status === 'new' : ['new', 'seen'].includes(t.status) && t.msgs[t.msgs.length - 1].from === 'user');
async function loadAdmFb() {
  if (!admFb.length) { $('#admInbox').innerHTML = Array.from({ length: 3 }, () => `<div class="fb-item sk-art" aria-hidden="true"><span class="row"><span class="sk" style="width:28px;height:28px;border-radius:999px"></span><span class="sk" style="width:90px;height:14px"></span></span><span class="sk" style="width:85%;height:14px"></span><span class="sk" style="width:60%;height:14px"></span></div>`).join(''); }
  const r = await send('adminFb', {}, true);
  if (!r.ok) { if (!admFb.length) $('#admInbox').innerHTML = '<p class="adm-empty">Couldn’t load the inbox. It will try again in a moment.</p>'; return; }
  admFb = r.items; renderAdmInbox();
  if (admFbOpenId && !$('#admThread').hidden) renderAdmThread(admFb.find((x) => x.id === admFbOpenId));
}
function paintAdmTodo(n) {
  const b = $('#admTabN'); b.hidden = !n; b.textContent = n;
  $('#admIN').textContent = n ? `${n} need${n === 1 ? 's' : ''} you` : '';
  if (n !== admFbTodo) { const first = admFbTodo < 0; admFbTodo = n; if (!first || !admFb.length) loadAdmFb(); }
}
function renderAdmInbox() {
  const F = { needs: ['Needs reply', needsReply], planned: ['Planned', (t) => t.status === 'planned'], fixed: ['Fixed', (t) => t.status === 'fixed' || t.status === 'done'], all: ['All', () => true] };
  $('#admIFilt').innerHTML = Object.entries(F).map(([k, [l, f]]) => `<button type="button" data-ff="${k}" aria-pressed="${k === admFbFilter}">${l} · ${admFb.filter(f).length}</button>`).join('');
  const list = admFb.filter(F[admFbFilter][1]);
  $('#admInbox').innerHTML = list.length ? list.map((t) => `<button class="fb-item ${needsReply(t) ? 'todo' : ''}" data-fbadm="${t.id}">
      <span class="row">${kchip(t.kind)}${avatarFor(t.name.toLowerCase(), t.name, { size: 'sm' })}<b style="font-size:14px">${esc(t.name)}</b><span class="sub">${whenText(t.updated)}${t.code ? ' · ' + esc(t.code) : ''}</span>${t.adminUnread ? '<span class="newb">New</span>' : `<span style="margin-left:auto">${schip(t.status)}</span>`}</span>
      <span style="font-size:15px;line-height:1.45">${esc(t.msgs[t.msgs.length - 1].from === 'status' ? t.msgs[0].text : [...t.msgs].reverse().find((m) => m.from !== 'status').text)}</span>
      ${t.msgs.length > 1 ? `<span class="sub">${t.msgs.filter((m) => m.from !== 'status').length} messages</span>` : ''}
    </button>`).join('') : `<p class="adm-empty">${admFbFilter === 'needs' ? 'All caught up. New ideas and problems land here.' : 'Nothing here yet.'}</p>`;
}
$('#admIFilt').addEventListener('click', (e) => { const b = e.target.closest('[data-ff]'); if (b) { admFbFilter = b.dataset.ff; renderAdmInbox(); } });
$('#admInbox').addEventListener('click', (e) => { const b = e.target.closest('[data-fbadm]'); if (b) openAdmThread(b.dataset.fbadm); });
async function openAdmThread(id) {
  admFbOpenId = id; admFbStatus = null;
  const t0 = admFb.find((x) => x.id === id);
  closeSheets(); $('#admThread').hidden = false;
  $('#admThreadCard').innerHTML = '';
  renderAdmThread(t0 || null);
  const r = await send('adminFbOpen', { id }, true);
  if (!r.ok) { $('#admThreadCard').innerHTML = `<p class="err">${esc(r.error || 'Couldn’t open that.')}</p>`; return; }
  admFb = admFb.some((x) => x.id === id) ? admFb.map((x) => (x.id === id ? r.item : x)) : [r.item, ...admFb];
  renderAdmInbox(); renderAdmThread(r.item);
}
function renderAdmThread(t) {
  const card = $('#admThreadCard');
  const draft = $('#atText') ? $('#atText').value : '', hadFocus = document.activeElement && document.activeElement.id === 'atText'; // keep what you were typing
  if (!t) { card.innerHTML = '<span class="grab" aria-hidden="true"></span><div aria-busy="true" aria-label="Loading" style="display:flex;flex-direction:column;gap:12px"><div class="at-head"><span class="sk" style="width:44px;height:44px;border-radius:999px"></span><span class="sk" style="width:140px;height:16px"></span></div><span class="sk" style="width:75%;height:54px;border-radius:16px"></span><span class="sk" style="width:55%;height:40px;border-radius:16px;align-self:flex-end"></span><span class="sk" style="height:100px;border-radius:16px"></span></div>'; return; }
  const close = '<button class="iconbtn sheet-close" data-close="admThread" aria-label="Close"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>';
  const msgs = t.msgs.map((m) => m.from === 'status' ? `<p class="sysline">Marked as ${esc(FB_STAT[m.text] || m.text)} · ${whenText(m.at)}</p>`
    : `<div class="bub ${m.from === 'admin' ? 'me' : 'them'}">${m.from === 'admin' ? '' : `<span class="by">${esc(t.name)}</span>`}${esc(m.text)}</div><span class="bub-t ${m.from === 'admin' ? 'r' : ''}">${whenText(m.at)}</span>`).join('');
  const st = admFbStatus || t.status;
  const meta = [FB_KIND[t.kind], t.code ? 'table ' + t.code : 'from home', t.device, whenText(t.at)].filter(Boolean).join(' · ');
  let actions;
  if (t.kind === 'pin') {
    actions = t.status === 'new'
      ? `<button class="btn gold block" id="atPin" style="min-height:54px">Allow ${esc(t.name)} a new PIN</button>
         <p class="note" style="margin:0">The next sign-in as ${esc(t.name)} within a day picks a new PIN. Check it’s really them first, for example in your group chat.</p>`
      : `<p class="note" style="margin:0">Done. ${esc(t.name)} can pick a new PIN when they next sign in (for a day).</p>`;
  } else {
    actions = `<div><p class="fb-h" style="margin:0 0 8px">Status ${esc(t.name)} sees</p><div class="at-stat" role="group" aria-label="Status">${['seen', 'planned', 'fixed', 'wontdo'].map((k) => `<button type="button" data-st="${k}" aria-pressed="${k === st}">${FB_STAT[k]}</button>`).join('')}</div></div>
      <div class="at-quick" aria-label="Quick replies">${['Thanks, looking into it', 'Fixed now, give it another go', 'Good idea, it’s on the list', 'Thanks! Not planning this one for now'].map((q) => `<button type="button" data-q="${esc(q)}">${esc(q)}</button>`).join('')}</div>
      <label class="sr" for="atText">Reply to ${esc(t.name)}</label>
      <textarea id="atText" class="fb-ta" style="min-height:100px" maxlength="1000" placeholder="Reply to ${esc(t.name)}…"></textarea>
      <p class="err" id="atErr" role="alert"></p>
      <button class="btn gold block" id="atSend" style="min-height:54px">Send reply</button>
      <p class="note" style="margin:0;text-align:center">${esc(t.name)} gets a pop-up, or a phone alert if the app is closed.</p>`;
  }
  card.innerHTML = `<span class="grab" aria-hidden="true"></span>${close}
    <div class="at-head">${avatarFor(t.name.toLowerCase(), t.name)}<span class="t"><b id="atT">${esc(t.name)}</b><span>${esc(meta)}</span></span></div>
    <div class="fb-thread">${msgs}</div>
    ${t.open ? `<button class="btn block" id="atWatch" style="min-height:44px">Watch ${esc(t.code)} (still open)</button>` : ''}
    ${actions}`;
  const ta = $('#atText'); if (ta && draft) { ta.value = draft; if (hadFocus) ta.focus(); }
  paintAtSend(t);
}
function paintAtSend(t) {
  const b = $('#atSend'); if (!b) return;
  const text = ($('#atText').value || '').trim(), st = admFbStatus && admFbStatus !== t.status ? admFbStatus : null;
  b.textContent = text && st ? `Send reply and mark ${FB_STAT[st]}` : text ? 'Send reply' : st ? `Mark as ${FB_STAT[st]}` : 'Send reply';
}
$('#admThreadCard').addEventListener('click', async (e) => {
  const t = admFb.find((x) => x.id === admFbOpenId); if (!t) return;
  const s = e.target.closest('[data-st]'); if (s) { admFbStatus = s.dataset.st; $$('#admThreadCard [data-st]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.st === admFbStatus))); paintAtSend(t); return; }
  const q = e.target.closest('[data-q]'); if (q) { const ta = $('#atText'); ta.value = q.dataset.q; if (/Fixed now/.test(q.dataset.q)) admFbStatus = 'fixed'; else if (/on the list/.test(q.dataset.q)) admFbStatus = 'planned'; else if (/Not planning/.test(q.dataset.q)) admFbStatus = 'wontdo'; $$('#admThreadCard [data-st]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.st === (admFbStatus || t.status)))); paintAtSend(t); ta.focus(); return; }
  if (e.target.closest('#atWatch')) { const b = $('#atWatch'); await adminWatch(t.code, b); closeSheets(); return; }
  if (e.target.closest('#atPin')) { const r = await withBusy($('#atPin'), 'Allowing…', () => send('adminFbPin', { id: t.id }, true)); if (r.ok) { admFb = admFb.map((x) => (x.id === t.id ? r.item : x)); renderAdmThread(r.item); renderAdmInbox(); toast(`${t.name} can pick a new PIN now`); } else toast(r.error || 'Couldn’t do that.'); return; }
  if (e.target.closest('#atSend')) {
    const text = $('#atText').value.trim(), st = admFbStatus && admFbStatus !== t.status ? admFbStatus : null;
    if (!text && !st) { $('#atErr').textContent = 'Write a reply or pick a status.'; return; }
    const r = await withBusy($('#atSend'), text ? 'Sending…' : 'Saving…', () => send('adminFbReply', { id: t.id, text, status: st || undefined }, true));
    if (!r.ok) { $('#atErr').textContent = r.error || 'Couldn’t send.'; return; }
    admFb = admFb.map((x) => (x.id === t.id ? r.item : x)); admFbStatus = null;
    renderAdmThread(r.item); renderAdmInbox(); toast(text ? `Sent to ${t.name}` : `Marked as ${FB_STAT[r.item.status]}`);
  }
});
$('#admThreadCard').addEventListener('input', (e) => { if (e.target.id === 'atText') { const t = admFb.find((x) => x.id === admFbOpenId); if (t) paintAtSend(t); } });
socket.on('adminFeedback', (m) => {
  if (!m || !me || !me.admin) return;
  Snd.play('chat');
  toast('', 'admalert', `<span><b>${esc(m.head)}:</b> ${esc(m.text.length > 60 ? m.text.slice(0, 58) + '…' : m.text)}</span><button class="linkbtn" data-fbadmin="${esc(m.id)}">Open</button>`);
  if (view === 'admin') loadAdmFb();
});
$('#toasts').addEventListener('click', (e) => {
  const b = e.target.closest('[data-fbadmin]'); if (!b) return;
  b.closest('.toast').remove();
  const id = b.dataset.fbadmin;
  if (view !== 'admin') showAdmin();
  admSetTab('inbox'); loadAdmFb().then(() => openAdmThread(id));
});
function admSetTab(tab) {
  if (tab === 'players' && admTab !== 'players') { loadNewPlayers(); loadTesters(); }
  admTab = tab;
  $$('.adm-tabs [data-tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === tab)));
  $$('#admin .adm-sec').forEach((s) => s.classList.toggle('on', s.dataset.sec === tab));
}
// ---------- admin: everyone who made an account in the last 7, 14 or 30 days ----------
let admDays = 7, admPSeq = 0;
async function loadNewPlayers() {
  const seq = ++admPSeq, list = $('#admPlayers');
  $$('.adm-pdays [data-days]').forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.days) === admDays)));
  if (!list.dataset.days || Number(list.dataset.days) !== admDays) { list.innerHTML = SK.rows(6, 56); $('#admPSum').innerHTML = ''; $('#admPN').textContent = ''; }
  const r = await send('adminNewPlayers', { days: admDays }, true);
  if (seq !== admPSeq) return;
  if (!r.ok) { list.innerHTML = `<p class="adm-empty">${esc(r.error || 'Couldn’t load new players.')} <button class="linkbtn" id="admPRetry">Try again</button></p>`; $('#admPRetry').onclick = loadNewPlayers; return; }
  list.dataset.days = r.days;
  const L = r.list, played = L.filter((x) => x.games > 0).length, back = L.filter((x) => x.activeDays > 1).length, kept = L.filter((x) => x.protect !== 'none').length;
  $('#admPN').textContent = `joined in the last ${r.days} days`;
  const box = (n, l) => `<div><b>${n}</b><span>${l}</span></div>`;
  $('#admPSum').innerHTML = box(L.length, 'joined') + box(played, 'played a game') + box(back, 'came back another day') + box(kept, 'added email or PIN');
  if (!L.length) { list.innerHTML = `<p class="adm-empty">No new players in the last ${r.days} days.</p>`; return; }
  const dayOf = (t) => new Date(t).toDateString();
  const today = dayOf(r.now), yest = dayOf(r.now - 864e5);
  const dayLabel = (t) => (dayOf(t) === today ? 'Today' : dayOf(t) === yest ? 'Yesterday' : new Date(t).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }));
  const time = (t) => new Date(t).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const groups = [];
  for (const x of L) { const k = x.joined ? dayLabel(x.joined) : 'Unknown day'; const g = groups[groups.length - 1]; if (g && g.k === k) g.rows.push(x); else groups.push({ k, rows: [x] }); }
  list.innerHTML = groups.map((g) => `<h3>${esc(g.k)} · ${g.rows.length}</h3><ul>${g.rows.map((x) => {
    const bits = [x.joined ? 'Joined ' + time(x.joined) : '', x.ref ? 'via @' + esc(x.ref) : '', x.games ? `${x.games} game${x.games === 1 ? '' : 's'}${x.wins ? ' · ' + x.wins + ' win' + (x.wins === 1 ? '' : 's') : ''}` : 'No games yet', x.lastGame ? 'last game ' + ago(r.now - x.lastGame) + ' ago' : '', x.activeDays > 1 ? `on ${x.activeDays} days` : ''].filter(Boolean).join(' · ');
    const chip = x.protect === 'email' ? `<span class="pc email" title="${esc(x.email || '')}">Email</span>` : x.protect === 'pin' ? '<span class="pc">PIN</span>' : '<span class="pc none">No email</span>';
    return `<li>${avatarFor(x.name.toLowerCase(), x.name, { size: 'sm' })}<span class="pt"><b>${esc(x.name)}</b><span>${bits}</span></span>${chip}</li>`;
  }).join('')}</ul>`).join('');
}
// ---------- admin: test players with every power, to try them out ----------
const testerPins = {}; // shown once, right after making one (the server only keeps a hash)
async function loadTesters() {
  const box = $('#admTesters');
  const r = await send('adminTesters', {}, true);
  if (!r.ok) { box.innerHTML = `<p class="adm-empty">${esc(r.error || 'Couldn’t load test players.')}</p>`; return; }
  const lv = (x) => `${x.friends} friend${x.friends === 1 ? '' : 's'}${x.noEmail ? ' · no email' : ''}`;
  box.innerHTML = r.list.length ? `<ul>${r.list.map((x) => `<li><span class="tt"><b>${esc(x.name)} <span class="note" style="font:600 13px var(--body)">${lv(x)}</span></b><span>${testerPins[x.key] ? 'PIN <span class="pin">' + testerPins[x.key] + '</span> · write it down, it shows once' : 'Made ' + ago(Date.now() - x.created) + ' ago'}</span></span><button type="button" class="btn sm" data-drop-tester="${esc(x.key)}" aria-label="Remove ${esc(x.name)}">Remove</button></li>`).join('')}</ul>` : '';
}
$('#admMakeTester').onclick = async (e) => {
  const b = e.currentTarget; b.disabled = true;
  const r = await send('adminMakeTester', { friends: Number($('#admTLevel').value), noEmail: $('#admTNoEmail').checked }, true); b.disabled = false;
  if (!r.ok) { toast(r.error || 'Couldn’t make one.'); return; }
  testerPins[r.key] = r.pin; loadTesters();
};
$('#admTesters').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-drop-tester]'); if (!b) return;
  b.disabled = true; const r = await send('adminDropTester', { key: b.dataset.dropTester }, true);
  if (!r.ok) { b.disabled = false; toast(r.error || 'Couldn’t remove it.'); return; }
  loadTesters();
});
$('.adm-pdays').addEventListener('click', (e) => { const b = e.target.closest('[data-days]'); if (!b) return; admDays = Number(b.dataset.days); loadNewPlayers(); });
$('.adm-tabs').addEventListener('click', (e) => { const b = e.target.closest('[data-tab]'); if (b) admSetTab(b.dataset.tab); });
$('#admTables').addEventListener('click', (e) => { const b = e.target.closest('[data-watch]'); if (b) adminWatch(b.dataset.watch, b); });
$('#admUsage').addEventListener('click', (e) => { const b = e.target.closest('[data-tab-go]'); if (b) admSetTab(b.dataset.tabGo); });
$('#admBack').onclick = () => showHome();
$('#adminBtn').onclick = () => showAdmin();
$('#gAdmBack').onclick = () => showAdmin();

async function adminWatch(code, btn) {
  const r = await withBusy(btn && btn.classList.contains('btn') ? btn : null, 'Opening…', () => send('adminWatch', { code }));
  if (!r.ok) { if (view === 'admin') admPoll(); else showAdmin(); return; }
  clearTimeout(admTimer);
  adminWatching = r.code;
  curCode = r.code; G = null; seenV = -1; lastTopV = -1; armedCall = false; chatMsgs = []; unread = 0; recorded = null; updateBadge();
  show('game'); setHash('admin');
  document.body.classList.add('adminwatch'); $('#gAdmBack').hidden = false; $('#gAdmTag').hidden = false;
  $('#gCode').textContent = r.code;
  onState(r.view);
  chatMsgs = Array.isArray(r.chat) ? r.chat.slice(-60) : []; renderChat();
}
function adminLeave() {
  if (!adminWatching) return;
  adminWatching = null; curCode = null; G = null;
  send('adminUnwatch', {}, true);
  document.body.classList.remove('adminwatch'); $('#gAdmBack').hidden = true; $('#gAdmTag').hidden = true;
}
function adminNext() {
  const list = ((admData && admData.tables) || []).filter((t) => t.code !== adminWatching);
  const next = list.find((t) => t.status === 'playing') || list[0];
  if (next) adminWatch(next.code); else toast('No other tables are open.');
}
socket.on('adminState', (m) => { if (m && adminWatching && m.code === adminWatching && view === 'game') onState(m.view); });
socket.on('adminEnded', (m) => { if (m && m.code === adminWatching) { toast(`Table ${m.code} closed`); showAdmin(); } });
function adminPanelHTML() {
  const w = watchers();
  const ps = G.order.slice().sort((a, b) => (G.wins[b] || 0) - (G.wins[a] || 0) || count(a) - count(b));
  const top = G.status === 'over'
    ? `<p><b style="color:var(--ink)">${esc(nameOf(G.winner))}</b> won round ${G.round || 1}. Waiting for ${esc(nameOf(G.host))} to deal the next one.</p>
       <ol class="standings">${ps.map((u) => `<li>${av(u, 'sm')}<span class="nm">${esc(nameOf(u))}</span><span class="left">${count(u) ? count(u) + ' left' : 'out'}</span><span class="w">${G.wins[u] || 0} ★</span></li>`).join('')}</ol>`
    : '<p>Nobody at this table can see you. You see what a watcher sees: the table, card counts and every move, but not anyone’s cards.</p>';
  return `<section class="watch-panel adm-view" aria-label="Admin view">
    <div class="wtop"><span class="pill" role="status"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.9 17.9A10 10 0 0 1 12 19c-6.4 0-10-7-10-7a18 18 0 0 1 4.1-5M9.9 5.2A9 9 0 0 1 12 5c6.4 0 10 7 10 7a18 18 0 0 1-2.2 3.2M2 2l20 20"/></svg>Admin view</span><span class="note">${G.order.length} playing${w.length ? ` · ${w.length} watching` : ''}</span></div>
    ${top}
    <div class="row2"><button class="btn light" id="wpAdmBack">Back to admin</button><button class="btn" id="wpNext">Next table</button></div>
  </section>`;
}
function renderAdminLobby() {
  const ps = G.players;
  $('#gMain').innerHTML = `<div class="adm-lob">
    <section class="watch-panel adm-view" aria-labelledby="admLobH">
      <div class="wtop"><span class="pill" role="status">Lobby</span><span class="note">${ps.length} of 10 seated</span></div>
      <h2 id="admLobH" style="margin:0;font-size:18px">Waiting for ${esc(nameOf(G.host))} to deal</h2>
      <ul class="plist">${ps.map((p) => `<li>${av(p.id, '', true)}<span class="nm">${esc(p.name)}</span><span class="tag">${p.id === G.host ? 'Host' : p.online ? 'Ready' : 'Away'}</span></li>`).join('')}</ul>
      <p class="note">The round shows here as soon as it starts. Nobody can see you.</p>
      <div class="row2"><button class="btn light" id="wpAdmBack">Back to admin</button><button class="btn" id="wpNext">Next table</button></div>
    </section></div>`;
  wireWatchPanel();
}

/* ---------- practice vs computer ----------
   The whole game runs here on the phone with the same rules engine as the server, so it works
   offline and never touches the leaderboard. Computer players think for a moment before playing. */
const PRACTICE = 'PRACTICE';
// engine.js puts its rules on the page as plain functions; gather the ones practice needs
const E = { dealRound, applyPlay, applyDraw, applyPass, applyCatch, applyLateCall, applySkipIdle, canPlay, cc, cv, nextUid };
const BOT_NAMES = ['Pixel', 'Bolt', 'Echo', 'Nova', 'Ziggy'];
const LEVEL_NOTE = {
  easy: 'Plays the first card it can. Sometimes forgets to call Last card.',
  normal: 'Saves its Wilds and +4s for when they matter, and remembers to call Last card.',
  sharp: 'Like Normal, and goes after whoever is close to winning. Catches you if you forget to call.',
};
let practice = null;
let prOpts = (() => { try { return Object.assign({ n: 3, level: 'normal', stack: true, drawUntil: false, coach: !load('lc-coach-done') }, JSON.parse(load('lc-practice') || '{}')); } catch (e) { return { n: 3, level: 'normal', stack: true, drawUntil: false, coach: true }; } })();
if (!load('lc-coach-done') && prOpts.coach === false) prOpts.coach = false;
function openPracticeSetup() {
  closeSheets();
  const paint = () => {
    $('#prN').textContent = prOpts.n;
    $('#prBots').innerHTML = BOT_NAMES.slice(0, prOpts.n).map((n) => avatarFor(n.toLowerCase(), n, { size: 'sm' })).join('');
    $$('#prLevel [data-lv]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.lv === prOpts.level)));
    $('#prLvNote').textContent = LEVEL_NOTE[prOpts.level];
    $$('#practice [data-pr]').forEach((b) => b.setAttribute('aria-pressed', String(!!prOpts[b.dataset.pr])));
    const ms = $('#prMoreSum'); if (ms) ms.textContent = [prOpts.stack ? 'Stacking on' : 'No stacking', prOpts.drawUntil ? 'draw until you can' : '', prOpts.coach ? 'tips on' : ''].filter(Boolean).join(' · ');
    $('#prMinus').disabled = prOpts.n <= 1; $('#prPlus').disabled = prOpts.n >= 5;
  };
  $('#prMinus').onclick = () => { prOpts.n = Math.max(1, prOpts.n - 1); paint(); };
  $('#prPlus').onclick = () => { prOpts.n = Math.min(5, prOpts.n + 1); paint(); };
  $('#prLevel').onclick = (e) => { const b = e.target.closest('[data-lv]'); if (b) { prOpts.level = b.dataset.lv; paint(); } };
  $$('#practice [data-pr]').forEach((b) => { b.onclick = () => { prOpts[b.dataset.pr] = !prOpts[b.dataset.pr]; paint(); }; });
  $('#prStart').onclick = () => { store('lc-practice', JSON.stringify(prOpts)); closeSheets(); startPractice(); };
  paint();
  $('#practice').hidden = false;
}
// practice runs on the phone; just tell the server a game happened so the admin page can count it
function practiceStat() { try { if (socket.connected) socket.emit('practiceStat', {}, () => {}); } catch (e) {} }
function startPractice() {
  adminLeave();
  if (curCode && curCode !== PRACTICE) send('away', {}, true);
  const bots = BOT_NAMES.slice(0, prOpts.n).map((name, i) => ({ id: 'bot' + i, name }));
  const s = { code: PRACTICE, host: 'you', status: 'lobby', settings: { stack: !!prOpts.stack, drawUntil: !!prOpts.drawUntil }, v: 0, wins: {}, round: 0, order: [], hands: {}, deck: [], discard: [], log: [] };
  practice = { s, bots, level: prOpts.level, coach: !!prOpts.coach, seen: new Set(), hint: null, timer: null, extra: [] };
  curCode = PRACTICE; G = null; seenV = -1; lastTopV = -1; armedCall = false; chatMsgs = []; unread = 0; recorded = null;
  show('game'); setHash(''); $('#gCode').textContent = 'Practice';
  // the table shows at once; the deal is built after that paint, so the tap answers fast on a slow phone
  const p = practice;
  requestAnimationFrame(() => setTimeout(() => {
    if (practice !== p) return;
    E.dealRound(s, ['you', ...bots.map((b) => b.id)], practicePowers()); s.turnAt += dealWait(s); s.v++;
    practiceStat(); track('practice_started', { bots: bots.length, first_time: !load('lc-coach-done') });
    practiceEmit();
  }, 0));
}
function practicePowers() {
  const f = myRefs, lvl = f && f.email && f.level ? f.level.id : null;
  return lvl && POWERS_BY_LVL[lvl] ? { you: { have: POWERS_BY_LVL[lvl], left: lvl === 'fame' ? 2 : 1 } } : null;
}
function endPractice() {
  if (!practice) return;
  clearTimeout(practice.timer); practice.extra.forEach(clearTimeout);
  practice = null; hideCoach();
  if (curCode === PRACTICE) { curCode = null; G = null; }
}
function practiceView() {
  const s = practice.s, counts = {};
  for (const [u, h] of Object.entries(s.hands)) counts[u] = h.length;
  return {
    code: PRACTICE, me: 'you', host: 'you', status: s.status, settings: s.settings, round: s.round, v: s.v,
    players: [{ id: 'you', name: me ? me.name : 'You', online: true }, ...practice.bots.map((b) => ({ id: b.id, name: b.name, online: true, bot: true }))],
    gone: {}, order: s.order.slice(), turn: s.turn, dir: s.dir, pending: s.pending || 0, drew: !!s.drew, color: s.color,
    top: s.discard[s.discard.length - 1] || null, pile: s.discard.length, deckCount: s.deck.length, counts, hand: (s.hands.you || []).slice(),
    unsafe: s.unsafe || null, turnAt: s.turnAt || 0, winner: s.winner || null, wins: Object.assign({}, s.wins), log: s.log.slice(-6),
    now: Date.now(), requests: [], practice: { level: practice.level },
    powers: s.powers ? { me: s.powers.you || null, used: Object.fromEntries(Object.entries(s.powers).filter(([, v]) => v.used.length).map(([u, v]) => [u, v.used])) } : null,
    fresh: s.fresh && s.fresh.uid === 'you' ? s.fresh : null,
  };
}
function practiceEmit() {
  if (!practice) return;
  if (practice.s.status === 'over' && practice.anOver !== practice.s.round) { practice.anOver = practice.s.round; track('practice_round_finished', { won: practice.s.winner === 'you', coach_on: !!practice.coach, bots: practice.bots.length }); }
  onState(practiceView());
  practiceSchedule();
}
function practiceAct(ev, d) {
  if (!practice) return { ok: false };
  const s = practice.s;
  let ok = false;
  if (ev === 'play') ok = E.applyPlay(s, 'you', d.i, d.color, !!d.called);
  else if (ev === 'draw') ok = E.applyDraw(s, 'you');
  else if (ev === 'pass') ok = E.applyPass(s, 'you');
  else if (ev === 'lateCall') ok = E.applyLateCall(s, 'you', s.unsafeV);
  else if (ev === 'catch') ok = !!s.unsafe && s.unsafe !== 'you' && E.applyCatch(s, 'you', s.unsafe, s.unsafeV);
  else if (ev === 'start') { if (s.status !== 'playing') { E.dealRound(s, ['you', ...practice.bots.map((b) => b.id)], practicePowers()); s.turnAt += dealWait(s); ok = true; practiceStat(); } }
  else if (ev === 'power') ok = E.applyPower(s, 'you', d.kind, d.i);
  else if (ev === 'away' || ev === 'leave') { endPractice(); return { ok: true }; }
  else return { ok: false };
  if (ok) { s.v++; practiceEmit(); }
  return { ok: !!ok };
}
// what a computer player does on its turn
function botChoose(id) {
  const s = practice.s, h = s.hands[id], lvl = practice.level;
  const idx = h.map((c, i) => i).filter((i) => (!s.drew || i === h.length - 1) && E.canPlay(h[i], s));
  if (!idx.length) return null;
  if (lvl === 'easy') return idx[Math.floor(Math.random() * idx.length)];
  const next = E.nextUid(s), nextLeft = (s.hands[next] || []).length;
  const v = (i) => E.cv(h[i]), wild = (i) => E.cc(h[i]) === 'w';
  const score = (i) => {
    let sc = 0;
    if (wild(i)) sc -= h.length > 3 ? 30 : 5;                       // keep Wilds for later
    if ('SRD'.includes(v(i))) sc += lvl === 'sharp' && nextLeft <= 2 ? 40 : 8;
    if (v(i) === 'F') sc += lvl === 'sharp' && nextLeft <= 2 ? 45 : 0;
    if (/\d/.test(v(i))) sc += Number(v(i));                         // shed high numbers first
    if (E.cc(h[i]) === s.color) sc += 3;
    return sc + Math.random();
  };
  return idx.sort((a, b) => score(b) - score(a))[0];
}
function botColour(id, playIdx) {
  const h = practice.s.hands[id], n = { r: 0, y: 0, g: 0, b: 0 };
  h.forEach((c, i) => { if (i !== playIdx && n[E.cc(c)] !== undefined) n[E.cc(c)]++; });
  const best = Object.keys(n).sort((a, b) => n[b] - n[a])[0];
  return practice.level === 'easy' && Math.random() < 0.4 ? 'rygb'[Math.floor(Math.random() * 4)] : best;
}
function botMove(id) {
  if (!practice) return;
  const s = practice.s;
  if (s.status !== 'playing' || s.order[s.turn] !== id) return;
  const i = botChoose(id);
  let ok;
  if (i === null) ok = s.drew ? E.applyPass(s, id) : E.applyDraw(s, id);
  else {
    const h = s.hands[id];
    const willCall = h.length === 2 && (practice.level !== 'easy' || Math.random() < 0.6);
    ok = E.applyPlay(s, id, i, E.cc(h[i]) === 'w' ? botColour(id, i) : undefined, willCall);
  }
  if (!ok) ok = E.applyDraw(s, id) || E.applyPass(s, id) || E.applySkipIdle(s, id);
  s.v++; practiceEmit();
}
function practiceSchedule() {
  if (!practice) return;
  clearTimeout(practice.timer);
  const s = practice.s;
  if (s.status !== 'playing') return;
  const cur = s.order[s.turn];
  if (cur !== 'you') practice.timer = setTimeout(() => botMove(cur), (s.drew ? 500 : 850) + Math.random() * 650 + Math.max(0, (s.turnAt || 0) - Date.now()));
  // someone forgot to call Last card: computers catch you (or fix their own slip) after a moment
  if (s.unsafe && !practice.extra.unsafeTag) {
    const tag = s.unsafe + ':' + s.unsafeV; practice.extra.unsafeTag = tag;
    const who = s.unsafe, v = s.unsafeV, lvl = practice.level;
    const chance = who === 'you' ? { easy: 0.25, normal: 0.6, sharp: 0.95 }[lvl] : 0.5;
    const wait = who === 'you' ? (lvl === 'sharp' ? 2200 : 3500) : 4500;
    practice.extra.push(setTimeout(() => {
      practice && (practice.extra.unsafeTag = null);
      if (!practice || practice.s.unsafe !== who || practice.s.unsafeV !== v || Math.random() > chance) return;
      const st = practice.s;
      const ok = who === 'you' ? E.applyCatch(st, practice.bots[Math.floor(Math.random() * practice.bots.length)].id, who, v) : E.applyLateCall(st, who, v);
      if (ok) { st.v++; practiceEmit(); }
    }, wait));
  }
}

/* ---------- practice coach: one short tip at a time, each only once ---------- */
const COACH = [
  ['late', (G, my) => G.unsafe === G.me, () => 'You didn’t call! Tap “Say Last card!” quickly, before someone catches you.'],
  ['catch', (G) => G.unsafe && G.unsafe !== G.me, (G) => `${nameOf(G.unsafe)} forgot to call Last card! Tap Catch to give them 2 cards.`],
  ['stack', (G, my) => my && G.pending > 0, (G) => `A +${G.pending} is coming at you. Play your own +2 or +4 to pass it on, or tap “Take ${G.pending} cards”.`],
  ['last', (G, my) => my && G.hand.length === 2 && !armedCall, () => 'Two cards left! Tap “Last card!” first, then play. Forget, and you can be caught for +2.'],
  ['drawn', (G, my) => my && G.drew, () => 'You drew a card. Play it if it’s raised, or tap “Keep it”.'],
  ['draw', (G, my, ok) => my && !G.drew && !G.pending && !ok, () => 'Nothing matches the pile. Tap “Draw a card”.'],
  ['match', (G, my, ok) => my && ok, () => 'Match the pile’s colour or number. The raised cards are the ones you can play.'],
  ['wild', (G, my, ok) => my && G.hand.some((c) => E.cc(c) === 'w') && ok, () => 'Wild cards go on anything. You’ll pick the next colour.'],
];
function hideCoach() { const c = $('#coach'); if (c) c.hidden = true; }
function coachUpdate() {
  if (powerTip()) return;
  if (!practice || !practice.coach || !G || G.status !== 'playing' || view !== 'game') { hideCoach(); return; }
  const my = G.order[G.turn] === G.me;
  const R = { discard: [G.top], color: G.color, pending: G.pending };
  const ok = (G.hand || []).some((c, i) => (!G.drew || i === G.hand.length - 1) && E.canPlay(c, R));
  const cur = practice.hint && COACH.find((h) => h[0] === practice.hint);
  const next = COACH.find((h) => !practice.seen.has(h[0]) && h[1](G, my, ok));
  const curStill = cur && cur[1](G, my, ok) && practice.hintAt === G.turnAt;
  if (curStill && !(next && COACH.indexOf(next) < COACH.indexOf(cur))) return placeCoach();
  practice.hint = null;
  if (!next) { hideCoach(); if (practice.seen.size >= 5) store('lc-coach-done', '1'); return; }
  practice.hint = next[0]; practice.hintAt = G.turnAt; practice.seen.add(next[0]);
  $('#coachText').textContent = next[2](G);
  $('#coach').hidden = false; placeCoach();
}
// phones: the tip sits over the turn box, just above the buttons and cards it talks about, never on top of them
function placeCoach() {
  const hw = $('#handwrap'), c = $('#coach');
  if (!c) return;
  if (!hw) { c.style.bottom = '24px'; return; }
  const acts = !isWide() && $('#actions.t2-acts');
  const r = (acts || hw).getBoundingClientRect();
  c.style.bottom = Math.max(8, window.innerHeight - r.top + 10) + 'px';
  const btnTip = ['stack', 'last', 'drawn', 'draw', 'late', 'catch'].includes(practice && practice.hint);
  c.classList.toggle('to-right', !!acts && btnTip && ['last', 'late'].includes(practice.hint));
  c.classList.toggle('no-arrow', !!acts && !btnTip);
  if (isWide()) { c.style.left = r.left + 'px'; c.style.right = 'auto'; c.style.maxWidth = Math.min(520, r.width) + 'px'; } else { c.style.left = '12px'; c.style.right = '12px'; c.style.maxWidth = ''; }
}
$('#coachOk').onclick = () => { hideCoach(); if (practice) practice.hint = null; };

/* ---------- keyboard (desktop) ---------- */
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { closeSheets(); $('#chat').classList.remove('open'); pendingWild = null; return; }
  if (view !== 'game' || !G || e.metaKey || e.ctrlKey || e.altKey) return;
  const t = e.target; if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
  if (SHEETS.some((id) => !$('#' + id).hidden)) return;
  const k = e.key.toLowerCase();
  if (k === 'c') { e.preventDefault(); if (isWide()) $('#chatInp').focus(); else $('#chatBtn').click(); }
  if (G.status !== 'playing') return;
  if (/^[1-9]$/.test(k)) { const i = handOrder[Number(k) - 1]; if (i !== undefined) { const el = $(`#hand .card[data-i="${i}"]`); tryPlay(i, el); } }
  else if (k === 'd') doDraw();
  else if (k === 'l') toggleCall();
  else if (k === 'p' && G.drew && G.order[G.turn] === G.me) send('pass');
});
let lastWide = isWide();
window.addEventListener('resize', () => { const w = isWide(); if (w !== lastWide) { lastWide = w; if (view === 'board') showBoard(boardFrom); } if (view === 'game' && G && G.status !== 'lobby') render(); });

/* ---------- first paint ---------- */
if (hashCode()) {
  show('invite');
  $('#inviteBody').innerHTML = `<a class="logo" href="/" style="flex-grow:0">Last <span>Card</span></a><div class="inv-hero"><p class="eyebrow">You’re invited</p><h1 style="letter-spacing:.14em">${esc(hashCode())}</h1><p class="note" id="invWait">Opening the table…</p></div>`;
} else if (!pathSlug()) {
  showHome(location.hash === '#you' ? 'you' : 'play'); // drawn from what this phone knows; buttons wait for the connection
} else {
  $('#acctBtn').className = 'acct out'; $('#acctBtn').textContent = 'Sign in';
}
document.documentElement.classList.add('booted');


/* ---------- friends ----------
   People who finished a round together can become friends (the other accepts). Friends see who's playing and
   join or watch in one tap, and opening your table pings them. Computer players are never on any of these lists:
   the server only ever records signed-in people as having played together. */
async function loadFriends(force) {
  if (!me) return null;
  if (frData && !force && Date.now() - frAt < 15000) return frData;
  const r = await send('friends', {}, true);
  if (!r.ok) return frData;
  frData = r; frAt = Date.now();
  for (const x of [...r.friends, ...r.incoming]) noteAv(x.name, x.av);
  for (const f of r.friends) for (const p of (f.table && f.table.players) || []) noteAv(p.name, p.av);
  const dot = $('#frDot'); if (dot) dot.hidden = !r.incoming.length;
  return r;
}
const sinceText = (t) => (!t ? 'Not played yet' : 'Played ' + daysAgoText(t));
// friends playing, grouped by the table they're at (a table where you're already sitting isn't offered)
function friendTables(list) {
  const by = new Map();
  for (const f of list.filter((x) => x.status === 'playing' && x.table)) { const t = by.get(f.table.code) || { ...f.table, friends: [] }; t.friends.push(f); by.set(f.table.code, t); }
  return [...by.values()].filter((t) => t.code !== curCode);
}
function tableCardHTML(t) {
  const title = t.pn ? `${esc(t.friends[0].name)} is in a Play now game` : `${esc(t.host || t.friends[0].name)}’s table`;
  const who = t.players.slice(0, 4).map((p) => esc(p.name)).join(', ') + (t.players.length > 4 ? ` +${t.players.length - 4}` : '');
  const when = t.status === 'playing' ? `round ${t.round || 1}` : t.status === 'over' ? 'between rounds' : 'about to start';
  const mid = t.status === 'playing';
  return `<section class="frt"><div class="frt-top"><span class="stack-av" aria-hidden="true">${t.players.slice(0, 3).map((p) => avatarFor(p.key, p.name, { av: p.av })).join('')}</span><span class="t"><b>${title}</b><span>${who} · ${when}</span></span></div>
    <div class="frt-btns">${t.full ? '<span class="note">Table full</span>' : mid ? `<button class="btn" data-frwatch="${esc(t.code)}">Watch</button><button class="btn gold" data-frin="${esc(t.code)}">Count me in</button>` : `<button class="btn gold" data-frjoin="${esc(t.code)}" style="grid-column:1/-1">Join</button>`}</div></section>`;
}
// the row opens the profile; an action (Invite) is its own button beside it, so keyboards and screen readers reach both
const friendRow = (f, btn) => `${btn ? '<div class="frrow-w">' : ''}<button type="button" class="frrow" data-frprof="${esc(f.key)}">${avatarFor(f.key, f.name, { av: f.av, online: f.status === 'offline' ? undefined : true })}<span class="t"><b>${esc(f.name)}</b><span class="${f.status === 'offline' ? '' : 'live'}">${f.status === 'online' ? 'Online' : f.status === 'playing' ? 'Playing' : sinceText(f.lastGame)}</span></span></button>${btn ? `${btn}</div>` : ''}`;
// Home, under the Now card: a friend request as one slim line, who else is on as one line, and the people you just
// played with (only those who aren't friends yet) as one card. Tables of friends playing are the Now card itself.
async function paintFriendStrip() {
  const box = $('#frStrip'); if (!box) return;
  if (!me || offline || (last && !last.mine)) { box.innerHTML = ''; return; }
  const seq = ++stripSeq; // Home can paint twice in a row: only the latest one draws
  const before = homeKind();
  const f = await loadFriends(); if (!f || view !== 'home' || homeTab !== 'play' || seq !== stripSeq) return;
  if (homeKind() !== before) paintNow(); // friends playing or all offline changes the Now card
  const k = homeKind(), shownTable = k === 'friends' ? friendTables(f.friends)[0] : null;
  const others = f.friends.filter((x) => x.status !== 'offline' && !(shownTable && x.table && x.table.code === shownTable.code));
  let html = '';
  if (f.incoming.length) { const x = f.incoming[0];
    html += `<div class="frslim" role="status">${avatarFor(x.key, x.name, { av: x.av, size: 'sm' })}<span class="t"><b>${esc(x.name)}</b> wants to be friends${f.incoming.length > 1 ? ` <span class="note">+${f.incoming.length - 1} more</span>` : ''}</span><button class="btn sm" data-fracc="${esc(x.key)}">Accept</button><button class="x" type="button" data-frno="${esc(x.key)}" aria-label="Not now">✕</button></div>`; }
  if (others.length && k !== 'nobody') { const x = others[0];
    html += `<button type="button" class="frline" id="frAll">${avatarFor(x.key, x.name, { av: x.av, size: 'sm', online: true })}<span class="t"><b>${esc(x.name)} is ${x.status === 'playing' ? 'playing' : 'online'}</b>${others.length > 1 ? `<span>and ${others.length - 1} more friend${others.length === 2 ? '' : 's'}</span>` : ''}</span><span class="lnk2">See all</span></button>`; }
  box.innerHTML = html;
  const pw = await send('playedWith', {}, true);
  if (!pw.ok || view !== 'home' || homeTab !== 'play' || seq !== stripSeq) return;
  for (const x of pw.list) noteAv(x.name, x.av);
  const fresh = pw.list.filter((x) => x.state === 'none' && x.last > Number(load('lc-pw-hide') || 0)).slice(0, 4);
  if (!fresh.length) return;
  const names = fresh.length === 1 ? esc(fresh[0].name) : fresh.length === 2 ? `${esc(fresh[0].name)} and ${esc(fresh[1].name)}` : `${esc(fresh[0].name)}, ${esc(fresh[1].name)} and ${fresh.length - 2} more`;
  box.insertAdjacentHTML('beforeend', `<section class="frpw" aria-labelledby="pwT"><div class="frhead"><span class="stack-av" aria-hidden="true">${fresh.slice(0, 3).map((x) => avatarFor(x.key, x.name, { av: x.av, size: 'sm' })).join('')}</span><span class="t"><b id="pwT">Add ${names}?</b><span>See when they’re playing and join in one tap.</span></span><button class="x" id="pwX" type="button" aria-label="Hide for now">✕</button></div>
    <div class="frpw-btns"><button class="btn" id="pwAll" data-keys="${esc(fresh.map((x) => x.key).join(','))}">${fresh.length === 1 ? 'Add friend' : fresh.length === 2 ? 'Add both' : `Add all ${fresh.length}`}</button>${fresh.length > 1 ? '<button class="btn" id="pwChoose">Choose</button>' : ''}</div>
    <div class="frpw-list" id="pwList" hidden>${fresh.map((x) => `<div class="frrow">${avatarFor(x.key, x.name, { av: x.av })}<span class="t"><b>${esc(x.name)}</b><span>${esc(daysAgoText(x.last))}</span></span>${playedBtn(x)}</div>`).join('')}</div></section>`);
}
const playedBtn = (x) => x.state === 'friends' ? '<span class="chip-ok">Friends ✓</span>' : x.state === 'requested' ? '<span class="chip-wait">Requested</span>' : x.state === 'incoming' ? `<button class="btn sm gold" data-fracc="${esc(x.key)}">Accept</button>` : `<button class="btn sm gold" data-fradd="${esc(x.key)}">Add friend</button>`;
// the Friends tab
async function paintFriendsTab() {
  const box = $('#homeFriends'), seq = ++tabSeq;
  if (!frData) box.innerHTML = `<h1 class="fr-h1">Friends</h1>${SK.rows(4, 60)}`;
  const f = await loadFriends(true); if (!f || view !== 'home' || homeTab !== 'friends' || seq !== tabSeq) return;
  const tables = friendTables(f.friends), online = f.friends.filter((x) => x.status === 'online'), off = f.friends.filter((x) => x.status === 'offline').sort((a, b) => b.lastGame - a.lastGame);
  const req = f.incoming.map((x) => `<div class="frrow">${avatarFor(x.key, x.name, { av: x.av })}<span class="t"><b>${esc(x.name)}</b><span>Wants to be friends</span></span><button class="btn sm" data-frno="${esc(x.key)}">Not now</button><button class="btn sm gold" data-fracc="${esc(x.key)}">Accept</button></div>`).join('');
  box.innerHTML = `<h1 class="fr-h1">Friends</h1>
    ${req ? `<section class="frsec"><p class="eyebrow">Requests</p>${req}</section>` : ''}
    ${tables.length ? `<section class="frsec"><p class="eyebrow">Playing now</p>${tables.map(tableCardHTML).join('')}</section>` : ''}
    ${online.length ? `<section class="frsec"><p class="eyebrow">Online</p>${online.map((x) => friendRow(x, `<button type="button" class="btn sm gold" data-frinv="${esc(x.key)}" aria-label="Invite ${esc(x.name)} to your table">Invite</button>`)).join('')}</section>` : ''}
    ${off.length ? `<section class="frsec"><p class="eyebrow">Offline · ${off.length}</p>${off.map((x) => friendRow(x)).join('')}</section>` : ''}
    ${!f.friends.length && !req ? `<section class="frempty"><b>No friends yet</b><p>After you play with someone, add them from Home. Friends see when each other are playing and join in one tap.</p></section>` : ''}
    <button class="btn block" id="frShare">${HI.wa}Bring someone new: share your link</button>`;
}
// someone's profile, or yours
async function openProfile(key) {
  const r = await send('profile', { key }, true);
  if (!r.ok) { toast(r.error || 'Couldn’t open that profile.'); return; }
  const p = r.profile; noteAv(p.name, p.av);
  const card = $('#frSheetCard');
  const stats = `<div class="kstats"><div><b>${p.wins}</b><span>Wins</span></div><div><b>${p.games}</b><span>Games</span></div><div><b>${p.level ? esc(p.level.name) : '–'}</b><span>Level</span></div></div>`;
  const where = p.status === 'playing' ? 'Playing now' : p.status === 'online' ? 'Online' : '';
  const actions = p.state === 'friends' ? `<button class="btn gold block" id="prInvite">Invite to my table</button>
      <div class="row2"><span class="chip-ok" style="justify-content:center">Friends ✓</span><button class="btn" id="prMute">${p.muted ? 'Unmute pings' : 'Mute pings'}</button></div>
      <div class="pr-quiet"><button class="linkbtn muted" id="prUnfriend">Unfriend</button><button class="linkbtn" id="prBlock" style="color:var(--bad)">Block</button></div>`
    : p.state === 'incoming' ? `<button class="btn gold block" data-fracc="${esc(p.key)}">Accept friend request</button>`
    : p.state === 'requested' ? '<span class="chip-wait" style="align-self:center">Requested</span>'
    : p.state === 'blocked' ? '<button class="btn block" id="prUnblock">Unblock</button>'
    : p.lastTogether ? `<button class="btn gold block" data-fradd="${esc(p.key)}">Add friend</button><div class="pr-quiet"><button class="linkbtn" id="prBlock" style="color:var(--bad)">Block</button></div>` : '';
  card.innerHTML = `<span class="grab" aria-hidden="true"></span><button class="iconbtn sheet-close" data-close="frSheet" aria-label="Close"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    <div class="pr-head">${avatarFor(p.key, p.name, { av: p.av, size: 'lg' })}<h2 id="frSheetT">${esc(p.name)}</h2><p class="note" style="margin:0">${where ? `<span class="live">${where}</span> · ` : ''}Playing since ${esc(new Date(p.since || Date.now()).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))}</p></div>
    ${stats}${p.lastTogether ? `<p class="note" style="text-align:center;margin:0">You last played together ${esc(daysAgoText(p.lastTogether))}.</p>` : ''}${actions}`;
  $('#frSheet').hidden = false;
  const on = (id, fn) => { const el = $('#' + id); if (el) el.onclick = fn; };
  // every button here waits on the server: it shows it's working at once, and says what went wrong right here
  const act = (id, verb, ev, data, done) => on(id, async () => {
    const b = $('#' + id), x = await withBusy(b, verb, () => send(ev, data, true));
    if (x.busy || x.net) return;
    if (!x.ok) { frErr(b, x.error || 'That didn’t work. Try again.'); return; }
    done(x);
  });
  act('prInvite', 'Pinging…', 'ping', { key: p.key }, () => { toast(`${p.name} has been pinged`); $('#frSheet').hidden = true; if (!(last && last.mine)) createTable('friends'); });
  act('prMute', p.muted ? 'Unmuting…' : 'Muting…', 'friendMute', { key: p.key, on: !p.muted }, () => { frData = null; openProfile(p.key); });
  act('prUnfriend', 'Removing…', 'friendRemove', { key: p.key }, () => { frData = null; $('#frSheet').hidden = true; toast(`${p.name} is no longer a friend`); rerenderFriends(); });
  act('prBlock', 'Blocking…', 'friendBlock', { key: p.key }, () => { frData = null; $('#frSheet').hidden = true; toast(`You blocked ${p.name}`); rerenderFriends(); });
  act('prUnblock', 'Unblocking…', 'friendBlock', { key: p.key, on: false }, () => { $('#frSheet').hidden = true; toast(`${p.name} is unblocked`); });
}
// a failed friends action says why next to the button that was tapped, not only in a toast
function frErr(btn, msg) {
  const box = btn && btn.isConnected && btn.closest('.frrow, .frt, .frpw, .sheet-card, .frsec');
  if (!box) { toast(msg); return; }
  box.querySelectorAll('.fr-err').forEach((x) => x.remove());
  const p = document.createElement('p'); p.className = 'err fr-err'; p.setAttribute('role', 'alert'); p.textContent = msg;
  (btn.closest('.frrow') || btn).insertAdjacentElement('afterend', p);
}
function rerenderFriends() { if (view !== 'home') return; if (homeTab === 'friends') paintFriendsTab(); else if (homeTab === 'play') paintFriendStrip(); else paintYou(); }
// a request answered with Accept: you're friends; ask for pings while it matters
function friendsNowSheet(x) {
  const pushOn = pushSupported() && Notification.permission === 'granted' && load('lc-push') === 'on';
  const card = $('#frSheetCard');
  card.innerHTML = `<span class="grab" aria-hidden="true"></span>
    <div class="pr-head"><span class="stack-av big" aria-hidden="true">${avatarFor(me.key, me.name, { size: 'md' })}${avatarFor(x.key, x.name, { av: x.av, size: 'md' })}</span><h2 id="frSheetT">You and ${esc(x.name)} are friends</h2></div>
    ${!pushOn && pushSupported() ? `<section class="frcard"><b>Get a ping when a friend opens a table?</b><p class="note" style="margin:0">On your phone’s lock screen, even when Last Card is closed. At most 3 a day from each friend.</p><button class="btn gold block" id="frPushOn">Turn on pings</button></section><button class="linkbtn muted" data-close="frSheet" style="align-self:center;min-height:44px">Not now</button>`
      : `<button class="btn gold block" data-close="frSheet">Done</button>`}`;
  $('#frSheet').hidden = false;
  const b = $('#frPushOn'); if (b) b.onclick = async () => { const ok = await withBusy(b, 'Turning on…', () => enablePush()); track('friend_pings_asked', { on: !!ok }); $('#frSheet').hidden = true; toast(ok ? 'Pings are on' : Notification.permission === 'denied' ? 'Alerts are blocked in your browser settings for this site.' : 'Couldn’t turn on pings.'); };
}
async function answerRequest(key, accept, btn) {
  $$(`[data-frsee="${key}"]`).forEach((b) => b.closest('.toast').remove());
  const r = await withBusy(btn, accept ? 'Accepting…' : 'Declining…', () => send('friendAnswer', { key, accept }, true));
  if (r.busy) return;
  if (!r.ok) { if (r.net) return; frErr(btn, r.error || 'That request has ended.'); frData = null; setTimeout(rerenderFriends, 1500); return; }
  if (btn && btn.closest('.sheet-card')) $('#frSheet').hidden = true;
  const x = (frData && frData.incoming.find((y) => y.key === key)) || { key, name: key };
  frData = null; rerenderFriends();
  if (accept) friendsNowSheet(x);
}
function requestSheet(x) {
  const card = $('#frSheetCard');
  card.innerHTML = `<span class="grab" aria-hidden="true"></span>
    <div class="pr-row">${avatarFor(x.key, x.name, { av: x.av, size: 'md' })}<div><h2 id="frSheetT" style="margin:0">${esc(x.name)} wants to be friends</h2><p class="note" style="margin:4px 0 0">You played together.</p></div></div>
    <p class="note" style="margin:0">Friends see when each other are playing, join in one tap, and get a ping when one opens a table.</p>
    <button class="btn gold block" id="rqYes">Accept</button><button class="btn block" id="rqNo">Not now</button>
    <p class="note" style="text-align:center;margin:0">“Not now” is quiet: ${esc(x.name)} isn’t told.</p>`;
  $('#frSheet').hidden = false;
  $('#rqYes').onclick = () => answerRequest(x.key, true, $('#rqYes'));
  $('#rqNo').onclick = () => answerRequest(x.key, false, $('#rqNo'));
}
// the avatar picker: at sign-up, and from your profile
function openAvatarPicker(at) {
  if (!me) return;
  store('lc-av-ask', '');
  let pick = avOfKey(me.key, me.name);
  const card = $('#frSheetCard');
  const paint = () => {
    card.innerHTML = `<span class="grab" aria-hidden="true"></span><button class="iconbtn sheet-close" data-close="frSheet" aria-label="Close"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
      <div><h2 id="frSheetT" style="margin:0 0 6px">${at === 'signup' ? 'Pick your look' : 'Change your avatar'}</h2><p class="note" style="margin:0">It shows on your seat, on Ranks and on your profile.${at === 'signup' ? ' Change it any time.' : ''}</p></div>
      <div class="pr-head">${avatarFor(me.key, me.name, { av: pick, size: 'lg' })}</div>
      <div class="avgrid" role="radiogroup" aria-label="Avatars">${AV_LIST.map((g) => `<button type="button" class="${g === pick ? 'sel' : ''}" role="radio" aria-checked="${g === pick}" aria-label="${g}" data-avpick="${g}">${avatarFor('', '', { av: g, size: 'md' })}</button>`).join('')}</div>
      <button class="btn gold block" id="avSave">${at === 'signup' ? `Continue as @${esc(me.name)}` : 'Save'}</button>`;
    card.querySelectorAll('[data-avpick]').forEach((b) => { b.onclick = () => { pick = b.dataset.avpick; paint(); }; });
    $('#avSave').onclick = async () => {
      const r = await withBusy($('#avSave'), 'Saving…', () => send('setProfile', { av: pick, at }, true));
      if (r.busy || r.net) return;
      if (!r.ok) { frErr($('#avSave'), r.error || 'Couldn’t save that. Try again.'); return; }
      me.av = r.av; noteAv(me.name, r.av); saveMe(); $('#frSheet').hidden = true;
      if (view === 'home') showHome(homeTab); else if (G) render();
    };
  };
  closeSheets(); paint(); $('#frSheet').hidden = false;
}
// the lobby: friends who were pinged when you opened your table
function pingedHTML(link) {
  if (!lastPinged || !G || lastPinged.code !== G.code || !lastPinged.list.length) return '';
  const seated = new Set(G.players.map((p) => p.name.toLowerCase()));
  const sent = lastPinged.list.filter((x) => x.how === 'app' || x.how === 'push').length;
  return `<section class="card-box frpinged" aria-labelledby="pgT"><div class="frhead"><span class="pg-ic">${FR_IC.bell}</span><span class="t"><b id="pgT">Pinged ${sent} friend${sent === 1 ? '' : 's'}</b><span class="note">Once for this table</span></span></div>
    ${lastPinged.list.map((x) => { const inT = seated.has(x.name.toLowerCase());
      return `<div class="frrow">${avatarFor(x.key, x.name, { av: x.av })}<span class="t"><b>${esc(x.name)}</b><span class="${inT ? 'live' : ''}">${inT ? 'At the table' : x.how === 'app' ? 'Pinged in the app' : x.how === 'push' ? 'Pinged on their phone' : x.how === 'limit' ? 'Pinged enough today' : 'Can’t get pings'}</span></span>${inT ? '<span class="chip-ok">In ✓</span>' : x.how === 'none' || x.how === 'limit' ? `<a class="btn sm" href="${waHref(shareText(nameOf(G.host), tagLink(link, 'whatsapp')))}" target="_blank" rel="noopener">WhatsApp</a>` : ''}</div>`; }).join('')}</section>`;
}
// clicks anywhere in the friends UI
document.addEventListener('click', async (e) => {
  const t = (sel) => e.target.closest(sel);
  let el;
  if ((el = t('[data-fradd]'))) {
    e.preventDefault(); e.stopPropagation();
    const r = await withBusy(el, 'Sending…', () => send('friendAsk', { key: el.dataset.fradd }, true));
    if (r.busy || r.net) return;
    if (!r.ok) { frErr(el, r.error || 'Couldn’t send that. Try again.'); return; }
    el.outerHTML = r.state === 'friends' ? '<span class="chip-ok">Friends ✓</span>' : '<span class="chip-wait">Requested</span>'; if (r.state === 'friends') frData = null; return;
  }
  if ((el = t('[data-fracc]'))) { e.preventDefault(); e.stopPropagation(); answerRequest(el.dataset.fracc, true, el); return; }
  if ((el = t('[data-frno]'))) { e.preventDefault(); e.stopPropagation(); answerRequest(el.dataset.frno, false, el); return; }
  if ((el = t('[data-frwatch],[data-frin],[data-frjoin]'))) {
    e.preventDefault(); e.stopPropagation();
    const code = el.dataset.frwatch || el.dataset.frin || el.dataset.frjoin, watch = !!el.dataset.frwatch;
    const r = await withBusy(el, watch ? 'Opening…' : 'Joining…', () => send('join', { code, via: 'friends', watch }, true));
    if (r.busy || r.net) return;
    if (r.ok) { if (el.dataset.frin) send('countMeIn', {}, true).catch(() => {}); enterGame(code); }
    else if (r.needEmail) emailGateOpen(r, async () => { const x = await send('join', { code, via: 'friends', watch }, true); if (x.ok) enterGame(code); });
    else if (r.waiting) toast(`Asked ${r.host} to let you in`);
    else frErr(el, r.error || 'Couldn’t join. Try again.');
    return;
  }
  if ((el = t('[data-frinv]'))) {
    e.preventDefault(); e.stopPropagation();
    const r = await withBusy(el, 'Pinging…', () => send('ping', { key: el.dataset.frinv }, true));
    if (r.busy || r.net) return;
    if (!r.ok) { frErr(el, r.error || 'Couldn’t ping. Try again.'); return; }
    el.outerHTML = '<span class="chip-ok">Pinged ✓</span>'; if (!(last && last.mine)) createTable('friends'); return;
  }
  if ((el = t('[data-frprof]'))) { e.preventDefault(); openProfile(el.dataset.frprof); return; }
  if ((el = t('[data-frsee]'))) { const x = frAsks.get(el.dataset.frsee); el.closest('.toast').remove(); if (x) requestSheet(x); return; }
  if ((el = t('[data-ftjoin]'))) { el.closest('.toast').remove(); send('pingOpened', { from: 'app' }); openTable(el.dataset.ftjoin, 'ping'); return; }
  if ((el = t('#frOpen'))) { createTable('friends', el); return; }
  if ((el = t('#pwAll'))) {
    const keys = el.dataset.keys.split(',');
    const rs = await withBusy(el, 'Sending…', () => Promise.all(keys.map((k) => send('friendAsk', { key: k }, true))));
    if (!Array.isArray(rs)) return;
    const bad = rs.find((r) => !r.ok);
    if (bad) { frErr(el, bad.error || 'Couldn’t send all of them. Try again.'); return; }
    el.closest('.frpw').outerHTML = `<p class="note frsent" role="status">Sent. You’ll see them under Friends once they accept.</p>`; frData = null; return;
  }
  if ((el = t('#pwChoose'))) { const l = $('#pwList'); l.hidden = !l.hidden; el.textContent = l.hidden ? 'Choose' : 'Hide'; return; }
  if (t('#frReqHome')) { const f = await loadFriends(); if (f && f.incoming[0]) requestSheet(f.incoming[0]); return; }
  if (t('#frShare')) { openInviteSheet('friends'); return; }
  if (t('#pwX')) { store('lc-pw-hide', String(Date.now())); const x = $('.frpw'); if (x) x.remove(); return; }
  if ((el = t('#frAll'))) { e.preventDefault(); showHome('friends'); }
});
const frAsks = new Map(); // requests that arrived while the app was open, for their toast's See button
socket.on('friendRequest', (x) => { if (!x) return; noteAv(x.name, x.av); frData = null; frAsks.set(x.key, x); const d = $('#frDot'); if (d) d.hidden = false; Snd.play('chat'); toast('', 'admalert', `${esc(x.name)} wants to be friends.<button class="tbtn" data-frsee="${esc(x.key)}">See</button>`); rerenderFriends(); });
socket.on('friendAccepted', (x) => { if (!x) return; noteAv(x.name, x.av); frData = null; toast(`${x.name} accepted: you’re friends`, 'win'); rerenderFriends(); });
socket.on('friendTable', (x) => {
  if (!x || !x.code || x.code === curCode) return;
  noteAv(x.name, x.av); Snd.play('chat'); buzz();
  toast('', 'admalert', `${esc(x.name)} opened a table.<button class="tbtn" data-ftjoin="${esc(x.code)}">Join</button>`);
  if (view === 'home') rerenderFriends();
});
if (/[?&]src=fping\b/.test(location.search)) { const once = () => { send('pingOpened', { from: 'push' }); if (socket.off) socket.off('connect', once); }; if (socket.connected) once(); else socket.on('connect', once); }
// paint Home from what this phone already knows, before the server answers (waking it can take a second or more)
if (!hashCode() && !pathSlug() && !location.hash && view === 'home' && !ready) {
  try { const c = JSON.parse(load('lc-last-c') || 'null'); if (c && me && c.key === me.key && Date.now() - c.at < 10 * 60000) last = c.last; } catch (e) {}
  try { const m = JSON.parse(load('lc-stats-c') || 'null'); if (m && me && m.key === me.key) myStats = { wins: m.wins, played: m.played, rank: m.rank, at: 0 }; } catch (e) {}
  try { showHome(); } catch (e) { setTimeout(() => { throw e; }); }
}
})();
