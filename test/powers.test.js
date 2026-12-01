// Powers from card backs: Swap, Wild, Shield; one use per round (two with Double), only on your turn,
// shown in the log, off when the host turns them off.
const E = require('../public/engine.js');
const assert = (c, m) => { if (!c) throw new Error(m); };
function game(powers, settings) {
  const s = { status: 'lobby', settings: Object.assign({ stack: true, drawUntil: false }, settings || {}), v: 0, wins: {}, round: 0, order: [], hands: {}, deck: [], discard: [], log: [] };
  E.dealRound(s, ['a', 'b', 'c'], powers);
  s.turn = 0; // a goes first
  return s;
}
// swap: trade a card, turn carries on, once only
let s = game({ a: { have: ['swap'], left: 1 } });
const before = s.hands.a.slice(), deckN = s.deck.length;
assert(E.canPower(s, 'a', 'swap') && !E.canPower(s, 'a', 'wild'), 'a has swap only');
assert(!E.applyPower(s, 'b', 'swap', 0), 'b has no power');
assert(E.applyPower(s, 'a', 'swap', 2), 'swap works');
assert(s.hands.a.length === 7 && s.deck.length === deckN && s.order[s.turn] === 'a', 'same hand size, still a’s turn');
assert(s.hands.a.indexOf(before[2]) < 0 || before.filter((x) => x === before[2]).length > 1 || s.hands.a[6] === before[2], 'swapped card went back');
assert(s.fresh && s.fresh.uid === 'a' && s.fresh.kind === 'swap' && s.hands.a[6] === s.fresh.card, 'new card is last, marked fresh');
assert(s.log.slice(-1)[0].kind === 'power' && /used Swap/.test(s.log.slice(-1)[0].msg), 'everyone sees it');
assert(!E.applyPower(s, 'a', 'swap', 0), 'once per round');
assert(s.powers.a.left === 0 && s.powers.a.used[0] === 'swap', 'used up');
// not on someone else's turn, not after drawing
s = game({ a: { have: ['swap', 'wild'], left: 1 }, b: { have: ['swap'], left: 1 } });
assert(!E.applyPower(s, 'b', 'swap', 0), 'not your turn');
s.drew = true; assert(!E.applyPower(s, 'a', 'wild'), 'not after drawing'); s.drew = false;
// wild: a Wild in your hand
assert(E.applyPower(s, 'a', 'wild') && s.hands.a.length === 8 && s.hands.a[7] === 'wW', 'wild added');
assert(!E.applyPower(s, 'a', 'swap', 0), 'one power per round, even with two unlocked');
// double: two uses
s = game({ a: { have: ['swap', 'wild'], left: 2 } });
assert(E.applyPower(s, 'a', 'swap', 0) && E.applyPower(s, 'a', 'wild'), 'Double: two powers');
// shield: only when cards are stacked on you; the stack ends and you play as normal
s = game({ a: { have: ['swap', 'shield'], left: 1 } });
assert(!E.applyPower(s, 'a', 'shield'), 'no stack, no shield');
s.pending = 4; s.discard.push('rD'); s.color = 'r';
assert(!E.applyPower(s, 'a', 'swap', 0), 'no swap while cards are stacked on you');
assert(E.applyPower(s, 'a', 'shield') && s.pending === 0 && s.order[s.turn] === 'a', 'shield blocks, turn carries on');
assert(/blocked \+4/.test(s.log.slice(-1)[0].msg), 'log says what was blocked');
// fresh mark clears on the next move
s = game({ a: { have: ['swap'], left: 1 } }); E.applyPower(s, 'a', 'swap', 0); E.applyDraw(s, 'a');
assert(!s.fresh || s.fresh === null, 'fresh clears after the next move');
// house rule off
s = game({ a: { have: ['swap'], left: 1 } }, { powers: false });
assert(!E.applyPower(s, 'a', 'swap', 0), 'powers off');
// a new round resets the uses
s = game({ a: { have: ['swap'], left: 1 } }); E.applyPower(s, 'a', 'swap', 0);
s.status = 'over'; E.dealRound(s, ['a', 'b', 'c'], { a: { have: ['swap'], left: 1 } });
assert(s.powers.a.left === 1 && !s.powers.a.used.length, 'fresh each round');
// regression: two players, Reverse without calling Last card (you go again), then Wild: two cards, so nothing to catch
s = { status: 'lobby', settings: { stack: true, powers: true }, v: 0, wins: {}, round: 0, order: [], hands: {}, deck: [], discard: [], log: [] };
E.dealRound(s, ['a', 'b'], { a: { have: ['wild'], left: 1 } });
s.turn = 0; s.hands.a = ['rR', 'y5']; s.discard = ['r3']; s.color = 'r';
assert(E.applyPlay(s, 'a', 0, null, false) && s.unsafe === 'a' && s.order[s.turn] === 'a', 'went again without calling');
assert(E.applyPower(s, 'a', 'wild') && s.unsafe === null && !E.applyCatch(s, 'b', 'a', s.unsafeV), 'not catchable with two cards');
// regression: a refused tap after Swap keeps the "Swapped in" card marked
s = game({ a: { have: ['swap'], left: 1 } });
E.applyPower(s, 'a', 'swap', 0); const fr = s.fresh;
const bad = s.hands.a.findIndex((c) => !E.canPlay(c, s));
if (bad >= 0) assert(!E.applyPlay(s, 'a', bad, 'r', false) && s.fresh === fr, 'refused play keeps the swapped-in card marked');
// regression: catching nobody is refused, not a crash
assert(!E.applyCatch(s, 'b', null, s.unsafeV) && !E.applyCatch(s, 'a', 'a', s.unsafeV), 'catch with no target refused');
console.log('powers: swap, wild, shield, double, once per round, your turn only, logged, house rule, reset each round, no catch after Wild, refused taps keep Swapped in, catch needs a target: ok');
