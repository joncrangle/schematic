# Changelog

Schematic uses calendar versions (`vYYYY.M.N`). See [releasing](docs/releasing.md).

## v2026.12.1

### New agencies

- Park City Transit
- Ozark Regional Transit
- Yamhill County Transit
- Mid Mon Valley Transit Authority
- Harford Transit LINK
- Palmetto Breeze Transit
- Bustang South Line
- CARTA
- Plymouth Metrolink
- SMART
- Shore Transit
- Concho Valley Transit
- Humboldt Transit Authority
- Kenosha Area Transit
- Lincoln County Transit
- RTA of Central Maryland
- Vermont Translines
- Redding Area Bus Authority
- Tehama County TRAX
- Linn Shuttle
- Benton Area Transit
- TARC
- Santa Cruz METRO
- Greensboro Transit Agency
- Intercity Transit
- Spokane Transit
- MetroLink Tulsa
- Monterey-Salinas Transit
- The Rapid
- Winston-Salem Transit Authority
- Lorain County Transit
- GRTC Richmond
- Santa Rosa CityBus
- GoDurham

### Features

- **topology:** Apply every static feed's station data and D1 rows from the nightly job
- **alerts:** Read operator notice pages

### Fixes

- Clear schematic labels and name unlabelled routes
- **directions:** Label unsigned loop routes
- Read Linn Shuttle service notices
- **topology:** Leave bus-only stops out of rail station lists
- **ui:** Keep the settings button on screen on phones
- **rtl:** Use the reissued autumn schedule and add January's
- **alerts:** Stop large alert feeds running out of CPU time
- **alerts:** List a trip notice repeated per stop once
- **alerts:** Start a one-day closure notice on its day
- **flixbus:** Read the station board key from the environment
- **deploy:** Bound Workers Paid usage and cache hashed assets

## v2026.12.0

### New agencies

- New York City transit coverage
- Long Island Rail Road coverage
- Metro-North rail coverage
- PATH rail coverage
- LYNX in Orlando as an experimental bus agency
- M-Line Trolley streetcar in Dallas
- PSTA as an experimental bus agency
- Tri-Rail as an experimental rail agency
- SouthWest Transit in the southwest Twin Cities
- CobbLinc as an experimental bus agency
- GoApex as an experimental bus agency
- WeGo Public Transit as an experimental bus agency
- Culver CityBus as an experimental bus agency
- Pasadena Transit as an experimental bus agency
- SamTrans as an experimental bus agency
- BART as an experimental rail agency
- Fairfax Connector as an experimental bus agency
- Champaign-Urbana MTD as an experimental bus agency
- Caltrain as an experimental rail agency
- RTD Denver as an experimental bus and rail agency
- Razorback Transit as an experimental bus agency
- RYDE Racine as an experimental bus agency
- SporTran as an experimental bus agency
- BATA as an experimental bus agency
- Iowa City Transit as an experimental bus agency
- Danville Mass Transit as an experimental bus agency
- Manatee County Area Transit as an experimental bus agency
- GoPasco as an experimental bus agency
- Cape Girardeau County Transit Authority as an experimental bus agency
- Stanislaus Regional Transit as an experimental bus agency
- Coralville Transit as an experimental bus agency
- Beloit Transit as an experimental bus agency
- Fresno Area Express as an experimental bus agency
- ETA paseo as an experimental bus agency
- CATA as an experimental bus agency with partial alerts
- SARTA as an experimental bus agency
- Golden Empire Transit as an experimental bus agency
- Corvallis Transit System as an experimental bus agency
- Cities Area Transit as an experimental bus agency
- Roaring Fork Transportation Authority as an experimental bus agency
- Torrance Transit as an experimental bus agency
- Calabasas Transit
- Philomath Connection as an experimental bus agency
- Eau Claire Transit with a Cadavl SWIV adapter
- West Hollywood Cityline as an experimental bus agency
- Harrisonburg Transit as an experimental bus agency
- Laketran as an experimental bus agency
- CyRide
- UCLA BruinBus as an experimental bus agency
- MTA Flint
- PARTA
- Wave Transit
- Hampton Roads Transit
- TANK
- Arlington Transit
- South Bend Transpo
- Palm Tran
- Rock Region METRO
- Virginia Railway Express
- Citylink Edmond
- Las Cruces RoadRUNNER Transit
- Lafayette Transit System
- Pierce County Ferry
- The COMET
- Sound Transit Express

### Features

- Publish Schematic open source
- **container:** Initialize transit data on first run
- Include Rapid 6 in Culver CityBus
- **topology:** Refresh Torrance Transit's GTFS automatically
- **topology:** Warn when a static GTFS calendar has ended or ends soon
- **schedules:** Refresh, publish and deploy generated schedule assets nightly
- **topology:** Apply new station data automatically once a feed takes effect

### Fixes

- **gtfs:** Tolerate publisher trailers and skip empty feeds
- **seed:** Ignore interchange exclusions without station data
- **rpc:** Log failed server calls
- **nearby:** Keep lookups within the D1 query budget
- **stations:** Prefer D1 trip directions over the static index
- **realtime:** Ignore static trip routes the feed contradicts
- **alerts:** Keep word spacing around inline markup in calendar postings
- **alerts:** List upcoming notices for undrawn routes
- **alert-daemon:** Expire bounded stop closure and disruption notices
- **alerts:** Stop stale snapshots reading as all clear
- **realtime:** Drop timetable repeats on untracked trips
- **alerts:** List active route-only slow-service notices
- Publish GoApex static schedules for schedule-only filtering
- **alerts:** Show rider-facing route and stop names on alert notices
- **nearby:** Keep a station card direction with its own route
- **alert-daemon:** Resolve operator clocks with current tzdata
- **alerts:** Keep words apart around block elements in one-line HTML text
- **alerts:** Treat a zero-byte GTFS-RT alerts body as a failed read
- **seed:** Scope published schedules like seeded topology
- **stations:** Scope the edge cache by stops and keep withdrawn calls out
- **alerts:** Name notices hidden by filters instead of showing an all-clear
- **core:** Add a shared-feed include list and fix closure and news-flash edge cases
- **stations:** Apply withdrawals to retained rows on every partial read
- **stations:** Track a ferry card's route on the line the card shows
- **stations:** Keep loop-trip visits apart on partial reads
- **core:** Infer stop scope only for stop-only notices
- **core:** Keep merged and pattern-matched wide notices wide
- **core:** Reach stations beyond an equipment outage and keep route selectors
- **core:** Apply network-scope disruptions to lines, cards and push
- **core:** Compute station status from every copy of a notice
- **core:** Keep station-wide targets, distinct outages and suspension rows
- **core:** Read a feed with dropped entities as partial and push from partial reads
- **core:** Match route ids as whole tokens and retire rows from partial reads
- **core:** Keep suspension rows red and read name-only station targets
- **core:** Keep each merged copy's station scope and order station rows by tone
- **core:** Keep glued route ids after connectors and exclude longer bay lists
- **core:** Keep denied and non-Latin stop notices wide
- **core:** Rate protobuf effects 9-11, push daily repeats and widen Fairfax loss words
- **alerts:** Widen stop-bound network losses to every rider
- **core:** Hold all-clears while a target or its published notice is still disrupted
- **core:** Say delays may remain when an all-clear leaves a disruption
- **core:** Hold all-clears while a station on their line or route is severe
- **core:** Keep impossibly dated notices and rate every merged copy
- **core:** Push to the station favourite whose card a denied equipment notice closes
- **core:** Survive undated notice merges and tighten network loss wording
- **core:** Give same-ID copies that cannot merge their own ids
- **core:** Keep an earlier target's all-clear when its notice is re-sent
- **core:** Decode agencies on first use and check Worker startup CPU
- **core:** Lift the trip-only cap at three trips on a route
- **core:** Match letter-only route ids as whole words in notice text
- **core:** Rate Halifax suspensions severe without losing a later suspension
- **core:** Send every agency's current alerts before any late push
- List stop 738 and Rapid 6 on Culver CityBus station cards
- **core:** Hold the queries one late send needs so an all-clear is not stranded
- **core:** Read PassioGo departures from stop boards where trip predictions stack
- **core:** Push a fully read source's notices beside an empty standing-alert feed
- **core:** Count every serving route on station cards and badge it on alerts
- **notifications:** Push route-wide notices to followers of served stations
- **core:** Resolve short-name route ids against published schedules
- **core:** Read segment, merged-route and linked-agency notices on station cards
- **core:** Push followers a segment or merged notice reaches
- **core:** Judge schedule-only predictions by whole trip
- **notifications:** Keep span wording and reach on routes a span runs along
- **map:** Read a span at the pass a revisited station's lane actually joins
- Read Iowa City Transit trip updates without the untracked filter
- **core:** Report unavailable or stale for agencies with no seeded topology
- **core:** Label loops at their hub, route unknown-stop detours, keep stop wording at its stop
- Draw Beloit Transit line 6 through Woodman's, Riverside and Eclipse Center
- Reject duplicate interchange hubs, retire stale schedules and warn on hidden lines and loop origins
- **core:** Mark the lines a span naming no route runs along on line status, the map and route cards
- Show Barrie Transit loop origin departures at Downtown Hub
- Draw Piggly Wiggly and Wisconsin and Randell on the Beloit Transit map
- Reroute schematic lines off stations they do not serve
- Reroute Victoria, Sarnia, North Bay and Cornwall lines off shared lanes
- **map:** Judge each leg of a status span separately
- Keep an alert-identity source hash until the identities change
- List the lines serving RTC campus and Brandon 26th Street and accept RTC's new stop ids
- Keep RTC on the stop ids production holds
- Keep RTC stop ids stable by rewriting the feed's 0:NNNN ids to 1-NNNN at seed time
- Redraw lines that hide each other or pass unserved stations
- Align station line membership with the routes that serve them
- Label collisions, drop-untracked docs, linear fixed-route patterns, stable generated JSON
- **alerts:** Read Golden Empire live and narrow Connexionz calendar detours to named routes
- Clear Brandon captions and draw Beloit line 3 through Walmart on both passes
- **realtime:** Negotiate protobuf feeds and bound schedule shard reads
- **realtime:** Pack schedule and trip identities so a cold isolate reads a whole board
- Clear station membership leftovers and draw Timmins 222 as a loop
- **realtime:** Stop pinning transient feed failures so retries and the shared edge copy reach the reader
- Redraw Kingston, GRT, Oakville and YRT and settle the remaining membership leftovers
- **realtime:** Read the shared alert copy on the snapshot path
- Keep Connexionz notices on the board and bound its reads
- **realtime:** Stop dropping late TripShot trips
- **realtime:** Reach bare-IP GTFS-RT feeds on Cloudflare Workers
- **realtime:** Keep vehicles that report no route
- **alerts:** Keep pushes when a service-change read is incomplete
- **gtfs:** Raise archive limits and keep station ids from moving onto other stations
- **alerts:** Keep other sources' pushes when one read is partial
- **topology:** Accept any content type when the nightly refresh downloads GTFS
- **yrt:** Use the current GTFS download
- **topology:** Warn instead of failing when a publisher's feed is unavailable
- **yrt:** Read the moved service advisory board
- **schedules:** Fit large agencies' assets within one refresh's read budget
- **yrt:** Read service advisories directly on Workers
- **realtime:** Keep a placeholder SKIPPED origin on unstarted trips

### Performance

- **realtime:** Reduce GTFS-RT decode CPU
