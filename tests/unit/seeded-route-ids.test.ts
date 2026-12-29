import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { withSeededRouteIds } from "~/domain/surface/seededRouteIds";
import { createAgencyProvider } from "~/agencies/createAgencyProvider";
import { normalizeRouteId } from "~/domain/routeId";
import { translateRawRouteId } from "~/domain/surface/routeIds";
import manifest from "~/agencies/ca/on/burlington/manifest.json";
import { mergeRouteIdClaims } from "../../scripts/lib/route-id-claims";
import { makeStationSchematic } from "../helpers/agency-fixtures";
import {
  concatBuffers,
  encodeAlertEntity,
  encodeFeed,
  encodeMessage,
  encodeString,
  encodeVarintField,
} from "../helpers/gtfs-rt-binary";

const december = mergeRouteIdClaims({}, [["371", "1"]], "2027-01-09", "2026-12-01");
const january = mergeRouteIdClaims(december, [["391", "1"]], "2027-03-06", "2026-12-23");

describe("raw route IDs across a timetable changeover", () => {
  it("keeps the old timetable's IDs until it has ended", () => {
    expect(withSeededRouteIds(january, { routeNames: ["1"] })).toEqual({ "371": "1", "391": "1" });

    const later = mergeRouteIdClaims(january, [["391", "1"]], "2027-03-06", "2027-01-10");

    expect(withSeededRouteIds(later, { routeNames: ["1"] })).toEqual({ "391": "1" });
  });

  it("drops an ID two running timetables give to different routes", () => {
    const reused = mergeRouteIdClaims(december, [["371", "5"]], "2027-03-06", "2026-12-23");

    expect(withSeededRouteIds(reused, { routeNames: ["1", "5"] })).toBeUndefined();

    const ended = mergeRouteIdClaims(reused, [["371", "5"]], "2027-03-06", "2027-01-10");

    expect(withSeededRouteIds(ended, { routeNames: ["1", "5"] })).toEqual({ "371": "5" });
  });

  it("never remaps a route's own name, and lets the manifest win", () => {
    const claims = { "2": { "5": "2027-01-09" }, "90": { "2": "2027-01-09" } };

    expect(
      withSeededRouteIds(claims, { routeLineMap: { "90": "7" }, routeNames: ["2", "5"] }),
    ).toEqual({ "90": "7" });
  });

  it("gives a provider the seeded IDs through its route map", () => {
    const provider = createAgencyProvider({ manifest, routeIdClaims: { "991": { "1": "x" } } });

    expect(translateRawRouteId("991", provider.manifest.alertInterpretation?.routeLineMap)).toBe(
      "1",
    );
  });

  it("keeps a notice's own route when the manifest draws it on another's line", () => {
    const { alertInterpretation } = createAgencyProvider({
      manifest: {
        ...manifest,
        alertInterpretation: { ...manifest.alertInterpretation, routeLineMap: { "1X": "1" } },
      },
      routeIdClaims: { "991": { "1X": "2027-01-09" } },
    }).manifest;

    expect(translateRawRouteId("991", alertInterpretation?.routeLineMap)).toBe("1");
    expect(normalizeRouteId("991", alertInterpretation?.routeIdNormalization)).toBe("1X");
  });

  it("lists a train on a rail card when the feed states its raw ID", async () => {
    const now = Date.parse("2026-12-29T12:00:00Z");
    const provider = createAgencyProvider({
      manifest: {
        ...manifest,
        modes: ["rail", "bus"],
        stationService: [{ routeType: "rail" }, { routeType: "bus" }],
        routeInterpretation: { routeTypeRules: [{ routeType: "rail", routeIds: ["R"] }] },
        realtime: {
          feeds: [
            { kind: "swiftly", url: "https://vendor.example/real-time/rail", format: "json" },
          ],
        },
      },
      schematic: makeStationSchematic(["Hub", "End"], "R"),
      routeIdClaims: { "991": { R: "2027-01-09" } },
    });
    const stops = [{ id: "platform-hub" }];
    const predictions = [{ time: now / 1000 + 125, vehicleId: "v", tripId: "t", departure: true }];
    const source = provider.createStationsSource!({
      fetch: (async (url) =>
        Response.json({
          success: true,
          data: String(url).includes("/info/")
            ? { routes: [{ id: "991", shortName: "R", directions: [{ id: "0", stops }] }] }
            : {
                predictionsData: [
                  {
                    routeId: "991",
                    stopId: "platform-hub",
                    destinations: [{ directionId: "0", headsign: "End", predictions }],
                  },
                ],
              },
        })) as typeof fetch,
      now: () => now,
    });

    const cards = await Effect.runPromise(source.fetchByIds({ stationIds: ["feed-hub"] }));

    expect(cards.flatMap(({ arrivals }) => arrivals.map(({ lineId }) => lineId))).toEqual(["R"]);
  });

  it("keeps a shared feed's trips and alerts that name a raw ID", async () => {
    const provider = createAgencyProvider({
      manifest: {
        ...manifest,
        staticTopology: { ...manifest.staticTopology, sourceAgencyIds: ["BT"] },
      },
      routeIdClaims: { "991": { "1": "2027-01-09" } },
    });
    const now = Date.parse("2026-12-29T12:00:00Z");
    const update = encodeMessage(
      2,
      concatBuffers(
        encodeString(1, "u"),
        encodeMessage(
          3,
          concatBuffers(
            encodeMessage(1, concatBuffers(encodeString(1, "t"), encodeString(5, "991"))),
            encodeMessage(
              2,
              concatBuffers(
                encodeMessage(3, encodeVarintField(2, Date.parse("2026-12-29T12:10:00Z") / 1000)),
                encodeString(4, "stop"),
              ),
            ),
          ),
        ),
      ),
    );
    const alert = encodeAlertEntity({
      id: "a",
      selectors: [{ routeId: "991" }],
      effect: 4,
      headline: "Detour",
    });
    const ctx = {
      fetch: (async (url: string) =>
        new Response(
          Uint8Array.from(
            encodeFeed(now / 1000, /Alerts/.test(url) ? [alert] : /Trip/.test(url) ? [update] : []),
          ),
        )) as typeof fetch,
      now: () => now,
      getRoutesForTrips: () => Effect.succeed(new Map([["t", { routeId: "1", directionId: 0 }]])),
      getSourceAgencyScope: () =>
        Effect.succeed({ routeIds: new Set(["1"]), stopIds: new Set<string>() }),
    };

    const board = await Effect.runPromise(
      provider.createRealtimeSource!(ctx).fetchRealtime({
        agencyId: "burlington",
        generatedAt: 0,
        routes: [],
      }),
    );
    const snapshot = await provider.snapshot!.get(ctx);

    expect(board.arrivals.map(({ routeId }) => routeId)).toEqual(["1"]);
    expect(snapshot.alerts).toMatchObject([{ affectedRouteIds: ["1"], affectedLineIds: ["1"] }]);
  });
});
