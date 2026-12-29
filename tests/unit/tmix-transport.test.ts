import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { createGenericGtfsRealtimeSource } from "~/infrastructure/realtime/genericGtfsRealtimeSource";
import { createGenericStationsSource } from "~/infrastructure/realtime/genericStationsSource";
import { type TmixAnyRideFeed } from "~/infrastructure/realtime/tmix/tmixTransport";
import {
  TMIX_MAX_SUBREQUESTS,
  tmixCallStopsFor,
  tmixWorkPlan,
} from "~/infrastructure/realtime/tmix/tmixRealtimeSource";
import type { StaticSnapshot } from "~/domain/surface/topologySource";
import type { SchematicStationIndexEntry } from "~/agencies/types";
import { RealtimeError } from "~/domain/surface/realtimeSource";
import { tmixFixture } from "../fixtures/realtime/tmix-wire-fixtures";
import { logger } from "~/infrastructure/logging/logger";

const MILTON_BASE_URL = "https://milton.tmix.se/Tmix.Cap.Ti.Process.AnyRide/api";

const miltonFeed: TmixAnyRideFeed = {
  kind: "tmix_anyride",
  url: MILTON_BASE_URL,
  format: "json",
  operatorPrefix: "60",
};

/** Stands in for a decoder when the assertion is about the request, not the body. */

/** Routes a URL-driven stub fetch so each branch of the fan-out is deterministic. */
function routeFetch(routes: (url: string, init?: RequestInit) => Response): {
  fetch: typeof fetch;
  calls: { url: string; init?: RequestInit }[];
} {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetch: typeof globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return routes(String(url), init);
  }) as typeof fetch;
  return { fetch, calls };
}

const CALLS_BODY = tmixFixture("calls.populated.flat.json");
const POSITIONS_BODY = tmixFixture("vehicle-positions.populated.json");

/**
 * Wire-shaped bodies for cases the live capture does not contain.
 *
 * Every field is one observed in a real capture; only the value under test
 * changes. Written as bodies rather than as decoder arguments so the
 * assertions still cross the transport boundary and cannot drift from what
 * Tmix actually sends.
 */
function callsBody(
  calls: readonly Record<string, unknown>[],
  grouping: "ungrouped" | "grouped" = "ungrouped",
): string {
  const groups =
    grouping === "ungrouped"
      ? calls.map((call) => ({ id: `g:${String(call.id)}`, calls: [call] }))
      : [{ id: "l:6000007/dest1:6000081", calls }];
  return JSON.stringify({ isStopCancelled: false, calls: groups, messages: [] });
}

/** A capture-shaped call; `overrides` replaces only the field under test. */
function wireCall(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "2027026825",
    key: "3",
    lineId: 6000007,
    routeId: 1004657,
    journeyId: 1494143,
    stopPointId: 6000663,
    sequenceNumber: 0,
    line: "8",
    lineAppearance: { background: "#41827C", foreground: "#FFFFFF", fontStyle: "regular" },
    journey: "632",
    destination: "WILLMOTT - MILTON GO",
    subdestination: "",
    departure: {
      journeyType: "Ordinary",
      forecastTime: "2026-09-28T11:02:00-04:00",
      plannedTime: "2026-09-28T11:02:00-04:00",
      quality: "realtime",
      attributes: [],
      designation: "",
    },
    createdTime: "2026-09-28T11:02:15.1953101-04:00",
    ...overrides,
  };
}

/** A `GetVehiclePosition` body in the capture's own shape. */
function wirePosition(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id: "2027026825",
    classes: [],
    timestamp: "2026-09-28T15:06:54Z",
    heading: 216.7987060546875,
    location: { lat: 43.51272071711719, lon: -79.85481346026063 },
    ...overrides,
  });
}

/** Records from the populated position fixture, keyed by call id. */
function positionsByCallId(): ReadonlyMap<string, Record<string, unknown>> {
  const records = JSON.parse(POSITIONS_BODY) as Record<string, unknown>[];
  return new Map(records.map((record) => [String(record.id), record]));
}

/**
 * Answers the real captures. A stop Tmix does not know gets the documented
 * HTTP 204 with a zero-byte body; a call it does not know gets 200 with a
 * literal `null`. Both are the vendor's real non-record answers, not stubs.
 */
function miltonRealtimeFetch(overrides?: { readonly position?: (callId: string) => Response }): {
  fetch: typeof fetch;
  calls: { url: string; init?: RequestInit }[];
} {
  const knownStops = new Set(["MI2203", "MI2017"]);
  const positions = positionsByCallId();
  return routeFetch((url, init) => {
    if (url.includes("/GetVehiclePosition?")) {
      const callId = new URL(url).searchParams.get("callId") ?? "";
      if (overrides?.position) return overrides.position(callId);
      const record = positions.get(callId);
      return new Response(record ? JSON.stringify(record) : "null", { status: 200 });
    }
    if (url.includes("/GetCalls")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        query?: { fromStopAreaQuery?: string };
      };
      const stopId = body.query?.fromStopAreaQuery ?? "";
      return knownStops.has(stopId)
        ? new Response(CALLS_BODY, { status: 200 })
        : new Response(null, { status: 204 });
    }
    return new Response("[]", { status: 200 });
  });
}

/** Topology carrying the two stops the fixtures were captured at. */
const topology: StaticSnapshot = {
  agencyId: "milton",
  routes: [
    {
      routeId: "8",
      shortName: "8",
      longName: "8",
      routeType: "bus",
      color: "#000000",
      textColor: "#FFFFFF",
      stops: [{ id: "MI2203", name: "Milton GO", lat: 43.52423, lon: -79.86618, sequence: 0 }],
    },
    {
      routeId: "5",
      shortName: "5",
      longName: "5",
      routeType: "bus",
      color: "#41827C",
      textColor: "#FFFFFF",
      stops: [{ id: "MI2017", name: "Main at Court", lat: 43.54196, lon: -79.86692, sequence: 0 }],
    },
  ],
} as unknown as StaticSnapshot;

describe("Tmix AnyRide realtime source (RealtimeSource.fetchRealtime)", () => {
  const miltonRealtime = (stubFetch: typeof globalThis.fetch) =>
    createGenericGtfsRealtimeSource({
      agencyId: "milton",
      feeds: [miltonFeed],
      fetch: stubFetch,
      now: () => Date.parse("2026-09-28T15:12:00Z"),
    });

  it("decodes exact epoch milliseconds, delay, and the call id as trip and vehicle id", async () => {
    const { fetch } = routeFetch((url) =>
      url.includes("/GetVehiclePosition?")
        ? new Response("null", { status: 200 })
        : new Response(
            callsBody([
              wireCall({
                id: "2027026825",
                departure: {
                  journeyType: "Ordinary",
                  forecastTime: "2026-09-28T11:02:00-04:00",
                  plannedTime: "2026-09-28T11:00:00-04:00",
                  quality: "realtime",
                  attributes: [],
                  designation: "",
                },
              }),
            ]),
            { status: 200 },
          ),
    );
    const [arrival] = await Effect.runPromise(
      miltonRealtime(fetch)
        .fetchRealtime(topology, { stopIds: new Set(["MI2203"]) })
        .pipe(Effect.map((snapshot) => snapshot.arrivals)),
    );

    expect(arrival).toMatchObject({
      tripId: "2027026825",
      vehicleId: "2027026825",
      routeId: "8",
      stopId: "MI2203",
      // 11:02:00 EDT, to the second. The forecast offset must be honored, not
      // read as local wall time.
      predictedTime: Date.parse("2026-09-28T15:02:00Z"),
      delaySeconds: 120,
      isRealtime: true,
      scheduleRelationship: "SCHEDULED",
      headsign: "WILLMOTT - MILTON GO",
    });
  });

  it("keeps Milton calls and drops other tenants' calls by lineId alone", async () => {
    const { fetch } = routeFetch((url) =>
      url.includes("/GetVehiclePosition?")
        ? new Response("null", { status: 200 })
        : new Response(
            callsBody([
              wireCall({ id: "in-scope-milton", lineId: 6000007, line: "8" }),
              wireCall({ id: "out-of-scope-neighbour", lineId: 6100042, line: "3" }),
            ]),
            { status: 200 },
          ),
    );
    const snapshot = await Effect.runPromise(
      miltonRealtime(fetch).fetchRealtime(topology, { stopIds: new Set(["MI2203"]) }),
    );

    expect(snapshot.arrivals.map((arrival) => arrival.tripId)).toEqual(["in-scope-milton"]);
  });

  it("keeps the whole refresh inside the subrequest budget with two declared feeds", async () => {
    const fleet = Array.from({ length: 200 }, (_, index) =>
      wireCall({
        id: `bus-${index}`,
        departure: { forecastTime: "2026-09-28T12:00:00-04:00" },
      }),
    );
    const { fetch, calls } = routeFetch((url) =>
      url.includes("/GetVehiclePosition?")
        ? new Response(wirePosition({ id: new URL(url).searchParams.get("callId") ?? "" }), {
            status: 200,
          })
        : new Response(callsBody(fleet), { status: 200 }),
    );
    await Effect.runPromise(
      createGenericGtfsRealtimeSource({
        agencyId: "milton",
        feeds: [miltonFeed, { ...miltonFeed, operatorPrefix: "61" }],
        fetch,
      }).fetchRealtime(topology, { stopIds: new Set() }),
    );

    // Stop calls are queried per feed. Only the first feed returns calls whose
    // line ID belongs to its operator prefix, so positions are queried once
    // per located vehicle rather than once per declared feed.
    const plan = tmixWorkPlan(tmixCallStopsFor(topology, undefined), 2);
    expect(calls.length).toBeLessThanOrEqual(TMIX_MAX_SUBREQUESTS);
    expect(calls.length).toBe(plan.stops.length * 2 + plan.vehicleAllowance);
  });

  it("scopes stops to requested routeIds and stopIdsByRoute instead of whole topology", () => {
    // When a rider is viewing route 5, only route 5's stops should be queried
    const route5Stops = tmixCallStopsFor(topology, { routeIds: new Set(["5"]) });
    expect(route5Stops).toEqual(["MI2017"]);

    // With stopIdsByRoute from NearbyTransit, it uses the scoped stop set
    const customScoped = tmixCallStopsFor(topology, {
      routeIds: new Set(["8"]),
      stopIdsByRoute: new Map([["8", new Set(["CUSTOM_STOP"])]]),
    });
    expect(customScoped).toEqual(["CUSTOM_STOP"]);
  });

  it("treats the 204 zero-byte unknown stop as an empty result, not a parse failure", async () => {
    const { fetch } = routeFetch(() => new Response(null, { status: 204 }));
    const snapshot = await Effect.runPromise(
      miltonRealtime(fetch).fetchRealtime(topology, { stopIds: new Set(["MI2203"]) }),
    );

    // `response.ok` is true for 204, so the kernel hands the decoder an empty
    // buffer. JSON.parse on that throws, which would turn "no such stop" into
    // a panel-wide failure.
    expect(snapshot.arrivals).toEqual([]);
  });

  it("drops one unparseable vehicle among good ones instead of losing the whole refresh", async () => {
    const badCallId = "2027026520";
    const { fetch } = miltonRealtimeFetch({
      // A captive portal or proxy error page: a valid 200 that JSON.parse
      // rejects. Inside `Effect.sync` that throw is a *defect*, which
      // `fetchDecodedFeeds`' `Effect.match` does not catch — the whole fetch
      // dies on one bad body out of twenty.
      position: (callId) =>
        callId === badCallId
          ? new Response("<html>proxy error</html>", { status: 200 })
          : new Response(JSON.stringify(positionsByCallId().get(callId) ?? null), { status: 200 }),
    });
    const snapshot = await Effect.runPromise(miltonRealtime(fetch).fetchRealtime(topology));

    const placed = positionsByCallId();
    const resolvable = [...placed.keys()].filter((id) => id !== badCallId);
    expect(snapshot.vehicles.map((vehicle) => vehicle.vehicleId).sort()).toEqual(resolvable.sort());
    expect(snapshot.arrivals.length).toBeGreaterThan(0);
  });

  it("fails the whole refresh when no position body is parseable", async () => {
    const { fetch } = miltonRealtimeFetch({
      position: () => new Response("<html>proxy error</html>", { status: 200 }),
    });
    const error = await Effect.runPromise(
      Effect.flip(miltonRealtime(fetch).fetchRealtime(topology)),
    );

    // Every lookup reached the vendor and every one came back unusable. That
    // is a broken phase, not a quiet network, so it must not render as an
    // empty map.
    expect(error).toBeInstanceOf(RealtimeError);
  });

  it("surfaces HTTP 400 from GetCalls as a RealtimeError (a rejected request)", async () => {
    const status = 400;

    const { fetch } = routeFetch(() => new Response("upstream", { status }));
    const error = await Effect.runPromise(
      Effect.flip(miltonRealtime(fetch).fetchRealtime(topology, { stopIds: new Set(["MI2203"]) })),
    );

    expect(error).toBeInstanceOf(RealtimeError);
    expect(error.message).toContain(`HTTP ${status}`);
  });

  it("drops vehicles the vendor answers with a literal null body instead of failing the fetch", async () => {
    const { fetch } = miltonRealtimeFetch({
      position: () => new Response("null", { status: 200 }),
    });
    const snapshot = await Effect.runPromise(miltonRealtime(fetch).fetchRealtime(topology));

    expect(snapshot.vehicles).toEqual([]);
    // Reached, and honestly empty: the panel shows no vehicles rather than
    // claiming a feed failure that did not happen.
    expect(snapshot.arrivals.length).toBeGreaterThan(0);
  });
});

const station: SchematicStationIndexEntry = {
  id: "MI2203",
  schematicId: "8218-parkhill",
  name: "Milton GO",
  lat: 43.52423,
  lon: -79.86618,
  lines: ["1", "2", "3", "5", "6", "7", "8", "9A", "9B", "21"],
  platformIds: ["MI2203"],
} as unknown as SchematicStationIndexEntry;

describe("Tmix AnyRide stations source (StationsSource.fetchByIds)", () => {
  const miltonStations = (stubFetch: typeof globalThis.fetch) =>
    createGenericStationsSource({
      agencyId: "milton",
      stations: [station],
      feeds: [miltonFeed],
      fetch: stubFetch,
      now: () => Date.parse("2026-09-28T15:12:00Z"),
      routeType: "bus",
    });

  it("drops other tenants' calls from the station board on lineId alone", async () => {
    // Two calls on distinct lines, both departing after the source's `now` so
    // the only thing that can remove the second is the operator scope.
    const future = {
      forecastTime: "2026-09-28T11:40:00-04:00",
      plannedTime: "2026-09-28T11:40:00-04:00",
    };
    const { fetch } = routeFetch(
      () =>
        new Response(
          callsBody([
            wireCall({ id: "milton-bus", lineId: 6000007, line: "8", departure: future }),
            wireCall({ id: "neighbour-bus", lineId: 6100042, line: "3", departure: future }),
          ]),
          { status: 200 },
        ),
    );
    const cards = await Effect.runPromise(
      miltonStations(fetch).fetchByIds({ stationIds: ["MI2203"] }),
    );

    // The neighbour's line 3 is a real line in Milton's own table, so only
    // the operator scope on `lineId` can be what kept it off this board.
    expect(cards[0]?.arrivals.flatMap((row) => row.lineId)).not.toContain("3");
    expect(cards[0]?.arrivals.flatMap((row) => row.lineId)).toContain("8");
  });

  it("asks for a stop by the ID the vendor gives it", async () => {
    const { fetch, calls } = routeFetch(
      () => new Response(tmixFixture("calls.empty.json"), { status: 200 }),
    );
    const source = createGenericStationsSource({
      agencyId: "milton",
      stations: [station],
      feeds: [{ ...miltonFeed, stopAreaOverrides: { MI2203: "901" } }],
      fetch,
      routeType: "bus",
    });
    await Effect.runPromise(source.fetchByIds({ stationIds: ["MI2203"] }));

    expect(calls.map((call) => JSON.parse(String(call.init?.body)).query)).toEqual([
      expect.objectContaining({ fromStopAreaQuery: "901" }),
    ]);
  });

  it("keeps the station card live (not stale) on an honest empty board", async () => {
    const { fetch } = routeFetch(
      () => new Response(tmixFixture("calls.empty.json"), { status: 200 }),
    );
    const cards = await Effect.runPromise(
      miltonStations(fetch).fetchByIds({ stationIds: ["MI2203"] }),
    );

    expect(cards[0]?.arrivalsStale).toBeUndefined();
    expect(cards[0]?.arrivals).toEqual([]);
  });

  it("merges tmix and declared station_departures when both are configured", async () => {
    const station = {
      id: "interchange-station",
      name: "Interchange",
      lines: ["5"],
      platformIds: ["MI2017"],
    } as unknown as SchematicStationIndexEntry;

    const { fetch } = routeFetch((url) =>
      url.includes("tmix")
        ? new Response(CALLS_BODY, { status: 200 })
        : new Response(
            JSON.stringify([
              {
                line: "5",
                direction: 0,
                nextTrains: [5],
              },
            ]),
            { status: 200 },
          ),
    );

    const cards = await Effect.runPromise(
      createGenericStationsSource({
        agencyId: "milton",
        stations: [station],
        feeds: [
          miltonFeed,
          {
            kind: "station_departures",
            url: "https://other.feed/departures/{stopId}",
            format: "json",
          },
        ],
        fetch,
        routeType: "bus",
      }).fetchByIds({ stationIds: ["interchange-station"] }),
    );

    expect(cards[0]?.arrivals.length).toBeGreaterThan(0);
  });

  it("caps station subrequests to the budget when a station has many platforms", async () => {
    const manyPlatforms = Array.from({ length: 50 }, (_, i) => `MI_PLATFORM_${i}`);
    const station = {
      id: "large-station",
      name: "Large Terminal",
      lines: ["5"],
      platformIds: manyPlatforms,
    } as unknown as SchematicStationIndexEntry;

    const { fetch, calls } = routeFetch(() => new Response(CALLS_BODY, { status: 200 }));
    const warn = vi.spyOn(logger, "warn");
    await Effect.runPromise(
      createGenericStationsSource({
        agencyId: "milton",
        stations: [station],
        feeds: [miltonFeed],
        fetch,
        routeType: "bus",
      }).fetchByIds({ stationIds: ["large-station"] }),
    );

    expect(calls.length).toBe(TMIX_MAX_SUBREQUESTS);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("station subrequest budget reached"),
      expect.objectContaining({ dropped: 10, requested: 50 }),
    );
    warn.mockRestore();
  });
});
