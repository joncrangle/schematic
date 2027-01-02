import { expect, it } from "vitest";
import type { Schematic } from "~/agencies/types";
import { aliasRenamedStops } from "../../scripts/lib/renamed-stops";
import { buildSubwayStationIndex, type GtfsStopRow } from "../../scripts/lib/subway-stations";

const row = (stopId: string, stopName: string, over: Partial<GtfsStopRow> = {}): GtfsStopRow => ({
  stopId,
  stopName,
  stopLat: 44,
  stopLon: -79,
  locationType: 0,
  parentStation: null,
  ...over,
});
const central = {
  stations: [
    { id: "central", name: "Central" },
    { id: "harbour", name: "Harbour" },
  ],
  stationIndex: [{ schematicId: "central", platformIds: ["1", "2"] }],
  stationAliases: {},
} as unknown as Schematic;
const aliases = (
  rows: readonly GtfsStopRow[],
  before: { name?: string; lat?: number; parentStation?: string } = {},
) =>
  aliasRenamedStops({
    schematic: central,
    compiled: [],
    rows,
    readPreviousStops: async () =>
      new Map([["1", { name: "Central", lat: 44, lon: -79, ...before }]]),
  });

const parent = row("P", "Union", { locationType: 1 });
const platform = row("1", "Platform 1", { parentStation: "P" });

it.each([
  ["a renamed stop", [row("1", "Union")], {}, ["stop:1:Union"]],
  [
    "a renamed parent of an unmoved platform",
    [parent, platform],
    { name: "Platform 1", parentStation: "P" },
    ["stop:P:Union"],
  ],
  [
    "the unused stop across the road",
    [row("1", "Union"), row("2", "Union")],
    {},
    ["stop:1:Union", "stop:2:Union"],
  ],
  [
    "a stop given its station's own name",
    [row("1", "Central")],
    { name: "Old" },
    ["stop:1:Central"],
  ],
])("links %s by ID and new name", async (_, rows, before, expected) => {
  expect(await aliases(rows, before)).toEqual(
    Object.fromEntries(expected.map((alias) => [alias, "central"])),
  );
});

it.each([
  ["it moved", [row("1", "Union", { stopLat: 44.01 })], {}],
  ["it kept its name", [row("1", "Central")], {}],
  ["another station has that name", [row("1", "Harbour")], {}],
  ["another station has that name without GO", [row("1", "Harbour GO")], {}],
  ["its platform joined another parent", [parent, platform], { parentStation: "Q" }],
])("leaves a stop alone when %s", async (_, rows, before) => {
  expect(await aliases(rows, before)).toEqual({});
});

it("follows a linked stop only while both its ID and its name stay", () => {
  const indexed = (...rows: readonly GtfsStopRow[]) =>
    buildSubwayStationIndex(
      rows,
      { R: ["central" as never] },
      undefined,
      { "stop:1:Union": "central" as never },
      new Map([["central" as never, "Central"]]),
    ).stations.flatMap(({ platformIds }) => platformIds);

  const withParents = row("X", "Terminal", { locationType: 1 });
  expect(indexed(withParents, row("1", "Union"))).toEqual(["1"]);
  expect(indexed(withParents, row("1", "Plaza"), row("2", "Union"))).toEqual([]);
});
