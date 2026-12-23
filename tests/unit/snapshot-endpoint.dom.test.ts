vi.mock("~/agencies/agencyCatalog", async () => {
  const { makeTestManifest, makeTestSchematic, testAgencyCatalog } =
    await import("../helpers/agency-fixtures");
  const page = makeTestManifest({
    id: "page-only",
    alerts: [
      { type: "gtfs-rt", url: "https://page.test/alerts", coverage: "partial" },
      {
        type: "web",
        parser: "notice-blocks",
        url: "https://page.test/faq",
        coverage: "partial",
        partialOnFailure: true,
        noticeBlocks: { block: '[id^="post"]', datedLines: "Alerts" },
      },
    ],
  });
  return {
    agencyCatalog: [...testAgencyCatalog, { manifest: page, schematic: makeTestSchematic() }],
  };
});
// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as Schema from "effect/Schema";
import type { AgencySnapshot } from "~/agencies/types";
import { fetchSnapshotViaHttp } from "~/hooks/useAgencySnapshot";
import { PreviousSnapshotSchema } from "../helpers/previous-snapshot-schema";
import { createFakeConditionalCache } from "../helpers/fake-conditional-cache";
import { encodeAlertEntity, encodeFeed } from "../helpers/gtfs-rt-binary";
import { getAgencyById } from "~/agencies";
import { resetHostingTargetProbeForTesting } from "~/infrastructure/env/hostingTarget";
import { createServerAgencyRuntime } from "~/services/AgencyRuntimeServer";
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
  vi.unstubAllGlobals();
  resetHostingTargetProbeForTesting();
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

describe("a closure only a web page states", () => {
  const stubHost = (host: string) => {
    if (host === "cloudflare") {
      vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
      vi.stubGlobal("caches", { default: createFakeConditionalCache().cache });
    }
    resetHostingTargetProbeForTesting();
  };
  const page = (day: string) =>
    `<html><body><div id="post"><p>Alerts</p><p>${day}: No service</p></div></body></html>`;

  it.each(["self-hosted", "cloudflare"])(
    "outlives failed reads of its page on %s",
    async (host) => {
      stubHost(host);
      const clock = vi.spyOn(Date, "now");
      let html: string | undefined;
      vi.stubGlobal("fetch", async (url: string) => {
        if (url.endsWith("/alerts"))
          return new Response(new Uint8Array(encodeFeed(Date.now() / 1000, [])));
        return html ? new Response(html) : new Response(null, { status: 500 });
      });
      // Each read is a new isolate: only the page cache carries over.
      const read = async (at: string, body?: string) => {
        clock.mockReturnValue(Date.parse(at));
        html = body;
        resetSnapshotCachesForTests();
        const response = await handleSnapshotGet("page-only");
        const { alerts, freshness } = (await response.json()) as AgencySnapshot;
        return { freshness, notices: alerts.map(({ title, lifecycle }) => [title, lifecycle]) };
      };
      const closed = (lifecycle: string) => ({
        freshness: "stale",
        notices: [["December 25, 2026: No service", lifecycle]],
      });
      const nothing = { freshness: "stale", notices: [] };

      expect(await read("2026-12-24T20:00-05:00", page("December 25, 2026"))).toEqual(
        closed("upcoming"),
      );
      // Later failures find an entry already marked failed, seconds or hours before.
      for (const at of ["10:00:00", "10:00:05", "10:01:00", "19:00:00"])
        expect(await read(`2026-12-25T${at}-05:00`)).toEqual(closed("active"));
      // Push evaluation reads without this option, so a kept notice never reaches it.
      const pushed = await createServerAgencyRuntime(getAgencyById("page-only")!).getSnapshot();
      expect(pushed.alerts).toEqual([]);
      expect(await read("2026-12-25T20:01-05:00")).toEqual(nothing);

      await read("2026-12-25T21:00-05:00", page("December 25, 2026"));
      expect((await read("2026-12-26T03:00-05:00")).notices).not.toContainEqual(
        closed("active").notices[0],
      );

      // A page that loads with its notices gone drops them, and a later failure can't restore them.
      await read("2026-12-25T21:00-05:00", page("December 25, 2026"));
      expect(await read("2026-12-25T21:01-05:00", "<html><body>FAQ</body></html>")).toEqual(
        nothing,
      );
      expect(await read("2026-12-25T21:02-05:00")).toEqual(nothing);
    },
  );

  it("follows the held snapshot when no source loads", async () => {
    stubHost("cloudflare");
    const start = Date.parse("2026-12-25T10:00-05:00");
    const clock = vi.spyOn(Date, "now");
    const feed = encodeFeed(start / 1000, [
      encodeAlertEntity({
        id: "detour",
        selectors: [{ routeId: "9" }],
        effect: 4,
        headline: "Detour",
      }),
    ]);
    let isUp = true;
    vi.stubGlobal("fetch", async (url: string) => {
      if (!isUp) return new Response(null, { status: 500 });
      return new Response(
        url.endsWith("/alerts") ? new Uint8Array(feed) : page("December 25, 2026"),
      );
    });
    const titlesAfter = async (seconds: number) => {
      clock.mockReturnValue(start + seconds * 1000);
      const response = await handleSnapshotGet("page-only");
      return ((await response.json()) as AgencySnapshot).alerts.map(({ title }) => title).sort();
    };
    const closure = "December 25, 2026: No service";

    expect(await titlesAfter(0)).toEqual([closure, "Detour"]);
    isUp = false;
    // The grace period runs from the first failure, at 20 seconds, and ends during a cooldown.
    for (const seconds of [20, 25, 70, 79])
      expect(await titlesAfter(seconds)).toEqual([closure, "Detour"]);
    for (const seconds of [80, 100, 3600]) expect(await titlesAfter(seconds)).toEqual([closure]);
    isUp = true;
    expect(await titlesAfter(3620)).toEqual([closure, "Detour"]);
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
