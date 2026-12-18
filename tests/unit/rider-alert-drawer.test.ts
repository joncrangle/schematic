import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { decodeRiderAlertDrawer } from "~/infrastructure/realtime/riderAlertDrawerParser";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import contract from "../fixtures/rider-alert-drawer/contract.json";

const { source, routeNames, notice: shared } = contract;
const now = 1795953600000;
const decode = (html: string) => decodeRiderAlertDrawer(html, source, now, routeNames);

describe("rider alert drawer", () => {
  it.each(contract.cases.filter((entry) => !("error" in entry)))("$name", (entry) => {
    expect(decode(entry.html).alerts).toEqual(
      entry.notices?.map((notice) => ({
        ...shared,
        ...notice,
        sourceFields: { category: shared.category },
        updatedAt: now,
      })),
    );
  });

  it.each(contract.cases.filter((entry) => "error" in entry))("$name", (entry) => {
    expect(() => decode(entry.html)).toThrow();
  });
});

it("serves the declared source with its route ids", async () => {
  const snapshot = await Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "sample",
      sources: [{ type: "web", parser: "rider-alert-drawer", url: source, routeNames }],
      fetch: (async () => new Response(contract.cases[0]!.html)) as typeof fetch,
      now: () => now,
      timeZone: "UTC",
    }),
  );
  expect(snapshot.alerts.map((alert) => alert.affectedRouteIds ?? [])).toEqual(
    contract.cases[0]!.notices?.map((notice) => notice.routeIds),
  );
});
