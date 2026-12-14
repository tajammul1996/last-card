# Email gate: one code before your next game

Decided Dec 14 2026. Design: "Email gate · Dec" page on the Last Card — frictionless flow canvas.

## Rule

A signed-in player **without a confirmed email** who has **finished at least 1 game** adds and confirms an email before starting their next game. That covers play-first names and older PIN accounts. Once the code is right, whatever they tapped carries on by itself. Their name, wins and friend credit stay.

Skipped for: admins, test players, and when `EMAIL_GATE=0` (the off switch) or email isn't switched on.

## Where it shows

| Way in | Gate? |
|---|---|
| Play now | Yes (`entry: play_now`) |
| Open your own table (unless you're still seated at it) | Yes (`own_table`) |
| A new seat at someone's table (link, code, after being let in) | Yes, before sitting down (`join`) |
| Next round at the same table | No: a table never waits on one inbox. The round-over email box says it's needed next time. |
| Back to your own seat (reload, rejoin) | No |
| Watching | No |
| Practice | No: nothing to keep, and the gate offers "Practice instead" |

## The sheet

The "Keep your name" sheet in gate mode:
- Title: "Add your email to keep playing" ("Keep Ravi safe to keep playing" for PIN accounts).
- Wins, games and rank.
- No "Not now": the links are **Back to Home** (or **Not now** on an invite page) and **Practice instead**.
- Code step: "Send a new code" after 30 s, a spam and address hint after 45 s, and "Your game starts as soon as the code is in."
- An email that's already on another name says whose, offers "Sign in as @that-name", and says this name's wins don't move.

## Events

- `email_gate_shown` (server): `entry`, `kind` (`name` | `pin`), `games`
- `email_code_sent` / `email_added` (existing)
- `email_gate_passed` (server): `entry`, `kind`, `seconds`
- `email_gate_left` (page): `how` (`home` | `practice` | `closed` | `other_name`), `entry`, `kind`

Baseline (Dec 14): of 9 one-game names without an email made in the last 30 days, 3 came back on another day. Since Dec 10, 0 of 9 play-first names had added an email from the round-over box.

Tests: `test/email-gate.test.js`.
