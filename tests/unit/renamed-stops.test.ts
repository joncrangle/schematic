import { expect, it } from "vitest";
import type { Schematic } from "~/agencies/types";
import { aliasRenamedStops } from "../../scripts/lib/renamed-stops";
import type { GtfsStopRow } from "../../scripts/lib/subway-stations";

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
  stationIndex: [{ schematicId: "central", platformIds: ["1"] }],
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

it("links a renamed stop, or a renamed parent of unmoved platforms, by its new name", async () => {
  expect(await aliases([row("1", "Union")])).toEqual({ Union: "central" });
  expect(await aliases([parent, platform], { name: "Platform 1", parentStation: "P" })).toEqual({
    Union: "central",
  });
});

it.each([
  ["it moved", [row("1", "Union", { stopLat: 44.01 })], {}],
  ["it kept its name", [row("1", "Central")], {}],
  ["another station has that name", [row("1", "Harbour")], {}],
  ["another stop has that name", [row("1", "Union"), row("2", "Union")], {}],
  ["two archives use its ID", [row("1", "Union"), row("1", "Central")], {}],
  ["its platform joined another parent", [parent, platform], { parentStation: "Q" }],
])("leaves a stop alone when %s", async (_, rows, before) => {
  expect(await aliases(rows, before)).toEqual({});
});
