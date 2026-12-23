import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import type { AgencySnapshot, AlertInterpretationConfig } from "~/agencies/types";
import type { PushPayload, PushSubscriptionRecord } from "~/domain/notifications/types";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import { createMockVapidClient } from "~/infrastructure/notifications/VapidClient";
import {
  createMemorySubscriptionRepository,
  SubscriptionRepository,
} from "~/infrastructure/storage/SubscriptionRepository";
import {
  AlertEvaluatorService,
  createLiveAlertEvaluatorService,
} from "~/services/notifications/AlertEvaluatorService";
import { makeStationSchematic } from "../helpers/agency-fixtures";

const NOW = Date.parse("2026-12-23T17:00:00Z");
const drawn = makeStationSchematic(
  ["Orchard", "Larkspur / Mill Pond", "Quarry Hill", "Harbour Field (HBR)", "Vine Street"],
  "red",
);
const schematic = {
  ...drawn,
  lines: [
    { ...drawn.lines[0]!, name: "Red Line" },
    { ...drawn.lines[0]!, id: "blue", name: "Blue Line" },
  ],
  stations: drawn.stations.map((station, index) =>
    index < 3 ? station : { ...station, lines: ["blue"] },
  ),
};
const catchAll = {
  priority: 500,
  match: { textPatterns: ["."] },
  result: { kind: "suspension", severity: "severe" },
} as const;
const partial = {
  priority: 505,
  match: { plainImpact: "partial" },
  result: { kind: "delay", severity: "degraded" },
} as const;
const lineIds = ["red", "blue"];

/** One advisory board's notice, whose items share its ID, read through the real decoder. */
function read(
  title: string,
  bodies: readonly string[],
  rules: AlertInterpretationConfig["rules"] = [partial, catchAll],
  now = NOW,
): Promise<AgencySnapshot> {
  const items = bodies.map(
    (body) =>
      `<item><title>${title}</title><description><![CDATA[${body}]]></description><guid>a</guid></item>`,
  );
  return Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "fictional",
      sources: [
        {
          type: "rss",
          url: "https://example.test/advisories",
          expiryPolicy: "feed-presence",
          advisoryBoard: true,
        },
      ],
      fetch: (async () =>
        new Response(
          `<rss><channel><title>Board</title>${items.join("")}</channel></rss>`,
        )) as unknown as typeof fetch,
      now: () => now,
      timeZone: "America/Los_Angeles",
      manifest: {
        name: "Elm Area Transit",
        shortName: "GoElm",
        alertInterpretation: { rules, lineIds },
      },
      schematic,
      stationIndex: schematic.stationIndex,
    }),
  );
}

async function show(...notice: Parameters<typeof read>) {
  const { alerts } = await read(...notice);
  expect(alerts).toHaveLength(1);
  const [{ severity, scope, affectedStations, affectedLineIds, fromStation, toStation }] =
    alerts as [AgencySnapshot["alerts"][number]];
  const stations = [
    ...(affectedStations ?? []),
    ...(scope === "segment" ? [fromStation, toStation] : []),
  ].map((station) => station?.stationId);
  return [severity, scope, stations.join("+"), (affectedLineIds ?? []).join("+")]
    .filter(Boolean)
    .join(" ");
}

const HOLIDAY = "Elm Area Transit will run Sunday service (8am-midnight) on Christmas Day.";
const ADDED = "Our 1am extended service will be as follows:";

describe("a loss limited to named places or part of the day", () => {
  it.each([
    [HOLIDAY],
    ["Elm Area Transit will be providing extended service until 1am on New Year's Eve."],
    ["The last trains of the evening will be dispatched from the end of their lines at midnight."],
    [`${ADDED}<br>Orchard and HBR airport stations will NOT be served.`],
    [`${ADDED}<br>The Blue Line will run from HBR to Vine Street only.`],
    [`${ADDED}<br>There is no additional service between Orchard and Quarry Hill.`],
    [
      "The schedule will change on January 10. If there is not a reserved spot, park in the Fee area and you will not be cited.",
    ],
    ["Expect delays on the Teal Line."],
    ["Expect delays at Orchard Station and Elmwood."],
    ["Expect delays at Orchard Station and downtown."],
    ["Expect delays at Orchard Station. Expect delays today."],
    ["Expect delays at Orchard Station. Expect delays on the Blue Line."],
  ])("is a disruption of the network: %s", async (body) => {
    expect(await show("Service advisory", [body])).toBe("degraded network");
  });

  it.each([
    ["Expect 30-minute delays between Orchard and Quarry Hill.", "orchard+quarry-hill red"],
    ["Expect delays at HBR.", "harbour-field-hbr blue"],
    [
      "Expect delays at Mill Pond and Vine St. stations.",
      "larkspur-mill-pond+vine-street red+blue",
    ],
    [
      "After midnight, the final train of the evening bypasses Orchard, as it always does.",
      "orchard red",
    ],
    [
      "Changes to service for Orchard riders after 9pm with a shuttle train running every 15 minutes between Orchard and Quarry Hill.",
      "orchard+quarry-hill red",
    ],
  ])("is a disruption at the stations it names: %s", async (body, places) => {
    expect(await show("Service advisory", [body])).toBe(`degraded station ${places}`);
  });

  it("is a disruption of the line it names", async () => {
    expect(await show("Service advisory", ["Expect delays on the Red Line."])).toBe(
      "degraded line red",
    );
  });
});

describe("a named place that loses all service", () => {
  it.each([
    ["Orchard Station is closed.", "station orchard red"],
    ["Orchard Station is closed from 9am to 3pm due to police activity.", "station orchard red"],
    ["Trains are bypassing HBR.", "station harbour-field-hbr blue"],
    [
      "Orchard and Vine Street stations will not be served today.",
      "station orchard+vine-street red+blue",
    ],
    ["There is no service between Orchard and Quarry Hill.", "segment orchard+quarry-hill"],
    ["The Red Line is suspended.", "line red"],
    ["No Blue Line service after 9 pm.", "line blue"],
  ])("stays severe there: %s", async (body, places) => {
    expect(await show("Service advisory", [body])).toBe(`severe ${places}`);
  });
});

describe("a notice that may lose more than it names", () => {
  it.each([
    // The whole service.
    ["Elm Area Transit is closed."],
    ["There is no service."],
    ["No trains from 9am to 3pm today."],
    ["All service is suspended from 9am to 3pm."],
    ["Operators are on strike. Expect delays."],
    ["All stations are closed."],
    ["All trains will bypass Orchard Station and every other station."],
    ["Trains will head out of service to the yard. Expect delays."],
    // Hours that leave part of a normal day without service.
    ["Elm Area Transit will run Sunday service (2pm-4pm) on Christmas Day."],
    ["Elm Area Transit will run Sunday service from noon to 5pm."],
    ["Elm Area Transit will run Sunday service starting at 3 pm."],
    ["The last trains of the evening will be dispatched from the end of their lines at 6pm."],
    ["Elm Area Transit will be providing extended service until 3pm."],
    ["Expect delays. Trains run until noon."],
    ["Expect delays. Trains will run between Orchard and Quarry Hill."],
    ["Expect delays. Trains run every 4 hours."],
    // No loss word, yet riders may have no train.
    ["Expect delays. Trains are for staff."],
    ["Expect delays. Take the bus."],
    ["Expect delays. Trains will continue through Orchard."],
    ["Expect delays. Service is reduced to one train."],
    ["Sunday service between Orchard and Quarry Hill."],
    ["Shuttle train running every 90 minutes between Orchard and Quarry Hill."],
    ["Orchard Station is closed. Regular service will continue at Vine Street."],
    // Limits in one sentence, a wider loss in another.
    [`${HOLIDAY} There will be no service on New Year's Day.`],
    [`${HOLIDAY} Orchard Station is closed.`],
    ["Orchard Station is closed. Trains are not running."],
    ["Orchard Station is closed. All other stations are closed."],
    ["Orchard Station is closed and all other stations."],
    ["Orchard Station is closed and trains are not running."],
    ["Orchard Station is closed. Expect delays today."],
    ["Orchard Station and the Red Line are closed."],
    ["Orchard Station is closed. The Red Line is suspended."],
    ["Elmwood and Orchard Station are closed."],
    ["Elmwood Station is closed."],
    ["The Teal Line is suspended."],
    ["There is no service between Orchard and Elmwood."],
    ["No service except at Orchard Station."],
    ["Only Orchard Station is open."],
    ["Trains will only run on the Red Line."],
    ["Expect delays at Orchard Station. Something else happened."],
    // Added hours cover nothing but themselves.
    [`${ADDED}<br>Orchard Station is closed until further notice. ${HOLIDAY}`],
    [`${ADDED}<br>Trains will not be served.`],
    [`${ADDED}<br>On Friday, the Red Line is suspended. ${HOLIDAY}`],
    [`${ADDED}<br>No stations will be served.`],
    // Advice about parking and cards hides nothing beside it.
    [`${HOLIDAY} Parking is only for riders and trains are not running.`],
    [`${HOLIDAY} No special trains or fares will be in effect.`],
    [`${HOLIDAY} This applies to all stations except for Orchard.`],
    [
      `${HOLIDAY} Parking is free. This applies to all stations except for Orchard, and trains are out.`,
    ],
    [`${HOLIDAY} Regular service on Monday. This applies to all stations except for Orchard.`],
    ["Expect delays. The Red Line has 6-cars (previously 8-cars, now closed)."],
    // An impact named only in a heading.
    ["Click here for details."],
  ])("stays severe everywhere: %s", async (body) => {
    expect(await show("Service advisory", [body])).toBe("severe network");
  });

  it("reads every item an article is split into", async () => {
    const title = "Holiday schedule";
    // This publisher's text keeps its escaped spaces.
    const added = `${ADDED}&amp;nbsp;&amp;nbsp;HBR and Orchard stations will NOT be served.&amp;nbsp;`;
    expect(await show(title, [HOLIDAY, added])).toBe("degraded network");
    // The next item is no part of the added hours.
    expect(await show(title, [HOLIDAY, added, "Orchard will not be served."])).toBe(
      "severe network",
    );
    expect(await show(title, [HOLIDAY, added, "Trains will not run on Friday."])).toBe(
      "severe network",
    );
  });

  it("stays severe for an agency that declares no such rule", async () => {
    expect(await show("Service advisory", [HOLIDAY], [catchAll])).toBe("severe network");
  });
});

describe("pushes for a notice that names its limits", () => {
  const rider = (
    id: string,
    favourites: Partial<Pick<PushSubscriptionRecord, "favouriteLines" | "favouriteStations">>,
  ): PushSubscriptionRecord => ({
    id,
    endpoint: `https://push.example.test/${id}`,
    p256dh: "key",
    auth: "auth",
    favouriteLines: [],
    favouriteStations: [],
    favouriteSurfaceRoutes: [],
    ...favourites,
    commuteSchedules: [
      {
        id: "all",
        label: "All",
        enabled: true,
        days: [0, 1, 2, 3, 4, 5, 6],
        start: "00:00",
        end: "23:59",
      },
    ],
    timezone: "America/Los_Angeles",
    createdAt: NOW,
    updatedAt: NOW,
  });
  const riders = [
    rider("red", { favouriteLines: [{ agencyId: "fictional", lineId: "red" }] }),
    rider("blue", { favouriteLines: [{ agencyId: "fictional", lineId: "blue" }] }),
    rider("orchard", {
      favouriteStations: [{ agencyId: "fictional", stationName: "Orchard" }],
    }),
  ];

  /** Who is pushed what as each read replaces the last. */
  async function pushes(reads: readonly Promise<AgencySnapshot>[]) {
    const sent: string[][] = [];
    const vapid = createMockVapidClient(async (sub, payload: PushPayload) => {
      const id = String(sub.endpoint).split("/").at(-1)!;
      sent.at(-1)!.push(`${id}: ${payload.title}`);
      return { success: true, statusCode: 201, expired: false };
    });
    const stores = Layer.merge(createMemorySubscriptionRepository({ now: () => NOW }), vapid);
    const layer = Layer.merge(createLiveAlertEvaluatorService(), stores).pipe(
      Layer.provide(stores),
    );
    const snapshots = await Promise.all(reads);
    await Effect.runPromise(
      Effect.gen(function* () {
        const repository = yield* SubscriptionRepository;
        const evaluator = yield* AlertEvaluatorService;
        for (const each of riders) yield* repository.upsertSubscription(each);
        for (const [index, snapshot] of snapshots.entries()) {
          sent.push([]);
          yield* evaluator.evaluateAndDispatch(snapshot, NOW + index * 60_000);
        }
      }).pipe(Effect.provide(layer)),
    );
    return sent.map((each) => each.sort());
  }

  it("reaches riders of a closed station and its line", async () => {
    const [sent] = await pushes([read("Service advisory", ["Orchard Station is closed."])]);
    expect(sent!.map((push) => push.split(":")[0])).toEqual(["orchard", "red"]);
  });

  it("sends no all-clear when a pushed notice is lowered, only once it is gone", async () => {
    const lowered = read("Holiday schedule", [HOLIDAY]);
    const severe = read("Holiday schedule", [HOLIDAY], [catchAll]);
    const gone = lowered.then((snapshot) => ({ ...snapshot, alerts: [] }));
    const [first, second, last] = await pushes([severe, lowered, gone]);
    expect(first).toHaveLength(3);
    expect(second).toEqual([]);
    expect(last).toHaveLength(3);
  });
});
