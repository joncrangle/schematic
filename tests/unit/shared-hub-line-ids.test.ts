import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import type { AgencyManifestConfig } from "~/agencies/types";
import { buildDataStoreService } from "~/infrastructure/storage/memorySurfaceDataStore";
import { fetchFeedStationDepartures } from "~/services/FeedStationDepartures";
import { makeStationSchematic, makeTestProvider } from "../helpers/agency-fixtures";
import { encodeFeed, encodeSubwayTripUpdateEntity } from "../helpers/gtfs-rt-binary";

const NOW = 1_800_000_000_000;
const STOP = "platform-hub";

/** A partner's board at a shared stop, with one live bus on each of its routes. */
function board(
  routes: readonly { readonly id: string; readonly shortName: string; readonly name?: string }[],
  manifest: Partial<AgencyManifestConfig> = {},
) {
  const feed = encodeFeed(
    NOW / 1000,
    routes.map(({ id }, index) =>
      encodeSubwayTripUpdateEntity({
        entityId: `trip-${index}`,
        tripId: `trip-${index}`,
        routeId: id,
        stopId: STOP,
        arrivalTimeSec: NOW / 1000 + 60 * (index + 1),
      }),
    ),
  );
  return Effect.runPromise(
    fetchFeedStationDepartures(
      { agencyId: "sample", stationId: "hub", stationName: "Hub", stopIds: [STOP] },
      {
        provider: makeTestProvider(
          {
            realtime: {
              feeds: [
                { kind: "trip_updates", url: "https://example.test/trips", format: "protobuf" },
              ],
            },
            ...manifest,
          },
          makeStationSchematic(["Hub"]),
        ),
        store: buildDataStoreService({
          stops: [
            {
              id: STOP,
              name: "Hub",
              lat: 43.5,
              lon: -79.5,
              wheelchair: 1,
              routes: routes.map(({ id }) => id),
            },
          ],
          shapes: [],
          routeStops: [],
          routes: routes.map(({ id, shortName, name = `${id} long` }) => ({
            id,
            shortName,
            longName: name,
            routeType: "bus" as const,
            color: "#123456",
            textColor: "#FFFFFF",
          })),
        }),
        identities: {
          hasTripIdentities: false,
          getRoutesForTrips: () => Effect.succeed(new Map()),
        },
        fetch: async () => new Response(feed.slice()),
        now: () => NOW,
      },
    ),
  );
}

describe("shared hub line IDs", () => {
  it("cuts a route ID at its dash only where the agency's data vouches for the rest", async () => {
    const cards = await board(
      [
        { id: "1-CAM", shortName: "1" },
        { id: "15-CAM", shortName: "15" },
        { id: "04aa6cae-890b-633740a0d961", shortName: "C" },
        { id: "20261222-LW", shortName: "LW" },
        // Riders call the line `Orange`, which the manifest says for another of its IDs.
        { id: "Event-Orange", shortName: "Event-Orange" },
      ],
      { routeShortNames: { "Orange Line": "Orange" } },
    );
    expect(cards.map((card) => card.lineIds).sort()).toEqual([
      ["04aa6cae-890b-633740a0d961"],
      ["1-CAM"],
      ["15-CAM"],
      ["LW"],
      ["Orange"],
    ]);
  });

  it("gives each name on a shared line its own card, holding only its route's departures", async () => {
    const cards = await board(
      [
        { id: "acela", shortName: "", name: "Acela" },
        { id: "regional", shortName: "", name: "Northeast Regional" },
      ],
      { alertInterpretation: { routeLineMap: { acela: "NE", regional: "NE" }, rules: [] } },
    );
    expect(
      cards.map(({ lineIds, lineName, arrivals }) => [
        lineIds,
        lineName,
        arrivals.flatMap((row) => row.times),
      ]),
    ).toEqual([
      [["NE"], "Acela", [NOW + 60_000]],
      [["NE"], "Northeast Regional", [NOW + 120_000]],
    ]);
  });
});
