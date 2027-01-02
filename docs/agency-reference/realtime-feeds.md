# Realtime feeds

Part of the [agency guide](../add-an-agency.md). `realtime.feeds` lists vehicle,
trip, and station-arrival feeds. Every feed declares `kind`, `url`, and
`format`. Core owns GTFS-RT protobuf and JSON decoding
(`decodeGtfsRealtimeFeed`), so you never parse protobuf yourself.

## Feed kinds

| `kind`                  | Use                                                                                                                    |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `vehicle_positions`     | GTFS-RT vehicle positions                                                                                              |
| `trip_updates`          | GTFS-RT trip predictions, the default source for station arrivals                                                      |
| `station_trip_updates`  | A mode-specific GTFS-RT trip feed; station arrivals prefer it over `trip_updates`                                      |
| `station_departures`    | An agency JSON departures endpoint; see [JSON departure boards](#json-departure-boards)                                |
| `nextbus`               | NextBus/UmoIQ, for vehicles and arrivals GTFS-RT lacks; alone, it also serves station cards                            |
| `tmix_anyride`          | Consat/Tmix AnyRide; see [Tmix AnyRide](#tmix-anyride)                                                                 |
| `fleet_integrations`    | Supplemental live vehicle positions; see [Fleet Integrations](#fleet-integrations)                                     |
| `transloc`              | Ride Systems JSON tracking; see [TransLoc](#transloc-ride-systems)                                                     |
| `downtowner`            | Downtowner rider maps; see [Downtowner](#downtowner-rider-maps)                                                        |
| `etaspot`               | ETA SPOT rider service, for tenants without its GTFS-Realtime export; see [ETA SPOT](#eta-spot-rider-service)          |
| `etaspot_boards`        | ETA SPOT rider boards beside GTFS-RT; see [boards beside the export](#eta-spot-boards-beside-the-export)               |
| `opentripplanner`       | OpenTripPlanner GraphQL stop departures; see [OpenTripPlanner](#opentripplanner)                                       |
| `bustime`               | Clever Devices XML, JSON or text-page tracking; see [BusTime](#clever-devices-bustime)                                 |
| `connexionz`            | Trapeze Connexionz stop countdowns and route positions; see [Connexionz](#connexionz)                                  |
| `connexionz_boards`     | Connexionz stop countdowns beside GTFS-RT; see [boards beside GTFS-RT](#connexionz-boards-beside-gtfs-rt)              |
| `infoweb`               | TripSpark (Trapeze) InfoWeb stop boards; see [InfoWeb planners](#tripspark-infoweb-planners)                           |
| `coachtracker_boards`   | CoachTracker coach stop boards; see [CoachTracker boards](#coachtracker-boards)                                        |
| `arrival_pages`         | One HTML arrivals page per stop; see [arrival pages](#arrival-pages)                                                   |
| `route_stop_etas`       | One JSON estimate per route and stop; see [route and stop estimates](#route-and-stop-estimates)                        |
| `swiftly`               | Swiftly JSON city tracking; see [Swiftly](#swiftly)                                                                    |
| `tsimobile`             | Network-wide JSON train tracking; see [TSI mobile](#tsi-mobile)                                                        |
| `train_map`             | Encrypted network-wide train map; see [train map](#train-map)                                                          |
| `samsara_boards`        | Public shared-route ETAs and station-board vehicle observations; see [Samsara station boards](#samsara-station-boards) |
| `station_timetables`    | Hub departure and arrival boards; see [station timetables](#station-timetables)                                        |
| `ferry_sailing_boards`  | Per-terminal JSON sailing boards; see [ferry sailing boards](#ferry-sailing-boards)                                    |
| `ferry_vessel_sailings` | A ferry timetable, its cancellations and live boats; see [ferry vessel sailings](#ferry-vessel-sailings)               |
| `buswhere`              | BusWhere rider JSON, one document a route; see [BusWhere](#buswhere-rider-json)                                        |
| `passio_boards`         | PassioGo per-stop boards beside GTFS-RT vehicles; see [Passio stop boards](#passio-stop-boards)                        |
| `cadavl_swiv`           | Cadavl SWIV rider JSON: one vehicle document and per-stop boards; see [Cadavl SWIV](#cadavl-swiv)                      |
| `peak_transit`          | Peak Transit rider JSON: ETA pairs and vehicle positions; see [Peak Transit](#peak-transit-rider-json)                 |
| `rt_predictions`        | RTPredictions JSON: one board per stop, and vehicles; see [RTPredictions](#rtpredictions-boards)                       |
| `webwatch`              | Stop times by route, direction and stop; see [WebWatch trackers](#webwatch-trackers)                                   |

`pollIntervalSeconds` records the publisher's intended cadence. It never
permits polling faster than the publisher allows. `unreliableVehicleFields`
suppresses known-bad `speed`, `occupancy_status` or `current_stop_sequence` values. Suppress the
sequence where a trip doesn't count from its own line's first stop, such as a through train's second
leg: the stop strip reads it as a place on the line. Core then uses the stop ID, or the position.

Adding a new kind means adding a Core adapter. The schema rejects unknown kinds,
and `networkDocumentFeed` assigns every known kind to a path. Wire vehicle and
station dispatch in `genericGtfsRealtimeSource.ts` and
`genericStationsSource.ts`, including feed-only interchange callers, before
registering a kind.

## Feeds on a bare IP address

Cloudflare Workers' `fetch()` refuses any URL whose host is an IP address,
answering `403 error code: 1003` without contacting the operator. Server code
fetches operator sources through `upstreamFetch`, which sends plain-HTTP IPv4
GETs over a TCP socket on Workers. HTTPS on an IP address and IPv6 literals are
not covered and will fail there. A feed that works self-hosted or in local dev
has not proved this path; check it on a deployed Worker.

## Socket feeds

Some publishers, such as Ride Guide, push GTFS-RT frames over a WebSocket and
serve no file. Give the `trip_updates` and `vehicle_positions` feeds the same
`https://` address, `pollIntervalSeconds` and `socket`:

```json
"socket": {
  "subscribe": { "organisationId": 1, "feedTypes": ["TRIP_UPDATES", "VEHICLE_POSITIONS"] },
  "timetableCopySuffix": "_timetable"
}
```

`subscribe` is sent as JSON once the socket opens. Each poll opens one
connection for both feeds, takes the first frame of each kind and closes it.
The read fails if a kind hasn't arrived within 4 seconds, so raise
`requestTimeoutMs` on the `trip_updates` feed above that. A failed read shows
live times as unavailable. A publisher may send nothing at all for a kind it
doesn't know, so silence never means an empty network. A frame without entities
counts only when the other kind has arrived with some.

`timetableCopySuffix` drops trips and vehicles whose vehicle ID ends with it.
Some publishers fill gaps with copies of the timetable, which must not show as
live. Every connection names the client `Schematic/1.0`, because Bun and Workers
name none and Ride Guide answers that with HTTP 403.

## PascalCase GTFS-RT JSON

Declare `format: "json"` with `jsonKeys: "pascal-case"` for a GTFS-RT feed
serialized with `Header`, `Entities`, `TripUpdate` and `StopTimeUpdate` keys.
Core re-encodes trips and vehicles as protobuf, so every GTFS-RT quirk below
applies. Enum values must be numbers. A missing header or entity list, an
unrecognized entity, or a mistyped value fails the feed.

Pascal-case vehicle headings between -180 and 0 are read as west of north.

The same option on a `gtfs-rt` alert source maps keys to the standard JSON form,
accepting singular or plural repeated names. An entity without a readable alert
fails the source. An absent effect reads as `UNKNOWN_EFFECT`, and an effect it
cannot name fails the source. A period bound of 0 reads as unset, and selector
directions are dropped, since a serialized default would hide one direction. The
alert-feed daemon does not relay this form.

## eTransit rider JSON

An operator whose rider tracker runs on eTransit publishes trip updates and
vehicle positions as plain JSON documents, not GTFS-RT. Declare `format: "json"`
and `jsonKeys: "etransit"` on a `trip_updates` and a `vehicle_positions` feed.
Core re-encodes each document as protobuf, so every rule below applies to it.
Both documents mix every route the tracker serves, and their ids are the static
feed's `gtfsTripId`, `gtfsRouteId` and `gtfsStopId`, which must match the
seeded feed.

- A document that is not `{ "success": true, "result": [...] }` fails the feed.
  An unreadable row costs only itself and marks the read partial. An empty list
  is a quiet feed.
- Timestamps are UTC with no offset, but `depatureTime` (the vendor's spelling)
  is a local clock time. Core learns the offset from the trip's own arrivals,
  which state both. A trip's first call has only that departure, and a bus held
  at a timepoint leaves after its arrival. A call with neither time shows no
  departure, and a trip with no timed call is dropped.
- The route and direction are the tracker's own, so a trip the static feed
  lacks still shows. Vehicles without a trip or route stay in the feed.
- Speed units are not published; declare `unreliableVehicleFields: ["speed"]`.
- Seed the static feed that matches the tracker's board. While the tracker runs
  a board the seeded feed lacks, trips are unknown to static, so departures
  carry the tracker's direction but no headsign.

## GTFS-RT quirks

Each of these is opt-in. Declare one only after a live capture shows the
problem, and record what you saw.

**`completeTripUpdates: true`** for a verified feed whose ordered stop updates
include the trip's final call, even when realtime trip IDs do not match static.
Core uses seeded station coordinates to infer travel direction under the
manifest's direction policy, names the actual destination, and excludes only
the final call from boarding. Direction and destination are resolved before
stop filtering. Do not enable this for truncated or rolling prediction windows.

**`tripJoin: "stops-and-time"`** on a `trip_updates` feed whose trip IDs come from
another export than the static feed. Prefer an official static feed with the live
IDs when one exists. IDs from a second export can also match unrelated trips by
chance, so a partial match rate does not prove a join: compare the matched trips'
routes and times too. Core then ignores the feed's ID for static facts and names
each trip by route, stop order and nearest scheduled time. The feed must state
`route_id` and absolute times. It may omit passed or distant calls and renumber
stops. A trip that fits published trips going to different places stays listed
without a destination, as does every trip while the timetable is unavailable.
The feed's ID still ties predictions to vehicles and cancellations, and
`scheduleOnlyPredictions` still compares by it. Reseed after declaring it, because
the seed publishes the timetable the join reads.

**`loneCallJoin: { "by": "block", "timeZone": "America/Los_Angeles" }`** on a `trip_updates`
feed that keeps a vehicle's finished trip listed until its next one starts, with that next
departure as its only call. San Diego MTS does: 165 of 168 such calls were the first stop of the
block's next trip, one or two hours after the listed trip's own time there. Core gives the call
the next trip's route, direction and destination, and leaves a call before that trip's start as
the arrival it is. Every other update must run to its trip's end, since Core takes the last of
several calls as the arrival. The static feed needs `block_id`, and its trip IDs must match the
live ones. Reseed after declaring it, because the seed files each trip's next one in
`route_trip_blocks`. It can't be combined with `tripJoin` or `completeTripUpdates`.

Such a feed lists a trip only once its vehicle is on it, so a terminal's board misses most
coming departures. Add `"listsNextDepartures": true` to list them on station boards from the
timetable, dashed rather than live: up to two trips ahead and 60 minutes, for a vehicle with a
current fix or one the feed names on a trip it predicts. A trip the feed lists or cancels is
left to the feed. At 09:41 PST on 2026-12-24 San Diego MTS listed 37 of 438 departures due
within the hour; the blocks added 352. Most of the 49 others had a vehicle the feed didn't name
yet; 13 were trolleys. It needs a `vehicle_positions` feed. Nearby's route cards
don't use it.

**`nextBlockDepartures: { "timeZone": "America/Toronto", "routeIds": ["UP"] }`** on a
`trip_updates` feed lists the same departures where every call already belongs to the trip that
names it. Use it instead of `loneCallJoin`, which would read a train that arrives after its next
trip was due to leave as that trip's departure. The feed's trip IDs must be the timetable's, and
its route IDs the seeded ones. The seed files the blocks of `routeIds` alone, so reseed after
declaring it. GO Transit uses it for UP Express, whose trains turn round in 4 to 11 minutes. In
eleven samples on 2026-12-24 the feed named at most one of the four trains leaving Union in the
next hour, and the blocks supplied the rest in ten. A trip already due out and not yet named by
the feed isn't listed.

**`timetableRouteIds`** on a `trip_updates` feed names routes whose estimates are too far off to
call live, such as a streetcar listed half an hour late until it is about to arrive. Their updates
are not read: station boards list their timetabled calls in the next three hours, dashed rather than
live, and a trip the feed cancels stays off where the board reads cancellations. Route cards list no
times for them. Vehicles still show. The feed's trip IDs must be the timetable's. Reseed after
declaring it.

**`untrackedTrips: "timetable"`** on a `trip_updates` feed that lists a trip only once it is
about to run, from an operator who says no update means on schedule. Without it a terminal's board
misses most coming departures. Station boards then also list, dashed rather than live, the
timetabled calls in the next three hours of trips the feed doesn't name, on the days their calendar
runs. A trip the feed names or cancels is left to the feed. A row stays ten minutes past its time, in
case its train is late, shown as a clock time rather than "Due". Each direction keeps only its
newest such row, so the next departures stay listed. While no trip feed can be read the board lists
the timetable as [`timetableDuringOutage`](#sources-that-dont-answer) does, unless the feed declares
`cancelledTrainNotices`. The feed's trip IDs must be the timetable's. Reseed after declaring it, because the seed publishes the timetable it
reads. Nearby's route cards don't use it. [Swiftly](#swiftly) has its own form of the setting.

Add **`untrackedCallsAfterLast: true`** where the feed predicts only as far as a horizon, so a
bus's next trip is named with its first calls alone. Station boards then also list, dashed, that
trip's calls past the last stop sequence its update lists. To check, compare the sequences of one
update with the trip's `stop_times.txt`. Calls missing from the middle of an update stay the feed's.

It works beside `tripJoin` and `loneCallJoin`. A trip then counts as named under the ID the feed gives
it or the one the join finds. A `tripJoin` feed gains timetable rows only while most of its joined trips
carry the timetable's own IDs, because a cancelled trip can only be recognised by its ID.

Beside `scheduleOnlyPredictions: "drop-untracked"` it also lists, dashed, the trips that mode hides.
**`untrackedTripRouteIds`** limits it to the named routes. Declare the regular routes there when the
timetable also runs school-only ones on days without school, so a school route added later stays out.
The feed still lists any trip it names. If nothing else reads the timetable, the seed publishes those
routes alone, so a metro beside a large bus network stays small.

Check how the operator cancels trips before declaring it, or a cancelled one shows as scheduled. For
one that only says so in an alert's wording, add `cancelledTrainNotices: { "url",
"tripNumberPattern" }`: the GTFS-RT alerts feed, read with the trip feed's auth, and a pattern
capturing the train number in a trip ID. A train then gets no timetable row while an alert naming
its one line opens a sentence such as "SWS Train #804 will not operate". Wording such as "will not
operate between" or "will not operate tomorrow" removes nothing, and neither does a delay. A live
prediction is never removed. If the notices can't be read the rows stay and the card is stale.

**`requestTimeoutMs`** (up to 10,000) on a `trip_updates` feed too large to arrive within
the default 2 seconds. Without it, stops in Nearby report no live departures whenever
the feed is slow. Station boards already wait 8 seconds.

**`readsInTurn: true`** on a `trip_updates` feed whose host refuses requests sent together. Station
boards then read the trips and the vehicle positions one after the other. It makes a board slower
where the host answers both, so first confirm that it refuses them only when they are sent together.

A station board waits up to five seconds for a host that answers HTTP 429 with a `Retry-After` that
short, once, and only when it has no earlier read to show. This needs no setting.

**`stripTripIdSuffixPattern`** on a `trip_updates` feed whose trip IDs match the
static ones apart from a suffix that changes with the calendar, such as `_M\d+$`.
Core looks up each trip's destination without the suffix. Declare the same pattern on the
[static feed](topology.md#multiple-feeds-and-versioned-identifiers) and reseed. It
can't be combined with the other trip and stop joins, and the feed must state
`route_id` and `direction_id` itself. Declare it on the `vehicle_positions` feed
too when its trip IDs carry the suffix, so each vehicle takes its direction from
the timetable rather than its heading.

**`duplicateTripIdSuffixPattern`** for a feed that lists an extra run under the
scheduled trip's ID and gives the run's own ID, the same one plus a suffix such as
`\.\d+$`, only in `trip_properties`. Without it a cancelled extra run hides the
scheduled train, because both carry one ID. Core lists each run, and each cancellation,
under its own ID and finds its destination without the suffix. Declare it on both the
`trip_updates` and `vehicle_positions` feeds so predictions and vehicles still match. It
can't be combined with `tripJoin` or `stripTripIdSuffixPattern`.

**`stopJoin: "trip-sequence"`** on a `trip_updates` feed whose trip IDs and stop
sequences are the static ones but whose stop IDs come from another export. Core
reads each trip's published stop at the sequence the feed states. A detoured trip
can run on renumbered stops: it states a sequence the timetable lacks, or a stop the
timetable has at another one. Core learns nothing from such a trip. It leaves out a
call it can't place and marks the boards that call may belong to partial. Before
declaring it, check on a live capture that the feed's scheduled times match the
timetable at the joined stops. The joined feed's raw route IDs also resolve through the
timetable, so an agency keyed on short names needs no `routeLineMap` for them.
Reseed after declaring it, because the seed publishes the timetable the join reads.
The join reads those static files, not the database.

**`stopIdOverrides`** maps a stop ID a trip feed publishes to the static stop it
serves, for a stop the static feed omits. Declare one only after a live capture
shows the stop on trips whose static call at the same sequence, and whose
neighbouring calls, name the target. The target keeps its station
membership, and nothing else changes. This is not `stopIdAliases`, which
resolves a published public stop code and would send an ID that is also another
stop's code to the wrong stop. An override can't target another override, and
the seed fails when the published ID exists in the static feed or the target
doesn't. An explicit override outranks a `stopIdAliases` match for the same ID. A trip's alert selectors
name stops separately and are not remapped.

**`ownStopNumbering: true`** beside `stopIdOverrides` is for a trip feed that
numbers stops its own way, such as a rail feed whose old station numbers the
static feed now gives to bus stops. An overridden ID may then also be a static
stop, because this feed never means that stop. Declare it only when the feed
carries no trip that calls there. The seed still fails when one route serves both
stops. Other feeds keep reading the ID as published.

**`stopSequenceZero: "published"`** for a verified `trip_updates` feed that
writes `stop_sequence` 0 on a trip's first call. Core otherwise reads 0 as no
sequence, which hides the departure when a loop trip starts and ends at the same
stop. Only a field present in the message counts; an omitted one stays unknown.
Seeding warns when the static feed has zero-based trips that start and end at one
stop and no trip-updates feed declares this or `completeTripUpdates`. Capture the
live feed before declaring it.

**`vehicleTripSource: "entity-trip-update"`** for a combined entity whose vehicle
omits its route and uses a different trip identifier. Core joins it only to the
single trip update in that entity, keeping the physical vehicle ID and timestamp.
Explicit vehicle route identities remain unchanged. Verify the relationship
against a live capture before enabling this.

**Vehicle directions** need no setting. A vehicle takes its trip's timetable
direction whenever the bundled trip index knows the trip, because many feeds omit
`direction_id` or number it their own way. Other vehicles keep the feed's
direction, as does a feed with a `tripDirectionExtension` or `vehicleTripSource`. An indexed trip on
another route than the vehicle's is ignored, after `routeLineMap` has named both
routes. The whole lookup is ignored when such trips outnumber the agreeing ones,
because the feed is numbering another timetable's trips. This never reads D1, which
counts every trip in an agency's rows as read.

**`tripDirectionSource: "static"`** joins every trip, not only vehicles, before
tracking and arrival filtering. It also applies the timetable over that extension,
reads D1 for trips the index lacks, and fails the feed when the lookup does.
Known static directions win; unknown trips keep their descriptor values. Declare
it on both feeds when they omit `route_id`: otherwise Core joins only modified
trips, so ordinary predictions and fixes have no route, and station cards stay
empty while the feed is live.

**`tripDirectionCodes`** for a feed that numbers directions its own way, such as
10 for inbound, and whose trip IDs can outlive the published timetable. `values`
maps each code to GTFS direction 0 or 1. Core reads it only for a trip the
timetable lacks, so it stops applying once the IDs match again. Station boards
name such a trip by its last listed call, and no board lists that call as a
departure. Needs `tripDirectionSource: "static"`; declare both on the trip and
vehicle feeds.

```json
"tripDirectionCodes": {
  "values": { "10": 1, "11": 0 },
  "byLastStop": { "EXPRESS": { "1845": 0, "1983": 1 } }
}
```

To find the values, match each live trip's stops, in order, to the published
patterns of its route, and confirm that every trip lists its calls to the end. A
code can mean opposite directions on two routes. Name a route you couldn't check,
or one that differs, in `byLastStop`: route ID → last stop ID → direction, from
the published trips. Its codes are then ignored.

**Unexplained direction numbers** need no setting. When the timetable and the feed's
settings give no meaning to a number other than 0 or 1, the bus stays listed
without a generated direction or destination. Nearby keeps one row per number, and the
route map draws the vehicle whichever direction is open.

**`routeIdSource: "trip"`** for a feed whose `route_id` values belong to no
published timetable while its trip IDs do. Core takes every route from the
static trip, over the feed's own. Declare it on both feeds, and only after a
live capture shows the trips' stops and times agree with the static trips they
name: a reused trip ID would put a bus on another route. LYNX sends route IDs
from an export it does not publish.

**`skippedOriginIsPlaceholder: true`** on the `trip_updates` feed, for a feed
that lists a trip not yet started with its first call `SKIPPED` and no times,
while the next call carries a future time. Core otherwise hides the call as
skipped, so the trip never shows at its origin. With the option, that first call
is kept at its timetable time plus the delay stated on the next timed call, and
needs the static timetable for the call. It applies only while the trip's next
call is still ahead and no vehicle on the trip is past the first stop.
Skipped calls on an underway trip, or with no timed call after them, stay
hidden, and nothing Core keeps without the option is dropped. Capture the live
feed before declaring it, and declare `vehicle_positions` too.

**`noDataIsDelayed: true`** on the `trip_updates` feed, for a feed whose
`NO_DATA` calls are the ones the operator's own tracker calls "Delayed". Clever
Devices BusTime (`/gtfsrt/trips`) sends them for a bus it can place but cannot
time. Boards then list that bus as "Delayed" with no time, because a timetable
time would drop off the board once it passed. Only a trip that names its vehicle
qualifies. Declare it after comparing the feed with the tracker: elsewhere
`NO_DATA` marks a stop already passed, a cancelled trip or a bus nobody tracks,
and Core keeps those hidden. It reads nothing from the timetable.

**`timetableBeyondMinutes`** on the `trip_updates` feed, for a feed that predicts
only so far ahead and lists later calls at their timetable time. Clever Devices
BusTime does this from 30 minutes, and its tracker marks those times "SCH". Cards
keep the calls in the same order but draw them dashed, as scheduled rather than
tracked, until a later read brings them inside the limit. The limit counts from
the feed's own timestamp, not from when Core read it. Before declaring it, read
the feed once a minute for a while: calls past the limit must never move, and
calls inside it must. Some BusTime feeds do predict further ahead, and a few list
nothing past the limit, so neither needs it.

**`noDataTimes: "nextbus"`** on the `trip_updates` feed, for a feed whose
`NO_DATA` calls belong to a vehicle waiting at a terminal to start its next trip.
Nearby route cards then ask the agency's `nextbus` feed for that vehicle at that
stop and list the operator's own time; a call it has no prediction for stays
hidden. A read asks once per affected route and stop, at most 20 times. Station
cards don't read it. Compare the two feeds by vehicle ID before declaring it.

**`departureGraceSeconds`** on the `trip_updates` feed, for a feed that
under-reports small delays: it keeps predicting the timetable while a vehicle
runs a few minutes late, so the departure would leave the card before the vehicle
arrives. Station cards and Nearby route cards then keep a call past its
predicted time, shown as due, for as long as the trip feed lists it and one of
these holds:

- The newest vehicle position on its trip has not passed the stop's sequence.
- That position is within 500 metres of the stop, because a sequence can advance
  as a vehicle arrives.
- No position from the last 10 minutes names a stop sequence, and the declared
  seconds, from 30 to 600, have not run out. The same window applies to a far
  vehicle at a trip's first call, whose sequence may already name the second.

A position past the stop and more than 500 metres away ends the hold. A listed
call alone is not evidence, since some feeds keep listing departed calls. The
cost is that a departed vehicle can linger. Capture a late vehicle on the live
feed before declaring it, and declare `vehicle_positions` too.

**`duplicateVehicleFixes: "collapse-by-trip"`** for a feed that reports one bus
under two vehicle IDs. Confirm first: same trip and route, positions within
metres, timestamps within seconds. Core keeps one fix per non-empty `trip_id`,
preferring the freshest (its own timestamp beats an inherited header one), then
the lowest vehicle ID, compared numerically when both are integers. It never
merges by vehicle ID or position. Fixes without a trip stay as published. The
collapse runs per feed, so duplicates across two feeds survive.

**`duplicateVehicleFixes: "current-leg"`** for a feed that lists a through vehicle once for each
line it serves, under one vehicle ID with the same position and timestamp. SEPTA Regional Rail does:
a train from Paoli to Fox Chase is on both lines from end to end. Core keeps the listing with a
nonzero `current_stop_sequence`. When none has one, it measures to each line's nearest mapped station
and keeps the nearest line and any within 3 km of it, so a vehicle on shared track shows on every
line it is listed for. If every line is over 8 km away the position is wrong and all listings stay.
A vehicle always keeps at least one.

**`scheduleOnlyPredictions: "drop"`** on the `trip_updates` feed, for a feed
that predicts every scheduled trip, tracked or not, by repeating the timetable.
A timetable repeat is not a live departure. Core judges each trip as a whole, so
a board never loses one call of a trip that keeps others. It takes a trip out of
the live departures only when all of these hold:

- No vehicle position in the same read tracks it, as defined below.
- No call states a delay on its arrival or departure.
- No call's time is off the scheduled time, and at least one can be compared.

A time repeats the timetable when it is within 30 seconds of the scheduled time,
or equals that time cut to the whole minute.

Station boards list such a trip's calls in the next three hours at their timetable
time, dashed rather than live. Without them a hub is empty until its buses report,
as Ocala SunTran's was at 07:14 on 2026-12-29 with six routes leaving in 66 minutes.
Once the trip is tracked its live times take the place of those rows. A board lists
the soonest three times per direction, live or not, and the soonest three live ones
whatever is scheduled before them. A cancelled or deleted trip, a skipped stop, a call the timetable can't place
and a day the operator says it is closed get no row, and neither does a call whose time
has passed. Nearby's route cards list live departures only.

**`untrackedTrips: "hide"`**, beside `drop`, keeps those rows off the board, for a feed
whose untracked trips mostly never run. To check, follow untracked trips past their first
departure and count those that then get a vehicle or a live time.

**`scheduleEchoLateSeconds`**, beside `drop`, widens the late side for a publisher
that pads some departures without observing a vehicle, for instance by holding a
departure a fixed minute after an on-time arrival at certain bays. Set it to the
padding, from 31 to 120 seconds. The cost is that an untracked trip running no later
than that, and stating no delay, is listed at its timetable time. To check, compare
the first departure of untracked and tracked trips with the timetable: padding shows
as one repeated offset at the same bays, often easing back to zero by the next
timepoint.

One call of live evidence keeps every call of the trip, including those that
match the timetable. That covers a layover departure whose arrival carries the
incoming bus's delay, and the stops after it. Once that call's departure time
passes, its arrival delay stops counting, so a trip whose bus never showed up
doesn't stay on the timetable.

**Tracked trips.** A positioned `vehicle_positions` fix tracks a trip when it
names its `trip_id`, is at most five minutes old (eight under `drop-untracked`),
and the trip has started or starts within 30 minutes. A vehicle named further
ahead is only assigned, and its timetable times are not live. The trip counts as
that near when any call in its update, or under `drop` its first scheduled
departure, is past or at most 30 minutes ahead. With neither time to read, it
counts as near.

A trip that starts within those 30 minutes is also tracked when its update names a
vehicle with a current fix, even if the fix names another trip or none. A bus
finishing one trip is how its next departure from the hub gets there, and an
on-time prediction for it matches the timetable.

Otherwise the vehicle needs a route, from the feed or from `tripDirectionSource: "static"`.
When the vehicle feed is unavailable, stale, or undeclared, its trips count as
untracked: trips repeating the timetable drop and those with live evidence stay.

A vehicle read that fails may have hidden tracked trips, so the result is
partial. Station and interchange boards retry it like the trip read, show as
stale, and skip the edge cache. Only station boards keep their last good
departures, from an earlier read in the same isolate; an interchange board is
built per request, so it shows only what the current read kept. A
[kept departure](#kept-station-departures) is also dropped when every trip feed
was read and none still lists the trip. Nearby route departures are marked
partial and don't replace the last complete snapshot. Old fixes and an
undeclared vehicle feed are not failures, so they mark nothing.

A delay counts when either event states a nonzero `delay`, or its time is not a
repeat of its own `scheduled_time`. The timetable comparison uses
`StopTimeEvent.scheduled_time` when published. Otherwise Core reads the published
[static schedules](topology.md#static-schedule-assets), which this setting
requires. A missing resolver or unreadable asset fails the trip feed. A lookup
reads each schedule pack its trips need once, and an agency is a handful of
packs, so a cold isolate judges a whole refresh. A lookup still fetches at most
24 packs it does not already hold, because each fetch is a platform subrequest
and a Workers Free invocation allows 50; `deploy:check` keeps every agency
within that. Past it, the trip feed fails with `Static schedule packs are still
loading` rather than judging only part of the board, and the packs already read
stay held, so the board completes on a later refresh. The pack cache holds 8 MB,
so an agency whose packs exceed that never completes; such a feed needs
`scheduled_time` or another mode. A trip with no call the timetable can match
(an added trip, unknown stop sequences, or a newer board than the published
assets) stays, so reseed when the operator
publishes a new board. An unmatched call on a trip whose other calls all repeat
the timetable drops with them. Once the published calendars lapse, timetable
repeats match nothing and stay too.

**`dropOutsideScheduleDates: true`**, beside `drop`, closes that gap for one
feed. Publication records the first and last date any calendar runs. Outside
them Core keeps only trips that are tracked, state a delay, or miss the feed's
own `scheduled_time`, and drops the rest. A call is dated by its
`start_date`. Without one, a call past the last date's midnight still belongs to
it when its trip matched a scheduled time within six hours, so after-midnight
runs stay.

The cost is real departures: a live time that only the lapsed timetable could
tell from a repeat is dropped, so the board shows fewer departures until the next
seed and deploy. A trip counts as tracked only when its fix has a route, so a
renumbered trip whose fix omits one is dropped as well. Declare it only after
weighing that loss against showing repeats.

The first date bounds it too. A board seeded before its first date drops
unmatched trips dated earlier until that day, so seed it on its first day or
accept that loss until then.

To check, count delay-free predictions on trips without a fix and compare their
times with `stop_times.txt`.

**`scheduleOnlyPredictions: "drop-untracked"`** on the `trip_updates` feed, for
a feed with positions whose repeats `drop` cannot match to the timetable, for
instance when calls state no `stop_sequence` or run on a finer timetable than
the published one. This mode never reads a timetable, so it cannot tell a repeat
from a live time. It hides every trip without live evidence. A trip stays whole
only when a current vehicle fix tracks it, as under `drop`, or some call states
a nonzero delay or misses its own `scheduled_time`. Once a call's departure has
passed, its arrival no longer counts as evidence. Only the listed calls show how
near a tracked trip is, so an underway trip whose next listed call is over 30
minutes ahead would read as assigned. Check the longest gap in `stop_times.txt`
before declaring this.

With no fallback, a fix counts for eight minutes here, so a tracked trip
survives a publisher that republishes every few minutes. An untracked trip is
hidden even when it is running, so every station card says only tracked
departures appear, and a failed vehicle read is partial as under `drop`. With
[`untrackedTrips: "timetable"`](#gtfs-rt-quirks) the timetable lists it instead, dashed.

**`unstartedTrips`** beside `drop` or `drop-untracked`, for a feed whose vehicles
start reporting only around departure. A trip still at its first stop (sequence
0 or 1) and leaving within 30 minutes then stays without a current position:
`"named-vehicle"` when its update names a vehicle, `"all"` in any case. Once its
departure time passes, it needs live evidence like any other trip. Follow such
trips until a vehicle works them before declaring this, since some feeds list
trips that never get one. On 2026-12-23, 51 of 51 Fairfax Connector trips naming
a vehicle ran, and 21 of 21 at GoPasco with none, but 0 of 10 at MCAT.

**`scheduleOnlyPredictions: "drop-undelayed-trips"`** on the `trip_updates`
feed, for a feed where nothing tells a tracked on-time trip from a timetable
repeat: no vehicle positions, and no timetable Core can compare, for instance
because predictions run on a finer timetable than the published one. Core keeps
a trip only when some call states a nonzero `delay`, judged over every call in
its update, and keeps all of that trip's calls. It reads no timetable and ignores
vehicle positions, so declare it only on a feed without them.

This also hides trips that really are on time, and a trip disappears again while
its delay reads zero. Every station card then says that only tracked departures
appear, and an empty one says "No live predictions available" instead of "No
active departures". To check, compare delay-free times across reads and against
trips that have not started.

A train waiting at its first station has no delay to state, so the rule empties
every terminal. Where sampled trips do go on to run, `undelayedOrigins` lists
the platforms trips start from and a horizon in `withinMinutes`: a trip whose
first listed call is at one of them within that time stays, with all its calls.
Follow each trip from the terminal until it states a delay or passes later stops
before declaring it. At five BART terminals on
2026-12-23, all 77 zero-delay trips seen 20 to 30 minutes ahead whose outcome
showed later stated a delay.

A feed can also run part of a line as separate trips whose IDs the timetable
lacks and which state no route, so nothing tells a board their line.
`unlistedTripPatterns` places them by where they call. Each pattern lists
`stopIds` in order, the `routeId` and `directionId` they run on, the `endStopId`
the train goes on to, and a horizon in `withinMinutes`. A trip is placed only when
its listed calls are exactly the pattern's last ones, so list only platforms that
trains use in that one direction, and start a pattern at a shared terminal
platform only when a later call follows it. A trip with any other call stays
hidden. BART's Antioch shuttle needs it: Antioch platform 2 sees arrivals and
departures, so a lone call there is never placed. Check the platforms again when
the timetable changes.

RTD Denver sometimes stops refreshing a light rail fix mid-trip, so after five
minutes Core drops that trip too, unless it shows live evidence of its own. In
samples from 10:36 to 11:53 UTC on 2026-11-30, 10 of 30 observations of started
D, E, R and W trips were stale, across 4 of 8 trips. E Line trip 116058614 had its
5 to 6 upcoming non-terminal rows hidden from 04:34 to 04:38 MST. The C and T Lines and
daytime light rail are unverified, so check them in service hours before
promoting the agency. RTD keeps `drop`, because a timetable repeat is not a live
departure. It also declares `scheduleEchoLateSeconds: 60`: on 2026-12-04 many
untracked trips left certain bays exactly a minute after an on-time arrival, with
the rest of the trip on the timetable. Its first published schedules end on
2027-01-02: reseed before then and whenever trip IDs change, or Core keeps the
unmatched untracked repeats and shows them as live.

**`activeRidesFrom`** on the `vehicle_positions` feed, set to a TripShot tenant's
`/v1/p/liveStatus`, for one whose GTFS-RT puts parked coaches on rides still to
run and stamps their old positions now. Only a coach on a ride listed as `Active`
vouches for a trip; declare it with `scheduleOnlyPredictions: "drop"` so the other
rides' timetable repeats are not marked live. The map also keeps a coach the list
last heard from in the past five minutes, or gives no time for, so a driver who
never starts the ride doesn't hide a running bus. A list that can't be read fails
the vehicle read. ODOT POINT needs it: on 2026-12-28 a coach last heard from on
2026-11-12 stood on a ride due that day.

**`cancelledTripsFrom`** on the `trip_updates` feed, set to the GTFS-RT alerts
URL, for a trip feed that still predicts trips its alerts cancelled. To check,
take the trips in active `NO_SERVICE` alerts and look for them across a few
polls. Overlap changes during the day: on 2026-10-15 Thunder Bay predicted 20 of
24 active cancellations, and a later sample showed none of 27 in 3,621 updates.
Record the check time and counts.

Core then drops predictions for trips named by `informed_entity.trip` in active
`NO_SERVICE` alerts. The alerts feed reuses the trip feed's auth and `accept`
and is read alongside it, so no extra round trip. It fails open: if the alerts
feed can't be read, predictions show unfiltered and the failure is logged. Only
an alert in force now cancels. A trip's own `schedule_relationship: CANCELED`
always applies without this option.

**`tripDirectionExtension`** reads an operator-published protobuf direction enum
when the standard `direction_id` is absent. Declare `fieldNumber`,
`directionFieldNumber`, and `values` mapping wire enums to GTFS directions 0/1.
Standard directions take precedence; an unknown enum stays inferred. The bulk
and station departure decoders share the mapping. Station boards also read such
a feed's trips as absent from the timetable and name each by its last listed call,
so confirm that every trip lists its remaining calls to the end.

**Modified trips.** Core accepts `modified_trip.affected_trip_id` when the
ordinary `trip_id` is absent, and fills a missing `route_id` from seeded trip
membership. Keep static topology current, since unknown trips can't be assigned
a route. When an event has both `time` and `scheduled_time`, their difference is
the delay even if the publisher sends `delay: 0`.

## Kept station departures

A partial station read, such as one failed feed among several, keeps departures
from the last read. A kept departure is dropped once any readable trip feed
cancels or deletes its trip or skips its call, or an active cancellation alert
names its trip. This applies to every trip feed, with no opt-in. A skip matches by
stop sequence where both sides state one, including a published zero, and by stop
ID otherwise.

## Station edge cache

Station boards share a complete trip-feed read through the Workers edge cache for
about 12 seconds. The key covers the agency, the trip feeds, and a hash of the
sorted stop IDs the source decodes, because the cached value holds only those
stops. Full-network station boards request the same set, so they still share one
entry. An interchange board gets its own entry and never answers for another
board. Entries aren't split per stop, which would cost one cache call per
platform. Partial reads skip the cache. Feeds that need the static timetable or
stop-code aliases store an entry only for the refused reads described below.

The entry stays for five minutes. After 12 seconds it no longer counts as
fresh, but a Worker instance whose own read is refused lists it, marked stale,
because a new instance has no earlier read in memory. A kept call is
dropped once its time passes, even where the feed has a departure grace.

The Workers edge cache is local to one data centre. Some operators refuse
requests from certain Cloudflare data centres, with a 403 or 521, while answering
others. A data centre that is always refused never stores an entry, so its boards
are empty. Tiered caching sends each board to its own data centre, so one station
can fail while its neighbours look healthy.

**`sharedLastGood: true`** on the trip feed also keeps the last complete read in
D1, where every data centre can find it. It is written at most once a minute for
each set of stops. It is read only when a trip read is refused and the local entry is
missing, at most once every 12 seconds in each Worker instance. The five-minute limit and
the stale mark still apply. To check a suspect, run `bunx wrangler tail` and
compare the last three letters of `cf-ray` on failed and good reads.

**Several feeds.** When some of an agency's trip feeds fail, `idNamespace` limits the
stale mark to stations a failed feed covers. exo reads four sectors with one shared
key, and a 429 on a bus sector says nothing of a station that has only trains.

**`sharedCopies: true`** on a trip feed whose host answers each document once every few seconds,
whoever asks. exo and RTL answer once in five seconds, so instances that read at the same moment
refused each other. Each instance now looks in D1 for a copy younger than `pollIntervalSeconds`
before it asks. One that is still refused with a short `Retry-After` looks for the other reader's
copy for up to two seconds. A read costs one D1 query for all of an agency's feeds, and each new
document one write, so declare it only for a host that refuses this way.

## Sources that don't answer

A shared poll that times out after 7.5 seconds is remembered for 30 seconds in that
Worker instance. Boards then answer at once, listing any kept calls and marked stale,
instead of each rider waiting. The whole host is remembered only if it answered nothing
else since the poll began, so one slow document never blocks the others. This applies to
every feed with `pollIntervalSeconds`, so always declare it. Per-stop JSON boards remember
a silent host the same way. AnyRide stop calls don't yet.

Two opt-in settings suit a stop board whose server often stalls. They work on `connexionz`, `infoweb`,
`coachtracker_boards`, `arrival_pages`, `route_stop_etas`, `rt_predictions` and `webwatch`. The first
also works on `cadavl_swiv`, `transloc`, `passio_boards`, `etaspot`, `buswhere` and `trip_updates`:

- **`timetableDuringOutage: true`** lists the timetable while a stop's live read fails or is partial.
  Its next three hours of calls show dashed, never as live, and the board is marked stale. Live times
  already read stay for up to three minutes, never past their own time, and take the place of their
  own calls. A call stays up to ten minutes past its time, since a late bus can't be seen. A trip the
  board had called canceled is listed too, because a failed read can't say so. Only `webwatch` remembers
  the cancellations of its last read.
- **`requestTimeoutMs`** replaces the 7.5-second limit on each request. Set it from measured answers,
  because a slower one is lost and the source is then left alone for 30 seconds.

On `trip_updates`, `timetableDuringOutage` applies only while every trip feed of the agency fails, so one
failed sector feed adds no rows. Trips the last read cancelled stay off for up to three hours in the same
Worker instance. Reseed after declaring it, because the seed publishes the timetable it reads.

Without the setting, a board that no trip feed has ever answered for lists the timetable the same way if
the agency publishes one for another setting and nothing else has filled the board. `untrackedTrips: "hide"`,
`cancelledTrainNotices` and `cancelsOnlyInAlerts` keep such a board empty. Declare
**`cancelsOnlyInAlerts: true`** on each trip feed of an operator that announces a cancelled trip in an
alert and never in the feed, or the timetable would list that trip as scheduled.

`cadavl_swiv`, `transloc`, `passio_boards`, `etaspot` and `buswhere` also take **`untrackedTrips: "timetable"`**, for a
tracker that leaves out running buses or answers an unknown stop with an empty board. Station boards then
list, dashed, the coming calls that no live row stands for. These boards name no timetable trip, so a
live row stands for the call of its route and stop nearest it, within ten minutes. They can't say a trip
is cancelled either, so record the days without service in `statedClosures` first. Name the regular
routes in `untrackedTripRouteIds` where the timetable also holds ones run only on some days, such as
Seneca Transit's bad-weather routes. Reseed after declaring it.

A call normally leaves the list at its time, because the board would still list a late bus. Passio's boards
can leave out a bus waiting at its first stop, so on `passio_boards` a trip's first call stays for ten
minutes past its time. A bus that left on time stays listed that long too, unless the board or its position
shows that it has gone.

Passio often signs a bus with an earlier or later lap of its trip. A row over 20 minutes after the call it
names, or over ten before it, therefore stands for the call at its own time, where there is one within ten minutes.

An agency whose alert sources all fail answers its snapshot with HTTP 200,
`freshness: "unavailable"` and no alerts. That is never an all-clear, and an open app keeps
the notices it already shows, marked stale.

## JSON departure boards

`station_departures` reads an agency JSON endpoint. Its URL or body template
must contain the literal `{stopId}`. It may declare `lineIds` to scope
departures to particular schematic lines.

A complete answer here replaces the trip feed's calls at that stop, so compare the two
before adding one. Barrie Transit's `GetStopEstimates` left out a third of the
departures its trip feed listed, and the buses ran, so Barrie uses the trip feed alone.

Set `liveWithinMinutes` on a board that lists tomorrow's departures beside today's. Past it, a row
is dashed, at its `scheduledTimeField` time where there is one, and otherwise at its estimate. A row
scheduled within the limit is a late bus and stays live. No row is hidden.

Set `departurePlatformIds` where the bulk trip feed lists a terminal's arriving
trains but not what leaves next. Core asks the board about those platforms alone, one
request each, and hides the bulk feed's calls for the same line at that station while
the board lists trains. If the board is empty or fails, the bulk feed stands. List
only platforms where the line starts, since a through platform would lose its other
direction. If none of the platforms at the end of a line in `lineIds` is listed, the operator has
renumbered it, so Core asks about every stop there until the list is corrected.

Set `skippedStopIds` to the stops a board never lists, such as the bus bays at a train station, to
save a request for each. Name the bays and not the platforms: a platform the operator renumbers is
then still asked about. TTC's Lines 5 and 6 do this.

Declare `addsToTripFeed` instead where the trip feed is right about every trip it names but
names one only shortly before it starts. The board then adds the trips the feed doesn't name and
hides nothing, so `departurePlatformIds` may list any station where trips start. `tripId` builds
the feed's own trip ID from a row's `{date}`, `{routeId}` and `{tripId}`, and
`serviceDayStartHour` puts a trip after midnight on the day before. Once the feed names a row's
trip, the feed's call replaces the row. The row stays, until its own time, if the feed's call at
that station is past or gone, since a rider may still catch the train. It goes if the feed
cancels the trip or skips the station, or has a later stop past too. `cancellations` names the
operator's list of cancelled trips and skipped stops; if that list can't be read, the rows stay
and the station is marked partial. Mark untracked rows with `realtimeMarkerField` and
`untrackedPattern`, so they are dashed. The timetable names each destination, and `headsignField`
stands in for a trip it lacks.

GO Transit needs this. Every train at Union starts or ends there, and in samples on 2026-12-24
the feed named nearly all of them 13 minutes or less before they left, and one 38 minutes before.
`Stop/NextService` listed every start in the next hour at Union and nine other stops. It has no
UP Express trains, which `nextBlockDepartures` adds.

For POST, declare `method: "POST"` and a `bodyTemplate` object whose string
values substitute `{stopId}` and `{date}`. `dateTimezone` picks the local date
(default UTC). A body requires POST.

For nested absolute-time responses, declare `responseMapping` with `routesPath`,
`routeIdField`, `departuresField`, and `timeField`, as dot-separated paths.
Optional fields: `directionField` (0/1 or compass words), `headsignField`,
`tripIdField`, `realtimeField`, `cancelledField`, `offRouteField`,
`stopClosedField`, and `terminalField`.

A true `terminalField` drops the row. Where the board only words it, as in "Midway (Arrival)",
add `terminalPattern` with one capture group to match that field. `terminalStationField` names the row's own station, and a
trip signed for it ends there too. Both keep the row as an arrival, which a subway card
lists only while the line has no departure to show.

For offset-free timestamps, set `timeZone` on the mapping. `scheduledTimeField`
computes delay from the published schedule. `headsignField` and `directionField`
read each call first, then the route; direction also falls back to the document.
`directionPattern` extracts a 0/1 direction from its first capture group when a
vendor encodes it inside a variant ID. Boolean cancellation fields accept both
JSON booleans and the strings `"true"` / `"false"`. `realtimePresenceField` requires
a live marker such as an assigned bus ID; calls without it are excluded. An empty string counts as absent. Where the board is the only departure source, that
hides timetable calls: name the marker in `realtimeMarkerField` instead, which keeps every call
and marks only those holding it as live. Add `unmarkedIsScheduled` where a call without it is one the
board states as scheduled, to show it dashed; one whose `delayStatus` states minutes is left as
it is. Where a board fills the marker for untracked calls too,
`untrackedPattern` matches those values, and station cards show their times dashed as scheduled.
A marker that is `true` or `false` is matched as that word. A trip listed live at one kerb and
untracked at another shows once, live: by its ID, or where the board names no trip, by pairing the
closest calls of one route, direction and destination. A call with no `timeField` takes its
`scheduledTimeField` time, dashed. `cancelledField` also drops the words `canceled`,
`cancelled` and `skipped`.

Every card dashes a call its source says isn't live, such as one whose `realtimeField` is false. A call
that only lacks the marker, or the `realtimeField`, says nothing either way, so it isn't dashed. A dashed
call keeps its place: it still counts as one of the row's three times, and at a terminus.

Some boards need more than paths:

- `requestStopNames`, on the feed, maps each static stop ID to the station name the publisher asks
  for in `{stopId}`. A stop missing from it counts as unread. Stops given the same name share a
  board.
- `keyedGroups: true` reads an answer whose one key changes, such as a title with the time, and
  holds a list of direction groups. Set `routesPath` and `departuresField` to `$`.
- `delayStatus` adds a delay given in words (`On Time`, `5 min`) to `timeField`. A call at
  `cancelledMinutes` is excluded, for a publisher that writes a cancellation as `999 min`.
- `routeFallbackFields` lists the fields to try, in order, when the route in `routeIdField` doesn't
  serve the stop. A through train is often listed under the line it came from, so its destination
  names the right one. All the values go in `routeAliases`. When none of them serves the stop, the
  train goes on a line that does, because the board proves it calls there. On a shared board, a
  train whose route serves only the other stop is listed there instead.

Where one request can name several stops, declare `stopBatch`. `{stopId}` then takes up to
`maxStops` comma-separated IDs, so a hub costs one request. The answer must be one flat list:
set `departuresField: "$"`, name each row's stop in `stopField`, and point `answeredPath` and
`answeredField` at the publisher's list of the stops it answered for. A stop missing from that
list counts as unread: its last board stays up as stale. An answer with no list at all is a
refusal, which one unknown stop can cause. Core splits the request to find that stop, shows the
rest, and leaves it out for an hour. The station stays stale meanwhile, so reseed or exclude
stops the publisher doesn't know. A publisher that lists no stops needs `completeWhen` in place
of those two fields: a `path` and the `value` a complete answer holds there. Every stop then counts
as read, and one without rows is quiet. Any other value fails the read. Put `{stopId}` in the path; the edge cache only recognizes path
placeholders.

A `vehicle_positions` feed can stand beside GET boards with a `responseMapping`, without a trip
feed. Core reads it only while a rider tracks a route, so a board never waits for it.

`timeFormat` accepts `epoch-seconds` and `epoch-milliseconds`.

GET mappings also serve surface departures through requested stop allowlists.
They never sweep an entire route or network. `requestsPerMinute` limits actual
upstream requests to the feed origin in a sliding process-wide window, shared
by provider ports. Cached stop reads do not consume that budget. This limit is
per isolate on Workers; the publisher's aggregate limit still applies across
isolates. Leave room for alert polling, and treat upstream 429s as failures
without retrying. `pollIntervalSeconds` shares wire reads across station and
surface callers, including through the Workers edge cache. An upstream 429 or
other client error is held for the interval. A transient failure (408 or any 5xx)
and an exhausted local `requestsPerMinute` budget are not: the next read,
including the kernel's retry, checks the shared edge copy, when the runtime has
one, and then the wire. One isolate's failure then cannot hide a document another
isolate fetched within the interval.

Some origins answer 521 to certain Workers isolates for a minute or longer while
answering others. A retry from the failing isolate may not recover, so the edge
copy is what carries the read. The alert-feed daemon serves alert sources only
and never relays trip updates, vehicle positions, or departure boards. A live
feed that stays dark on Workers works only on the self-hosted runtime; record the
Workers limitation with dated evidence in the agency's issue.

- Closed stops and cancelled, terminal, and off-route calls are excluded.
- Missing route arrays, departure arrays, or bad timestamps fail the read
  rather than returning an empty board. `emptyAnswer` names the field and value of
  an answer that has no array because nothing leaves soon.
- A decoded nested board, empty or not, overrides bulk trip predictions for its
  stops and declared routes.
- Without a mapping, the flat `line` / `directionText` / relative-minute
  `nextTrains` contract applies.

## NextBus fallback

An agency with a NextBus/UmoIQ-compatible provider may add
`{ "kind": "nextbus", "url": "…", "format": "json" }` beside its GTFS-RT feeds.
Core uses it only when the GTFS-RT vehicle or arrival feed is unavailable, or for
the calls [`noDataTimes`](#gtfs-rt-quirks) names. The
declaration is the only place for the upstream URL and agency query parameters.

With no GTFS-RT or `station_departures` feed, station cards read it too, one
prediction request per stop. When the static feed has its own IDs,
`routeMap` (route tag to route ID) and `stopMap` (stop tag to stop ID) translate
them. With `stopMap`, stops are asked for by tag, which costs one request per route
and stop.

## Tmix AnyRide

`tmix_anyride` is the Consat/Tmix adapter and the pattern to follow when an
operator's only live source is a proprietary JSON API. The manifest names the
base URL and an `operatorPrefix`, because the platform is multi-tenant and
returns every tenant's vehicles. A second Tmix agency is manifest data only.

AnyRide's `line` can be a full public route name rather than the GTFS route ID.
Map every verified wire label with `alertInterpretation.routeLineMap`; Core
applies it to tracking filters, vehicle and arrival identities, and static
direction inference. Add the same labels to `routeIdNormalization.aliases` when
message alerts need route and stop scope.

Optional tenant settings:

- **`profile: { data, display? }`** sends the `anyride-profile-data` and
  `anyride-profile-display` headers the tenant's own web app sends. Copy both
  from the tenant's `GetConfigOptions`. The data profile changes which
  departures a stop returns (one probe saw about ten calls with it and one
  without), and an unknown value returns HTTP 500.
- **`duplicateVehicleFixes: "collapse-by-fix"`** reduces calls that report a
  byte-identical fix (same latitude, longitude, and timestamp) to the
  earliest-departing call, ties to the lowest call id. AnyRide locates a bus
  through every call it will serve, so the bus also appears under its next
  trips, even on interlined routes. It shares
  `src/domain/surface/collapseDuplicateFixes.ts` with `collapse-by-trip`.
- **`stopAreaMap: {}`** when GTFS stop IDs differ from AnyRide's numeric
  stop-area IDs. Declare it empty before the first seed. The seed CLI fills it
  from profile-scoped `GetLines` / `GetStopAreas`, GTFS stop names, and ordered
  occurrences. Missing, conflicting, or ambiguous matches fail the seed. Review
  and commit the map, and reseed when either side changes stop identities. An
  unmapped stop fails rather than showing an empty board.
- **`stopAreaOverrides`** when most IDs match and only a few differ. It maps a
  GTFS stop ID to its AnyRide stop-area ID, and other stops keep their own. A
  stop the vendor doesn't know by that ID answers with an empty board, not an
  error, so compare every stop with `GetStopAreas`.
- **`anyride-messages` alerts.** AnyRide has no messages endpoint, so an
  `alerts` entry with `type: "anyride-messages"` reads the `messages` array of
  `GetCalls` at representative stops: `stops: [{ stopId, routeIds }]`, at least
  one per route and both termini where cheap. Prefer stops served by one route
  and drawn in the schematic. Polls count against `TMIX_MAX_SUBREQUESTS`, and a
  stop the realtime source just polled is reused (`tmixStopPollCache`).
  - One alert per message id, scoped to the queried stop, attributed to the
    lines in `affectedCalls` or else the stop's declared routes. Text stays
    verbatim. An alert is active while its id appears.
  - A failed, empty, or budget-dropped stop makes the read partial and stale.
    No readable stop fails the source.
  - Classify with `alertInterpretation.rules` using `sourceField`
    `isDisturbance`, `isInfo`, and `priority`. Unmatched messages stay
    information.
  - The daemon implements the same rules (`parser: "anyride-messages"` with
    `operatorPrefix`, `profile`, and `stops`) at `/<id>.json`. Declare a second
    source with `relay: "daemon-document"` when the upstream blocks Workers.
    Both pass `tests/fixtures/realtime/tmix/messages.contract.json`.

## Passio stop boards

`passio_boards` reads departures from a PassioGo tenant's stop boards. Declare it
beside `vehicle_positions`, in place of `trip_updates`, when the tenant's GTFS-RT
trip predictions stack calls seconds apart that the timetable spaces by minutes.
Filtering those calls would hide buses the boards still list, with times of their
own. On 2026-12-04, vehicle fixes confirmed 24 Razorback Transit arrivals whose
trip prediction was stacked in some read, and the boards listed 19 of those buses
at that stop. Boards can still give neighbouring stops one time, but much less
often.

Declare it too when trip updates leave out buses the boards list. On 2026-12-24
Boulder HOP's trip updates lacked 9 of 32 upcoming buses, counted against
arrivals seen in its vehicle positions; the boards listed all of them, a few
minutes early on average.

The feed declares the board `url`, the tenant's `userId` (the GTFS `agency_id`
on the tenants checked) and `timeZone`. No pattern map is needed: each row's
`routeGroupId` is the static `route_id`, and its `tripId` joins static trips.
A tenant without route groups sends `null`, and the row's `routeId` is used. A row
of such a tenant on a route the card doesn't list marks the read partial.
The boards sign some trip IDs negative; Core drops the sign, which leaves the
static trip on the same route and stop position.

- A row with a time counts, whatever notice it carries (dwelling, route
  configuration, no valid GPS). A row the board prints as `--` is skipped: its `etaUtc` is only the read
  time. It isn't called delayed, since a parked bus gets one too. A stop
  that lists only such rows marks its station board incomplete, unless the feed lists the timetable. Seneca Transit's own timetable stands in
  for it through `untrackedTrips`.
- A row can count down to one time (`etaR`) and give another, more than five minutes later, as `etaUtc`.
  That later time is nearly always the timetable's for the row's own trip, and the bus seldom comes when
  the countdown says. The row is listed at `etaUtc`, dashed, never as live.
- A bus still listed with a time under one poll interval away, or just past, is
  shown as due in one interval, so a dwelling bus doesn't drop off the card.
- A row more than three minutes old is from a bus gone quiet. It is listed as
  "Delayed" with no time until it is 15 minutes old, then dropped. On
  2026-12-24, 13 of 18 quiet buses on five tenants reported again, after 6 to 23
  minutes. Their estimates had not followed them (some slid with the clock, some
  stayed put), and arrivals seen afterwards were a median 4 minutes later than
  the board had said. Island Transit's boards dropped rows at about 10 minutes,
  and none seen kept a row much past 15.
- Out-of-service and outdated rows are dropped. A row dropped or delayed beside a
  current one leaves the read complete. When the wanted stops list no current
  row, the read is partial, since that can't be told from a frozen feed.
- Malformed rows are dropped and mark the read partial.
- A request that fails, returns something other than the board document (a
  challenge page, say) or holds no legible row for the asked stops is no read.
  If no request succeeds the source fails, so cards keep their last departures
  as stale. After a failed request the board is left alone for one poll.
- Boards list at most three rows per stop, whatever the request asks for. When a
  wanted stop's board is full and more than one route serves it, each of those
  routes with a bus on it is asked for alone (`routeId` with `position=0`), which
  gives that route three rows of its own. The `routeId` filter takes a pattern ID
  from `getRoutes`; `getBuses` says which patterns are running.
- A route's board only adds calls. A call the boards already list, matched by
  stop, bus, route and position, keeps their row when the trip is the same or the
  times are within two minutes.
- The publisher answers a burst with HTTP 403: it refused the eighth request of a
  read every time. So route boards go one at a time and are reused for a minute.
  A read that asks for them sends at most 6 requests in all, which leaves 3 route
  boards, or 2 where first calls are also read. The edge is sent at most 3
  uncached ones in 10 seconds, and at most 12 distinct ones a minute for each
  agency. Routes with no row at the full stop go first, then those with fewest,
  and a later read asks for the rest. The count of what was asked is kept in the
  edge cache beside the boards, so isolates share it.
- A route board that fails or is refused marks that read partial and stops route
  boards for five minutes, while the plain boards are still read. A route that is
  only left unasked marks nothing: the boards' own listing is as it was.
- Recovery is not complete. A route's board is capped at three rows too, a route
  with no bus on it yet is not asked, and a stop whose rows are all without a
  time shows no departures.
- **`readFirstCalls: true`** also asks the same stops for `position=1`, which
  lists each pattern's first call, and that row replaces the plain read's row for
  the same bus, stop and position. Declare it when a loop hub's capped board
  fills with arrivals that end a trip, so buses waiting to leave never show. It
  doubles the requests, and a failed one marks the read partial. Check it against
  a live capture of the hub: the parameter is Passio's, not documented by it.
- **`readPatternBoards: true`** reads each stop one route at a time (`routeId`
  with `position=0`), as the operator's stop popup does, and not the plain board.
  Declare it when the plain board omits departures the popup lists. On
  2026-12-24 Towson Loop's plain boards left a stop out while its route board
  listed a bus updated that minute. It costs one request for each stop and route
  of a card, reused for a minute, beside an hourly `getRoutes`. One read asks for
  at most 6, a host is sent at most 6 uncached ones in 10 seconds, and an agency
  at most 24 distinct ones a minute. A card with more stops and routes than a
  read allows takes the plain board, marked partial. A board left unasked or
  refused marks the read partial. Do not declare it where route boards answer
  with stored `solidEta` estimates, which Core drops.
- **`collapseStackedCalls: true`** hides a call whose bus has a time within 2
  seconds of its own call one pattern position earlier. The tenant's estimate
  stacks neighbouring stops onto one time (several stops of one route sharing a
  minute, where the timetable spaces them by up to two minutes), so the later
  calls of a stack repeat the first call's time instead of giving their own. A
  neighbour's row can sit in a chunk no card asked for, so this reads every
  seeded stop. Station cards take them from `getNetworkStopIds`; if that lookup
  fails the cards still read, with stacks left visible. A neighbour chunk that
  fails marks the read partial.
- One request carries up to 200 stops. Station cards all ask for the same
  card stop set, and nearby and saved reads all ask for every seeded stop, so
  riders share reads within a poll. Passio publishes no rate limit, and a burst
  of reads has returned HTML, so never fan out one request per stop.
- **`maxEarlyMinutes`** lists a bus expected more than that many minutes before the trip it names at
  the trip's timetable time, dashed. Such a bus is usually still finishing an earlier trip. On
  2026-12-30, over 85 minutes of a weekday morning at eight tenants, such estimates 1.5 to 25 minutes
  ahead were within 5 minutes of a pass 18% of the time, and the timetable's time was 88%. A bus due
  within 90 seconds keeps its estimate, and so does a trip the timetable lacks or has over an hour later. Never limit late buses
  this way. Reseed after declaring it, because the seed publishes the timetable it reads.
- A board keeps listing a loop's first stop, under the trip that has left it, for when the bus is back.
  On 2026-12-30 most Passio tenants did, and Santa Fe showed a live departure 28 minutes after the bus had
  left on time, with nothing due for another half hour. Where the feed reads a timetable (`untrackedTrips`,
  `timetableDuringOutage` or `maxEarlyMinutes`), such a row stands for the next departure no other bus is on:
  live when the bus is due within ten minutes of it or is late for it, and otherwise at its timetable time,
  dashed. A bus counts as gone only when it is on that departure or a later one from the stop and either
  the board gives a later stop of the trip an earlier time, or a position under three minutes old puts it
  past the first stop and 300 metres away. Being far away alone proves nothing, because a bus can be late
  reaching its first stop. Without that evidence, or a timetable time, the row stays as it was. This reads
  the agency's `vehicle_positions` once more per card.
- **`stopsPerRequest`** splits a slow tenant's board into small requests. Some
  tenants answer in time that grows with the stops holding live rows: on
  2026-12-22 Island Transit took 4 to 5 seconds for its 21 card stops, about 1
  second for one station's stops, and more than the 8-second read limit for 200
  seeded stops. A station's stops stay in one request, so a card needs one small
  read. Up to three requests run at once, and a refusal stops the ones not yet
  sent. A read that would need more than eight requests takes larger ones
  instead. Leave it out for tenants that answer 200 stops quickly, because it
  raises the request count.

The sole-feed `passio` kind remains for tenants without GTFS: it maps patterns by
hand and also reads vehicles from Passio.

## TSI mobile

`tsimobile` reads a network-wide JSON train-tracking document. It must be the
only realtime feed. Declare `pollIntervalSeconds` (300 for VIA's best-effort
endpoint) and a generated `gtfsIndex`. The seed command rebuilds the index from
`stop_code` and `trip_short_name` and puts every served rail station in
`stationIndex`, even ones the schematic omits. Change the drawn subset with
aliases and sequences, then reseed. Never hand-copy opaque stop IDs into a
prediction join. The adapter shares one document across station and vehicle
queries and shows a tracked-trains-only notice until a dashed time is listed. A
train that hasn't left is listed at the document's own scheduled time for the
next three hours, dashed unless its estimate differs from the timetable by over a
minute. One whose stop or notice says it is cancelled is left out. Trains and
station codes the archive does not know are skipped, not failed, so one temporary
stop cannot hide every other train. Omit `alerts` when the operator has no live
network alert feed.

## Train map

`train_map` reads an encrypted, network-wide GeoJSON train map. It must be the
only realtime feed. Declare `decryption` (the page's published public key,
salt, IV, PBKDF2 iterations, and sealed-password length), `recordTimeZone` for
the offset-free `updated_at` stamps, and a generated `gtfsIndex`. The seed
command builds the index from `stop_code`, each stop's `stop_timezone` (or the
agency zone), and the rail `trip_short_name` numbers of `sourceAgencyIds`. It
fails if one number belongs to two routes or directions. Station times are read
in each station's own zone. `Active` trains count while their record is under 15
minutes old. `Predeparture` trains are listed as for `tsimobile`. The map adds one
only about half an hour before it leaves, so a card with a dashed time also says
later departures may be missing. A station becomes a prediction only if it has a
future estimated departure and no recorded departure. Trains and station codes
the archive does not know are skipped, not failed, because the map also tracks
services outside the static feed.

## Station timetables

`station_timetables` reads an operator's per-station departure and arrival
boards, whose rides list every ordered call. It must be the only realtime feed.
The URL holds `{station}`, `{board}`, `{from}` and `{to}`; `lookbackHours` and
`lookaheadHours` set the board window, which the API caps at 36 hours.

Each read polls only the boards it is about, so no ride is hidden for missing a
hub:

- A station card or nearby stop polls that stop's own departures board.
- Tracking a route polls both boards of its `routeStations`, the fewest stations
  that list its rides at every moment of their run. The seed prefers stations a
  ride departs from, because arrivals boards omit some rides ending there. A
  route the seed has not indexed polls its stops' departures boards instead.

Boards are cached and fail one by one. A failed board leaves the others' coaches
visible, marks the vehicle read `partial` and that station's card stale, and
the read fails only when every board does. One read polls at most 12 boards, six
at a time; past that it is partial. An empty board is a quiet station, while one
whose rides all fail to decode is a failed read.

`cityRegions` lists the region codes ending each stop's city name (`Toronto, ON`,
`Washington, D.C.`) that the agency owns, so a cross-border operator splits its
stops between national modules. Only an `ESTIMATED` departure at an owned stop,
in the future and updated within the hour, becomes a prediction; schedule-only
and cancelled calls never do. A coach appears with a fix under 10 minutes old on
a ride serving an owned stop. The seed writes `routeStations` and each line's
`directions` from the static archive.

Without a published GTFS, declare the static feed with `stationTimetables`
(`stations`, `cityRegions`, `timeZone`) and the same URL. `stations` are hubs only
the seed and the refresh jobs read, the nightly one every four days: a stop or route that no hub's rides reach
is missing from the network, so choose enough to reach every ride. They build a
GTFS archive from a week of boards: routes from line codes, stops from owned
calls, one trip per stop pattern, and directions oriented by each ride's full
call order. A board API that needs a key takes the same `auth` on
both feeds, never a key in the URL; seeding and the refresh jobs read it from the
environment. The boards are the same for every caller, so isolates still share them
at the edge, without the key.

## Ferry sailing boards

`ferry_sailing_boards` reads one JSON board per terminal and route, keyed by the
operator's terminal codes. It must be the only realtime feed.

- The URL contains `{terminal}` and `{board}`.
- Declare `timeZone` for the board's offset-free local times.
- Declare a curated `terminals` map from each code to its GTFS parent station.
- Declare every `boards` entry with its GTFS `routeId`, because the API has no
  listing endpoint. Include only boards observed to list sailings.

The seed command generates `legs` (direction and headsign per terminal pair) and
`terminalNames`, and builds one station per terminal with its berths as
platforms. A pair missing from the static feed keeps the board's route with
direction `0`. Departed and cancelled sailings are dropped. Rows show the
scheduled time plus the operator's non-routine status text, never an invented
prediction. An unrecognized board, undeclared terminal, or schema change fails
the read, and a failed read reuses the last good board as stale.

## Ferry vessel sailings

`ferry_vessel_sailings` reads the Washington State Ferries API, which publishes where each boat
is but no predicted departures. It must be the only realtime feed.

- The URL contains `{document}`, and the access code goes in `auth`.
- Declare a curated `terminals` map from each terminal ID to its GTFS stop ID.
- Declare every entry in `routes`: the API's route ID, its name and terminals, and in
  `vesselRoutes` what its boats' `OpRouteAbbrev` calls it.
- The seed command generates `legs` and `terminalNames`, as it does for sailing boards.

The boats are read every `pollIntervalSeconds`. The timetable and the cancellations are read every
five minutes, only for routes at the requested terminals. A boat is matched to its sailing by
terminal and scheduled time, or by the vessel the timetable assigns.

| What the boats show                                              | What the card shows                            |
| ---------------------------------------------------------------- | ---------------------------------------------- |
| Left the dock on this sailing, or its boat is on a later one     | Nothing                                        |
| Nothing out of the ordinary                                      | The scheduled time, dashed                     |
| Past its time, boat still at the dock                            | `at-dock`                                      |
| Its boat is on its way here and arrives after the scheduled time | `boat-late`, with the boat's estimated arrival |
| Past its time, boat still on an earlier trip                     | `boat-away`                                    |
| Past its time, no boat accounts for it                           | `unconfirmed`, for 30 minutes                  |
| Cancelled by the operator                                        | `cancelled`, until 30 minutes past its time    |

A boat's estimated arrival is the only live time shown, as the earliest its next sailing can leave.
No turnaround is added to it. The API's timetable drops a cancelled sailing without a word, so
cancelled sailings come from its time adjustments. When those can't be read, the card is stale.

## The `accept` override

`accept` changes the request media type for GTFS-RT vehicle, trip, station trip,
and `gtfs-rt` alert sources. It never changes the decoder (`format` does) or the
URL.

- Defaults: protobuf sends `application/x-protobuf` first with weighted
  fallbacks (`application/x-protobuf, application/octet-stream;q=0.9,
  */*;q=0.8`) so origins that content-negotiate strictly still answer, JSON sends
  `application/json`, and a non-GTFS source with no format sends no `Accept`.
  A `gtfs-rt` alert with no format counts as protobuf.
- Allowed overrides: `application/octet-stream`, `application/protocol-buffer`,
  `text/plain`, and `*/*`. Explicit `application/x-protobuf` and
  `application/json` are rejected; use the defaults.
- Use an override only for an origin that rejects the default (often HTTP 406).
  Use `*/*` only when it rejects the specific types too.
- Validation rejects `accept` on NextBus, `station_departures`, and JSON, RSS,
  and web alert sources rather than ignoring it.

```json
{
  "kind": "vehicle_positions",
  "url": "https://example.test/gtfs-rt/vehicle-positions.pb",
  "format": "protobuf",
  "accept": "application/octet-stream"
}
```

## Auth and secrets

Declare feed auth with `FeedAuthSchema`:

```json
"auth": { "type": "header", "headerName": "X-API-Key", "secretName": "FEED_METROLINX_API_KEY" }
```

A header sends the secret as stored. Add `"scheme": "Bearer"` when the operator wants
`Authorization: Bearer <key>` and the stored key has no such prefix.

Every GTFS-RT feed and alert request names a browser in its `User-Agent`, as Core's default, and
sends no other browser header. The page-load profile stays limited to
[static downloads](topology.md#static-topology-options). Metra's gateway refuses other clients
with a 403 before it reads the key. The licence holder approved sending that `User-Agent` to its
licensed, keyed feeds, so check Metra before changing that default. If a feed answers with a bot challenge, stop there: don't add browser
headers or work around it.

Providers stay environment-free (ADR-0007). `createAgencyRuntime` injects
`ctx.getSecret(secretName)`, and `applyFeedAuth` adds the header or query
parameter. Set the value in Cloudflare Workers secrets or `.env`. A 401 or 403
logs a warning with key registration steps and fails with `RealtimeError`.

**`token_login`** is for an operator that trades a username and password for a temporary token
and limits how many it issues:

```json
"auth": {
  "type": "token_login",
  "loginUrl": "https://example.test/api/getToken",
  "usernameSecretName": "FEED_EXAMPLE_USERNAME",
  "secretName": "FEED_EXAMPLE_PASSWORD",
  "responseTokenField": "UserToken",
  "tokenField": "token",
  "maxLoginsPerDay": 8
}
```

The login is a form POST of `username` and `password`. Each feed is then a form POST with the
token in `tokenField`. `withFeedLogins` does both beneath the shared poll, which still sees a GET
of the declared URL, so no cache key, URL or log holds the token. Declare the same `auth` on every
feed, alert source and static archive of that login, and `pollIntervalSeconds` on each live one.

- One token is shared by every isolate, data centre and refresh job. It sits in the transit
  database's `feed_logins`, encrypted under the password.
- One caller logs in at a time, and the others wait for its token.
- A token refused with HTTP 401, or with an "invalid token" JSON message, is replaced at most
  every 10 minutes. A 403 without that message more likely means the host is down, so the token is
  tried again every minute and replaced only after 30 minutes.
- One feed's refusal never takes the token from the others. While another feed accepts the token,
  the refusing feed asks for no login and backs off alone, from 30 seconds to at most 30 minutes.
  `feed_logins` records this for every isolate.
- When no feed accepts even a new token, the host may be down. Its feeds are asked again every
  minute, and the login counts as failed. If the host then changes from refusing the request to
  calling the token invalid, it is back, and a login follows at once.
- A failed login waits 10 minutes, and one whose new token no feed accepts waits 20. Each then
  doubles to at most 4 hours. Once three quarters of the day's logins are used, the rest are spread
  over the time left, so tries continue through a long outage. A new outage still gets one quick
  retry while more than one login is left.
- `maxLoginsPerDay` holds in any 24 hours, however the logins end. Set it below the operator's
  limit.
- A script without `--d1-config` keeps its own count, so `refresh-schedule-assets.ts` skips these
  feeds without that flag.
- Without a reachable database there is no login, because it would go uncounted.

For local `vite dev`, set the secret in the server environment. A feed with
`devProxyPrefix` goes through the same-origin Vite proxy with the secret applied
server-side, so the browser never sees it. Never put a key in browser env vars
or client modules. Don't retry `429`; use bounded retries only for transient
transport and server errors.

## Swiftly

Declare a single `kind: "swiftly"`, `format: "json"` feed whose URL is
`https://api.goswift.ly/real-time/<agency-key>`. It owns vehicles and departures,
so it cannot be combined with another departure source. Supplemental
`fleet_integrations` position feeds may coexist. Use header auth for the
vendor's `Authorization` credential. Agencies on the public rider pages share
the `FEED_SWIFTLY_PUBLIC_TOKEN` deployment secret. Never
commit the credential or put it in a browser variable.

Core reads `/info/<agency-key>/routes?verbose=true` hourly to join route IDs
and stop codes. Keep static route IDs as the canonical IDs. When two static routes
share a name, the directory can leave one out. Core still reads it, at the stops
the directory lists for other routes. One predictions
request names up to 50 stops and returns every route at them, because the
agencies share one key. Swiftly refuses a whole request with HTTP 400 for one
stop it no longer knows, so those stops are then asked for one at a time. Wire
documents share authenticated polling across the surface and station ports at
intervals of at least ten seconds. The adapter owns this polling, so the
provider factory does not wrap it a second time.

When the static feed declares `stripRouteIdSuffixPattern`, declare the same pattern here. Directory,
prediction and vehicle route IDs are then read without the version.

Compare the order of each directory direction's stops with the schedule's. When a
feed numbers every route the opposite way, set `directionsReversed: true`, or the
stop strip shows the buses of the other direction.

Where the schedule's stop ids are the vendor's stop codes rather than its stop
ids, set `stopIdSource: "code"`. Vehicles then carry no next stop, because the
vendor states no code for it.

Where the vendor's stop ids are the schedule's `stop_code` values, leave `stopIdSource` out and set
[`stopIdField: "stop_code"`](topology.md#multiple-feeds-and-versioned-identifiers) on the static
feed. Vehicles keep their next stop.

Where the vendor gives a few stops another code than the schedule does, map each vendor stop id to
the schedule's stop id in `stopIdOverrides`. Otherwise those stops never show a bus. Declare one only
where the two stops share a place and the same routes and directions. It comes before `stopIdSource`.

Surface reads use at most 40 subrequests, including vehicles and the route
directory, with four concurrent prediction requests. Truncated or failed
portions are marked partial; complete source failure rejects. Targeted stop
allowlists restrict the work.

Only vehicle-derived predictions are live. `scheduleBased: true` rows and
`_schedBasedVehicle` identifiers are excluded; live rows can omit
`scheduleBased`. Arrival-only calls with `atEndOfTrip: true` are excluded.
An explicit `departure: true` preserves boarding at a loop's origin even when
that platform also ends the trip. Estimated times stay as published, except that a
tracked vehicle still listed up to a minute past its time is due now: the vendor
keeps a late one listed that way until it leaves. Vehicle fixes older than five
minutes are omitted.

Where the vendor can lose a whole line's tracking while it runs, set `untrackedTrips: "timetable"`.
The excluded schedule-based calls are then kept and dashed as scheduled, so the line's stations are
never empty. First check that the vendor lists only trips that `stop_times.txt` runs that day. NCTD's
SPRINTER needs it.

Use `"timetable-unnamed"` where the vendor at times answers with empty lists while buses run. Boards and
Nearby then also list, dashed, the timetable's calls in the next three hours of trips the vendor names
nowhere, never beside the trip's own live time. Where a trip has a vehicle, only the calls from its next
stop on are listed. Tillamook County needs it: on 2026-12-29 the vendor named one trip while four ran. The
vendor's trip IDs must match `trips.txt`, and the agency needs published static schedules, so reseed after
declaring it.

`untrackedTripRouteIds` limits either form to the named routes, as it does on a `trip_updates` feed. Miami
Beach's trolleys run to a headway, so only its water taxi lists the timetable.

The vendor states no cancellation. It stops naming the trip instead, even as a schedule-based one. So a trip
yet to start is taken as cancelled, and stays off, where the vendor skips it but lists a later untracked one of
its route that starts within the hour. Otherwise a cancelled trip still shows as scheduled, so check how often
the operator cancels before declaring it.

Some tenants give the timetable back as the estimate wherever a trip waits to depart. Declare
`originEstimates: "timetable"` once those times (`departure: true`) match `stop_times.txt` and
every trip starts on a whole minute. Station cards then show a whole-minute origin time dashed, as
scheduled. An origin time with seconds in it is the vendor's own delay and stays live.

Use `"timetable-trip"` where the later stops of a waiting trip are wrong too. They are dashed until
the origin time turns live or goes. Core asks for each direction's first stop in the same request, so
a trip that starts partway along the route stays live. Nothing is hidden. LA Metro's trains need it:
on 2026-12-24, five of seven northbound A Line trains left Downtown Long Beach 8 to 11 minutes early
while the feed still timed them by the timetable at the next station.

Set `liveWithinMinutes` where estimates that far ahead are worse than the timetable. Past it, a tracked
trip lists its own timetable time, dashed. A trip whose timetable time has passed, or that the
timetable lacks, keeps its estimate, also dashed. Near estimates stay live. The agency then needs
published static schedules, so check its trip IDs match `stop_times.txt`.

## Fleet Integrations

`fleet_integrations` reads the public fleet tracker JSON document at its declared
URL. `routeIds` lists the service labels from `data.results[].route_name` that
belong to this agency. The adapter reads only vehicle identifiers, route labels,
GPS fixes, bearing and speed. Driver names, addresses and marker HTML never
enter the normalized payload or parser diagnostics.

These feeds supplement departure sources such as Swiftly. Independent source
failures preserve working data and mark the combined result partial. A targeted
vehicle-only service skips unrelated departure sources. All sources share the
caller's subrequest ceiling, including fleet polls. Wire polls share a minimum
ten-second cadence across consumers.

Fixes older than five minutes, more than one minute into the future, or outside
valid latitude/longitude ranges are omitted. Empty successful fleets stay empty;
malformed documents and upstream failures reject. Numeric strings for speed and
coordinates are supported. The adapter never turns a GPS fix into an upstream
stop prediction.

When the publisher has no static stop or shape feed for these services, declare
them in `staticTopology.vehicleOnlyRoutes`. The seed and weekly refresh retain
their catalog entries alongside GTFS routes without inventing geometry or stops.
A service whose predictions do arrive, at stops the GTFS already lists, names them
in `stopIds` so those stops keep its departures. The seed fails if a listed stop
is missing.
The route view frames the declared service area so moving vehicles stay in view,
and explicitly states that stop predictions are unavailable. Failed reads show
unavailable status, or last-known positions marked stale after a previous success. Services with real stop predictions should use
those feeds instead.

## OpenTripPlanner

Declare `kind: "opentripplanner"`, `format: "json"`, the GraphQL `url`, the
`feedId` the planner puts before static ids, and the static `routeIds` to show.
Declare `routeIdField: "short_name"` when the static ids come from route short
names. Core posts each station's stop ids to `stops(ids:)` and reads upcoming boarding
calls. Stop and route ids must be the static ones; trip ids need not be. Rows
with `realtime: false` show as scheduled. The feed gives no vehicle positions.

GraphQL errors, a changed shape, or a request whose stops are all unknown fail
the read rather than showing an empty board.

## TransLoc Ride Systems

Declare `kind: "transloc"`, `format: "json"`, the `JSONPRelay.svc` base URL,
raw numeric `routeIds`, and an optional `idPrefix` matching static GTFS IDs.
When GTFS uses route-stop identities instead of physical stop identities, declare
`stopIdField: "RouteStopId"`; the default is `StopId`. Verify this join against
seeded stops before enabling departures.
Core batches `GetStopArrivalTimes` across those routes and shares wire polls
between station and surface consumers. Only vehicle-assigned `EstimateTime`
values become live predictions. Departed calls and schedule-only entries are
excluded; empty off-hours boards remain valid.

Vehicle fixes come from `GetMapVehiclePoints`. Core anchors the published
`Seconds` GPS age to the cached response's HTTP date, falling back to receipt
time when the server omits that header. The vendor's vehicle `TimeStamp` can
be hours ahead of its own server clock. Departure epochs are UTC instants.
A failed optional vehicle poll keeps departures visible as a partial result.
An unreadable departure row or time costs only itself and marks the read partial;
a board where nothing can be read fails.

The rows state no direction. TransLoc runs each route as one repeating pattern, and
its GTFS often leaves off the return to the first stop, so the last listed stop is
not a destination. A line drawn as a ring reads "Loop"; one drawn out and back stays
unlabelled. Draw a route closed only when its shape is a real circuit.

Set `liveWithinMinutes` where the far estimates are off by much more than the timetable, as when they
ignore a scheduled layover. Past it, a stop lists the timetable's next calls for the route, dashed, in
place of the estimates. A bus with no call to stand for it keeps its estimate, also dashed.

## Downtowner rider maps

Declare `kind: "downtowner"`, `format: "json"` and the site's root URL. The site's
numbers differ from GTFS, so map its stops in `stopIds` (`routes_stops.php`) and its
routes in `routeIds` (`routes_routes.php`, which lists only routes running now). Match
stops by name and position. A route left out of the maps isn't listed and marks its
boards partial.

Set `liveWithinMinutes` where the site's far estimates run early. Past it, a stop lists the
timetable's next calls for the route, dashed, in place of the estimates. A bus with no call to stand
for it keeps its estimate, also dashed.

`routes_eta.php?stop=<n>` answers one stop per request with each bus's next call in
whole minutes, or `{}` when none is due. Core adds those to the document's `calculation_time` and refuses a
document more than five minutes old. Rows name a bus but no trip or direction, so
draw a circuit as a ring for its rows to read "Loop". For a route that always runs to one
end, give that stop in `destinations`, so other stops show `→ <name>`.
`routes_buses.php` gives vehicle fixes.

Where one bus runs several routes in turn under a single rider route, list that rider
route in `sharedLoop.routeIds` instead of `routeIds`. `sharedLoop.stopRoutes` then
gives the route at each stop. At a stop the routes share, name the stops a bus can go
to next and the route each one means:

```json
"stopRoutes": { "8": "red", "14": "blue", "13": { "8": "red", "14": "blue" } }
```

Core also reads the boards of those next stops and takes the one the bus reaches
soonest. List only the first stop after each branch, since each costs a request.

## ETA SPOT rider service

Most ETA SPOT operators publish GTFS and GTFS-Realtime under
`https://s3.amazonaws.com/etatransit.gtfs/<tenant>.etaspot.net/`
(`trip_updates.pb`, `position_updates.pb`, `alerts.pb`). Use those when they
exist, with [the rider boards beside them](#eta-spot-boards-beside-the-export).
A tenant whose bucket answers 403 can declare `kind: "etaspot"`,
`format: "json"`, its `https://<tenant>.etaspot.net/service.php` URL, `timeZone`,
and `routeMap` from the vendor's route number (`get_routes`) to the static
route_id.

One `get_stop_etas` request returns every stop. Core reads it with
`get_vehicles` and applies these rules:

- `equipmentID: "-"` marks a timetable row, which is never listed.
- A row for a named bus is live when it belongs to the run the bus is on now, or
  when its `time` differs from its `schedule`. "On Time" rows for a later run
  only repeat the timetable, and the vendor's GTFS-Realtime export omits them.
- The service keeps estimating for a bus that has stopped reporting. Rows and
  positions of a bus silent for more than eight minutes are dropped.
- If the bus list fails, only rows whose `time` differs from `schedule` stay, and
  the read is partial.
- Rows carry no trip. Each takes the nearest call its route publishes at that
  stop, by the row's `schedule`, within 15 minutes. Untimed calls are
  interpolated. A row with no match keeps its departure but has no destination.
- A bus takes the direction that serves its `nextStopID`. When both directions or
  neither do, its position and heading decide.

Each bus is listed once per stop, for its next call there. At a loop's hub that
is the arrival that ends the current run, which riders can't board. Core handles
a row that matches its trip's last call in one of two ways:

- The row's `blockID` and the static `block_id` name the bus's next trip, within
  an hour, and it starts at that stop: Core lists that departure instead, at the
  later of the predicted arrival and the scheduled departure. A loop whose
  sign is only `Inbound` or its own route, such as `Route_4`, is labelled "Loop".
- Nothing proves such a trip, because the vendor sends `0`, the feed has no
  `block_id`, or the next trip starts at another stop: the arrival stays on the
  board without a destination, so a hub never looks empty while buses run.

The seed fills `route_trip_blocks` for every `etaspot` and `etaspot_boards` agency whose feed has
blocks.

Stop numbers are static stop_ids on tenants whose GTFS comes from ETA SPOT. When
they aren't, declare `stopIdAliases: "static-code"` to join `extID` from
`get_stops` to the static stop code, which costs one hourly request. Check every
stop with `get_stops`, and list the misses in `stopIdOverrides`, keyed by the
vendor's stop number. A listed number may also be another stop's static ID. Rows at
stops the static feed lacks can't appear on a card.

`get_routes` lists only the routes running this season. If some of the
operator's routes are missing from it, declare `routeAbbreviations`, from the
vendor's `abbr` to the static route_id. Core then looks up any running route that
`routeMap` doesn't number, for one more hourly request.

A bus left logged on while parked can read as minutes away from a trip hours
off. Declare `maxScheduleOffsetMinutes` to drop estimates further than that from
their row's timetable time, early or late. The bus stays on the map. Set the limit in
hours, not minutes: a bus running later than it disappears from the boards.

Some tenants answer `Invalid Token!!` without the key their rider page sends.
Declare it as `query_param` auth and keep it in a deployment secret.

### ETA SPOT boards beside the export

The export lists only the trip each bus is running now. A bus due at a hub is
exported as an arrival that ends there, so on 2026-12-23 hubs showed empty boards
while more than 15 buses ran. Declare `etaspot_boards` beside `vehicle_positions`
and `trip_updates` to add what the rider boards know. It takes the same fields as
`etaspot`:

```json
{
  "kind": "etaspot_boards",
  "format": "json",
  "url": "https://tenant.etaspot.net/service.php",
  "timeZone": "America/Denver",
  "routeMap": { "18": "76125" },
  "routeAbbreviations": { "2": "76125" },
  "stopIdAliases": "static-id",
  "pollIntervalSeconds": 30
}
```

Keep the export: it can list buses the rider service leaves out. Core applies the
rules above, and also:

- An exported departure always stands. A board row for the same bus at the same
  stop, or for the same trip, is dropped.
- An on-time row for a later run is added only at the stop where that trip starts,
  within an hour, and only when the static block proves the bus runs it. This finds
  the next departure when a bus ends one trip and starts the next at another stop.
- An arrival is dropped when the block proves the bus next leaves from another stop.
- One bus's outdated estimates are skipped. The read is partial only when every
  row is outdated.

Other on-time rows for later runs stay off the board, so a stop can list fewer
departures than the rider page.

On these tenants `extID` in `get_stops` is the static stop_id. Declare
`stopIdAliases: "static-id"` when it differs from the vendor's own `id`. If the
static calendar removes days on which buses still run, repeat the trip feed's
`ignoreCalendarRemovals: true` here.

A read costs one `get_stop_etas` request naming the stops it wants, one
`get_vehicles`, and `get_stops` once an hour when `stopIdAliases` is declared. Every
station card asks for the same stops, so they share the first two for one poll
interval. More than 250 stops are read as the unfiltered board. Reseed the agency
after declaring the kind, because hub departures need `route_trip_blocks`. Until
then they show as arrivals without a destination.

## TripSpark InfoWeb planners

Declare `kind: "infoweb"` for a trip planner whose page posts to `/InfoWeb`, once called Trapeze
InfoWeb. TripSpark MyRide sites are a different product and use `tripspark`. `url` is the planner's
origin and `timeZone` the zone of its times. No key or session is needed:

```json
{
  "kind": "infoweb",
  "format": "json",
  "url": "https://planner.example.org",
  "timeZone": "America/Denver",
  "stopIds": { "209": "8434" },
  "pollIntervalSeconds": 30
}
```

Departures come from `GetBusTimes`, one request per stop and at most 14 in a read. As on the rider
page, a row is live when it has a `RealTime` and `IgnoreAdherence` is false. Other rows are left to
the timetable. Each live row joins the published call of its route at that stop with the same
scheduled time, so the static feed must be current. Its trip gives the direction and destination.
A row that joins none still shows, named by the bus's sign.

Lines are matched by `route_short_name`. A shared planner also lists other operators' lines, which
are skipped. Boards must state the stop's public `stop_code`, so a planner that renumbers its stops
fails instead of showing another stop's buses. When the planner's stop IDs differ from the static
ones, map them with `stopIds`. `GetLines` and then `GetLineDirectionDetails`, both on
`/TI_FixedRoute_Line`, list each stop's `stopId` and `stopPublicId`. A stop left out of `stopIds`
shows its timetable only. No fleet positions are published.

For its notices, see [InfoWeb notices](alert-sources.md#infoweb-notices).

## CoachTracker boards

Declare `kind: "coachtracker_boards"` for an intercity operator whose "CoachTracker" page calls
`public-departures-by-stop-v1`. `url` is the `API_URL` in the page's `/configs/global.js`, which also
holds the public page key. Keep that key in a secret and out of the repository:

```json
{
  "kind": "coachtracker_boards",
  "format": "json",
  "url": "https://tracker.example.org/api",
  "auth": { "type": "query_param", "parameterName": "api_key", "secretName": "FEED_EXAMPLE_KEY" },
  "routeMap": { "801": "MAIN", "802": "MAIN" },
  "stops": {
    "Depot": { "id": "1196" },
    "MarketSB": { "id": "1208", "routes": ["801"] },
    "MarketNB": { "id": "1208", "routes": ["802"] }
  },
  "pollIntervalSeconds": 60
}
```

A read costs one request per stop, at most 14. `routeMap` turns the tracker's booking routes into
static routes, and a route it doesn't list is left out. Give a stop its `routes` only where one
tracker stop covers two static stops, so a coach is listed on its own side of the road.

A row is live only when its `estimated_departure_time_unix` is still ahead and none of its tracking
flags says that the trip is cancelled, curtailed, untracked, past the stop or skipping it.
`live_departure_time_unix` is when the coach left. Other rows are left to the timetable. Live rows
join published calls as [InfoWeb](#tripspark-infoweb-planners) rows do. A wrong key and an unknown
stop answer HTTP 200 with an error code, which fails the read. The tracker names no vehicles, so no
fleet positions are published.

## Arrival pages

Declare `kind: "arrival_pages"` for a rider site that serves one HTML page of arrivals per stop, with
a trip ID and scheduled time in each row's title. `url` is the page and `timeZone` the zone of its
times. Stops are asked for by their static `stop_id`:

```json
{
  "kind": "arrival_pages",
  "format": "html",
  "url": "https://bus.example.org/busstop",
  "timeZone": "America/New_York",
  "pollIntervalSeconds": 30
}
```

A read costs one request per stop, at most 14. A row is live when its icon says "Bus is reporting".
"Bus is not reporting" marks a timetable time, which is left to the timetable. Live rows join
published calls as [InfoWeb](#tripspark-infoweb-planners) rows do, and need a current static feed for
the same reason. Times are whole minutes, so a bus still listed stays due for one more poll interval. A page must name the stop it was asked for, but an unknown stop and a quiet one both
say "No current prediction", so check that `stop_id`s still match after a static release. No fleet
positions are published.

### Bus listings

Add `"layout": "bus-listing"` for a page that lists upcoming buses by number and names no trip, asked
for as `?s=<stop_id>`. Each row's link states the route's `route_short_name` in `r`.

- `Bus 310 · 11:55 AM`, `arriving in 3 minutes`, `Arriving` and `Departing` are live. A
  `scheduled` or `scheduled (no GPS signal)` row has no bus, so it is the timetable's and never live.
  `Departed` is dropped. Any other wording marks the read partial.
- Minutes count from the page's own `last update` clock. A page over five minutes old fails.
- Rows are never joined to a trip. Each shows the sign the page gives it.
- The timetable is read only to drop a bus that ends here, and only when every published call it could
  be is a last call with that sign. Without the timetable, every bus stays and the read is partial.
- The page lists the next 25 rows at a stop, timetable rows included, so at a busy hub a tracked bus
  further ahead isn't listed yet.

## Route and stop estimates

Declare `kind: "route_stop_etas"` for an operator's own service that answers for one route at one stop
with the next few times and no trip:

```json
{
  "kind": "route_stop_etas",
  "format": "json",
  "url": "https://bus.example.org/getjsondata.aspx",
  "timeZone": "America/New_York",
  "pollIntervalSeconds": 30
}
```

Core asks `<url>?getData=getETA&route_id=…&stop_id=…` with static IDs. An entry reads `8 mins|R`,
`DUE|R` or `8:22 PM|R` when it is live. `S` marks a timetable time, which is left to the timetable.

A read costs one request per route and stop, so only pairs with a published call from 90 minutes ago to
75 minutes ahead are asked for, nearest first, at most 28. A read that leaves any out is partial. The
feed therefore needs a current static feed, and a bus over 90 minutes late may be missed. Check the most
pairs a hub reaches in one read before adding an agency, as each is a fetch.

The service ignores direction and lists buses that end at the stop too. A live time is compared with
the published calls it could be, from 30 minutes before it to 10 after. When all of them only end there
it is dropped, but each of those calls explains one bus only. Any further live time is kept, as it may
be a very late departure. When some do, or they go to different places, the bus names each destination it may have, such as
`Depot or Mall`. Otherwise it takes the nearest trip. An answer must name the stop it was asked for. No fleet
positions are published.

## WebWatch trackers

Declare `kind: "webwatch"` for a Trapeze TransitMaster WebWatch site, whose pages end in `.aspx` under a
path such as `/TMWebWatch/`:

```json
{
  "kind": "webwatch",
  "format": "json",
  "url": "https://tracker.example.org/TMWebWatch/",
  "timeZone": "America/Chicago",
  "directionIds": { "1": 0, "2": 0, "3": 1, "4": 1 },
  "pollIntervalSeconds": 30
}
```

Core reads the route list from `MultiRoute.aspx/getRouteInfo` once an hour and stop times from
`GoogleMap.aspx/getStopTimes`. The tracker's route abbreviations must be static route IDs, and its stop
IDs must be static stop codes. Where they are the tracker's own, `stopIds` maps each static stop ID
on the map to its number; `GoogleMap.aspx/getStops` lists them with coordinates. `directionIds` maps each direction the tracker numbers, such as 2 for
North, to the static `direction_id`. `Arrivals.aspx/getDirections` lists a route's own.

One request asks for up to 30 pairs of a route and a stop, each in every direction. The tracker fails
once an answer passes about 100 KB. A read sends at most six such requests, and one that leaves pairs
out is partial. The tracker lists the next three buses in a direction.

A row without a predicted time is the timetable's own and is left to it, as is a canceled one. Other
rows take the published call at their scheduled time, or up to 15 minutes later where the bus waits,
since the tracker states the arrival and the timetable the departure. A bus that no call explains stays
on the board without a destination, and removes no timetable time. A route the timetable has but the tracker doesn't list has no live
times. Core reads no positions from this kind.

The tracker lists no times at a route's first stop, so a terminal's board stays empty while it works. Set
`untrackedTrips: "timetable"` to list the calls it says nothing of in the next three hours, dashed rather
than live. A call leaves at its time where the tracker answered for the stop, and a canceled trip gets
none. Reseed after declaring it.

## Clever Devices BusTime

Declare `kind: "bustime"`, `format: "xml"`, and the public `/bustime/map` base
URL. Core polls `getBusesForRouteAll.jsp` and requests `getStopPredictions.jsp`
only for selected stops, using seeded public stop codes and route membership.
Ambiguous stop codes fail instead of selecting a different platform. Boards are
bounded and incomplete reads remain partial.

Only vehicle-linked predictions explicitly marked `scheduled=false` become
live departures. `DUE` and minute countdowns are anchored to the cached response's
HTTP date, with receipt time used when absent. Cache hits never advance an old
countdown. `DUE` stays imminent for one 30-second poll interval after that
observation, then expires. Vehicle positions use the document observation time because this
public format has no GPS fix timestamp. Native block IDs are not GTFS trip IDs;
Core uses synthetic vehicle/route identities and topology-based directions.

A tracker may code a route differently from its timetable, such as `SY54` for short name `Sy 54`.
Declare `routeCodes: "compact"` there, which compares the route ID in capitals without spaces, and
set `staticTopology.routeIdField` to `short_name`. Two routes with one code fail the read.

### BusTime text pages

Declare `format: "html"`, the public `/bustime/wireless/html` base URL and `timeZone` for a tenant
that serves neither feed to riders. Core reads `eta.jsp` for selected stops only, by the same public
stop codes. A departure with a vehicle number is live, and one marked `SCH` is left to the
timetable. The day's last bus says `(Last vehicle for route)` instead of `SCH`, or after its number
once it is tracked, as in `(Vehicle 151 - Last vehicle for route)`. The page must name the stop that
was asked for, and its clock must be within five minutes of the read, so a stuck page fails instead
of showing old countdowns.

The page prints route labels, so set `staticTopology.routeIdField` to `short_name`. It gives a
destination but no direction, trip or vehicle position. Riders see the destination it prints.
Before adding an agency, check that each one is a headsign in its timetable for that route.

### BusTime JSON

Declare `format: "json"` for the BusTime developer API's `bustime-response`
documents, with `timeZone` for their offset-free local stamps. `url` is the API
base, queried as `<url>/getpredictions?format=json&stpid=…`; a proxy that serves
one URL declares `methodParameter` instead, giving `<url>?<name>=getpredictions&stpid=…`.
`stopsPerRequest` and `routesPerRequest` batch up to ten identifiers. A rider proxy that names its
predictions `predictionsforstop` declares that as `predictionsMethod`, and one with no
`getvehicles` declares `vehiclePositions: false`. A read
sends at most 40 requests, four at a time, shared by vehicles and predictions.

Predictions are keyed by public stop code. A call needs an assigned vehicle, and
cancelled, expressed and discharge-only rows are excluded. Delayed rows (`dly`,
or a `DLY` countdown) and five-minute-old rows are excluded and mark the read
partial. A repeated fall-back local time reads as the instant nearest the
response.
`No arrival times` and `No service scheduled` are quiet stops. So is
`No data found for parameter` when another stop in the same response has calls, since every
requested stop is in the static feed; alone, it also means an unknown stop. Any other stop
error, or a stop the response omits, marks the read partial.

`tripJoin: "block-start"` joins `tablockid` and `stst` to the static `block_id`
and first departure on service date `stsd`, for feeds whose `tatripid` isn't the
GTFS trip ID. The seed and weekly refresh then fill `route_trip_blocks`. Only a
single trip in service that day joins. Other predictions are dropped and mark the
read partial, so an unseeded database shows none; unmatched vehicles keep a
vendor identity. If the lookup itself fails, predictions also keep a vendor
identity and the read is partial, so a storage fault doesn't blank every board.
Verify the join against a live capture before declaring it.

## Connexionz

Declare `kind: "connexionz"` for a Trapeze Connexionz host. `url` is its
`api/transit` base, `projectTag` the operator's project on a host several
operators share, and `routeNames` maps each route number (`No`) to the route
name the host publishes:

```json
{
  "kind": "connexionz",
  "format": "json",
  "url": "https://operator.example/rtt/public/api/transit",
  "projectTag": 7,
  "timeZone": "America/Denver",
  "routeNames": { "R1": "river loop" }
}
```

Departures are read from `PlatformET?Tag=<stop_id>`, one request per stop. A read
makes at most 14 requests, stop boards and route positions together, so a wider
read is partial. Before declaring the feed, check
that the tags are the static stop IDs and `No` the static route IDs, or map them. Estimates
are minutes after the document's local `Created` clock and name no trip. Each
joins the nearest scheduled call of its route at that stop, which needs the
published timetable, and an estimate matching a trip's last call is dropped so a
loop's ending arrival never reads as a departure.

Vehicles come from `RoutePosition`, one request per route. A position's `tag` is
the running trip's static `trip_id`, and no bus number is published. Documents
older than five minutes are rejected.

When the published GTFS comes from another vendor, the host's numbering differs.
Map it with `routeIds`, the host's `No` to static route ID, and `stopTags`,
static stop ID to platform tag. Several numbers may share one static route:

```json
"routeIds": { "101": "12495" },
"stopTags": { "2506730": "495" }
```

Take each pair from the host's `MapData`, and confirm it by position and by a
published stop code or name, never by the nearest platform alone. A stop left out
of `stopTags` is never requested and shows its timetable only. With `stopTags`,
a position's `tag` is the host's own trip number, so vehicles carry no trip ID.

Set `dropUnmatched` for a host that goes on estimating for buses that aren't coming. Only estimates
matching a published trip are then listed. The vehicles stay on the map. A real extra or very late
bus loses its board row, so capture arrivals before declaring it.

### Connexionz boards beside GTFS-RT

A Connexionz `gtfsrealtime.aspx/tripupdate` feed lists only the call a bus has
just made, its next call, and the first call of each trip it is assigned within
the hour. On 2026-12-23 all 16 hosts checked listed one or two calls per trip, so
a stop further along showed nothing until the bus was almost there. Declare
`connexionz_boards` beside `vehicle_positions` and `trip_updates` to fill in the
rest. It takes the same `url`, `projectTag` and `timeZone` as `connexionz`, and
the seed publishes the timetable it reads:

```json
{
  "kind": "connexionz_boards",
  "format": "json",
  "url": "https://operator.example/rtt/public/api/transit",
  "projectTag": 1,
  "timeZone": "America/Denver",
  "pollIntervalSeconds": 30
}
```

Use both sources, never the boards alone. A board times the bus's arrival, so at
the stop where a trip starts it runs early by the layover, and it drops a bus
already waiting there. Core therefore:

- keeps every call the trip feed lists, and drops the board row for the same bus;
- shows a trip's first call from the boards only before its scheduled start, at
  that start or later if the bus is running late;
- otherwise adds each board row, matched to a trip by route, sign and time. The
  board's destination is the static `trip_headsign`.

At a mid-route stop where buses wait for the timetable, a board row shows when the
bus pulls in, not when it leaves. On 2026-12-23 a Golden Empire bus shown for
08:17 at Downtown Transit Center arrived at 08:16 and waited toward its 08:30
departure. Trip updates then list it as due while it waits. Core leaves the time
alone: moving it to the timetable would show a bus running early too late.

Vehicles and alerts still come from GTFS-RT. A card costs one request per stop
it covers, shared for one poll interval, and a wider read asks for at most 12
stops. Stops past that keep their trip updates. A failed board marks the read
partial. An operator whose every stop starts or ends a trip gains nothing here.

## Countdown boards and signed queries

A `station_departures` mapping can use `$` for a root row array and for a row
that is itself one departure. `timeFormat: "countdown-seconds"` adds `timeField`
seconds to `updatedAtField`, interpreted in `timeZone`. `maxAgeSeconds` bounds
that source observation. `realtimeOnly: true` excludes rows whose `realtimeField`
is false. `delaySecondsField` and `stopSequenceField` preserve published trip
facts. Declare a feed's required public request headers in `headers`.

A GTFS-RT trip feed can declare `emptyTripUpdates: "error"` when a header-only
payload cannot establish live coverage. This check precedes requested stop
filters, so a valid feed with no matching nearby calls remains a valid read.
Declare `"momentary"` instead for a publisher whose file is empty for a second or
two at a time, as TTC's subway feed is while it is rebuilt. Station boards then
list a complete read under 45 seconds old without a stale mark and without
another request. If neither the Worker instance nor its data centre has one, they
ask once more after a second. A feed that stays empty is still marked stale.

When most live trips are on routes the agency's station index doesn't know, Core
takes the feed as renumbered and marks the agency's boards stale. Some operators
also run another agency's buses and list them in their own feed, as Golden Gate
Transit does Marin Transit's. Name those routes in the `trip_updates` feed's
`partnerRouteIds` and neither the boards nor the daily live timetable check
counts them. List only routes another agency already publishes.

TransLoc feeds have the equivalent `emptyArrivals: "error"` option, which
requires an unexpired vehicle-assigned estimate on a declared route before
applying caller filters.

Minute-signed query authentication declares `type: "custom"`,
`scheme: "sha256-minute"`, `keySecretName`, `secretName`, `keyParameter`, and
`signatureParameter`. Both secret names must resolve through the `FEED_`
namespace. The signature is uppercase SHA-256 of the private secret followed by
UTC `yyyyMMddTHHmmZ`. Authentication uses Web Crypto on both runtimes; diagnostic
URLs redact the public key and generated signature. Vehicle-only GTFS-RT reads
skip trip updates and their cancellation source.

## Local-time and stop-code boards

A GET `station_departures` URL can substitute `{date}` as `yyyyMMdd` in
`dateTimezone`. `requestStopIdPattern` extracts the request ID from the first
capture group while keeping the seeded stop ID on returned predictions. Where it matches some of a
station's platforms, only those are asked for, so a rail board leaves out the station's bus bays.
Set `emptyBoardIsError` where an empty root array can mean an unknown stop as well as a quiet
one. A station whose boards are all empty then counts as a failed read. When another of its stops
lists buses, the empty ones are taken as quiet and logged, so a renumbered stop can be found.

`responseMapping.timeFormat: "local-time"` reads `HH:mm:ss` in `timeZone`,
including extended hours through `47:59:59`. It places the clock in the window
from six hours before receipt to eighteen hours after receipt, resolving the
calendar day in the operator's zone. Use this only for a current departure
board, not a day-long timetable. Numeric `1` and `0` flags are accepted beside
booleans. A route-level `terminalField` excludes arrival-only boards.

`responseMapping.timeFormat: "clock-12h"` reads times such as "1:05 pm" in `timeZone` on the
calendar day in `dateField`, given as `yyyy-MM-dd` with or without a midnight clock.
A board that publishes no date leaves `dateField` out; the clock is then placed like
`local-time`, so use it only for a current departure board.

`timeFormat: "epoch-seconds"` reads numeric Unix times in seconds. A row with no time fails the
read, so name the time field in `realtimePresenceField` when timetable rows omit it.

Some WordPress boards answer only with a token that their public page asks for first, without
signing in. Declare it in `pageToken` as `{ url, field, headerName }`, where `url` is a JSON
document on the feed's own origin. Core keeps the token in memory for an hour, asks for a new
one once when a read with a kept token fails, and never logs it. Don't use it for a token that
needs a sign-in, a form or a bot challenge.

## Zenbus publicapp

`zenbus` reads the publicapp protobuf poll, rather than treating it as GTFS-RT.
It must be the sole realtime feed. Declare `format: "protobuf"` and a polling
interval of at least the operator's web-app cadence. The seed generates
`gtfsIndex` from the native itinerary IDs, ordered stops, route codes and
inferred directions. Vehicle and station consumers share one network poll.

Only columns with a position under five minutes old produce predictions. Calls
must have an `estimactual` time after now and be at or beyond the live target
stop. Aimed-only calls, cancellations, non-passenger service and final calls
are excluded. Relative times use the publisher's UTC midnight, preserving the
service day across time zones. IDs remain exact decimal strings.

For source-native topology, declare `zenbus: { "timeZone": "America/Toronto" }`
on a static feed whose URL is the publicapp `static-data` endpoint. Manual
seeding and weekly refresh read seven dates so weekday and weekend itineraries
remain in the catalog. Native shape points are retained. The generated archive
contains topology patterns, not a timetable service. Its placeholder times
never supply live departures. Reseeding also regenerates the message source's
`stopCodeMap` from the same stop identities.

## Cityway stop boards

A `cityway` feed declares its API origin in `url`, the operator's schedules
page in `riderPageUrl`, `networkId`, `timeZone`, and a seed-generated `stopMap`.
The seeder walks the line/direction roster and joins public stop codes and
boarding coordinates to GTFS stops. Nearby duplicate GTFS records for one code
share the vendor boarding identity. It leaves out a stop and route where every trip on the
calendar ends, as each board costs a request; anything the static feed can't settle stays.
Runtime queries use that index, never a network-wide roster crawl.

The adapter discovers the public `apikey` from the rider iframe and caches it
for an hour. Boards are requested by logical stop, line and direction, because
the returned journeys omit route IDs. Only non-null `RealTime` values are live;
rows without them retain `TheoreticalTime` and remain marked scheduled.
`EntryNotAllowed` prohibits boarding; `ExitNotAllowed` does not. Offset-free
times use the feed's `timeZone`.

Use a sparse `pollIntervalSeconds`, normally 60. Stop-board requests are
sequential, capped by the invocation budget and a 60-request-per-minute host
limit. Truncation or a failed board is partial, never a complete empty result.
This feed serves departures only; SignalR vehicle tracking is not declared.

## Peak Transit rider JSON

The `peak_transit` feed kind reads the API behind a Peak Transit rider page, for an operator whose
GTFS-Realtime export is not published. An operator that does publish
`data.peaktransit.com/gtfsrt/<id>/` uses the ordinary protobuf feeds instead.

```json
{
  "kind": "peak_transit",
  "format": "json",
  "url": "https://api.peaktransit.com/v5/index.php?app_id=_RIDER",
  "auth": { "type": "query_param", "parameterName": "key", "secretName": "FEED_PEAK_TRANSIT_KEY" },
  "operatorId": 196,
  "routes": { "<peak routeID>": "<static route_id>" },
  "stops": { "<peak stopID>": "<static stop_id>" }
}
```

The key is the public one in the rider page's own script. The reader calls `eta`, `route2` and
`vehicles2`, and maps Peak IDs with the two tables; build them from `route2` and `stop` against the
static feed. An unmapped route or stop with a coming estimate makes the board partial.

`eta` states two times for each route and stop and names no trip. It goes on restating the timetable
for a route whose buses have stopped reporting, so an estimate is marked live only while a bus on its
route has reported within eight minutes; a parked bus reports every five. A route whose `LastETACalc` is over five minutes old gives
no estimates.

Far estimates mostly restate the timetable, so set `liveWithinMinutes` from recordings of the
operator. Past it, a stop lists the timetable's times, and an estimate no call can stand for stays,
dashed. Peak, TransLoc and Downtowner state no scheduled time, so under this option their estimate
stays live where the stop had a call by the limit and has none past it that the bus could be running
to: it is late. Reseed after declaring it.

Peak states no direction. For a route that runs two ways, `stopDirections` gives the static
`direction_id` at each Peak stop the timetable serves one way only, keyed by Peak route then stop.
The direction stays marked inferred. The route's unlisted stops get no direction, and nearby cards
name no destination there. A vehicle on such a route takes its direction from its position and heading
against the route's drawn shapes, or its static stops where a shape is missing.

## RTPredictions boards

The `rt_predictions` feed kind reads an operator's `rtpredictions` and `rtvehicles` JSON.

```json
{
  "kind": "rt_predictions",
  "format": "json",
  "url": "https://api.example.org",
  "auth": { "type": "query_param", "parameterName": "key", "secretName": "FEED_EXAMPLE_KEY" },
  "timeZone": "America/New_York"
}
```

`rtpredictions` answers for exactly one `stopid` and lists only published trips, about an hour ahead.
The reader therefore asks only for stops whose timetable has a departure in the last three hours,
since a bus can run that late, or soon enough to be listed. A read takes up to 28
stops, six at a time, and is partial past that, after giving every route its nearest stop. More than
14 stops, as at a terminal with a stop for each gate, share one edge copy, kept only when every stop
answered. Reads are at least 30 seconds apart.

`ExternalTripId` is the static `trip_id` and joins a row to its call. `RouteId` is the public number.
Times are whole local minutes. `VehicleId` 0 means that no bus is assigned and the time is the
timetable's, so the row is not marked live.

`rtvehicles` states no trip. A bus takes its direction from a destination that only one direction of
its route has, or else from its position. Route 0 is a bus between trips.

An error answer repeats the requested address with its key, so never log or show one. The URL must
use HTTPS.

## BusWhere rider JSON

The `buswhere` feed kind reads `<url>/routes/<slug>.json`, the document behind each BusWhere route
page. It names no route or stop, so the manifest lists every slug with its static route and a
BusWhere-to-static stop table, built from the `stops` in the route page's `Maps.data`.

```json
{
  "kind": "buswhere",
  "format": "json",
  "url": "https://buswhere.com/<organization>",
  "routes": [
    {
      "routeId": "<static route_id>",
      "slug": "<slug>",
      "stops": { "<id>": { "stopId": "<stop_id>", "lat": 0, "lon": 0 } }
    }
  ]
}
```

A route that is not running is left out of the operator's route list, and its `.json` address answers
with a redirect to another route, which reads as no times. A renamed slug reads the same way, so compare
the slugs with the route list when an operator changes routes. An unmapped stop is left out, and a
route with no stop mapped makes the board partial. Vehicle positions are shown only while the bus has reported within three minutes.

Nothing says when a time was calculated, and BusWhere can repeat old times while its buses move on.
So a time is listed as live only when the soonest one stated fits a bus: one that reported within
three minutes is within 250 m of that stop, plus 20 m for each second stated. Where the document
states times bus by bus, each bus is judged by its own soonest time, since a document can list buses
working other routes, frozen at times of their own. Otherwise the route's soonest time stands for
all of them. Live times go no
further than ten minutes ahead. Everything else gives way to the timetable's times, as
[`withTimetableStandIns`](../../src/infrastructure/realtime/timetableStandIns.ts) lists them: a bus
with no call to stand for it keeps its estimate, dashed. `lat` and `lon` are the stop's place in
`Maps.data`, which is what BusWhere counts down to. A slug that serves two static routes is listed
under each, and each time goes to the route whose call is nearest. Declare `untrackedTrips: "timetable"`
and `timetableDuringOutage: true` (see [the two settings](#sources-that-dont-answer)), or a route that
isn't running and a stop BusWhere states nothing for show a blank board.

## Passio stop boards

A `passio` feed declares `userId`, the vendor timestamp `timeZone`, and
seed-generated `routeMap` and `stopRoutes`. The vendor clock may differ from the
agency timezone. `routeMap` preserves every native pattern as an alias of its
public route. The stop board omits a request `routeId` to read live assignments
across those patterns; a pattern-specific board may contain only an old
schedule fallback. Returned predictions are deduplicated after decoding.

The adapter excludes GPS-error, outdated and out-of-service estimates, and marks
an unusable nonempty board stale. A bus gone quiet is listed as "Delayed" or
dropped by the same ages as on [stop boards](#passio-stop-boards), whatever GPS
notice it carries. It leaves the read complete unless no stop read has a current
row. An invocation budget bounds per-stop reads. The network vehicle board is polled separately
and collapses duplicate physical buses.

For an operator without static GTFS, declare `passio: { userId, timeZone }` on
its static feed and `routeIdField: "short_name"` on `staticTopology`. Seeding
builds topology from native patterns, ordered stops and route points. Its
pattern-only archive has no service calendar and supplies no scheduled arrivals.

## Hubup revised calls

A `hubup` feed declares the passenger API origin in `url`, `tailsUrl`,
`companyTag`, and `timeZone`. Live tails join their revised trip and next-call
identity through the trip-detail endpoint. The adapter resolves revised stops
to real stop IDs, discards calls preceding the live next stop, and adds
`fg_lateness` in minutes to the remaining scheduled calls. Distance remaining
is not a time prediction. A tail without live lateness supplies no arrivals.

Only fresh observations belonging to the requested company and routes count.
An unresolved next-call identity or a stale nonempty scoped feed fails the read.
Extended clocks such as `25:05` stay with the overnight trip's service day.
Vehicle-only queries skip the trip-detail read.

## Samsara station boards

`samsara_boards` declares a station-selectable JSON board in `url`, the public
Samsara `trackerOrigin`, its `orgId`, and a seed-generated `stations` map. Each
station carries its exact board name, coordinates, and source-native route IDs.
Set `pollIntervalSeconds` and `requestsPerMinute` to bound both origins.

The board discovers operator-published sharing links. Core reads their computed
`etaMs` and `etaRefreshedAtMs` through the public tracker protocol, using an
anonymous session and CSRF token kept on the server. No operator credential or
sharing token belongs in a manifest. Cookie rotation is retained; a rejected
session is renewed once within the request budget.

For route reads, a small set of hub boards covers the requested routes. Each
sharing link supplies the complete route's jobs, joined to seeded stops by
the nearest coordinates within 150 metres, requiring a 25-metre lead over any
other candidate. The anchor job also checks its exact
station name and job ID. Nearby reads retain the requested stop allowlist.
Unknown or ambiguous jobs never acquire a guessed stop identity. Fleet-only
reads use the hub boards' fresh GPS fixes without requesting departure trackers.

Only computed, future stop arrival estimates refreshed within twenty minutes
become predictions. Timetable times, completed calls, and the route's terminal
arrival never become boardable departures. Scheduled dwell is not added to
manufacture a departure estimate. Fleet fixes expire after three minutes and
are assigned to the vehicle's most recently started observed route. A failed
job preserves other successful jobs and marks the result partial; an entirely
failed read throws. Complete empty boards remain valid empty results. With no
public advisory channel, omit `alerts` so status remains unavailable.

## Cadavl SWIV

`cadavl_swiv` reads the public rider JSON behind a Cadavl SWIV Live Bus
Tracker. It must be the only realtime feed. Declare `url` as the tenant's
`proxy/restWS` base, `timeZone`, and `pollIntervalSeconds`. The seed fills
`stopMap` (static `stop_id` to SWIV `idPointArret`) and `lineMap` (SWIV
`idLigne` to static `route_id`) from `/topo`, joining `stopCode` to `stop_code`
and line `mnemo` to `route_id`, else to a unique `route_short_name`. Declare both
empty before the first seed. A SWIV stop or line with no single static match
fails the seed; reseed when either side renumbers.

- A feed with no `stop_code` at all joins `stopCode` to `stop_id` instead. SWIV
  stops the timetable does not list are left out, and the seed fails if more
  than a tenth are.
- `lineAliases` maps a `mnemo` that joins neither way to a `route_id`.
  `unmappedLines` names lines the timetable does not publish: their departures
  mark a board partial and their buses carry no route.

- Vehicles come from one `topo/vehicules` read, which also answers the network
  snapshot. The document has no fix time, so the read time stands in, and a
  fleet of two or more buses whose positions have not changed for ten minutes
  fails the read. Buses on an unmapped line are skipped.
- Departures come from `horaires/pta/{idPointArret}`, one request per stop, and
  only for stops a caller names. A read with no stop allowlist never sweeps the
  network. Reads run sequentially, at most 13 per refresh: on Workers a cold
  read is a cache lookup, a fetch and a cache write, all counted against the 50
  subrequests. Each route's nearest stop is read before any route's second. A
  truncated read is partial, and so is one naming a stop or
  returning a line that the seeded maps lack.
- SWIV answers an unknown `idPointArret` with 200 and an empty board, so a stop
  renumbering reads as quiet until the nightly job or a seed rebuilds the maps.
- Rows carry seconds after local midnight with no date: `horaire` is the
  prediction, `horaireApplicable` the schedule. Core places them from six
  hours before the read to eighteen after.
- Following the rider page, `etatPassage` 1 (struck out) and 2 (no prediction)
  rows are dropped, and `etatHoraire` 0 (boxed) rows are not live.
- SWIV calls tomorrow's buses estimates, so set `liveWithinMinutes`. Past it, a
  row shows its own `horaireApplicable` time, dashed. A row scheduled within the limit is a late
  bus and stays live.
- Rows carry no trip ID. Each departure takes a `swiv:` identity from
  `idHoraire` and the destination as its headsign.
- A failed board marks the read partial, including a board whose times all
  passed more than five minutes ago. If every board fails the read fails, so
  cards keep their last departures as stale. A failed vehicle document fails a
  vehicle-only read and marks a read with boards partial. An empty
  `listeHoraires` is a quiet board.
- SWIV's `iv/message` channel holds the tracker's rider banner. Read it with a
  [`notice-list`](alert-sources.md#notice-list) alert source, `title` and `id` both
  `message`. It names no dates, and its `ligne` list has not been seen filled, so
  leave routes undeclared and each notice stays systemwide.

## Network station countdowns

A GET `station_departures` feed can use `responseMapping.networkStations` for
one network-wide board. Declare the station array `path`, native `idField`,
`groupsField`, and a `stopCodes` map from seeded boarding IDs to native station
codes. `departuresField` selects each group's message array; the ordinary field
mapping then reads each message. `routeAliases` maps published service tokens
such as colors to canonical routes; `directionAliases` maps group labels to 0/1.
Unknown services or missing station records fail the read.

Countdowns accept finite nonnegative numeric values or decimal strings and use
the message's own `updatedAtField`. Cached reads retain the same absolute time
and recheck source age. Network messages without train IDs use an observation
identity scoped to station, route, direction, destination and prediction time,
so array order cannot impersonate a persistent train. They supply no GPS fixes.
With `tripIdField`, a prediction keeps the operator's own trip ID instead.
A URL may use `{timestamp}` for an epoch-millisecond poll bucket when the
operator's frontend requires a cache-busting query parameter.
