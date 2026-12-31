# Notification incident runbook

Use this for a missed, late, duplicate, or unexpected recovery push. Start with
the deployment that served the rider and an explicit incident time with offset.
A local subscription or passing mocked replay cannot establish production
delivery.

## Establish the evidence

1. Identify Workers or self-host, the deployed revision, agency, affected line or
   stop, rider subscription, and commute window. Record Toronto local time and
   UTC. Keep the original alert ID and feed capture when available; an upstream
   ID may disappear or change after recovery.
2. Inspect that agency's sources in the [data catalog](../../src/agencies/agencyCatalog.ts)
   and manifest. Follow [fetchAgencyAlerts](../../src/infrastructure/realtime/fetchAgencyAlerts.ts),
   including runtime activation and proxy requirements. An arbitrary public
   endpoint is not necessarily the deployed source.
3. Capture the feed with its fetch time and HTTP result. TTC's JSON source uses
   manifest `timestampMode: "agency-local-wall-clock"` because its `Z` suffix
   describes Toronto wall-clock values. Core applies the agency timezone;
   manually treating that suffix as UTC repeats the September missed-alert bug.
4. Replay the capture below at the incident's evaluation time. Check normalized
   lifecycle/severity, commute eligibility, agency-qualified favorite matching,
   and content-hash dedupe. The [production evaluator](../../src/services/notifications/AlertEvaluatorService.ts)
   owns all those decisions; use its replay instead of reconstructing them.
5. Correlate production subscription and ledger records with scheduler logs.
   Conclude which stage failed only when its evidence is present. If logs or
   the original feed are unavailable, identify that specific missing evidence.

## Offline replay

`bun run notifications:diagnose --help` describes the input contract. The command
uses an anonymous in-memory subscription and mock push transport. It has no
live fetch fallback, production credentials, or database writes. The separate
`alerts:spoof` command sends real pushes and is not an incident replay.

Capture only the affected subscription's policy fields in a private local file:

```json
{
  "timezone": "America/Toronto",
  "commuteSchedules": [
    {
      "id": "evening",
      "label": "Evening",
      "enabled": true,
      "days": [1, 2, 3, 4, 5],
      "start": "15:30",
      "end": "17:30"
    }
  ],
  "favouriteLines": [{ "agencyId": "ttc", "lineId": "2" }],
  "favouriteStations": [],
  "favouriteSurfaceRoutes": []
}
```

Exclude endpoint, `auth`, and `p256dh`. Keep private captures outside the repo.
Choose the zero-based source index from the manifest, not from another agency:

```sh
bun run notifications:diagnose --agency ttc --source 0 --feed /tmp/incident-feed \
  --subscription /tmp/incident-preferences.json --now 2026-09-29T16:00:00-04:00
```

Raw feed mode uses the selected manifest's single-response JSON, RSS, or GTFS-RT
adapter, station attribution, and interpretation rules. It reconstructs only
that source, not the full agency snapshot. Delivery-history replay requires
snapshot mode so absent alerts from uncaptured sources cannot fabricate recovery. It refuses web parsers,
inactive/secret-dependent sources, and uncaptured request URLs. For a source
needing pagination or unavailable transport configuration, capture its
normalized [AgencySnapshot](../../src/agencies/types.ts) through the deployed
runtime and use snapshot mode:

```sh
bun run notifications:diagnose --snapshot /tmp/incident-snapshot.json \
  --subscription /tmp/incident-preferences.json --deliveries /tmp/incident-deliveries.json \
  --now 2026-09-29T16:00:00-04:00
```

Snapshot mode retains captured lifecycle values. Capture/normalize at the same
evaluation time rather than using today's already-expired snapshot to explain
yesterday's eligibility. Each file is limited to 5 MiB; replay accepts at most
1,000 alerts and 1,000 delivery rows. Omit `--deliveries` for an empty baseline.
For dedupe/recovery, export only that subscription's rows with `agencyId`,
`alertId`, `incidentKey`, `status`, `deliveredAt`, and optional `lineId`,
`routeId`, `lapsedSince`, `mergedAlertIds`, `mergedAbsentSince` and `revision`.
Omitting the merged IDs can make a replay send an all-clear that production held.
The replay places stations with the snapshot agency's station data and route
mapping.
The command's accepted pushes are hypothetical mock results.

## Replaying a change against main

To review a change to the evaluator, scheduler or subscription repository, replay it
against `main` with the shared harness rather than building another one. It drives each
commit's own scheduler and evaluator over in-memory SQLite with fictional agencies and
reports false all-clears, lost and late pushes, stranded rows and load. It is a developer
tool and never runs in CI. See [the replay README](../../scripts/replay/README.md).

```sh
bun run replay -- --base main --head HEAD --profile all --sequences 200
```

## Searching for lost pushes and all-clears

`tests/integration/push-season.test.ts` runs riders through random weeks of changing notices,
failed reads and refused sends, and checks each read against what a rider is promised. The
integration suite runs three fixed seasons. After changing the evaluator, claims, either store or
the scheduler, search more of them by hand. Each season takes a few seconds:

```bash
SEASONS=200 SEASON_FROM=1000 bun run test:integration tests/integration/push-season.test.ts
```

Seasons repeat, so `SEASONS=1 SEASON_FROM=1042` replays one that failed. The failure names the
broken promise and the reads before it. Turn what you find into a short test beside the code.

## Production correlation

Workers use `DB_NOTIFICATIONS`; local Miniflare and self-hosted
`DATA_DIR/push-notifications.db` have independent subscriptions and ledgers.
See [ADR-0009](../adr/0009-two-database-storage-topology.md) and the
[subscription schema](../../src/infrastructure/storage/subscriptionSchema.ts).
Workers read validated subscriptions once per invocation before polling. They
select agencies with a current favourite whose commute window is open, or opens
within five minutes (15 on the slow cadence), or with outstanding `active_sent`
rows, then evaluate only current-window favourites and outstanding
recovery recipients for each agency. Self-hosted evaluation applies the same
recipient prefilter while continuing to poll every registered agency.
Commute windows never restrict outstanding rows: a removed favourite still needs
a complete live snapshot to record silent recovery. A recipient whose only
outstanding rows in an agency are debt rows is the exception: those rows add no
agency, locale, recipient place or ledger read to a Worker run. With no validated
subscriptions, no feeds are fetched. Repository read errors fail the invocation.
Current favourites with a closed commute window incur no delivery-history reads
until their window opens or they have an outstanding delivery, and alone they do
not keep their agency polled. Any `active_sent` row does, station-title rows
included, because a partial read retires those without selecting a recipient. A
followed agency with a debt or rule-raised row stays polled too. `push_owed` rows
do not: nothing reads them until their rider's window opens or another row is
outstanding, and the daily cleanup closes them by age.

Workers persist one recipient cursor per scheduled cadence in the notification
database. A bounded page of at most 50 candidates starts at that cursor, and
the first candidate's agency runs alone before the remaining agencies run concurrently. Within each agency, locales follow the selected recipient order so a fixed locale order cannot consume every tick's budget. Each invocation advances the cursor
by the number of recipients that finish evaluation, which is when their late
pass finishes, with a one-position fallback when none finish. For a day after the oldest was delivered, a recipient
selected only for outstanding trips-only rows, outside a commute window, fills a
page slot nobody else needs and does not count toward the cursor. After that
they take turns like any other candidate, so those rows are still closed. This
keeps repeated fully deferred runs moving through the recipient order.
Outstanding `active_sent` deliveries for selected recipients are loaded in one
agency-scoped batch query rather than one query per recipient. Terminal history
remains available to diagnostics for 30 days after recovery.

Outstanding [rule-raised rows](#policy-and-transport-checks) never make a
recipient a candidate or an agency polled, any more than debts do, and a
recipient held only by the two is read after all other work. After the run's
rule-raised sends, before the same limit and on what is left of the budgets, the
run takes such agencies one at a time, rotating which goes first, and reads and
writes only those recipients' rule-raised rows. That sends their rule-raised
all-clears and retires their rows.

`getActiveSubscriptions` prunes registrations whose `updated_at` is older than
365 days, tombstones whose `deleted_at` is older than 365 days, expired claims,
and terminal delivery rows older than 30 days, and closes `push_owed` rows older
than eight days. SQL-backed repositories run these cleanup statements at most
once per binding per day in each worker isolate or self-hosted process. The first
read after that interval spends nine additional queries from the invocation
budget. A cold adapter also spends one query to create the terminal
index, plus one `ALTER TABLE` query for each column an existing delivery table
lacks and one to drop a replaced trigger.
These bootstrap statements are charged to the same invocation budget. A
returning client recreates its row on its next registration sync.

The outstanding-target query uses a partial index on
`(agency_id, subscription_id)` restricted to `active_sent`, so cleared history
does not contribute to its scan. It also reads each row's incident key, to tell
a pair holding only debt rows. The delivery-history read uses another index on
the same columns, restricted to `active_sent` and `push_owed`. A further partial
index covers terminal delivery timestamps for pruning. Lazy bootstrap adds these indexes and the
`terminal_at` column to existing databases; successful and concurrent bootstrap
is shared per binding identity, and failed initialization is retried. Building
the indexes scans existing rows once. Active rows remain indexed for recovery
and dedupe until a complete snapshot clears them or declared partial coverage
retires them. Recovery moves a row into the terminal index, and pruning removes
it after the retention period. These are notification-ledger mutations, never
feed-payload storage or polling writes. D1 counts index maintenance and
persisted retry-state mutations toward billed row writes; see
[D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/).

Terminal history stays for 30 days after its status changes. `terminal_at`
tracks that time separately from `delivered_at`, which remains the last accepted
push time for `cleared_silent`. Existing terminal rows without `terminal_at`
use `delivered_at` as their best available age. The 30-day window supports recent
incident review and replay while bounding cleared-row storage. Active incidents
have no age limit because they still suppress duplicate pushes, or owe a held
all-clear, and may need a silent recovery after the next complete snapshot. Two
things retire one: a sustained absence from partial reads, and eight days as a
held row for a rider whose schedules can never open. Station rows
([policy checks](#policy-and-transport-checks)) have a third: their rider
follows no station of that agency. A `push_owed` row is closed
eight days after it was recorded, by the daily cleanup or an evaluation. Eight
days outlasts a weekly commute window, and none of these send an all-clear. The first cleanup after
rollout may remove a backlog of old terminal rows; those deletions and index
maintenance count toward D1's billed row writes.

Workers separately bound notification SQL to D1's [50 queries per invocation on
Free](https://developers.cloudflare.com/d1/platform/limits/). The same
current-invocation repository accounts for bootstrap, subscription and ledger
reads, batched active-history reads, cursor advancement, writes, and pruning.
Before transport, it reserves five queries: one atomic delivery claim and four
for the largest outcome. An accepted active/recovery send records the ledger,
clears retry state, and releases its claim. A rejected send records retry state
and releases its claim. The fifth consecutive hard rejection also writes the
tombstone and deletes the subscription. An expired endpoint uses the tombstone
and delete pair; its claim expires with the short lease. Rejected, failed, or
budget-deferred attempts return unused capacity. Exhausted work fails before
transport; later invocations retry with fresh capacity and rotate recipients.
Every agency's current severe alerts go out before any agency's late pushes and
all-clears. Each agency read sends every recipient's current severe alerts, then
hands its late pushes, all-clears and ledger write to the scheduler. The scheduler
plays these in turn once every agency has finished its current alerts, ahead of
absence marks, debts, trips-only sends, rule-raised sends and station work. The agency saves its
other ledger changes in one batched write after its own late pass, and holds one
query for it that any push may borrow and the next unspent query replaces. Another
agency's current alert may borrow that held query too, so it never cuts one off,
unless the batch holds a debt row, an owed row, a rule-raised row or a lapse mark,
saved or still to come: losing those would lose an all-clear or an owed push, so that query stays.
A late push borrows only its own agency's. A run that stops early records every
push it did not reach as `push_owed`. If another consumer takes every query before
one can be held, or storage fails, a later read records what it can still see.
An agency's `complete` diagnostic and summary follow its late pass and count its
late pushes and all-clears. Those passes wait for every agency's reads, so a
tight budget could leave an all-clear fewer than the five queries its send
reserves at every tick, and the row would stay open. The run therefore holds
those five queries before any agency reads when a selected recipient has an
outstanding row, and an agency whose reads find late work to send holds them if
nobody has. Reads cannot take the held queries. Another agency's current push may
borrow them, and the late passes release them before the first one starts. This
bounds query count, not CPU or daily row quotas. A complete live source snapshot remains live when recipient work is
deferred.

Claim acquisition checks persisted retry time as well as the delivery ledger,
so an older subscription snapshot held by another agency cannot bypass backoff.

Claims live separately from accepted delivery history and are keyed by agency,
subscription, incident key, and locale scope. They use the incident key rather
than the upstream alert ID, so feed ID churn cannot admit a second concurrent
push. `v1-` content keys claim per locale; declared `v2-` identities share a
claim across locales. A pending recovery claim leaves every accepted
`active_sent` row untouched. An accepted recovery updates all matching rows for
that incident and locale to `cleared_sent` before releasing the claim.

Each claim expires after 30 seconds. The push transport deadline is ten
seconds. A crashed invocation leaves the claim in place until it can be
reclaimed; owner tokens prevent a stale invocation from completing or releasing
a replacement owner's claim. HTTP acceptance and a database write cannot share
a transaction. If a push service accepts a message and the worker stops before
recording that outcome, a retry after lease expiry can send it again. Delivery
is therefore duplicate-resistant across concurrent evaluations, not exactly
once across HTTP and D1.

Use `--remote` explicitly for production D1 reads. These query examples require
the affected subscription ID, obtained from the rider's existing registration:

```sh
bunx wrangler d1 execute DB_NOTIFICATIONS --remote --command \
  "SELECT timezone, favourite_lines_json, favourite_stations_json, favourite_routes_json, commute_schedules_json FROM push_subscriptions WHERE id = '<subscription-id>'"
bunx wrangler d1 execute DB_NOTIFICATIONS --remote --command \
  "SELECT agency_id, alert_id, incident_key, line_id, route_id, status, delivered_at, lapsed_since, merged_alert_ids, merged_absent_since, revision FROM alert_deliveries WHERE subscription_id = '<subscription-id>' AND agency_id = 'ttc' ORDER BY delivered_at DESC LIMIT 100"
```

Project these facts into the replay schema locally: `merged_alert_ids` and
`merged_absent_since` hold JSON text, empty when unset, and a zero
`lapsed_since` means unset. Do not select or print endpoint/key columns. The
ledger records accepted active/recovery sends, not failed attempts or device
display. `cleared_silent` records a row closed without an all-clear, for example
outside a commute window; it preserves the last accepted push's `delivered_at`
and does not mean a recovery notification was sent. For accepted sends,
`delivered_at` is the evaluator's supplied time; the push diagnostic's
`observedAt` is the response observation time.

An `incident_key` ending `-w`, on a row whose `alert_id` starts `raised:`, is a
notice that only a `raisesOnly` manifest rule rates severe. See
[rule-raised notices](#policy-and-transport-checks) before reading a missing push
or a late all-clear as a fault.

Observe current Worker events with `bunx wrangler tail`. Historical events may
require separate dashboard access under the Worker's Observability/trigger
views. Missing live-tail entries alone do not prove a skipped invocation.
On self-host, capture the existing server/container logs for the incident.

`ProductionScheduler: snapshot received` reports agency, fetch start, observed
time, duration, snapshot generation/source time, freshness, and alert count.
`AlertEvaluator: diagnostic` reports completion counts and push outcomes.
Rejected/expired/failed pushes are warnings with status and timing, without
subscription identity, payload, endpoint, keys, or response body. `LOG_LEVEL=debug`
also exposes skip reasons and snapshot evaluation events. Logs take effect
when the changed application is deployed; they cannot reconstruct old attempts.

Distinguish operator onset, source publication, first observed feed presence,
evaluation, push-service acceptance, and device receipt. One-minute cron
configuration establishes intended cadence, not successful execution or receipt.
The fast alert cron runs every minute and the slow alert cron every fifteen
minutes. Offsetting the slow cron cannot avoid their overlap. Use [scheduler
tests](../../tests/unit/scheduler-service.test.ts), [evaluator
tests](../../tests/unit/alert-evaluator.test.ts), and [replay
tests](../../tests/unit/notification-diagnostics.test.ts) for regressions at the
stage the evidence identifies.

**Evaluation lease.** On Workers one run at a time reads and writes the ledger.
The lease is the `evaluation-lease` row of `worker_recipient_cursors`, whose
`cursor` holds the expiry time. A run takes it with a conditional update before
it reads anything, and that query also returns the cadence's recipient cursor.
The run frees it after its last write, also when it fails, in the query that
advances the cursor, so a run with recipients spends no query on the lease. The
lease expires after five minutes, so a run that dies delays later ticks by at
most that long and leaves the cursor where it was. A run starts no send after
four minutes: an agency it has not reached is skipped, and a push it has not
sent is recorded as `push_owed`. A fast run that finds the lease held tries
again after 5, 10 and 20 seconds. A slow run tries again after 5, 10, 20 and 40
seconds and then four times at 60, longer than a lease can last, and takes
priority while it waits: each refused attempt records in `waiting_until` that it
will try again, and until ten seconds past that attempt fast runs are refused
even a free lease. So fast runs cannot keep the slow cadence out, and a claim
lapses with a run that stops waiting. Each refused attempt spends one query. A
fast one writes nothing and a slow one writes the lease row. A slow attempt that
cannot reach storage logs `evaluation lease attempt failed, retrying`, uses up
its turn and renews no claim; the run fails only if its last attempt does. A
fast run fails at once. Taking and releasing the lease each write one row, at
most 3,072 rows a day for 1,440 fast and 96 slow runs, besides the cursor row
the advance already wrote, and refused slow attempts add at most 864. A
self-hosted process takes no lease because its overlapping ticks already share
one cycle in flight, outside which only trips-only and rule-raised sends run. Delivery claims
still guard each send.

**Commute windows after a wait.** A window counts as open if it was open when the
tick fired or when the agency is evaluated, so waiting for the lease or for a
feed never closes a rider's window. A push or all-clear can therefore arrive
shortly after the window ends. Workers pick recipients as of the tick, so a
window that opens during a wait adds nobody who has no outstanding delivery. The
age limits on held and owed rows are also measured to the tick. Whether a notice
is still published is judged when it is read. A replay takes one time: pass the
tick time to explain a send just after a window ended.

**Skipped ticks.** A run that gives up logs the warning `evaluation skipped,
another run holds the lease` with its `cron`, the `waitedMs` it spent and
`skippedTicks`, a count that starts again with each isolate. Count the warnings
over a period to see how often ticks are lost; a state that begins and ends
between two evaluated ticks is never sent. Push requests time out after ten
seconds and are sent one at a time within an agency, so a push service that
stops answering can hold a run well past a minute and make following fast ticks
skip until sends stop at four minutes. Trips-only sends stop far sooner, as
described below. A fast tick also skips when a waiting slow run keeps priority
past its 35 seconds. A slow tick outwaits any lease while storage answers.

## Policy and transport checks

`SubscriptionRepository: invalid subscription policies skipped` reports a count
of malformed stored policy rows excluded from evaluation. Valid subscribers
continue; the skipped rows are retained for reconciliation rather than deleted.
Inspect only the affected rider's policy projection, then reopen their app to
sync a validated policy. Database/query failures still fail evaluation.

Only active severe alerts trigger pushes; degraded or upcoming alerts remain
visible in-app. A severe network-scope disruption matches every subscriber with a
favourite line, station, or route in that agency. Each incident sends one push per
subscriber whatever the number of favourites or lines, records no line or route,
and uses the generic target. These sends spend the same query budget as any
other, so a large recipient set drains over successive ticks.

**Station follows hear route-wide notices.** A severe `line` or `route` notice,
a severe merged copy of that scope, or a route a severe notice reaches whole
beside its stops, pushes to a rider following a station that one of those lines
or routes serves, drawn or not. A `station` notice reaches a route whole when it
selects it without a stop. So does a merged copy that reads route-wide on its
own, even a degraded copy of a severe notice, and an undrawn route of a stated
segment span. The station data must list it
there as a drawn line or boarding route, directly or through the manifest's
`routeLineMap`, and entries sharing a station ID count as one station. Stations
such a notice names do not narrow it. Accessibility notices are excluded, and so
is a notice whose title alone names a station's equipment, which pushes as that
station's card reads (below). Other stop, segment and trips-only notices reach a
station follow only as they did by name.
A rider whose line, station reference or surface route already matches gets only
that push. Otherwise the row records the first serving line, or else route, and
the push dedupes, is owed, is held and clears as a line or route follower's does.
A route row stays followed while the rider follows a station that may be on the
route. A row with no line or route also waits, and is never closed silently for
it, while such a notice is severe at a followed station, and counts a current one
for its all-clear's wording. Rows with a line or route do not wait for another
line's or route's notice at a followed station.

**Every push names its agency.** The body opens with the agency's short name. A push with
no line or route to name carries it in the title instead. An all-clear always carries it in
the body, because "Service Resumed" beside an agency's name would claim its whole network.
When two agencies a rider follows share a short name, each adds its first listed place, or
its whole service area if that is shared too. Push text feeds no tag, claim or stored row,
so rewording it neither repeats a push nor strands an earlier notification.

**A closed card holds the all-clear.** While the card of a followed station a row
speaks for reads "No Service", whatever notices close it, the row waits. It
speaks for every followed station, unless its line or route is itself a
favourite, which rules out a station the data lists apart from it.
Trips-only and rule-raised rows do not wait this way.

**Trips-only notices give way.** A notice that names only trips has an incident
key ending `-t`. Its rows are therefore recognisable, and it never deduplicates
a route's own notice. Its pushes, all-clears and ledger writes are queued until
every agency in the run has finished its other sends and bookkeeping. They then
go one per recipient in turn. On Workers they spend only what is left of the
query and subrequest budgets. A self-hosted process has no budget or lease, so
it runs them apart from the evaluation cycle: the next tick starts on time, and
once that cycle begins the older one starts no more of them. A send already
waiting for an answer finishes, within its ten-second timeout. They are never
owed: a later read tries again while the notice is still severe, and a notice
that leaves first is never sent. A rejected one backs its recipient off only on
a 429 or a `Retry-After`, which also delays that recipient's other pushes. One
that gets no answer instead holds just that recipient's trips-only sends for two
minutes. The wait never grows and holds nothing else. It never counts toward
pruning, and ends that recipient's trips-only sends for the run. A queued
all-clear's row is recorded as held until it is sent. When one target has both
kinds of row ending, the other kind sends the all-clear.

**Trips-only sends end before the next tick.** A Workers run starts none 45
seconds after its scheduled tick (`TARGET_DEBT_START_LIMIT_MS`, the limit earlier-target
all-clears use too, so the phases never add up past it): the 60-second
tick, less the ten-second push timeout and five seconds for the ledger writes
and the lease release. Unanswered ones therefore do not make the next tick of the
same cron join the run or wait for its lease. The limit counts from the tick, so
a run that starts late or waits for the lease has less time, or none. At a tick
where the slow cron also fires (`isSlowTick`: every quarter hour) a run starts
none at all. The two runs compete for the lease there, and a slow run that has
waited claims priority over the next fast tick, which then reads the feed late
and can lose a short suspension. Trips-only sends resume at the next tick. A run
whose other work or ledger writes take longer can still overlap the next tick.

**Rule-raised notices give way.** A notice that only a `raisesOnly` rule rates
severe, and names more than trips, has an incident key ending `-w` and a row of
its own, named `raised:<upstream ID>`, so it never replaces, suppresses, holds or
answers for another incident's row. Its pushes, all-clears and ledger writes go
the way trips-only ones do: queued until every agency in the run has finished
its other sends and bookkeeping, then one per recipient in turn, on what is left
of the query and subrequest budgets, never owed, and with the same start limit,
counted from the tick and zero where the slow cron also fires. A self-hosted
process runs them apart from the cycle. A recipient's failure in one kind
never ends the other kind's sends. A rejected rule-raised send counts no retry
or failure and ends that recipient's rule-raised sends for the run. A
`Retry-After` delays all that recipient's pushes until the stated time and no
longer. A 429 without one, or no answer, holds just their rule-raised sends for
two minutes. An accepted one leaves the retry state alone. Every ordinary row
reads the notice as the rules without `raisesOnly` do, except that while it is
severe and reaches what an ordinary row's all-clear names, that all-clear
waits. A raised network notice, or one naming a station the row speaks for,
reaches it too.

Rule-raised rows stay apart from trips-only rows, station rows and debts. A push
that replaces a notice's row under the same ID leaves no debt for a rule-raised
row, and none of the other kinds waits on, carries, pays or answers for one, nor
it for them. A rule-raised all-clear is closed silently only by an ordinary or
rule-raised all-clear of its own target. A recipient held only by rule-raised
rows, or those and debts, is no candidate, takes no page place, locale run or
ledger read, and is read after everything else, like one held only by debts, on
what the limit leaves. Their rows still close, retire and time out there.

A recipient keeps one row per notice ID. One whose active row for that ID is
from before the notice named only trips gets no trips-only push under it, so
the older line or route still gets its all-clear. The store also refuses to
replace such a row with a trips-only one.

Trips-only rows stay apart from earlier-target debts and station rows. A push that
replaces a trips-only row leaves no debt for its target. A trips-only all-clear
pays no debt, and no debt's or station row's all-clear closes a queued trips-only
row. Debts and station rows never wait on a trips-only row's notice, and it never
waits on theirs.

A followed surface route matches a notice through the route IDs it names. When
those name only other routes, the route ID in the title or description still
matches, so a mis-attributed severe notice reaches its riders. Push targeting,
route chips and all-clear gating (`alertReachesTarget`) share this matcher.

An ID with no digit, such as `D` or `red`, matches only as a whole word. A
letter or digit on either side makes it part of another word or ID: "suspended"
for `D`, "Station" for `ion`, "D2", and glued CamelCase such as "RedLine" for
`red`. Hyphens, slashes, brackets and other punctuation bound it ("D-Line",
"D/E", "(D)"), and "D's" still names `D`. Han, kana, Hangul, Thai, Lao, Khmer
and Myanmar text has no spaces, so it bounds an ID too ("地铁D线暂停").

An English contraction ending is no route, so "don't" never names `T` and
"it's" never `S`. French elision before an ID still matches ("l'S"). Matching
ignores case, so a plain "a" or "I" still matches routes `A` and `I`.

A number that is a date, time, percentage or phone number names no route. Nor does
a number inside a lettered route the notice is filed under, so a notice filed
under `AB3` reaches no Route 3 rider through that name. A number's own
branch still counts, so one filed under `9A` reaches a Route 9 rider.

An ID that is also a common word, such as RTD's `AT` and `A`, matches any "at" or
"a" in a notice's text. An agency lists such IDs in
`routeIdNormalization.caseSensitiveRouteIds`. A listed ID then names a route
only as a whole word in its own case ("AT service suspended", "Routes 15 and AT
detoured"), never "Change at Orchard Station". A listed single letter also counts in
lower case beside "line" ("the a line", "a/b lines", "línea a"), unless it is
plainly an article ("a line of cars"). The list applies to that agency's
public route IDs alone, and every other ID keeps the matching above.

A severe equipment notice whose source denies stop scope and lists no stop also
matches a followed station its title names, while that station's card reads "No
Service" with the notice on it. The card is read from the snapshot's current
notices and the agency's drawn stations, over every route serving each, so an
agency without a map sends no such push, and a card reading "Service Delay" sends
none. A rider whose other favourites match the notice gets only that usual push.

This push is additive and records the notice's first line. Its ledger row stores
the alert ID as `title:<id>` under an incident key ending `-title`, so it never
replaces or suppresses another row, and never holds or closes another row's
all-clear. The usual holds still apply to its own all-clear, which also waits
while the card of any station the rider follows reads "No Service", whatever
line it records. It is never owed: a later read tries again while the card still
reads "No Service".

A rejected station send reaches the rider's other pushes only through a push
service's `Retry-After`, which delays all of them as for any push. Any other
failure, whether a 5xx, a 429 without one or no answer, holds just that rider's
station sends for two minutes and ends them for the run. The wait never grows,
and it changes neither the rider's retry count nor their count toward removal.
A 404 or 410 still removes the subscription, as for any push.

**Station pushes spend only what is left.** Their pushes, all-clears and ledger
writes wait until every agency in the run has finished its sends, bookkeeping and
absence observations, and on Workers until the run has released its evaluation
lease. Holding it would make the other cron's run wait, and its waiting claim
refuse the next tick, at the quarter-hours when both crons fire. Nothing here
needs the lease: a send is claimed by owner token, a ledger row is written by
revision, an absence mark by its previous value, and the cleanup is one idempotent
statement. A spent query or subrequest budget drops what remains, and a later
read tries again. These rows also do not count as outstanding
deliveries, so alone they add no agency or recipient place: a recipient holding
only station rows is evaluated while a commute window is open. An incident that
ends outside it therefore sends its all-clear at the next window instead of
closing silently, and one that returns first is not pushed again. An accepted
station push or all-clear leaves the recipient's push backoff in place.

No station send, all-clear, row write or sweep starts 45 seconds or more after the
run's tick, on Workers or self-hosted, so a last send that waits out its
ten-second timeout still ends before the next tick. Where a run's other work
regularly takes that long, station pushes wait and station rows are not retired
until a quicker run.

Two paths retire the station rows no recipient evaluation would, both silently
and from leftover budget, so a spent budget leaves them to a later run:

- A partial read that is partial by coverage, or that shows a merge, reads every
  station row of its agency in the read's language, whoever holds it, and those
  of recipients now using that language. A long
  absence then retires one as it does any row. Only agencies with drawn stations
  spend this query.
- Each scheduler run ends with one statement that closes the station rows whose
  recipient follows no station of that agency, and those delivered, or held,
  eight days or more ago for a recipient whose schedules can never open.

Both reads seek station rows alone: their alert IDs share a prefix, so the
alert-ID index finds them, and neither reads the rest of the ledger. A read's cost
follows the station rows (cleared ones count until the daily cleanup removes
them), not the outstanding rows of every other push.

A complete live read holds a delivered row, sending no all-clear and keeping it
`active_sent`, while any of these applies:

- Any upstream ID of its notice is still listed and the notice is active: rated
  below severe, trip-only, or merged. A row keeps every ID merged into its
  notice when it was sent, and adds those that join it later, in
  `merged_alert_ids`: the notice that absorbs it, its merged copies, and, in the
  recipient's language, severe notices with the same incident key. A merged copy
  that eases keeps the row held even while the notice stays severe under its own
  ID, and a copy that later splits off again still holds it while listed and
  active. An upcoming notice also holds the row unless one of its windows ended
  after the push, so a postponed start holds and the gap between published
  windows recovers. A merged upcoming notice always holds, because its windows
  cannot be told apart. A row sharing an incident key with a held row, or with a
  row whose upstream ID is still severe, is held with it.
- A severe or held notice still reaches the row's line or route. The row waits
  itself, whichever other rows are outstanding for that target, because their
  notices may move, ease or end unheard first. A held network-scope
  notice reaches every target. So does a severe or held trip-only notice, or a
  severe copy of one, with a trip on no known route, whether or not its other
  trips resolved, because nothing rules the target out. A row with no line or
  route waits for every held row and every such notice.
- A severe notice or severe copy reaches a station the row speaks for, whatever
  lines or routes it names. See below.

A row's line or route speaks for every station the agency's station data lists on
it, by drawn line, boarding route, or the line the manifest's `routeLineMap`
gives a boarding route, whether the rider follows it or only a station there. A
station-title row's speaks for them only while it is a favourite. A followed
station counts unless that data lists both the station and the target, apart. It
always counts for a row whose line or route is not itself a favourite, because
such a row may record only the first line its station notice named. A row with no
line or route speaks for every favourite. A followed station is matched by its
references or, as for a push, by name in the text; other stations only by their
references. References include the stations inside a segment notice's span,
derived from the agency's sequences, so their followers also get its pushes. A
follower matched only by a span has the push recorded under a surface route they
follow that runs along it there, else under the line or route it runs along, so
its all-clear waits on that target. A span naming no route also affects the lines
and boarding routes it runs along: their followers get its push, and their
all-clears wait on it. Each drawn line it runs along reads as disrupted on its line
status, and the map marks every way the span takes along it, so no line status
reads normal while its all-clear waits. Route cards list the notice for each route
it runs along, drawn or not; a boarding route that nothing draws has no line status
or map mark to set. The hold reads the current notices alone, so it ends on the
first complete read where no severe notice reaches any of those stations, and rows
for one target then send one all-clear. It never closes a row, and it keeps no row past its notice: the
eight-day close-out for recipients who can never be notified still applies.

**Linked boards stay card-only.** A notice a card reads only from another board at
its interchange, another agency's or a stop off the station, neither pushes to the
station's followers nor holds their all-clears, and the map draws no dot for it. A
followed line or route it names still pushes and holds as usual. This is intended.
A follow names one agency's station and the routes its data lists there; the other
boards are context for someone opening the card, which reads them at most as
"Service Delay". Reading them from a push run would also need the hub's stop list,
and other agencies' feeds, within the same query budget. So an all-clear can arrive
while the card still reads a delay from a linked board. One naming a line or route
speaks only for it. One naming neither answers the station's own notice, though it
reads "Transit service".

A stop notice that names no route, at a stop the station data does not list, is
not placed on any route, so a route all-clear does not wait for it unless the
recipient follows that stop by name.

One row holds one target per upstream ID. When a push of a notice replaces its
row under another line or route, the evaluator keeps the earlier target in a
debt row. Its `alert_id` is `debt:<target>` and the upstream ID, separated and
prefixed by the control character U+001F, which no feed ID carries. Its
`incident_key` adds the replaced row's key after another U+001F, left empty when
the push reused that key. None is written for a target the rider no longer
follows.

A debt row is a held row: it suppresses no push and every hold above applies to
it. Its own notice, under any of its IDs, holds it only while that notice still
reaches the earlier line or route or one of its stations, or names no line or
route at all. For a row with neither line nor route, reaching means matching any
favourite. So the earlier target's all-clear can go out while the notice remains
published under another target. It follows a rider to another language while the
new feed lists its notice, and it retires like any held row.

A debt also waits while any current disruption, degraded ones included, may
still affect its target by the all-clear wording rule below. The rows closed in
favour of the replaced one are gone, so no hold remembers their notices. A debt
therefore reports its target resumed or sends nothing, and never uses the
"delays may remain" wording.

Debts stay out of other rows' decisions. No other row waits on a debt, closes in
its favour or closes it that way, so another row can report a target resumed
while its debt still waits, and the debt reports it again later. Debts hold each
other and never close in another debt's favour, because a closed debt's notice
would stop holding. Debts of one target released together send one all-clear:
the others stay open until the push service accepts it, and are then closed. A
debt's all-clear takes the earlier alert's notification tag, so it replaces that
notification, unless the push reused the key or an alert pushed in this read,
still severe or still outstanding has it.

Debts spend only what other work leaves. Debt rows alone hold no query during
dispatch. A debt is saved in the read's batched write when that write has other
rows. Otherwise, on Workers, it is written once every agency's absence and
bookkeeping work is done, and if no query is left that earlier all-clear is
lost. Under the scheduler, writes and absence marks that concern only debts,
then debt all-clears, run in that same last place, and the agency's `complete`
diagnostic does not count those sends. A merged copy recorded for a debt is part
of that write, which lands before the debt's all-clear is claimed, so a copy is
kept whether or not the send goes out.

**Debts never delay the next tick.** On both hosts the scheduler starts no debt
all-clear, and no evaluation made only for debts, more than 45 seconds after its
tick (on Workers, the time the cron was scheduled for, so a run that starts late
gets less), which leaves a push that times out ten seconds later and the writes after
it to finish within the minute. A feed read only for a debt is abandoned at the
same time. What is left waits for a later tick. On Workers it starts none at all
on a tick the slow cadence shares, every fifteenth minute: a slow run is then
waiting for the lease, and a fast run still holding it past its first retries
would make that run claim priority over the next fast tick. Debt writes and
absence marks still run.

A recipient whose only outstanding rows in an agency are debts is not part of
that agency's Worker run unless an open commute window and a favourite select
them, as they would without the debt. After all the work above, the scheduler
evaluates whoever that left unread, fetching an agency or language no run
needed, and rotates them by tick. A feed that already answered or failed in this
run is not fetched again. Their reads, feed requests and sends use what remains
of the invocation, and a spent budget leaves them for a later tick. Self-hosted
evaluation has no budget and reads them with everyone else. On both hosts, a
recipient read only for a debt has only debt rows changed: nothing else is sent
to them, and their owed pushes are neither recorded, closed nor marked.

A complete read in the row's language records in `merged_absent_since` when it
first lacks a merged ID. A later complete read at least five minutes after that
drops the ID, and any read that lists it again clears the mark, so an older
evaluation that finishes late cannot drop an ID a newer read still lists. A row
keeps at most 32 merged IDs. A full list cannot say which copies it left out, so
it is never trimmed and the row holds while any notice in the feed is ongoing.

A merged notice shows one reading, so it also lists in `severeCopies` each copy
that is current and severe on its own. A row waits, as for a severe notice, while
such a copy reaches its line or route, or, for a row with neither, matches the
recipient. These copies send no push of their own. A severe equipment notice
holds rows the same way for the routes and lines it names, although route
matching otherwise skips equipment.

Normal recovery applies on the first complete read where nothing holds the row.
A notice the operator edits to say service resumed, but leaves published under
the same ID, therefore delays the all-clear until it is removed or ends.

A held row records `lapsed_since`. It no longer suppresses a push, so a notice
that turns severe again notifies again, under the same or a new upstream ID. A
held row also keeps its all-clear through a closed commute window and through
network disruptions, and sends it afterwards.

A severe push that backoff, a rejection, a refused claim or an exhausted query
budget kept from a recipient inside the commute window is recorded as
`push_owed`, unless its notice names only trips or is rule-raised. Its `alert_id` reads
`owed:<incident key>:<upstream ID>`. A later read sends it, after every
recipient's current severe alerts and once any backoff has passed, while its
notice is still published, even if it no longer rates severe. A partial read
sends it too when it lists the notice from a source that can push. The text is
the notice's current wording if that still reaches the recipient's line, route
or favourites, and otherwise only names the target. Such a late push is
recorded as held, and its claim is refused if the incident was delivered since
it became owed. The row closes as `cleared_silent` once the incident is
delivered, the rider receives newer wording of that notice, the rider has, for
the same line or route, the notice that now lists it as merged, the favourite is
removed, or the notice leaves a complete read. A partial read closes it only
when the notice is missing and the row is at least a day old, and never while an
`emptyIsStale` feed reads empty. A recipient with
no favourite and no `active_sent` row for the agency is not evaluated, so that
row waits for the eight-day cleanup, and restoring the favourite first can
still send it. A notice that leaves before the backoff ends is never sent. Owed
notices block all-clears like held rows.

The batched write never reopens a closed row or replaces a newer delivery. Each
row carries the `revision` it was read at. If the stored row has been written
since, the batch cannot close it. The row is held instead, so its incident can
push again, and keeps the merged IDs of both. A row either copy holds stays
held. An accepted push likewise keeps a hold recorded while it was in flight and
the IDs already on the row, and an all-clear is claimed only for a row unchanged
since it was read. A batch too large for one D1 statement is split.

A push rejection, or a recipient still backing off, skips the rest of that
recipient's recovery. Rows whose incident has already left the severe set are
recorded as held, so they cannot suppress its return and their all-clear is
retried.

Other rows are recorded `cleared_silent` inside a commute window. A row closes
that way while a severe or held notice reaches its line or route and another
ended row already waits to send the target's all-clear. A row whose own notice is
still severe or held never stands in for it, and a trips-only or station row
stands in only for its own kind. Rows for one target that end together send one
all-clear and close the rest. One all-clear also closes every row with its
incident key. A silenced row gets no later all-clear, and a recurrence pushes
again.

A row whose incident ends while a severe network disruption is current waits for
that disruption to end. A delivery with no line or route also waits while any
network disruption, degraded included, is current or any severe alert still
matches the subscriber. A [closed day](#closed-days) waits only for severe
notices that reach the subscriber and, on a partial read, for their other
outstanding pushes. A delay changes its wording alone.

A row in the recipient's previous language that has left the severe set, but that
a severe notice keeps for its target, is recorded as held instead. A row with no
line or route and no declared identity is kept by any severe notice, a network
suspension included. It suppresses nothing. While no severe notice reaches one of
its stations, it sends nothing in the new language: a recipient who changes back
while it is still held gets its all-clear, and a complete read in another
language closes it once nothing keeps it. Once it is held, a complete read on
which a severe notice reaches one of its stations moves it to the new language
instead. There it waits like any held row and can send its all-clear.

An all-clear reports normal service only when no current disruption, degraded
ones included, may still affect what it names. Otherwise it is titled "Service
Update" and says the severe disruption has ended but delays may remain. A row
with a line or route counts a notice reaching it, any network notice, and a
trip-only notice naming no route or line. A line row also counts a notice that
names one of the recipient's favourite stations, whatever lines it names, but only for
its wording: a debt row's wait counts such a notice only when it names no line. A row with no
line or route counts a notice matching any favourite. Upcoming and accessibility
notices and declared standing reminders do not count. A severe notice reaching the line or route holds the
all-clear, so no wording announces a second severe disruption. The wording never
changes whether or when an all-clear is sent.

Recovery requires a complete live snapshot. A partial read means coverage is
incomplete: a source declares `coverage: "partial"`, a parser marked one
response `partial`, a feed dropped malformed
entities, a `drupal-alert-list` page held content it could not read whole, a
source declaring `partialOnFailure` failed, or an `emptyIsStale` feed read empty
beside a source that read in full and does not declare `coverage: "partial"`, unless
an `authoritative` source read cleanly beside it. Every other source answered.
The app shows it as stale. The snapshot also carries `partialRead`, and the evaluator
sends and records its active severe alerts, except those of declared partial
sources, with the normal dedupe. It logs `partial-read-no-recovery` and sends no recovery or all-clear.

A partial read with an empty `emptyIsStale` feed, or an empty InfoPoint or
Connexionz message list, carries `emptyBoard`. The other
sources' severe notices push, but that feed's silence ends nothing: the read
sends no all-clear, marks no absence, and closes no owed push for a missing
notice. It holds each delivered row, station rows aside, whose incident is not
listed severe, so a notice published again pushes again and its row keeps the
all-clear. A row pushed from the other source therefore waits for a complete
read, which needs the empty feed to list a notice, however long that takes.
Beside only partial-coverage sources, or sources that read nothing, an empty
feed leaves the read stale.

Notices from a source declaring `coverage: "partial"` are display-only, because
such sources may rate every notice severe, news posts included. They carry
`partialSourceOnly` and skip as `partial-source`. A source that also declares
`publisherRouteIds` is the exception: its notices push, only to those routes. A
`gtfs-rt` notice there pushes to the listed routes it selects, or to all when it
selects none. A parser marking one response
`partial` is not declared coverage: what it read pushes. A source that only dropped
entities still pushes its readable severe alerts, and so does a merged alert
with any copy from a complete source. A [closed day](#closed-days) is the other
exception.

A snapshot carries `partialCoverage` when declared or parser-marked partial
sources are the only gaps in an otherwise answered read, or every failed source
declares `retireWhileFailed`. An agency with a declared partial source never reads
complete, so it sends no all-clear except a closed day's. Its other rows are retired instead: `absent_since`
marks the first such read in which neither the incident key nor the upstream ID
appears among active severe alerts, partial-source copies included. A later such
read at least an hour after that marks the row `cleared_silent`, and a
recurrence pushes again. A sighting or a complete live snapshot resets the
marker. Stale reads and temporarily partial reads, such as dropped entities or a
failed source without that option, change no markers and retire nothing. Only
these transitions write markers. A scheduled cycle runs this bookkeeping after
every agency has dispatched, with whatever query budget remains. A partial read
with no severe alert and no ongoing notice from a source that can push reads
subscriptions or deliveries only for this bookkeeping, because it shows a merged
notice, or, carrying `emptyBoard`, to hold rows. It then records the copies on
the rows that lack them, in the same deferred step and even when temporarily
partial, since a later read may show them apart. A dropped entity can also
change a merged alert's content key and send it again.

The app can also list notices from a `web` page that is failing to load, kept
from its last good read. The evaluator reads without them, so they never push,
count as present, or hold an all-clear.

Any other incomplete read is stale: `snapshot-not-live` means no sends or ledger
changes. Causes include a failed or unprovisioned source or advisory page
without `partialOnFailure`, a proxy's `Warning` for a last good copy, an
outdated board, an empty feed that should never be empty with no source beside it
that can push and no `authoritative` source that read cleanly. Check for these when the
app has alerts but the evaluator suppresses the snapshot.

The one ledger change on a stale read is an empty board from `emptyIsStale`
sources that all answered. It sends nothing and holds each delivered row,
station rows aside, by recording `lapsed_since`, as for a notice that has left
the feed. A notice published again then pushes again, and the held rows keep
their all-clears, which go out once no published notice reaches their target. A
notice that stays gone recovers on the next live read, even if it returned under
a new ID and then moved to another line. A second empty read rewrites nothing.

### Closed days

At an agency that records `statedClosures` or has a source declaring
`coverage: "partial"`, a day the whole agency is closed pushes on its day, from any
source. The closure must be recorded, or read from the operator's words by the
date reader: agency-wide, severe on the network and bounded to one local day. A
service calendar's `No Service` row for a date counts too. A manifest severe rule, a
stated effect, an open feed period, a short day, part of the service or another agency's
closure does not.
A proxy's last good copy of a partial source never pushes one.

The incident key comes from the date alone (namespace `stated-closure`), so new
wording, a new ID, a repost, a second source or a change of language never pushes that day
again. The row follows the rider to a new language, which sends its one all-clear. A
complete source's suspension for the same single day shares the key. A row pushed
earlier that day under the notice's own key moves to the date's key when it is read,
and so keeps its one all-clear. While a rider holds today's row, no other severe
network notice ending within a day pushes.

Only the clock ends a closed day. The row is neither held, retired nor cleared
before its day is over, even when the notice disappears or every source fails, so
an agency that has only failed reads is still evaluated. The row also keeps, in
`merged_alert_ids`, each closed day stated right after its own
(`stated-closure#date-<date>`), so an unread page at midnight cannot end a run of
closed days early. After the last of them the rider gets one all-clear.

The end of a closed day doesn't prove that service resumed, as the next day may have
none. So this all-clear, also sent for a recorded closure of some routes, depends on
the days the rider's line or route runs. A row for the whole agency counts
every line, route and station the rider follows here, and one that runs is enough:

| Timetable                                       | All-clear                                               |
| ----------------------------------------------- | ------------------------------------------------------- |
| Runs today                                      | Service resumed, or delays may remain on a partial read |
| Doesn't run today, may within 3 days of closing | Waits for a day it runs                                 |
| Doesn't run within 3 days of closing            | At once: the closure is over, check the schedule        |
| No days known, or none for today                | The same, at once                                       |
| Days known, but can't be read                   | Tries each run, then says that on the third day         |

`agencyRouteDays` reads these days only while such an all-clear is due. An agency with
files under `public/generated/gtfs-schedules/` uses those: no D1 query, at most four
asset reads per run, and none once an isolate holds them. Any other agency uses its one
row in the transit database's `route_service_days`, which the seed and the nightly
refresh fill from the feed's calendars. That costs one query of the run's 50 and one
billed row read. Without the table or the row, no days are known. A waiting row never
holds back a new push. A warning `AlertEvaluator: service days not read` marks a failed
read.

A closure the manifest records wins over either source, as calendars often list a holiday
as a normal day. The stored days leave out what would be a guess: a trip that first leaves
after midnight, which runs on the morning after its service day, and the every-day calendar
we write for a vendor that publishes none.

A notice corrected before its day pushes nothing. One withdrawn during its day sends
nothing either: a removed page does not prove that service resumed, so the rider
hears at the end of the day. If a later day of the run is withdrawn once the first has
pushed, the all-clear still waits for that later day to end. It can be late, never false.
Rows are recognised for 45 days.

The all-clear waits while a severe notice still reaches the rider, whichever source lists it,
and goes out once that notice ends or leaves its page. One kind of notice doesn't hold it:
`leavesRoutesRunning` marks a notice that proves only closed stops, as those can stay listed for
years. Every mention of a service, vehicle or line in it must be one that `ROUTINE_EN` and its
French and Spanish counterparts know, such as "stop closed on Route 5", so a wording nobody has
met leaves the all-clear waiting. If a plain stop closure holds one, add its wording there. The
mark is also absent when any wording may be a wider loss, a route is selected apart from its
stops, a line has at most one stop left open, more than 15 stops close, or a notice with no words
selects more than two stops. A marked notice still holds for a rider who follows one of its stops,
or who follows any station when it names a stop we can't identify. On a partial read, a pushed
notice holds unless every notice behind it is listed and marked; a row whose list of merged
notices is full always holds, as it may have dropped one.

Other severe notices push and end as any disruption does, but their all-clear follows the
same table when they state a closed day: a notice of an agency whose sources are all
complete, or one for some routes. `noticeClosedDay` marks those that name a closed day,
say there is no service, and last at most four days. The push keeps the date in the row's
`merged_alert_ids` as `closed-day:<date>`, which matches no published ID. A row sent
before a notice was marked keeps the ordinary wording. A notice withdrawn during its
closed days is cleared after the last of them.

An accepted request has a 60-second TTL. If the device is unreachable until after
that lifetime, the message may expire despite an `active_sent` ledger row. HTTP
acceptance is not a device receipt. See [RFC 8030 §5](https://www.rfc-editor.org/rfc/rfc8030.html#section-5).
Do not classify acceptance as successful display.

VAPID signing keys and subscription payload-encryption keys serve different
purposes. A subscription restricted to an old VAPID key is rejected by the push
service ([RFC 8292 §4.2](https://www.rfc-editor.org/rfc/rfc8292.html#section-4.2));
incorrect `p256dh`/`auth` can instead prevent decryption after acceptance. The
client compares the browser's actual `applicationServerKey` with the current
server key, using its local key record only when the browser cannot expose it.
Health checks wait for saved preferences to load. Hydration and reconnect
reconcile the existing browser subscription with the server; failed preference
mirrors receive three retries. Proactive/reactive healing and mirrors share one
queue and read current preferences before registration. Subscription writes
abort after ten seconds; a stored `policy_revision` rejects late older writes
and healing deletes. Atomic deletion retains a hash/revision tombstone so an
older insert cannot recreate the removed subscription. Browser operations also
have deadlines, and reconnect repeats a failed startup key check.
The notification adapter upgrades existing tables lazily
without deleting subscriptions. An old client cannot overwrite a versioned
policy; reload the current app to reconcile it.

A rewritten severe active alert with the same upstream ID is still outstanding
even if its replacement push fails. Neither recovery delivery nor closed-window
bookkeeping treats a changed headline as evidence of resumed service. Its row is
recorded as held, so the earlier wording can notify again if it returns.

A language change alone repeats no push. A row sent in another language still
suppresses its incident when the key is the same, as it is for a notice with no copy
in the new language, a declared identity or a Spanish copy. A notice translated into
other languages lists its other wordings, so a row keyed by one takes the new
language's key and keeps the key it was sent under in `merged_alert_ids` as
`sent-as:`, which its all-clear uses as its tag. A later edit in the new language
then pushes as usual. An agency that publishes each language as a separate feed
without a shared identity cannot be matched this way, so its notices push again.

After a language change, a row whose upstream ID the new feed still lists moves
to the new language instead of being retired, and sends its all-clear there. So
does a row whose incident ended while a severe copy or a severe equipment notice
still reaches it, and a held row while a severe notice or copy still reaches one
of its stations. Any other row in the previous language closes silently once its
incident leaves the
rider's feed, even if it had closed other rows for the same target, so no
all-clear may follow. That includes a station hold that ends on the first
complete read in the new language. A previous-language row kept because a severe
notice still reaches its target is recorded as held once its own incident ends,
so it cannot suppress that incident when it returns.

Push rejection state lives in `push_subscription_retry_state`, separate from
accepted delivery history. Each subscription has a consecutive retry count, a
consecutive hard-failure count, and a `retry_at` time. A rejected trips-only
send counts here only on a 429 or a `Retry-After`, a rejected rule-raised
one only on a `Retry-After`, which holds the wait without counting a retry (see
above). Every other
rejected send adds to the retry count and, with the exception below, waits: two
minutes after the first failure, doubling to a one-hour cap. A `Retry-After`
header on any rejected status, 503 included, can only lengthen that wait, up to
24 hours. An accepted push clears the retry state. Responses 429 and 5xx, plus
network errors and 408/425, retry with backoff and reset the hard-failure
streak. A 413 backs off the request but does not count toward subscription
pruning because it only proves that this payload was too large.

The exception applies to a late `push_owed` send, a repeat of an incident the
recipient already has a row for, and a held all-clear. When one of those is the
first consecutive failure, is transient (network error, 408, 425 or 5xx, never 429) and names no `Retry-After`, the next read may try again at once, so it does
not delay the recipient's next incident. It still counts, so a second consecutive
failure of any kind waits four minutes and later ones keep doubling. A first push
or a first all-clear waits from its first failure, including the retries of an
all-clear that was rejected. One failed send per recipient per agency read is the
most the evaluator makes; backoff usually makes it fewer.

404 and 410 are direct evidence that the push endpoint is gone, so the evaluator
prunes them immediately. Other endpoint-scoped 4xx responses count as hard
subscription failures, except 401 and 413. A bare 401 stays on backoff without
counting toward deletion because it indicates VAPID authorization, not a dead
endpoint. After five consecutive hard failures, spaced at two, four, eight, and
sixteen minutes, the evaluator tombstones and deletes that subscription. This
gives an endpoint roughly 30 minutes to recover or be reconciled before removal.
The count resets after a transient rejection or an accepted push. Explicit bad
VAPID/JWT response text is treated as a server credential problem: it backs off
without counting toward pruning and invalidates cached agency stacks at most
once every five minutes. A 401/403 status alone does not invalidate stacks.
RFC 8292 also uses 403 for a key that does not match one restricted
subscription, so generic or subscription-key-mismatch responses stay scoped to
that endpoint. VapidClient reads at most 2 KiB of a 401/403 body in memory to
recognize known bad-JWT responses, then discards it. It never logs or persists
provider response text.

Client VAPID-key requests time out after six seconds. Push transport requests
time out after ten seconds. Display text is shortened to keep the
encrypted body within 4096 bytes, while routing metadata remains intact
([RFC 8291 §4](https://www.rfc-editor.org/rfc/rfc8291.html#section-4)). Diagnostics
report status and timing only; the bounded credential check never logs response
text.

Recovery for a recorded line or route is silent when that target is no longer
a favourite, except for a route row while the rider follows a station that may be
on the route. Older station-matched deliveries may carry a line ID without the
station that matched. While any station favourite remains in that agency, those
line-only rows retain their prior recovery behavior because storage cannot
identify which station originally matched. Generic rows without a recorded line
or route remain eligible while any favourite remains in that agency, unless a
current disruption silences them.
