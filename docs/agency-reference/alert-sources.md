# Alert sources

Part of the [agency guide](../add-an-agency.md). The top-level `alerts` array
lists every alert channel. Each entry picks a Core-owned adapter, and an agency
may declare several. There is no per-agency parser or normalizer file. A page
no registered parser covers needs a new generic parser in Core, built in that
agency's implementation issue.

## Source types

| `type`    | Required options                                                           | Core adapter                                                 |
| --------- | -------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `gtfs-rt` | `url`; `format` (`"protobuf"` default, or `"json"`); optional `accept`     | `decodeGtfsRealtimeFeed` / `decodeGtfsRealtimeJsonAlertFeed` |
| `json`    | `url`, `parser`; optional `timestampMode` or `maxHeaderAgeMinutes`         | `decodeGenericJsonAlertFeed` and the vendor parsers below    |
| `rss`     | `url`, plus `maxAgeMinutes` or `expiryPolicy: "feed-presence"`             | `decodeRssAlertFeed` (RSS and Atom)                          |
| `web`     | `url`, `parser` (a closed set of registered ids); optional `maxAgeMinutes` | The HTML parsers below                                       |

`parser` is a closed set, so a page whose markup no parser covers still
validates and decodes to nothing. Always [verify the count](#verify-a-source-before-you-wire-it).

## Options on every source

- **`enabled`** (default `true`). `false` disables the source everywhere.
- **`runtimes`** (`"cloudflare"` | `"self-hosted"`). `["self-hosted"]` keeps
  Workers away from an upstream whose WAF blocks cloud egress.
- **`disabledReason`** says why a source is off or restricted.
- **`requiredForCompleteness`** (default `false`). Set it on a proxy that
  supplies part of the coverage. If its base URL secret is missing, other
  sources still show alerts but the snapshot stays stale and can't prove
  recovery. Disabled sources and sources for the other runtime don't count.

## Agency-level coverage

Set `coverage: "partial"` when declared sources miss known current advisories
or a source is known to be read incompletely. The snapshot and header then stay
stale after every refresh, and recovery notifications are blocked. The source's
own notices are displayed but never pushed, except a [closed day](../agents/notifications.md#closed-days)
their words state. It is not a label for web sources or
for "the operator might post elsewhere". Reconcile current notices first; a
fully read source covering them should omit the flag.

A failed source normally fails the whole read, so nothing pushes. Add
`partialOnFailure: true` to a partial `rss` or `web` source that only
supplements the others: its failure then leaves the read stale and partial. The
other sources' notices still push, no all-clear is sent, and no delivery retires
until it reads again. A `web` source with this option is requested once per
read.

Riders keep seeing what any `web` page last said when it fails to load, for up
to a day after the last good read, marked as possibly out of date. A notice
still ends on its own dates, and one is dropped at once when the page loads
without it or can't be decoded. Workers keep that read in the data centre's edge
cache and self-hosted servers in memory. When no source loads at all, the app
first holds its previous snapshot for a minute. Push evaluation never sees it.

A long failure would then keep suppressing a repeated headline. A `web` source
that never carries a push itself, or that declares
[`publisherRouteIds`](#publishers-of-some-routes), can also declare `retireWhileFailed: true`:
while it is failed, a notice that leaves the other sources retires silently after
an hour's absence, and a repeat pushes again. No all-clear is sent. It requires
`partialOnFailure`, and so `coverage: "partial"`: an agency that can read
complete would lose all-clears to so short a window.

#### Publishers of some routes

Declare `publisherRouteIds`, such as `["78"]`, on a `web` source whose publisher
runs only those routes, such as a state partner of a national railway. Every
notice then covers exactly those routes. Its wording and published selectors
neither widen nor narrow it, and a number in the text never reaches a rider of
another route. It requires `coverage: "partial"`, because the agency's other
routes stay unread, but unlike other partial sources its notices push, so rate
them with rules that would suit a push. Declare `partialOnFailure` too, so one
failed site never holds the others' pushes, and `retireWhileFailed`, so a long
failure never suppresses a repeated notice. A notice from the failed site itself
can then push again when it returns. Amtrak reads its partners' sites this way.

On a `gtfs-rt` source, list every route the feed covers. Each notice keeps the
listed routes it selects and pushes to those alone. One that selects no route
keeps its whole reach, so a network-wide suspension pushes to every line. One
that selects only unlisted routes shows without pushing, so add a new route here.
Metrorail reads its feed this way, because the feed leaves out lift outages, which
[another list](#equipment-outages) gives.

A parser can also mark one response partial, when it could not read all the
source publishes. Unlike declared partial coverage, what it did read still
pushes, as do the other sources, with the usual dedupe. The response sends no
all-clear. As under partial coverage, a notice absent from such reads for an
hour retires without one, so it pushes again if it returns. An empty `infopoint-public-messages` or
`connexionz-service-alerts` list instead acts as an empty
[`emptyIsStale`](#gtfs-rt-sources) feed. A stale response is not partial and
holds every push: a failed page, an old board, a proxy's `Warning` for a last
good copy, which is how a daemon serves its partial reads, or an `emptyIsStale`
feed read empty with nothing to push beside it.

### Authoritative sources

Declare `authoritative: true` on a `gtfs-rt`, `json`, `rss` or `web` source that
fails closed and lists every current rider notice, including every notice the
standing feed beside it could ever carry, such as the operator's own rider
alerts board. A standing-alert feed declared `emptyIsStale` that reads merely
empty beside it, a stub, no longer makes the read partial, because the board is
the reference. The feed still shows any notice it lists. An authority that
fails, reads stale or partial, or drops entities leaves the read stale as
before, and so does any failure or proxied copy of the standing feed. When the
standing feed lists a notice and then reads empty, the notice has ended as far
as the authority shows, so it recovers. Do not declare it on a source with
`coverage: "partial"` or an `emptyIsStale` feed; the manifest rejects both.
An authority that answers with a well-formed empty list is a quiet board, so the
read goes live and sends all-clears: declare it only where an empty answer is
trustworthy. Golden Empire Transit reads its permanently empty GTFS-RT stub this
way, beside the Simplify Transit list.

## Advisory boards

Declare `advisoryBoard: true` on a `gtfs-rt` or `rss` source that relays rider
advisories as prose, where a published selector or phrase could narrow or
downgrade a wider notice. Core removes route, stop and trip selectors, forbids
station or segment scope from wording, and adds
`sourceFields.advisoryBoard: true`, so every notice is network-wide. Each ID and
text is its own incident, so a new or edited notice pushes even under a shared
header, and no differing notice is ever merged into another. RSS IDs are scoped
to their feed. On an `rss` source a listed item is current whatever its dates say: Core
caps the start at the read time and ignores any end. Items sharing an ID become
one notice holding every distinct text. Rate them with one rule, which also
covers a missing effect:

```json
{
  "match": { "sourceField": "advisoryBoard", "sourceValue": true },
  "result": { "kind": "suspension", "severity": "severe" }
}
```

Above it, add the three [`plainImpact`](#interpretation) rules with the same `sourceField`, so a
notice that is plainly about fares or an elevator, or that only states a delay, isn't rated as a
shutdown. A `partial` rule may follow them. It is the only reading that gives a board's notice a
narrower scope. Everything else still over-alerts by design. Leave it off a feed whose selectors and effects can be
trusted. [Coverage](#agency-level-coverage) and `emptyIsStale` still apply.

## GTFS-RT sources

- `format: "json"` selects GTFS-RT's standard JSON mapping.
- A zero-byte body, on HTTP 200 or 204, is a failed read. A header-only
  `FeedMessage` is a complete, empty board.
- **`emptyIsStale: true`** for an operator that always carries a standing alert,
  or whose board is never expected to be empty. Zero alerts then means a stub or
  failure and reports stale, while a feed with alerts still pushes and recovers.
  An empty read sends no all-clear. Beside a source that reads in full and does
  not declare `coverage: "partial"`, and with nothing else making the read stale, the
  empty feed makes the read partial: that source's severe notices still push, and
  nothing recovers or retires until the feed lists a notice again. A notice
  published again after such a read pushes again, as it does after an empty board
  from `emptyIsStale` sources alone, except on
  [station rows](../agents/notifications.md). With only partial-coverage sources,
  or sources that read nothing, beside it, the read is stale and nothing pushes or
  changes.
  A cleanly read [authoritative](#authoritative-sources) source beside it excuses
  the empty read instead.
- **`entityList: true`** for a bare JSON array of PascalCase alert entities with
  no feed header, declared with `format: "json"` and
  `jsonKeys: "pascal-case"`. Periods and effects are read as in any alert feed,
  and numeric IDs are accepted.
  - A notice with a selector naming no route, stop or trip covers the whole
    operator, whatever else it lists. It keeps its stops for display and drops
    route and trip scope.
  - A notice naming no stop, or covering the operator, is never narrowed to a
    station or segment by its wording.
  - Listed platforms never reduce a notice to a partial-platform delay, and a
    `NO_SERVICE` notice naming trips is not capped as a trip restriction.
  - Its normalized text, effect and bounding selectors are its incident, so
    notices sharing a header or having none all push and never merge. A numeric
    ID is a row number that changes between reads, so a hash of that content
    replaces it. A text ID is kept.
  - An edit therefore looks like one notice leaving, and the shared recovery
    rules decide what each rider hears. A severe notice still reaching the
    rider's line, route or station holds the old delivery. When a lesser notice
    still reaches them, the all-clear says delays may remain. An operator-wide
    notice is a network disruption, so a severe one edited to delay wording
    closes the old delivery silently: no update and no all-clear are sent, as for
    any network notice.
  - Anything but an array of alert entities fails the source; pair it with
    `emptyIsStale` when the list should never be empty. The daemon does not relay
    this form.
- **`entityOnly: true`** for a source that publishes scope and effects without
  rider wording. Core enriches readable notices with the same stable entity ID.
  Unmatched entities keep their scope and effect with fallback wording saying
  the operator gave no details. Successful fetches stay live.
- **`placeholderHeaders`** lists stock headers a publisher writes on every alert,
  such as `["Message"]`. A matching header reads as absent, so the card takes its
  title from the description. The whole header must match.
- **`repeatsPerRoute: true`** for a publisher that lists one notice again, under a
  new ID, for each route it covers. Copies about whole routes, equal in
  everything but ID and routes, become one notice about all their routes. Copies
  that name a station stay apart, because a stretch reaches each route differently.
  Elevator and escalator notices at one station do fold. The notice's ID comes from the wording, so it holds while routes join or leave. A header that is
  only the notice's own route reads as absent, as with `placeholderHeaders`.
  This is for screens only: pushes go by the notices as published, except that one
  rider due the same words for several routes gets one push that names them,
  whether service stopped or resumed.
- **`descriptionField: "tts_description_text"`** when rider text lives there and
  `description_text` holds CMS markup. It falls back to the ordinary description
  when TTS text is absent. Works for protobuf and JSON.
- **`defaultEffect: "UNKNOWN_EFFECT"`** fills a missing effect so effect rules
  can rate the alert. Protobuf treats an unrecognised effect value as missing.
  JSON fills only a missing or null effect, and keeps an unrecognised value as
  published.

The standard JSON decoder also retains scalar fields from fully qualified
protobuf extension objects as `sourceFields`, keyed `extension.name.field`.
Use those source fields for published categories instead of reclassifying
structured notices from prose. The daemon preserves the original JSON.

**Protobuf `STOP_MOVED`, `NO_EFFECT` and `ACCESSIBILITY_ISSUE`.** Core rates
these alerts twice, once as an unstated effect (so `defaultEffect` still applies)
and once as the stated effect, and keeps the worse severity. Rules naming them
can therefore raise a protobuf alert's severity but never lower it. Neither
effect moves an alert into or out of the `accessibility` kind, so it stays on
the route rows and station cards its unstated reading gives it. Its wording can,
when it is [only about an elevator or escalator](#interpretation).

**Trip scope.** An alert whose every informed entity names a trip gets
`scope: "trip"`. A stop in the same entity limits the affected part of that
trip; it doesn't widen the notice to the whole stop. Core resolves each trip's
route from seeded trips, so the alert reaches only that route's chips and
subscribers. If the lookup fails, the alert stays in the list but can't attach to
a route by a number in its prose.

A trip-scoped alert caps at degraded, because a cancelled departure isn't a
suspended route. The cap lifts once three or more of its distinct trips could
share a route. The effect or manifest rules then decide, so `NO_SERVICE` reads
severe and pushes to the alert's routes. The alert doesn't pair its trips with its
routes, so Core assumes each other route holds only one trip and gives the rest to
one route. A two-and-two split therefore lifts the cap for both routes.

When no trip resolves to a route, the cap stays however many trips the notice lists,
and its chip reads "Certain trips". It lifts only when a sentence of the notice says a
route, a service or the network is lost without speaking of trips or departures. A
notice capped this way still holds back all-clears, since its trips may run on the
route a rider was told about.

**Merging.** A description-less `NO_SERVICE` twin of a placeholder-titled text
alert folds into it only when period and full scope match, and lends its effect.
Similar text across a feed and a page isn't enough; those stay separate unless a
stable incident identity proves they're the same event. A shared title is not
an identity either: publishers such as Zenbus title unrelated notices with one
category label (`Information`), so alerts whose descriptions differ stay
separate even when their title and route scope match.

## JSON parsers

**`generic-alert-feed`** reads the common title/description/startsAt/endsAt
shape. It also accepts news objects with `newsId`, `title`, `summary`,
`publishDateUtc`, nullable `routes`, and `affectsAllRoutes`. Items without an
expiry stay active while published, and an all-routes notice has no route list.
If the operator publishes local wall-clock times with a trailing `Z`, set
`timestampMode: "agency-local-wall-clock"` and Core resolves them in the
manifest `timezone`.

**`mapstrat-broadcast`** reads Mapstrat `/api/Broadcast` arrays. `routeNum` and
`stopNum` keep their feed identities, zero means unrestricted, and
`isForDetour` supplies `DETOUR`. Records share `id: 0`, so Core derives IDs from
message and scope. Mapstrat lists only live broadcasts, so an empty array is a
quiet board, not a stale one. Never substitute
Mapstrat's empty GTFS-RT service-alert stub for its broadcasts.

**`eum-search-advisories`** reads an EUM Portal search response's
`value[].document` notices and `totalCount`. Declare `method: "POST"` and a JSON
`body` with the board's search options, selection, and filter, sized for the
whole board; a count mismatch is stale. `RouteTitle` is the upstream route
token, so map it through `alertInterpretation.routeIdNormalization.aliases`.
English dates use the agency timezone, a date-only expiry includes the last
service day, and an unreadable date keeps the notice visible but marks the board
stale. The daemon entry takes the same object as `requestBody`.

**`rendered-advisory-board`** reads the public data behind a rendered advisory
app: route/stop groups with `alerts` arrays, and flat manual notices. It keeps
`gtfsentityId` for reconciliation, the rendered HTML wording, informed routes,
stops and trips, and each period. Its UTC instants have no offset, and the
publisher's epoch end sentinel means open-ended. Empty arrays are valid boards;
malformed groups, unreadable bodies, and bad periods fail. A scoped `NO_SERVICE`
notice without a body uses the publisher's effect caption, retaining its route,
stop, trip, and period; generic or unscoped textless notices still fail. Declare each route,
stop, information, and exchange board separately.

**`i3-service-status`** reads a timestamped i3 document with bilingual text,
a single `active_periods` object, and separately listed route, stop-code, and
direction selectors. Core resolves short names and stop codes against the seeded
catalog. Unknown tokens keep their route or stop scope without inventing records.
Cardinal words resolve to direction IDs from each route’s seeded headsigns.
Unresolved directions retain their published words. Missing effects become
`UNKNOWN_EFFECT`; declare an interpretation rule when these advisories should
degrade status. Headers older than ten minutes or more than a minute ahead of the
runtime clock make this source stale. Declare `maxHeaderAgeMinutes` when the
publisher republishes less often than ten minutes, so a quiet but current board
is not read as frozen. The daemon validates and forwards the original document
with the same wire contract.

`excludedDescriptionPrefixes` can omit standing stop-relocation notices already
represented by static GTFS. `redundantSummaryPrefixes` can omit summaries only
when their entire remaining body is a stop-code/name list and detailed notices
cover every listed stop, route, direction, and period. Every nonblank translation
must qualify. Matching ignores case. Unmatched summaries and additional
disruption prose remain visible. Filtering precedes seeded identity reads.

Mapstrat, EUM, and rendered-advisory-board each have a matching daemon parser
that validates and forwards the original JSON. Declare interpretation rules for
`DETOUR` when it should degrade status.

The `heading-service-notices` parser also reads server-rendered components whose
IDs end in `-service-status-content`. Every component must contain status rows or
an explicit normal-service marker. Image alternative text supplies route names;
station names in the copy resolve through `stopNames`. Responsive copies of the
same paragraph are deduplicated. Unmapped notices and unrecognized empty boards
fail the source. Equipment outages remain station-scoped.

## eTransit service alerts

The `etransit-service-alerts` JSON parser reads the `GetActiveServiceAlerts`
document behind an eTransit rider tracker. Declare
`timestampMode: "agency-local-wall-clock"`: the periods carry no offset, and a
period that ends at midnight lasts through that day. Effects and severities
follow GTFS-RT's numbering, and an unknown effect reads `UNKNOWN_EFFECT`. The
cause is the category, and the more-info link ends the description. The
document has no ids, so Core derives one from the notice content.

Entities name only the tracker's route setting id. `routeIds` maps each to a
static route id, or to `null` for a route outside the feed (the tracker also
serves other operators). Take the pairs from one capture of the trip-update and
vehicle documents, where each row states both ids. A notice whose every
entity is `null` is not about this feed and is dropped. An id the map lacks, or
an entity naming no route, covers the whole operator, so a new route never goes
unseen. A successful empty list is a quiet board; anything else fails the
source. The alert daemon's `etransit-service-alerts` parser reads the same
document with the same `routeIds` map, which must match the manifest's, and
forwards it intact for Core to decode. Both implementations run the cases in
`tests/fixtures/vendor-json/contract.json`.

## CMS collapsible notices

The `cms-collapsible-notices` JSON parser reads a CMS page document whose
`content` string holds the rider page's HTML, for pages that fill themselves
from that document in the browser. Each `collapsible-item` panel becomes a
notice from its `collapsible-item-title` and `collapsible-item-body`, with the
body's absolute links appended. Notices stay active while published; prose
dates and effects are never inferred. `stopNames` maps feed stop IDs to station
aliases, and a headline naming one keeps that notice at the station, unless it
describes a line range (`between`, `north of`, `south of`, `from … to`). Text or
images outside the panels (the page's `h1` aside), and a body with nothing
readable, mark the read partial. There is no verified empty marker, so a page
without panels fails, as does a panel with a missing title or body or a repeated
identity. The daemon validates and forwards the original document.

## InfoPoint public messages

The `infopoint-public-messages` JSON parser reads an Availtec InfoPoint host's
`rest/PublicMessages` lists. Prefer it to the same host's GTFS-RT alert feed,
which can name fewer routes than a message lists. Declare
`GetAllMessages`, which also holds the upcoming notices `GetCurrentMessages`
leaves out:

```json
{
  "type": "json",
  "parser": "infopoint-public-messages",
  "url": "https://operator.example/InfoPoint/rest/PublicMessages/GetAllMessages"
}
```

`Header` is the title and `Message` the body, with any `URL` appended. `Effect`
carries the GTFS-RT effect number. `Routes` holds InfoPoint route IDs, which
must be the agency's static route IDs or keys of its
`alertInterpretation.routeLineMap`, as when `routeIdField` makes public numbers
canonical: before declaring the source, compare `rest/Routes/GetVisibleRoutes`
with `routes.txt`. An ID that is one static route and maps to another names both.
Seeding publishes the scope
identity artifact the mapping reads.

A message with no routes is systemwide, and so is one naming any route that
neither the static feed nor the map resolves. If the static routes can't be read, every routed message is
systemwide until a read that has them. Wording narrows only a message with no
routes, and only where the agency declares
[`mentionedRoutes`](#interpretation).

A notice runs from the start of its `FromDate` day through the end of its
`ToDate` day in the agency timezone. Daily clocks and `DaysOfWeek` are ignored,
so a notice can show for longer than its hours. A missing date, or .NET's
minimum or maximum date, leaves that end open, as does an unreadable date. A
reversed period opens both.

An empty list reads stale, never clear: no verified capture shows how a quiet
board answers. Beside another source it follows [coverage](#agency-level-coverage). A body that isn't a message list, or a message without an
identity or readable text, fails the source.

Core's baseline rules rate "no service" and "suspended" wording severe, but any
matching manifest rule, such as one for `DETOUR`, replaces that reading. Also
declare a [`raisesOnly`](#interpretation) severe rule for service-loss wording.

The daemon parser of the same name requires `timeZone` and `routeIds`, the
static route IDs, and accepts the same `routeLineMap`. It serves generic notices with `expires_at`, so a manifest
reads its relay with `generic-alert-feed`.

## WordPress service changes

The `wordpress-service-changes` JSON parser reads a WordPress REST list of an
operator's `service-change` posts, each with Advanced Custom Fields (`acf`)
`effective_date`, `description` and `service_change_expiration_date`:

```json
{
  "type": "json",
  "parser": "wordpress-service-changes",
  "url": "https://operator.example/wp-json/wp/v2/service-change?per_page=100"
}
```

Ask for `per_page=100`: WordPress returns ten posts otherwise. A full page may
hide older notices, so the read is stale and sends no all-clear for any source,
while the notices it holds still push. A post scopes to routes only when its title is nothing but a route
label such as `Route 7`, adding any `Route N` its description names. Every other
post is systemwide. A change starts on its effective day and stays until its
expiration day or until the operator removes it. An unreadable date leaves that
bound open, and a reversed period opens both. Notices carry the category
`wordpress-service-changes` and no effect, so rate that category with a rule.
An empty list is a complete read: declare it beside a source that reads stale
when empty. The daemon parser of the same name requires `timeZone`. It serves a
full page as `{ "alerts": { "short_term": [...] }, "atCapacity": true }`, which
`generic-alert-feed` reads the same way.

## Connexionz service alerts

The `connexionz-service-alerts` JSON parser reads one operator's notices from a
Trapeze Connexionz host's `ServiceAlert` document. A shared host lists several
projects in one document and can publish a project's notices here and nowhere
else, so `projectTag` is required:

```json
{
  "type": "json",
  "parser": "connexionz-service-alerts",
  "projectTag": 7,
  "url": "https://operator.example/rtt/public/api/transit/ServiceAlert"
}
```

`Title` is the title and `Detail` the body. `Routes.Items` scopes a notice to its
route numbers when every one is a static route ID. A notice listing none, or any
route the static feed lacks, is systemwide, as is one with an unreadable route
and every routed notice while the static routes can't be read. Where a
`connexionz` realtime feed of the same `projectTag` declares
[`routeIds`](realtime-feeds.md), a list it covers in full is read through that
map first; a list it covers in part is read as published. A `Duration` of `until M/D/YYYY` ends
the notice after that day in the agency timezone. `until further notice` leaves
it open, as does any other wording. Wording
never narrows a notice to a route or station.

A project with no notices reads stale, never clear: no verified capture shows how
a quiet project answers. An unreadable document or notice fails the source.

Every notice carries the category `connexionz-service-alerts` and no effect. Rate
that category with manifest rules, and add a [`raisesOnly`](#interpretation)
severe rule for service-loss wording when the category's own reading is milder.

The daemon parser of the same name requires `timeZone`, `projectTag`, and
`routeIds`, the static route IDs, and accepts `routeLineMap` as that map from
route numbers to those IDs. It serves generic notices with `expires_at`, so a
manifest reads its relay with `generic-alert-feed`.

## InfoWeb notices

The `infoweb-notices` JSON parser reads the notices of a
[TripSpark InfoWeb planner](realtime-feeds.md#tripspark-infoweb-planners). `url` is the planner's
origin:

```json
{
  "type": "json",
  "parser": "infoweb-notices",
  "url": "https://planner.example.org",
  "coverage": "partial"
}
```

Core asks for `GetRouteNStopRemarks`, the list a rider's Alerts panel shows. Notices keep the
planner's start, end and routes. A notice naming a route the static feed lacks is systemwide.

Some planners answer that call with no list and attach remarks to stop boards instead. For those,
set `boardStopIds` to a few planner stops whose boards together list every line. Each stop is one
request in a budget of 50, so choose hubs, use at most 15, and check the cover again when routes
change. Remarks about other stops alone are missed, so set `coverage: "partial"`. The read fails
when any board does.

Every notice carries the category `infoweb-notices`. Only detours have an effect, so rate other
wording with manifest rules.

## RSS sources

RSS entries expire by publication age and must declare `maxAgeMinutes`. A
curated board may use `expiryPolicy: "feed-presence"` instead, so entries stay
active while published. An item's own expiry date wins under either policy.

- **`feedCapacity`** is the most items the feed holds, such as `10` for a
  WordPress feed. A read holding that many may have more behind it, so it is
  partial: its notices still display and push, but nothing recovers, and a notice
  that stays absent retires without an all-clear. A shorter read is complete. A
  feed that stays full never sends an all-clear. It excludes
  `coverage: "partial"`, which already reads every response that way and also
  stops the source's own pushes.
- **`descriptionField: "content:encoded"`** reads the full post where
  `description` is a cut excerpt, as in WordPress feeds. An entry without it
  keeps the standard fields.
- **`titleFromDescription: true`** titles an item that has no `<title>` from its
  description, leaving out a date on its own line. Social account feeds such as
  Bluesky's need it. Without it a title-less item fails the whole read. The
  forwarding proxy still requires titles, so use it only on a feed read directly.
- **`routeCategoryPrefix`** (such as `"routes-"`) pulls route IDs from matching
  categories. The first ordinary category becomes `sourceFields.rssCategory`
  for interpretation rules.
- **`routeIdsFromTitle: true`** adds the routes in explicit numeric `Route`,
  `Routes`, `Line`, or `Lines` lists in the title, or a leading route number
  followed by a destination and colon. It never scans descriptions for road
  numbers, dates, or stop codes. These join any category routes, since either
  list can be incomplete.
- **`incidentIdentityPattern`** links translated articles with a shared
  identifier. Declare it on every variant: a valid expression of at most 256
  characters with exactly one capture group. Core extracts the capture from the
  GUID or link and namespaces it by `languageGroup` and agency, for example
  `"/article/(\\d+)$"`. Entries that don't match keep content-based identity.

## Web parsers

A `web` source sends a browser `User-Agent`. Set `runtimeUserAgent: true` only
when a live capture shows the publisher's firewall refusing it: Core then sets
no `User-Agent` and no navigation headers. The runtime's default applies, and
Workers may send no `User-Agent` at all. If the publisher also refuses an empty
name but accepts our own, set `runtimeUserAgent: "named"` to send
`Schematic/1.0`. Never use another client's name. The daemon can set
`request.headers` per feed instead.

On `web`, an unset `maxAgeMinutes` means postings never age out. Omit it for
notices that stay valid while published.

A web board reads three pages per Workers poll by default. When a verified
board needs more, set `cloudflareMaxCrawlPages` (1 to 10). The budget estimate
charges three subrequests per page, and `agency:check` rejects an agency whose
cold poll exceeds the Workers budget. Self-hosted readers and the daemon allow
ten pages. A truncated read is stale. Set this only after a complete read on
Workers.

Unlabelled headlines set route scope only through explicit route phrases or a
leading label such as `24 - Northern corridor`. Calendar and street numbers are
not routes. Labelled route lists keep their tokens, including single letters,
until the list turns into prose.

### `ghd-news-service-advisories`

`src/infrastructure/realtime/ghdNewsServiceAdvisoriesParser.ts` reads GHD
Digital News boards through a table of template variants:

| Template             | Card                                                                                                                       | Title                  | Posting date                                   |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------- | ---------------------- | ---------------------------------------------- |
| `news-blog`          | `.blogItem`                                                                                                                | `a.newsTitle`          | a `Posted on <date>` line                      |
| `news-feed-list`     | `li.gs-feed-list-item`                                                                                                     | `a.gs-feed-list-title` | `span.gs-feed-list-date`, bare and abbreviated |
| `anchored-accordion` | sibling pair `p.tab > a.anchored-accordion-item` then `div.repeatable-content`, inside `section.usn_cmp_anchoredaccordion` | the tab link           | none; dates come from title and body prose     |

GRT, Milton, Durham Region Transit, and YRT ship
`news-feed-list`. The same CMS vendor doesn't mean the same template. Those
boards mark an empty search with `<p>No articles were found.</p>` inside
`section.usn_cmp_newsfeed`, and any other unknown HTML is an error. Adding a
template is a Core change, never a new parser id.

**The accordion board** (Umbraco, used by Thunder Bay) has no pagination and no
labelled fields.

- Identity is the page URL plus the slug of the title without a trailing `- NEW`.
- Routes come from `Route N` and `Routes N … and M` phrases.
- The period comes from the first line that states a date. A yearless start
  takes the nearest occurrence to now, narrowed by a stated weekday; with
  neither, the occurrence is ambiguous. A yearless end takes the first
  occurrence on or after the start. No end means active while listed.
- The effect is `DETOUR` when the title or body says so.
- An empty accordion under the `Transit Detours and Service Alerts` heading is
  the operator's empty board. A missing section, unrecognized content such as
  renamed tabs, or an item with no readable body fails the page.

**Labels** come from one shared vocabulary: `When`, `Where`,
`Reason`/`Why`/`Event`, `Routes affected`/`Route affected`/`Routes`/`Route`/`Route(s)`,
`Detour`, `Alternative stops`/`Stops missed`/`Stops`/`Stop`. A colon alone
doesn't make a label (Milton's `Route 9A:` is prose). A label with nothing after
it adopts the lines beneath, which is where YRT puts a bare `Detour:`. Dates
accept abbreviated months. A yearless `When` date takes the occurrence nearest
the posting date, whatever weekday it names, and a lone return to service takes
the first one from the posting day on.

The GHD crawler also follows same-origin articles titled `affected services`
within its page ceiling and replaces their summaries with the dated article
body. Failed article reads and truncated crawls are partial.

The daemon carries the same parser and vocabulary. Both are pinned to recorded
pages in `tests/fixtures/ghd-news/`. After changing either side, run
`bun scripts/dump-ghd-parity-contract.ts` and both parity suites.

### `heading-service-notices`

A yearless update-card archive or social post board declares a
`publicationReference` once a dated, authoritative publication shows it is
current. The field marks the board as known to be yearless; its dates record that
publication and never expire the board. A card takes the latest occurrence of its
date, because the board lists past posts, and an "until" date earlier in the year
than its card is next year's. A social post takes the occurrence nearest its
posting date. An abandoned board would therefore show old cards again. Card dates
and explicit date ranges use the agency timezone.

Reads heading-led sections inside a page's `main`, for operators mixing
schedules and advisories on one page. It keeps sections about a detour, closure,
service alert or disruption, service or schedule change, schedule or route
adjustment, a route-status board, an explicit "not in service", or a route
combination, including linked schedules. It reads only headings and paragraphs,
so link lists and booking steps don't become notices.

- A heading labelled `Service Announcement - …`,
  `Service Announcements - …` or `Service Advisory - …`, each optionally followed
  by `Update` before the dash, is a notice whatever its wording. The label is
  dropped from the title, and a card with nothing after it takes the first
  sentence of its body. A labelled card without readable text fails the read.
- A plural list such as `Routes 1, 2 and 3` names every member, matched against
  the declared `Route N` or `Routes N` names. A number followed by a time unit
  ends the list.
- Section pages need an explicit `</main>` end tag. A response cut off before it
  fails the read.
- Route-headed articles with a single `Ligne # 7` or `Route # 7` heading
  use an exact declared route name for scope. Alternatives mentioned in the
  body do not become affected routes. Nested articles have one owner. An
  empty body, unmapped route, or mixed article layout fails the read rather
  than silently dropping notices.
- Embedded TransitMaster service notices retain effective clocks, trip-cancellation
  windows, explicit unknown route tokens, stop scope and published directions.
  An unidentified stop remains station-scoped without colouring a drawn line.
- Labelled `Route(s)`, `Start Date`, `End Date`, `Date`, and `Time` boards keep
  their bodies across horizontal rules. Explicit years anchor service windows
  in the agency timezone; daily clock ranges become separate dated notices,
  preserving overnight gaps. Route captions constrain declared route aliases.
- Repeated responsive sections with the same heading merge into one notice.
- Ordinary notices stay active while published. Prose dates are kept but don't
  set a period, and the parser infers no effect or cancellation.
- Yearless `.service-update` cards use the fixed publication reference. Their
  posting date and clock become the publication timestamp; explicit `today`,
  date, and clock retirements set an end. `until further notice` stays open.
  A stop name keeps the alert at that stop, even when its text also names a
  route.
- `routeNames` maps canonical route IDs to the operator's names, such as
  `{"8": ["Community Bus"]}`. Whole-name matches set scope without mistaking
  street numbers for routes. Include legacy names only when verified.
- **Named sections.** `noticeSections`, such as `["Route Change", "Fare Change"]`,
  reads a page that mixes announcements with navigation and standing policies.
  Only a heading that is one of the names, or starts with one before a dash or
  colon, becomes a notice, and every other reading of the page is off. Its body
  runs to the next heading of the same level or the end of its container. A
  clause calling a route `unaffected` or `not affected` doesn't scope the notice
  to that route. A page with no declared heading, or a declared heading with no
  body, fails the read, so declare `coverage: "partial"`: unnamed headings are
  never read. A page with no `<main>` element is read from its `body`, and needs
  its closing `</html>` tag. Site builders such as Wix put each heading in its
  own element, apart from its body. Zero-width characters in the heading or the declared
  name are ignored. `noticeSectionWrappers: true` reads a
  declared heading that is alone in its wrapper from after that wrapper instead.
- **Date-led boards.** Date paragraphs followed by `h4` headings, as on Ontario
  Northland's Service updates board, also work. The stated date is the start;
  date-only postings use UTC. List items and table rows are kept. A dated
  heading without a body fails.
- **`clearStatementNames`** lists the service names a page's "There are no
  <name> service changes planned at this time." paragraph may use to clear the
  board, such as `["CTrain"]`. The name must match whole, ignoring case, so a
  claim scoped to a window, mode, or line ("no weekend service changes") stays
  unconfirmed. The paragraph counts only in the page body, never in `nav`,
  `footer`, `aside`, or an AEM `alert-body` banner. Without this declaration an
  empty board fails.
- **`stopNames`** maps station aliases to station names or feed stop IDs.
  Titles match whole aliases; body matches need an explicit Station or Terminal
  name. These stay station scope even off the schematic. Targets carrying a
  configured key set `publishedStopLabel`, so an unmatched key still displays;
  bare numbers never do.
- **Govstack news articles** use the meta section and the text component right
  after it as the body. These permanent articles need an explicit
  `from <date> to <date>` period or a `service on <date>` day; an article with
  neither fails. The publication year anchors yearless dates and the agency
  timezone sets boundaries.
- A dated article with a `blog-post__header` and route lists yields one notice
  per list item. Route aliases must match its label, and each item needs a
  readable start date. A stated end date includes its last day; an approximate
  date remains visible in the wording. An unrecognized item fails the article.
- **Disclosure accordions.** A `.accordion` whose `.accordSet` holds heading
  buttons, each controlling one `.accordCnt` panel by `aria-controls`, counts
  only when its immediately preceding sibling is an `h2`–`h4` naming detours,
  closures, or another advisory phrase this parser recognizes. Each button and
  its panel becomes a notice. An empty set under that heading is the operator's
  quiet board and reads as live with no notices. A set with text but no
  buttons, a button without its panel, or an empty title or panel fails.
- **Accordion groups.** An `.o-accordion-group` whose `.o-accordion-group__title`
  heading names impacts, detours, closures, or another advisory phrase lists
  one notice per `li` in its `.o-accordion-group__list`: the
  `button.m-accordion__trigger` is the title and the `.m-accordion__content`
  panel is the body. Every listed item is a notice, whatever its wording. A
  titled group with no item list and no item markup is the operator's quiet
  board and reads as live with no notices. Item markup outside a recognized
  list, an empty list, a non-`li` row, or an item missing its title or panel
  fails.
- A missing `main`, a notice without a body, or a page with no recognizable
  notices fails, since disappearance doesn't prove recovery.

Roam's current archive reference is year 2026 from its dated [Fall and Winter
schedule change](https://roamtransit.com/2026-fall-and-winter-schedule-changes/),
published September 30, 2026, which places the Route 7 change on October 5. The
declared reference ends November 30, matching the date range of the 2026 static
feed. It intentionally stops proving the archive year after that date; update
the reference only after a new dated publication establishes the next edition.

The daemon twin accepts the same `routeNames` and an optional `timeZone`
(default UTC).

### `service-announcement-board`

Reads notice paragraphs under a heading reading exactly `Service Announcement`
or `Service Announcements`. Each recognized closure, construction, detour, or
advisory paragraph becomes its own alert. The next heading, list, or
non-notice paragraph ends the board. No start time, effect, stop ID, or
suspension is inferred; an alert lasts while the notice is published. Optional
`routeNames` apply only inside an explicit `Route` or `Routes` phrase. A missing
heading or no recognized notices fails. The daemon accepts the same option.

### `route-notice-index`

Reads notice links grouped under `service-region` headings, each with
`serviceNoticeCode` and `subscriptionRoute` query parameters. Text before a
no-break-spaced `-` is the title. One notice under several routes becomes one
alert with every route. `routeNames` maps canonical IDs to subscription codes;
an unmapped code withholds that notice and marks the read partial rather than
going systemwide. Every region must list notices or say
`No service notices at this time`, otherwise the read fails. No period or effect
is inferred. The daemon accepts the same `routeNames`.

### `route-status-table`

Reads tables whose header row starts with a `Route` or `Routes` column; the
next column holds each route's status. A row whose status, ignoring case and a
trailing `.` or `!`, is normal-service wording clears that route: `No
disruption(s)`, `No detours`, `No closures`, or `No service changes`, each with
at most one qualifying word (`No anticipated disruptions`), `All stops are
(currently) open`, or `Normal service` / `Regular service`. Any other row is a notice titled with the header and route label,
such as `Route 401`, with the status as its body. An `All routes` row is
systemwide. `routeNames` maps canonical route IDs to the row labels; a notice
row whose label maps to no route is withheld and marks the read partial, so an
unread route never looks clear. No period or effect is inferred, and notices
stay active while published. A page without such a table, or a row missing its label
or its status, fails. Repeated rows for one label merge into one notice. The daemon accepts the same `routeNames`.

### `route-station-advisories`

Reads route advisory groups (`na-service-alert__option`) and station advisory
items (`na-service-alert__stations_ul_li`). A route group takes its routes from
its `tooltip__text_content` entries when it has any, such as under a
`Multiple Routes` heading, and otherwise from its heading. A station item takes the parenthesised station
code from its header, such as `Harbor Town, ST (HBT)`, as the alert's station
and stop target, so the code must be the feed's stop ID. Each linked notice becomes an alert identified by its
absolute link. Its `Effective …` caption gives the period in the agency time
zone, even for routes in other zones: a single date starts at local midnight with no end, a range ends at the
midnight after its last day, and `and`-joined ranges become separate windows.
Earlier ranges without a year share the last one's year. `Immediately` or no
caption means active while published. An unreadable or impossible period keeps
the notice active while published and marks the read partial. `routeNames` maps
canonical route IDs to published route names; a notice naming any unmapped route
is withheld and marks the read partial. A page with no recognizable advisory, or
an item missing its route, station code, or linked title, fails. The daemon
accepts the same `routeNames` and requires `timeZone`.

### `calendar-posting-advisories`

Reads a calendar-module advisory list: one table per posting, with route links
carrying a `route` query value, a title link carrying `calendar_entry_id`, a
bold category, summary text, and a `Starting: <date>` or `<date> to <date>`
caption in the agency time zone. The list's trailing comment must name exactly
the postings read, so a truncated or changed page fails. No verified empty marker
exists, so an empty list fails too. A posting with an empty route cell is
systemwide; any other unrecognized route-cell content fails the read.
`routeNames` maps canonical route IDs to the linked route values; a posting with
an unmapped value marks the read partial and is withheld if none of its values
map. An unreadable period keeps the posting and marks the read partial. The
category feeds interpretation rules, and each description ends with the detail
link. The daemon accepts the same `routeNames` and requires `timeZone`.

### `connexionz-service-calendar`

Reads a Connexionz `ServiceCalendar.aspx` page: the amendments table (`Date`,
`Service`) and the alerts table (`Routes`, `Detail`). Each table needs rows or
its own "No service … at present" footer, so a missing table, unknown footer or
incomplete row fails the source, as does a page missing a closing `</table>` or
`</html>` tag. Dates are month first. An amendment covers its
stated days. An alert's title is its bold headline, and an `Effective until`,
`Effective from` or dated range line sets its period. It sets an end only when
the notice mentions `Effective` once, with nothing but punctuation after the
period. Extension or "until further notice" wording also holds a notice open.
An unreadable period, including a year before 2000, keeps the notice open and
marks the read partial.

An amendment row is never classified or scoped. A notice read as a detour (below)
scopes only to routes its wording names in an explicit `Route`, `Routes` or `Rt`
list, which includes the route cell Core repeats as `Routes: …`, and only when
the source declares `routeNames`: every canonical route ID is its own name, and
each value lists further published names, such as `{"PK1": ["PK1", "Peak 1"]}`. A
list may join routes with commas, `&`, `/`, `+`, `;`, `and`, `or`, `plus`, `along
with` or `as well as`. A route mentioned only in passing still counts, so a
notice naming several routes scopes to all of them. A bare number, a time or full
date (`7:30`, `12/10/2026`) and a one-letter ID in the wrong case name no route.
Everything else stays systemwide, so a notice never narrows on a reading it
cannot finish: a range (`7-12`, `7 – 12`, `7 through 12`, `A-C`), a list
continuing with a number or code the source does not declare or with no joiner
(`7 9`), a notice for `all`, `every` or `any` routes, lines, buses or services (a
few words may sit between, as in `all other routes`), `the rest of the system`,
`system-wide`, `network-wide`, `city-wide`, the `entire` or `whole` system or
network, and a notice naming no declared route. A notice that is not a detour
never narrows, whatever routes it names, because the page cannot tell which
routes lose service from wording such as `except Route 9` or `use Route 9`. No
stop is read from free text, so every notice sends `stopScoped: false` and Core
keeps it off stations whatever stops it names.

Wording reading as a detour, reroute, construction or stop closure sends the
`DETOUR` effect, unless it also says service is lost, which is read widely: any
`no`, `not`, `never`, `none`, `without`, `cannot`, `unable` or `n't`, and
cancelled, suspended, closed or closing, out of service, ending, stopped, halted,
paused, withdrawn, interrupted, replaced, blocked, resumed or terminated. A
closed stop or road closure beside a detour does not count as lost service; a
closed route does. Every notice carries the category `Service calendar`. Rate that
category as a severe suspension with `excludeEffects: ["DETOUR"]` and rate
`DETOUR` as a degraded detour, with [`plainImpact`](#interpretation) rules on the
category above both. This accepts over-alerting, such as a single
closure on an unfamiliar form of words reading as a severe notice, in exchange
for not understating a disruption. The daemon requires `timeZone`, accepts the
same `routeNames` and emits `expires_at` for a stated end.

### `route-alert-cards`

Reads `.route-alert` cards, each with a `.title` route label, a `.description`,
a labelled `.start-date`, an optional `.end-date` and an optional
`.route-variant`. Dates read as `Nov 23, 2026 8:00am` in the agency time zone. A
card with no end stamp, or `Until further notice`, stays active while listed.
`Route <number>` labels are their own route IDs; `routeNames` maps canonical IDs
to other published labels. Cards repeating one notice and period under several
routes become one alert. No effect is inferred, so declare interpretation rules.
A card with an unmapped label is withheld, and an unreadable or reversed period
keeps the notice active; both mark the read partial. A page without cards, one
without its closing tag, or a card missing its label, description or start fails,
so an empty page never reads as no service impact. The daemon accepts the same
`routeNames` and requires `timeZone`.

### `route-footer-alert-cards`

Reads advisory cards that each hold one heading, a posting date such as
`Dec 21, 2026`, body text and a `Route: <label>` footer. The page lists every
operator route, so `routeNames` maps canonical IDs to the labels this agency
runs (a footer is also split on `,`, `;`, `/`, `&` and `and`). A label that maps
to no route does not drop the card: it stays a network notice with its footer in
the description, and so does a card with no footer. Declare interpretation rules
to rate other routes' notices as information. The posting date is the start, at
local midnight, and a notice stays active while listed. An unreadable date keeps
the notice and marks the read partial. A page with no cards, a card with no body
or two headings, or a page cut short fails, so an empty page never reads as no
service impact. Declare `coverage: "partial"` when the operator posts advisories
elsewhere, such as route-page banners. The daemon accepts the same `routeNames`
and requires `timeZone`.

### `elementor-post-loop`

Reads WordPress Elementor post listings. Each post is an `e-loop-item` holding one
`time` (a full month name, such as `March 3, 2027`), one `elementor-heading-title`
and one `elementor-button-link`, and each becomes one notice from its title and
link. Notices carry no routes, so a route comes only from
`alertInterpretation.routeNames` matched in the title. A loop item with neither a date nor a heading is skipped only when it is a
lone link into a `/category/` listing; any other such item fails. A listing carries
no body or end date, so a post stays active while listed unless `maxAgeMinutes`
ages it out by its calendar date. Posts that are not service notices, such as job
listings, appear as notices while listed.

The parser reads the first page only. A listing that links another page (a
`rel="next"` link, Elementor pager links, or a load-more anchor naming a next
page) fails unless the listing runs newest first and its last post is already
older than `maxAgeMinutes`, so declare `maxAgeMinutes` for a paginated listing.
A page without posts, an unrecognized item or date, or a page cut short fails.
The daemon twin decodes the same contract; no daemon proxy is wired for it.

### `news-flash-notices`

Reads CivicPlus News Flash widgets (`widgetNewsFlash`) on a municipal page. Each
item becomes one notice from its title, its summary without the "Read on" link,
and the title's detail link, which is also its identity. Only the listing page is
read. A notice stays active while listed. An end is set only when every
`through`, `thru` or `until` phrase in it is `through` or `thru` followed by one
full date, month, day and a year from 2000; that day is included. Vague,
yearless, disagreeing or `until` wording stays open, as does any notice saying
`extended`, `originally`, `ongoing` or `indefinitely`. An impossible date also
marks the read partial. No route, start or effect is inferred, so declare
`alertInterpretation.routeNames` and rules. A page without a widget, an empty
widget, an item missing its title, summary or link, or a page without its closing
tag fails. The widget can show a subset of notices, so declare
`coverage: "partial"` unless the list is verified complete. The daemon requires
`timeZone`.

### `dated-alert-paragraphs`

Reads a board of paragraphs inside `main` that each open with a date and time,
such as `6/1/2026 9:46 AM - Stop Closure on Route 87: …`. Text before the first
colon is the title; the rest, any links and the stamp are the description. A
notice stays active while listed: the stamp is a posting date, so no start or end
is set. Unstamped content beside the paragraphs becomes a network notice.

Route scope needs a headline that ends `on route 87` or `on routes 41 and 45`,
with every listed route declared in `routeNames`. Routes named in the body are
added. An `all`, `every` or `system-wide` phrase, or any other headline, keeps
the notice network-wide. No effect or stop scope is inferred; every notice has
category `dated-alert-paragraphs`, so rate it with interpretation rules.

Pictures or embeds beside the paragraphs mark the read partial. A page without
`main`, without a dated paragraph, or without its closing tag fails, so an empty
board never reads as no service impact.

### `route-accordion-alerts`

Reads advisory pages with one `.alerts-accordion` per route: a `.route-number`
label, an `N Alerts` count, and `li.alert-item` rows headed by a bold period such
as `Mon March 2, 2026 9:00 AM-Until Further Notice` in the agency time zone.
The first body line is the title, and a notice repeated under several routes
becomes one alert. No effect or stop scope is inferred, so declare
interpretation rules. A route label is read only when it is up to five letters or
digits and includes a digit. Any other label, such as `All Routes`, `Rail` or
`7/8`, gives its notices no route IDs, which is network scope, and a routed copy
of the same notice never narrows it. A bold heading is removed only when it parses
as a period; an unreadable or reversed one stays in the body and keeps the notice
open.

An unreadable period or route label, a count that disagrees with the rows, a row
without text, or text or images beside the groups or inside one but outside its
toggle button and rows mark the read partial. So does advisory wording, such as
detour, cancellation or snow, elsewhere in `main` (or `body` without one); `nav`,
list entries that are only a link, and an `Alerts & Detours` section title are
skipped. A page without groups, or one without its closing tag, fails, so an
empty page never reads as no service impact. The daemon requires `timeZone`.

`omitRepublishedNotices: true` on a web source drops a notice that another source
states with the same wording and start, a matching end, and every listed route.
The surviving copy keeps its structured effect and scope. Any difference keeps
both, as does a copy that names only trips, is less severe, or is equally severe
with another kind, so a page can back up a machine feed without hiding impact.
A page notice with no time, routes or stops is dropped only while a copy with the
same words is in force. It always stays when severe, and a copy bound to some
routes or stops replaces it only when it is plain information.
The surviving copy remembers the dropped ID, so push recovery still sees that
notice as published.

### `notice-list`

Reads any page backed by a JSON list of notices, from field names the manifest declares:

```json
{
  "type": "web",
  "parser": "notice-list",
  "url": "https://operator.example/rider-alerts/",
  "coverage": "partial",
  "partialOnFailure": true,
  "retireWhileFailed": true,
  "routeNames": { "4": ["4"] },
  "noticeList": {
    "script": "alerts-data",
    "items": "scheduledAlerts",
    "id": "Id",
    "title": "Title",
    "description": "Description",
    "routes": { "items": "Routes" }
  }
}
```

Prefer it to a new parser for one operator's JSON. A field is a name or a dotted path.
Leave out `items` when the response is itself the list.
A source without `script` or `request` is asked for JSON, since some APIs send a browser XML.

- **`script`** is the ID of the page's script element that holds the JSON. Without it, the
  response is the JSON.
- **`request`** reads a WordPress page that loads its list by POST: `variable` is the page
  variable holding `ajaxUrl` and `nonce`, and `action` is the request it makes. The token is
  the one every visitor gets. It is read afresh on every poll, sent only to the page's own
  origin and never stored or logged. Leave out `pollIntervalSeconds`, since a shared copy is
  kept without the token. Don't use this for a page that needs a cookie or session.
- **`routes`** lists each notice's route labels, with an optional `label` and `direction`
  field for labels that are objects. Every label must be a name in `routeNames`, or the
  notice covers the network. On a list that several operators share, `operator` keeps the
  routes of the given `ids`, and a notice about other operators' routes only is left out.
- **`start`** and **`end`** are local `YYYYMMDD` or `YYYYMMDD HH:MM` stamps. **`range`** is a
  period in words instead, such as `From Mar 4 5:00 AM to Mar 9`. Without a year it means this
  year. An end without a time lasts through its day. A period that can't be read, or that has
  ended while the notice is still listed, leaves the notice open.
- **`effect`** is a published label. Only detours, changed or reduced service, moved stops and
  accessibility issues are kept, because lists that name no stops post stop closures as
  `No service`. Everything else is `UNKNOWN_EFFECT`, or `defaultEffect: "DETOUR"` on a list of
  detours.
- **`link`** is the notice's own page. A notice without routes that links to one of
  `omitLinkHosts` belongs to that publisher and is left out. **`detailsUrl`** is the rider
  page when the list comes from somewhere riders can't use.
- **`omitPrefixes`** leaves out a notice whose wording begins that way because it only sends
  riders to this list.

A notice without route labels covers the routes its title names as `Route 4` or `Routes 4, 5
and 7`, plus any its wording also names. An unknown route, a range, or wording such as `all
routes` makes it cover the network.

One unreadable record is skipped, and the source fails only when no record can be read. Every
notice sets `stopScoped: false` and has the category `notice-list`, or
`notice-list-unrouted` when its routes are unknown. When a rule raises wording such as
`suspended` to a suspension, add a higher-priority rule on `notice-list-unrouted`, so a notice
about one unknown route never reads as a network-wide suspension. Above that one, add a severe
rule on the same category with [`wholeServiceStopTimezone`](#interpretation), so a real
shutdown still does.

### `opencities-notices`

Reads OpenCities (Granicus) pages through their `#main-content` block, both news
listings and plain advisory pages. Every `.list-item-container` is a network
notice, whatever its category tag, with its title, teaser, link and
`Published on <date>` line. No end date is ever set: a notice stays active until
the publisher removes it, even after a date in its text has passed. An
unreadable posting date keeps the notice and marks the read partial.

Any other text or media in the block, apart from the page title, a GovDelivery
subscribe button and known page furniture, becomes one network notice, so an
advisory written into the page body is never read as clear. Wording is never
read for route scope, stop scope or impact: each notice sets
`stopScoped: false`, carries `UNKNOWN_EFFECT` and has the category
`opencities-notices`. Rate it with a rule matching `sourceField: "category"`;
rate it severe, since any listed item may report lost service, below
[`plainImpact`](#interpretation) rules for the items that plainly don't. Only the first
listing page is read, and a listing showing more pages is partial, so declare
`coverage: "partial"`. A page without its closing tag, content block or title, an
empty listing, or an item without a title or link fails. The daemon requires
`timeZone`.

### `current-advisory-accordion`

Reads an accordion widget (`.accordion`) whose `.widget-title` names
advisories. Every card is current unless its toggle caption starts with
`Completed`, `Archived`, `Past` or `Expired`. Rules, headings, and paragraphs
opening with a wholly bold line separate the notices in a card body: the first
line is the title. A bold line ending in a colon or a bold paragraph directly
after a title does not start a notice, and a bare repeat of the previous title is
ignored, as is all `noscript` content. A section holding only media becomes a
notice titled with the board heading. Text or media the board holds outside a
card body, including in a current card header beside its toggle button, becomes a
notice too. The board heading and archived cards are left out.

No wording is read for route scope, stop scope, dates or impact. Every notice
carries no routes, sends `stopScoped: false`, has no start or end, carries
`UNKNOWN_EFFECT` and has the category `current-advisory-accordion`. Rate it with
a rule matching `sourceField: "category"`; rate it severe, since any listed
notice may report lost service, below [`plainImpact`](#interpretation) rules for
those that plainly don't, and below an [`outdatedTimezone`](#interpretation) rule when the
board keeps years-old advisories.

Every read is partial, so declare `coverage: "partial"`. A page without such a
board, a board with neither a current card nor another notice, a card missing its
toggle or body, or a page without its closing tag fails. Beside a machine feed,
also declare [`partialOnFailure` and `retireWhileFailed`](#agency-level-coverage),
so that archiving the last current card doesn't stop the feed's pushes or its
repeats. The daemon takes no parser options.

### `elementor-accordion-notices`

Reads a WordPress Elementor accordion widget used as a bulletin board. Each
`.elementor-accordion-item` becomes one notice, from its `.elementor-tab-title`
and the text of its `.elementor-tab-content`, with each table row on one line; a
body holding only media is titled and links to the page. Text outside the items
is not read. A tab title or body outside the items, or a nested accordion item,
fails the page, so verify that it holds one board and nothing else in an
accordion, toggle or tabs widget.

No wording is read for route scope, stop scope, dates or impact, so a listed
bulletin stays until the operator removes it. Every notice carries no routes,
sends `stopScoped: false`, has no start or end, carries `UNKNOWN_EFFECT` and has
the category `elementor-accordion-notices`. Rate it with rules matching
`sourceField: "category"`. Boards like this keep months of past bulletins, so a
severe category rating would suspend the map for a closure long over: rate the
category as information, rate detour, reroute and stop-change wording degraded,
and raise wording that states a current loss. Declare
`alertInterpretation.routeNames`, or a degraded bulletin flags the whole network.

Every read is partial, so declare `coverage: "partial"`, and beside a machine
feed also [`partialOnFailure` and `retireWhileFailed`](#agency-level-coverage). A
page without items, an item without exactly one title and body, an empty title or
body, or a page without its closing tag fails. The daemon takes no parser
options.

### `drupal-alert-list`

Reads a Drupal alerts page with one `main`: every `ul.alert-list` row, plus any
banner `article.node--type-alert` the list does not already contain. Other
content in a `.view-alerts` block outside `main`, its header included, also
becomes a notice. Every notice is network-wide and open ended, with
`stopScoped: false`, `UNKNOWN_EFFECT` and the category `drupal-alert-list`; no
route, date or age is read from its text. Rate the category severe, below
[`plainImpact`](#interpretation) rules.

Only the exact `No current service alerts` sentence reads as a complete empty
board. Beside it, `main` may hold only a lone page-title `h1` without media, an
empty messages slot and inert elements (`script`, `style`, `template`,
`noscript`). Other text or media becomes a notice and makes the read partial, as
do a pager, an image notice, a route `.alert-count` above zero, or the empty
sentence beside a notice. Core reports such a page as a partial read, so severe
alerts still push and nothing recovers. A page without its closing tag, `main`
or heading, with an empty list, or with neither notices nor the empty sentence
fails. The daemon uses the same parser name, and serves a partial read as stale.

### `rider-alert-drawer`

Reads a rider alert drawer that a public page embeds (`.sb-alert-drawer`), plus
the announcements between the top of `main` and the home banner
(`.sb-banner--home`). Each `.sb-alert-list__item` becomes one notice titled from
its first `strong` run, and each announcement block becomes one network-wide
notice.

Route scope comes from the item's `route-<term>` classes, read through the
drawer's route filter: the label's leading designator is matched against
`routeNames`. A notice stays network-wide when it has no route class, when a tag
or designator is unknown, or when its title carries a number no tag covers. No
date or impact is read from the wording, so every notice is open ended, with
`stopScoped: false`, `UNKNOWN_EFFECT` and the category `rider-alert-drawer`.
Rate detour wording degraded and current losses severe.

The page fails without one drawer, without the home banner or its closing tag,
when an alert sits outside the drawer's list, or when the count in the drawer
heading differs from the listed alerts. The daemon uses the same parser name and
accepts `routeNames`.

### `notice-blocks`

Reads any page that repeats its notices in one kind of block, such as cards, slides,
rows or a banner, from selectors the manifest declares:

```json
{
  "type": "web",
  "parser": "notice-blocks",
  "url": "https://operator.example/service-notices/",
  "coverage": "partial",
  "partialOnFailure": true,
  "retireWhileFailed": true,
  "noticeBlocks": { "block": ".post-card" }
}
```

Prefer it to a new parser for one operator's markup. A selector is one `.class`, one
`[attribute]`, or one `[attribute^="prefix"]` for markup whose classes are generated. Add
` > tag`, as in `.Accordion > li`, to select that element's direct children instead. More steps,
as in `.description > ul > li`, go deeper.

- **`block`** holds one whole notice. Every block becomes a notice, whatever its wording,
  so a slide about hiring shows as one too. Rate unrelated blocks as information.
- **`title`** defaults to the block's first heading, then its first line, cut at 120
  characters with the full line kept in the description. With both `routes` and `body`
  declared, that is the body's first line, as the block may open with its route labels.
- **`body`** holds the wording, for a block that also repeats it as an excerpt. A block
  without one is read whole.
- **`emptyTexts`** lists whole texts that say there is no notice, such as
  `["There are no current alerts at this time."]`. A block saying only that is not listed,
  and a page with no other notice reads as partial with none instead of failing.
- **`pageMarker`** selects an element the page always has, such as its header template, for a
  site that removes the block when there is no notice. A page with the marker and no block
  reads as partial with none. A page without the marker, or whose block can't be read, still
  fails. A renamed block reads the same as a removed one, so declare it only for a block that
  comes and goes.
- **`routes`** holds published route labels, one per link when it has links. The whole
  label, or its part before a colon, must be a name in `routeNames`. A label such as `4, 7` is
  otherwise read as a list, in which every part must be one. A list of every route is
  systemwide. One unknown label
  makes the notice systemwide. A link with no text, picture or accessible name is skipped,
  and a notice left with no label stays systemwide. Declare it only where the operator's tags are
  complete: Humboldt's news tags name fewer routes than the text does, so its notices stay
  systemwide.
- **`sections`** reads a page that lays its notices out as one flat run of headings and
  paragraphs. `block` is then the element that holds the run, and each child that is a
  `heading` (`h1`, `h2`, `h3`, `h4`, `strong` for a paragraph that is wholly bold, or a `.class`
  for a page whose headings are plain boxes) starts a notice that lasts until the next one. A `div` that holds such a heading counts as its
  own children, at any depth. Reading stops at the child worded `until`, or whose
  first heading is, such as `EXPIRED SERVICE ALERTS`. Nothing before the first heading is
  read. Put a heading that only introduces the notices in `emptyTexts`. `heading` may list
  several tags, such as `["h1", "h2", "h3"]`, for a page that mixes them. With
  `postedDates: true`, a heading that is only a date, such as `Friday, December 11, 2026`,
  says when the notices below it were posted: it ends the notice above and is left out, and
  wording right under it is a notice of its own that the date doesn't time. A date still to
  come starts a notice like any other heading.
- **`datedLines`** names the line above a list such as `December 25, 2026: No service` or
  `November 26-27, 2026: …`, in a block that also holds unrelated wording. Each such line
  becomes a notice for its own days, up to the next heading or wholly bold line. A line whose
  day can't be read stays open. Nothing else in the block is read. No list reads as partial with no notice. A
  missing or repeated heading fails.
- **`monthLink`** says that `url` is an index of monthly pages, for a publisher whose page
  moves each month. With `"Rider Alert"`, the parser follows the same-site link named
  `December 2026 Rider Alert`, or `Alerts`, for the current month in the source's time zone.
  Without exactly one such page the source fails, and never reads another month's.
- **`detailPages: true`** says that `url` is a listing that cuts its notices short. Each
  `block`'s title must link to a page on the same site, where the same `block` holds the whole
  notice. A listed notice without its own page fails the source. The crawl's page limits apply.
- **`wholePage: true`** also reads what stands outside `<main>`, such as a banner after it.
- **`titleRoutes: true`** gives a notice without route labels the routes its title names as
  `Route 4`, `Routes: 4, 5` or `Routes 4, 5 and 7`, plus any its wording also names. An unknown route, a range
  or wording such as `all routes` makes it systemwide, with the category
  `notice-blocks-unrouted`. Add a rule on that category above any rule that raises wording
  such as `suspended`, so it never reads as a network-wide suspension. Above that one, add
  a severe rule with [`wholeServiceStopTimezone`](#interpretation) for real shutdowns.
- A notice titled `Stop 4253 Closed` reaches only that stop, when it names no route and every
  other line says that the stop, or the street it stands on, is closed. Core matches the number
  to the static feed's stop codes; one that matches no drawn station is still listed under its number.
  Any other line may state a wider loss, so the notice then stays systemwide.
- **`labelledDates: true`** times a notice by its own `Start Date:` and `End Date:` lines,
  with or without `& Time`, and by nothing else. Dates read as `December 18, 2026` or
  `10/19/2026`, with an optional `at 5:00 PM`. An end without a time lasts through its day.
  A missing, repeated, reversed or unreadable date leaves that side open, as do
  `Estimated End Date:` and wording such as `until further notice`, so a notice ends only
  when it says so.
- **`routeLine: true`** reads route names from the lines between the title and `Start Date:`,
  leaving out a `Date:` line. They split at `&`, commas and `and`, and drop `#` and anything
  in parentheses. Every part must be a name in `routeNames`, or the notice stays systemwide.
  It needs `labelledDates`.
- **`routeLabel`** gives the words that start the line listing a notice's routes, such as
  `"Route(s)"` for `Route(s) 4, 7.` The line splits like a `routeLine` one. A missing line or
  an unknown name makes the notice systemwide, with the category `notice-blocks-unrouted`.
- **`fragment: true`** reads a bare HTML fragment, such as a Drupal `site_alert`
  response. Its leading `<!-- start | served | end -->` comment, in Unix seconds, sets the
  period.
- **`archiveAfterMinutes`** moves a notice published longer ago to the category
  `notice-blocks-archive`. Use it for a news list with no end dates: old posts stay listed,
  and rules can rate them as information without hiding one that still applies.
- **`posted`** selects the date on an article's own page, such as `Posted on November 9, 2026` or
  an ISO stamp.
  The page must hold exactly one notice and one such date, today or earlier, or the source
  fails. The notice starts on that date, and Core reads its dates without a year from it, so an
  article left up at a fixed URL never closes the same holidays again next year. Pair it with
  `archiveAfterMinutes`. A daemon relay passes on the start alone, so read such a page directly.

Dates come only from a line that is wholly a caption: `Effective 12/25/2026`,
`Published: Nov 24, 2026`, or `Starts Aug. 9, 2026 at 11:00 am EDT · Ends …`, in the
agency time zone. A repeated, reversed or unreadable caption leaves the notice open. An `Effective` day also
gets an end when a sentence starting `Service resumes` or `Regular service will resume` follows
from the notice's stated days; a route's or detour's return doesn't count. A notice
whose title names the same day as its `Expires 12/25/2026` caption applies on that day alone, unless
its wording names any other time.

A notice with one `Effective: December 4, 2026 - December 6, 2026` or `Effective until:
December 6, 2026` line takes that period, through the end of its last day. With only an end,
it applies from its `Published` date or from now. The caption is ignored, and the notice
stays open, when the title or wording names a day outside it, an undated weekday, month or
holiday, a clock time, or words such as `permanent`, `ongoing` or `immediately`. It is also
ignored when it starts over 90 days ahead or ended about a year ago, as its year is likely
mistyped. A notice that says `tomorrow` lasts one more day.

Otherwise, a notice that is clearly about one day or range takes that period, from local
midnight through the end of its last day, so it is upcoming until then and pushes when it
starts. `December 23–25, 2026`, `from Dec. 30 to January 2`, `12/24/26 - 12/26/26` and
`Friday, January 1` all read, and a date without a year is the nearest one. Every date in
the title and wording must agree, and every sentence must be about those days or harmless.
The notice stays open, applying now, when it:

- names other days, a clock time, a month alone, a start without an end, or words such as
  `until`, `ongoing`, `currently` or `remain`
- names a weekday that does not match, a date without a year over 90 days away, or days that
  ended over 90 days ago
- states a disruption without a date, unless its title is dated and it says what `will` happen
- dates something administrative, such as a posting, update, comment deadline or ticket sale

A stated period replaces a `Published` date, never a caption or fragment period. Dates are in
the agency time zone. Declare the source's `timeZone` when its publisher is in another, as
for Amtrak's Pacific partners, so the last day does not end hours early.

A line holding only `+-`, the text of an expand control, is dropped. Every notice sets `stopScoped: false`, carries `UNKNOWN_EFFECT` and has the category
`notice-blocks`, so rate that category with rules.

Every read is partial, and the manifest must declare `coverage: "partial"`, so these
notices never clear, and are displayed but never pushed unless they state a
[closed day](../agents/notifications.md#closed-days) or the source declares
[`publisherRouteIds`](#publishers-of-some-routes). A page without a readable block, or
one without its closing tag, fails. The daemon uses the same parser name, takes the same
`noticeBlocks` and `routeNames`, and requires `timeZone`, the publisher's own.

## Keyed service notice boards

The `keyed-service-notices` JSON parser reads `serviceAdvisories` and
`systemMessages` envelopes with a `queryTime`. Each notice preserves its `key`,
wording, category or message type, and optional `updatedAt` publication time.
Declare `timestampMode: "agency-local-wall-clock"` for local timestamps.
Explicit `Route X` clauses provide route identities; bullet rows such as
`* 901 - Stop name` provide stop targets. Classification remains in manifest
interpretation rules. No impact period is inferred from publication time.
A recognized empty array is a complete read. A missing board or unreadable
notice fails, so it cannot report all-clear. The daemon uses the same parser
name and shared fixtures.

## Translated sources

Translated copies of one board share a `languageGroup` and declare `language`:

```json
[
  {
    "type": "rss",
    "url": "https://operator.example/updates-en.xml",
    "expiryPolicy": "feed-presence",
    "languageGroup": "updates",
    "language": "en"
  },
  {
    "type": "rss",
    "url": "https://operator.example/updates-fr.xml",
    "expiryPolicy": "feed-presence",
    "languageGroup": "updates",
    "language": "fr"
  }
]
```

Core picks the rider's regional locale, then base language, then the agency's
regional locale and base language, then English, then untagged members. Sources
outside a group are always included, so an accessibility board never competes
with a service board. A multilingual GTFS-RT feed needs only one untagged source.

- **Runtime variants.** Give each direct/proxy pair the same `language` and
  `languageGroup`. Core filters by `runtimes` and provisioned secrets before
  picking a language. Register each RSS proxy variant in the daemon with its own
  ID and upstream URL.
- **Completeness** applies to the selected language and its same-language
  siblings. A missing translation doesn't make an available fallback stale, but
  a group with no available source still can't prove recovery.
- **Translated notices** read alike in every language. When one GTFS-RT notice
  carries several translations, Core rates, dates, scopes and identifies it by
  the text an English rider sees, then shows each rider their own.
- **Severity** uses every registered language vocabulary, even when a fallback
  feed differs from the rider's language. Check real category values rather
  than translating them. Parser date tokens keep the operator's language.

## Interpretation

Prefer a feed's structured `effect`. When meaning only exists in a labelled
field or prose, declare `alertInterpretation.rules`. Rules match on `effect`,
decoder `sourceFields`, and normalized title, description, and category text,
with `priority` settling overlaps. `titleIncludes` matches headlines only; with
`textIncludes`, both must match. `excludeEffects` keeps a rule off alerts with
those effects, whatever further effects the source states, and needs another
predicate beside it. Use `textIncludes` only
for meaning the source doesn't expose structurally.

`wholeServiceStopTimezone` matches English wording that plainly stops everything the agency
runs, such as "All bus service is suspended due to snow", "No bus service today" or the
agency's own name with "will not operate". It also takes the agency's `closureNames`, so
"There will be no RTA service on Friday" reads where riders say "RTA". Those names may be
ordinary words, so they count only where a statement could begin, which leaves out "Harbor
RTA" and "some RTA service". A statement that gives a place after its date, or is about buses
alone at an agency with other modes, doesn't count either. Wording that names a route, stop,
station, trip, detour, street or exception never matches. A sentence that only says the
transit center is closed doesn't bound the statement, so "No service today. The transit center
is closed." still matches. "No buses will operate" may be followed only by days and a reason, so
a street or an hour leaves it out. "Service has been cancelled for the rest of the day" matches
only with a stated day, a title and earlier sentences of general words such as "Weather Alert",
and no smaller service named after it. An agency name such as "Mountain Line", "Sun Metro" or
"Fort St. John" is never read as a route, a weekday or the end of a sentence. A stated day must
include today in that zone, and `closedDaysRead` notices are left to their added day. Use it
only for page readers, whose notices carry the time of the read as their update.

Core reads the same wording for every agency with a `timezone` and rates a network-scope notice
severe on the days it states. There, wording without a date holds only on the day the notice was
posted or until further notice. Service that runs that day, a stop for part of the day, or a
closed office leaves the rating alone.

In "Elm Transit will not operate January 1, but will run on January 2", the days it runs are never
read as days it stops.

A notice that selects no route or stop and words its every loss for listed routes, as in "Routes 20
and 199: No service today", reaches those routes alone. Any other wording of a loss, a route that
can't be matched to an ID, or a list of every drawn route keeps it network-wide. Where the notice carries one date of its own, such as `Tuesday, December 22, 2026` on a
line, "today" means that day, and the notice is information once it has passed.

A heading such as "NO SERVICE — ALL ROUTES" over lines such as "Jan. 1 — New Year's Day" closes the
network on each of those days. If a line under it names another day in other words, none is read.

An English notice whose every loss is of trips it names, as in "340 Elm trips 2N & 2S has been
suspended", rates as cancelled trips, whatever a manifest rule makes of "suspended". Its reach doesn't
change. It keeps its severe rating where other words may lose more, where service is back on a later
day, where the feed's effect says service has stopped, or where it names three or more trips without
saying that the rest of the route runs.

Wording such as "no service changes" or "no service disruptions" never counts as "no service".

`outdatedTimezone` matches a notice whose posting date and every day it names are more than 45 days
before the read, in that zone, for a board that never takes old news down. A notice without a date,
or with a year or season still ahead, doesn't match. Give it an information result above the
board's severe rule. Core still rates a whole-service stop severe while its wording holds, however
old the notice. Use it only for page readers, whose notices carry the time of the read as their
update.

A notice only about an elevator, escalator or lift is a normal-severity `accessibility` notice for
every agency, whatever its manifest rules or the platforms it lists would rate it. Its headline must
say the equipment is out, closed or being worked on. It keeps its own rating when any copy or
translation has wording that may close a stop or change service, such as `skip`, `closed`, `delay` or
`detour` about anything else, when its effect states an impact, or when a text is neither English nor
French. Being the only way to a platform doesn't change that. A manifest rule that already rates it
`accessibility` keeps its severity, so new agencies need no elevator rule.

`plainImpact` matches an English notice that plainly states one thing, for an agency whose other
notices all rate severe:

- `harmless`: fares, parking, hiring, events, a new stop, or one elevator, entrance, parking area
  or office that is shut.
- `delay`: a delay, single tracking, or a reduced, modified, holiday or weekend schedule.
- `detour`: a detour that states no lost stop.

Declare one rule for each, above the agency's severe rules:

```json
[
  {
    "priority": 510,
    "match": { "plainImpact": "harmless" },
    "result": { "kind": "information", "severity": "normal" }
  },
  {
    "priority": 510,
    "match": { "plainImpact": "delay" },
    "result": { "kind": "delay", "severity": "degraded" }
  },
  {
    "priority": 510,
    "match": { "plainImpact": "detour" },
    "result": { "kind": "delay", "severity": "degraded", "serviceChange": "detour" }
  }
]
```

Every sentence of the title and body must be recognised, and a sentence about service may use only
words known to be harmless, so unfamiliar wording matches none of them and stays severe. So does:

- any wording that may mean lost service, anywhere, such as `no`, `closed`, `bypass`, `last train`,
  `shuttle` or `resumes`, unless it is only about that elevator, entrance, parking area or office.
  Closing all entrances, or the only one, closes the station. To these three rules, a long holiday article that says two
  stations will not be served stays severe, whatever else it covers
- a title with no body, a body that only links elsewhere, or works with no stated effect
- a notice whose effect is `NO_SERVICE`, other than one about an elevator or escalator
- a notice with no English copy, or whose category states a loss

A notice whose effect is a delay or detour never matches `harmless`. Don't add an operator's phrases
to the reader to lower one notice; add a word only when it is harmless in any notice. A notice
already pushed as severe sends no all-clear when its rating drops, only once it is no longer listed.

`plainImpact: "partial"` is wider. It matches an English notice in which every sentence is
recognised and each loss has a plainly stated limit: a named station or line, part of the day, or
hours added after the regular day. Declare it below the three rules above:

```json
{
  "priority": 505,
  "match": { "plainImpact": "partial" },
  "result": { "kind": "delay", "severity": "degraded" }
}
```

- It reads long articles, so it knows more everyday words. A sentence about fares, parking, cards
  or calling the police may say `no` or `only`. A sentence saying when or where service runs, or
  what trains "are" or "will be", must be a form it knows, so "Trains run until noon" stays severe.
- When every sentence with an impact names schematic stations or lines, the notice is scoped to
  them, even on an advisory board. Station scope also lists the lines serving those stations. One
  unknown name, or wording such as `all stations` or `downtown`, keeps the notice network-wide.
- A station, line or stretch that loses all service stays **severe**, whatever its hours, so its
  riders still get a push. It is only scoped to that place. If the place isn't a known one, or the
  notice says anything more about service, the whole notice stays severe and network-wide.
- Hours count as a normal day's only when they start by 10 am and end at 11 pm or later. Shorter
  hours, an early last train and any stop of the whole service with hours stay severe.
- After "Our 1am extended service will be as follows:", a station or line left out loses only those
  added hours. This lasts to the end of that item or paragraph block.

Read an agency's current notices with the rule before declaring it.

A rule marked `raisesOnly` applies only to a notice the other rules rate below
severe, so a notice already severe keeps its rating. Use it for broad wording
that rates notices severe where they would not push otherwise: what it raises is
a [separate incident](../adr/0009-two-database-storage-topology.md#notification-delivery)
for each description, and its pushes give way to every other push. Its
`textIncludes` and `textPatterns` read each field without the English clauses that
deny a loss or report its end, such as "no buses are cancelled", "the detour has
been cancelled", "back in service after being paused" or "suspended earlier but
has resumed". It also skips a stop's own wording, "buses will not be running past
Oak Street stop", where a short name ending in the word "stop" follows `past` or
`beyond`. A terminal, station or street, a date or time, a loss word, a whole-route
word such as "last", "all" or "line", and any other sentence in the notice still raise.
Pair it with a rule rating that wording a degraded detour, so a skipped stop never reads
as normal. Wording that states a loss beside them still raises.
`titleIncludes` reads the whole headline.

A rule's `result.routeIds` lists the static routes its wording is about, such as
a line the operator names only in prose. The notice then reaches those routes
instead of the whole network. It applies only when that rule sets the rating and
the notice selects no route, trip or stop. A notice keeps its own reach when it
also says the whole network has stopped, when a merged copy doesn't match the
rule, or when the other rules already rate it severe and this one is `raisesOnly`.
Only one rule sets the rating, so give wording about several lines its own
higher-priority rule that lists them all, and don't let a line's rule match a
notice that also stops something else.

`textPatterns` lists regular expressions read against the same lowercased text.
Any one matching satisfies it. Use it where wording is defined by its structure,
such as every negative contraction with or without an apostrophe, or every tense
of a verb, which a phrase list always leaves gaps in.

`standingNotices` lists the exact texts of permanent rider reminders. A notice
saying only one of them, with no effect, `NO_EFFECT` or `UNKNOWN_EFFECT`, is
`degraded` information ahead of every rule. It holds back no all-clear and does not
turn one into a delays-may-remain update. Any added or changed wording ends the match.

```json
"alertInterpretation": {
  "rules": [
    {
      "priority": 100,
      "match": { "sourceField": "effectDescription", "sourceValue": "Reduced Speed Zone" },
      "result": { "kind": "slow-service", "severity": "degraded" }
    },
    {
      "priority": 50,
      "match": { "textIncludes": ["route diverted", "rerouted"] },
      "result": { "kind": "delay", "severity": "degraded", "serviceChange": "detour" }
    }
  ]
}
```

Rules can keep standing advisories in the panel as `information`/`normal` while
current cancellations and emergency detours still affect the map.

Declare `minimumSeverity: "severe"` when an operator's free text can't be
trusted to rate lower. Every active notice then reads as a severe suspension,
whatever its wording, effect or closed platforms, so rewording a notice never
lowers its rating. Only a matching [`plainImpact`](#interpretation) rule goes below it, for a notice
that plainly loses no service. Rules still supply `serviceChange`,
as does a `DETOUR` effect. Published scope still applies: station notices cap
line status at degraded, trip-only notices stay capped, and upcoming notices rate
normal until they start. It over-alerts by design, including information and
restoration notices, so prefer rules when the source states impact reliably.

These run after decoding, for direct and daemon sources alike:

- **Merged copies** show one title and description, but each copy's text and
  effect are also read, and the worst reading of a copy current on its own dates
  rates the notice. A planned or ended copy raises nothing. A copy that names
  stops only as targets, under the shown title or with no text, is read against
  the merged stops and routes plus its own targets, so a split selection can
  still read as partial bays. A trips-only copy keeps its trip cap, and an
  equipment notice keeps its kind. A current severe copy that reads system-wide
  on its own gives the notice network scope. All-clears also wait while any copy
  that is current and severe on its own reaches the rider.
- A title reading `No service at` followed by `this stop`, `this station`,
  `stop 12` or `stop #12`, a platform, or a published station name or alias is
  station-scoped even when the feed carries no stop selector, but only when
  that is the whole impact. The title may open with `Stop notice:` and close
  with a recognised cause (`due to construction`, `because of weather`) or
  `Use stop #34 instead`; the description must be empty, hold only those
  endings, or repeat such a closure. Anything else keeps the usual scope,
  including a second sentence, a range or list, a time, weekday or holiday, a
  generic area name such as `downtown` or `airport` without a following
  `station` or `stop`, and a station name with non-Latin letters. Severity still
  comes from the matching rule. When copies of a notice merge, every copy's
  wording must pass.
- **`stopScoped: false`** from a source forbids station scope, whether it would
  come from wording or from stop selectors, and segment scope inferred from two
  listed stations or from station names in prose. Span endpoints the source
  publishes still give segment scope, and two listed stations still draw their
  span on the map. A denial wins when copies merge. It also blocks
  `stopIdPattern`, but not equipment titles: when the notice lists no stop, a
  station an equipment title names gets the notice on its card and map dot,
  without being listed as affected, so the notice stays wide. While that card
  reads "No Service" with a severe notice on it, the notice also pushes to that
  station's favourite.
- **`inferSpans: false`** is for a feed that selects whole routes while its prose
  names several stretches. Wording then never bounds a notice to one of them, so
  it stays on every station its routes serve. Published span endpoints still
  give segment scope.
- **A detour naming only unknown stops** has no card or dot to land on, so it
  takes the scope of the routes it names instead and reaches every station they
  serve. Temporary stops are the usual case. One known stop beside them, a
  published span, or a notice that names no route keeps its stop scope.
- **Network-wide suspension wording** widens a notice that its stops alone would
  bound, whether a source mark, a stop selector, or two listed stations tie them.
  One sentence of any title, description, translation, or merged copy must name
  every route or the whole system (`all routes`, `system-wide`,
  `transit service`) and a loss (`suspended`, `cancelled`, `not running`), in
  English or French. Phrases such as `no cancellations`, `not suspended` and the
  English `fare payment is suspended` don't count. A denial such as
  `no service is suspended` is skipped only when every text of the notice says
  just that, with at most `system-wide` or `on all routes` and `today` or
  `tonight` (in French, `sur tout le réseau` or `sur l'ensemble du réseau` and
  `aujourd'hui`). Other fare wording, including French, can still widen. The
  notice takes network scope, keeps its stops, and isn't capped by selected
  bays. Trip scope and published spans stay as they are.
- **Partial-bay selections.** An alert whose effect is `NO_SERVICE` or one Core
  does not map (unstated, `UNKNOWN_EFFECT`, `OTHER_EFFECT`, `NO_EFFECT`,
  `STOP_MOVED`) reads degraded, whatever its wording or rules say, when it
  selects only indexed stops and only some bays of each matched station. If it
  lists routes, they must cover every route at those stations. With
  `stopScoped: false` it can still read severe from its rules, effect or
  wording, and never reads below degraded.
- **Equipment notices** stay station-scoped unless other wording reaches
  further, when the source leaves `stopScoped` unset. A `between A and B` clause
  naming neither of the outage's own stations adds the stations it names, and
  segment scope when it names two. Without such a clause, shuttle wording gives
  line, route or network scope, unless a clause starts or ends at an own station.
  Stations attached from an equipment title keep the feed's route selectors.

- **`routeIdNormalization.wholeWordRouteIds`** is for single-word route IDs that
  are ordinary words, such as colour names. The text fallback for route chips and
  push then matches only a whole word that is the ID, its plural or possessive,
  or that these rules fold to it, never part of another word. A capital after a
  lowercase letter or digit starts a new word. Against the default matcher this
  also stops matching all-caps glue (`ANDRED`, `REDSTOPS`, `REDStops`, `RTRed`)
  and suffixed IDs the rules don't fold (`redstops`, `Redbound`), because a
  capital after another capital starts no word. A street or place sharing the
  name still matches.
- **`routeIdNormalization.caseSensitiveRouteIds`** lists public route IDs that are
  also common words in the operator's language, such as `AT`, whose text
  fallback otherwise matches the preposition in every notice. A listed ID matches
  only as a whole word in its own case, so "AT service suspended" names the route
  and "Change at Orchard Station" does not. Declare it only after a live capture
  shows the false matches; other IDs and agencies are unchanged.
- **`routeIdNormalization.aliases`** maps raw route tokens to canonical IDs for
  alert route scope and stop targets. `routeLineMap` handles line attribution
  (see [the manifest page](manifest.md#mapping-feed-routes-to-schematic-lines)).
- **`routeNames`** maps canonical IDs to published names. Core matches whole
  name tokens only when the alert has no structured route scope. Parsers with
  their own `routeNames` keep them.
- **`openingRouteNames: true`** beside `routeNames` is for a feed that files a line's notice under
  another line or under every stop of the line. A notice that opens with one of the names, or with
  a list of them, then reaches those routes instead of the routes and stops the feed lists. Routes
  named later, such as an alternative to use, don't count, but a route the feed lists is never
  dropped when the title names it. "A Line B Branch" is left as published. Wording such as "between
  A and B" still bounds it to a stretch. Copies that differ only by a plural or an added sentence
  show once, with the fullest wording, when both apply now or share one window, rate alike and
  reach the same stretch. A notice keeps its published reach when it names trips, stops the whole
  network, or lists stops that leave out part of the routes it opens with. NJ TRANSIT rail needs
  it: on 2026-12-28 a suspension of part of the Gladstone Branch came once under the Morris & Essex
  Line and once under 39 stops, New York and Hoboken included, in windows that started and ended
  apart.
  Use `"only"` when the feed always lists routes but may list the wrong ones. `routeNames` then
  counts nowhere else, so "No service today. Route 11 resumes first." without a route stays
  network-wide.
- **`mentionedRoutes`** reads routes from the wording of a notice its feed leaves untagged. `labels`
  maps every published route number or letter to its static route ID or IDs, drawn or not; leave out
  a letter that is also a word, such as `A`. `words` lists what the operator calls a route, such as
  `route` and `run`. `names` maps whole names that can only be a route, such as `orange line`; never
  a bare colour or place. `roadNumbers` lists numbers that belong to something else: local roads, or
  a neighbouring operator's buses. The notice reaches only the routes it names when all of its text is
  accounted for: each sentence reporting anything names a route itself or plainly goes on about the
  one before it ("It will…", "Use the stop at…"). Anything else keeps it network-wide: a loss with
  no route, another service, a range, an unknown number, code, colour or name beside a route, a
  route that still runs or replaces another, cut text, a language other than English, or "Route 12"
  where Route 12 is also a road ("Run 12", "Route #12" and "trips on Route 12" are still the bus).
  Declare `lineIds` too, or no drawn line is marked. Use it instead of `routeNames`, which would
  mark only the routes it recognises in a longer list.
- **`stopIdPattern`** captures a feed stop ID from notices that lack a stop
  selector. Confirm the capture is the GTFS stop ID, not a public stop code, and
  bound it to the closure statement so replacement stops aren't marked closed.
  Structured selectors win. Core attaches the captured stop, but the match alone
  never sets station scope. It stays local when every title and description says
  nothing beyond that closure: `Stop #12 closed`, optionally with a
  street-shaped place (`at Main Street`, `(West Road)`), `(1234) Stop Closure`,
  a generic `Stop closure` heading, or the `No service at` forms and endings
  above. Place words are Latin letters or digits, each capitalized or starting
  with a digit, excluding words that read as a time, range or wider loss. Any
  other wording is scoped as if there were no pattern, so a described span or an
  equipment subject can still bound it.
  A labelled closure notice stays local too: a title such as
  `Stop closure Alder Rd Before Birch Cr (4501) is closed for construction`, with
  every line of the body and its translations a label (`Routes:`, `Location:`,
  `Date Effective:`, `Direction:`, `Cause:`, `Affected Stops:`), a named stop or
  the closure's own sentence. If the feed gives the notice no route, the numbers
  opening each `Routes:` entry become its routes, since a closed stop may already
  be gone from the static feed. Where public numbers aren't feed route IDs, map
  them with `routeIdNormalization.aliases`. One unfamiliar line, or a stop ID the
  pattern doesn't capture, keeps the notice as wide as its selectors.
- **`inclusiveEndDates: true`** for a GTFS-RT source that ends a period at 00:00
  on the last day its rider page lists. An end at local midnight in the manifest
  `timezone` then lasts through that day, including a one-day period that starts
  and ends at that instant. Verify against dated rider notices.
- **`titleDateTimezone`** for feeds whose periods describe publication, not
  impact. Core reads a leading dated title, a full date caption after `|` or
  `:`, an explicit weekend title, a holiday's `which occurs on <date>`, or a
  `transit detour on <date>` clause. Days listed together, such as "December 25
  and January 1", each apply alone, and a holiday notice that states a loss
  covers only the lost days. "Until further notice" keeps a loss open from its date. A holiday title that leads with numbers,
  such as "12/25: No Service on Christmas Day", is read when the text spells
  out the same month and day and names no other day or span, bar the posting
  date and regular service resuming within two days. Single dates last the local service day;
  ranges include their last date. Operator impact periods win and unrelated
  prose dates are ignored. A notice whose date can't be read (`June 31`,
  29 February outside a leap year, a range that ends before it starts, or a date
  before 1970) keeps its feed times. A title date times only the copy stating
  it: merged copies that are severe, read worse, or state a disruption in their
  own text add their own dates, or their feed times.
- **`noServiceDateTimezone`** for feeds that post a holiday notice weeks ahead,
  such as "There will be no service on Christmas Day, 12/25/26." The notice
  applies on that local day only, within its feed period, so it reads upcoming
  until then and severe on the day. It needs one such sentence ending in a
  month/day/year date, no stated effect and no other `no`, `not` or loss wording
  in the notice. Anything else keeps its feed period.
- **`datedSentencesTimezone`** for English notices posted days ahead that give
  each holiday its own sentence, such as "On New Year's Eve, December 31, 2026,
  the agency will operate a Saturday schedule. There will be no service on New
  Year's Day, January 1, 2027." Each sentence becomes its own notice on its own
  local day and shows the whole original text. Its ID is the notice's ID plus
  the date. It also carries the notice's own ID, so a push already sent for the
  whole notice is held until the last day ends. A sentence must state no
  service or a reduced schedule on one or two dates, the return of service on
  the day after the last one, a courtesy, or that customer service or
  administrative offices close. Christmas Eve, Christmas Day, New Year's Eve and
  New Year's Day need no date when they are at most 45 days after the notice
  started. A bare "Christmas" or "New Year" still does. A numeric date is
  read only as month/day/year beside one of those four names that it matches. A Spanish copy must give the
  same dates as the English losses, and a repeated sentence counts once. A
  range, an unlisted holiday name, a wrong weekday or holiday date, two
  different sentences for one date, other wording, or a title that says more
  keeps the whole notice on its feed period. The setting only dates the notice:
  add a rule if the agency's rules don't already rate its wording as a
  suspension.

  Beside a closure, Core also reads past offices and a transit centre closing
  "on" the same days as all services, a closing "in observance of the holidays",
  and a title that only names the agency's holiday schedules, even when its name
  holds a word such as `Line`.

  When the notice stays whole, Core adds a suspension beside it for each day on
  which one sentence plainly closes the whole service, such as "We are closed
  only on December 25th and January 1, 2027." The notice itself never changes.
  The added part is severe whatever the agency's rules say, covers the notice's
  routes or else the network, and needs a day within the feed's own period. A
  date without a year is the one nearest the notice's update in that period.
  The sentence must say that there is no service, that all routes or all buses
  will not run or provide service, or that `we` or the agency by name are closed
  or will not run or provide service.
  The name may be the manifest's `name` or `shortName`, or its initials, so a
  neighbour's closure on a shared board adds nothing. `No A or B services`
  counts when either name is the agency's. When a sentence says the
  day before runs until an hour after midnight, the closure starts then. A
  closure more than 45 days old isn't added. `No regular service`,
  part of the service, an exception, a range or a wrong weekday adds nothing.
  "There will be no RRTA service and the RRTA offices will be closed on
  Christmas Day – Friday, December 25, 2026" reads as the service alone, and a
  posting date on its own line says nothing about another day. Neither does a line that
  introduces dated rows and names the whole agency, such as "Fictional Transit will operate:".
  Neither does a day that another sentence may qualify: one that names that day
  or `both days`, or undated wording about what runs, closes or changes. Where
  an agency also runs other modes, wording about buses alone adds nothing. Each
  closed day pushes at most once. A notice that is itself severe doesn't push
  separately on that day.

  Core also reads a day stated apart from its closure: a holiday label with its
  own date ("Christmas Day - (Friday 12/25): No service"), a date heading, a
  bullet for each day, days that share a month or year ("Dec. 25 & 26, 2026, and
  on Jan. 1, 2027"), and a table titled as a year's holiday closings with no
  transit service. A label whose holiday and date differ is ignored. A one-word
  brand such as "RiverLink" stands for "Harbor RiverLink". Ticket windows, phone
  lines, offices and the agency's own route labels don't put a closed day in
  doubt, but a route or service that runs does.

  Some lists are read only as a whole, so one row that doesn't fit leaves the
  notice unread. "No Service Holidays" must open with a sentence that stops
  services on the days listed in the table below, and each weekday must fit its
  date. Rows such as "12/25/2026 Christmas Day - No Service" must make up the whole
  notice. "Fri, Dec 25, Closed." is read only under "Holiday Schedule:" with
  another row that states when service ends, since "closed" alone may mean an office.
  A past row closes nothing but still counts as read, so a manifest can rate
  a standing list as information.

  When the operator runs a service that isn't on the map, name it in
  **`separateServices`**, so "The Health Connections to Williams Lake will run as
  usual" doesn't put the network's closed day in doubt. A source that polls stops
  and gives no times is read when its targets cover every line and no single stop
  serves them all.

  A year's list without dates, such as "Fictional Transit does not operate on Memorial Day,
  Labor Day or Christmas.", closes the nearest day of each holiday. It must name the whole
  agency and at least three holidays that Core knows, one of them Memorial Day, Labor Day or
  Thanksgiving, so a season's notice isn't taken for a yearly one. Only the holiday's own
  date closes, never a day it may be observed on. The manifest's `jurisdiction.country`
  decides when Thanksgiving is.

  Rows such as "Christmas Day - CLOSED" under "FAT will be closed the following dates:" are
  dated the same way. A row where service runs until noon and is "then closed for the rest of
  the day" closes no whole day, and any other row leaves the list unread.

  A bare list of holidays under "Service is not provided on the following holidays:", or under
  "Fictional Transit bus services close on the day of the following holidays:" as the notice's
  first line or title, is dated the same way. It needs at least three holidays. An unknown name, a
  repeated one, or any other line that isn't a known standing remark leaves the whole list unread.

  "Christmas Day (Fri Dec 25): no service except 991." adds a severe part for every line in
  `lineIds` but 991, and never one for the network. The route left running must be one of
  `lineIds`, and no other sentence may name the day. A greeting such as "Attn All FAT
  Passengers:" or "Dear Riders, please be aware that" is passed over, unless it is to a route's
  or another agency's riders. So is a "Holiday Schedule: Christmas Day" line right above a
  "Dear" salutation.

  A stated loss may list up to eight days or ranges, each written in words or as "12/24/2026",
  with its weekday and with its holiday before or after it. "FAT will be closed 12/24/2026 -
  12/25/2026 and 01/01/2027" closes three days. A range closes every day in it, up to 16 in all.
  The whole sentence stays unread when a weekday or holiday doesn't fit its date, the days are out
  of order, or no numeric date shows which number is the month.

  Named days may also head the loss, as in "Fri., Dec. 25 & Fri., Jan. 1: NO FAT SERVICE". Emoji are
  ignored. A Spanish copy that the notice announces with "[EN ESPAÑOL ABAJO]" and sets under a dashed
  line is passed over when it names the same days. When only a link stands under a title, the title
  is read.

  A holiday may give its date in brackets, as in "No bus service: Christmas Day (12/25)". A list of
  the holidays an agency doesn't run on closes each one, except a day whose "service will end 1 hour
  early". Undated lines under a heading like "Christmas Eve Schedule - December 24, 2026" are about
  that day, up to the next dated line.

  A bare list like "Holidays: New Year's Day, Memorial Day and Christmas Day" doesn't say that service
  stops, so it stays unread. When the operator says so elsewhere, declare the list's heading in
  **`closedHolidaysLabel`**. A heading in the operator's own words, such as "No service
  provided on:", with one holiday to a line, is read once the label declares it.

  A list may also follow "FT public transit buses will not operate on the following federal
  holidays:". "Print Page" above it, and a line giving whom to contact about holiday schedules
  below it, are passed over.

  "NO BUS SERVICE – Customer Service Center Closed" over rows such as "Memorial Day (Last Monday in
  May)" is such a list too. A bracket that names another month leaves it unread.

  "In observance of the Christmas and New Year's Day holidays, there will be no service on" a list of
  dates is read by the dates when they are the holidays it names, even beside a mistyped weekday. A
  Spanish copy of the same holidays and dates, in the text or after a "/" in the title, adds nothing.

  Rows such as "Good Friday | March 26, 2027" under "FT runs regular hours Monday through Friday,
  except on the following holidays." close each date, when the line names the agency exactly.
  Only the table is read, so the rest of a schedules page puts no day in doubt. A row with a
  "|" that isn't a known holiday and a full date leaves the whole table unread.

  A standing table headed "Holiday | Demand Response | Fixed Route" is read by its fixed-route
  column alone, on the days within 45 days: "Closed" closes the network, "Reduced Service" adds a
  delay and "Full Service" adds nothing. An unknown holiday, value or line leaves the whole table
  unread, without `closedDaysRead`.

  A weekday named beside a break, as in "no service on Sundays or from December 25 through January 1",
  also closes the last one before the break and the first one after it. Later ones aren't added, since
  the notice may outlast its season. "From December 25" alone gives no end, so it stays unread.

  Weekdays right after a named holiday take its dates, as in "stop running at 1:15 on Christmas Eve
  and we will be closed both Friday and Saturday". Under a title like "2026 Remaining Holiday
  Closures", rows of a full date over the name of its day close each date only when
  **`closedHolidaysLabel`** declares the title's words, here "Holiday Closures". A city's page may list
  its offices' closures the same way. One row of any other kind leaves the list unread.

  What stops may stand in brackets, as in "CLOSED (no fixed-route or Dial-A-Ride services)", when
  it names fixed routes, buses or transit. A bracket that names only another service leaves the
  sentence unread.

  Weekly hours don't put a closed day in doubt when the line over them gives both ends of the
  weeks they cover, as in "December 19 – 24, 2026 and January 2 – 14, 2027", and the closed
  day is in none of them. Each row under it names its weekdays, then their hours or "No service".
  A title such as "Fictional Transit hours of operation" only says whose hours follow.

  These don't put a closed day in doubt: a schedule's season, such as "Break Schedule will begin
  12/10/2026 and run through 01/08/2027", unless it is the regular one; "There will be no Night Owl
  service during this time"; and an "Affected Routes:" caption over at least three quarters of the
  manifest's `lineIds`.

  **`serviceAreas`** lists the lines in each area an operator's notices name. Under a line such
  as "Friday December 25, 2026, Christmas Day", "HILL Service: No Service" then adds a severe part
  for that area's lines, and "(Lake Route 5 does not run on holidays)" adds Route 5. An unknown
  area or route, or another line that may be about service that day, leaves the notice unread.

  Any agency's notice may also stop part of its network in a sentence of its own: "Hill Transit
  will not be operating on the following days:" above a list of full dates, "Christmas Day
  (Friday, December 25, 2026): No local METRO service", or "Friday, December 25, 2026, ... and
  there is no service for route 90". The first two need the area in `serviceAreas`, and any
  service named beside it in `separateServices`. A route must be one line in `lineIds` or
  `serviceAreas`. List an area's routes by feed id, including those the map doesn't draw. Each day
  adds a severe part for those routes alone, the notice keeps its own rating, and another
  sentence about the same area or route that day leaves the day unread.

  A notice whose parts each start with a numeric day, such as "12/24 - Buses run
  as normal. 12/25 - Buses do not run.", also adds its closed day. Its title must
  name exactly the same days, as in "Dec. 24 & 25", "12/24-25, 2026" or "New
  Year's Eve & Day", and they must be within 45 days of the notice's update.
  With numbers alone, one of the days must be above 12 to show which number is
  the month. The closed day's own part may only say that nothing runs and that
  offices close. Another part that may also lose service, other than on named
  routes, leaves `closedDaysRead` unset.

  A day with no service joined to an early end, as in "Services end at 7 p.m.
  on Christmas Eve (December 24), with no service on Christmas Day (December
  25).", is read as a sentence of its own. The early end must be the whole
  service's: the agency by name, or all services, routes or buses. After a
  route, stop, day type or place, the sentence stays whole.

  "Fictional Transit will close early at 6:30 PM on Christmas Eve, 12/24, and be closed on
  Christmas Day, 12/25." is read as two sentences the same way. When the notice names the agency
  with a place, as in "The FT System and the Transit Station", list that whole wording in
  **`closureNames`**.

  Under a line such as "Note the following holiday service schedule
  exceptions:", each row such as "- Friday, December 25th | No Service" is read
  as a sentence, with or without its dash. Fares described above the list don't stop it, unless they name
  a listed day or say what runs.

  A closed day joined to another sentence, as in "Routes will stop at 3 p.m. on
  December 24 and we will be closed on Christmas Day.", is read on its own when
  `we` or the agency by name is closed. Conditional wording before it, such as
  "if it snows", leaves the sentence whole. So does an office, lobby, sales
  counter or other place before "and we", as "we" may then mean that place.

  "Fictional Transit will be closed on December 25, and no services will operate." says one thing
  twice, and both halves must read. After "Our offices", the second half closes the day.

  A line with only a weekday and its date, such as "Friday, 12/25/26", dates the
  undated lines under it, up to a blank line or a line with a date of its own.
  The weekday must fit the date, and must show which number is the month.

  A notice laid out as two or more parts, each under a bare date such as "December 25", gives each
  part its date. A part that says "Offices are closed and there is no service", or "No FT Service"
  by the agency's name, closes that day. "Office Closed - Federal Holiday" closes none, and "No …
  Service" for one of the `separateServices` is passed over.

  These say nothing about whether service runs on a closed day:

  - A sentence that closes only the agency's own offices. "Fictional and its
    offices will be closed" still closes the service, and routes, stations or
    another agency beside the offices still leave the day unread.
    "All offices closed." needs no day of its own.
  - A line such as "Christmas Eve and Christmas Day Schedule", a page's "Global - All Routes - 1
    Alert" title, and a caption such as "12/24/2026 6:00am through 12/26/2026 5:59am" whose span
    includes the closed day.
  - Hours for each route under "The full service schedule is as follows:", or a
    list of each bus's last stop, after a sentence about another day.
  - A "Routes Affected:" caption that lists at least three quarters of the
    manifest's `lineIds`.

  When a notice gives its own "Effective Date: 12/15/26", a holiday it names
  without a date is the first one after that day, even once the holiday passes.

  "Fictional Transit will suspend all bus service, including the Harbor Shuttle, on Thanksgiving
  Day (November 26) and Christmas Day (December 25)" closes each day it lists. Every holiday needs
  its own date, and wording that bounds or excepts part of it leaves the sentence unread. In a
  city's notice, a sentence about garbage collection and the transfer station's days and hours
  after it say nothing about buses.

  A season's schedule may give each day a row, such as "Dec. 25 no service" or
  "Christmas Day (Friday, December 25) : No Service". A line that opens it must
  name the agency, so a neighbour's schedule on a shared board adds nothing. List
  the operator's other names for the whole service in **`closureNames`**, such as
  "Smithers and District Transit System". Add `the shuttle` only where every route is that
  shuttle. These names are also passed over in a title, so "Shuttle Closure" reads as "Closure",
  and `wholeServiceStopTimezone` reads them as the agency's own.
  A January date with the year just ended
  is read by its weekday. "No fixed-route service" closes the network even when
  the next sentence keeps ADA paratransit running. When a feed's period covers
  only the first of several closed days in a row, the next days are still added.

  "FT and city offices will be closed on December 25" closes only offices, as do shared facilities,
  lobbies, departments, customer service and ticket counters. It counts as a closure when the notice
  may also say that service stops on a day that can't be read. "FT and its offices", "FT service and
  offices" and wording that could mean either, such as "FT and offices" or "FT and customer service",
  close the network.

  "There will be no bus service" takes the day of the sentence before it when that sentence closes
  offices or the agency on exactly stated days, as in "Our offices will be closed on December 25.
  There will be no bus service." It takes none from another line, a range, or a sentence about
  service running, part of the service or an early end. A loss with its own time or place takes none.

  Numeric days read like named ones, as in "No bus service on 12/25". A United States agency's are
  month first. Elsewhere a number above 12 in the notice must show the order, and a day that could be
  either, such as "1/2", stays unread. So does a pair of the agency's own `lineIds` with nothing to
  show that it is a day. The nearest year is taken, so "1/1" posted in December is next January.
  "No trips after 8PM on 12/24" closes no day and says nothing of the next one, and a line that only
  names holidays, as "Labor Day Holiday Closure", is passed over. The agency's name may stand before
  "bus service", as in "There is no FT bus service on Monday, February 15".

  "All service will be suspended December 24 and December 25" and "All buses
  are suspended Christmas Day" close each listed day. An exception, a time or a
  range leaves the sentence unread.

  So do "FT will suspend fixed-route bus and FT Lift paratransit service on Thursday, November 26,
  2026", "We are suspending service on" and "Service will be suspended on", with or without a press
  release's place, a holiday as the reason or the day put first. Paratransit alone, a route, stop or
  time of day, "may suspend", "from" and "until further notice" leave the notice's rating alone.

  "Service will not be provided on November 26" reads the same way, as do "offered", "available" and
  "operated" and "No service will be provided on". "Regular service" stays unread there, and so does
  any such sentence beside another schedule without a day, such as "A Sunday schedule will operate",
  since buses may run.

  A holiday the calendar fixes by rule needs no date, as in "No service on Thanksgiving Day". It is
  the first within 45 days of the notice being published or updated, or else the nearest one.
  Thanksgiving needs the manifest's country. "Thanksgiving weekend", an hour or a route leaves the
  sentence unread.

  After a closure that was read, "Regular service resumes the day after Thanksgiving", "the following
  day" or "the next business day" casts no doubt on it and never moves its end. The holiday must be
  one of the closed days. A route, limited service or "may resume" still leaves the notice in doubt.
  A later date does the same, with or without its hour, as in "Service resumes December 28 at 5 a.m."
  The days before it aren't stated closed, so they rate normal.

  "Closed December 25", "CLOSED: December 25" and "Closed on Christmas Day" name nobody. They close
  the agency only when its title is a holiday or service label or the agency's name, every other
  sentence is a greeting, a resumption or another such closure, and the feed selects no route or
  stop. Any other word, such as a street or a place, leaves the notice unread. "Closed 12/25" reads
  the same, month first in the US. It stays unread where both numbers are also the agency's lines, or
  where the day could come first.

  A day may head its own suspension, as in "Monday, January 18th - FT service will
  be suspended in honor of Martin Luther King Jr.'s birthday". The weekday must
  match the date, and only a holiday may follow as the reason. A title naming
  just a holiday and the stop, as in "MLK Day: Service suspended", casts no doubt
  when that holiday is one of the days the text closes.

  An office, lobby or customer service that closes beside a day that was read is no loss of service,
  with or without the date. One that closes alone keeps the notice's rating.

  A whole-network closure that was read is severe on its day in every agency, whatever the manifest's
  rules say. On every other day the notice is rated on what it still loses that day without the
  sentences that closed days, however long the page keeps it. So "Routes 119 and 181 will not
  operate on December 24. No service December 25." is severe for the routes on December 24, and for
  the network on December 25. A loss with no date of its own, "until further notice", weather or a
  strike keeps the notice's rating on every day, and so does any closed day left in doubt. A shorter
  or reduced service rates `degraded` until its last day has passed, and a dated loss rates at least
  that on its own day. Riders still see the whole
  notice.

  A notice that the rules rate as a delay reads as information too, once its closed days are read
  and every other day it names has passed. It stays a delay while a change is still ahead or under
  way, or while wording without a day may still apply, such as "Buses follow a holiday schedule".
  A detour, or an effect the feed gives for a loss, always keeps its rating.

  A notice whose every stated closed day was read carries
  `sourceFields.closedDaysRead: true`. A rule that matches that field wins on the other days. It is
  only needed for a notice whose other loss has no date that reads.
  Match the notice's wording in the same rule to rate it `delay` and `degraded`. If the
  wording changes so that a day can't be read, the rule stops matching and the
  notice is a suspension again. Exclude any second loss in the rule's pattern.

  An agency without `datedSentencesTimezone` gets this reading of closed days by default, in the
  manifest's `timezone`. The notice is never split there. When its closed days are certain and
  inside the feed's period, and it states no other loss, it reads as information on its other days,
  or as a delay when it also describes reduced or shorter service. Otherwise it keeps its rating.
  An early finish must give its day, or a time right after a sentence that does, as in "FT will be
  ending service early on December 24. All services will be done by 6 pm." Service ending with no
  day or hour, and any sign of weather, a strike or an emergency, keep the notice's rating.
  The first closed day keeps the notice's title, so a push already sent that day isn't repeated. When
  the notice also dates another loss, which may have pushed under that title, the day takes its own.
  A notice under another operator's name closes nothing. Its closed days come before a date that
  `titleDateTimezone` or `noServiceDateTimezone` reads.

  Every agency also gets a guard on its network-wide, line, route and trip notices, whether or not
  their closed days were read. Stop and segment closures never get it. One that would rate severe
  now reads as a delay while every loss it states is tied to exact days
  and every day it names is still ahead in the agency's zone. It rates as before from the first
  of those days on, so a notice of several days pushes no more often. A loss without a day, a
  weekday or holiday without a date, "today", "until", "from" without an end, a condition, a day
  tied to something else ("due to the parade on December 28"), and any sign of weather, a strike or
  an emergency all leave the rating alone, as does an impact period from the feed. So does a rule
  that would rate the rest of the notice severe, such as one for any wording it doesn't know, and
  `minimumSeverity: "severe"`. A range that includes today counts as today. A bare
  "No service" line takes the day alone on the line above it, and "on these three days" takes the
  days the sentence before it lists when their number matches. A departure time listed without a day
  counts as a trip lost now. No manifest rule is needed for such a notice before its days.

- **`statedClosures`** for full-day closures of the whole agency that the
  operator states, with a definite date or named holiday, on a page production
  can't read or in wording the reader can't parse. Each entry has a `date` (`YYYY-MM-DD`), the operator's exact
  `text` and the page's `url`. Core titles it with the date in the rider's language and leaves
  `text` as published. It shows as upcoming, then as a severe closure on
  its local day, even when every source fails or the agency has none, in which case
  the app still says live alerts are unavailable. Boards drop that service day's
  timetable calls, but never one with a live estimate. It only adds to the alerts: the
  page still counts as unread, so alerts stay marked as possibly out of date.
  When a source reports the same closure, that alert is shown instead. Each
  date pushes once on its day. After the last of consecutive dates, one
  all-clear is sent by the clock, even while every source fails, once nothing
  else severe reaches the rider. If the sources are unread, it says delays may
  remain. Never use it for a short day, part of the service, or a guess, and
  check the dates against the timetable. When the operator says some routes don't
  run that day and the rest do, list their static route ids in `routeIds`: the
  closure then reaches those routes alone. Keep each date for two weeks after it
  passes, as removing it sooner can lose the all-clear of a rider whose commute
  window opens later. `agency:check` rejects malformed or repeated dates and
  warns two weeks after the last.

- **`preserveFeedPeriods: true`** beside `titleDateTimezone` when the machine
  feed's periods are verified impact windows, so date-only web captions can't
  widen them.
- **`reconcileUntimedNotices: true`** merges an untimed web notice into one
  timed incident when headline, route and station scope, and opening paragraph
  agree. The timed record keeps its identity and periods; the web copy adds its
  description and links. Ambiguous matches stay separate.
- **`reconcilePublishedRestorations`** for boards that post separate
  restoration notices. Use it only when title stems, route scope, impact
  windows, and an explicit resolved cause establish the link. Core requires a
  strictly later publication and keeps ambiguous cancellations. A merged notice
  whose copies state more than its shown text stays open.

HTML text recovery drops tags, scripts, and stylesheets.

## Proxy-backed alert sources

Use the alert-feed daemon (`services/alert-feed-daemon/`) when the runtime can't
reach an upstream because a WAF blocks its egress, or when a large GHD board
exceeds the Worker's compute budget. The daemon polls outside Workers and serves
a cached feed; Workers still decode and interpret it.

| Upstream         | Daemon parser                        | Served at      | Manifest source                         |
| ---------------- | ------------------------------------ | -------------- | --------------------------------------- |
| GHD HTML board   | `ghd-news-service-advisories`        | `/<id>.pb`     | `type: "gtfs-rt"`, `format: "protobuf"` |
| Official GTFS-RT | `gtfs-rt-protobuf` or `gtfs-rt-json` | original bytes | `type: "gtfs-rt"` with matching format  |
| RSS/Atom         | `rss`                                | `/<id>.xml`    | `type: "rss"`                           |

Most other parsers on this page have daemon twins under the same name; each
section above says so. Relays preserve the original bytes or XML, so route metadata and expiry stay
Core-owned. See the [daemon README](../../services/alert-feed-daemon/README.md#blocked-official-gtfs-rt-feeds)
for upstream credentials, endpoint formats, and `/status`.

A Workers source declares the proxy origin secret and token auth, and is active
only when its runtime is selected and the base URL secret exists:

```json
{
  "type": "gtfs-rt",
  "url": "https://alerts.example.com/drt.pb",
  "format": "protobuf",
  "runtimes": ["cloudflare"],
  "baseUrlSecretName": "FEED_ALERT_PROXY_BASE_URL",
  "auth": { "type": "header", "headerName": "x-feed-token", "secretName": "FEED_ALERT_PROXY_TOKEN" }
}
```

The daemon and manifest share the feed ID: `id: "drt"` is served as `/drt.pb`.
`FEED_ALERT_PROXY_BASE_URL` is the tunnel origin. `FEED_ALERT_PROXY_TOKEN` holds
the same value in the daemon environment and the Worker secret store.

Compose mounts `services/alert-feed-daemon/feeds.json` at startup. Adding a
supported board means editing that file and restarting the daemon, with no Rust
change or image rebuild. Today Workers use it for GRT,
DRT, and Milton (large boards kept off Workers), and OC Transpo (its gateway rejects
some Workers requests). Their direct sources stay active on self-hosted runtimes.

```json
{
  "id": "agency",
  "enabled": true,
  "parser": "ghd-news-service-advisories",
  "upstreamUrl": "https://www.example.ca/Modules/News/en/serviceadvisories",
  "routeParser": "standard",
  "timeZone": "America/Toronto",
  "maxAgeMinutes": 10080
}
```

`routeParser` is `standard` or the YRT-specific `yrt`. `timeZone` is IANA.
`maxAgeMinutes` runs from 0 to 4,294,967,295. Feed IDs use lowercase letters,
digits, and hyphens. RSS entries use `parser: "rss"` and omit the GHD-only
fields. Timing fields inherit global defaults and can be overridden per feed;
see the [proxy deployment guide](../deployment/deployment-guide.html#proxy).

Provision the daemon and Worker secrets before deploying a manifest that needs
them. Without `FEED_ALERT_PROXY_BASE_URL`, Cloudflare-only proxy sources are
inactive: DRT, Milton, and OC Transpo have no alerts on Workers, and GRT
stays stale because its required board is missing. An unreachable daemon or a
rejected token fails the source as stale. Core never falls back to parsing the
HTML on Workers.

## Verify a source before you wire it

A parser name that looks right is not evidence. Fetch the page, run the
registered decoder on the bytes, and read the count before writing the manifest.
The `web` runtime path is `alertFeedAdapters.web(...)` in
`src/infrastructure/realtime/alertFeedAdapters.ts`, and the decoder it wraps
imports directly. Bun resolves the `~` alias, so run this from the repo root:

```ts
// scratch/check-alert-source.ts: throwaway, delete it once you've read the count
import { readFileSync } from "node:fs";
import { decodeGhdNewsServiceAdvisories } from "~/infrastructure/realtime/ghdNewsServiceAdvisoriesParser";

const html = readFileSync("scratch/service-alerts.html", "utf8");
const feed = await decodeGhdNewsServiceAdvisories({
  html,
  timeZone: "America/Toronto",
  maxAgeMinutes: 10_080,
});
console.log(
  feed.alerts.length,
  feed.alerts.map((alert) => alert.title),
);
```

```sh
curl -sSL "https://www.example.ca/service-alerts" -o scratch/service-alerts.html
bun scratch/check-alert-source.ts
```

The same check works for `decodeRssAlertFeed(xml, { maxAgeMinutes })` and
`decodeGenericJsonAlertFeed(payload, now, { timestampMode, timeZone })`.

- **A non-zero count** proves only that the template matches. Check that the
  `endsAt` values are current, too. Advisories that ended years ago are marked
  `expired` and filtered out, leaving an empty list under a fresh snapshot.
- **A zero count** is acceptable only when the capture contains the source's
  recognized empty-state marker, such as GHD's `No articles were found.`. Add a
  fixture that exercises it. Without a marker, treat zero as an unsupported
  integration and keep the source unavailable.

## Verify interpreted alerts and rendered cards

Registration, a non-zero count, parser parity, and an HTTP 200 don't prove the
alerts riders see are right. Before finishing an agency or changing a source,
capture the current feed and advisories page, run them through the real provider
snapshot, and inspect the alert list and map popovers at desktop and mobile
sizes. Compare each current advisory with its card:

- **Wording.** Titles and descriptions say what the advisory is. A generic
  upstream title like "Transit Alert" needs a meaningful fallback. Schedule
  menus, navigation labels, and unrelated paragraphs are not advisory text. When
  the notice is a set of linked detour maps, keep those links and drop links to
  regular schedules.
- **Scope.** A stop-only closure never shows "Systemwide" or suspends a route.
  A route-wide notice never invents a station span from the schematic's end
  stations. Check unmapped stops, off-schematic routes, and multi-route alerts.
- **Duplicates.** A text record and a machine-effect record for one incident
  don't produce an empty duplicate card. Compare periods and full
  route/stop/trip selectors, including incidents split across records. Fold only
  on identity or an unambiguous full-scope match; keep overlapping incidents
  separate with their effects.
- **Periods.** Explicit periods match current operator information. A poll time
  is not a publication date. Keep uncertain prose dates without inventing an
  expiry, and check that old notices don't come back as current.
- **Failure.** A failed or unrecognized source makes the snapshot stale or
  unavailable. It can't show all-clear while another channel has current notices.

Record the check time, upstream incident IDs or headings, what rendered, and any
gaps. Add offline regressions at the responsible public seam for each new feed
shape, extraction rule, or presentation bug, using fictional configuration and
shared TypeScript/Rust fixtures when parsing changes. Fix generic Core gaps in
the agency change.

### Dated attribute advisories

The `attribute-advisories` JSON parser accepts a `data` array whose items have
`id` and `attributes` containing `title`, `description`, `startDate`, and
`endDate`. Dates use `DD-MM-YYYY`; declare
`timestampMode: "agency-local-wall-clock"` to interpret them in the agency's
timezone. End dates include that day. `meta.pagination.total` must be present;
a truncated page remains visible as stale. Missing fields and invalid periods
fail the source instead of declaring an all-clear. The parser preserves unknown
scope rather than extracting a route number from arbitrary prose.

GTFS-RT alert sources may declare `ignoredStopIds` for a documented route-wide
marker such as `all`. The marker is removed from stop scope while any published
route, trip, or other stop selectors remain. `networkRouteIds` lists made-up route
IDs that stand for the whole system, such as `SYS`, so a notice naming one reaches
every rider. `idNamespace` applies the static
feed's namespace to JSON and protobuf alert identities equally.

A feed that numbers stops its own way declares `stopIdMap`, from every stop ID it publishes to
the timetable's. List them all, because the same number can be another stop in the timetable.
A stop left out widens the notice to its route, or to every rider when it has none. That last
kind carries `sourceFields.unlistedStop`: rate it `degraded` in a manifest rule, or a closed stop
reads as a network-wide suspension. Don't use `ignoredStopIds` for real stops.

## TransLoc messages

The `transloc-messages` JSON parser reads Ride Systems `GetTwitterJSON` arrays.
It preserves each message's ID, text, and explicit-offset `created_at` and
`end_date` periods. The vendor date format is `ddd MMM DD HH:mm[:ss] ZZ YYYY`, accepting offsets with or without a colon.
Missing or unreadable content fails the source. An empty array from an active
operator announcements board is a complete read with no posted notices. Verify
that the rider app enables and polls this board before declaring it; an unused
endpoint does not establish alert coverage.

## Disruption details tables

The `disruption-details-table` web parser reads a single-column table headed
`Disruption Details`. Only the exact sentence "There are no active transit
disruptions." clears an otherwise empty board. Missing boards, conflicting
empty markers, incomplete rows and unreadable dates fail the source.

Rows retain their labelled `Start Date` and `End Date` in the agency timezone.
`Unknown end time` leaves a notice open while published. Explicit `Stops affected
are …` lists remain stop-scoped; declared `routeNames` match the row's leading
route label. Cancellation severity belongs in manifest interpretation rules.
The daemon uses the same parser name and requires `timeZone`.

## Stop closure tables

The `stop-closure-table` web parser requires the five-column header `Route`,
`Closed Stop`, `Alternate Stop`, `Start Date`, `End Date`. It keeps replacement
stop instructions in the description and targets only the closed stop. Published
stop codes are retained separately from their readable names. Core joins a code
only when pinned static identities resolve it to one canonical platform; unknown
or ambiguous codes keep their readable names. Declare `routeNames` to
join the published route labels.

Dates use the agency timezone, with a dated end including that service day.
`Until further notice` and `Permanent Closure` leave the notice open while
published. Missing tables, empty boards without a verified clear marker,
incomplete rows, and unreadable dates fail instead of reporting all-clear.
The daemon uses the same parser name and requires `timeZone`.

### Legacy folded HTTP headers

A web source may opt into `allowLegacyResponseHeaders: true` when a live
capture proves its server sends obsolete folded response headers. Self-hosted
Core uses a direct Node/Bun HTTP transport with compatibility parsing; TLS
certificate verification stays enabled. The usual bounded-body reads, aborts,
timeouts, and source-failure policy still apply. Configure the final upstream
URL because this transport does not follow redirects.

For local Miniflare development, declare `devProxyPrefix` too. The existing
Vite feed transport applies the same explicit compatibility policy on the
residential machine. This development transport is separate from the alert-feed
daemon. Only route an agency through the daemon when Cloudflare access is blocked.
In that case, restrict the daemon source to `runtimes: ["cloudflare"]` and the
direct source to `runtimes: ["self-hosted"]`. Otherwise the direct source serves
both runtimes. Every parser still needs its Rust equivalent.

### Embedded posts and linked notices

`heading-service-notices` also reads Feed Them Social post cards and a
Service Bulletins section of warning cards. Non-service social posts do not
become advisories. Yearless closure dates take the occurrence nearest the
notice's update or posting date. A social post that states several days without
service or with an early end gets one active period for each, so served days
between them stay clear. Stop closure
sentences preserve street abbreviations and exclude replacement stops.
Direction-suffixed route tokens match aliases declared in `routeNames`.

A board with `data-alerts-type` cards links same-origin detail pages. The detail
page's `body-blocks`, `affected-lines`, and `date-published` fields preserve copy,
route chips, closed-stop IDs and labelled French service dates. General notices
can omit the route list. A yearless date in these pages, or in a municipal
article, belongs to the next year when its month is over half a year behind the
posting's. An end without a clock includes its day, and an unreadable date
leaves that end of the period open. The crawl shares the ten-page ceiling and stale-on-
incomplete behavior of other web sources. Set `cloudflareMaxCrawlPages` when
the complete verified board needs more than the default three pages. Both the
index contract and detail fixtures run against TypeScript and Rust.

## Bucketed and JSON:API transit notices

The JSON parser `bucketed-transit-alerts` reads `cancelled_stops`,
`cancelled_trips`, `significant_delays`, and `other`. All four arrays must be
present. It preserves entity route/stop pairs, trip identities and individual
periods. Same-date periods whose end clock precedes the start clock end on the
next calendar day. Declare `timestampMode: "agency-local-wall-clock"` for local
periods without offsets.

`jsonapi-transit-notices` resolves Drupal `parcours.routes` and
`parcours.arrets` relationships. Include the nested `arrets_non_desservis` and
`arrets_suggeres` resources. Closed stops stay paired with their published route
and direction; suggested replacements remain rider guidance. Paragraph
instructions and notice bodies are retained. Missing relationships fail the
read, while pagination or a count mismatch marks it partial. The source URL may
substitute `{now}` with the encoded receipt instant for publication filters.
A stop-code source needs a seeded scope identity artifact; declaring its static
`sourceAgencyIds` makes the seeder publish that artifact.

## Zenbus publicapp messages

`type: "zenbus-messages"` decodes the publicapp `poll/msg` protobuf board.
The operator's enabled message poll can return an empty body. That verified
empty shape is accepted; unknown nonempty documents and incomplete messages
fail the read. Deleted messages are excluded. Source line selectors remain
route scope, and explicit numbered stop references remain stop scope, joined
through the seed-generated `stopCodeMap`.

Communication and impact windows stay separate. Calendar dates in `YYYYMMDD`
form resolve in the agency's time zone, and an end date lasts through that day;
epoch-millisecond fields remain exact.
The Rust daemon supports the same parser, with `timeZone` and optional
`stopCodeMap`, and shares the synthetic message contract.

The `heading-service-notices` adapter also follows municipal news templates
with `d-flex-comm` or `news-list__item` cards. It follows lazy monthly archives and reads candidate articles before
classifying transit content. A missing article or truncated crawl is stale.
Web and RSS sources may set `requestTimeoutMs` from 1 to 10,000 for an
accessible but slow publisher; the default remains two seconds per request. Rouyn-Noranda and
Saint-Hyacinthe use direct web sources, verified from deployed Cloudflare.
Explicit leading reopening updates supersede the archived incident prose.
Unresolved notices have no invented publication-age expiry. The daemon bounds
archive traversal at 512 pages with four concurrent reads; a truncated read
stays stale. Zenbus wall-message impact windows also keep their published bounds.

The `normalized-alert-feed` JSON parser validates the daemon's complete Core
feed document. It preserves route and stop targets, communication and impact
periods, source fields, and partial-read state. It does not reinterpret the
normalized document as a vendor alert array. Relay Warning headers still make
the snapshot stale, and a conditional successful read refreshes observation
time without changing the operator's periods.

## Hubup service alerts and featured update cards

The `hubup-service-alerts` JSON parser reads the enabled publicapp service-alert
board. It retains published French copy, active `periods`, and real route/stop/trip target
pairs. Each impact period remains distinct. Unknown or incomplete records fail
the read, while a verified empty array is complete. Offset-free periods need
`timestampMode: "agency-local-wall-clock"` and the agency timezone. The daemon
has the same parser and shares the vendor JSON contract fixtures.

`heading-service-notices` also follows active `featured-update-card` CMS
teasers. Completed cards with an `Ended:` caption prove only those cards have
ended; ordinary advisories elsewhere on the page remain in the snapshot.
Active cards require a same-origin detail read. Full update pages retain their
labelled start/end dates, prose and declared route/stop names. A missing or
unreadable detail makes the crawl incomplete, rather than returning an all-clear.

## Simplify Transit rider alerts

The `simplify-transit-alerts` JSON parser reads the public notice list behind a
Simplify Transit rider alerts page, `/public/alerts/<agency key>`. It takes the
English header and body, falling back to the first readable language, and keeps
route, stop and trip targets and the severity level. Each active period is its
own alert. The numeric `effect` becomes its GTFS-RT name, `STOP_MOVED` for a stop
closure, which the shared numeric table leaves unnamed. A missing or unrecognised
value becomes `UNKNOWN_EFFECT`, so a notice never reads as normal service.
Closures usually name stops and no route, so they attach by stop. A notice with
no entities, or with any entity naming no route, stop or trip such as an
agency-only selector, covers the whole operator, so no sibling entity narrows
it. The endpoint lists the public notices, so a verified empty array is a quiet board. A notice
without a readable header, or with a reversed, fractional, negative or
past-year-9999 period, or any integer field outside the exact integer range of a
JavaScript number, fails the read, as does a struct written as an array. Ids and
text trim JavaScript whitespace, including a byte order mark. The daemon has the
same parser, selectable as `simplify-transit-alerts`, and shares the vendor JSON
contract fixtures.

## Bare alert lists

The `gtfs-alert-list` JSON parser reads a bare array of alerts that borrow
GTFS-RT's camelCase names but not its JSON mapping: `headerText` and
`descriptionText` are plain strings, and `activePeriods`, or a single `activePeriod`,
holds ISO times ending in `Z` or whole epoch seconds. The array may also arrive as
`data` beside `status: "success"`; any other object fails. Use `gtfs-rt` with
`format: "json"` when the document has a feed header. It keeps each `informedEntities` route and stop pair. A route selector beside
stops keeps the notice route-wide, and a selector naming neither covers the
operator. Trip selectors are not read. Each period is its own alert, and an
unrecognised effect becomes `UNKNOWN_EFFECT`.

`NO_SERVICE` on a record naming no route or stop also becomes `UNKNOWN_EFFECT`, so
a stop closure whose editor forgot the stop never shuts the whole network. Such
records have the category `gtfs-alert-list-unrouted`. Add a rule on it above any
that raises wording such as `suspended`, and above that one a severe rule with
[`wholeServiceStopTimezone`](#interpretation) for real shutdowns. Records naming
routes but no stop have the category `gtfs-alert-list-routes`, so a rule can rate
wording that only closes a stop below a route suspension.

A record without text is skipped, and a period that can't be read or ends before
it starts is left open so the notice applies now. Both mark the read partial, as
does an empty list, because nothing in the format tells a quiet board from a
broken export. A list with no readable alert fails. Records with a `deletedAt`
time are withdrawn. Other fields never reach the snapshot, because such lists can
name the staff who wrote a notice. The daemon has the same parser and forwards
the original document, staff fields included, so read a public source directly
where you can.

On a list that several of our agencies share, `routeIdPattern` holds this one's route IDs, such as
`^8\d\d$` for LA Metro's trains. A notice naming only other routes is left out, and other routes
are dropped from the rest. A selector without a route stays. Use a pattern wide enough for a route
the operator may add, because a route it misses is never shown.

## Flagged service alerts

The `flagged-service-alerts` JSON parser reads a `resultSet` whose `alert` list names routes
(`route`) and stops (`location`) apart, each with a `no_service_flag`. `begin` and `end` are
epoch milliseconds, and `desc` is the text.

- A flagged route is `NO_SERVICE` on that route alone. Any other listed route keeps the notice
  without that effect.
- A flagged stop is `NO_SERVICE` at that stop alone. Publishers don't flag every closed stop, so
  the wording still rates the others.
- A flagged stop keeps that part whatever else the notice says, even beside a flagged route. The
  parts share one incident, so a rider reached by several gets one push.
- Listed stops bound a notice only when its wording is about stops, stations or platforms.
  Wording such as `suspended`, `shuttle` or `no train service` keeps it on its routes.
- A notice about an elevator or escalator is `ACCESSIBILITY_ISSUE`, unless its wording also loses
  service or it flags a route or stop.
- `system_wide_flag` covers the whole agency.

The category says what the notice named: `flagged-service-alerts-` and then `routes`, `stops`,
`unlisted-stops`, `equipment`, `system` or `unrouted`. `unlisted-stops` is a stop notice that
lists only its route. Rate it below a route suspension, since Core can't tell which stop it is.
`unrouted` names nothing, so rate it as [bare alert lists](#bare-alert-lists) do, or wording such
as `suspended` reads as the whole network shut.

A record without text is skipped. A selector without an ID is dropped, and a period that can't be
read is left open. Each marks the read partial, as does an empty list. An answer without the list,
or with no readable record, fails.

## Equipment outages

The `equipment-outages` JSON parser reads an operator's list of elevators and escalators.
`equipmentList` names the field that holds each fact, as a name or a dotted path:

- `items`: the list, when it isn't the whole response.
- `id`, `location`: the unit, and which one it is at the station.
- `type`: `ELEVATOR` or `EL`, `ESCALATOR` or `ES`. Leave it out when every unit is an elevator.
- `outWhen`: true on a unit out of service, for a list that also holds the working ones.
- `plannedWhen`: true or `Y` on an outage still to come, which is left out until its flag changes.
- `station`, `stationName`: the station's code or list of stop IDs, and its name.
  `stationIdPrefix` turns a code into our station ID, and `stationIds` gives the ID where that
  doesn't, such as a station with a code for each level.
- `stationLines`: the station's lines, for a list whose station names repeat. `125 St` becomes
  `125 St (4/5/6)`, both for riders and as a key in `stationIds`.
- `details`: what the outage cuts off and any way round, such as another elevator or a shuttle.
- `reason`, `since`, `returns`: the cause, the start, and the estimated return. Times are local, as
  `2026-12-24T09:00:00` or `12/24/2026 09:00:00 AM`, so set
  `timestampMode: "agency-local-wall-clock"`. An estimate shows as words and ends nothing.
- `share`: for a list two agencies split. `{ "prefix": "90", "keep": "matching" }` shows the units
  with a stop ID starting `90`, and `keep: "others"` shows the rest, including units without a stop.
  `prefix` can also be a list.

```json
{
  "type": "json",
  "parser": "equipment-outages",
  "url": "https://example.com/api/elevators",
  "coverage": "partial",
  "partialOnFailure": true,
  "pollIntervalSeconds": 900,
  "equipmentList": {
    "id": "id",
    "outWhen": "is_out",
    "station": "stops",
    "stationName": "station",
    "location": "name",
    "details": "message"
  }
}
```

For an operator that names every elevator out of service in one sentence, give `items` and
`sentence`, the path to its text:

```json
"equipmentList": { "items": "root.bsa", "sentence": "description.#cdata-section" }
```

It reads `There are 2 elevators out of service at this time: ELM: Street; OAK: Platform`, where each
four-character code is a station ID. If the count and the units don't match, or a unit has no code,
the operator's whole sentence shows as one notice without a station. Only a sentence that says all
elevators are in service, or that none are out, is an all-clear. Any other wording fails the read.

For a response keyed by station code, each with a list of elevators and one of escalators, name
those lists and the unit's fields:

```json
"equipmentList": {
  "elevators": "elevators",
  "escalators": "escalators",
  "id": "unitId",
  "location": "location",
  "status": "status",
  "working": "working",
  "stationIds": { "JAM": "102" }
}
```

`working` is the only status of a unit in service, in any case, so `investigating` counts as out. A
unit without a status marks the read partial. `stationIds`, `stationIdPrefix` and `share` work as above,
on the station code. Map every station, even one without an elevator today: an unmapped code shows as
the code itself. LIRR and Metro-North share one such list, which the MTA's own elevator status page
reads. The MTA doesn't document it, so it can change without notice.

Set `retriesRefusals: true` on a JSON source whose publisher answers some valid requests with HTTP 400. A refused read is then tried up to three times, on Workers too. After three refusals in a row
that Worker instance waits a minute, rather than the poll interval. BART's `cmd=elev` needs it: it rejected about half of the requests made with a
valid key. That command lists elevators only, so BART's escalators show only from its notices.

Set `sharedLastGood: true` on an outage list whose publisher refuses some data centres or refuses at
random. The Workers edge cache is local to one data centre, so one that was only ever refused has no
list to keep. The last complete list is then also kept in D1, in the row store
[station reads](realtime-feeds.md) use, and any failed read shows the newest copy for up to a day.
It is written when the list changes and every six hours, never per poll. Each instance rereads the
stored copy at most hourly while its list stays the same, in case another one stored a different list.

An operator's own notice that an elevator or escalator is out of service at a station joins the
list's outage there, if each has exactly one. The card keeps both wordings.

An outage is always a normal-severity accessibility notice at its station. Its type and station come
from the list, never from its wording, and interpretation rules don't apply. A station missing from
the station index shows by name only, because a drawn station can share that name. If one does, it
logs a warning, since the list's code may need a `stationIds` entry. An escalator never marks a station as having an
elevator out.

`coverage: "partial"` and `partialOnFailure` are required, but the list never makes an agency partial
while it reads: an agency whose other sources read in full stays live and keeps its all-clears. When
none of the other sources load, the list doesn't stand in for them. Only rider reads request the list, never
push evaluation. An empty list, one without readable units, or any failed read keeps the last good
list for up to a day, marked as possibly out of date. Only a list with `outWhen` or `sentence` can say
that nothing is out. A bad record is skipped and marks the read partial. While a read fails, each snapshot refresh
asks again, so the poll interval bounds requests only while the list reads.

## TripShot rider notices

The `tripshot-rider-notices` JSON parser reads `/u/riderNotices` on a tenant's
TripShot host, the list behind the service message banner in the operator's
public rider app. The first line of each message is the title and the rest is
the body. Notices carry no route, period or effect and set `stopScoped: false`,
so declare interpretation rules. A verified empty list is a quiet board. A
missing list, or a notice without an ID or readable message, fails the read.
The daemon has the same parser.

TripShot's GTFS-RT alert endpoints don't carry these messages. In particular,
`/v1/gtfs/realtime/alert?regionId=…` answers with trip updates and vehicle
positions, so it decodes as an alert feed that is always empty. Open the rider
app before wiring a TripShot alert source.

## BusTime service bulletins

The `bustime-service-bulletins` JSON parser reads the bare array of `sb` records that a Clever
Devices rider site serves for `getservicebulletins`. A bulletin scopes to the routes in `srvc`;
one listing none, or an entry without a route, is network-wide. The efct `Detour` reads as a
detour. No period is stated, so a bulletin applies while listed, and a route-less one that says
the whole agency won't run on a later day needs `datedSentencesTimezone` or a stated closure.
A row that can't be read leaves the read partial. A bulletin is identified by its name alone, so an
edit keeps the same incident; a name listed twice also takes its routes. The daemon has the same
parser.

## Scored service alerts

The `scored-service-alerts` JSON parser reads the Chicago Transit Authority's keyless alerts API.
Set `timestampMode: "agency-local-wall-clock"`, since its times carry no offset. An alert keeps its
impact wording as the `category` source field, and its score becomes one of the publisher's bands
in `severity`: `informational` (1 to 19), `planned`, `minor`, `significant` or `major` (80 to 99).
Declare rules on those two fields.

- Routes and stations become targets. A systemwide entry, or one that can't be read, is
  network-wide. An alert about an elevator or escalator keeps only its station.
- A bound with no clock covers its whole day, and an alert marked open-ended has no end.
- Error code 25 is a quiet board. Any other code fails, as does a board with no readable alert. A row,
  score or date that can't be read leaves the read partial.

The daemon has the same parser.

## BusTime text bulletins

The `bustime-text-bulletins` web parser is for a Clever Devices tracker that publishes bulletins
only on its text pages. Declare the `eta.jsp` URL and `routeStops`, one public stop per timetable
route ID; the route's code is that ID in capitals without spaces. A read takes each route's board,
then each listed bulletin's page, four requests at a time. Boards are reused for just under 15
minutes and bulletin pages for six hours. The assembled result is reused for as long as a board is,
so reads in between decode no page. A partial one is reused for two minutes.

A bulletin takes the routes its page names, or else the routes whose boards list it. `System-Wide`
is network-wide. A route whose board fails, or no longer names its stop, keeps its last good list and
leaves the read partial; more than half failing fails the source. A bulletin scoped to one stop
or direction may not show on the declared stop, so declare `coverage: "partial"`. The daemon has the
same parser and keeps no last good page.

Its notices push although the source is partial: each pushes to the routes it names, among those in
`routeStops`, and a system-wide one to every route.

## Peak Transit notices

The `peak-transit-notices` JSON parser reads two answers of the Peak rider API: the notifications
(`controller=Fcm_notifications&action=since&agency_id=<id>&topic=alerts&error=null&created=0`) and
the banner (`controller=Agency&action=bannerDetails&agencyID=<id>`). List each as its own source,
with the same query key as the realtime feed. The banner counts only while `bannerStatus` is 1.

Most notifications carry no display window. One without an end stays listed for 92 days after it was
posted, which is how far back the rider page asks.

## RTPredictions service alerts

The `rt-service-alerts` JSON parser reads the `rtservicealerts` list beside an
[RTPredictions](realtime-feeds.md#rtpredictions-boards) feed. Set
`timestampMode: "agency-local-wall-clock"`, since its times are local without a zone. The year 1900
means no date, and an end at midnight covers the day it names. `RouteId` and `StopId` give the
scope, where zero or blank names nothing. A row without a title or with an unreadable date leaves
the read partial, and a list with no readable row fails. The daemon has the same parser.

One list can serve several sister systems. Their notices carry no route or stop, so they read as
network-wide. The parser gives each unscoped notice the reason `unscoped`, so a rule can lower those
that name a sister system: match `sourceField: "reason"`, `sourceValue: "unscoped"` and text naming
it. Let any other unscoped notice keep its own rating.

## Service message lists

The `service-message-list` JSON parser reads a bare array of messages with
`created`, `active` and either `alert_body` or `ada_message`, as South Shore
Line's site caches for its status banner. `alert_heading` or `ada_heading` is
the title. Without one, a caption in capitals before the first colon is, as in
`WEEKEND/HOLIDAY SCHEDULE: SSL operates…`, or else the whole message. An
inactive message is left out. A row that can't be read leaves the read partial,
and a list with no readable row fails. Messages take the category `service` or
`accessibility`, apply from `created` with no end, and name trains and stations
only in prose, so declare interpretation rules and `coverage: "partial"`. The
daemon has the same parser.

## Downtowner announcements

The `downtowner-announcements` JSON parser reads the `routes_announcements.php` list
a Downtowner rider map shows. Rows carry a title and an optional message, but
no dates, routes or stops, so each notice applies to the whole network until it is
removed. Declare the source `coverage: "partial"`, since operators post most changes
on their own site.

## ETA SPOT announcements

The `etaspot-announcements` JSON parser reads
`https://<tenant>.etaspot.net/service.php?service=get_service_announcements`, the
list an ETA SPOT rider page shows. Use it only for a tenant without the vendor's
GTFS Realtime export: `alerts.pb` there carries the same announcements with their
routes. The first line of `text` is the title and the rest is the description.
`start` and `end` have no zone, so declare
`timestampMode: "agency-local-wall-clock"`. Routes are named only in prose, so
declare interpretation rules, and `datedSentencesTimezone` for a closed day
inside a longer period. A row that can't be read leaves the read partial, a list
with no readable row fails, and an empty list is quiet. The daemon has the same
parser.

## OpenTripPlanner alerts

The `opentripplanner-subway-alerts` and `opentripplanner-bus-alerts` JSON parsers
read an OpenTripPlanner GraphQL `alerts` query, posted with `method: "POST"` and a
`body` holding the `query`. Each is for an agency that covers one mode of a planner
carrying several. A row is dropped only when every entity positively names another
mode: a route, pattern, trip or route type of a known other mode, or a single stop
of one. A station's `vehicleMode` comes from all its bays and never drops a row. A
covered route covers its line and stops alone stay on those stops. Anything else,
such as an agency or an unknown entity or no entity, is network-wide.

The query must ask for `id`, `alertHeaderText`, `alertDescriptionText`,
`alertEffect`, `effectiveStartDate`, `effectiveEndDate` and `entities` with
`__typename` and, per type: `shortName` and `mode` on `Route`; `routeType` on
`RouteType`; `gtfsId`, `name`, `vehicleMode` and `locationType` on `Stop`;
`route { shortName mode }` on `Pattern`, `StopOnRoute` and `Trip`; and
`trip { route { shortName mode } }` on `StopOnTrip`. A field left out reads as
network-wide. Declare a `routeLineMap` where the planner's short names differ
from the static ones. A headline alone stands in for a missing description.
GraphQL errors fail the read, and a row that can't be read leaves it partial.
The daemon has the same parser.

## Incident messages and component notices

`everbridge-messages` reads timestamped incident arrays with `ebid`,
`messageid`, `Subject`, `SentMessage`, `TemplateName` and `sentdate2`. It retains
the latest update per incident, and the latest equipment status per facility
template when outages and restorations receive different incident IDs. The
publisher's `Closed` flag remains source evidence; it does not discard current
travel advice or establish recovery by itself. Published route tokens remain
route-scoped, and equipment template station codes remain stop-scoped.

`component-service-notices` reads accordion service notes from a CMS page model's
`:items` tree. Labels identify the affected facility; replacement stations in
body copy do not become affected stops. Missing or empty recognized accordions
fail the source. Recurring service instructions retain their published wording
without invented publication dates or one-time expiry windows.

`content-fragment-notices` reads a paginated CMS asset folder's `entities`,
fragment names and title/description elements. An incomplete page stays stale;
unpublished fragments are omitted. A recognized empty folder is a complete read.
These parsers have matching Rust normalizers and shared vendor contract fixtures.
