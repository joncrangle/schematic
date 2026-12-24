/**
 * Reports agencies whose live trips are mostly on routes they don't know, which empties their
 * boards. Reads each GTFS-Realtime trip feed it holds the key for, and exits 1 if any is found.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as Effect from "effect/Effect";
import type { AgencyProvider } from "~/agencies/types";
import { allProviders } from "~/agencies/registry";
import { createStaticAlertIdentityResolver } from "~/infrastructure/alerts/staticAlertIdentities";
import { fetchDecodedFeeds } from "~/infrastructure/realtime/fetchDecodedFeeds";
import { gtfsRealtimeBytes } from "~/infrastructure/realtime/gtfsRealtimePascalJson";
import { resolveFeedTrips } from "~/infrastructure/realtime/scheduledTripJoin";
import { decodeStationTripUpdates } from "~/infrastructure/realtime/stationTripDecoder";
import { knownRouteTest, unknownRoutes } from "~/infrastructure/realtime/unknownRoutes";
import { selectStationTripLookups } from "~/services/stationTripLookups";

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
  const calls = [];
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
                  Effect.map(({ tripRoutes }) =>
                    decodeStationTripUpdates(bytes, stopIds, tripRoutes).filter(
                      ({ tripId }) => !seededOnly || (!!tripId && !!tripRoutes?.has(tripId)),
                    ),
                  ),
                ),
              ),
            mapError: (cause: unknown) => cause,
          },
        ],
        { fetch, getSecret: (name) => process.env[name], timeoutMs: 20_000 },
      ),
    );
    calls.push(...read.usable.flat());
  }
  return unknownRoutes(
    calls,
    knownRouteTest(stations, provider.manifest.alertInterpretation?.routeLineMap),
  );
}

const providers = allProviders();
const found: string[] = [];
let next = 0;
await Promise.all(
  Array.from({ length: 8 }, async () => {
    while (next < providers.length) {
      const provider = providers[next++]!;
      // A feed that cannot be read is another check's finding.
      const routes = await checkAgency(provider).catch(() => undefined);
      if (routes)
        found.push(
          `${provider.manifest.id}: most live trips are on unknown routes, such as ${routes.slice(0, 8).join(", ")}`,
        );
    }
  }),
);
console.log(found.sort().join("\n") || "Every live trip feed names routes its agency knows.");
process.exit(found.length ? 1 : 0);
