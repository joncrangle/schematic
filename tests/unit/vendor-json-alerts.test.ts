import { interpretSnapshot } from "~/domain/interpretSnapshot";
import { Effect, Schema } from "effect";
import { AlertSourceSchema, JsonAlertParserSchema } from "~/agencies/types";
import { describe, expect, it } from "vitest";
import { normalizeVendorJsonAlerts } from "~/infrastructure/realtime/vendorJsonAlerts";
import { decodeGenericJsonAlertFeed } from "~/infrastructure/realtime/genericJsonAlertDecoder";
import contract from "../fixtures/vendor-json/contract.json";

describe("vendor JSON advisory contracts", () => {
  it.each(contract.valid)("normalizes $name", ({ parser, payload, expected }) => {
    expect(
      normalizeVendorJsonAlerts(payload, Schema.decodeUnknownSync(JsonAlertParserSchema)(parser)),
    ).toEqual(expected);
  });
  it.each(contract.invalid)("rejects $name", ({ parser, payload }) => {
    expect(() =>
      normalizeVendorJsonAlerts(payload, Schema.decodeUnknownSync(JsonAlertParserSchema)(parser)),
    ).toThrow();
  });
  it("keeps rendered closures at stops and cancellations at trips through interpretation", async () => {
    const payload = contract.valid
      .filter((entry) => entry.parser === "rendered-advisory-board")
      .flatMap<unknown>((entry) => entry.expected.alerts);
    const feed = await Effect.runPromise(
      decodeGenericJsonAlertFeed(payload, Date.parse("2026-10-24T00:00:00Z")),
    );
    const snapshot = interpretSnapshot(feed, {
      agencyId: "sample",
      now: Date.parse("2026-10-24T00:00:00Z"),
    });
    expect(snapshot.alerts.filter((alert) => alert.scope === "station")).toHaveLength(1);
    expect(snapshot.alerts.find((alert) => alert.scope === "trip")).toMatchObject({
      severity: "degraded",
    });
    expect(
      snapshot.alerts.filter((alert) => alert.severity === "severe" && alert.scope === "route"),
    ).toHaveLength(0);
  });
  it.each([undefined, [], [{}]])(
    "never reads a listed closure with entities %j as a network suspension",
    async (informedEntities) => {
      const now = Date.parse("2026-10-24T00:00:00Z");
      const { alerts } = normalizeVendorJsonAlerts(
        [
          {
            id: "a",
            effect: "NO_SERVICE",
            headerText: "Stop closure",
            descriptionText: "The stop at Elm is closed.",
            informedEntities,
          },
        ],
        "gtfs-alert-list",
      );
      const feed = await Effect.runPromise(decodeGenericJsonAlertFeed(alerts, now));
      const snapshot = interpretSnapshot(feed, { agencyId: "sample", now });
      expect(snapshot.alerts).toHaveLength(1);
      expect(snapshot.alerts[0]).toMatchObject({ scope: "network" });
      expect(snapshot.alerts[0].severity).not.toBe("severe");
    },
  );
  it("rejects a JSON request body without POST", () => {
    expect(() =>
      Schema.decodeUnknownSync(AlertSourceSchema)({
        type: "json",
        parser: "generic-alert-feed",
        url: "https://sample.test/alerts",
        body: {},
      }),
    ).toThrow();
  });
  it("keeps a CMS notice at the station its headline names, not one only its body mentions", () => {
    const panel = (id: string, title: string, body: string) =>
      `<div class="collapsible-item" id="${id}"><h4 class="collapsible-item-title">${title}</h4><div class="collapsible-item-body">${body}</div></div>`;
    const { alerts } = normalizeVendorJsonAlerts(
      {
        content:
          panel("a", "Central Station Elevator Work", "<p>Use North Station.</p>") +
          panel("b", "Fare Reminder", "<p>Central Station kiosks accept cards.</p>"),
      },
      "cms-collapsible-notices",
      { C: ["Central Station"], N: ["North Station"] },
    );
    expect(alerts).toMatchObject([
      { stops: ["C"], targets: [{ stopId: "C" }] },
      { id: "cms-notice:b" },
    ]);
    expect(alerts).not.toHaveProperty("1.stops");
  });
  it.each([
    "Service Suspended Between Central Station and North Station",
    "Shuttle Buses South of Central Station",
    "No Trains North Of Central Station",
    "Service Suspended From Central Station to North Station",
  ])("leaves a line range unscoped to stations: %s", (title) => {
    const { alerts } = normalizeVendorJsonAlerts(
      {
        content: `<div class="collapsible-item"><h4 class="collapsible-item-title">${title}</h4><div class="collapsible-item-body"><p>Plan ahead.</p></div></div>`,
      },
      "cms-collapsible-notices",
      { C: ["Central Station"], N: ["North Station"] },
    );
    expect(alerts).toEqual([{ id: `cms-notice:${title}`, title, description: "Plan ahead." }]);
  });
  it("accepts station aliases only on the parser that reads them", () => {
    const source = {
      type: "json",
      url: "https://sample.test/alerts",
      stopNames: { C: ["Central Station"] },
    };
    const decode = Schema.decodeUnknownSync(AlertSourceSchema);
    expect(() => decode({ ...source, parser: "cms-collapsible-notices" })).not.toThrow();
    expect(() => decode({ ...source, parser: "generic-alert-feed" })).toThrow();
  });
  it("keeps distinct zero-ID route detours and restricts a stop notice to its stop", async () => {
    const { alerts } = normalizeVendorJsonAlerts(
      [
        { id: 0, message: "Detour", routeNum: 41, stopNum: 0, isForDetour: true, type: "Alert" },
        { id: 0, message: "Detour", routeNum: 42, stopNum: 0, isForDetour: true, type: "Alert" },
        {
          id: 0,
          message: "Stop closed",
          routeNum: 41,
          stopNum: 81,
          isForDetour: true,
          type: "Alert",
        },
      ],
      "mapstrat-broadcast",
    );
    const feed = await Effect.runPromise(decodeGenericJsonAlertFeed(alerts, 1_800_000_000_000));
    expect(new Set(feed.alerts.map((a) => a.id)).size).toBe(3);
    expect(feed.alerts.map((a) => a.routeIds)).toEqual([["41"], ["42"], ["41"]]);
    expect(feed.alerts[2].targets).toEqual([{ stopId: "81" }]);
  });
  it("interprets displayed clock deadlines in the agency timezone", async () => {
    const { alerts } = normalizeVendorJsonAlerts(
      {
        totalCount: 1,
        value: [
          {
            document: {
              Title: "Trunk A",
              RouteTitle: "Trunk A",
              Detour: "Race",
              RoutesAffected: "/race.pdf",
              Approx_x002e_StartDate: "Sunday, October 18, 2026, Start of Service",
              Approx_x002e_EndDate: "Sunday, October 18, 2026, 11:00 AM",
            },
          },
        ],
      },
      "eum-search-advisories",
    );
    const feed = await Effect.runPromise(
      decodeGenericJsonAlertFeed(alerts, 1_800_000_000_000, {
        timestampMode: "agency-local-wall-clock",
        timeZone: "America/Toronto",
      }),
    );
    expect(feed.alerts[0].startsAt).toBe(Date.parse("2026-10-18T04:00:00Z"));
    expect(feed.alerts[0].endsAt).toBe(Date.parse("2026-10-18T15:00:00Z"));
  });
});

it("keeps an active route delay separate from another route's recovery", async () => {
  const scenario = contract.valid.find(
    (c) => c.name === "mixed incident status is separated by affected route",
  )!;
  const normalized = normalizeVendorJsonAlerts(scenario.payload, "everbridge-messages");
  const feed = await Effect.runPromise(
    decodeGenericJsonAlertFeed(normalized.alerts, Date.parse("2026-01-10T12:05:00Z")),
  );
  const snapshot = interpretSnapshot(feed, {
    agencyId: "fictional",
    now: Date.parse("2026-01-10T12:05:00Z"),
    interpretation: {
      lineIds: ["AAA-BB", "DDD-EE"],
      rules: [
        {
          priority: 100,
          match: { sourceField: "reason", sourceValue: "restoration" },
          result: { kind: "information", severity: "normal" },
        },
        {
          priority: 50,
          match: { textIncludes: ["delays continue"] },
          result: { kind: "delay", severity: "degraded" },
        },
      ],
    },
  });
  expect(
    snapshot.alerts.map((a) => ({ routes: a.affectedRouteIds, severity: a.severity })),
  ).toEqual([
    { routes: ["AAA-BB"], severity: "normal" },
    { routes: ["DDD-EE"], severity: "degraded" },
  ]);
});
