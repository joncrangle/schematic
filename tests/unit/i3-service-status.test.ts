import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import contract from "../fixtures/realtime/i3.contract.json";
import statusContract from "../fixtures/realtime/component-status.contract.json";
import { normalizeI3ServiceStatus } from "~/infrastructure/realtime/i3ServiceStatus";
import { componentServiceStatus } from "~/infrastructure/realtime/componentServiceStatus";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";

describe("i3 service status parity", () => {
  it.each(contract.filter((c) => !c.invalid))("$name", (c) => {
    expect(
      JSON.parse(
        JSON.stringify(
          normalizeI3ServiceStatus(c.input, {
            excludedDescriptionPrefixes:
              "excludedDescriptionPrefixes" in c ? c.excludedDescriptionPrefixes : undefined,
            redundantSummaryPrefixes:
              "redundantSummaryPrefixes" in c ? c.redundantSummaryPrefixes : undefined,
          }),
        ),
      ),
    ).toEqual(c.expected);
  });
  it.each(contract.filter((c) => c.invalid))("rejects $name", (c) => {
    expect(() =>
      normalizeI3ServiceStatus(c.input, {
        excludedDescriptionPrefixes:
          "excludedDescriptionPrefixes" in c ? c.excludedDescriptionPrefixes : undefined,
        redundantSummaryPrefixes:
          "redundantSummaryPrefixes" in c ? c.redundantSummaryPrefixes : undefined,
      }),
    ).toThrow();
  });
  it.each(statusContract.filter((c) => !c.invalid))("$name", (c) => {
    expect(componentServiceStatus(c.html, c.routes, c.stops)).toEqual(c.expected);
  });
  it.each(statusContract.filter((c) => c.invalid))("rejects $name", (c) => {
    expect(() => componentServiceStatus(c.html, c.routes, c.stops)).toThrow();
  });
});

const identityScope = {
  directionsByRoute: new Map([
    ["route-a|south", 1],
    ["route-a|north", 0],
  ]),
  routeIds: new Set(["route-a"]),
  stopIds: new Set(["stop-a"]),
  routesByShortName: new Map([["A", ["route-a"]]]),
  stopsByCode: new Map([["123", ["stop-a"]]]),
};
const sources = [
  { type: "json", parser: "i3-service-status", url: "https://sample.test/status" },
  {
    type: "web",
    parser: "heading-service-notices",
    url: "https://sample.test/web",
    routeNames: { A: ["Line A"] },
    stopNames: { central: ["Central"] },
  },
] as const;
const now = 1700000200000;

describe("i3 independent source failures", () => {
  it("keeps an old empty i3 board stale alongside a current normal web board", async () => {
    const snapshot = await Effect.runPromise(
      fetchAgencyAlerts({
        agencyId: "sample",
        timeZone: "UTC",
        now: () => now,
        sources,
        getSourceAgencyScope: () => Effect.succeed(identityScope),
        fetch: async (url) =>
          String(url).endsWith("/web")
            ? new Response(statusContract[1]!.html)
            : Response.json({ header: { timestamp: 1600000000 }, alerts: [] }),
      }),
    );
    expect(snapshot).toMatchObject({ freshness: "stale", alerts: [] });
  });
  it("preserves unknown selector dimensions without attributing them to known routes", async () => {
    const snapshot = await Effect.runPromise(
      fetchAgencyAlerts({
        agencyId: "sample",
        timeZone: "UTC",
        now: () => now,
        sources: [sources[0]],
        getSourceAgencyScope: () =>
          Effect.succeed({
            ...identityScope,
            routesByShortName: new Map(),
            stopsByCode: new Map(),
          }),
        fetch: async () => Response.json(contract[0]!.input),
      }),
    );
    expect(snapshot.alerts[0]).toMatchObject({
      scope: "station",
      affectedLineIds: undefined,
      affectedRouteIds: ["route-short:A"],
      targets: [{ routeId: "route-short:A", station: { stationName: "stop-code:123" } }],
    });
  });
});

describe("i3 header age window", () => {
  it("reads an eleven-minute-old board stale under the ten-minute default", async () => {
    const maxHeaderAgeMinutes = undefined;

    const snapshot = await Effect.runPromise(
      fetchAgencyAlerts({
        agencyId: "sample",
        timeZone: "UTC",
        now: () => now,
        sources: [
          {
            type: "json",
            parser: "i3-service-status",
            url: "https://sample.test/status",
            ...(maxHeaderAgeMinutes === undefined ? {} : { maxHeaderAgeMinutes }),
          },
        ],
        getSourceAgencyScope: () => Effect.succeed(identityScope),
        fetch: async () =>
          Response.json({
            header: { timestamp: now / 1000 - 11 * 60 },
            alerts: [],
          }),
      }),
    );
    expect(snapshot).toMatchObject({ freshness: "stale", alerts: [] });
  });
});
