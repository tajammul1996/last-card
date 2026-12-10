/* Computer players for Play now. They look and play like people: a fixed username, colour and style each,
   a human pace (never the same speed twice), skill matched to the people at the table, and the odd slip. */
const E = require('./public/engine.js');

const NAMES = ['priya_s', 'arjun07', 'kabir.k', 'sana', 'rohit_m', 'neha22', 'aman', 'ishaan_v', 'meera', 'vikram99', 'tanvi', 'rahul.k', 'ananya_r', 'dev',
  'zoya', 'karthik_s', 'pooja.m', 'nikhil', 'simran_k', 'aditya21', 'riya', 'harsh_v', 'fatima', 'yash', 'kavya.n', 'sid', 'nandini', 'arnav_p', 'diya', 'omkar',
  'sneha_j', 'farhan', 'isha', 'varun.g', 'aarav', 'tara_m', 'kunal', 'mehak', 'abhi_k', 'shruti', 'raj', 'ayaan', 'lavanya', 'manav_s', 'anjali', 'gaurav',
  'nisha.r', 'rehan', 'saanvi', 'tushar', 'divya_k', 'imran', 'krish', 'preeti', 'sameer', 'jiya', 'akash.d', 'ritika', 'hamza', 'chetan'];
const STYLES = ['steady', 'steady', 'stacker', 'hoarder', 'fast', 'slow'];
// a stable profile per name, so the same "regular" always plays the same way
const hash = (s) => { let h = 2166136261; for (const ch of s) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0; return h; };
const POOL = NAMES.map((name) => { const h = hash(name); return { name, style: STYLES[h % STYLES.length], lvl: h % 7 === 0 ? 'dealer' : null }; });
const NAME_SET = new Set(NAMES);

const rnd = (a, b) => a + Math.random() * (b - a);
// a bell-ish curve between a and b: most values near the middle, a few near the ends
const human = (a, b) => a + ((Math.random() + Math.random() + Math.random()) / 3) * (b - a);

/** Pick n profiles not in `taken` (names at the table) and not in `avoid` (whom these people just played). */
function pick(n, taken, avoid) {
  const free = POOL.filter((p) => !taken.has(p.name.toLowerCase()) && !(avoid && avoid.has(p.name)));
  const from = free.length >= n ? free : POOL.filter((p) => !taken.has(p.name.toLowerCase()));
  const out = [];
  while (out.length < n && from.length) out.push(from.splice(Math.floor(Math.random() * from.length), 1)[0]);
  return out.map((p) => ({ ...p, stay: 2 + Math.floor(Math.random() * 4), rounds: 0 }));
}

/** Skill 0..1 from the win rates of the people at the table (their last 10 games). */
function skillFor(forms) {
  const rates = forms.filter((f) => f && f.length >= 3).map((f) => [...f].filter((x) => x === 'W').length / f.length);
  if (!rates.length) return 0.2; // brand new (fewer than 3 games): gentle, so a first game is about an even share (simulated: 24% vs 17% at 0.45)
  const r = rates.reduce((a, b) => a + b, 0) / rates.length;
  return r > 0.6 ? 0.85 : r < 0.3 ? 0.2 : 0.5;
}

/** What a computer player does now: { type: 'play', i, color, call } | { type: 'draw' } | { type: 'pass' } | { type: 'power', kind, i } */
function choose(s, id, bot, skill) {
  const h = s.hands[id] || [];
  const idx = h.map((c, i) => i).filter((i) => (!s.drew || i === h.length - 1) && E.canPlay(h[i], s));
  const v = (i) => E.cv(h[i]), wild = (i) => E.cc(h[i]) === 'w';
  if (s.pending > 0) {
    // cards stacked on us: stack back (sharper players nearly always do), or Shield, or take them
    const p = s.powers && s.powers[id];
    if (p && p.left > 0 && p.have.includes('shield') && Math.random() < 0.6) return { type: 'power', kind: 'shield' };
    if (idx.length && Math.random() < 0.5 + skill * 0.45) return play(s, id, bot, skill, idx[0]);
    return { type: 'draw' };
  }
  if (!idx.length) {
    const p = s.powers && s.powers[id];
    if (!s.drew && p && p.left > 0 && p.have.includes('swap') && Math.random() < 0.45) {
      // swap the card least likely to be useful: highest number that isn't the table colour
      let worst = 0, ws = -1;
      h.forEach((c, i) => { const sc = (E.cc(c) === s.color ? 0 : 5) + (/\d/.test(E.cv(c)) ? Number(E.cv(c)) : 0); if (sc > ws) { ws = sc; worst = i; } });
      return { type: 'power', kind: 'swap', i: worst };
    }
    return s.drew ? { type: 'pass' } : { type: 'draw' };
  }
  if (skill < 0.35) return play(s, id, bot, skill, idx[Math.floor(Math.random() * idx.length)]);
  const next = E.nextUid(s), nextLeft = (s.hands[next] || []).length, sharp = skill > 0.7;
  const score = (i) => {
    let sc = 0;
    if (wild(i)) sc -= h.length > 3 ? (bot.style === 'hoarder' ? 45 : 30) : 5;
    if ('SRD'.includes(v(i))) sc += sharp && nextLeft <= 2 ? 40 : 8;
    if (v(i) === 'F') sc += sharp && nextLeft <= 2 ? 45 : 0;
    if (bot.style === 'stacker' && 'DF'.includes(v(i))) sc += 15;
    if (/\d/.test(v(i))) sc += Number(v(i));
    if (E.cc(h[i]) === s.color) sc += 3;
    return sc + Math.random() * (sharp ? 1 : 6);
  };
  return play(s, id, bot, skill, idx.sort((a, b) => score(b) - score(a))[0]);
}
function play(s, id, bot, skill, i) {
  const h = s.hands[id];
  let color;
  if (E.cc(h[i]) === 'w') {
    const n = { r: 0, y: 0, g: 0, b: 0 };
    h.forEach((c, k) => { if (k !== i && n[E.cc(c)] !== undefined) n[E.cc(c)]++; });
    color = skill < 0.35 && Math.random() < 0.5 ? 'rygb'[Math.floor(Math.random() * 4)] : Object.keys(n).sort((a, b) => n[b] - n[a])[0];
  }
  // people forget to say Last card now and then; sharper players forget less, fast ones more
  const forget = (skill > 0.7 ? 0.04 : skill < 0.35 ? 0.2 : 0.1) + (bot.style === 'fast' ? 0.08 : 0);
  return { type: 'play', i, color, call: h.length === 2 && Math.random() > forget };
}

/** How long to "think" before a move, in ms. */
function delay(s, id, bot, move) {
  const h = s.hands[id] || [];
  const playable = h.filter((c, i) => (!s.drew || i === h.length - 1) && E.canPlay(c, s)).length;
  let ms;
  if (move.type === 'pass' || (s.drew && move.type === 'play')) ms = human(800, 2000);
  else if (move.type === 'draw' && !s.pending) ms = human(1000, 2200);
  else if (playable <= 1 && move.type === 'play' && E.cc(h[move.i]) !== 'w') ms = human(1000, 2200);
  else if (s.pending > 0 || move.type === 'power' || (move.type === 'play' && E.cc(h[move.i]) === 'w')) ms = human(3000, 7000);
  else ms = human(1500, 4000);
  if (Math.random() < 1 / 12) ms = rnd(7000, 10000); // looked away for a moment
  if (s.turnAt && (s.log || []).length <= 1) ms += rnd(1000, 2000); // first move of the round
  ms *= bot.style === 'fast' ? 0.7 : bot.style === 'slow' ? 1.3 : 1;
  return Math.round(Math.min(ms, 12000));
}

module.exports = { POOL, NAME_SET, pick, skillFor, choose, delay, rnd, human };
