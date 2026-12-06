# PostHog growth dashboards

Five dashboards in project 771457, tagged `growth`, created on Dec 6, 2026: **Growth · Acquisition**, **Growth · Activation**, **Growth · Engagement**, **Growth · Retention** and **Growth · Referral**. To rebuild one by hand, make each insight below in PostHog → Product analytics → New insight. Filters are HogQL filters ("SQL expression" in the filter menu). "Unique users" is the math `dau`.

Events marked *new* start arriving once the Dec 6 release is deployed; until then those insights are empty.

## Growth · Acquisition

| Insight | Type | Series (math) | Filter | Breakdown | Range |
| --- | --- | --- | --- | --- | --- |
| Unique visitors per day | Trends, line | `$pageview` (unique users); `landing_page_viewed` *new* (unique users) | | | 30 days, daily |
| Visitors by UTM source | Trends, bar value | `landing_page_viewed` (unique users) | | `landing_utm_source` | 30 days |
| Visitors by UTM campaign | Trends, bar value | `landing_page_viewed` (unique users) | | `landing_utm_campaign` | 30 days |
| Visitors by referring site | Trends, bar value | `landing_page_viewed` (unique users) | | `referrer_domain` | 30 days |
| Landing page: home, table link or personal link | Trends, bar value | `landing_page_viewed` (unique users) | | `path_type` | 30 days |
| New vs returning devices | Trends, line | `landing_page_viewed` (unique users) | | `new_device` | 30 days, weekly |
| Visitor to first finished round, by source | Funnel, 7-day window | 1 `landing_page_viewed` · 2 `round_finished` | step 2: `properties.first_round = true` | `landing_utm_source` | 30 days |

## Growth · Activation

Activation = a player finishes their first round (`round_finished` with `first_round = true`).

| Insight | Type | Series (math) | Filter | Range |
| --- | --- | --- | --- | --- |
| Activation funnel: visit, seat, first round | Funnel, 7 days | `landing_page_viewed` · `signin_shown` · `round_started` · `round_finished` | last step: `properties.first_round = true` | 30 days |
| Visit to first finished round | Funnel, 7 days | `landing_page_viewed` · `round_started` · `round_finished` | last step: `properties.first_round = true` | 30 days |
| Sign-in sheet: shown to signed in | Funnel, 1 day | `signin_shown` · `signed_in` | | 30 days |
| Play now, tables created, tables joined | Trends, line | `play_now_tapped`, `table_created`, `table_joined` (unique users) | | 30 days, daily |
| New players: first finished round per day | Trends, bar | `round_finished` (unique users) | `properties.first_round = true` | 30 days, daily |

## Growth · Engagement

| Insight | Type | Series (math) | Filter / formula | Breakdown | Range |
| --- | --- | --- | --- | --- | --- |
| Finished rounds and players per day | Trends, line | `round_finished` (total); `round_finished` (unique users) | | | 30 days, daily |
| Rounds per player per week | Trends, line | `round_finished` (average per user) | | | 12 weeks, weekly |
| Round completion (finished / started, %) | Trends, line | A `round_started` (total), B `round_finished` (total) | formula `B / A * 100` | | 12 weeks, weekly |
| Average round length (seconds) | Trends, line | `round_finished` (average of `seconds`) | | | 12 weeks, weekly |
| Two players vs more | Trends, bar | `round_started` (total) | | `players` | 12 weeks, weekly |
| Rematches, reactions and chat | Trends, line | `rematch_tapped`, `reaction_sent`, `chat_sent` (total) | | | 12 weeks, weekly |
| Practice vs multiplayer players | Trends, line | `practice_round_finished`, `round_finished` (unique users) | | | 12 weeks, weekly |

## Growth · Retention

| Insight | Type | Settings |
| --- | --- | --- |
| Daily retention after first finished round | Retention | first-time `round_finished` → returning `round_finished`, Day, 14 periods, 30 days |
| Weekly retention after first finished round | Retention | the same, Week, 8 periods, 12 weeks |
| Weekly active players (finished a round) | Trends, line | `round_finished` (weekly active users), 60 days, daily |
| Returning, new and resurrected players | Lifecycle | `round_finished`, weekly, 12 weeks |

## Growth · Referral

"Fresh" = `properties.is_reload != true and properties.already_seated != true`.

| Insight | Type | Series (math) | Filter | Breakdown | Range |
| --- | --- | --- | --- | --- | --- |
| Invitation chain per week | Trends, line | `invite_created` *new*, `invite_shared`, `invite_opened` (fresh), `table_joined` (`properties.invited = true`), `invitee_first_round` *new* (total) | as listed | | 12 weeks, weekly |
| Invitee funnel: open, join, first round | Funnel, 7 days | `invite_opened` (fresh and `properties.inviter is not null`) · `table_joined` (`properties.invited = true`) · `invitee_first_round` | as listed | | 30 days |
| Shares by method | Trends, bar | `invite_shared` (total) | | `method` | 12 weeks, weekly |
| Invitation opens: table found or not | Trends, bar | `invite_opened` (fresh) | fresh | `table_exists` | 12 weeks, weekly |
| Top inviters (new players brought) | Trends, bar value | `invitee_first_round` (total) | | `inviter` | 90 days |
| Dead-link page: choices | Trends, bar | `invite_recovery_chosen` *new* (total) | | `choice` | 12 weeks, weekly |
| Rounds after a dead link | Trends, line | `round_started`, `round_finished` (total) | `properties.after_recovery is not null` | | 12 weeks, weekly |

Share counts before Dec 6, 2026 come from the browser and only after it from the server; don't compare across that date.
