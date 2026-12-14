# Friends

Decided Dec 14 2026. Design: "Friends · Dec" page on the Last Card — frictionless flow canvas. Evidence and plan: the project doc `friends-feature-plan-2026-12-14.md`.

Friends let people who already play together find each other's tables without re-sharing a link. The link stays for bringing someone new.

## Becoming friends
- You can only ask people you **finished a round with**. That list only ever holds signed-in people, so a computer player can never be asked, listed or pinged.
- The other person accepts. "Not now" is quiet: the asker still sees "Requested". A request ends after 14 days.
- If two people ask each other, they become friends at once.
- At most 200 friends.
- Seats never have an Add friend button. Home shows "People you played with" (real players only), so nothing gives computer players away.

## Where friends are
- **Playing:** seated or watching at a table. Shown grouped by table, with **Watch** and **Count me in** (or **Join** when the table isn't mid-round).
- **Online:** app open, not at a table. Shown with **Invite**, which uses the existing Ping.
- **Offline:** shown with when they last played.
- "Show when I'm online" (on your profile, on by default) off: friends see you as offline and can't join you from Friends.

## Watch and Count me in
- **Watch** joins as a watch-only seat, which isn't dealt in.
- **Count me in** (from the list, or the Watching panel) clears that, and you're dealt in from the next round.

## Table pings
When you open your own table, each friend is pinged once:
- an in-app note if they're online
- a phone alert if they have pings on and an alert subscription
- nothing for the rest, who get a WhatsApp button in your lobby

Limits:
- At most 3 table pings a day from the same friend.
- Friends who muted you, or switched "Pings from friends" off, aren't pinged.

Accepting a friend asks once whether to turn on pings. Dec 14: 1 of 35 players had alerts on.

## Unfriend, block, freed names
- Unfriend is quiet and works both ways.
- Block also unfriends, stops requests and pings, and hides each other's profile and "People you played with" entry.
- A play-first name freed after a week leaves everyone's lists. Whoever takes the name next starts with no friends.

## Avatars
- There are 12, drawn for Last Card (card suits and simple shapes). There are no photo uploads, so there's nothing to moderate.
- You pick one after sign-up and can change it from You.
- Anyone without a chosen avatar, computer players included, gets one from their name, so they all look the same kind of way.

## Events
`friends_viewed`, `friend_request_sent` (`mutual`), `friend_request_answered` (`accepted`), `friend_removed`, `player_blocked`, `friend_muted`, `profile_viewed`, `avatar_set` (`at`), `online_visibility_set`, `friend_pings_set`, `friend_pings_asked`, `friends_pinged` (`friends`, `online`, `push`, `none`), `friend_ping_opened` (`from`), `count_me_in`, `table_joined` with `via: friends | ping`.

## Tests
- `test/friends.test.js`: server
- `test/friends-ui.test.js`: browser. Run it with `SHOTS=<dir>` to save screenshots.
