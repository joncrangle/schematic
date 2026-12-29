import { interpretSnapshot } from "~/domain/interpretSnapshot";
import { Effect, Schema } from "effect";
import { JsonAlertParserSchema } from "~/agencies/types";
import { describe, expect, it } from "vitest";
import { normalizeVendorJsonAlerts } from "~/infrastructure/realtime/vendorJsonAlerts";
import { decodeGenericJsonAlertFeed } from "~/infrastructure/realtime/genericJsonAlertDecoder";
import contract from "../fixtures/vendor-json/contract.json";

/** A case's `routeIds`, which the JSON import types as a union with its absence. */
const declared = (ids?: object) => ids as Readonly<Record<string, string | null>> | undefined;

describe("vendor JSON advisory contracts", () => {
  it.each(contract.valid)("normalizes $name", ({ parser, payload, expected, routeIds }) => {
    expect(
      normalizeVendorJsonAlerts(
        payload,
        Schema.decodeUnknownSync(JsonAlertParserSchema)(parser),
        undefined,
        undefined,
        undefined,
        declared(routeIds),
      ),
    ).toEqual(expected);
  });
  it.each(contract.invalid)("rejects $name", ({ parser, payload, routeIds }) => {
    expect(() =>
      normalizeVendorJsonAlerts(
        payload,
        Schema.decodeUnknownSync(JsonAlertParserSchema)(parser),
        undefined,
        undefined,
        undefined,
        declared(routeIds),
      ),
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
  it("holds each flagged closure to its own route or stop, and never rates an elevator severe", async () => {
    const now = Date.parse("2026-12-24T03:00:00Z");
    const flagged = contract.valid.find(({ parser }) => parser === "flagged-service-alerts")!;
    const { alerts } = normalizeVendorJsonAlerts(flagged.payload, "flagged-service-alerts");
    const feed = await Effect.runPromise(decodeGenericJsonAlertFeed(alerts, now));
    const read = Object.fromEntries(
      interpretSnapshot(feed, { agencyId: "sample", now }).alerts.map(
        ({ id, scope, kind, severity }) => [id, `${scope} ${kind} ${severity}`],
      ),
    );
    expect(read).toMatchObject({
      "1": "route suspension severe",
      "1:others": "route information normal",
      "2": "station suspension severe",
      "3": "network accessibility normal",
      "4": "route suspension severe",
      "6": "network suspension severe",
    });
  });
  it("never reads a listed closure with entities undefined as a network suspension", async () => {
    const now = Date.parse("2026-10-24T00:00:00Z");
    const { alerts } = normalizeVendorJsonAlerts(
      [
        {
          id: "a",
          effect: "NO_SERVICE",
          headerText: "Stop closure",
          descriptionText: "The stop at Elm is closed.",
          informedEntities: undefined,
        },
      ],
      "gtfs-alert-list",
    );
    const feed = await Effect.runPromise(decodeGenericJsonAlertFeed(alerts, now));
    const snapshot = interpretSnapshot(feed, { agencyId: "sample", now });
    expect(snapshot.alerts).toHaveLength(1);
    expect(snapshot.alerts[0]).toMatchObject({ scope: "network" });
    expect(snapshot.alerts[0].severity).not.toBe("severe");
  });
  it("keeps one agency's notices from a list it shares, and every notice naming no route", () => {
    const notice = (headerText: string, ...informedEntities: object[]) => ({
      headerText,
      informedEntities,
    });
    const read = (payload: unknown) =>
      normalizeVendorJsonAlerts(payload, "gtfs-alert-list", undefined, undefined, "^8\\d\\d$");
    const buses = notice("Bus detour", { routeId: "18" }, { routeId: "180", stopId: "s1" });
    expect(
      read([
        buses,
        notice("New train line", { routeId: "899" }),
        notice("Both", { routeId: "801", stopId: "s2" }, { routeId: "18", stopId: "s3" }),
        notice("Stop only", { stopId: "s4" }),
        notice("Everyone", { agencyId: "" }),
      ]).alerts,
    ).toMatchObject([
      { title: "New train line", targets: [{ routeId: "899" }] },
      { title: "Both", routes: ["801"], targets: [{ routeId: "801", stopId: "s2" }] },
      { title: "Stop only", targets: [{ stopId: "s4" }] },
      { title: "Everyone", targets: [] },
    ]);
    // Only other agencies' notices is a clean read, not a broken list.
    expect(read([buses])).toEqual({ alerts: [], partial: false });
  });
  it("leaves a line range unscoped to stations: Service Suspended Between Central Station and North Station", () => {
    const title = "Service Suspended Between Central Station and North Station";

    const { alerts } = normalizeVendorJsonAlerts(
      {
        content: `<div class="collapsible-item"><h4 class="collapsible-item-title">${title}</h4><div class="collapsible-item-body"><p>Plan ahead.</p></div></div>`,
      },
      "cms-collapsible-notices",
      { C: ["Central Station"], N: ["North Station"] },
    );
    expect(alerts).toEqual([{ id: `cms-notice:${title}`, title, description: "Plan ahead." }]);
  });
});
