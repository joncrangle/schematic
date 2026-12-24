import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import type { AlertSource, EquipmentList } from "~/agencies/types";
import { buildMapModel, deriveMapProjection } from "~/core/map";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import { normalizeVendorJsonAlerts } from "~/infrastructure/realtime/vendorJsonAlerts";
import contract from "../fixtures/equipment-outages/contract.json";
import { makeStationSchematic } from "../helpers/agency-fixtures";
import { encodeAlertEntity, encodeFeed } from "../helpers/gtfs-rt-binary";

const lists = contract.lists as Record<string, EquipmentList>;
const schematic = makeStationSchematic(["Elm", "Harbor"]);
const stationIndex = schematic.stationIndex;

let serial = 0;
let clock = Date.parse("2026-12-24T12:00:00Z");
const unit = (fields: object) => ({
  id: "7",
  kind: "ELEVATOR",
  code: "feed-elm",
  name: "Elm",
  where: "Elevator between street and platform",
  ...fields,
});
const reader = (options: { keepFailedPages?: boolean } = { keepFailedPages: true }) => {
  const origin = `https://sample.test/${++serial}`;
  const sources: AlertSource[] = [
    { type: "gtfs-rt", url: `${origin}/alerts` },
    {
      type: "json",
      parser: "equipment-outages",
      url: `${origin}/units`,
      coverage: "partial",
      partialOnFailure: true,
      equipmentList: {
        id: "id",
        type: "kind",
        station: "code",
        stationName: "name",
        location: "where",
        details: "more",
      },
    },
  ];
  const requests: string[] = [];
  const read = (units: () => Response, alerts?: () => Response) =>
    Effect.runPromise(
      fetchAgencyAlerts({
        agencyId: "sample",
        sources,
        now: () => clock,
        timeZone: "America/New_York",
        schematic,
        stationIndex,
        ...options,
        fetch: (async (input) => {
          requests.push(String(input).slice(origin.length));
          if (String(input).endsWith("/units")) return units();
          return (
            alerts?.() ??
            new Response(
              new Uint8Array(
                encodeFeed(clock / 1_000, [
                  encodeAlertEntity({ id: "late", effect: 3, selectors: [{ routeId: "1" }] }),
                ]),
              ),
            )
          );
        }) as typeof fetch,
      }),
    );
  return { read, requests };
};
const units =
  (...items: object[]) =>
  () =>
    Response.json(items);
const down = () => new Response(null, { status: 503 });

describe("equipment outages", () => {
  it.each(contract.valid)("normalizes $name", ({ list, payload, expected }) => {
    expect(normalizeVendorJsonAlerts(payload, "equipment-outages", undefined, lists[list])).toEqual(
      expected,
    );
  });
  it.each(contract.invalid)("rejects $name", ({ list, payload }) => {
    expect(() =>
      normalizeVendorJsonAlerts(payload, "equipment-outages", undefined, lists[list]),
    ).toThrow();
  });

  it("stays an accessibility notice at its own station, whatever its wording says", async () => {
    const { alerts } = await reader().read(
      units(
        unit({ more: "No access to station. All service suspended, use the shuttle at Harbor." }),
        unit({ id: "8", code: "undrawn", name: "Harbor" }),
        unit({ id: "9", code: null, name: "Harbor" }),
      ),
    );
    const outages = alerts.filter(({ equipmentOutages }) => equipmentOutages);

    expect(outages).toMatchObject([
      {
        title: "Elm: Elevator out of service",
        scope: "station",
        targets: [{ station: { stationId: "elm" } }],
      },
      { scope: "station" },
      { scope: "station", targets: [{ station: { stationId: "harbor" } }] },
    ]);
    // A listed station we don't draw keeps its name, not a drawn namesake's place.
    expect(outages[1]!.targets).toEqual([{ station: { stationName: "Harbor" } }]);
    expect(outages[0]!.targets).toHaveLength(1);
    for (const outage of outages) {
      expect(outage).toMatchObject({ kind: "accessibility", severity: "normal" });
    }
  });

  it("marks a station for an elevator but not for an escalator", async () => {
    const snapshot = await reader().read(
      units(
        unit({}),
        unit({ kind: "ESCALATOR", code: "feed-harbor", where: "Escalator beside the elevator" }),
      ),
    );

    const { stationAccessibilityOutages } = deriveMapProjection(snapshot, buildMapModel(schematic));

    expect([...stationAccessibilityOutages]).toEqual(["elm"]);
  });

  it("never asks for the list for a push", async () => {
    const { read, requests } = reader({});

    const snapshot = await read(units(unit({})));

    expect(requests).toEqual(["/alerts"]);
    expect(snapshot.freshness).toBe("live");
  });

  it("leaves an agency read in full live", async () => {
    await expect(reader().read(units(unit({})))).resolves.toMatchObject({ freshness: "live" });
  });

  it.each([
    ["fails", down],
    ["answers with an empty list", units()],
    ["answers with a web page", () => new Response("<html></html>")],
  ])("keeps the last list for a day when the next read %s", async (_, failure) => {
    const { read } = reader();
    await read(units(unit({})));
    for (const minutes of [20, 60]) {
      clock += minutes * 60_000;
      const kept = await read(failure);
      expect(kept).toMatchObject({ freshness: "stale", partialRead: true });
      expect(kept.partialCoverage).toBeUndefined();
      expect(kept.alerts.map(({ title }) => title)).toContain("Elm: Elevator out of service");
    }
    clock += 25 * 3_600_000;
    const expired = await read(failure);
    expect(expired.freshness).toBe("stale");
    expect(expired.alerts.some(({ equipmentOutages }) => equipmentOutages)).toBe(false);
  });

  it("never stands in for the service alerts when they fail", async () => {
    await expect(reader().read(units(unit({})), down)).rejects.toThrow();
  });
});
