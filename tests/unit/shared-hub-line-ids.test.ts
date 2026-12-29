import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import type { AgencyManifestConfig } from "~/agencies/types";
import { buildDataStoreService } from "~/infrastructure/storage/memorySurfaceDataStore";
import { fetchFeedStationDepartures } from "~/services/FeedStationDepartures";
import { makeStationSchematic, makeTestProvider } from "../helpers/agency-fixtures";
import {
  concatBuffers,
  encodeFeed,
  encodeMessage,
  encodeString,
  encodeVarintField,
} from "../helpers/gtfs-rt-binary";

const NOW = 1_800_000_000_000;
const STOP = "platform-hub";

/** A partner's board at a shared stop, with one live bus on each of its routes. */
function board(
  routes: readonly { readonly id: string; readonly shortName: string }[],
  manifest: Partial<AgencyManifestConfig> = {},
) {
  const feed = encodeFeed(
    NOW / 1000,
    routes.map(({ id }, index) =>
      encodeMessage(
        3,
        concatBuffers(
          encodeMessage(1, concatBuffers(encodeString(1, `trip-${index}`), encodeString(5, id))),
          encodeMessage(
            2,
            concatBuffers(
              encodeVarintField(1, 1),
              encodeMessage(3, encodeVarintField(2, NOW / 1000 + 60 * (index + 1))),
              encodeString(4, STOP),
            ),
          ),
        ),
      ),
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
          routes: routes.map(({ id, shortName }) => ({
            id,
            shortName,
            longName: `${id} long`,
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
    const cards = await board([
      { id: "1-CAM", shortName: "1" },
      { id: "15-CAM", shortName: "15" },
      { id: "04aa6cae-890b-633740a0d961", shortName: "C" },
      { id: "20261222-LW", shortName: "LW" },
    ]);
    expect(cards.map((card) => card.lineIds).sort()).toEqual([
      ["04aa6cae-890b-633740a0d961"],
      ["1-CAM"],
      ["15-CAM"],
      ["LW"],
    ]);
  });

  it("names a line that two directions share after the drawn line", async () => {
    const cards = await board(
      [
        { id: "southbound", shortName: "440" },
        { id: "northbound", shortName: "440" },
      ],
      { alertInterpretation: { routeLineMap: { southbound: "1", northbound: "1" }, rules: [] } },
    );
    expect(cards.map(({ lineIds, lineName }) => [lineIds, lineName])).toEqual([[["1"], "Line 1"]]);
  });
});
