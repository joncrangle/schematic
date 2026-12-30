import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildSwivIndex,
  buildSwivIndexFromTopology,
} from "../../src/infrastructure/gtfs/swivIndex";
import {
  createSwivRealtimeSource,
  decodeSwivBoard,
  fetchSwivArrivals,
} from "../../src/infrastructure/realtime/cadavlSwiv/swivSource";
import { gtfsZip } from "../helpers/gtfsArchive";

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

  it("dashes a row past the feed's limit at its timetable time", () => {
    const rows = [row(at(14, 12)), row(at(19, 40), { horaireApplicable: at(19, 45) })];
    expect(
      decodeSwivBoard(board(rows), "stop-a", { ...feed, liveWithinMinutes: 60 }, now).arrivals,
    ).toMatchObject([
      { predictedTime: now + 12 * 60_000, isRealtime: true },
      {
        predictedTime: now + 345 * 60_000,
        isRealtime: false,
        isTimetabled: true,
        dashedPastLimit: true,
      },
    ]);
  });

  it("keeps a very late bus live, though its estimate is past the limit", () => {
    const rows = [
      row(at(15, 50), { horaireApplicable: at(14, 10) }),
      row(at(15, 55), { horaireApplicable: at(13, 50) }),
    ];
    expect(
      decodeSwivBoard(board(rows), "stop-a", { ...feed, liveWithinMinutes: 60 }, now).arrivals,
    ).toMatchObject([
      { predictedTime: now + 110 * 60_000, isRealtime: true },
      { predictedTime: now + 115 * 60_000, isRealtime: true },
    ]);
  });

  it("marks only a row that was live as dashed by the limit", () => {
    const far = { horaireApplicable: at(19, 40), etatHoraire: 0 };
    const [arrival] = decodeSwivBoard(
      board([row(at(19, 40), far)]),
      "stop-a",
      { ...feed, liveWithinMinutes: 60 },
      now,
    ).arrivals;
    expect(arrival).toMatchObject({ isRealtime: false, isTimetabled: true });
    expect(arrival).not.toHaveProperty("dashedPastLimit");
  });

  it("drops departed rows", () => {
    const extra = { horaire: at(13, 58) };

    expect(decodeSwivBoard(board([row(at(14, 12), extra)]), "s", feed, now).arrivals).toEqual([]);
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

  it("reads every route's nearest stop before any route's second when the budget is short", async () => {
    const { fetch, urls } = serve(() => json(board([row(at(14, 12))])));
    const result = await fetchSwivArrivals(
      { ...feed, url: "https://swiv-short-budget.example.test/restWS" },
      {
        fetch,
        now: () => now,
        maxSubrequests: 2,
        stopIds: new Set(["stop-a", "stop-b", "stop-c"]),
        stopIdsByRoute: new Map([
          ["R1", new Set(["stop-a", "stop-b"])],
          ["R2", new Set(["stop-c"])],
        ]),
      },
    );
    expect(result.partial).toBe(true);
    expect(urls.map((url) => url.split("/").at(-1))).toEqual(["101", "103"]);
  });

  it("reads each board of a stop SWIV splits in two, listing a shared call once", async () => {
    const { fetch } = serve((url) =>
      json(board([row(at(14, 12)), ...(url.endsWith("/104") ? [row(at(14, 20))] : [])])),
    );
    const result = await fetchSwivArrivals(
      {
        ...feed,
        url: "https://swiv-split.example.test/restWS",
        stopMap: { "stop-a": ["101", "104"] },
      },
      { fetch, now: () => now, stopIds: new Set(["stop-a"]) },
    );
    expect(result.arrivals.map((a) => a.predictedTime - now)).toEqual([12 * 60_000, 20 * 60_000]);
  });

  it("marks the read partial when every stop has no seeded board", async () => {
    const stopIds = ["stop-new"];

    const { fetch } = serve(() => json(board([row(at(14, 12))])));
    const result = await fetchSwivArrivals(
      { ...feed, url: "https://swiv-unmapped.example.test/restWS" },
      { fetch, now: () => now, stopIds: new Set(stopIds) },
    );
    expect(result.partial).toBe(true);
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

  it("stops serving a fleet that has not moved for ten minutes", async () => {
    let time = now;
    let lat = 45.1;
    const { fetch } = serve(() => json(fleet(lat)));
    const slug = "frozen";
    expect((await snapshotOf(slug, fetch, () => time))._tag).toBe("Success");
    time += 11 * 60_000;

    expect((await snapshotOf(slug, fetch, () => time))._tag).toBe("Failure");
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

  it("fails a stop-scoped snapshot when every board fails, so last departures stay", async () => {
    const { fetch } = serve((url) =>
      url.endsWith("/topo/vehicules") ? json(fleet(45.1)) : new Response("", { status: 503 }),
    );
    const outcome = await snapshotOf("boards-down", fetch, () => now, {
      stopIds: new Set(["stop-a"]),
    });
    expect(outcome._tag).toBe("Failure");
  });

  it.each([{ name: "one of the stops", stopIds: ["stop-a", "stop-new"] }])(
    "marks the read partial when $name has no seeded board",
    async ({ stopIds }) => {
      const { fetch } = serve(() => json(board([row(at(14, 12))])));
      const result = await fetchSwivArrivals(
        { ...feed, url: "https://swiv-unmapped.example.test/restWS" },
        { fetch, now: () => now, stopIds: new Set(stopIds) },
      );
      expect(result.partial).toBe(true);
    },
  );
});

describe("SWIV seed index", () => {
  it("reads a topology larger than the live feed limit", async () => {
    const archive = gtfsZip({
      "stops.txt": "stop_id,stop_code\nstop-a,10\n",
      "routes.txt": "route_id\nR1\n",
      "trips.txt": "trip_id\n",
      "stop_times.txt": "trip_id\n",
    });
    const topology = JSON.stringify({
      topo: [
        {
          ligne: [{ idLigne: 7, mnemo: "R1" }],
          pointArret: [{ idPointArret: 101, stopCode: "10" }],
          libelleCE: "x".repeat(9 * 1024 * 1024),
        },
      ],
    });
    await expect(
      buildSwivIndex(feed, [archive], async () => new Response(topology)),
    ).resolves.toEqual({ stopMap: { "stop-a": "101" }, lineMap: { "7": "R1" } });
  });

  const topology = (mnemos: string[], stopCodes: string[]) => ({
    topo: [
      {
        ligne: mnemos.map((mnemo, i) => ({ idLigne: i + 1, mnemo })),
        pointArret: stopCodes.map((stopCode, i) => ({ idPointArret: 100 + i, stopCode })),
      },
    ],
  });
  const ids = Array.from({ length: 10 }, (_, i) => `s${i}`);
  const withoutCodes = {
    stopsByCode: new Map<string, string[]>(),
    stopIds: new Set(ids),
    routes: new Map([
      ["11", "1N"],
      ["7A", "7A"],
    ]),
  };

  it("joins a stop code several stops share to the one served, keeping every SWIV stop", () => {
    const pointArret = [
      { idPointArret: 1, stopCode: "21", mnemoPointArret: "0:21" },
      { idPointArret: 2, stopCode: "21", mnemoPointArret: "21" },
      { idPointArret: 3, stopCode: "42", mnemoPointArret: "49" },
      { idPointArret: 4, stopCode: "99", mnemoPointArret: "99" },
    ];
    const ids = {
      stopsByCode: new Map([
        ["21", ["0:21", "0:0:21"]],
        ["42", ["0:49", "0:42"]],
        ["99", ["0:99", "0:0:99"]],
      ]),
      stopIds: new Set<string>(),
      calledStopIds: new Set(["0:21", "0:49", "0:42"]),
      routes: new Map([["R1", "1"]]),
    };
    const body = { topo: [{ ligne: [{ idLigne: 7, mnemo: "1" }], pointArret }] };

    expect(buildSwivIndexFromTopology(body, ids).stopMap).toEqual({
      "0:21": ["1", "2"],
      "0:49": "3",
    });
  });

  it("joins a feed with no stop codes by stop id, and lines by short name or alias", () => {
    expect(
      buildSwivIndexFromTopology(
        topology(["1N", "7ANT", "25HS"], [...ids, "unlisted"]),
        withoutCodes,
        { lineAliases: { "7ANT": "7A" }, unmappedLines: ["25HS"] },
      ),
    ).toMatchObject({ lineMap: { "1": "11", "2": "7A" }, stopMap: { s0: "100", s9: "109" } });
  });

  it("fails when stop codes are evidently not stop ids, or a line joins nothing", () => {
    expect(() =>
      buildSwivIndexFromTopology(topology(["1N"], ["s0", "x", "y"]), withoutCodes),
    ).toThrow("do not match static stop ids");
    expect(() => buildSwivIndexFromTopology(topology(["25HS"], ids), withoutCodes)).toThrow(
      "missing from static feed",
    );
  });
});
