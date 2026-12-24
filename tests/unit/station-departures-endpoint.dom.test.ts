vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});
// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

import type { StationDepartureGroup } from "~/services/StationsClient";
import {
  DEPARTURES_BROWSER_CACHE,
  DEPARTURES_EDGE_CACHE,
  createStationDeparturesGetter,
  handleDeparturesGet,
  handleDeparturesHead,
} from "~/services/StationDeparturesEndpoint";

const groups = (lineIds: readonly string[]): readonly StationDepartureGroup[] =>
  lineIds.map((line) => ({
    lineIds: [line],
    arrivals: [{ directionId: 0 as const, label: "Eastbound", times: [1_700_000_300_000] }],
  }));

afterEach(() => {
  vi.restoreAllMocks();
});

describe("GET /api/departures/:agencyId/:stationId", () => {
  it("emits a fresh-only edge policy with no stale windows on success", async () => {
    const response = await handleDeparturesGet("sample", "union-schematic", async () =>
      groups(["LW"]),
    );

    expect(response.headers.get("Cache-Control")).toBe(DEPARTURES_BROWSER_CACHE);
    expect(response.headers.get("cloudflare-cdn-cache-control")).toBe(DEPARTURES_EDGE_CACHE);
    expect(response.headers.get("cloudflare-cdn-cache-control")).not.toMatch(
      /stale-while-revalidate/,
    );
  });

  it("emits no-store when any departure group is stale", async () => {
    const staleGroups: readonly StationDepartureGroup[] = [
      {
        lineIds: ["LW"],
        arrivals: [],
        arrivalsStale: true,
      },
    ];
    const response = await handleDeparturesGet(
      "sample",
      "union-schematic",
      async () => staleGroups,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("cloudflare-cdn-cache-control")).toBeNull();
  });

  it("malformed ids %p / %p return 400 no-store", async () => {
    const getDepartures = vi.fn(async () => groups(["LW"]));
    const response = await handleDeparturesGet("sample", "", getDepartures);

    expect(response.status).toBe(400);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(getDepartures).not.toHaveBeenCalled();
  });

  it("unknown agency IDs return 404 and never fall back to the active provider", async () => {
    const getDepartures = vi.fn(async () => groups(["LW"]));
    const response = await handleDeparturesGet("no-such-agency", "union-schematic", getDepartures);

    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(getDepartures).not.toHaveBeenCalled();
  });

  it("answers unknown station IDs without reading departures", async () => {
    const getStations = vi.fn(async () => []);
    const getter = createStationDeparturesGetter(() => [], getStations, vi.fn(), () => false);

    const response = await handleDeparturesGet("sample", "no-such-station", getter);

    expect(response.status).toBe(404);
    expect(getStations).not.toHaveBeenCalled();
  });

  it("store failures return 503 no-store so errors are never cached", async () => {
    const response = await handleDeparturesGet("sample", "union-schematic", async () => {
      throw new Error("feed down");
    });

    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/feed down/);
  });

  it("HEAD mirrors the 404 for unknown stations", async () => {
    const response = await handleDeparturesHead("sample", "no-such-station", async () => []);

    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
  });
});
