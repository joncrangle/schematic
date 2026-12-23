import { expect, it } from "vitest";
import type { InterchangeBadgeAgency } from "~/core/map";
import type { InterchangeHub } from "~/domain/map/Interchange";
import { makeTestSchematic } from "../helpers/agency-fixtures";
import { planInterchangeLayout } from "../../scripts/lib/interchange-placement";

const schematic = makeTestSchematic({
  viewBoxWidth: 400,
  viewBoxHeight: 300,
  viewport: { bounds: { minX: 0, maxX: 400, minY: 0, maxY: 300 }, minZoom: 0.5, maxZoom: 4 },
  lines: [
    {
      id: "a",
      name: "A",
      color: "red",
      points: [
        { x: 30, y: 150 },
        { x: 370, y: 150 },
      ],
    },
  ],
  stations: [
    {
      id: "central",
      name: "Central",
      x: 200,
      y: 150,
      lines: ["a"],
      label: { x: 200, y: 120, anchor: "middle" },
    },
  ],
});
const schematics = new Map([
  ["local", schematic],
  ["regional-long-id", schematic],
]);
const agencies: readonly InterchangeBadgeAgency[] = [
  {
    agencyId: "local",
    name: "Local",
    shortName: "L",
    modes: ["rail"],
    schematicStationIds: ["central"],
  },
  {
    agencyId: "regional-long-id",
    name: "Regional",
    shortName: "R",
    modes: ["bus"],
    schematicStationIds: ["central"],
  },
  { agencyId: "mapless", name: "Mapless", modes: ["bus"], schematicStationIds: [] },
];
const hub: InterchangeHub = {
  id: "transfer",
  endpoints: [
    { agencyId: "local", stationId: "central", stationName: "Central" },
    { agencyId: "regional-long-id", stationId: "central", stationName: "Central" },
    { agencyId: "mapless", stationName: "Street stop", feedStopIds: ["stop"] },
  ],
};

it("does not let an invalid previous row displace a valid prior neighbour", () => {
  const map = {
    ...schematic,
    stations: [
      { id: "first", name: "First", x: 150, y: 150, lines: ["a"], label: { x: 150, y: 110 } },
      { id: "second", name: "Second", x: 300, y: 150, lines: ["a"], label: { x: 300, y: 110 } },
    ],
  };
  const first = {
    ...hub,
    id: "first",
    endpoints: [{ ...hub.endpoints[0]!, stationId: "first" }, hub.endpoints[1]!],
  };
  const second = {
    ...hub,
    id: "second",
    endpoints: [{ ...hub.endpoints[0]!, stationId: "second" }, hub.endpoints[1]!],
  };
  const result = planInterchangeLayout([first, second], new Map(schematics).set("local", map), {
    agencies,
    previous: [
      { ...first, badgeOffsets: { local: { dx: 0, dy: 28 } } },
      { ...second, badgeOffsets: { local: { dx: -150, dy: 28 } } },
    ],
  });
  expect(result.hubs.find((h) => h.id === "first")?.badgeOffsets?.local).toEqual({ dx: 0, dy: 28 });
  expect(result.hubs.find((h) => h.id === "second")?.badgeOffsets?.local).not.toEqual({
    dx: -150,
    dy: 28,
  });
});

it("settles crowded rows before returning so an unchanged reseed does not reflow", () => {
  const geometry = [
    ["s0", 143, 131, 315, 175],
    ["s1", 85, 82, 251, 152],
    ["s2", 116, 110, 92, 228],
    ["s4", 96, 129, 78, 174],
    ["s5", 176, 141, 212, 220],
    ["s6", 217, 74, 258, 185],
  ] as const;
  const local = {
    ...schematic,
    lines: [],
    stations: geometry.map(([id, x, y, lx, ly]) => ({
      id,
      name: `Station ${id}`,
      x,
      y,
      lines: ["a"],
      label: { x: lx, y: ly, anchor: "middle" as const },
    })),
  };
  const crowded = ["s0", "s2"].map((id) => ({
    ...hub,
    id,
    endpoints: [{ ...hub.endpoints[0]!, stationId: id }, hub.endpoints[1]!],
  }));
  const maps = new Map(schematics).set("local", local);
  const first = planInterchangeLayout(crowded, maps, { agencies });
  const second = planInterchangeLayout([...crowded].reverse(), maps, {
    agencies,
    previous: first.hubs,
  });
  expect(second.hubs).toEqual(first.hubs);
  expect(second.changes).toEqual([]);
  expect(first.conflicts.length).toBeGreaterThan(0);
});

it("reports unrelated route crossings near the smaller peer end of a walk", () => {
  const local = {
    ...schematic,
    stations: [
      { ...schematic.stations[0]!, y: 100, lines: ["a", "b", "c", "d"], label: { x: 200, y: 50 } },
    ],
    lines: [
      {
        ...schematic.lines[0]!,
        points: [
          { x: 30, y: 160 },
          { x: 370, y: 160 },
        ],
      },
    ],
  };
  const walking = {
    ...hub,
    endpoints: [
      hub.endpoints[0]!,
      { ...hub.endpoints[1]!, walkingMarkers: { local: { dx: 0, dy: 80, label: "Peer" } } },
    ],
  };
  const result = planInterchangeLayout([walking], new Map(schematics).set("local", local), {
    agencies,
  });
  expect(result.conflicts).toContainEqual({
    agencyId: "local",
    hubId: "transfer",
    kind: "walking",
    obstacle: "route:a",
  });
});

it("fits a multi-agency row above a station by stacking within a narrow viewport", () => {
  const peer = { ...agencies[1]!, agencyId: "third", shortName: "T" };
  const multi = {
    ...hub,
    endpoints: [
      ...hub.endpoints,
      { agencyId: "third", stationId: "central", stationName: "Central" },
    ],
  };
  const map = {
    ...schematic,
    viewport: { ...schematic.viewport, bounds: { minX: 160, maxX: 240, minY: 0, maxY: 300 } },
    stations: [{ ...schematic.stations[0]!, label: { x: 200, y: 230 } }],
  };
  const result = planInterchangeLayout(
    [multi],
    new Map(schematics).set("local", map).set("third", schematic),
    { agencies: [...agencies, peer] },
  );
  expect(result.hubs[0]?.badgeOffsets?.local?.layout).toBe("vertical");
  expect(result.conflicts.filter((c) => c.agencyId === "local")).toEqual([]);
});
