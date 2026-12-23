vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});
// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as Schema from "effect/Schema";
import type { AgencySnapshot } from "~/agencies/types";
import { fetchSnapshotViaHttp } from "~/hooks/useAgencySnapshot";
import { PreviousSnapshotSchema } from "../helpers/previous-snapshot-schema";
import { resetSnapshotCachesForTests } from "~/services/SnapshotClient";
import {
  handleSnapshotGet,
  SNAPSHOT_BROWSER_CACHE,
  SNAPSHOT_EDGE_CACHE,
} from "~/services/SnapshotEndpoint";

const fixture = (agencyId: string): AgencySnapshot => ({
  agencyId,
  generatedAt: Date.now(),
  freshness: "live",
  alerts: [],
});

beforeEach(() => {
  resetSnapshotCachesForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("GET /api/snapshot/:agencyId", () => {
  it("emits the split browser/edge policy with no origin diagnostics on success", async () => {
    const response = await handleSnapshotGet("sample", async () => fixture("sample"));

    expect(response.headers.get("Cache-Control")).toBe(SNAPSHOT_BROWSER_CACHE);
    expect(response.headers.get("cloudflare-cdn-cache-control")).toBe(SNAPSHOT_EDGE_CACHE);
    expect(response.headers.get("X-Schematic-Cache")).toBeNull();
    expect(response.headers.get("X-Schematic-Snapshot-Age")).toBeNull();
  });

  it("rejects unsupported snapshot locales without caching an error", async () => {
    const getter = vi.fn(async () => fixture("sample"));
    const response = await handleSnapshotGet("sample", getter, "de-DE");

    expect(response.status).toBe(400);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(getter).not.toHaveBeenCalled();
  });

  it("unknown agency IDs return 404 and never fall back to the active provider", async () => {
    const response = await handleSnapshotGet("no-such-agency");

    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/Unknown agency/);
  });

  it("malformed agency ID %p returns 400 no-store", async () => {
    const response = await handleSnapshotGet(undefined);
    expect(response.status).toBe(400);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("failed cold refresh returns 503 no-store and never an empty all-clear", async () => {
    const response = await handleSnapshotGet("sample", async () => {
      throw new Error("upstream down");
    });

    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.error).toBeTruthy();
    expect(body.alerts).toBeUndefined();
  });

  it("failed warm refresh keeps serving the last valid snapshot, never empty", async () => {
    const t0 = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(t0);
    let shouldFail = false;
    const getter = async () => {
      if (shouldFail) throw new Error("upstream down");
      return fixture("sample");
    };

    await handleSnapshotGet("sample", getter);
    shouldFail = true;
    clock.mockReturnValue(t0 + 16_000);

    const stale = await handleSnapshotGet("sample", getter);
    expect(stale.status).toBe(200);
    const body = (await stale.json()) as AgencySnapshot;
    expect(body.agencyId).toBe("sample");

    await new Promise((resolve) => setTimeout(resolve, 10));
    const retained = await handleSnapshotGet("sample", getter);
    expect(retained.status).toBe(200);
    expect((await retained.json()) as AgencySnapshot).toEqual(body);
  });
});

describe("snapshots carrying merged copy scope", () => {
  const station = { stationId: "hub", stationName: "Hub" };
  const closure = {
    kind: "suspension",
    severity: "severe",
    lifecycle: "active",
    scope: "station",
    title: "Closure",
    startsAt: 0,
    updatedAt: 0,
  } as const;
  const scoped: AgencySnapshot = {
    ...fixture("sample"),
    alerts: [
      {
        ...closure,
        id: "merged",
        copyStationScopes: [{ station, routeIds: ["2"] }],
        wholeRouteIds: ["70"],
      },
      { ...closure, id: "new-closure" },
    ],
  };
  const serve = () => handleSnapshotGet("sample", async () => scoped, "en-CA");

  it("keeps every alert readable to a page with the previous closed schema", async () => {
    const body: unknown = await (await serve()).json();

    const snapshot = Schema.decodeUnknownSync(PreviousSnapshotSchema)(body);

    expect(snapshot.alerts.map(({ id }) => id)).toEqual(["merged", "new-closure"]);
  });

  it("gives a current page each alert's scope back", async () => {
    const snapshot = await fetchSnapshotViaHttp("sample", serve);

    expect(snapshot).toEqual(scoped);
  });
});
