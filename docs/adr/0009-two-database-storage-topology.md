# ADR-0009: Two-Database Storage Topology

## Status

Accepted

## Context

Schematic serves many agencies from one deployment. Storage must:

1. Stay within Cloudflare Workers' limit of six simultaneous D1 connections per
   request, however many agencies are registered.
2. Let a contributor add an agency without provisioning a database, editing
   `wrangler.jsonc`, or configuring new bindings.
3. Support spatial and interchange queries across agencies in SQL.
4. Keep self-hosted backups and volumes simple.

## Decision

1. **Two databases**:
   - **`DB_TRANSIT` (`transit-status-db`)** holds all agency static topology
     (`routes`, `stops`, `route_shapes`, `route_stops`,
     `route_direction_trips`, `route_trip_terminals`, `route_service_days`,
     `topology_meta`, `seed_topology_meta`).
   - **`DB_NOTIFICATIONS` (`push-notifications-db`)** holds push subscriptions,
     the delivery ledger, delivery claims, scheduler cursors, and the evaluation
     lease.
2. **Agency scoping**: every topology table has an `agency_id TEXT NOT NULL`
   column and a composite primary key such as `(agency_id, id)`. Queries and
   writes are scoped by `agency_id`.
3. **Self-hosting mirror**: self-hosted deployments use flat SQLite files,
   `DATA_DIR/transit.db` and `DATA_DIR/push-notifications.db`.
4. **Lazy schema provisioning**: tables are created on first access with
   `CREATE TABLE IF NOT EXISTS`, and new columns are added after checking the
   existing table.

### Incremental seeding

`surfaceStore/seedSync.ts` owns the comparison and mutation plan for SQLite,
local D1, remote D1, and automatic static GTFS refresh. Keys are `agency_id`
plus the table's identity. The reconciler upserts only new or changed rows and
deletes only keys absent from the complete incoming projection, so other
agencies' rows are never touched. SQLite and local D1 commit the delta through
one batch; remote D1 submits it as one rollback-capable Wrangler SQL import.

`seed_topology_meta` stores the archive/configuration hash and per-table hashes.
Automatic refresh uses them to skip unchanged input and tables. Manual seeds and
D1 transfers set `verifyDestination: true`, bypass the hashes, and compare the
actual destination rows, so an emergency seed can repair corrupted rows. A no-op
sync writes nothing; automatic refresh then stamps `topology_meta.last_sync`, so a
publisher that stays unreachable can be told apart from an unchanged feed. Initial seeds write the full selected topology; later runs
write only the delta and required metadata, so operators should monitor actual
D1 rows written.

Automatic refresh never populates an empty agency partition; it reports
`needs-seed`, and manual seeding is the initial-population and emergency path.
Scheduling is described in
[ADR-0005](0005-surface-topology-reads-and-refresh.md). Alert payloads are
transient in the Workers Cache API or daemon memory and are never stored.

### Alert identity lookups

Alert fetching and decoding perform no D1 queries. Static GTFS identities used
for short-name/stop-code resolution, shared-feed membership, and optional
trip-to-route enrichment are generated during manual seeding. The deployment
contains a server-only catalog and immutable, content-addressed JSON assets.
Cloudflare reads them through the ASSETS binding; self-hosted Bun reads the
same deployed static files. There is no database fallback for alerts.

Station and surface departures treat the same trip index as a cache in front of
D1 for trip routes and directions. The refresh job runs daily but refreshes each
agency about weekly (ADR-0005), while the index changes only on a seed and
deployment, so trips missing from the index (or every trip, when the index fails
to load) resolve in D1, and the database is skipped for route and direction
lookups when the index covers every trip. Trip terminals are not indexed and are
always read from D1, memoized per isolate. Their rows carry each trip's direction
group, which outranks the index because trip IDs can move between feed versions.
Static route joins are likewise dropped when the realtime feed contradicts them
and other trips on that feed route agree with static route IDs.

Scope files contain only route and stop identities plus unambiguous cardinal
directions. Trip indexes use 32 hash partitions per agency; a lookup reads only
the partitions named by its trip IDs. The resolver checks byte counts, SHA-256,
and schemas before caching. Cache storage, file sizes, concurrent reads, and
read deadlines are bounded. Artifact generations participate in the decoded
feed cache key, so a deployment cannot reuse results resolved against different
static identities.

Missing required membership fails only its dependent source. Other successful
sources remain visible as stale. Optional trip enrichment failures preserve the
original alert with unresolved scope. Selectors naming an explicit foreign
agency are excluded. A selector without `agency_id` is excluded when its route
or stop is absent from the pinned membership, or when it names only a trip
absent from the pinned trip index. Foreign trips are absent from the index by
definition, and shared feeds routinely publish such selectors, so retaining
them would leave the source permanently stale. The accepted tradeoff is that an
unattributed selector for this agency's own route or trip newer than the
deployment is dropped until the next seed and deployment. A selector naming this
agency explicitly is kept even when its route is newer than the deployment.
Notification subscription and delivery
operations still use DB_NOTIFICATIONS; nearby, departure, and topology queries
still use DB_TRANSIT.

Automatic database refresh does not publish static assets. Refresh these
identities with a manual SQLite seed and deploy the generated catalog and
assets together. They remain pinned to that deployment until the next one,
just like generated schematic station identity. New trip IDs remain unresolved
until then. Shared-feed membership changes require a new seed and deployment.

### Per-trip terminals

`route_stops` holds one canonical trip per route and direction for map geometry
and approximate ETAs. It cannot say where every trip ends, so
`route_trip_terminals` groups trip IDs by agency, route, direction, final stop,
and final stop sequence, in chunks of at most 2,000 IDs.

Nearby and station boards share `isTerminatingPrediction`. A known trip's final
call is excluded, even at an intermediate schematic station; earlier calls on a
loop stay boardable. When realtime omits stop sequences, the terminal stop ID is
the evidence. A trip missing from the lookup keeps its live prediction.

### Notification delivery

**Incident identity.** `alert_deliveries` rows are addressed by
`(agency_id, alert_id, subscription_id)`. Dedupe and recovery use an incident
key, because publishers change upstream IDs between fetches:

- By default the `v1-` key hashes agency, kind, severity, sorted attribution,
  and normalized title.
- A source in a `languageGroup` can declare an `incidentIdentityPattern`. Its
  `v2-` key uses only agency, language group, and the captured operator
  identifier, so translated variants share dedupe and recovery state.
- A notice rated severe only by a `raisesOnly` rule gets a key ending `-w`, so
  it never marks a notice severe without that rule as already sent. Its `v1-`
  hash also covers the description: such rules rate wording, and operators reuse
  headlines for different news. A rewording pushes again.

One incident may occupy several rows. The evaluator sends one push per key per
pass, and at most one all-clear per key and per line or route. Only
`active_sent` rows without `lapsed_since` suppress delivery, so an incident that
ends and recurs pushes again.

**Recovery.** A complete live snapshot updates incident state even when a
subscriber's commute window is closed. A delivered incident that has ended by
then becomes `cleared_silent`, with no recovery push, which releases dedupe for
a later recurrence. Recovery requires both the incident key and its upstream ID
to be absent from the current severe set; a headline rewritten under the same ID
is not an all-clear. Stale or unavailable snapshots neither dispatch nor change
the ledger. Transport failures leave the delivery unchanged for retry.

**Held rows.** An all-clear must not announce service that is still disrupted,
so a row that has left the severe set can stay `active_sent`:

- Its notice is still published under any upstream ID the row records, merged
  copies included, and has not ended: it now rates below severe, names only
  trips, or had its start postponed.
- Another severe notice, or a held one, still reaches its line or route. The row
  is instead closed as `cleared_silent` when another outstanding row for that
  target will send the all-clear.
- A severe notice reaches a station on that line or route that the recipient
  follows or has favourited with it, even if the notice names no line or route.
  This hold never closes the row.

A held row records `lapsed_since`. It still owes an all-clear, but no longer
suppresses a push, so the incident notifies again if it turns severe again.

**Rule-raised notices.** A `-w` delivery is additive: its row is named
`raised:<upstream ID>`, so it never replaces, suppresses, holds or answers for
another incident's row, trips-only row, station row or debt. Its push, all-clear
and ledger writes run after everything else every agency in the run does, on what
is left of the budgets, under the start limit trips-only sends have: counted from
the tick, and zero where the slow cron also fires. So does reading the rows of a
recipient held only by such rows or debts: they take no page place and are never
promoted. A rejected one counts no retry or failure; the recipient's other pushes
wait only for as long as the push service's `Retry-After` says. It is never owed:
a later read sends it while its notice is listed. Ordinary rows read the notice as
the rules without `raisesOnly` do, with one difference: while it is severe and
reaches what their all-clear names, that all-clear waits.

An all-clear sent while another current disruption may still affect its target
says that delays may remain instead of reporting normal service.

A row records at most 32 merged IDs and drops one only after complete reads have
lacked it for five minutes. A full list holds while any notice is ongoing.

Some publishers repeat a notice about one trip for each of its stops. Copies equal
in all but ID and stop fold into one notice before interpretation, when they name
too few trips to ever rate severe, so no push depends on them. The notice's ID is
a hash of what the copies share. A row sent under a copy's ID stays held while any
copy is listed, and records only the shared ID, so dozens of copies never fill its
list.

**Concurrent writes.** One evaluation run at a time owns the ledger. Workers
cadences and isolates overlap, so a run holds a single lease row beside the
recipient cursors, taken by conditional update in the query that reads its
cursor and freed in the one that advances it, and skips its tick if it cannot
take it after waiting. A waiting slow run takes priority over fast ones, so the
slow cadence cannot be starved. A commute window open when the tick fired stays
open for that run, however long it waited. The lease expires after five minutes
and a run starts no send after four. A Durable Object would add a second binding
and deployment step for the same guarantee, and a row in the delivery claim
table would write its indexes too. A self-hosted process already shares its only
cycle in flight. Each row also carries a revision: a batched write based on an
older read holds a row it would have closed, and keeps the held state and merged
IDs of both copies.

**Owed pushes.** A severe push kept back by backoff, a rejection, a refused
claim or an exhausted query budget stays in the ledger as `push_owed` until it
is sent or its notice leaves, so a rider receives it late instead of losing it.
A late push never quotes wording that has moved off the rider's target.

**Subscription write ordering.** Subscription updates and healing deletes carry
a monotonic browser `policyRevision`, persisted in LocalStorage and advanced
before dispatch. SQL accepts an update only when its revision exceeds the stored
one, and a delete only removes a subscription whose revision is no newer. Deletes
record a tombstone keyed by the endpoint's SHA-256 hash and revision, so a late
insert cannot resurrect the subscription. Evaluator pruning of expired endpoints
is unconditional.

**Ownership.** Subscriptions are keyed by their browser-issued endpoint, which
acts as a bearer capability: anyone holding it can change or delete the
registration. Endpoints must stay private and are never logged. Proof of
possession is not implemented. Subscriptions idle for 365 days and tombstones
older than 365 days are pruned.

**Recipient rotation.** Workers persist one monotonic recipient cursor per cron
cadence. Each invocation selects at most 50 interested or recovering recipients,
finishes the first recipient's agency before starting others concurrently, and
advances by the number of recipients that finished (at least one). The advance
shares its query with the lease release, and its condition stops a run that
outlived its lease from advancing a position another has moved. Agency and
locale priority follow the cursor, so a slow source cannot starve the same
recipients every run.

**Delivery claims.** Before contacting Web Push, an invocation claims the
delivery in `alert_delivery_claims`, keyed by agency, subscription, incident
key, and locale scope (`v2-` identities share one cross-locale claim). Claims
are separate from `alert_deliveries`, so a pending claim never counts as
delivery or recovery. Outcome writes and releases are conditional on the
claim's owner token. The lease is 30 seconds, three times the push transport
deadline. Rejected, failed, or deferred attempts release their claim. HTTP and
D1 cannot share a transaction, so delivery is at-least-once: a worker that exits
after Web Push accepts a message but before recording it can resend after the
lease expires.

**History retention.** The evaluator reads only `active_sent` and `push_owed`
rows. Active rows have no age limit, except a held row for a rider whose
schedules can never open, which closes silently after eight days. Owed rows close
silently after eight days. `cleared_sent` and `cleared_silent` rows record `terminal_at`
and are pruned 30 days later by the daily cleanup, using a partial index on
terminal rows.

## Consequences

- Adding an agency needs no `wrangler.jsonc` or database changes.
- A Worker uses at most two D1 bindings regardless of agency count.
- Initial seeds count fully against D1's daily row-write quota; refreshes cost
  only their delta.
