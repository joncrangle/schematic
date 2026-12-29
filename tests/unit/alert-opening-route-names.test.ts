import { describe, expect, it } from "vitest";
import type { GenericAlert } from "~/agencies/types";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import { makeTestProvider } from "../helpers/agency-fixtures";

const NOW = Date.parse("2026-12-28T17:00:00Z");
const HOUR = 3_600_000;

const station = (id: string, name: string, departureRouteIds: string[]) => ({
  id,
  schematicId: name.toLowerCase(),
  name,
  lat: 40,
  lon: -74,
  lines: departureRouteIds,
  platformIds: [id],
  departureRouteIds,
});
const stationIndex = [
  station("1", "Harbor", ["7", "8"]),
  station("2", "Orchard", ["7", "8"]),
  station("3", "Quarry", ["7"]),
  station("4", "Millrace", ["8"]),
  station("5", "Saltmarsh", ["8"]),
];
const everyStop = stationIndex.map(({ id }) => id);

const read = (alerts: readonly Partial<GenericAlert>[], openingRouteNames?: true | "only") => {
  const { manifest } = makeTestProvider({
    alertInterpretation: {
      lineIds: ["7", "8"],
      routeNames: {
        "7": ["Quarry & Orchard", "Through Service"],
        "8": ["Saltmarsh Branch", "Through Service"],
      },
      ...(openingRouteNames ? { openingRouteNames } : {}),
    },
  });
  return interpretSnapshot(
    {
      header: { version: "2.0", timestamp: NOW },
      tripUpdates: [],
      vehiclePositions: [],
      alerts: alerts.map((alert, index) => ({
        id: `notice-${index}`,
        title: "Saltmarsh Branch rail service is suspended.",
        startsAt: NOW - HOUR,
        endsAt: NOW + HOUR,
        updatedAt: NOW,
        ...alert,
      })),
    },
    {
      agencyId: "metro",
      now: NOW,
      knownRouteIds: new Set(["7", "8"]),
      stationIndex,
      schematic: {
        stations: stationIndex.map(({ schematicId: id, name, lines }) => ({
          id,
          name,
          x: 0,
          y: 0,
          lines,
        })),
      },
      manifest,
    },
  ).alerts;
};
const onStops = (stops: readonly string[]) => ({
  affectedStations: stops,
  targets: stops.map((stopId) => ({ stopId })),
});

describe("notices that open with a route's name", () => {
  const between =
    "Saltmarsh Branch rail service is suspended between Millrace and Saltmarsh Station.";

  it("reach that route's stretch once, whichever route or stops the copies list", () => {
    const alerts = read(
      [
        { title: between.replace("Station.", "Stations."), routeIds: ["7"] },
        {
          title: `${between} Buses replace trains.`,
          endsAt: NOW + 2 * HOUR,
          ...onStops(everyStop),
        },
      ],
      true,
    );

    expect(alerts).toMatchObject([
      {
        title: `${between} Buses replace trains.`,
        severity: "severe",
        scope: "segment",
        affectedRouteIds: ["8"],
        affectedLineIds: ["8"],
        fromStation: { stationId: "millrace" },
        toStation: { stationId: "saltmarsh" },
      },
    ]);
    expect(alerts[0]!.affectedStations ?? []).toEqual([]);
  });

  it("alone name routes when the agency says so, so a network-wide loss stays one", () => {
    const [filed, network] = read(
      [
        { title: "Saltmarsh Branch: detour", routeIds: ["7"] },
        { title: "No service today", description: "The Saltmarsh Branch will resume first." },
      ],
      "only",
    );

    expect(filed).toMatchObject({ affectedRouteIds: ["8"] });
    expect(network).toMatchObject({ severity: "severe", scope: "network" });
  });

  it("keep the published reach unless the agency opts in", () => {
    expect(read([{ routeIds: ["7"] }])).toMatchObject([{ affectedRouteIds: ["7"] }]);
  });

  it.each([
    ["a closure of only some of its stops", { ...onStops(["4"]) }, "station"],
    [
      "a notice that only mentions the route later",
      { title: "Service is suspended. Saltmarsh Branch riders use buses.", routeIds: ["7"] },
      "line",
    ],
    [
      "a loss of the whole network",
      { title: "Saltmarsh Branch and all routes are suspended.", ...onStops(everyStop) },
      "network",
    ],
  ])("leave %s as published", (_, alert, scope) => {
    const [published] = read([alert]);
    const [opened] = read([alert], true);

    expect(opened).toEqual(published);
    expect(opened!.scope).toBe(scope);
  });

  it("keep notices with different facts apart", () => {
    const titles = [
      "Saltmarsh Branch rail service is subject to up to 10-minute delays.",
      "Saltmarsh Branch rail service is subject to up to 30-minute delays.",
    ];

    expect(
      read(
        titles.map((title) => ({ title, routeIds: ["8"] })),
        true,
      ).map(({ title }) => title),
    ).toEqual(titles);
  });

  it.each([
    ["Quarry & Orchard rail service is suspended. Customers may use the Saltmarsh Branch.", ["7"]],
    ["Quarry & Orchard Line Through Service trains are suspended.", ["7"]],
    ["Quarry & Orchard rail service is suspended and Saltmarsh Branch trains are busy.", ["7"]],
    ["Quarry and Orchard Line and Saltmarsh Branch service is suspended.", ["7", "8"]],
    ["The Saltmarsh Branch, Quarry & Orchard rail service is suspended.", ["7", "8"]],
    ["Through Service is suspended.", ["7", "8"]],
    ["All Saltmarsh Branch service is suspended.", ["8"]],
  ])("reach only the routes of the opening: %s", (title, routes) => {
    const [alert] = read([{ title, description: title, routeIds: ["7"] }], true);
    expect(alert).toMatchObject({ severity: "severe" });
    expect(alert!.scope).not.toBe("network");
    expect([...(alert!.affectedRouteIds ?? [])].sort()).toEqual(routes);
  });

  // Filed under the second name, which says more closely where it applies.
  it.each([
    ["Quarry & Orchard Saltmarsh Branch rail service is suspended.", ["8"], ["8"]],
    ["Quarry & Orchard Lines: Saltmarsh Branch service is suspended.", ["8"], ["8"]],
    ["Quarry & Orchard Line: no service on the Saltmarsh Branch.", ["8"], ["8"]],
    ["Quarry & Orchard Saltmarsh Branch rail service is suspended.", ["7", "8"], ["7", "8"]],
    ["Quarry & Orchard Saltmarsh Branch rail service is suspended.", undefined, ["7", "8"]],
  ])("keep the routes %s is filed under: %s", (title, routeIds, routes) => {
    const filed = routeIds ? { routeIds } : onStops(everyStop);
    const [alert] = read([{ title, description: title, ...filed }], true);
    expect(alert).toMatchObject({ severity: "severe" });
    expect([...(alert!.affectedRouteIds ?? [])].sort()).toEqual(routes);
  });

  it("reach only the opening's route when every stop lists a notice that mentions another", () => {
    const title = "Saltmarsh Branch service is suspended but Quarry & Orchard trains operate.";
    expect(read([{ title, description: title, ...onStops(everyStop) }], true)).toMatchObject([
      { severity: "severe", affectedRouteIds: ["8"] },
    ]);
  });

  it("keep a suspension of the whole line beside one that names a stretch", () => {
    const whole = "Saltmarsh Branch rail service is suspended.";
    const alerts = read(
      [
        { title: whole, routeIds: ["8"] },
        { title: `${whole} Buses are operating between Orchard and Millrace.`, routeIds: ["8"] },
      ],
      true,
    );
    expect(alerts.find(({ title }) => title === whole)).toMatchObject({
      severity: "severe",
      scope: "line",
      affectedRouteIds: ["8"],
    });
  });

  it("reach one line when all its trains are lost under every stop", () => {
    const title = "All Saltmarsh Branch trains are suspended.";
    expect(read([{ title, description: title, ...onStops(everyStop) }], true)).toMatchObject([
      { severity: "severe", scope: "line", affectedRouteIds: ["8"] },
    ]);
  });

  const delayed = "Saltmarsh Branch rail service is subject to delays.";
  const lost = `${delayed} Service is suspended.`;
  it.each<[string, Partial<GenericAlert>, Partial<GenericAlert>]>([
    [
      "a weekend suspension",
      { title: delayed },
      { title: lost, startsAt: NOW + 72 * HOUR, endsAt: NOW + 96 * HOUR },
    ],
    ["a suspension under the same opening", { title: delayed }, { title: lost }],
    [
      "a notice whose description says otherwise",
      { title: "Saltmarsh Branch rail service", description: "Rail service has resumed." },
      { title: "Saltmarsh Branch rail service. Service is suspended." },
    ],
    [
      "a sentence that goes on differently",
      { title: "Saltmarsh Branch rail service is subject to delays" },
      { title: "Saltmarsh Branch rail service is subject to delays and is suspended" },
    ],
  ])("don't take the wording of %s", (_, first, second) => {
    const alerts = read(
      [first, second].map((alert) => ({ routeIds: ["8"], ...alert })),
      true,
    );
    expect(alerts.map(({ title, severity }) => [title, severity === "severe"]).sort()).toEqual(
      [
        [first.title, false],
        [second.title, !second.startsAt],
      ].sort(),
    );
  });
});
