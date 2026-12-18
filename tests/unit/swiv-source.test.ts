import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSwivIndexFromTopology } from "../../src/infrastructure/gtfs/swivIndex";
import {
  createSwivRealtimeSource,
  decodeSwivBoard,
  fetchSwivArrivals,
} from "../../src/infrastructure/realtime/cadavlSwiv/swivSource";

// 2026-03-02 14:00 in America/Chicago (CST, UTC-6).
const now = Date.parse("2026-03-02T20:00:00Z");
const at = (hh: number, mm: number) => (hh * 3600 + mm * 60) as number;
const feed = {
  kind: "cadavl_swiv" as const,
  format: "json" as const,
  url: "https://swiv.example.test/restWS",
  timeZone: "America/Chicago",
  stopMap: { "stop-a": "101", "stop-b": "102", "stop-c": "103" },
  lineMap: { "7": "R1", "8": "R2" },
};
const row = (horaire: number, extra: Record<string, unknown> = {}) => ({
  idHoraire: horaire,
  etatHoraire: 1,
  etatPassage: 0,
  horaire,
  horaireApplicable: at(14, 10),
  ...extra,
});
const board = (rows: unknown[], idLigne = 7) => ({
  listeHoraires: [{ idLigne, destination: [{ libelle: "Central  Station", horaires: rows }] }],
});

describe("SWIV stop boards", () => {
  it("reads predicted and scheduled seconds after local midnight", () => {
    expect(decodeSwivBoard(board([row(at(14, 12))]), "stop-a", feed, now).arrivals).toMatchObject([
      {
        routeId: "R1",
        stopId: "stop-a",
        predictedTime: now + 12 * 60_000,
        delaySeconds: 120,
        isRealtime: true,
        headsign: "Central Station",
      },
    ]);
  });

  it("places an after-midnight time on the next day", () => {
    const late = Date.parse("2026-03-03T05:50:00Z"); // 23:50 local
    expect(
      decodeSwivBoard(board([row(at(0, 5), { horaireApplicable: at(0, 5) })]), "s", feed, late)
        .arrivals[0]?.predictedTime,
    ).toBe(late + 15 * 60_000);
  });

  it.each([
    { name: "struck-out", extra: { etatPassage: 1 } },
    { name: "unpredicted", extra: { etatPassage: 2 } },
    { name: "departed", extra: { horaire: at(13, 58) } },
  ])("drops $name rows", ({ extra }) => {
    expect(decodeSwivBoard(board([row(at(14, 12), extra)]), "s", feed, now).arrivals).toEqual([]);
  });

  it("marks boxed times as not live", () => {
    expect(
      decodeSwivBoard(board([row(at(14, 12), { etatHoraire: 0 })]), "s", feed, now).arrivals[0]
        ?.isRealtime,
    ).toBe(false);
  });

  it("marks a board naming a line outside the seeded map partial", () => {
    expect(decodeSwivBoard(board([row(at(14, 12))], 99), "s", feed, now)).toEqual({
      arrivals: [],
      partial: true,
    });
  });

  it("rejects a board whose every time is long past instead of reading it as quiet", () => {
    expect(() =>
      decodeSwivBoard(board([row(at(13, 40)), row(at(13, 50))]), "s", feed, now),
    ).toThrow();
  });

  it("rejects an unrecognized document instead of clearing departures", () => {
    expect(() => decodeSwivBoard({ error: "x" }, "s", feed, now)).toThrow();
  });
});

describe("SWIV fetches", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  const serve = (handler: (url: string) => Response) => {
    const urls: string[] = [];
    const fetch = (async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      urls.push(url);
      return handler(url);
    }) as typeof globalThis.fetch;
    return { fetch, urls };
  };
  const json = (body: unknown) => Response.json(body);

  it("reads only the requested stops' boards, never the whole network", async () => {
    const { fetch, urls } = serve(() => json(board([row(at(14, 12))])));
    const result = await fetchSwivArrivals(
      { ...feed, url: "https://swiv-scope.example.test/restWS" },
      { fetch, now: () => now, stopIds: new Set(["stop-b"]) },
    );
    expect({ urls, partial: result.partial, stops: result.arrivals.map((a) => a.stopId) }).toEqual({
      urls: ["https://swiv-scope.example.test/restWS/horaires/pta/102"],
      partial: false,
      stops: ["stop-b"],
    });
  });

  it("marks the read partial when the request budget truncates it", async () => {
    const { fetch, urls } = serve(() => json(board([row(at(14, 12))])));
    const result = await fetchSwivArrivals(
      { ...feed, url: "https://swiv-budget.example.test/restWS" },
      {
        fetch,
        now: () => now,
        stopIds: new Set(["stop-a", "stop-b", "stop-c"]),
        maxSubrequests: 2,
      },
    );
    expect({ requests: urls.length, partial: result.partial }).toEqual({
      requests: 2,
      partial: true,
    });
  });

  it.each([
    { name: "an upstream error", slug: "down", response: () => new Response("", { status: 503 }) },
    { name: "malformed JSON", slug: "garbled", response: () => new Response('{"listeHoraires":[') },
  ])("fails when every board read hits $name", async ({ slug, response }) => {
    const { fetch } = serve(response);
    await expect(
      fetchSwivArrivals(
        { ...feed, url: `https://swiv-${slug}.example.test/restWS` },
        { fetch, now: () => now, stopIds: new Set(["stop-a"]) },
      ),
    ).rejects.toThrow();
  });

  it("keeps the boards that answered and marks the read partial when one fails", async () => {
    const { fetch } = serve((url) =>
      url.endsWith("/102") ? new Response("", { status: 503 }) : json(board([row(at(14, 12))])),
    );
    const result = await fetchSwivArrivals(
      { ...feed, url: "https://swiv-one-down.example.test/restWS" },
      { fetch, now: () => now, stopIds: new Set(["stop-a", "stop-b"]) },
    );
    expect({ partial: result.partial, stops: result.arrivals.map((a) => a.stopId) }).toEqual({
      partial: true,
      stops: ["stop-a"],
    });
  });

  it.each([
    { name: "one of the stops", stopIds: ["stop-a", "stop-new"] },
    { name: "every stop", stopIds: ["stop-new"] },
  ])("marks the read partial when $name has no seeded board", async ({ stopIds }) => {
    const { fetch } = serve(() => json(board([row(at(14, 12))])));
    const result = await fetchSwivArrivals(
      { ...feed, url: "https://swiv-unmapped.example.test/restWS" },
      { fetch, now: () => now, stopIds: new Set(stopIds) },
    );
    expect(result.partial).toBe(true);
  });

  it("serves the network snapshot from the vehicle document alone", async () => {
    const { fetch, urls } = serve(() =>
      json({
        vehicule: [
          {
            id: 5,
            localisation: { lat: 45.1, lng: -90.2, cap: 90 },
            conduite: { idLigne: 8, vitesse: 36 },
          },
          { id: 6, localisation: { lat: 45.2, lng: -90.3, cap: 0 }, conduite: { idLigne: 0 } },
        ],
      }),
    );
    const snapshot = await Effect.runPromise(
      createSwivRealtimeSource({
        fetch,
        now: () => now,
        agencyId: "fictional",
        feed: { ...feed, url: "https://swiv-fleet.example.test/restWS" },
      }).fetchRealtime({ routes: [] } as never),
    );
    expect({ urls, snapshot }).toMatchObject({
      urls: ["https://swiv-fleet.example.test/restWS/topo/vehicules"],
      snapshot: {
        partial: false,
        arrivals: [],
        vehicles: [
          { vehicleId: "5", routeId: "R2", bearing: 90, speed: 10, timestamp: now },
          { vehicleId: "6", routeId: "", timestamp: now },
        ],
      },
    });
  });

  const snapshotOf = (
    slug: string,
    fetch: typeof globalThis.fetch,
    clock = () => now,
    options: { stopIds?: ReadonlySet<string> } = {},
    feedOverride: Partial<typeof feed> = {},
  ) =>
    Effect.runPromise(
      Effect.result(
        createSwivRealtimeSource({
          fetch,
          now: clock,
          agencyId: "fictional",
          feed: { ...feed, ...feedOverride, url: `https://swiv-${slug}.example.test/restWS` },
        }).fetchRealtime({ routes: [] } as never, options),
      ),
    );
  const fleet = (lat: number) => ({
    vehicule: [
      { id: 5, localisation: { lat, lng: -90.2 }, conduite: { idLigne: 7 } },
      { id: 6, localisation: { lat: 45.2, lng: -90.3 }, conduite: { idLigne: 8 } },
    ],
  });

  it("fails a stop-scoped snapshot when every board fails, so last departures stay", async () => {
    const { fetch } = serve((url) =>
      url.endsWith("/topo/vehicules") ? json(fleet(45.1)) : new Response("", { status: 503 }),
    );
    const outcome = await snapshotOf("boards-down", fetch, () => now, {
      stopIds: new Set(["stop-a"]),
    });
    expect(outcome._tag).toBe("Failure");
  });

  it("keeps departures and marks the snapshot partial when only the vehicle read fails", async () => {
    const { fetch } = serve((url) =>
      url.endsWith("/topo/vehicules")
        ? new Response("", { status: 503 })
        : json(board([row(at(14, 12))])),
    );
    const outcome = await snapshotOf("fixes-down", fetch, () => now, {
      stopIds: new Set(["stop-a"]),
    });
    expect(outcome).toMatchObject({
      _tag: "Success",
      success: { partial: true, vehicles: [], arrivals: [{ stopId: "stop-a" }] },
    });
  });

  it.each([
    {
      name: "stops serving a fleet that has not moved for ten minutes",
      moves: false,
      tag: "Failure",
    },
    { name: "keeps serving a fleet in which one bus moved", moves: true, tag: "Success" },
  ])("$name", async ({ moves, tag }) => {
    let time = now;
    let lat = 45.1;
    const { fetch } = serve(() => json(fleet(lat)));
    const slug = moves ? "moving" : "frozen";
    expect((await snapshotOf(slug, fetch, () => time))._tag).toBe("Success");
    time += 11 * 60_000;
    if (moves) lat = 45.11;
    expect((await snapshotOf(slug, fetch, () => time))._tag).toBe(tag);
  });

  it("fits the largest cold read, edge cache calls included, in the Workers Free budget", async () => {
    let subrequests = 0;
    vi.stubGlobal("caches", {
      default: {
        match: async () => void subrequests++,
        put: async () => void subrequests++,
        delete: async () => {
          subrequests++;
          return true;
        },
      },
    });
    const stopIds = Array.from({ length: 40 }, (_, i) => `stop-${i}`);
    const stopMap = Object.fromEntries(stopIds.map((id, i) => [id, String(500 + i)]));
    const { fetch } = serve((url) => {
      subrequests++;
      return json(url.endsWith("/topo/vehicules") ? fleet(45.1) : board([row(at(14, 12))]));
    });
    const outcome = await snapshotOf(
      "cold",
      fetch,
      () => now,
      { stopIds: new Set(stopIds) },
      { stopMap: stopMap as never },
    );
    expect(outcome).toMatchObject({ _tag: "Success", success: { partial: true } });
    expect(subrequests).toBeLessThan(50);
  });

  it("fails the snapshot when the vehicle document cannot be read", async () => {
    const { fetch } = serve(() => new Response("oops", { status: 500 }));
    const outcome = await Effect.runPromise(
      Effect.result(
        createSwivRealtimeSource({
          fetch,
          now: () => now,
          agencyId: "fictional",
          feed: { ...feed, url: "https://swiv-fleet-down.example.test/restWS" },
        }).fetchRealtime({ routes: [] } as never),
      ),
    );
    expect(outcome._tag).toBe("Failure");
  });
});

describe("SWIV seed index", () => {
  const topo = (stopCode: string, mnemo = "R1") => ({
    topo: [
      {
        ligne: [{ idLigne: 7, mnemo }],
        pointArret: [{ idPointArret: 101, stopCode }],
      },
    ],
  });

  it("joins stop codes and line mnemonics to static identities", () => {
    expect(
      buildSwivIndexFromTopology(topo("C1"), new Map([["C1", ["stop-a"]]]), new Set(["R1"])),
    ).toEqual({ stopMap: { "stop-a": "101" }, lineMap: { "7": "R1" } });
  });

  it.each([
    { name: "a missing stop", code: "C9", stops: [["C1", ["stop-a"]]], mnemo: "R1" },
    { name: "an ambiguous stop", code: "C1", stops: [["C1", ["stop-a", "stop-b"]]], mnemo: "R1" },
    { name: "a missing route", code: "C1", stops: [["C1", ["stop-a"]]], mnemo: "R9" },
  ] as const)("fails the seed on $name", ({ code, stops, mnemo }) => {
    expect(() =>
      buildSwivIndexFromTopology(
        topo(code, mnemo),
        new Map(stops.map(([k, v]) => [k, [...v]])),
        new Set(["R1"]),
      ),
    ).toThrow();
  });
});
