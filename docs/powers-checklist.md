# Powers and unlocking: what should happen

The spec the tests check against. Taken from the design boards (Powers page, Q1 to Q11) and the code.
"Player" is the person using the power, "others" are the rest of the table, and "watcher" is someone at the table who isn't dealt in.

## Who has what

| Friends brought (each counts after their first finished game) | Level | Card back | Powers at the deal | Uses per round |
|---|---|---|---|---|
| 0 | none | Classic | none | 0 |
| 1 | Dealer | Midnight | Swap | 1 |
| 3 | Table Boss | Sunset | Swap, Shield | 1 |
| 10 | Legend | Gold | Swap, Shield, Wild | 1 |
| 50 | Hall of Fame | Holo | Swap, Shield, Wild + Double | 2 |

- A brought friend counts once, after their first finished game, whether or not they have an email (changed Dec 14 2026: play-first friends rarely add one, so almost nobody was counted).
- Who brought them comes from the server's own record of the link their phone opened (table link, personal link even when the table is closed), then the page's link details. A friend made on the inviter's own phone doesn't count.
- Inviter with no confirmed email: friends still count, but no level, no powers, Classic back until they confirm one.
- Ranks → Inviters lists everyone with at least one counted friend.
- Powers are handed out when the cards are dealt. A level reached mid-round arrives at the next deal.
- Computer players with a Dealer badge have Swap and use it now and then.

## Each power

| Situation | Swap | Shield | Wild |
|---|---|---|---|
| My turn, nothing stacked, haven't drawn | ✅ usable | ❌ hidden | ✅ usable |
| My turn, cards stacked on me | ❌ | ✅ big "Shield · take none" button | ❌ |
| My turn, already drew a card | ❌ | ❌ | ❌ |
| Not my turn | ❌ | ❌ | ❌ |
| Powers switched off (house rule) | ❌ | ❌ | ❌ |
| Already used my uses this round | "Used" chip | ❌ | "Used" chip |
| Deck and pile both empty | refused, the use isn't spent | n/a | ✅ |
| Practice | from my level | from my level | from my level |

**After using it:**
- **Swap:** I tap a card (or Cancel). It goes back into the deck at a random spot and I get the top card, first in my hand, marked "Swapped in". Hand size is unchanged. Then I play or draw as normal.
- **Shield:** the stacked cards are gone (I take none). Then I play or draw as normal. The turn bar says "Blocked!".
- **Wild:** a Wild card is added to my hand, first, marked "From your power". If I'd skipped calling Last card, I'm no longer catchable (I hold 2 cards again).
- **Double (Hall of Fame):** two uses a round. Any two of my powers, the same one twice, or both on one turn.

**What everyone sees:**
- **Player:** the chip turns into "Used" when no uses are left. A refused tap (a card that doesn't match) keeps the "Swapped in" card marked.
- **Others and the watcher:** the player's seat glows violet and shows "⚡ Swap" (or Shield, Wild) until the next move. The move list says "used Swap". A small bolt stays on their seat for the rest of the round. Nobody else sees which card was swapped.
- **Double tap:** the second tap does nothing, so one tap never spends two uses.

## Unlocking

| When the friend is counted | What the inviter sees |
|---|---|
| Inviter at Home or between rounds | Unlock sheet now: badge, new back, new power, "Use Midnight", "Try Swap in practice" |
| Inviter mid-round | Nothing during the round; the unlock sheet right after it ends |
| Another sheet is open | The unlock sheet once that sheet closes |
| Two friends counted together | Two sheets, one after the other, never lost |
| Inviter has no confirmed email | The sheet says "Confirm your email to collect it" |
| Inviter's app is closed | A push alert; the Home card and You tab show the new level next open |
| Friend finished a game without an email | Counted then; adding an email later doesn't count them again |
| Friend added an email before their first game | Counted when that first game finishes |

## Invited sign-up (required email)

1. The invite link shows a username box, an email box and "Join Amy's table".
2. A code is emailed first. No account and no seat until the code is right.
3. The code step offers "Send a new code" (after 30 s), "Wrong email? Change it", and a spam and typo hint after 45 s.
4. A reload during the code step comes back to the code step, with the invite still there.
5. Once the code is right, the player sits straight down at the table they were invited to.
6. Accounts made before this, with an email still unconfirmed, confirm a code before their next game (open table, join or Play now). Then whatever they tapped carries on.
