import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  refreshAttention,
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
const feed = (stops = STOPS, clock = "08:00:00", named = (stop: string) => `Stop ${stop}`) =>
  Buffer.from(
    gtfsZip({
      "routes.txt": "route_id,route_short_name,route_long_name,route_type\nR,R,R,3\n",
      "trips.txt": "route_id,service_id,trip_id,trip_headsign,direction_id\nR,S,T,End,0\n",
      "stops.txt": `stop_id,stop_code,stop_name,stop_lat,stop_lon\n${stops
        .map((stop, index) => `${stop},${stop},${named(stop)},43.${index + 1},-79.5\n`)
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

  it("holds back an index that collapsed", async () => {
    const before = readFileSync(file(indexed.id, "manifest"), "utf8");

    const { result, agency, writeD1 } = await run({ [indexed.id]: feed() }, () =>
      roster(STOPS.slice(0, 3)),
    );

    expect(agency(indexed.id)?.heldBack).toContain("manifest index stopMap fell from 6 to 3");
    expect(refreshExitCode(result)).toBe(0);
    expect(readFileSync(file(indexed.id, "manifest"), "utf8")).toBe(before);
    expect(writeD1()).toEqual([]);
  });

  it("holds back an agency whose stations lost their platforms, though they stay listed", async () => {
    const before = readFileSync(file(plain.id, "schematic"), "utf8");

    const { result, agency, writeD1 } = await run({
      [plain.id]: feed(["A", "B", "X", "Y", "Z"]),
    });

    expect(agency(plain.id)?.heldBack).toContain("stations with platforms fell from 6 to 2");
    expect(refreshExitCode(result)).toBe(0);
    expect(readFileSync(file(plain.id, "schematic"), "utf8")).toBe(before);
    expect(writeD1()).toEqual([]);
  });

  /** The problems listed for a person after one night's run, which never fails over them. */
  const night = async (day: number, work: () => ReturnType<typeof run>) => {
    now = NOW + day * DAY;
    const { result } = await work();
    expect(refreshExitCode(result)).toBe(0);
    return refreshAttention(result, true).agencies.map(({ problem }) => problem);
  };
  const collapses = [
    {
      name: "a feed that lost most stations",
      broken: () => run({ [plain.id]: feed(["A", "B", "X", "Y", "Z"]) }),
      whole: () => run({ [plain.id]: feed() }),
    },
    {
      name: "a feed that matches no station",
      broken: () => run({ [plain.id]: feed(["U", "V", "W", "X", "Y", "Z"]) }),
      whole: () => run({ [plain.id]: feed() }),
    },
    {
      name: "a vendor roster that lost most stops",
      broken: () => run({ [indexed.id]: feed() }, () => roster(STOPS.slice(0, 3))),
      whole: () => run({ [indexed.id]: feed() }),
    },
  ];

  it.each(collapses)("lists the agency on the third night of $name", async ({ broken, whole }) => {
    (await whole()).writeD1();

    expect(await night(1, broken)).toEqual([]);
    expect(await night(2, broken)).toEqual([]);
    expect(await night(3, broken)).toEqual(["shrunk"]);
  });

  it.each(collapses)("counts again after one good night of $name", async ({ broken, whole }) => {
    (await whole()).writeD1();
    await night(1, broken);
    await night(2, whole);

    expect(await night(3, broken)).toEqual([]);
    expect(await night(4, broken)).toEqual([]);
    expect(await night(5, broken)).toEqual(["shrunk"]);
  });

  const moved = (stops: readonly string[]) => (stop: string) =>
    stops.includes(stop) ? `New name ${stop}` : `Stop ${stop}`;

  it("keeps a station whose stop was only renamed, and writes the link down", async () => {
    (await run({ [plain.id]: feed() })).writeD1();
    const before = readJson(file(plain.id, "schematic"));

    const { agency } = await run({ [plain.id]: feed(STOPS, "08:00:00", moved(STOPS)) });

    expect(agency(plain.id)?.heldBack).toBeUndefined();
    const after = readJson(file(plain.id, "schematic"));
    expect(after.stationIndex).toEqual(before.stationIndex);
    expect(after.stationAliases).toMatchObject({
      "stop:A:new name a": before.stationIndex[0].schematicId,
    });
  });

  it("keeps updating when a renamed stop is renamed or respelled again", async () => {
    (await run({ [plain.id]: feed() })).writeD1();
    const before = readJson(file(plain.id, "schematic")).stationIndex;

    for (const name of ["Union & 1st", "UNION / 1st", "駅前", "港"]) {
      const renamed = feed(STOPS, "08:00:00", (stop) => (stop === "A" ? name : `Stop ${stop}`));
      const { agency, writeD1 } = await run({ [plain.id]: renamed });
      expect(agency(plain.id)?.heldBack).toBeUndefined();
      writeD1();
    }

    expect(readJson(file(plain.id, "schematic")).stationIndex).toEqual(before);
  });

  it("drops a renamed stop's link once its ID moves to another place", async () => {
    (await run({ [plain.id]: feed() })).writeD1();
    const before = readJson(file(plain.id, "schematic")).stationIndex;
    (await run({ [plain.id]: feed(STOPS, "08:00:00", moved(["A"])) })).writeD1();

    (
      await run({
        [plain.id]: feed(STOPS, "08:00:00", (stop) =>
          stop === "A" ? "Elsewhere" : `Stop ${stop}`,
        ),
      })
    ).writeD1();
    // The same place under a third name is still the same stop.
    expect(readJson(file(plain.id, "schematic")).stationIndex).toEqual(before);

    // B now has the linked name, and A is another place.
    const swapped = ["B", "A", ...STOPS.slice(2)];
    const name = (stop: string) => ({ A: "Plaza", B: "Elsewhere" })[stop] ?? `Stop ${stop}`;
    await run({ [plain.id]: feed(swapped, "08:00:00", name) });
    const station = readJson(file(plain.id, "schematic")).stationIndex[0];
    expect(station.platformIds).toEqual([]);
  });

  it("does not follow a stop ID the operator gave to another place", async () => {
    (await run({ [plain.id]: feed() })).writeD1();

    const { agency } = await run({
      [plain.id]: feed([...STOPS].reverse(), "08:00:00", moved(STOPS)),
    });

    expect(agency(plain.id)?.heldBack).toContain("station identities");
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
