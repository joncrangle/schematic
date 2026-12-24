import { Effect } from "effect";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AlertSource, EquipmentList } from "~/agencies/types";
import { buildMapModel, deriveMapProjection } from "~/core/map";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import { createFeedPollingFetch } from "~/infrastructure/realtime/feedPolling";
import { normalizeVendorJsonAlerts } from "~/infrastructure/realtime/vendorJsonAlerts";
import contract from "../fixtures/equipment-outages/contract.json";
import { makeStationSchematic } from "../helpers/agency-fixtures";
import {
  createSyncSqliteBinding,
  type SqliteDatabaseLike,
} from "~/infrastructure/storage/RuntimeBindings";
import { makeD1SurfaceDataStoreService } from "~/infrastructure/storage/d1SurfaceDataStore";
import { loadDatabaseSync } from "../helpers/sqlite-fixture";
import { createFakeConditionalCache } from "../helpers/fake-conditional-cache";
import { encodeAlertEntity, encodeFeed } from "../helpers/gtfs-rt-binary";

const DatabaseSync = await loadDatabaseSync();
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
const reader = (
  options: { keepFailedPages?: boolean; stationIndex?: typeof stationIndex } = {
    keepFailedPages: true,
  },
) => {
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

  it("names a station that is listed by code alone and isn't drawn", async () => {
    const undrawn = { ...stationIndex![0]!, id: "116", name: "Quarry", platformIds: ["116"] };
    const { alerts } = await reader({
      keepFailedPages: true,
      stationIndex: [...stationIndex!, { ...undrawn, schematicId: undefined }],
    }).read(units(unit({ code: "116", name: null })));
    expect(alerts.find(({ equipmentOutages }) => equipmentOutages)).toMatchObject({
      title: "Quarry: Elevator out of service",
      targets: [{ station: { stationName: "Quarry" } }],
    });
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

  describe.skipIf(!DatabaseSync)("shared between data centres", () => {
    const url = "https://shared.test/list";
    const source: AlertSource = {
      type: "json",
      parser: "equipment-outages",
      url,
      retriesRefusals: true,
      sharedLastGood: true,
      coverage: "partial",
      partialOnFailure: true,
      pollIntervalSeconds: 900,
      equipmentList: lists.sentence,
    };
    const says = (sentence: string) => () =>
      Response.json({ root: { bsa: [{ description: { "#cdata-section": sentence } }] } });
    const out = (...units: string[]) =>
      says(`There are ${units.length} elevators out of service at this time: ${units.join("; ")}`);
    const refuse = () => new Response("Invalid key", { status: 400 });

    const network = () => {
      const binding = createSyncSqliteBinding(
        new DatabaseSync!(":memory:") as unknown as SqliteDatabaseLike,
      );
      const queries: string[] = [];
      const store = makeD1SurfaceDataStoreService(
        { ...binding, prepare: (sql) => (queries.push(sql), binding.prepare(sql)) },
        { agencyId: "shared" },
      );
      let asked = 0;
      /** A Worker instance with its own memory; those of one data centre share its edge cache. */
      const instance = async (edgeCache: Cache) => {
        vi.resetModules();
        const { fetchAgencyAlerts: read } =
          await import("~/infrastructure/realtime/fetchAgencyAlerts");
        const { createFeedPollingFetch: poll } =
          await import("~/infrastructure/realtime/feedPolling");
        const { createSharedStationReads } = await import("~/services/sharedStationReads");
        const sharedReads = createSharedStationReads("shared", Effect.succeed(store));
        return async (answer: () => Response) => {
          const fetch = poll([source], {
            now: () => clock,
            edgeCache,
            fetch: (async () => ((asked += 1), answer())) as unknown as typeof globalThis.fetch,
          });
          const { alerts } = await Effect.runPromise(
            read({
              agencyId: "shared",
              sources: [{ type: "gtfs-rt", url: "https://shared.test/alerts" }, source],
              now: () => clock,
              timeZone: "America/New_York",
              schematic,
              stationIndex,
              keepFailedPages: true,
              hostingTarget: "cloudflare",
              conditionalCache: edgeCache,
              sharedReads,
              fetch: (async (input, init) =>
                (input instanceof Request ? input.url : String(input)).endsWith("/alerts")
                  ? new Response(new Uint8Array(encodeFeed(clock / 1_000, [])))
                  : fetch(input, init)) as typeof globalThis.fetch,
            }),
          );
          return alerts.map(({ title }) => title.split(":")[0]);
        };
      };
      return {
        instance,
        requests: () => asked,
        writes: () => queries.filter((sql) => sql.startsWith("INSERT")).length,
      };
    };
    const dataCentre = () => createFakeConditionalCache().cache;
    /** Reads are memoized on the real clock, so both clocks move. */
    const wait = (ms: number) => {
      clock += ms;
      vi.setSystemTime(clock);
    };

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"], now: clock });
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.resetModules();
    });

    it("shows the last list wherever a read is refused, for a day", async () => {
      const { instance } = network();
      const toronto = dataCentre();
      expect(await (await instance(toronto))(out("ELMS: Street", "OAKS: Platform"))).toEqual([
        "ELMS",
        "OAKS",
      ]);

      wait(16 * 60_000);
      // Another instance beside it, then a data centre that has never had an answer.
      expect(await (await instance(toronto))(refuse)).toEqual(["ELMS", "OAKS"]);
      expect(await (await instance(dataCentre()))(refuse)).toEqual(["ELMS", "OAKS"]);

      wait(25 * 3_600_000);
      expect(await (await instance(dataCentre()))(refuse)).toEqual([]);
    });

    it("shows a newer list from elsewhere over its own older one", async () => {
      const { instance } = network();
      const [toronto, denver] = [dataCentre(), dataCentre()];
      await (
        await instance(toronto)
      )(out("ELMS: Street", "OAKS: Platform"));
      wait(16 * 60_000);
      await (
        await instance(denver)
      )(says("All elevators are in service."));
      wait(16 * 60_000);
      expect(await (await instance(toronto))(refuse)).toEqual([]);
    });

    it("stores a list when it changes and every six hours, not at each poll", async () => {
      const { instance, writes } = network();
      const [toronto, denver] = [await instance(dataCentre()), await instance(dataCentre())];
      for (let poll = 0; poll < 12; poll += 1) {
        await toronto(out("ELMS: Street", "OAKS: Platform"));
        await denver(out("ELMS: Street", "OAKS: Platform"));
        wait(16 * 60_000);
      }
      expect(writes()).toBe(1);
      await toronto(says("All elevators are in service."));
      expect(writes()).toBe(2);
      wait(6 * 3_600_000);
      await denver(says("All elevators are in service."));
      expect(writes()).toBe(3);
    });

    it("puts a list back within about an hour of another instance storing a different one", async () => {
      const { instance } = network();
      const [toronto, denver] = [await instance(dataCentre()), await instance(dataCentre())];
      const first = out("ELMS: Street", "OAKS: Platform");
      const readRefused = async () => (await instance(dataCentre()))(refuse);
      await toronto(first);
      wait(16 * 60_000);
      await toronto(first);
      await denver(says("All elevators are in service."));
      expect(await readRefused()).toEqual([]);

      // Four more polls take Toronto past an hour since it last read the row.
      for (let poll = 0; poll < 4; poll += 1) {
        wait(16 * 60_000);
        await toronto(first);
      }
      expect(await readRefused()).toEqual(["ELMS", "OAKS"]);
    });

    it("asks a publisher that keeps refusing three times a minute at most", async () => {
      const { instance, requests } = network();
      const read = await instance(dataCentre());
      for (let refresh = 0; refresh < 4; refresh += 1) {
        await read(refuse);
        wait(14_000);
      }
      expect(requests()).toBe(3);
      wait(60_000);
      await read(refuse);
      expect(requests()).toBe(6);
    });
  });
});
