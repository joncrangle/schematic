import { Effect } from "effect";
import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import type { AlertSource, EquipmentList } from "~/agencies/types";
import { buildMapModel, deriveMapProjection } from "~/core/map";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import { createFeedPollingFetch } from "~/infrastructure/realtime/feedPolling";
import { normalizeVendorJsonAlerts } from "~/infrastructure/realtime/vendorJsonAlerts";
import contract from "../fixtures/equipment-outages/contract.json";
import { makeStationSchematic } from "../helpers/agency-fixtures";
import { createFakeConditionalCache } from "../helpers/fake-conditional-cache";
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

  describe("beside the operator's own notice", () => {
    const notice = (headline: string, effect = 8, id = "notice") =>
      encodeAlertEntity({ id, effect, headline, selectors: [{ agencyId: "sample" }] });
    const readBoth = async (notices: Uint8Array[], ...listed: object[]) => {
      const { alerts } = await reader().read(
        units(...listed),
        () => new Response(new Uint8Array(encodeFeed(clock / 1_000, notices))),
      );
      return alerts.map(({ title }) => title);
    };
    const HEADLINE = "Elm Station: elevator out of service until May 1";
    const LISTED = "Elm: Elevator out of service";

    it("shows one card with both wordings, at the station", async () => {
      const { alerts } = await reader().read(
        units(unit({})),
        () => new Response(new Uint8Array(encodeFeed(clock / 1_000, [notice(HEADLINE)]))),
      );
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({
        title: HEADLINE,
        kind: "accessibility",
        scope: "station",
        targets: [{ station: { stationId: "elm" } }],
        description: expect.stringContaining("Elevator between street and platform."),
      });
    });

    it.each([
      ["two listed units", [notice(HEADLINE)], [unit({}), unit({ id: "8" })], 3],
      ["two notices", [notice(HEADLINE), notice(`${HEADLINE}.`, 8, "b")], [unit({})], 3],
      ["another station", [notice(HEADLINE)], [unit({ code: "feed-harbor", name: "Harbor" })], 2],
      ["another kind of unit", [notice(HEADLINE)], [unit({ kind: "ESCALATOR" })], 2],
      ["a finished repair", [notice("Elm Station: elevator back in service")], [unit({})], 2],
      ["a closed station", [notice(`${HEADLINE}. Station closed`, 1)], [unit({})], 2],
    ])("keeps every card for %s", async (_, notices, listed, count) => {
      expect(await readBoth(notices, ...listed)).toHaveLength(count);
    });

    it("lists the outage alone without a notice", async () => {
      expect(await readBoth([], unit({}))).toEqual([LISTED]);
    });
  });

  describe("told in one sentence, with a key in the query", () => {
    const KEY = "s3cret-key";
    const url = "https://sentence.test/list?cmd=elev";
    const list: AlertSource = {
      type: "json",
      parser: "equipment-outages",
      url,
      auth: { type: "query_param", parameterName: "key", secretName: "FEED_SAMPLE_KEY" },
      retriesRefusals: true,
      coverage: "partial",
      partialOnFailure: true,
      pollIntervalSeconds: 900,
      equipmentList: lists.sentence,
    };
    const said = (sentence: string) =>
      Response.json({ root: { bsa: [{ description: { "#cdata-section": sentence } }] } });
    const read = async (answer: (requested: string) => Response, hostingTarget?: "cloudflare") => {
      const asked: string[] = [];
      const fake = createFakeConditionalCache();
      const fetch = createFeedPollingFetch([list], {
        now: () => clock,
        memory: new Map(),
        edgeCache: fake.cache,
        fetch: (async (input) => {
          asked.push(input instanceof Request ? input.url : String(input));
          return answer(asked.at(-1)!);
        }) as typeof globalThis.fetch,
      });
      const snapshot = await Effect.runPromise(
        fetchAgencyAlerts({
          agencyId: "sample",
          sources: [{ type: "gtfs-rt", url: "https://sentence.test/alerts" }, list],
          now: () => clock,
          timeZone: "America/New_York",
          schematic,
          stationIndex: stationIndex?.map((station) =>
            station.name === "Elm" ? { ...station, id: "ELMS" } : station,
          ),
          keepFailedPages: true,
          hostingTarget,
          getSecret: () => KEY,
          fetch: (async (input, init) =>
            (input instanceof Request ? input.url : String(input)).endsWith("/alerts")
              ? new Response(new Uint8Array(encodeFeed(clock / 1_000, [])))
              : fetch(input, init)) as typeof globalThis.fetch,
        }),
      );
      return { snapshot, asked, cache: fake };
    };

    it("shows a code we don't know, and names the station for one we do", async () => {
      const { snapshot } = await read(() =>
        said("There are 2 elevators out of service at this time: XQZV: Street; ELMS: Platform"),
      );
      expect(snapshot.alerts).toMatchObject([
        { title: "XQZV: Elevator out of service", description: "Elevator: Street." },
        { title: "Elm: Elevator out of service", description: "Elevator: Platform." },
      ]);
    });

    it("asks again after a refusal, on Workers too", async () => {
      let refusals = 1;
      const { snapshot, asked } = await read(
        () =>
          refusals-- > 0
            ? new Response("{}", { status: 400 })
            : said("There is 1 elevator out of service at this time: ELMS: Platform"),
        "cloudflare",
      );
      expect(asked).toHaveLength(2);
      expect(snapshot.alerts).toHaveLength(1);
      expect(snapshot.freshness).toBe("live");
    });

    it.each([
      ["refused", () => new Response("Invalid key", { status: 400 })],
      [
        "redirected",
        (to: string) => new Response(null, { status: 302, headers: { location: to } }),
      ],
      ["unreadable", () => said("Expect delays.")],
      [
        "unreachable",
        (path: string) => {
          throw Object.assign(new TypeError("Unable to connect"), { code: "ECONNREFUSED", path });
        },
      ],
    ])("never logs, stores or returns the key when %s", async (_, answer) => {
      const printed: unknown[] = [];
      const spies = (["debug", "info", "log", "warn", "error"] as const).map((level) =>
        vi.spyOn(console, level).mockImplementation((...args) => void printed.push(args)),
      );
      const { snapshot, asked, cache } = await read(answer);
      for (const spy of spies) spy.mockRestore();

      expect(asked[0]).toContain(KEY);
      expect(snapshot).toMatchObject({ freshness: "stale", partialRead: true });
      expect(printed).not.toHaveLength(0);
      expect(cache.operations()).not.toHaveLength(0);
      expect(
        inspect([snapshot, printed, cache.operations()], { depth: 12, showHidden: true }),
      ).not.toContain(KEY);
    });
  });
});
