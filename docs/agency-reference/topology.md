# Topology and seeding

Part of the [agency guide](../add-an-agency.md). Surface routes, stops, and
shapes live in the shared transit database (`DB_TRANSIT`), partitioned by
`agency_id`. A new agency needs no new database and no `wrangler.jsonc` edit.
Agencies without static surface topology omit topology feeds.

## Alert identity artifacts

Manual seeding also generates `src/generated/alert-identities.json` and
`public/generated/alert-identities/` for alerts that need static identity.
Commit these generated files together. Do not edit them by hand. They replace
runtime database lookups for shared-feed membership, stop-code/route-name
resolution, and trip-only alert selectors.

Trip identities are split by a hash of the trip id into 1 to 32 partitions,
recorded as `tripBuckets`. Seeding picks the fewest that keep each under 64 KB,
and stops at 32 for an agency too large for that. An agency whose
[schedule packs](#static-schedule-assets) would not fit beside them in one
refresh's reads gets fewer, larger partitions, none over 384 KB. A lookup reads one
asset per partition it touches, and each read is a platform subrequest, so a
feed that names most of an agency's trips reads them all. Few partitions keep
that cheap; [static schedule packs](#static-schedule-assets) share the same
budget, and `deploy:check` fails an agency whose packs and trip partitions
together pass what a cold refresh may read (32), or the 8 MB asset cache.

To rebuild them from an already seeded local SQLite database without downloading
feeds or contacting D1, run `bun run alerts:index`. Use `--agency=<id>` to update
one agency. `bun run alerts:index:check` verifies deployment completeness and
file integrity without database or network access; `bun run deploy` includes
this check.

The nightly asset job applies a new feed's static assets, station data and D1
rows together once the feed takes effect; see
[generated schedule assets](../deployment/topology-refresh.md#generated-schedule-assets).
It also rebuilds the indexes some agencies keep in their manifest, and holds
back, as an error, one that would lose more than a third of its entries.
Without that job, run a manual SQLite seed and deploy after GTFS identity
changes, because the weekly database refresh does not update deployed static
assets. A newly introduced trip stays unresolved in alerts until deployment, while
departures fall back to D1 for trips the index lacks; shared-feed route/stop
membership likewise uses the deployed GTFS version. Self-hosted builds need the
catalog and matching static files from the same build, including when SQLite
is seeded separately after building.

## Station identity

Every station in a schematic has an explicit, stable, agency-local lowercase
kebab-case `id`. Once published it's immutable: display names can change for
corrections or translations, the ID can't. Schematic IDs belong to the
repository, so never copy GTFS parent or platform IDs into them.

- `sequences`, `cornerInsertions.stationId`, and `stationAliases` values use
  schematic IDs.
- The station index keeps the feed's value in `id` and links the schematic value
  in `schematicId`.
- Only the seed ingestion adapter may normalize feed names. It rejects ambiguous
  matches and keeps the canonical display name.
- A station grouping several feed stops (a bus terminal with stops on both
  sides, or a nearby stop joined by a `code:` alias) gets the schematic ID as its
  `stationIndex` `id`, with the union of stops as `platformIds`. A station
  matching exactly one stop keeps that stop's ID. Its card lists a trip calling
  at several of those stops within five minutes once, at the earliest call; a
  circuit's later pass through the station stays a separate departure.
- Join stops that share no name with a `code:<stop_code>` alias, which matches by
  code and never by name.
- List a nearby street stop's departures on a station's card without making it a
  platform: add `"code:<stop_code>"` or `"id:<stop_id>"` to `departureStopAliases`.
  The seed writes the stop to the entry's `departureStopIds` and its routes to
  `departureRouteIds`. Alerts never resolve to the station through that stop, so
  a stop-only `NO_SERVICE` there keeps its own severity instead of reading as a
  partial closure of the station. An alias that matches no stop, or more than
  one, fails the seed. A card's alerts still come only from its platforms, so a
  notice on a departure-only stop shows on its own, not on the card. The stop's
  routes join the entry's `departureRouteIds`, which push reach and the
  partial-platform softening both read, so a route that only boards at a
  departure-only stop is no longer covered by an alert naming the other routes.
  Only GTFS-RT trip feeds read `departureStopIds`; the seed rejects the field
  beside a network document or ferry boards, and other station-board sources
  ignore it.
- Interchange references are `{ agencyId, stationId }` pairs. `stationName` is
  display text and may stand alone on a mapless or feed-only endpoint;
  actionable map endpoints need `stationId`.

Agencies serving only rail or streetcar stations retain undrawn served stations
in the generated geographic index, with their own feed platform IDs and boarding
routes. A stop served only by the agency's buses is left out. These entries
resolve departure destinations and advisory station names but have no
`schematicId`, so they do not become map navigation targets.

When drawing from a PDF, review every ID by hand, especially punctuation,
directional suffixes, parentheses, ampersands, and duplicate names.

A schematic is a declared network, not a stop map. Add a bus station when the
schematic represents that bus network, with normal line membership, sequence,
and identity. Never add an isolated bus point just so an interchange can
navigate to it. Leave an off-network endpoint without a schematic ID; never
invent one or reuse a feed ID. Interchange seeding keeps its `feedStopIds`, so
its departures still appear in a peer agency's station card without map
navigation.

## Static topology options

`createAgencyProvider({ manifest, schematic })` wires topology, realtime,
snapshot, and stations directly from JSON. Set `staticTopology.source` to
`"nextbus"` or `"seed"`. Seed-managed agencies never try a NextBus crawl. A
NextBus agency names its slug in `staticTopology.agencySlug`, which may differ
from the repository ID.

**`routeIdField`.** Set it to `"short_name"` when the GTFS uses versioned route
IDs that differ from stable line designators. The seeder then uses
`route_short_name` as the canonical ID. Check `routes.txt` first: if
`route_id` and `route_short_name` match on every row, omit the field. Nothing
fails when you choose wrong. The schematic just drifts from the seeded catalog,
because every route id in `sequences`, `routeLineMap`, and
`popularSurfaceRoutes` matches against the folded id. The fold lives in
`src/infrastructure/gtfs/staticTopology.ts` and applies to manual seeds and
runtime refresh alike.
Before you change it for an agency riders already use, add each old ID and its new one to
`src/agencies/renamed-route-ids.json`, or their saved routes stop matching.

```json
"staticTopology": {
  "source": "seed",
  "routeIdField": "short_name",
  "feeds": [{ "url": "https://example.test/gtfs.zip", "cacheFileName": "agency.zip" }]
}
```

**`routeShortNames`** (top-level manifest field) maps canonical route IDs to
labels checked against the operator's current rider tools. It changes display
labels only; IDs and trip membership still follow `routeIdField`. Station and
departure chips show the label while interactions keep the canonical ID.
Include off-schematic routes, since they can serve a drawn station. Changing the
map invalidates the stored archive hash.

**`ignoreFeedRouteColors: true`** with `defaultColor` and `defaultTextColor`
replaces a placeholder `route_color` (such as `000000`) on every route.
`defaultColor` is also the agency brand colour, so use one the operator uses.

A feed whose `route_text_color` repeats its `route_color` keeps the route
colour and takes a contrasting label colour instead; no setting is needed.

**`useParentStationNames: true`** names each platform stop after its parent
station (`location_type` 1). Use it when platform `stop_name` values are only
track or bay labels, such as `1` or `Lead`, which would otherwise label nearby
cards, route stops and interchanges. A stop without a parent keeps its own name.

**`sourceAgencyIds`** selects raw `routes.txt` `agency_id` values from a shared
multi-operator archive. Selection happens before ID folding and limits the
seeded routes, trips, stops, and shapes. Realtime vehicles and departures then
join only the selected operator's trips; unknown trips stay unassigned. Alerts
keep published scope at shared facilities and exclude foreign-agency selectors,
including unattributed routes, stops, and trips outside deployed membership. An
unattributed selector for this agency's own route newer than the deployment is
dropped until the next seed and deploy; naming `agency_id` keeps it. Departures
resolve trips missing from the deployed index in D1; alerts never query D1. Seed
before verifying these paths.

**`requestProfile: "browser-navigation"`** on a feed downloads the archive with
the headers of a browser page load. Use it only for an operator's officially
published download that bot detection refuses without them. Seeding, the
portable refresh job and self-hosted refresh all honour it, with GET only, so a
manual seed downloads the archive each time instead of probing with HEAD. Under
Bun the download runs through `curl` (with HTTP/2), because bot detection can
refuse Bun's TLS handshake whatever headers it sends; the host needs `curl` on
`PATH`. A refused refresh logs the HTTP `status`.

**`archiveLink`** on a feed is for an operator whose archive moves to a new address with each
upload. `url` is then the page that links it, and `archiveLink` is how the archive's address ends,
such as `"NICE_GTFS.zip"`. Seeding and every refresh read the page first, then the archive. The page
must link exactly one such address on its own site, or the download fails like any other. It takes
no `auth` or `requestProfile`.

**`auth`** on a feed sends a key with the download, declared as for a
[realtime feed](realtime-feeds.md). It takes a `header`, or a `query_param` where
the host refuses headers, always with a `secretName`. A `token_login` archive is downloaded by POST,
without a HEAD probe. The nightly jobs and `--db=remote` use the deployed app's stored login, and a
local seed keeps its own in `transit.db`. The declared `url` never
holds the key: it is added as the request is sent, and errors and responses
leave without it. `requestProfile` is refused, as its curl arguments would show
the key. Without the key the download fails before any request and the agency is
skipped or held back; other agencies are unaffected. Redirects are refused, so
the key never reaches another host. Every host that seeds or refreshes the agency needs the key.

**`stationTimetables`** on a feed builds its archive from an operator's station
boards instead of downloading a GTFS; see
[station timetables](realtime-feeds.md#station-timetables).

**`includedRouteIds`** takes only the listed raw `routes.txt` route IDs from a
shared static and GTFS-RT feed, so a route the publisher adds later stays out
until the manifest lists it. Prefer it to a deny list when the agency runs a few
of the feed's routes. Seeding and published schedules keep only those routes and
their trips, stops and shapes, narrowed further by `modes`, `sourceAgencyIds`
and `excludedRouteIds`. The station index keeps only seeded stops and their
parents. The train-map index applies the three route lists to rail routes
(`route_type` 2) rather than `modes`, and still lists every coded stop. Realtime
vehicles and departures join only seeded trips. GTFS-RT alerts, protobuf or
JSON, drop selectors for excluded and unlisted routes, other trips and other
stops, and drop an alert with none left; a selector naming a listed route
survives before the seed admits it. Alerts with no selectors stay. Without
`sourceAgencyIds`, operator-wide selectors also stay. Seed before verifying
these paths. Other alert parsers are not route-filtered.

**`excludedRouteIds`** drops raw route IDs, with their trips and exclusive
stops, before folding. Use it for booking-only or non-service routes, and record
the rider-tool evidence for each one.

## Seeding

```sh
bun scripts/seed.ts --agency=<id> --db=sqlite
```

This downloads the official feed, seeds `data/transit.db`, and regenerates the
schematic's `stationIndex` when `stationService` is declared. Other targets:
`--db=d1` (local Miniflare D1), `--db=both` (both local targets, the default),
and `--db=remote` (the configured remote `DB_TRANSIT`). Pass a target
explicitly. The seeder derives route types from `modes`, builds canonical
shapes, and scopes writes by `agency_id`.

The seeder groups feed stops onto `sequences` stations. When a feed name doesn't
match a schematic name, add a `stationAliases` entry (`"feed name" → station id`),
or `"code:<stop_code>" → station id` for same-named stations. When a feed
omits public stop codes, `"id:<stop_id>" → station id` selects the exact feed
parent or top-level stop before code and name aliases. Its child platforms
keep that parent identity. The scheduled refresh writes `"stop:<stop_id>:<name>"`, which
matches one stop only while it has that name, ignoring case and punctuation. The same feed and
manifest always produce the same `stationIndex`. Follow the
[generated-data standards](../../CODING_STANDARDS.md#generated-station-data) for
field ownership.

All writes go through one keyed reconciler: manual SQLite, local D1, remote D1,
and automatic refresh. Only new, changed, or removed keys mutate rows. An
unchanged destination writes nothing, not even freshness metadata. Moving one
stop writes one stop row plus `seed_topology_meta` and `topology_meta`. Manual
seeds set `verifyDestination: true` and compare real rows despite matching
hashes, so they can repair corruption.

## Weekly refresh

- **Cloudflare** runs a portable external Bun job, scheduled daily at 04:00 UTC
  by a cron host. GTFS projection can't fit the Workers Free 10 ms CPU budget,
  so Workers keep only the alert crons. This repository's Forgejo workflow
  runs the nightly asset job instead, which updates D1 with the station data.
  See [portable refresh setup](../deployment/topology-refresh.md).
- **Self-hosting** runs its own `SurfaceTopologyScheduler` timer against local
  SQLite.
- Both drivers give each seed agency a stable weekday and a seven-day TTL. Fresh
  agencies skip; a failure doesn't stop the others and retries next week.
  Startup never refreshes everything or catches up missed runs.
- Refresh never populates an empty store. It logs `needs-seed` and stops. Use
  the seed command for the first population, urgent updates, and repairs. The
  weekly refresh (the self-hosted timer or `scripts/refresh-topology.ts`)
  advances `topology_meta.last_sync` even on an unchanged check, so there it
  dates the last successful refresh. The Forgejo asset job, which replaces the
  weekly refresh in this repository, writes D1 only when a feed changes, so
  there `last_sync` dates the last feed change.
- Until the first seed lands, an agency's route catalogue answers 503, its
  nearby and saved boards fail as unavailable, and station cards without
  departures report stale, instead of serving a fresh empty list. A seeded
  agency with nothing running keeps its normal empty state, and an unreachable
  store never marks one unseeded.

Each downloaded feed is checked for the last date its in-scope trips run, from
`calendar.txt` end dates and `calendar_dates.txt` additions. Both drivers (and a
manual seed) log a warning with the agency, that date and the days left once it
is 14 days away or past, even when the archive is unchanged. A skipped agency
downloads nothing, so it logs nothing. `deploy:check` prints the same warning for
agencies with [static schedule assets](#static-schedule-assets), whose committed
catalog records their service dates; no other committed data has them. The
warning never fails a refresh or deploy.

Refresh doesn't rewrite the compiled `stationIndex` or `interchanges.jsonc`.
When logs report moved stops, regenerate, review, commit, and deploy:

```sh
bun scripts/seed.ts --agency=<id> --db=sqlite
bun scripts/seed.ts --interchange-only
```

## Remote seeding

For first-time production topology, run
`bun scripts/seed.ts --agency=<id> --db=remote` after the agency is registered
and its static feed has been checked. It uses the configured `DB_TRANSIT`
binding; credentials and remote setup are in the deployment guide.

Budget D1 writes from Cloudflare's count, not the seed's. The seed reports
logical row mutations, but D1 bills each index entry as another row: about three
per stop, two per route stop, one per stop route, and two or three elsewhere.
Before a remote seed, estimate twice the agency's local mutation count (three
times on a database not yet
[migrated](../deployment/topology-refresh.md#migrate-an-existing-remote-database)),
and compare it with `rows_written_24h` from
`npx wrangler d1 info transit-status-db` against the plan's daily limit. Remote
seeds run through `wrangler d1 execute --file`, so they don't appear in
`wrangler d1 insights`.

A remote seed refuses an agency whose estimate is over 100,000 writes and
submits nothing. On Workers Paid, pass `--d1-budget=<writes>` for that agency
once the month's allowance has room.

## Multiple feeds and versioned identifiers

Use a static feed's `idNamespace` when its IDs can collide with another feed
from the same agency. Declare the same namespace on its GTFS-RT vehicle,
trip-update, and alert sources. Core prefixes route, trip, stop, shape, and
vehicle identities before matching them. Public stop codes remain unchanged.

`stripIdPrefixPattern` removes a leading static board prefix before namespacing.
Patterns are anchored Unicode regular expressions. For example,
`^\p{L}+[0-9]{2}` handles letter month abbreviations followed by every two-digit
year. Calendar service IDs retain their board prefix, so two boards' calendars
cannot accidentally merge. `stopIdRewrite` (`pattern`, `replacement`) rewrites
only stop IDs and parent stations at ingest, so an operator renumbering such as
`0:1005` for `1-1005` keeps the stored IDs, station index and interchanges stable
without a full reseed. It runs after prefix stripping and namespacing, replaces
the first match only, and never touches `stop_code`. A seed fails when two
platforms rewrite to one ID, unless both rows have the same `stop_code` and name: the operator then
published one stop twice, the seed keeps one stop at the later row's position, and it lists the
routes of both. Broward's timetable adds `_Merged_2` to IDs its trip feed states without it. A parent station that rewrites to its own
platform's ID is stored as no parent. Realtime stop IDs are not rewritten, so
use it only for agencies without trip-updates feeds, to reach the IDs a trip-updates feed
already states, or paired with `stopIdOverrides`. RTC has no trip-updates feed, so its station-departure
requests accept either ID form through `requestStopIdPattern`
([local-time and stop-code boards](realtime-feeds.md#local-time-and-stop-code-boards)).
Declare `stopIdRewrite` for a feed's changed stop-ID format rather than reseeding
under new IDs. `routeDirectionIds` supplies explicit direction IDs
for raw routes when the static feed has direction-specific routes but omits
`direction_id` from trips. `stripTripIdSuffixPattern`
(such as `_M\d+$`) files each trip's direction, final stop and headsign without that suffix,
so a live trip carrying another suffix finds them. Trips that differ only by it stay
separate in the timetable, with their own service days and times. A fact they disagree on
is left out. Declare it on the [trip feed](realtime-feeds.md#gtfs-rt-quirks) too.
`stripRouteIdSuffixPattern` (such as `-\d{5}$`) is for a publisher that adds a version to every
route ID and changes it with each service change, as in `18-13207`. Every file is then read
as route `18`, so the station index, saved routes and alerts stay valid, and a service change rewrites only
what changed. Two versions of a line in one feed become one route, so check that the plain IDs are
distinct. Declare it on the [Swiftly feed](realtime-feeds.md#swiftly) too when its route IDs carry the version. Prefer it to
`routeIdField: "short_name"` when some routes have no short name.
`additionalRouteTypes` admits published extended GTFS
route types alongside the agency's declared modes. Codes 100 to 117 read as rail.

`stopIdField: "stop_code"` stores each stop under its public `stop_code` instead of its `stop_id`,
in every file of that feed. Use it when the live source names stops only by the code, so
departures, next stops and alerts join without a map. A stop without a code keeps its `stop_id`.
The seed fails when two stops share a code. `stationAliases`, interchange `feedStopIds` and other
settings that name a stop then use the code too.

## Static schedule assets

A trip feed that declares `predictionTimeSource: "static-with-delay"`, `untrackedTrips: "timetable"`,
`timetableRouteIds` or
[`scheduleOnlyPredictions: "drop"`](realtime-feeds.md#gtfs-rt-quirks) reads the
timetable at request time, as does any feed with `timetableDuringOutage`, a stop board with
`untrackedTrips: "timetable"`, and a [Swiftly feed](realtime-feeds.md#swiftly) with
`untrackedTrips: "timetable-unnamed"`. Manual SQLite seeding then publishes
`src/generated/gtfs-schedules.json` and immutable assets under
`public/generated/gtfs-schedules/`. Commit and deploy both together.
`bun run deploy:check` verifies completeness, hashes, byte limits, and scope.
Publication covers the same routes as topology seeding, so routes outside the
agency's `modes`, `sourceAgencyIds`, `includedRouteIds`, or `excludedRouteIds`
get no pack entry. Seeding an agency that no longer reads the timetable retires its
catalog entry and packs, and only ever removes files under
`public/generated/gtfs-schedules/`.
Routes stay keyed by raw `route_id`. Under
[`routeIdField: "short_name"`](#static-topology-options) the catalog also lists the raw
ids behind each short name, so a trip feed can name a route either way.

The assets are **packs**, each holding several routes. A route's trips repeat a few
stop patterns at different start times, so a pack stores each stop list and each
run of times once and files every trip as a calendar, a start, and a timing. The
catalog maps each route to the pack that holds it. A route too large for one pack
splits by trip into a power-of-two number of buckets, each packed like any other route.
Packs aim at 256 KB and never pass 384 KB, so a whole agency is a handful of
assets, not one per route.

Publication leaves out trips whose calendar ended more than a day or two ago, so
a feed that still lists a past board does not spend reads on it. A feed whose
calendars have all ended is published whole, so its expiry is still reported.

That count is what a request pays. Each asset read is a platform subrequest, as
is every upstream fetch and cache operation, and a Workers Free invocation allows
50 of them. D1 queries are counted apart. A refresh that judges a whole board
reads each pack once, so the cost is the agency's pack count, not its route
count. `deploy:check` fails an agency with more packs than one lookup may read
cold (24), or whose packs and
[alert trip partitions](#alert-identity-artifacts) together pass 32, which
leaves the rest of the budget to feeds and caching. Publication fits both inside
that: the trip partitions shrink in number first, and packs grow toward 384 KB
only if that is not enough. These reads
use the same bounded cache and read permits as alert identity assets and never
query D1.

Automatic topology refresh does not publish these assets. The optional
[Forgejo asset job](../deployment/topology-refresh.md#generated-schedule-assets)
does; without it, reseed and deploy to admit new static trip IDs or the next
timetable board. The catalog records each
agency's published service dates, which bound filtering on feeds that declare
[`dropOutsideScheduleDates`](realtime-feeds.md#gtfs-rt-quirks).

## Delay-only live predictions

A GTFS-RT feed may publish live delays without absolute event times. Opt into
`predictionTimeSource: "static-with-delay"` on that trip feed.

Core joins an explicitly delayed live event to its trip, stop sequence, and
service calendar. When the timetable's trip has no such sequence, the stop decides,
provided the trip calls there once. The join needs the trip's route, so a feed that omits
`route_id` also declares `tripDirectionSource: "static"`. Calendar exceptions and overlapping board generations remain
separate. GTFS times after midnight stay on their service day. Absolute live
times take priority; a trip's `start_time` never becomes a prediction by itself.
Missing trips, unknown stops, ambiguous calendars, and events without an explicit
live delay produce no invented departure.

Some publishers remove a service from `calendar_dates` on days its trips still
report delays. Declare `ignoreCalendarRemovals: true` beside
`predictionTimeSource` only after a live capture shows it. A delayed trip with no
running calendar then takes its weekly pattern, so its buses stay visible. A
trip whose calendar runs that day is always read first.

For feeds that sometimes put a public stop code in `stop_id`, declare
`stopIdAliases: "static-code"` on the affected realtime or alert source. Core
prefers an exact static stop ID, then an unambiguous public code. Unknown and
ambiguous codes keep their published identity. Resolve aliases before filtering
requested stops. A manual seed also publishes the necessary static scope index.

## Vehicle-only services

An agency with live departures may also publish a fleet tracker for services
without stop predictions or static GTFS. Declare these supplemental services in
`staticTopology.vehicleOnlyRoutes` as `{ id, shortName, longName }`, using the
publisher's actual service identifiers. Their realtime vehicle feed must use the
same route IDs. They remain searchable and selectable in targeted mode.

Manual seeding and weekly refresh include these entries in `routes`, with no
fabricated stop, shape, trip or terminal rows. The declaration participates in
the seed hash, and a collision with a GTFS route fails the seed. This does not
admit a separate static-only agency or present timetable times as live arrivals.

## Source-native TripSpark MyRide sites

For an operator with a MyRide rider site and no GTFS, declare
`tripspark: { timeZone, sessionTokenArgument }` on a static feed whose `url` is
the site's origin. `sessionTokenArgument` is the one its `tripspark` realtime
feed uses. Core reads the site's route map in three requests and builds a
topology-only archive with no service calendar, so it never shows a timetable as
a departure.

A route's ID is its public number and a stop's ID is its public code. The site's
own keys change whenever its timetable is published, so never store them. Each
pattern becomes one trip. A circuit has no headsign; another pattern is signed
with the site's destination or its last stop. A pattern the site lists but does
not draw fails the seed. A detour drawn on the map is not read; the site lists it
as a service interruption, which `tripspark-advisories` reports.

## Source-native Samsara stations

A static feed with `samsaraStations: { timeZone }` reads a complete Strapi
station roster instead of downloading GTFS. Core builds a topology-only archive
with source station IDs, route names, station time zones, and published stop
order. It writes no service calendar and cannot manufacture scheduled service.
Schedule membership remains valid when the route relation is empty. An
unordered relation keeps stop membership without inventing a multi-stop path.
A record without coordinates, schedule, or routes is an unserved placeholder
and is excluded; missing coordinates on a serving station fail the seed.

Optional `samsaraStations.coordinateOverrides` maps source station IDs to
verified `{ lat, lon }` facility coordinates when upstream coordinates are wrong.
Record the authoritative facility source and check date in the PR.
`routeAliases` maps abbreviated schedule labels to verified source route names;
Core never infers an alias from a station having only one route relation. The same
overrides apply to manual seeding, the realtime station index, and automatic
topology refresh. The seeder rewrites the `samsara_boards.stations` map.
