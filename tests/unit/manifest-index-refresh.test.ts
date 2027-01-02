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
import {
  concatBuffers,
  encodeFeed,
  encodeMessage,
  encodeString,
  encodeVarintField,
} from "../helpers/gtfs-rt-binary";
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
  /** A morning or daytime run, whose live feeds answer through `vendor` too. */
  daytime?: { readonly feeds?: readonly object[]; readonly live: (url: string) => Response },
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
          : ({
              ...manifest,
              ...(daytime?.feeds ? { realtime: { feeds: daytime.feeds } } : {}),
            } as never),
        schematic() as never,
      ),
    );
  const fetchArchives = vi.fn(async (config: { readonly id: string }) => ({
    buffers: [archives[config.id]!],
    failures: [],
  }));
  const logs: string[] = [];
  const result = await refreshScheduleAssets({
    root,
    providers,
    now,
    ...(agencyIds ? { agencyIds } : {}),
    stationDataOnly: daytime !== undefined,
    fetchArchives,
    stationData: createStationDataRefresher({
      root,
      workDir: join(root, "work"),
      fetch: (async (url: string) => daytime?.live(url) ?? vendor()) as unknown as typeof fetch,
      clock: () => now,
      log: { log: (line) => void logs.push(line), warn: () => {} },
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
  return { result, agency, writeD1, fetchArchives, logs };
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

describe("a smaller timetable that may be a real cut", () => {
  interface Route {
    readonly stops: readonly string[];
    /** Monday first. */
    readonly days?: string;
    readonly ended?: string;
    /** Dates off, as on a school break. */
    readonly off?: readonly string[];
    readonly mode?: number;
    readonly trips?: number;
  }
  type Network = Record<string, Route>;
  const BUS: Route = { stops: ["A", "B"] };
  const LOST: Route = { stops: ["C", "D", "E", "F"] };
  const WHOLE = { R: BUS, S: LOST };
  const CUT = { R: BUS };

  /** Each route runs its own trips, R0, R1 and on, on a service of its own. */
  const network = (
    routes: Network,
    { clock = "08:00:00", from = "20260101", until = "20271231", tripPrefix = "" } = {},
  ) => {
    const all = Object.entries(routes);
    const trips = all.flatMap(([route, { stops, trips = 30 }]) =>
      Array.from({ length: trips }, (_, index) => ({
        id: `${tripPrefix}${route}${index}`,
        route,
        stops,
      })),
    );
    const stops = [...new Set(all.flatMap(([, route]) => route.stops))];
    return Buffer.from(
      gtfsZip({
        "routes.txt": `route_id,route_short_name,route_long_name,route_type\n${all
          .map(([id, { mode = 3 }]) => `${id},${id},${id},${mode}\n`)
          .join("")}`,
        "trips.txt": `route_id,service_id,trip_id,trip_headsign,direction_id\n${trips
          .map(({ id, route }) => `${route},${route},${id},End,0\n`)
          .join("")}`,
        "stops.txt": `stop_id,stop_code,stop_name,stop_lat,stop_lon\n${stops
          .map((stop) => `${stop},${stop},Stop ${stop},43.${STOPS.indexOf(stop) + 1},-79.5\n`)
          .join("")}`,
        "stop_times.txt": `trip_id,stop_id,stop_sequence,arrival_time,departure_time\n${trips
          .flatMap(({ id, stops }) =>
            stops.map((stop, index) => `${id},${stop},${index + 1},${clock},${clock}\n`),
          )
          .join("")}`,
        "calendar.txt": `service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n${all
          .map(
            ([id, { days = "1111111", ended = until }]) =>
              `${id},${[...days].join(",")},${from},${ended}\n`,
          )
          .join("")}`,
        "calendar_dates.txt": `service_id,date,exception_type\n${all
          .flatMap(([id, { off = [] }]) => off.map((date) => `${id},${date},2\n`))
          .join("")}`,
      }),
    );
  };
  const entry = () => readJson(join(root, STATION_DATA_CATALOG)).agencies[plain.id];
  const served = () =>
    readJson(file(plain.id, "schematic")).stationIndex.filter(
      (station: { platformIds: string[] }) => station.platformIds.length,
    ).length;
  const at = (date: string, hour: number) =>
    void (now = Date.parse(`${date}T${String(hour).padStart(2, "0")}:00:00Z`));
  const listed = ({ result }: Awaited<ReturnType<typeof run>>, complete = true) =>
    refreshAttention(result, complete).agencies.map(({ problem }) => problem);

  interface Call {
    readonly tripId?: string;
    readonly routeId?: string;
    readonly stopId?: string;
    /** GTFS-RT enum: 3 CANCELED, 7 DELETED. */
    readonly relationship?: number;
  }
  const trips = (route: string, count: number, call: Call = {}): readonly Call[] =>
    Array.from({ length: count }, (_, index) => ({
      tripId: `${route}${index}`,
      routeId: route,
      stopId: "A",
      ...call,
    }));
  const descriptor = ({ tripId, routeId, relationship }: Call) =>
    encodeMessage(
      1,
      concatBuffers(
        ...(tripId ? [encodeString(1, tripId)] : []),
        ...(relationship ? [encodeVarintField(4, relationship)] : []),
        ...(routeId ? [encodeString(5, routeId)] : []),
      ),
    );
  const message = (statedAt: number, field: number, bodies: readonly Uint8Array[]) =>
    new Response(
      encodeFeed(
        statedAt / 1000,
        bodies.map((body, index) =>
          encodeMessage(
            2,
            concatBuffers(encodeString(1, `entity-${index}`), encodeMessage(field, body)),
          ),
        ),
      ) as BodyInit,
    );
  const tripUpdates = (calls: readonly Call[], statedAt = now) =>
    message(
      statedAt,
      3,
      calls.map((call) =>
        concatBuffers(
          descriptor(call),
          ...(call.stopId
            ? [
                encodeMessage(
                  2,
                  concatBuffers(
                    encodeMessage(2, encodeVarintField(2, now / 1000)),
                    encodeString(4, call.stopId),
                  ),
                ),
              ]
            : []),
        ),
      ),
    );
  const vehicles = (calls: readonly Call[], heardAt = now) =>
    message(
      now,
      4,
      calls.map((call) =>
        concatBuffers(
          ...(call.tripId || call.routeId ? [descriptor(call)] : []),
          encodeVarintField(5, heardAt / 1000),
          ...(call.stopId ? [encodeString(7, call.stopId)] : []),
        ),
      ),
    );
  const tripFeed = { kind: "trip_updates", url: "https://example.test/trips", format: "protobuf" };
  const vehicleFeed = {
    kind: "vehicle_positions",
    url: "https://example.test/vehicles",
    format: "protobuf",
  };
  /** The run at 18:00 UTC, the first that may count a day. */
  const day = (
    date: string,
    {
      live = () => tripUpdates(trips("R", 10)),
      feeds = [tripFeed],
      routes = CUT,
      hour = 18,
    }: {
      readonly live?: (url: string) => Response;
      readonly feeds?: readonly object[];
      readonly routes?: Network;
      readonly hour?: number;
    } = {},
  ) => {
    at(date, hour);
    return run(
      { [plain.id]: network(routes, { clock: `08:${date.slice(-2)}:00` }) },
      undefined,
      undefined,
      { feeds, live },
    );
  };
  /** The day's last run, the only one that accepts. */
  const lastRun = (date: string, options: Parameters<typeof day>[1] = {}) =>
    day(date, { ...options, hour: 22 });
  /**
   * Monday holds the whole network. Tuesday's nightly run first meets the smaller one, and its
   * 18:00 run starts the count.
   */
  const shrink = async (whole: Network, cut: Network, until?: string) => {
    rmSync(join(root, STATION_DATA_CATALOG), { force: true });
    at("2026-12-21", 4);
    (await run({ [plain.id]: network(whole, { until }) })).writeD1();
    at("2026-12-22", 4);
    await run({ [plain.id]: network(cut) });
    await day("2026-12-22", {
      routes: cut,
      live: () => tripUpdates(Object.keys(cut).flatMap((route) => trips(route, 5))),
    });
  };
  beforeEach(() => shrink(WHOLE, CUT));

  it("accepts a cut live trips bear out for a week, lists it, and restores returning service", async () => {
    for (const date of ["23", "24", "26", "27", "28"])
      expect((await lastRun(`2026-12-${date}`)).writeD1()).toEqual([]);
    // Five days agree, but the week is not over.
    expect(served()).toBe(6);
    expect(entry().cut.agreed).toHaveLength(5);

    // The day's last run can still contradict the first.
    await day("2026-12-29");
    expect(served()).toBe(6);
    const accepted = await lastRun("2026-12-29");

    expect(accepted.agency(plain.id)).toMatchObject({
      changed: expect.arrayContaining(["station data"]),
    });
    expect(listed(accepted, false)).toEqual(["cut-accepted"]);
    expect(served()).toBe(2);
    expect(entry()).toEqual({
      feedHash: expect.any(String),
      lastServiceDate: "20271231",
      cutAccepted: "2026-12-29",
    });
    expect(accepted.writeD1()).toHaveLength(1);

    at("2026-12-30", 4);
    expect(listed(await run({ [plain.id]: network(CUT) }))).toEqual(["cut-accepted"]);
    const returned = await run({ [plain.id]: network(WHOLE) });
    expect(served()).toBe(6);
    expect(listed(returned)).toEqual(["cut-accepted"]);
    returned.writeD1();

    const { cutAccepted: _checked, ...kept } = entry();
    writeFileSync(
      join(root, STATION_DATA_CATALOG),
      JSON.stringify({ agencies: { [plain.id]: kept } }),
    );
    expect(listed(await run({ [plain.id]: network(WHOLE) }))).toEqual([]);
  });

  it("needs five days, three of them weekdays, and counts a day once", async () => {
    for (const date of ["23", "24", "26", "30"]) await lastRun(`2026-12-${date}`);
    expect(entry().cut.agreed).toHaveLength(4);
    expect(served()).toBe(6);

    // Starts on a Friday, so the first five days hold two weekends.
    await day("2027-01-01", { live: () => tripUpdates([{ tripId: "S1" }]) });
    for (const date of ["01", "02", "02", "03", "09", "10", "11", "12"])
      await lastRun(`2027-01-${date}`);
    expect(entry().cut.agreed).toHaveLength(6);
    expect(served()).toBe(6);

    await lastRun("2027-01-13");
    expect(served()).toBe(2);
  });

  it("counts only the last three weeks", async () => {
    for (const date of ["2026-12-23", "2026-12-24", "2026-12-28", "2026-12-29", "2027-01-18"])
      await lastRun(date);

    expect(entry().cut.agreed).toEqual(["20261229", "20270118"]);
    expect(served()).toBe(6);
  });

  const HOUR = 3_600_000;
  const both = (calls: readonly Call[]) => (url: string) =>
    url === tripFeed.url ? tripUpdates(calls) : vehicles(calls);

  it.each<[string, string, Parameters<typeof day>[1]]>([
    ["too few live trips", "few-trips", { live: () => tripUpdates(trips("R", 4)) }],
    ["an empty live feed", "few-trips", { live: () => tripUpdates([]) }],
    [
      "trips that are all cancelled",
      "few-trips",
      { live: () => tripUpdates(trips("R", 10, { relationship: 3 })) },
    ],
    [
      "one of its feeds failing",
      "feed-unread",
      {
        live: (url) =>
          url === tripFeed.url ? tripUpdates(trips("R", 10)) : new Response("", { status: 503 }),
        feeds: [tripFeed, vehicleFeed],
      },
    ],
    [
      "a feed that stopped updating",
      "feed-unread",
      { live: () => tripUpdates(trips("R", 10), now - HOUR) },
    ],
    [
      "a feed dated in the future",
      "feed-unread",
      { live: () => tripUpdates(trips("R", 10), now + HOUR) },
    ],
    [
      "vehicles last heard from long ago",
      "few-trips",
      { live: () => vehicles(trips("R", 10), now - HOUR), feeds: [vehicleFeed] },
    ],
    [
      "vehicles heard from in the future",
      "few-trips",
      { live: () => vehicles(trips("R", 10), now + HOUR), feeds: [vehicleFeed] },
    ],
    [
      "trips that may only repeat the timetable",
      "few-trips",
      { feeds: [{ ...tripFeed, scheduleOnlyPredictions: "drop" }] },
    ],
    [
      "trips matched by time",
      "feeds-not-comparable",
      { feeds: [{ ...tripFeed, tripJoin: "stops-and-time" }] },
    ],
    [
      "trains that only a station board shows",
      "feeds-not-comparable",
      {
        live: both(trips("R", 10)),
        feeds: [
          tripFeed,
          vehicleFeed,
          {
            kind: "station_departures",
            format: "json",
            url: "https://example.test/boards/{stopId}",
          },
        ],
      },
    ],
  ])("neither counts nor restarts on %s", async (_, reason, options) => {
    await day("2026-12-23");
    const { logs } = await day("2026-12-24", options);

    expect(entry().cut.agreed).toEqual(["20261223"]);
    expect(logs.join("\n")).toContain(`live trips now: none (${reason})`);
  });

  it("does not count a feed cut short", async () => {
    at("2026-12-24", 18);
    const whole = new Uint8Array(await tripUpdates(trips("R", 10)).arrayBuffer());
    await day("2026-12-24", { live: () => new Response(whole.slice(0, -3) as BodyInit) });

    expect(entry().cut.agreed).toEqual([]);
  });

  it.each<[string, readonly Call[], ("vehicles" | undefined)?]>([
    ["a live trip the smaller feed lost", [...trips("R", 30), { tripId: "S1" }]],
    ["a cancelled trip it lost", [...trips("R", 30), { tripId: "S1", relationship: 3 }]],
    [
      "a deleted trip on a route it lost",
      [...trips("R", 30), { tripId: "new", routeId: "S", relationship: 7 }],
    ],
    ["a renumbered trip on a route it lost", [...trips("R", 30), { tripId: "new", routeId: "S" }]],
    ["a trip ID it reuses on a route it lost", [...trips("R", 30), { tripId: "R1", routeId: "S" }]],
    ["a call at a station it drops", trips("R", 10, { stopId: "C" })],
    [
      "a vehicle without a trip at a station it drops",
      [...trips("R", 10), { stopId: "C" }],
      "vehicles",
    ],
    ["an unknown trip that names no route", [...trips("R", 30), { tripId: "new" }]],
    ["an unknown trip on an unknown route", [...trips("R", 30), { tripId: "new", routeId: "X" }]],
    [
      "more than a tenth of trips unknown",
      [...trips("R", 26), ...trips("new", 3, { routeId: "R" })],
    ],
  ])("starts again on %s", async (_, calls, kind) => {
    await day("2026-12-23");
    await day(
      "2026-12-24",
      kind
        ? { live: () => vehicles(calls), feeds: [vehicleFeed] }
        : { live: () => tripUpdates(calls) },
    );
    expect(entry().cut).toEqual({ digest: expect.any(String), agreed: [] });

    // Later runs can't outvote that day.
    await day("2026-12-24");
    await lastRun("2026-12-24");
    expect(entry().cut.agreed).toEqual([]);
    expect(entry().collapsedSince).toBe("2026-12-22");
  });

  it("starts again on a live trip lost from a route it kept", async () => {
    const routes = { R: { ...BUS, trips: 25 } };
    await shrink(WHOLE, routes);
    await day("2026-12-23", { routes });
    expect(entry().cut.agreed).toEqual(["20261223"]);

    await day("2026-12-24", { routes, live: () => tripUpdates(trips("R", 26)) });
    expect(entry().cut.agreed).toEqual([]);
  });

  it("allows a few unknown trips on routes it kept, and parked vehicles", async () => {
    await day("2026-12-24", {
      live: () => vehicles([...trips("R", 27), ...trips("new", 3, { routeId: "R" }), {}]),
      feeds: [vehicleFeed],
    });

    expect(entry().cut.agreed).toEqual(["20261224"]);
  });

  it("lets a morning or evening run contradict a day, but not a morning run count one", async () => {
    const lost = () => tripUpdates([...trips("R", 10), ...trips("S", 1)]);
    await day("2026-12-23", { hour: 11 });
    expect(entry().cut.agreed).toEqual([]);

    await day("2026-12-23");
    await lastRun("2026-12-23", { live: lost });
    expect(entry().cut).toEqual({ digest: expect.any(String), agreed: [] });

    await day("2026-12-24");
    await day("2026-12-25", { live: lost, hour: 11 });
    await day("2026-12-25");
    expect(entry().cut).toMatchObject({ since: "20261225", agreed: [] });
  });

  describe("with a route that doesn't run daily", () => {
    /** Stored calendars have often ended by the time a cut is judged. */
    const until = "20261222";

    it("waits for a day each lost route was due", async () => {
      await shrink({ R: BUS, S: { ...LOST, days: "0000001" } }, CUT, until);
      for (const date of ["2026-12-23", "2026-12-24", "2026-12-28", "2026-12-29", "2026-12-30"])
        await lastRun(date);
      expect(entry().cut.agreed).toHaveLength(5);
      expect(served()).toBe(6);

      await lastRun("2027-01-03");
      expect(served()).toBe(2);
    });

    it("does not take a lost route on its break as due", async () => {
      const off = Array.from({ length: 16 }, (_, index) =>
        new Date(Date.UTC(2026, 11, 19 + index)).toISOString().slice(0, 10).replaceAll("-", ""),
      );
      await shrink({ R: BUS, S: { ...LOST, off } }, CUT);
      for (const date of ["23", "24", "26", "28", "29", "30"]) await lastRun(`2026-12-${date}`);
      expect(entry().cut.agreed).toHaveLength(6);
      expect(served()).toBe(6);

      await lastRun("2027-01-04");
      expect(served()).toBe(2);
    });

    it.each([
      ["the others run on", undefined],
      ["the others ended days later", until],
    ])("does not guess for a lost route whose own service ended while %s", async (_, end) => {
      await shrink({ R: BUS, S: { ...LOST, ended: "20261218" } }, CUT, end);
      for (const date of ["23", "24", "25", "28", "29", "30"]) await lastRun(`2026-12-${date}`);

      expect(served()).toBe(6);
    });

    it("leaves a lost route that last ran months ago to a person", async () => {
      await shrink({ R: BUS, S: { ...LOST, ended: "20260901" } }, CUT, until);
      const { logs } = await lastRun("2026-12-24");

      expect(logs.join("\n")).toContain("none (lost-route-without-service)");
      expect(entry().cut.agreed).toEqual([]);
    });
  });

  it("leaves a station lost from a route that stays to a person", async () => {
    await shrink({ R: { stops: ["A", "B", "C"] }, S: { stops: ["D", "E", "F"] } }, CUT);
    const { logs } = await day("2026-12-23");

    expect(logs.join("\n")).toContain("none (station-without-lost-route)");
    expect(entry().cut.agreed).toEqual([]);
  });

  it("commits nothing for an agency live trips contradict daily", async () => {
    const live = () => tripUpdates(trips("S", 1));
    await day("2026-12-23", { live });
    const before = readFileSync(join(root, STATION_DATA_CATALOG), "utf8");
    const { agency } = await day("2026-12-24", { live });

    expect(agency(plain.id)?.changed).toEqual([]);
    expect(readFileSync(join(root, STATION_DATA_CATALOG), "utf8")).toBe(before);
  });

  it("lists a held-back agency whose feed then stays unreadable", async () => {
    const unreadable = async (date: string) => {
      at(date, 4);
      return listed(await run({ [plain.id]: Buffer.from("<html>") }));
    };
    expect(await unreadable("2026-12-23")).toEqual([]);
    expect(await unreadable("2027-01-20")).toEqual(["unreadable"]);
  });

  it("needs live trips on half the routes due that day", async () => {
    const kept = { R: BUS, Q: BUS, P: BUS };
    await shrink({ ...kept, S: LOST }, kept);
    await day("2026-12-23", { routes: kept });
    expect(entry().cut.agreed).toEqual([]);

    await day("2026-12-24", {
      routes: kept,
      live: () => tripUpdates([...trips("R", 5), ...trips("Q", 1)]),
    });
    expect(entry().cut.agreed).toEqual(["20261224"]);

    const weekend = { ...BUS, days: "0000011" };
    const quiet = { R: BUS, Q: weekend, P: weekend };
    await day("2026-12-28", { routes: quiet });
    await day("2026-12-29", { routes: quiet });
    expect(entry().cut.agreed).toContain("20261229");
  });

  it("needs a live trip of each lost route's mode", async () => {
    const ferry = { ...BUS, mode: 4 };
    const kept = { R: BUS, Q: ferry };
    await shrink({ ...kept, S: { ...LOST, mode: 4 } }, kept);
    const { logs } = await day("2026-12-23", { routes: kept });
    expect(logs.join("\n")).toContain("none (mode-unseen)");

    await day("2026-12-24", {
      routes: kept,
      live: () => tripUpdates([...trips("R", 5), ...trips("Q", 1)]),
    });
    expect(entry().cut.agreed).toEqual(["20261224"]);
  });

  it("starts again when the smaller feed serves something else, or the whole feed returns", async () => {
    await day("2026-12-23");
    const { cut } = entry();
    at("2026-12-24", 4);
    // Some publishers renumber every trip daily.
    await run({ [plain.id]: network(CUT, { tripPrefix: "new" }) });
    expect(entry().cut).toEqual(cut);

    await run({ [plain.id]: network({ R: { ...BUS, trips: 20 } }) });
    expect(entry().cut.agreed).toEqual([]);

    await day("2026-12-24");
    at("2026-12-25", 4);
    await run({ [plain.id]: network({ R: { stops: ["A", "B", "C"] } }) });
    expect(entry().cut.agreed).toEqual([]);

    await run({ [plain.id]: network(WHOLE) });
    expect(entry()).not.toHaveProperty("cut");
    expect(entry()).not.toHaveProperty("collapsedSince");
  });

  it("keeps its count while a later feed waits for its first day", async () => {
    await day("2026-12-23");
    const { cut, collapsedSince } = entry();
    at("2026-12-24", 4);
    await run({ [plain.id]: network(CUT, { from: "20261226" }) });
    expect(entry()).toMatchObject({ cut, collapsedSince, pending: { effective: "20261226" } });

    await day("2026-12-26");
    expect(entry().cut.agreed).toEqual(["20261223", "20261226"]);
  });

  it("never follows a feed that serves no station", async () => {
    await day("2026-12-24", { routes: { R: { stops: ["Y", "Z"] } } });

    expect(entry()).toHaveProperty("collapsedSince");
    expect(entry()).not.toHaveProperty("cut");
  });

  it("records nothing about a feed the daytime run cannot read or reach", async () => {
    const before = entry();
    at("2026-12-24", 18);
    const unread = await run({ [plain.id]: Buffer.from("<html>") }, undefined, undefined, {
      live: () => new Response(""),
    });

    expect(entry()).toEqual(before);
    expect(listed(unread, false)).toEqual([]);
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
