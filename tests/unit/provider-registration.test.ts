import { describe, it, expect } from "vitest";
import { validateProvider } from "../../src/agencies/validateProvider";
import { allProviders } from "../../src/agencies/registry";
import type { AgencyAlert, AgencyProvider } from "../../src/agencies/types";
import { deriveLineStatuses } from "../../src/domain/interpretSnapshot";
import { buildMapModel } from "../../src/core/map";
import { makeTestProvider } from "../helpers/agency-fixtures";
const jsonProvider = makeTestProvider({
  alerts: [
    {
      type: "gtfs-rt",
      format: "json",
      url: "https://example.test/Gtfs/Feed/Alerts",
      auth: { type: "query_param", parameterName: "key", secretName: "FEED_API_KEY" },
    },
    {
      type: "gtfs-rt",
      format: "json",
      url: "https://example.test/UP/Gtfs/Feed/Alerts",
      auth: { type: "query_param", parameterName: "key", secretName: "FEED_API_KEY" },
    },
  ],
});
const newsProvider = makeTestProvider({
  alerts: [
    {
      type: "web",
      url: "https://example.test/Modules/News/en/serviceadvisories",
      parser: "ghd-news-service-advisories",
      maxAgeMinutes: 10080,
    },
  ],
});

describe("registry fail-fast registration", () => {
  it("retries a transient alert-feed failure before rejecting the snapshot", async () => {
    const authenticatedProvider = jsonProvider;
    const attempts = new Map<string, number>();
    await authenticatedProvider.snapshot?.get({
      fetch: (async (input: RequestInfo | URL) => {
        const url = String(input);
        const count = (attempts.get(url) ?? 0) + 1;
        attempts.set(url, count);
        if (url.includes("/Gtfs/Feed/Alerts") && !url.includes("/UP/") && count === 1) {
          return new Response("temporary upstream failure", { status: 503 });
        }
        return new Response(
          JSON.stringify({
            header: { gtfs_realtime_version: "2.0", timestamp: 0 },
            entity: [],
          }),
          { status: 200 },
        );
      }) as unknown as typeof globalThis.fetch,
      now: () => 1_800_000_000_000,
      getSecret: (name) => (name === "FEED_API_KEY" ? "alert-key" : undefined),
    });

    const standardAlertsUrl = [...attempts.keys()].find(
      (url) => url.includes("/Gtfs/Feed/Alerts") && !url.includes("/UP/"),
    );
    expect(standardAlertsUrl).toBeDefined();
    expect(attempts.get(standardAlertsUrl!)).toBe(2);
  });

  /**
   * These vectors mirror `test_parse_standard_route_tokens` in
   * `services/alert-feed-daemon/src/util/text.rs`, which is the Rust counterpart
   * of this tokenizer and the authoritative side of the pair. The daemon renders
   * the same GHD module through `parse_standard_route_tokens`; the Core parser
   * must agree with it, so if these two ever disagree, the Rust expectation
   * wins and the TypeScript tokenizer is what gets corrected.
   */
  it("tokenizes GHD routes: a longer slash-joined group", async () => {
    const expected = ["101", "202", "303"];

    const snapshot = await routeIdsFromAdvisory("Route 101/202/303 detour");

    expect(snapshot.alerts[0]?.affectedRouteIds ?? []).toEqual(expected);
  });

  it("expires an advisory the page never dates, so an unpruned archive cannot reach riders", async () => {
    // The module keeps every advisory it publishes, and these pages state no
    // period, so nothing but the declared max age retires a notice.
    const advisory = (title: string, postedOn: string) => `
      <div class="blogItem"><div class="blogItem-contentContainer">
        <h2><a class="newsTitle" href="/en/news/${title.replace(/\W+/g, "-")}.aspx">${title}</a></h2>
        <div class="blogPostDate"><p>Posted on ${postedOn}</p></div>
        <p>Stops 9001 will not be serviced.</p>
      </div></div>`;

    const now = Date.parse("2026-09-26T20:00:00Z");
    const snapshot = await newsProvider.snapshot!.get({
      fetch: (async () =>
        new Response(
          advisory("Route 101 stops closed", "September 22, 2026") +
            advisory("Advisory from a previous year", "January 9, 2024"),
          { status: 200 },
        )) as unknown as typeof fetch,
      now: () => now,
    });

    const byTitle = Object.fromEntries(
      snapshot.alerts.map((alert) => [alert.title, alert.lifecycle]),
    );
    expect(byTitle["Route 101 stops closed"]).toBe("active");
    expect(byTitle["Advisory from a previous year"]).toBe("expired");

    // The panel only renders active alerts, so the expired one is unreachable.
    expect(
      snapshot.alerts.filter((alert) => alert.lifecycle === "active").map((a) => a.title),
    ).toEqual(["Route 101 stops closed"]);
  });

  it("still prefers a stated end date over the source max age", async () => {
    const now = Date.parse("2026-08-29T12:00:00Z");
    const snapshot = await newsProvider.snapshot!.get({
      fetch: (async () =>
        new Response(
          `
          <div class="blogItem"><div class="blogItem-contentContainer">
            <h2><a class="newsTitle" href="https://example.test/en/news/route-detour.aspx">Route 101 detour</a></h2>
            <p><strong>When</strong>: Monday, August 31, 2026, to Friday, September 4, 2026, between 7 a.m. and 7 p.m.</p>
            <p><strong>Routes affected</strong>: 101</p>
          </div></div>`,
          { status: 200 },
        )) as unknown as typeof fetch,
      now: () => now,
    });

    expect(snapshot.alerts[0]).toEqual(
      expect.objectContaining({
        lifecycle: "upcoming",
        startsAt: Date.UTC(2026, 7, 31, 11),
        endsAt: Date.UTC(2026, 8, 4, 23),
      }),
    );
  });
});

/** Runs one advisory's "Routes affected" value through the real GHD parser. */
async function routeIdsFromAdvisory(routes: string) {
  const html = `
    <div class="blogItem"><div class="blogItem-contentContainer">
      <h2><a class="newsTitle" href="/en/news/advisory.aspx">Service advisory</a></h2>
      <p><strong>Routes affected</strong>: ${routes}</p>
    </div></div>`;
  return newsProvider.snapshot!.get({
    fetch: (async () => new Response(html, { status: 200 })) as unknown as typeof fetch,
    now: () => Date.parse("2026-09-26T12:00:00Z"),
  });
}

interface Violation {
  readonly providerId: string;
  readonly check: string;
  readonly detail: string;
}

const LADDER = ["normal", "degraded", "severe"] as const;

function ladderAlert(severity: (typeof LADDER)[number]): AgencyAlert {
  return {
    id: `conformance-${severity}`,
    kind: "delay",
    severity,
    lifecycle: "active",
    scope: "network",
    affectedLineIds: [],
    title: `synthetic ${severity} alert`,
    startsAt: 0,
    updatedAt: 0,
  };
}

function collectConformanceViolations(
  providers: readonly AgencyProvider[],
  deriveStatuses: typeof deriveLineStatuses = deriveLineStatuses,
): readonly Violation[] {
  const violations: Violation[] = [];
  const seenIds = new Set<string>();

  for (const provider of providers) {
    const id = provider.manifest.id;
    const record = (check: string, detail: string) =>
      violations.push({ providerId: id, check, detail });

    try {
      validateProvider(provider);
    } catch (error) {
      record("contract-validation", String(error));
    }

    if (seenIds.has(id)) {
      record("unique-agency-id", `"${id}" registered more than once`);
    }
    seenIds.add(id);

    const declaredLineIds = provider.schematic?.lines.map((line) => line.id) ?? [];

    if (provider.schematic) {
      try {
        const topology = buildMapModel(provider.schematic);
        const declared = new Set(declaredLineIds);

        for (const station of provider.schematic.stations) {
          for (const lineId of station.lines) {
            if (!declared.has(lineId)) {
              record(
                "schematic-compiles",
                `station "${station.name}" references undeclared line "${lineId}"`,
              );
            }
          }
        }

        if (topology.lineList.length !== provider.schematic.lines.length) {
          record("schematic-compiles", "compiled line list diverged from declaration");
        }
      } catch (error) {
        record("schematic-compiles", String(error));
      }
    }

    if (typeof provider.snapshot?.get !== "function") {
      record("snapshot-port", "alert-centric snapshot.get is not implemented");
    }

    if (provider.manifest.stationService && typeof provider.createStationsSource !== "function") {
      record("stations-source-port", "stationService agency declares no createStationsSource");
    }

    if (typeof provider.createTopologySource === "function") {
      const feeds = provider.staticTopology?.feeds ?? [];
      if (feeds.length === 0) {
        record(
          "topology-seeding-port",
          "provider with createTopologySource declares no staticTopology.feeds",
        );
      } else {
        for (const [idx, feed] of feeds.entries()) {
          if (!feed.url || !feed.url.startsWith("http")) {
            record(
              "topology-seeding-port",
              `feed[${idx}] has missing or invalid URL "${feed.url}"`,
            );
          }
        }
      }
    }

    const statuses = deriveStatuses(
      LADDER.map((severity) => ({
        ...ladderAlert(severity),
        affectedLineIds: declaredLineIds,
      })),
      declaredLineIds,
    );

    for (const lineId of declaredLineIds) {
      const status = statuses[lineId];
      if (!status) {
        record("severity-mapping-total", `no status derived for line "${lineId}"`);
      } else if (!LADDER.includes(status.severity as (typeof LADDER)[number])) {
        record("severity-mapping-total", `line "${lineId}" severity outside ladder`);
      }
    }
  }

  return violations;
}

describe("provider conformance kit", () => {
  const providers = allProviders();

  it("registered agency modules conform on every check", () => {
    expect(providers.length).toBeGreaterThan(0);
    expect(collectConformanceViolations(providers)).toEqual([]);
  });
});
