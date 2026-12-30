import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { withRenumberedLines, withSeededRouteIds } from "~/domain/surface/seededRouteIds";
import { createAgencyProvider } from "~/agencies/createAgencyProvider";
import { normalizeRouteId } from "~/domain/routeId";
import { translateRawRouteId } from "~/domain/surface/routeIds";
import manifest from "~/agencies/ca/on/burlington/manifest.json";
import { deriveAgencySeedConfig } from "../../scripts/lib/gtfs-seeder-core";
import {
  mergeRouteIdClaims,
  readRouteIdCatalog,
  recordRouteIds,
} from "../../scripts/lib/route-id-claims";
import { makeStationSchematic } from "../helpers/agency-fixtures";
import { gtfsZip } from "../helpers/gtfsArchive";
import {
  concatBuffers,
  encodeAlertEntity,
  encodeFeed,
  encodeMessage,
  encodeString,
  encodeVarintField,
} from "../helpers/gtfs-rt-binary";

const DECEMBER = { from: "20261201", to: "20270109" };
const JANUARY = { from: "20270110", to: "20270306" };
const december = mergeRouteIdClaims({}, [["371", "1"]], DECEMBER, Date.parse("2026-12-01"));

describe("raw route IDs across a timetable changeover", () => {
  it("keeps a retired ID for 60 days, whichever way its end date is written", () => {
    const committed = { ...december, "381": { "2": "2027-01-09" } };
    const on = (date: string) =>
      withSeededRouteIds(mergeRouteIdClaims(committed, [["391", "1"]], JANUARY, Date.parse(date)), {
        routeNames: ["1", "2"],
      });

    expect(on("2027-03-10")).toEqual({ "371": "1", "381": "2", "391": "1" });
    expect(on("2027-03-11")).toEqual({ "391": "1" });
  });

  it("gives a reused ID to the timetable that is running", () => {
    const on = (date: string) =>
      withSeededRouteIds(mergeRouteIdClaims(december, [["371", "5"]], JANUARY, Date.parse(date)), {
        routeNames: ["1", "5"],
      });

    expect(on("2027-01-09")).toEqual({ "371": "1" });
    expect(on("2027-01-10")).toEqual({ "371": "5" });
  });

  it("drops an ID two running timetables give to different routes", () => {
    const both = mergeRouteIdClaims(december, [["371", "5"]], DECEMBER, Date.parse("2026-12-23"));

    expect(withSeededRouteIds(both, { routeNames: ["1", "5"] })).toBeUndefined();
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

describe("a line renumbered by an agency that files routes by raw ID", () => {
  const { routeIdField: _, ...staticTopology } = manifest.staticTopology;
  const agency = {
    ...manifest,
    staticTopology,
    alertInterpretation: { lineIds: ["Red", "1"], routeLineMap: { R1: "Red", "11": "1" } },
  };
  const timetable = (from: string, to: string, routes: readonly (readonly [string, string])[]) =>
    gtfsZip({
      "stops.txt": "stop_id,stop_name,stop_lat,stop_lon",
      "stop_times.txt": "trip_id,stop_id,stop_sequence",
      "routes.txt": [
        "route_id,route_short_name,route_long_name,route_type",
        ...routes.map(([id, name]) => `${id},${name},,3`),
      ].join("\n"),
      "trips.txt": ["route_id,service_id,trip_id", ...routes.map(([id]) => `${id},S,${id}`)].join(
        "\n",
      ),
      "calendar.txt": `service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nS,1,1,1,1,1,1,1,${from},${to}`,
    });

  it("knows the new ID by the line's public name, for 60 days after its timetable", async () => {
    const root = mkdtempSync(join(tmpdir(), "route-ids-"));
    const providerNow = () =>
      createAgencyProvider({
        manifest: agency,
        routeIdClaims: readRouteIdCatalog(root).agencies[manifest.id],
      });
    const nightly = (now: string, archive: Uint8Array) => {
      const provider = providerNow();
      const config = deriveAgencySeedConfig(provider);
      return recordRouteIds(root, provider, [archive], config, Date.parse(now));
    };
    const lineOf = (rawId: string) =>
      providerNow().manifest.alertInterpretation?.routeLineMap?.[rawId];
    try {
      // Two different routes are numbered 1, so that name can't identify the drawn one.
      const old = [
        ["R1", "MLR"],
        ["11", "1"],
        ["12", "1"],
      ] as const;
      await nightly("2026-12-01T06:00:00Z", timetable("20261201", "20261227", old));
      const next = [
        ["R2", "MLR"],
        ["21", "1"],
      ] as const;
      await nightly("2026-12-20T06:00:00Z", timetable("20261228", "20261231", next));
      expect([lineOf("R1"), lineOf("R2"), lineOf("21")]).toEqual(["Red", "Red", undefined]);

      await nightly("2026-12-29T06:00:00Z", timetable("20270101", "20270314", [["R3", "MLR"]]));
      expect([lineOf("R2"), lineOf("R3")]).toEqual(["Red", "Red"]);

      await nightly("2027-03-02T06:00:00Z", timetable("20270101", "20270314", [["R3", "MLR"]]));
      expect([lineOf("R2"), lineOf("R3")]).toEqual([undefined, "Red"]);
    } finally {
      rmSync(root, { recursive: true });
    }
  });

  it("reads the new ID by the mode rules that name the old one", () => {
    const { ruleRoutes } = withRenumberedLines(
      { R2: { Red: "20270314" } },
      { R1: "Red" },
      (routeId) => routeId === "R1",
    );

    expect(ruleRoutes.get("R2")).toBe("R1");
  });
});
