import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildPassioArchive, passioPatternIndex } from "~/infrastructure/gtfs/passioArchive";
import {
  buildSamsaraStationsArchive,
  samsaraStationIndex,
} from "~/infrastructure/gtfs/samsaraStationsArchive";
import type { SeedRow } from "~/infrastructure/storage/surfaceStore/seedSync";
import {
  BOARD_READ_DAYS,
  createStationDataRefresher,
  PLAN_FILE,
  STATION_DATA_CATALOG,
  type StationDataStore,
} from "../../scripts/lib/station-data-refresh";
import { stationDataPaths } from "../../scripts/publish-schedule-refresh";
import {
  formatRefreshSummary,
  HELD_BACK_EXIT,
  refreshExitCode,
  refreshScheduleAssets,
} from "../../scripts/refresh-schedule-assets";
import { makeTestProvider } from "../helpers/agency-fixtures";
import { gtfsZip } from "../helpers/gtfsArchive";
import { boards, indexed, manifests, plain, schematic, STOPS } from "../helpers/indexed-agencies";

const NOW = Date.parse("2026-12-22T09:00:00Z");
const DAY = 86_400_000;

vi.mock("~/agencies/agencyCatalog", async () => {
  const { manifests, schematic } = await import("../helpers/indexed-agencies");
  return {
    agencyCatalog: Object.values(manifests).map((manifest) => ({
      manifest,
      schematic: schematic(),
    })),
  };
});

/** One bus route calling at the given stops; `clock` changes the bytes but not the network. */
const feed = (stops = STOPS, clock = "08:00:00") =>
  Buffer.from(
    gtfsZip({
      "routes.txt": "route_id,route_short_name,route_long_name,route_type\nR,R,R,3\n",
      "trips.txt": "route_id,service_id,trip_id,trip_headsign,direction_id\nR,S,T,End,0\n",
      "stops.txt": `stop_id,stop_code,stop_name,stop_lat,stop_lon\n${stops
        .map((stop, index) => `${stop},${stop},Stop ${stop},43.${index + 1},-79.5\n`)
        .join("")}`,
      "stop_times.txt": `trip_id,stop_id,stop_sequence,arrival_time,departure_time\n${stops
        .map((stop, index) => `T,${stop},${index + 1},${clock},${clock}\n`)
        .join("")}`,
      "calendar.txt":
        "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nS,1,1,1,1,1,1,1,20260101,20271231\n",
    }),
  );

let root: string;
let stored: Map<string, { readonly feedHash: string; readonly tables: Map<string, SeedRow[]> }>;
let now: number;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "manifest-indexes-"));
  stored = new Map(
    Object.keys(manifests).map((id) => [id, { feedHash: "seeded", tables: new Map() }]),
  );
  now = NOW;
  for (const [id, manifest] of Object.entries(manifests)) {
    mkdirSync(join(root, "src/agencies", id), { recursive: true });
    writeFileSync(file(id, "manifest"), `${JSON.stringify(manifest, null, 2)}\n`);
    writeFileSync(file(id, "schematic"), `${JSON.stringify(schematic(), null, 2)}\n`);
  }
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const file = (id: string, kind: "manifest" | "schematic") =>
  join(root, "src/agencies", id, `${kind}.json`);
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const committed = () =>
  [
    ...Object.keys(manifests).flatMap((id) => [file(id, "manifest"), file(id, "schematic")]),
    join(root, STATION_DATA_CATALOG),
  ].map((path) => readFileSync(path, "utf8"));
const catalogEntry = (id: string) => readJson(join(root, STATION_DATA_CATALOG)).agencies[id];
const realtimeFeed = (id: string) => readJson(file(id, "manifest")).realtime.feeds[0];

/** A vendor roster naming each stop after the static feed's code. */
const roster = (stops = STOPS, prefix = "new") =>
  Response.json({
    topo: [
      {
        ligne: [{ idLigne: 1, mnemo: "R" }],
        pointArret: stops.map((stop, index) => ({
          idPointArret: (prefix === "new" ? 100 : 200) + index,
          stopCode: stop,
        })),
      },
    ],
  });

const run = async (
  archives: Record<string, Buffer>,
  vendor: () => Response = () => roster(),
  agencyIds?: readonly string[],
) => {
  const plan = new Map<string, Map<string, SeedRow[]>>();
  // Vendor documents are cached by URL, so each run asks its own.
  const vendorRun = Math.random().toString(36).slice(2);
  const providers = Object.values(manifests)
    .filter(({ id }) => archives[id])
    .map((manifest) =>
      makeTestProvider(
        manifest.id === indexed.id
          ? {
              ...manifest,
              realtime: {
                feeds: manifest.realtime!.feeds.map((item) => ({
                  ...item,
                  url: `${indexed.topology}/${vendorRun}`,
                })) as never,
              },
            }
          : manifest,
        schematic() as never,
      ),
    );
  const fetchArchives = vi.fn(async (config: { readonly id: string }) => ({
    buffers: [archives[config.id]!],
    failures: [],
  }));
  const result = await refreshScheduleAssets({
    root,
    providers,
    now,
    ...(agencyIds ? { agencyIds } : {}),
    fetchArchives,
    stationData: createStationDataRefresher({
      root,
      workDir: join(root, "work"),
      fetch: (async () => vendor()) as unknown as typeof fetch,
      log: { log: () => {}, warn: () => {} },
      store: () =>
        ({
          hasTopology: async (id) => stored.has(id),
          readMeta: async (id) =>
            stored.has(id) ? { feedHash: stored.get(id)!.feedHash, tableHashes: {} } : null,
          readTable: async (table, id) => stored.get(id)?.tables.get(table) ?? [],
        }) as StationDataStore,
      project: async (config, _archives, _path, topology) => {
        const tables = Object.entries(topology).map(([table, rows]) => ({
          table,
          rows: (rows as SeedRow[]).map((row) => ({ ...row, agency_id: config.id })),
        }));
        plan.set(config.id, new Map(tables.map(({ table, rows }) => [table, rows])));
        return tables;
      },
    }),
  });
  /** The D1 step, which follows a successful publish. */
  const writeD1 = () => {
    const path = join(root, "work", PLAN_FILE);
    let entries: { agencyId: string; feedHash: string; files: string[] }[] = [];
    try {
      entries = readFileSync(path, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    } catch {
      return [];
    }
    rmSync(path);
    for (const { agencyId, feedHash } of entries)
      stored.set(agencyId, { feedHash, tables: plan.get(agencyId)! });
    return entries;
  };
  const agency = (id: string) => result.agencies.find((item) => item.agencyId === id);
  return { result, agency, writeD1, fetchArchives };
};

describe("agencies whose manifest holds generated indexes", () => {
  it("publishes the indexes with the station data and queues one D1 write for both", async () => {
    const { result, agency, writeD1 } = await run({ [indexed.id]: feed() });

    expect(agency(indexed.id)?.changed).toEqual(["station data"]);
    expect(refreshExitCode(result)).toBe(0);
    expect(realtimeFeed(indexed.id).stopMap).toEqual(
      Object.fromEntries(STOPS.map((stop, index) => [stop, String(100 + index)])),
    );
    const [entry] = writeD1();
    expect(entry).toMatchObject({ feedHash: catalogEntry(indexed.id).feedHash });
    expect(entry!.files).toEqual(
      expect.arrayContaining([
        `src/agencies/${indexed.id}/manifest.json`,
        `src/agencies/${indexed.id}/schematic.json`,
      ]),
    );
  });

  it("changes no file when neither the feed nor the vendor roster changed", async () => {
    (await run({ [indexed.id]: feed() })).writeD1();
    const before = committed();

    const second = await run({ [indexed.id]: feed() });

    expect(second.agency(indexed.id)?.changed).toEqual([]);
    expect(committed()).toEqual(before);
    expect(second.writeD1()).toEqual([]);
  });

  it("follows a vendor roster that changed under an unchanged feed, without a D1 write", async () => {
    (await run({ [indexed.id]: feed() })).writeD1();

    const second = await run({ [indexed.id]: feed() }, () => roster(STOPS, "renumbered"));

    expect(second.agency(indexed.id)?.changed).toEqual(["station data"]);
    expect(realtimeFeed(indexed.id).stopMap.A).toBe("200");
    expect(second.writeD1()).toEqual([]);
  });

  it.each([
    ["fails", () => new Response("down", { status: 503 })],
    ["names a stop the static feed lacks", () => roster([...STOPS, "Z"])],
  ])(
    "keeps the committed data when the vendor lookup %s, and publishes the others",
    async (_case, vendor) => {
      const manifest = readFileSync(file(indexed.id, "manifest"), "utf8");

      const { result, agency, writeD1 } = await run(
        { [indexed.id]: feed(), [plain.id]: feed() },
        vendor,
      );

      expect(readFileSync(file(indexed.id, "manifest"), "utf8")).toBe(manifest);
      expect(catalogEntry(indexed.id)).toEqual({ failingSince: "2026-12-22" });
      expect(agency(indexed.id)?.heldBack).toContain("vendor lookup failed");
      expect(formatRefreshSummary(result).join("\n")).toContain("WARNING: held back");
      expect(writeD1().map(({ agencyId }) => agencyId)).toEqual([plain.id]);
    },
  );

  it("fails the job once a vendor lookup has failed for three weeks, dated from the first", async () => {
    const down = () => new Response("down", { status: 503 });
    expect(
      refreshExitCode((await run({ [indexed.id]: feed(), [plain.id]: feed() }, down)).result),
    ).toBe(0);

    now = NOW + 21 * DAY;
    const { result, agency } = await run({ [indexed.id]: feed(), [plain.id]: feed() }, down);

    expect(agency(indexed.id)?.heldBack).toContain("unreadable for 21 days");
    expect(refreshExitCode(result)).toBe(HELD_BACK_EXIT);

    await run({ [indexed.id]: feed() });
    expect(catalogEntry(indexed.id).failingSince).toBeUndefined();
  });

  it("holds back an index that collapsed", async () => {
    const before = readFileSync(file(indexed.id, "manifest"), "utf8");

    const { result, agency, writeD1 } = await run({ [indexed.id]: feed() }, () =>
      roster(STOPS.slice(0, 3)),
    );

    expect(agency(indexed.id)?.heldBack).toContain("manifest index stopMap fell from 6 to 3");
    expect(refreshExitCode(result)).toBe(HELD_BACK_EXIT);
    expect(readFileSync(file(indexed.id, "manifest"), "utf8")).toBe(before);
    expect(writeD1()).toEqual([]);
  });

  it("holds back an agency whose stations lost their platforms, though they stay listed", async () => {
    const before = readFileSync(file(plain.id, "schematic"), "utf8");

    const { result, agency, writeD1 } = await run({
      [plain.id]: feed(["A", "B", "X", "Y", "Z"]),
    });

    expect(agency(plain.id)?.heldBack).toContain("stations with platforms fell from 6 to 2");
    expect(refreshExitCode(result)).toBe(HELD_BACK_EXIT);
    expect(readFileSync(file(plain.id, "schematic"), "utf8")).toBe(before);
    expect(writeD1()).toEqual([]);
  });

  it("publishes a seasonal cut of an index", async () => {
    const { agency } = await run({ [indexed.id]: feed() }, () => roster(STOPS.slice(0, 5)));

    expect(agency(indexed.id)?.changed).toEqual(["station data"]);
    expect(Object.keys(realtimeFeed(indexed.id).stopMap)).toHaveLength(5);
  });
});

it("lets the job commit a manifest only where it generates indexes", () => {
  const providers = [indexed.id, plain.id].map((id) => makeTestProvider(manifests[id]));

  expect(stationDataPaths(providers)).toEqual([
    "src/agencies/indexed/schematic.json",
    "src/agencies/indexed/manifest.json",
    "src/agencies/plain/schematic.json",
  ]);
});

describe("a schedule built from station boards", () => {
  it("is read again only when its cadence is due", async () => {
    (await run({ [boards.id]: feed() })).writeD1();

    now = NOW + (BOARD_READ_DAYS - 1) * DAY;
    const early = await run({ [boards.id]: feed(STOPS, "09:00:00") });
    expect(early.fetchArchives).not.toHaveBeenCalled();
    expect(formatRefreshSummary(early.result).join("\n")).toContain("next read 2026-12-26");

    now = NOW + BOARD_READ_DAYS * DAY;
    expect((await run({ [boards.id]: feed() })).fetchArchives).toHaveBeenCalledOnce();
  });

  it("is read the next night when D1 did not take the last one, or when named", async () => {
    const first = await run({ [boards.id]: feed() });
    now = NOW + DAY;

    expect((await run({ [boards.id]: feed() })).fetchArchives).toHaveBeenCalledOnce();
    first.writeD1();
    expect(
      (await run({ [boards.id]: feed() }, undefined, [boards.id])).fetchArchives,
    ).toHaveBeenCalledOnce();
  });

  it("publishes nothing when only departure times changed", async () => {
    (await run({ [boards.id]: feed() })).writeD1();
    const before = committed();
    now = NOW + BOARD_READ_DAYS * DAY;

    const later = await run({ [boards.id]: feed(STOPS, "09:00:00") });

    expect(later.agency(boards.id)?.changed).toEqual([]);
    expect(committed()).toEqual(before);
    expect(later.writeD1()).toEqual([]);
  });
});

describe("indexes read back from an archive built here", () => {
  it("lists a Samsara roster's stations with their routes in published order", async () => {
    const station = (id: number, name: string, schedule: string[], related: string[]) => ({
      id,
      attributes: {
        Name: name,
        Timezone: "ET",
        Coordinates: { Latitude: "48.50", Longitude: "-81.25" },
        Schedule: schedule.map((Route) => ({ Route, Stop_No: null })),
        routes: { data: related.map((Name) => ({ attributes: { Name } })) },
      },
    });
    const archive = await buildSamsaraStationsArchive({
      feed: {
        url: "https://samsara.test/roster",
        samsaraStations: { timeZone: "America/Toronto" },
      },
      fetch: (async () =>
        Response.json({
          data: [station(7, 'Depot, "Main"', ["B", "A"], ["C"]), station(8, "Closed", [], [])],
          meta: { pagination: { total: 2 } },
        })) as unknown as typeof fetch,
    });

    expect(await samsaraStationIndex(archive)).toEqual({
      "7": { name: 'Depot, "Main"', lat: 48.5, lon: -81.25, routeIds: ["C", "B", "A"] },
      "8": { name: "Closed", lat: 48.5, lon: -81.25, routeIds: [] },
    });
  });

  it("maps Passio patterns to their public route and stops", async () => {
    const archive = await buildPassioArchive({
      feed: {
        url: "https://passio.test/topology",
        passio: { userId: "1", timeZone: "America/Toronto" },
      },
      fetch: (async () =>
        Response.json({
          stops: { s: { id: "s", name: "Central", latitude: 45, longitude: -74 } },
          routes: {
            a: ["7 Central", "#008800", 0, [1, "s", 0]],
            b: ["7 Central", "#008800", 1, [1, "s", 0], [2, "s", 0]],
          },
          routeShortNames: { a: "7", b: "7 Loop" },
          routePoints: { a: [[{ lat: "45", lng: "-74" }]], b: [[{ lat: "45", lng: "-74" }]] },
        })) as unknown as typeof fetch,
    });

    expect(await passioPatternIndex(archive)).toEqual({
      routeMap: { a: "7", b: "7" },
      stopRoutes: { s: ["a", "b"] },
    });
  });
});
