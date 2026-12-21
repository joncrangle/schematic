import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { AlertSourceSchema } from "~/agencies/types";
import { decodeGenericJsonAlertFeed } from "~/infrastructure/realtime/genericJsonAlertDecoder";
import { normalizeEtransitServiceAlerts } from "~/infrastructure/realtime/etransitServiceAlerts";
import { normalizeVendorJsonAlerts } from "~/infrastructure/realtime/vendorJsonAlerts";

const entity = (setting: number | null, extra: Record<string, unknown> = {}) => ({
  gtfsStopId: null,
  stopId: null,
  gtfsRouteId: null,
  globalRouteSettingId: setting,
  masterRouteSettingId: setting,
  routeType: null,
  directionId: null,
  ...extra,
});
const notice = (overrides: Record<string, unknown> = {}) => ({
  causeId: 10,
  causeText: "Construction",
  effectId: 4,
  effectText: "Detour",
  severity: 2,
  severityText: "Info",
  activePeriodStart: "2026-12-01T00:00:00",
  activePeriodEnd: "2027-01-10T00:00:00",
  activePeriodDescription: "Short text",
  headerText: "Bridge reroute",
  fullDescriptionText: "Route 4 will reroute.",
  moreInfoUrl: "https://sample.test/bridge",
  externalServiceAlertId: "",
  effectedEntities: [entity(3)],
  ...overrides,
});
const board = (...result: unknown[]) => ({ success: true, error: null, result });
const routeIds = { "3": "R4", "5": "R9", "8": null };

describe("eTransit service alerts", () => {
  it("scopes a notice to the static routes its settings map to", () => {
    const { alerts } = normalizeEtransitServiceAlerts(
      board(notice({ effectedEntities: [entity(3), entity(5)] })),
      routeIds,
    );
    expect(alerts).toEqual([
      {
        title: "Bridge reroute",
        description: "Route 4 will reroute.\nhttps://sample.test/bridge",
        effect: "DETOUR",
        category: "Construction",
        severity: "INFO",
        routes: ["R4", "R9"],
        targets: [],
        activePeriod: { start: "2026-12-01T00:00:00.000Z", end: "2027-01-11T00:00:00.000Z" },
      },
    ]);
  });

  it("covers the whole operator for a setting nobody declared, so it is never unseen", () => {
    const { alerts } = normalizeEtransitServiceAlerts(
      board(notice({ effectedEntities: [entity(3), entity(99)] })),
      routeIds,
    );
    expect(alerts[0]).toMatchObject({ agencyWide: true, affectsAllRoutes: true });
    expect(alerts[0]).not.toHaveProperty("routes");
  });

  it("covers the whole operator when it names no entity or an entity naming nothing", () => {
    const { alerts } = normalizeEtransitServiceAlerts(
      board(notice({ effectedEntities: [] }), notice({ effectedEntities: [entity(null)] })),
      routeIds,
    );
    expect(alerts).toHaveLength(2);
    for (const alert of alerts) {
      expect(alert).toMatchObject({ agencyWide: true, affectsAllRoutes: true });
    }
  });

  it("drops a notice only when every entity is a route declared outside the feed", () => {
    const outside = normalizeEtransitServiceAlerts(
      board(notice({ effectedEntities: [entity(8)] })),
      routeIds,
    );
    expect(outside.alerts).toEqual([]);
    const mixed = normalizeEtransitServiceAlerts(
      board(notice({ effectedEntities: [entity(8), entity(3)] })),
      routeIds,
    );
    expect(mixed.alerts[0]).toMatchObject({ routes: ["R4"] });
  });

  it("keeps stop-only entities as stop targets and reads open periods and unknown effects", () => {
    const { alerts } = normalizeEtransitServiceAlerts(
      board(
        notice({
          effectId: 99,
          severity: 4,
          activePeriodEnd: null,
          effectedEntities: [entity(null, { gtfsStopId: "oak" })],
        }),
      ),
      routeIds,
    );
    expect(alerts[0]).toMatchObject({
      effect: "UNKNOWN_EFFECT",
      severity: "SEVERE",
      routes: [],
      targets: [{ stopId: "oak" }],
      activePeriod: { start: "2026-12-01T00:00:00.000Z" },
    });
  });

  it("keeps a successful empty list as a quiet board and fails anything else", () => {
    expect(normalizeEtransitServiceAlerts(board())).toEqual({ alerts: [], partial: false });
    expect(() => normalizeEtransitServiceAlerts({ success: false, result: [] })).toThrow();
    expect(() => normalizeEtransitServiceAlerts({ success: true })).toThrow();
    expect(() => normalizeEtransitServiceAlerts([])).toThrow();
    expect(() =>
      normalizeEtransitServiceAlerts(
        board(notice({ headerText: "", fullDescriptionText: "", activePeriodDescription: "" })),
      ),
    ).toThrow();
    expect(() =>
      normalizeEtransitServiceAlerts(board(notice({ activePeriodStart: "yesterday" }))),
    ).toThrow();
  });

  it("is a registered JSON parser whose route map is part of the source", () => {
    const source = Schema.decodeUnknownSync(AlertSourceSchema)({
      type: "json",
      parser: "etransit-service-alerts",
      url: "https://sample.test/service-alerts",
      timestampMode: "agency-local-wall-clock",
      routeIds,
    });
    expect(source).toMatchObject({ parser: "etransit-service-alerts", routeIds });
    const payload = normalizeVendorJsonAlerts(
      board(notice()),
      "etransit-service-alerts",
      undefined,
      routeIds,
    );
    expect(payload.alerts).toHaveLength(1);
  });

  it("resolves wall-clock periods in the agency zone and ends on the last listed day", async () => {
    const { alerts } = normalizeEtransitServiceAlerts(board(notice()), routeIds);
    const feed = await Effect.runPromise(
      decodeGenericJsonAlertFeed(alerts, Date.parse("2026-12-21T18:00:00Z"), {
        timestampMode: "agency-local-wall-clock",
        timeZone: "America/Chicago",
      }),
    );
    expect(feed.alerts[0]).toMatchObject({
      startsAt: Date.parse("2026-12-01T06:00:00Z"),
      endsAt: Date.parse("2027-01-11T06:00:00Z"),
      routeIds: ["R4"],
    });
  });
});
