# Surface Transit topology reads and refresh

**Status:** Accepted

## Context

Surface topology (routes, stops, shapes, headsigns) is low-churn static data,
read on every nearby and route request. Cloudflare Workers Free allows 10 ms of
CPU per invocation, which streaming GTFS projection exceeds. Self-hosted and
Cloudflare deployments should follow the same policy wherever their runtimes
allow.

## Decision

### Reads are write-free

The shared read-policy kernel used by the D1, SQLite, and memory adapters serves
only stored topology. `getRoute` and `getRouteDetails` return `Option.none` on a
miss and never fetch, revalidate, or persist. Request traffic never writes
topology.

Each adapter has a bounded, per-agency in-process cache beneath the kernel that
reuses nearby candidates, route details, route metadata, and saved-route stop
membership for up to ten minutes. Writes do not invalidate warm entries, so a
warm read can stay stale for up to ten minutes after a refresh.

Shared logic lives in one place: NextBus route-config parsing in
`src/domain/nextbus/parseRouteConfig.ts`, revalidation and nearby-stop selection
in `src/domain/surface/revalidation.ts`, and arrival staleness and
approaching-vehicle ETAs in `NearbyTransit`.

### Writes are explicit

Topology changes only through the crawl and topology-source seam
(`surfaceStore/crawl`, `surfaceStore/topology`), sequenced by
`SurfaceTopologyRefresh`. A crawl submits each complete route to the
agency-bound `SurfaceTopologyWriter.reconcileRoute`, which validates it,
compares it with the stored projection, and writes the minimal change in one
atomic batch. An equivalent route returns `unchanged`; an empty direction map
returns `source-absent`. Missing directions do not delete stored ones, and empty
polylines keep stored geometry.

GTFS seed agencies share `projectGtfsTopology`, which streams CSV entries, and
the incremental reconciler described in
[ADR-0009](0009-two-database-storage-topology.md#incremental-seeding). Invalid
or incomplete projections fail before committing, leaving stored topology in
place. `topology_meta.last_sync` records the last successful refresh, changed or
not, so a publisher that stays unreachable can be told apart from an unchanged
feed.

### Weekly refresh

Agencies with `staticTopology.source: "seed"` are checked once a week.
`assignTopologyWeekdays` gives each a stable weekday from agency-ID hashes with
least-loaded collision resolution; changing the registered set can rebalance
assignments. Each day at 04:00 UTC the refresh selects that day's agencies and
skips any whose topology is under seven days old. One agency's failure does not
stop the others; it retries at its next weekly opportunity.

- **Cloudflare**: Workers run only alert crons. `scripts/refresh-topology.ts` is
  a portable Bun job that reads an explicit Wrangler configuration and refreshes
  remote D1 directly. Any host that can run Bun on a schedule can use it. This
  repository's Forgejo workflow does not: its asset job applies feeds to D1, as
  described below.
- **Self-hosted**: `SurfaceTopologyScheduler` arms a timer for the next 04:00
  UTC opportunity through the explicit startup hook, with one cycle in flight.
  Importing the server starts no timers, and missed runs are not caught up.

See [refresh setup](../deployment/topology-refresh.md) for credentials and
scheduling.

### Initial seeding and map artifacts stay manual

An empty store reports `needs-seed` without fetching or writing. The manual
seed workflow populates new agencies and is the emergency path for changes that
cannot wait a week. See
[adding an agency](../agency-reference/topology.md#seeding).

Schedule packs and alert identities follow the feeds and need no curation, so the
Forgejo workflow regenerates, commits, and deploys them unattended. It deploys
only on top of the live commit; see
[generated schedule assets](../deployment/topology-refresh.md#generated-schedule-assets).

The weekly refresh moved D1 to a new feed without regenerating the compiled
`stationIndex` or regional interchanges, and before the feed took effect, while
the asset job published that feed's alert identities on another night. D1 and
the station data realtime trip IDs are matched against could disagree for up to
a week. The Forgejo asset job therefore applies every agency's new feed, `seed`
or NextBus topology alike, once its first service day has begun in the agency's
time zone, since realtime trip IDs switch then. Until then it keeps the
committed alert identities and records the pending feed, and hourly morning
runs from 07:00 to 11:00 UTC apply it near 03:00 local time. It regenerates the
`stationIndex`, commits only the interchange changes the feed causes, publishes
the matching alert identities, and writes D1 once production runs that commit.
Each run reads the account's D1 writes that UTC day from the analytics API and
admits writes only while they stay under a daily cap (80,000 of Workers Free's
100,000 by default, higher on Workers Paid),
less a reserve for notifications and the writes due pending feeds need. An
unreadable count admits at most 10,000. A feed that does not fit is recorded as
waiting and goes first in the next run; a second deferral, a deferral on a later
day, or a committed calendar about to end, fails the job. Manifest indexes are rebuilt with
the seeder's module and committed with the station data; an index or station list
that would lose more than a third of its entries is held back, and fails the job
for a person to look at from the third night.

Deployments that run the weekly refresh without the asset job keep the manual
path. Moved-stop warnings print the old and new coordinates and these commands:

```sh
bun scripts/seed.ts --agency=<id> --db=sqlite
bun scripts/seed.ts --interchange-only
```

Review, commit, and deploy the generated artifacts.

## Consequences

- Self-hosted and Cloudflare deployments share the read kernel, warm cache,
  writer, and seed path. They differ only in what schedules the weekly refresh.
- With the asset job, topology changes reach riders on the feed's first service
  day. When D1's daily allowance is spent they wait for the next run, which
  fails the job if it cannot apply them either. With the weekly
  refresh alone, they reach riders within a week. A manual seed applies them
  immediately. Either way, warm caches add up to ten minutes.
- Unchanged topology costs no database writes.
