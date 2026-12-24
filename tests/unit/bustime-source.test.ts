import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { createGenericGtfsRealtimeSource } from "~/infrastructure/realtime/genericGtfsRealtimeSource";
import type { StaticSnapshot } from "~/domain/surface/topologySource";
import { blockTripKey } from "~/domain/surface/boarding";
const now = Date.parse("2027-01-01T12:00:00Z");
const topology: StaticSnapshot = { agencyId: "sample", generatedAt: now, routes: [] };
let serial = 0;
const source = (board: string, vehicleXml = "<buses></buses>", clock: () => number = () => now) =>
  createGenericGtfsRealtimeSource({
    agencyId: "sample",
    feeds: [{ kind: "bustime", format: "xml", url: `https://sample.test/bustime/${++serial}` }],
    now: clock,
    getSourceAgencyScope: () =>
      Effect.succeed({
        routeIds: new Set(["R7"]),
        stopIds: new Set(["P"]),
        stopsByCode: new Map([["0042", ["P"]]]),
      }),
    fetch: (async (input) =>
      new Response(String(input).includes("getBuses") ? vehicleXml : board, {
        headers: { Date: new Date(clock() - 10_000).toUTCString() },
      })) as typeof fetch,
  });
describe("BusTime XML", () => {
  it("joins public stop codes and retains only explicit vehicle-linked live countdowns", async () => {
    const s = source(
      "<stop><id>0042</id><pre><pt>3 MIN</pt><v>BUS</v><scheduled>false</scheduled><rn>R7</rn><fd>Taft &amp;amp; Downtown</fd></pre><pre><pt>5 MIN</pt><v>SCH</v><scheduled>true</scheduled><rn>R7</rn></pre></stop>",
    );
    const result = await Effect.runPromise(
      s.fetchRealtime(topology, { stopIds: new Set(["P"]), routeIds: new Set(["R7"]) }),
    );
    expect(result.arrivals).toEqual([
      expect.objectContaining({
        stopId: "P",
        routeId: "R7",
        vehicleId: "BUS",
        predictedTime: now + 170_000,
        isRealtime: true,
        headsign: "Taft & Downtown",
      }),
    ]);
  });
  it("keeps the other departures when one countdown is unreadable", async () => {
    const row = (label: string, bus: string) =>
      `<pre><pt>${label}</pt><v>${bus}</v><scheduled>false</scheduled><rn>R7</rn></pre>`;
    const result = await Effect.runPromise(
      source(
        `<stop><id>0042</id>${row("DELAYED", "A")}${row("APPROACHING", "B")}${row("1 MINS", "C")}</stop>`,
      ).fetchRealtime(topology, { stopIds: new Set(["P"]), routeIds: new Set(["R7"]) }),
    );
    expect(result.arrivals.map((arrival) => arrival.vehicleId)).toEqual(["B", "C"]);
    expect(result.partial).toBe(true);
  });
  it("does not poll predictions for vehicle-only consumers", async () => {
    const result = await Effect.runPromise(
      source(
        "malformed",
        "<buses><bus><id>BUS</id><rt>R7</rt><lat>52</lat><lon>-113</lon><dn>N</dn></bus></buses>",
      ).fetchRealtime(topology, { vehiclesOnly: true }),
    );
    expect(result).toMatchObject({
      partial: false,
      arrivals: [],
      vehicles: [{ vehicleId: "BUS", routeId: "R7", latitude: 52, longitude: -113 }],
    });
  });
  it("reads a stop with no service scheduled as quiet, not unread", async () => {
    const result = await Effect.runPromise(
      source(
        "<stop><id>0042</id><noPredictionMessage>No service scheduled</noPredictionMessage></stop>",
      ).fetchRealtime(topology, { stopIds: new Set(["P"]), routeIds: new Set(["R7"]) }),
    );
    expect(result).toMatchObject({ partial: false, arrivals: [] });
  });
  it("keeps failed predictions partial instead of claiming a complete empty result", async () => {
    const result = await Effect.runPromise(
      source("<html>error</html>").fetchRealtime(topology, {
        stopIds: new Set(["P"]),
        routeIds: new Set(["R7"]),
      }),
    );
    expect(result).toMatchObject({ partial: true, arrivals: [] });
  });
});

it("keeps cached countdowns anchored to the original response", async () => {
  let instant = now;
  const s = source(
    "<stop><id>0042</id><pre><pt>3 MIN</pt><v>BUS</v><scheduled>false</scheduled><rn>R7</rn></pre></stop>",
    "<buses></buses>",
    () => instant,
  );
  const filter = { stopIds: new Set(["P"]), routeIds: new Set(["R7"]) };
  const first = await Effect.runPromise(s.fetchRealtime(topology, filter));
  instant += 10_000;
  const second = await Effect.runPromise(s.fetchRealtime(topology, filter));
  expect(second.arrivals[0].predictedTime).toBe(first.arrivals[0].predictedTime);
});
it("matches compact route codes to spaced timetable route ids", async () => {
  const asked: string[] = [];
  const result = await Effect.runPromise(
    createGenericGtfsRealtimeSource({
      agencyId: "sample",
      feeds: [
        {
          kind: "bustime",
          format: "xml",
          url: `https://sample.test/bustime/${++serial}`,
          routeCodes: "compact",
        },
      ],
      now: () => now,
      getSourceAgencyScope: () =>
        Effect.succeed({
          routeIds: new Set(["Sy 54"]),
          stopIds: new Set(["P"]),
          stopsByCode: new Map([["0042", ["P"]]]),
        }),
      fetch: (async (input) => {
        asked.push(String(input));
        return new Response(
          String(input).includes("getBuses")
            ? "<buses><bus><id>BUS</id><rt>SY54</rt><lat>43</lat><lon>-76</lon><dn>N</dn></bus></buses>"
            : "<stop><id>0042</id><pre><pt>3 MIN</pt><v>BUS</v><scheduled>false</scheduled><rn>SY54</rn></pre></stop>",
          { headers: { Date: new Date(now).toUTCString() } },
        );
      }) as typeof fetch,
    }).fetchRealtime(topology, { stopIds: new Set(["P"]), routeIds: new Set(["Sy 54"]) }),
  );
  expect(asked.find((url) => url.includes("getStopPredictions"))).toContain("route=SY54&");
  expect(result.vehicles).toEqual([expect.objectContaining({ routeId: "Sy 54" })]);
  expect(result.arrivals).toEqual([expect.objectContaining({ routeId: "Sy 54" })]);
});
it("serves DUE on canonical station platforms", async () => {
  const { createGenericStationsSource } =
    await import("~/infrastructure/realtime/genericStationsSource");
  const stations = createGenericStationsSource({
    agencyId: "sample",
    routeType: "bus",
    now: () => now,
    feeds: [{ kind: "bustime", format: "xml", url: `https://station.test/${++serial}` }],
    stations: [
      {
        id: "hub",
        name: "Hub",
        lat: 52,
        lon: -113,
        lines: ["R7"],
        platformIds: ["P"],
        departureRouteIds: ["R7"],
      },
    ],
    getSourceAgencyScope: () =>
      Effect.succeed({
        routeIds: new Set(["R7"]),
        stopIds: new Set(["P"]),
        stopsByCode: new Map([["0042", ["P"]]]),
      }),
    fetch: (async () =>
      new Response(
        `<stop><id>0042</id><pre><pt>${"DUE"}</pt><v>BUS</v><scheduled>false</scheduled><rn>R7</rn></pre></stop>`,
        { headers: { Date: new Date(now).toUTCString() } },
      )) as typeof fetch,
  });
  const [station] = await Effect.runPromise(stations.fetchByIds({ stationIds: ["hub"] }));
  expect(station.arrivals).toEqual([expect.objectContaining({ times: [now + 30_000] })]);
  expect(station.arrivalsStale ?? false).toBe(false);
});

describe("BusTime JSON", () => {
  const observed = Date.parse("2027-01-01T17:00:00Z"); // 12:00 in New York
  const call = (overrides: Record<string, unknown>) => ({
    tmstmp: "20270101 11:59",
    typ: "A",
    stpid: "0042",
    vid: "BUS",
    rt: "R7",
    des: "Downtown",
    prdtm: "20270101 12:07",
    prdctdn: "7",
    tablockid: "B1",
    stst: 43_200,
    stsd: "2027-01-01",
    dyn: 0,
    ...overrides,
  });
  const jsonSource = (
    reply: (url: URL) => unknown,
    requested: URL[] = [],
    { clock = observed, lookupFails = false } = {},
  ) =>
    createGenericGtfsRealtimeSource({
      agencyId: "sample",
      feeds: [
        {
          kind: "bustime",
          format: "json",
          url: `https://sample.test/proxy/${++serial}`,
          methodParameter: "action",
          timeZone: "America/New_York",
          stopsPerRequest: 2,
          routesPerRequest: 2,
          tripJoin: "block-start",
        },
      ],
      now: () => clock,
      getSourceAgencyScope: () =>
        Effect.succeed({
          routeIds: new Set(["R7", "R8", "R9"]),
          stopIds: new Set(["P", "Q", "S"]),
          stopsByCode: new Map([
            ["0042", ["P"]],
            ["0043", ["Q"]],
            ["0044", ["S"]],
          ]),
        }),
      getTripsByBlockStart: (requests) =>
        lookupFails
          ? Effect.fail(new Error("storage unavailable"))
          : Effect.succeed(
              new Map(
                requests
                  .filter((wanted) => wanted.blockId === "B1")
                  .map((wanted) => [blockTripKey(wanted), { tripId: "static-1", directionId: 1 }]),
              ),
            ),
      fetch: (async (input) => {
        const url = new URL(String(input));
        requested.push(url);
        return Response.json(
          { "bustime-response": reply(url) },
          { headers: { Date: new Date(clock).toUTCString() } },
        );
      }) as typeof fetch,
    });
  const filter = { stopIds: new Set(["P", "Q", "S"]), routeIds: new Set(["R7"]) };

  it("batches stop codes and joins only vehicle-linked calls the bus still serves", async () => {
    const requested: URL[] = [];
    const result = await Effect.runPromise(
      jsonSource((url) => {
        if (url.searchParams.get("action") === "getvehicles")
          return { error: [{ rt: "R7", msg: "No data found for parameter" }] };
        return url.searchParams.get("stpid") === "0042,0043"
          ? {
              prd: [
                call({}),
                call({ vid: "", prdtm: "20270101 12:20" }),
                call({ dyn: 1 }),
                call({ flagstop: 2 }),
                call({ typ: "D", prdctdn: "DUE", prdtm: "20270101 11:59" }),
              ],
              error: [{ stpid: "0043", msg: "No service scheduled" }],
            }
          : { error: [{ stpid: "0044", msg: "No arrival times" }] };
      }, requested).fetchRealtime(topology, filter),
    );
    expect(requested.map((url) => url.search).sort()).toEqual([
      "?action=getpredictions&stpid=0042,0043",
      "?action=getpredictions&stpid=0044",
      "?action=getvehicles&rt=R7",
    ]);
    expect(result.partial).toBe(false);
    expect(result.arrivals).toEqual([
      expect.objectContaining({
        tripId: "static-1",
        directionId: 1,
        stopId: "P",
        vehicleId: "BUS",
        predictedTime: observed + 420_000,
        isRealtime: true,
      }),
      expect.objectContaining({
        tripId: "static-1",
        departureConfirmed: true,
        predictedTime: observed + 30_000,
      }),
    ]);
  });

  const oneStop = { stopIds: new Set(["P"]), routeIds: new Set(["R7"]) };

  it.each([
    ["beside another stop's calls", [call({})], false],
    ["with no stop answering", [], true],
  ])("reads a stop with no data %s", async (_name, prd, partial) => {
    const read = jsonSource((url) =>
      url.searchParams.get("action") === "getvehicles"
        ? { vehicle: [] }
        : { prd, error: [{ stpid: "0043", msg: "No data found for parameter" }] },
    ).fetchRealtime(topology, { stopIds: new Set(["P", "Q"]), routeIds: new Set(["R7"]) });
    const result = await Effect.runPromise(read.pipe(Effect.orElseSucceed(() => undefined)));
    expect(result?.partial ?? true).toBe(partial);
  });

  it.each([
    ["no block fields", { tablockid: "" }],
    ["a delay flag", { dly: true }],
  ])("drops a prediction with %s and keeps the read partial", async (_name, overrides) => {
    const result = await Effect.runPromise(
      jsonSource(() => ({
        prd: [call({}), call({ vid: "OTHER", ...overrides })],
        vehicle: [],
      })).fetchRealtime(topology, oneStop),
    );
    expect(result.partial).toBe(true);
    expect(result.arrivals.map((arrival) => arrival.vehicleId)).toEqual(["BUS"]);
  });

  it("keeps predictions under vendor identities when the trip lookup fails", async () => {
    const result = await Effect.runPromise(
      jsonSource(() => ({ prd: [call({})], vehicle: [] }), [], { lookupFails: true }).fetchRealtime(
        topology,
        oneStop,
      ),
    );
    expect(result.partial).toBe(true);
    expect(result.arrivals).toEqual([
      expect.objectContaining({ tripId: "bustime:R7:B1:43200", directionInferred: true }),
    ]);
  });

  it.each([
    ["first", "2027-11-07T05:55:00Z", "2027-11-07T06:05:00Z"],
    ["second", "2027-11-07T06:02:00Z", "2027-11-07T06:05:00Z"],
  ])("reads repeated fall-back times seen in the %s hour", async (_name, seen, expected) => {
    const clock = Date.parse(seen);
    const tmstmp = clock < Date.parse("2027-11-07T06:00:00Z") ? "20271107 01:54" : "20271107 01:01";
    const result = await Effect.runPromise(
      jsonSource(() => ({ prd: [call({ tmstmp, prdtm: "20271107 01:05" })], vehicle: [] }), [], {
        clock,
      }).fetchRealtime(topology, oneStop),
    );
    expect(result.arrivals.map((arrival) => arrival.predictedTime)).toEqual([Date.parse(expected)]);
  });

  it("rejects a read whose every request reports an API error", async () => {
    await expect(
      Effect.runPromise(
        jsonSource(() => ({ error: [{ msg: "Maximum number exceeded" }] })).fetchRealtime(
          topology,
          filter,
        ),
      ),
    ).rejects.toThrow();
  });

  it("batches vehicle routes and drops fixes older than five minutes", async () => {
    const requested: URL[] = [];
    const fix = { vid: "BUS", rt: "R7", lat: "28.0", lon: "-82.0", hdg: "90" };
    const result = await Effect.runPromise(
      jsonSource(
        (url) =>
          url.searchParams.get("rt") === "R7,R8"
            ? {
                vehicle: [
                  {
                    ...fix,
                    tmstmp: "20270101 11:59",
                    tablockid: "B1",
                    stst: 43_200,
                    stsd: "2027-01-01",
                  },
                  { ...fix, vid: "OLD", tmstmp: "20270101 11:40" },
                ],
                error: [{ rt: "R8", msg: "No data found for parameter" }],
              }
            : { error: [{ rt: "R9", msg: "No data found for parameter" }] },
        requested,
      ).fetchRealtime(topology, { vehiclesOnly: true }),
    );
    expect(requested).toHaveLength(2);
    expect(result).toMatchObject({
      partial: false,
      vehicles: [
        {
          vehicleId: "BUS",
          tripId: "static-1",
          directionId: 1,
          bearing: 90,
          timestamp: observed - 60_000,
        },
      ],
    });
    expect(result.vehicles).toHaveLength(1);
  });

  it.each([["a stop the reply omits", undefined]])(
    "keeps a read with %s partial",
    async (_name, error) => {
      const result = await Effect.runPromise(
        jsonSource(() => ({ prd: [call({})], ...(error ? { error: [error] } : {}) })).fetchRealtime(
          topology,
          { stopIds: new Set(["P", "Q"]), routeIds: new Set(["R7"]) },
        ),
      );
      expect(result.partial).toBe(true);
      expect(result.arrivals).toHaveLength(1);
    },
  );
});
