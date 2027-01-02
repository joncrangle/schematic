/**
 * Reports agencies whose live trips are mostly on routes they don't know, which empties their
 * boards. Reads each GTFS-Realtime trip feed it holds the key for, and exits 1 if any is found.
 *
 * With `--d1-config`, it also reports agencies whose live trips are mostly missing from D1 but not
 * from the operator's published timetable. It only reads D1.
 *
 * With `--attention`, it lists the agencies in that file instead of exiting 1.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as Effect from "effect/Effect";
import type { AgencyProvider } from "~/agencies/types";
import { allProviders } from "~/agencies/registry";
import { createStaticAlertIdentityResolver } from "~/infrastructure/alerts/staticAlertIdentities";
import { fetchDecodedFeeds } from "~/infrastructure/realtime/fetchDecodedFeeds";
import { gtfsRealtimeBytes } from "~/infrastructure/realtime/gtfsRealtimePascalJson";
import { resolveFeedTrips } from "~/infrastructure/realtime/scheduledTripJoin";
import { decodeStationTripUpdates } from "~/infrastructure/realtime/stationTripDecoder";
import {
  knownRouteTest,
  MIN_TRIPS,
  partnerRouteTest,
  unknownRoutes,
} from "~/infrastructure/realtime/unknownRoutes";
import { hashGtfsArchives, projectGtfsTopology } from "~/infrastructure/gtfs/staticTopology";
import { TRANSIT_BINDING_NAME } from "~/infrastructure/storage/RuntimeBindings";
import { selectStationTripLookups } from "~/services/stationTripLookups";
import {
  deriveAgencySeedConfig,
  fetchAllAgencyArchives,
  TRANSIT_SEED_SCHEMA_STATEMENTS,
} from "./lib/gtfs-seeder-core";
import type { AgencyProblem, AttentionReport } from "./lib/agency-attention";
import { findOutdatedTimetables, type LiveTrip } from "./lib/live-timetable-check";
import { feedLoginFetch, remoteFeedLogins, useFeedLogins } from "./lib/feed-logins";
import { createRemoteSeedSyncStore } from "./lib/remote-seed-store";

const d1Config = process.argv
  .find((arg) => arg.startsWith("--d1-config="))
  ?.slice("--d1-config=".length);
const attentionFile = process.argv
  .find((arg) => arg.startsWith("--attention="))
  ?.slice("--attention=".length);
if (d1Config) useFeedLogins(remoteFeedLogins(resolve(d1Config)));
/** Each agency's live trips at its stations, by the IDs its timetable should hold. */
const liveTrips = new Map<string, readonly LiveTrip[]>();
/** Agencies whose live trips could not be judged: a feed failed, or too few trips run now. */
const unchecked = new Set<string>();

const identities = createStaticAlertIdentityResolver({
  catalog: JSON.parse(readFileSync(resolve("src/generated/alert-identities.json"), "utf8")),
  readAsset: async (path) => new Response(readFileSync(resolve(`public${path}`))),
});

async function checkAgency(provider: AgencyProvider): Promise<readonly string[] | undefined> {
  const { id } = provider.manifest;
  const stations = provider.schematic?.stationIndex ?? [];
  const stopIds = new Set(stations.flatMap(({ platformIds }) => platformIds));
  const seededOnly =
    provider.staticTopology.sourceAgencyIds !== undefined ||
    provider.staticTopology.includedRouteIds !== undefined;
  // No database here: a trip the bundled index lacks stays unknown.
  const lookups = selectStationTripLookups(
    id,
    identities(id),
    Effect.succeed({
      getRoutesForTrips: () => Effect.succeed(new Map()),
      getTripTerminals: () => Effect.succeed(new Map()),
      getDirectionsForTrips: () => Effect.succeed(new Map()),
    }),
  );
  const calls: LiveTrip[] = [];
  const unrouted: LiveTrip[] = [];
  for (const feed of provider.realtime?.feeds ?? []) {
    if (feed.kind !== "trip_updates" || feed.tripJoin) continue;
    const read = await Effect.runPromise(
      fetchDecodedFeeds(
        [
          {
            url: feed.url,
            auth: feed.auth,
            format: feed.format,
            accept: feed.accept,
            decode: (body: Uint8Array) =>
              Effect.flatMap(gtfsRealtimeBytes(feed, body), (bytes) =>
                resolveFeedTrips(bytes, feed, {
                  agencyId: id,
                  now: Date.now,
                  restrictToSeededTrips: seededOnly,
                  getRoutesForTrips: lookups.getRoutesForTrips,
                }).pipe(
                  Effect.map(({ tripRoutes, staticTripIds }) =>
                    decodeStationTripUpdates(bytes, stopIds, tripRoutes, {}, (tripId) => {
                      if (!seededOnly) unrouted.push({ tripId });
                    })
                      .filter(({ tripId }) => !seededOnly || !!tripRoutes?.has(tripId))
                      .map(({ tripId, routeId }) => ({
                        tripId: staticTripIds?.get(tripId) ?? tripId,
                        routeId,
                      })),
                  ),
                ),
              ),
            mapError: (cause: unknown) => cause,
          },
        ],
        {
          fetch: feedLoginFetch([feed]),
          getSecret: (name) => process.env[name],
          timeoutMs: 20_000,
        },
      ),
    );
    if (read.firstError !== undefined) unchecked.add(id);
    const isPartnerRoute = partnerRouteTest([feed]);
    calls.push(...read.usable.flat().filter(({ routeId }) => !isPartnerRoute(routeId)));
  }
  const trips = [...calls, ...unrouted];
  if (new Set(trips.map(({ tripId }) => tripId)).size < MIN_TRIPS) unchecked.add(id);
  liveTrips.set(id, trips);
  return unknownRoutes(
    calls,
    knownRouteTest(stations, provider.manifest.alertInterpretation?.routeLineMap),
  );
}

const providers = allProviders();
const found: string[] = [];
const attention: { agencyId: string; problem: AgencyProblem }[] = [];
let next = 0;
await Promise.all(
  Array.from({ length: 8 }, async () => {
    while (next < providers.length) {
      const provider = providers[next++]!;
      // A feed that cannot be read is another check's finding.
      const routes = await checkAgency(provider).catch(
        () => void unchecked.add(provider.manifest.id),
      );
      if (!routes) continue;
      attention.push({ agencyId: provider.manifest.id, problem: "unknown-routes" });
      found.push(
        `${provider.manifest.id}: most live trips are on unknown routes, such as ${routes.slice(0, 8).join(", ")}`,
      );
    }
  }),
);
if (d1Config) {
  const store = createRemoteSeedSyncStore({
    bindingName: TRANSIT_BINDING_NAME,
    schema: TRANSIT_SEED_SCHEMA_STATEMENTS,
    configPath: resolve(d1Config),
  });
  // A private cache, so a failed download can never pass an older archive off as current.
  const cache = mkdtempSync(join(tmpdir(), "live-timetables-"));
  process.env.DATA_DIR = cache;
  try {
    const { outdated, unmatched, unread } = await findOutdatedTimetables(liveTrips, {
      readTrips: (ids) => store.readTableForAgencies("route_direction_trips", ids),
      readHashes: store.readFeedHashes,
      readPublishedTrips: async (agencyId, appliedHash) => {
        const provider = providers.find(({ manifest }) => manifest.id === agencyId)!;
        const config = deriveAgencySeedConfig(provider);
        const { buffers, failures } = await fetchAllAgencyArchives(config);
        if (failures.length) throw failures[0]!;
        if ((await hashGtfsArchives(buffers, config)) === appliedHash) return undefined;
        return (await projectGtfsTopology(buffers, config)).route_direction_trips;
      },
    });
    attention.push(...outdated.map((agencyId) => ({ agencyId, problem: "outdated" as const })));
    for (const id of unread) unchecked.add(id);
    found.push(
      ...outdated.map(
        (id) => `${id}: D1 lacks most live trips, and the operator's current feed has them`,
      ),
    );
    console.log(
      `Compared the live trips of ${[...liveTrips.values()].filter((trips) => trips.length > 0).length} agencies with D1.`,
    );
    if (unmatched.length)
      console.log(
        `Most live trips are in neither D1 nor the operator's current feed: ${[...unmatched].sort().join(", ")}`,
      );
    if (unread.length)
      console.log(
        `D1 lacks most live trips, but the published feed could not be read: ${[...unread].sort().join(", ")}`,
      );
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
}
console.log(found.sort().join("\n") || "Every live trip feed read matches its agency.");
if (attentionFile) {
  // Few agencies run overnight, so only the daytime check, which reads D1, can clear a row.
  const report: AttentionReport = {
    section: "live trips",
    complete: d1Config !== undefined,
    agencies: attention,
    unchecked: [...unchecked],
  };
  writeFileSync(resolve(attentionFile), JSON.stringify(report));
}
process.exit(found.length && !attentionFile ? 1 : 0);
