// Fuzz the rules: thousands of random rounds with every power, random moves (legal and not), and checks after every move.
// Invariants: every card is somewhere exactly once (108 + Wilds made by the Wild power), turns and counters stay valid,
// a refused move changes nothing, a power is only used on your own turn and never more than you have.
const E = require('../public/engine.js');
const assert = (c, m) => { if (!c) throw new Error(m); };
const N = Number(process.env.FUZZ_ROUNDS || 3000);
let seed = Number(process.env.FUZZ_SEED || Date.now() % 1e9);
const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const pick = (a) => a[Math.floor(rand() * a.length)];
Math.random = rand; // the engine shuffles with Math.random: make runs repeatable from the seed
const startSeed = seed;
const BASE = (() => { const n = {}; for (const c of E.buildDeck()) n[c] = (n[c] || 0) + 1; return n; })();
const LV = [null, ['swap'], ['swap', 'shield'], ['swap', 'shield', 'wild']];

function count(s) {
  const n = {};
  for (const c of [...s.deck, ...s.discard, ...Object.values(s.hands).flat()]) n[c] = (n[c] || 0) + 1;
  return n;
}
function check(s, made, where) {
  const n = count(s);
  for (const c of new Set([...Object.keys(BASE), ...Object.keys(n)])) {
    const want = (BASE[c] || 0) + (c === 'wW' ? made : 0);
    assert((n[c] || 0) === want, `${where}: card ${c} x${n[c] || 0}, expected ${want}`);
  }
  if (s.status === 'playing') {
    assert(s.turn >= 0 && s.turn < s.order.length, where + ': turn out of range');
    assert(s.dir === 1 || s.dir === -1, where + ': direction');
    assert(s.pending >= 0 && s.pending % 2 === 0, where + ': pending ' + s.pending);
    assert(s.color in E.COLORS, where + ': colour ' + s.color);
    for (const u of s.order) assert(s.hands[u].length > 0, where + ': a player with no cards while playing');
    if (s.unsafe) assert(s.order.includes(s.unsafe), where + ': unsafe player not at the table');
  }
  for (const [u, p] of Object.entries(s.powers || {})) {
    assert(p.left >= 0, where + ': power left < 0 for ' + u);
    assert(p.used.length + p.left === p.start, where + ': used + left != start for ' + u);
    for (const k of p.used) assert(p.have.includes(k), where + ': used a power they don’t have');
  }
}
const snap = (s) => JSON.stringify(s);
let rounds = 0, moves = 0, powersUsed = { swap: 0, shield: 0, wild: 0 }, refused = 0, wins = 0;
const t0 = Date.now();
try {
  for (; rounds < N; rounds++) {
    const n = 2 + Math.floor(rand() * 5), ids = Array.from({ length: n }, (_, i) => 'p' + i);
    const s = { code: 'FUZZ', host: 'p0', status: 'lobby', settings: { stack: rand() < 0.7, drawUntil: rand() < 0.3, powers: rand() < 0.85 }, v: 0, wins: {}, round: 0, order: [], hands: {}, deck: [], discard: [], log: [] };
    const powers = {};
    for (const u of ids) { const lv = pick(LV), dbl = lv && rand() < 0.25; if (lv) powers[u] = { have: lv, left: dbl ? 2 : 1 }; }
    E.dealRound(s, ids, powers);
    for (const [u, p] of Object.entries(s.powers)) p.start = p.left;
    let made = 0;
    check(s, made, `round ${rounds} deal`);
    for (let k = 0; k < 2000 && s.status === 'playing'; k++) {
      moves++;
      const cur = s.order[s.turn], who = rand() < 0.85 ? cur : pick(s.order); // sometimes someone tries out of turn
      const h = s.hands[who], before = snap(s), handN = h.length;
      const r = rand();
      let ok, kind = null;
      if (r < 0.12) {
        kind = pick(['swap', 'shield', 'wild']);
        const leftBefore = s.powers[who] ? s.powers[who].left : 0;
        ok = E.applyPower(s, who, kind, Math.floor(rand() * (h.length + 1)) - (rand() < 0.1 ? 3 : 0));
        if (ok) {
          powersUsed[kind]++;
          assert(who === cur, 'power used out of turn');
          assert(s.settings.powers !== false, 'power used with powers off');
          assert(s.powers[who].left === leftBefore - 1, 'left not decremented');
          if (kind === 'wild') { made++; assert(h.length === handN + 1 && h[h.length - 1] === 'wW', 'wild not added'); }
          if (kind === 'swap') assert(h.length === handN && s.fresh && s.fresh.uid === who, 'swap changed hand size');
          if (kind === 'shield') assert(s.pending === 0, 'shield left cards pending');
        }
      } else if (r < 0.2) ok = E.applyCatch(s, who, s.unsafe, s.unsafeV);
      else if (r < 0.24) ok = E.applyLateCall(s, who, s.unsafeV);
      else if (r < 0.27) ok = E.applyPass(s, who);
      else if (r < 0.29 && s.order.length > 2) { ok = E.applySkipIdle(s, cur); }
      else {
        const playable = h.map((c, i) => i).filter((i) => (!s.drew || i === h.length - 1) && E.canPlay(h[i], s));
        if (playable.length && rand() < 0.9) { const i = pick(playable); ok = E.applyPlay(s, who, i, pick(['r', 'y', 'g', 'b']), rand() < 0.5); }
        else if (rand() < 0.5) ok = E.applyPlay(s, who, Math.floor(rand() * h.length), pick(['r', 'y', 'g', 'b', 'x']), true); // likely illegal
        else ok = E.applyDraw(s, who);
      }
      if (!ok && snap(s) !== before && process.env.FUZZ_STACK) { const b = JSON.parse(before); console.error('changed:', Object.keys(s).filter((k) => JSON.stringify(s[k]) !== JSON.stringify(b[k])).map((k) => k + ' ' + JSON.stringify(b[k]) + ' -> ' + JSON.stringify(s[k])).join(' | ').slice(0, 300), 'r=', r.toFixed(2)); }
      if (!ok) { refused++; assert(snap(s) === before, `refused move changed the state (round ${rounds}, move ${k}, ${kind || 'move'})`); continue; }
      s.v++;
      check(s, made, `round ${rounds} move ${k}${kind ? ' ' + kind : ''}`);
      if (s.unsafe) assert(s.hands[s.unsafe].length === 1, `catchable with ${s.hands[s.unsafe].length} cards (round ${rounds}, move ${k}${kind ? ' ' + kind : ''})`);
      if (s.status === 'over') { wins++; assert(s.hands[s.winner].length === 0 || s.order.length === 1, 'winner still has cards'); }
    }
  }
} catch (e) {
  console.error(`fuzz FAILED (FUZZ_SEED=${startSeed}): ${e.message}`); if (process.env.FUZZ_STACK) console.error(e.stack);
  process.exit(1);
}
console.log(`fuzz: ${rounds} rounds, ${moves} moves, ${wins} won, ${refused} refused moves left the state alone, powers used ${JSON.stringify(powersUsed)}, every card accounted for after every move (seed ${startSeed}, ${Date.now() - t0} ms): ok`);
