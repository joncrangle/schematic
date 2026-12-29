import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as registry from "~/agencies/registry";
import type { InterchangeDataset, InterchangeOverrides } from "~/domain/map/Interchange";
import * as seedCore from "../../scripts/lib/gtfs-seeder-core";
import type { SeedTableRows } from "../../scripts/lib/gtfs-seeder-core";
import { keepLostHubs } from "../../scripts/lib/interchange-losses";
import { updateAgencyInterchanges } from "../../scripts/lib/station-data-refresh";
import {
  compileRegionalInterchanges,
  formatInterchangeArtifact,
  type InterchangeRegion,
} from "../../scripts/seed";

vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "station-data-interchanges-"));
  vi.spyOn(registry, "allProviders").mockReturnValue([]);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const base = () => seedCore.getAllAgencySeedConfigs()[0]!;
/** alpha, national, and delta live in the first region; beta and gamma in the second. */
const configs = () => [
  { ...base(), id: "alpha", scope: "national" as const, scopePath: "ca/first/alpha" },
  { ...base(), id: "delta", scopePath: "ca/first/delta" },
  { ...base(), id: "beta", scopePath: "ca/second/beta" },
  { ...base(), id: "gamma", scopePath: "ca/second/gamma" },
];

/** A rail station; agencies with stations at one place form a hub. */
const station = (name: string, lat: number, id = name.toLowerCase()): readonly SeedTableRows[] => [
  { table: "routes", rows: [{ id: "rail", route_type: 2 }] },
  { table: "stops", rows: [{ id, name, lat, lon: -73, routes_json: '["rail"]' }] },
];

const region = (
  path: string,
  previous: InterchangeDataset,
  overrides: Partial<InterchangeOverrides> = {},
): InterchangeRegion => {
  const artifactPath = join(root, `${path.replace("/", "-")}.jsonc`);
  writeFileSync(artifactPath, formatInterchangeArtifact(previous));
  return {
    path,
    directory: root,
    artifactPath,
    previous,
    overrides: { hubs: [], exclusions: [], ...overrides },
  };
};

const update = (
  regions: readonly InterchangeRegion[],
  peers: Record<string, readonly SeedTableRows[]>,
  tables: readonly SeedTableRows[],
) =>
  updateAgencyInterchanges({
    agencyId: "alpha",
    homeRegion: "ca/first",
    regions,
    configs: configs(),
    readPeers: async (ids) => new Map(ids.flatMap((id) => (peers[id] ? [[id, peers[id]]] : []))),
    tables,
    log: { log: () => {}, warn: () => {} },
  });

const artifact = (target: InterchangeRegion) => readFileSync(target.artifactPath, "utf8");
const agenciesOf = (target: InterchangeRegion) =>
  (JSON.parse(artifact(target).replace(/^\s*\/\/.*$/gm, "")) as InterchangeDataset).map((hub) =>
    hub.endpoints.map((endpoint) => endpoint.agencyId),
  );

/** Hubs compiled as a full reseed would commit them. */
const committedHubs = (peers: Record<string, readonly SeedTableRows[]>) => {
  const regions = [region("ca/first", []), region("ca/second", [])];
  const { hubsByRegion } = compileRegionalInterchanges({
    regions,
    tablesByAgency: new Map(Object.entries(peers)),
    configs: configs(),
  });
  return (path: string) => hubsByRegion.get(path) ?? [];
};

it("keeps a hub apart that another region isolates, though that region never names the agency", async () => {
  const beforeFeed = {
    alpha: station("Southfield", 40),
    delta: station("Northfield", 50),
    beta: station("Central", 45),
    gamma: station("Central", 45),
  };
  const hubs = committedHubs(beforeFeed);
  // Only the second region keeps alpha's Northfield out of discovery, as one did Longueuil's terminus.
  const first = region("ca/first", hubs("ca/first"));
  const second = region("ca/second", hubs("ca/second"), {
    isolated: [{ agencyId: "alpha", stationName: "Northfield" }],
  });
  const before = [artifact(first), artifact(second)];

  expect(await update([first, second], beforeFeed, station("Northfield", 50))).toEqual([]);
  expect([artifact(first), artifact(second)]).toEqual(before);
});

it("leaves a region the agency does not reach byte for byte, though its peers drifted in D1", async () => {
  const committed = {
    alpha: station("Southfield", 40),
    delta: station("Northfield", 50),
    beta: station("Central", 45),
    gamma: station("Central", 45),
  };
  const hubs = committedHubs(committed);
  const first = region("ca/first", hubs("ca/first"));
  const second = region("ca/second", hubs("ca/second"));
  const untouched = artifact(second);
  // gamma renumbered its Central stop since the artifact was committed.
  const applied = { ...committed, gamma: station("Central", 45, "central-2") };

  expect(await update([first, second], applied, station("Northfield", 50))).toEqual(["ca/first"]);
  expect(agenciesOf(first)).toEqual([["alpha", "delta"]]);
  expect(artifact(second)).toBe(untouched);
});

it("keeps a committed connection a new feed drops unless its stop is gone or it is removed", async () => {
  const committed = {
    alpha: station("Northfield", 50),
    delta: station("Northfield", 50),
    beta: station("Central", 45),
    gamma: station("Central", 45),
  };
  const hubs = committedHubs(committed);
  const refreshed = async (
    tables: readonly SeedTableRows[],
    overrides: Partial<InterchangeOverrides> = {},
  ) => {
    const first = region("ca/first", hubs("ca/first"), overrides);
    await update([first, region("ca/second", hubs("ca/second"))], committed, tables);
    return agenciesOf(first);
  };
  // The same stop, now too far off to be found again.
  const moved = station("Northfield", 40);
  const endpoint = (agencyId: string) => ({ agencyId, stationName: "Northfield" });
  const removed = [{ left: endpoint("alpha"), right: endpoint("delta"), reason: "moved away" }];

  expect(await refreshed(moved)).toEqual([["alpha", "delta"]]);
  expect(await refreshed(moved, { removed })).toEqual([]);
  expect(await refreshed(station("Northfield", 40, "northfield-2"))).toEqual([]);
});

it("keeps the other hubs of a station whose lost connection is restored", () => {
  const hub = (id: string, ...stations: string[]) => ({
    id,
    endpoints: stations.map((stationId) => ({ agencyId: stationId, stationId, stationName: "" })),
  });
  const lost = hub("lost", "a", "b");
  const same = hub("same", "a", "c");
  const committed = new Map([["ca/first", [hub("changed", "a", "d"), lost, same]]]);
  const compiled = new Map([
    ["ca/first", [hub("changed", "a", "d", "e"), hub("new", "x", "y"), hub("same", "a", "c")]],
  ]);
  const losses = [{ hub: lost, left: lost.endpoints[0], stopIds: [] }];

  expect(keepLostHubs(compiled, committed, losses).get("ca/first")).toEqual([
    hub("changed", "a", "d"),
    lost,
    hub("new", "x", "y"),
    same,
  ]);
});

it("drops a stop the new feed removes from a hub, even where a peer is missing from D1", async () => {
  const kerbs = (lat: number, ...ids: string[]): readonly SeedTableRows[] => {
    const [routes, stops] = station("Northfield", lat);
    return [routes!, { ...stops!, rows: ids.map((id) => ({ ...stops!.rows[0], id })) }];
  };
  const hub = (...feedStopIds: string[]) => ({
    id: "alpha-delta-northfield",
    endpoints: [
      { agencyId: "alpha", stationName: "Northfield", feedStopIds },
      { agencyId: "delta", stationName: "Northfield", feedStopIds: ["northfield"] },
    ],
  });
  const peers: Record<string, readonly SeedTableRows[]>[] = [
    { delta: station("Northfield", 50) },
    {},
  ];
  for (const peer of peers) {
    const first = region("ca/first", [hub("a", "b")]);
    // The stop that stays has moved too far off to be found again, so the hub is kept as committed.
    await update([first], { ...peer, alpha: kerbs(50, "a", "b") }, kerbs(40, "a"));
    expect(artifact(first)).toBe(formatInterchangeArtifact([hub("a")]));
  }
});

it("drops a hub left with one agency's places, but nothing for a feed without stops", async () => {
  const place = (agencyId: string, stop: string) => ({
    agencyId,
    stationName: stop,
    feedStopIds: [stop],
  });
  const hub = {
    id: "northfield",
    endpoints: [place("alpha", "gone"), place("delta", "bay"), place("delta", "kerb")],
  };
  const refreshed = async (tables: readonly SeedTableRows[]) => {
    const first = region("ca/first", [hub]);
    // Delta is missing from D1, so the hub is otherwise kept as committed.
    await update([first], { alpha: station("Northfield", 50, "gone") }, tables);
    return agenciesOf(first);
  };

  expect(await refreshed(station("Northfield", 50, "new"))).toEqual([]);
  expect(await refreshed([])).toEqual([["alpha", "delta", "delta"]]);
});
