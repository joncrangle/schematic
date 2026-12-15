import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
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
    expect(decodeSwivBoard(board([row(at(14, 12))]), "stop-a", feed, now)).toMatchObject([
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
      decodeSwivBoard(board([row(at(0, 5), { horaireApplicable: at(0, 5) })]), "s", feed, late)[0]
        ?.predictedTime,
    ).toBe(late + 15 * 60_000);
  });

  it.each([
    { name: "struck-out", extra: { etatPassage: 1 } },
    { name: "unpredicted", extra: { etatPassage: 2 } },
    { name: "departed", extra: { horaire: at(13, 50) } },
  ])("drops $name rows", ({ extra }) => {
    expect(decodeSwivBoard(board([row(at(14, 12), extra)]), "s", feed, now)).toEqual([]);
  });

  it("marks boxed times as not live", () => {
    expect(
      decodeSwivBoard(board([row(at(14, 12), { etatHoraire: 0 })]), "s", feed, now)[0]?.isRealtime,
    ).toBe(false);
  });

  it("skips lines outside the seeded map", () => {
    expect(decodeSwivBoard(board([row(at(14, 12))], 99), "s", feed, now)).toEqual([]);
  });

  it("rejects an unrecognized document instead of clearing departures", () => {
    expect(() => decodeSwivBoard({ error: "x" }, "s", feed, now)).toThrow();
  });
});

describe("SWIV fetches", () => {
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

  it("fails when every board read fails, so the card stays stale", async () => {
    const { fetch } = serve(() => new Response("oops", { status: 503 }));
    await expect(
      fetchSwivArrivals(
        { ...feed, url: "https://swiv-down.example.test/restWS" },
        { fetch, now: () => now, stopIds: new Set(["stop-a"]) },
      ),
    ).rejects.toThrow();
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
        vehicles: [{ vehicleId: "5", routeId: "R2", bearing: 90, speed: 10, timestamp: now }],
      },
    });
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
