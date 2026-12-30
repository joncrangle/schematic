import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect, Layer } from "effect";
import type { AlertInterpretationRule, GenericAlert } from "~/agencies/types";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import type { PushPayload, PushSubscriptionRecord } from "~/domain/notifications/types";
import { createMockVapidClient } from "~/infrastructure/notifications/VapidClient";
import {
  createMemorySubscriptionRepository,
  SubscriptionRepository,
  SubscriptionStorageError,
} from "~/infrastructure/storage/SubscriptionRepository";
import {
  AlertEvaluatorService,
  createLiveAlertEvaluatorService,
} from "~/services/notifications/AlertEvaluatorService";

const NOW = Date.now();
const MINUTE = 60_000;
afterEach(() => vi.restoreAllMocks());

const rules: readonly AlertInterpretationRule[] = [
  {
    priority: 200,
    raisesOnly: true,
    match: { textIncludes: ["suspended"] },
    result: { kind: "suspension", severity: "severe" },
  },
];
const LOST = "Service is suspended due to flooding.";
const DELAYS = "Expect delays.";
const stations = [{ id: "depot", name: "Depot", x: 0, y: 0, lines: ["62", "10"] }];

interface Copy {
  readonly id: string;
  readonly route: string;
  readonly text?: string;
  readonly effect?: string;
}

const published = (copies: readonly Copy[]) =>
  copies.map(({ id, route, text = LOST, effect = "NO_SERVICE" }): GenericAlert => ({
    id,
    title: "Transit Alert",
    description: text,
    effect,
    routeIds: [route],
    startsAt: NOW - MINUTE,
    updatedAt: NOW,
  }));

const interpreted = (alerts: readonly GenericAlert[]) =>
  interpretSnapshot(
    {
      header: { version: "2.0", timestamp: NOW },
      tripUpdates: [],
      vehiclePositions: [],
      alerts: [...alerts],
    },
    { agencyId: "fictional", now: NOW, rules },
  );

/** A notice listed once per route, under IDs that change with every read. */
const listed = (routes: readonly string[], read: number, effect: string) =>
  routes.map((route, index) => ({ id: `${read}-${index}`, route, effect }));

const follows = (routes: readonly string[], station?: string): PushSubscriptionRecord => ({
  id: "rider",
  endpoint: "https://push.example.test/rider",
  p256dh: "key",
  auth: "auth",
  locale: "en-CA",
  timezone: "UTC",
  favouriteLines: [],
  favouriteStations: station ? [{ agencyId: "fictional", stationName: station }] : [],
  favouriteSurfaceRoutes: routes.map((routeId) => ({ agencyId: "fictional", routeId })),
  commuteSchedules: [
    {
      id: "all-day",
      label: "All day",
      enabled: true,
      days: [0, 1, 2, 3, 4, 5, 6],
      start: "00:00",
      end: "23:59",
    },
  ],
  createdAt: NOW,
  updatedAt: NOW,
});

/** Evaluates one read a minute, as a feed that repeats notices per route or not, and lists each read's pushes. */
async function pushes(
  reads: readonly (readonly Copy[])[],
  rider: PushSubscriptionRecord,
  {
    repeatsPerRoute = true,
    refusedReads = [] as readonly number[],
    failsOnce = undefined as "recordDeliveries" | "completeDeliveryClaim" | undefined,
  } = {},
) {
  const sent: string[][] = reads.map(() => []);
  let read = 0;
  vi.spyOn(Date, "now").mockImplementation(() => NOW + read * MINUTE);
  let hasFailed = false;
  /** Storage that loses the first write of one kind, as a dropped database call does. */
  const failOnce = <A extends readonly unknown[], B>(
    write: (...args: A) => Effect.Effect<B, SubscriptionStorageError>,
  ) => {
    return (...args: A) =>
      Effect.suspend(() => {
        if (hasFailed) return write(...args);
        hasFailed = true;
        return Effect.fail(new SubscriptionStorageError({ message: "Write lost" }));
      });
  };
  const repository = Layer.effect(
    SubscriptionRepository,
    Effect.gen(function* () {
      const memory = yield* SubscriptionRepository;
      return {
        ...memory,
        ...(failsOnce === "recordDeliveries"
          ? { recordDeliveries: failOnce(memory.recordDeliveries) }
          : {}),
        ...(failsOnce === "completeDeliveryClaim"
          ? { completeDeliveryClaim: failOnce(memory.completeDeliveryClaim) }
          : {}),
      } satisfies typeof memory;
    }).pipe(Effect.provide(createMemorySubscriptionRepository())),
  );
  const vapid = createMockVapidClient(async (_subscription, payload: PushPayload) => {
    if (refusedReads.includes(read)) return { success: false, statusCode: 503, expired: false };
    sent[read]!.push(payload.title);
    return { success: true, statusCode: 201, expired: false };
  });
  await Effect.runPromise(
    Effect.gen(function* () {
      const evaluator = yield* AlertEvaluatorService;
      yield* (yield* SubscriptionRepository).upsertSubscription(rider);
      for (const copies of reads) {
        yield* evaluator.evaluateAndDispatch(interpreted(published(copies)), NOW + read * MINUTE, {
          stationNetwork: { stations },
          repeatsPerRoute,
        });
        read += 1;
      }
    }).pipe(
      Effect.provide(
        Layer.merge(
          repository,
          createLiveAlertEvaluatorService().pipe(Layer.provide(Layer.merge(repository, vapid))),
        ),
      ),
    ),
  );
  return sent;
}

const lost = (names = "Transit") => `🚨 ${names}: ${LOST}`;
const back = (...routes: string[]) =>
  `✅ Service Resumed: ${routes.map((route) => `Route ${route}`).join(", ")}`;

describe.each([
  ["an effect", "NO_SERVICE"],
  ["a rule", "UNKNOWN_EFFECT"],
])("a suspension by %s, listed once per route", (_, effect) => {
  const both = ["62", "10"];
  it.each<[string, readonly (readonly string[])[], PushSubscriptionRecord, readonly string[][]]>([
    [
      "stays quiet when another route leaves",
      [both, ["62"], both, ["62"]],
      follows(["62"]),
      [[lost()], [], [], []],
    ],
    ["reaches a route's followers when it joins", [["62"], both], follows(["10"]), [[], [lost()]]],
    [
      "reaches a follower of both when the second joins",
      [["62"], both, both],
      follows(both),
      [[lost()], [lost()], []],
    ],
    [
      "clears a route that leaves while the other stays",
      [both, ["10"], ["10"]],
      follows(["62"]),
      [[lost()], [back("62")], []],
    ],
    [
      "pushes once naming two followed routes, and clears each as it leaves",
      [both, both, ["10"], []],
      follows(both),
      [[lost("Route 62, Route 10")], [], [back("62")], [back("10")]],
    ],
    [
      "tells a station's follower once, naming its routes, and clears each",
      [both, both, ["10"], ["10"], []],
      follows([], "Depot"),
      [[lost("Route 62, Route 10")], [], [back("62")], [], [back("10")]],
    ],
    [
      "tells a station's follower again when the notice moves to another route",
      [["10"], ["62"], ["62"]],
      follows([], "Depot"),
      [[lost()], [lost(), back("10")], []],
    ],
    [
      "tells a station's follower of a route suspended again after its all-clear",
      [both, ["10"], ["62"], ["62"]],
      follows([], "Depot"),
      [[lost("Route 62, Route 10")], [back("62")], [lost(), back("10")], []],
    ],
  ])("%s", async (_case, reads, rider, expected) => {
    const copies = reads.map((routes, read) => listed(routes, read, effect));
    expect(await pushes(copies, rider)).toEqual(expected);
  });

  const many = ["1", "2", "3", "4", "5", "6", "7"];

  it("clears routes that end together with one push, and names six", async () => {
    const reads = [listed(many, 0, effect), listed(["7"], 1, effect), [], []];
    expect((await pushes(reads, follows(many))).slice(1)).toEqual([
      [back(...many.slice(0, 6))],
      [back("7")],
      [],
    ]);
    const sent = await pushes([listed(many, 0, effect), [], []], follows(many));
    expect(sent.slice(1)).toEqual([[`${back(...many.slice(0, 6))}…`], []]);
  });

  it("still owes every route when their shared all-clear is refused", async () => {
    const reads = [listed(["62", "10"], 0, effect), [], [], [], []];
    const sent = await pushes(reads, follows(["62", "10"]), { refusedReads: [1] });
    expect(sent.slice(1).flat()).toEqual([back("62", "10")]);
  });

  it.each(["recordDeliveries", "completeDeliveryClaim"] as const)(
    "clears every route it named when saving the push fails once in %s",
    async (failsOnce) => {
      const reads = [listed(["62", "10"], 0, effect), [], [], []];
      const sent = await pushes(reads, follows(["62", "10"]), { failsOnce });
      const cleared = sent.slice(1).flat().join(", ");
      expect(cleared).toContain("Route 62");
      expect(cleared).toContain("Route 10");
    },
  );

  it("leaves out a route another notice still suspends", async () => {
    const snow = { id: "s", route: "62", text: "Service is suspended due to snow.", effect };
    const reads = [[...listed(["5", "62", "10"], 0, effect), snow], [snow], []];
    expect((await pushes(reads, follows(["5", "62", "10"]))).slice(1)).toEqual([
      [back("5", "10")],
      [back("62")],
    ]);
  });

  it("clears each route on its own for a feed that lists a notice once", async () => {
    const reads = [listed(["62", "10"], 0, effect), []];
    const sent = await pushes(reads, follows(["62", "10"]), { repeatsPerRoute: false });
    expect(sent[1]).toEqual([back("62"), back("10")]);
  });
});

it("holds the all-clear while the same notice only says to expect delays", async () => {
  const eased = { id: "a", route: "62", text: DELAYS, effect: "SIGNIFICANT_DELAYS" };
  expect(await pushes([[{ id: "a", route: "62" }], [eased], []], follows(["62"]))).toEqual([
    [lost()],
    [],
    [back("62")],
  ]);
});

it("sends one late push for every route it was owed for", async () => {
  const eased = listed(["62", "10"], 0, "SIGNIFICANT_DELAYS").map((copy) => ({
    ...copy,
    text: DELAYS,
  }));
  const reads = [listed(["62", "10"], 0, "NO_SERVICE"), eased, eased, []];
  const sent = await pushes(reads, follows(["62", "10"]), { refusedReads: [0] });
  // A refused rider is left alone for a read.
  expect(sent).toEqual([[], [], [`🚨 Route 62, Route 10: ${DELAYS}`], [back("62", "10")]]);
});

it("tells riders of the same routes as one push each would, whatever the notices do", async () => {
  let state = 7;
  const below = (limit: number) => {
    state = (state * 48_271) % 2_147_483_647;
    return state % limit;
  };
  const texts = [LOST, "Service is suspended due to snow.", DELAYS];
  const riders = [follows(["62"]), follows(["10"]), follows([], "Depot"), follows(["62"], "Depot")];
  for (let run = 0; run < 150; run += 1) {
    const reads = Array.from({ length: 5 }, (_, read) =>
      ["62", "10"].flatMap((route) =>
        texts.flatMap((text, notice) =>
          below(3) === 0
            ? [
                {
                  id: `${notice}-${route}${run % 2 === 0 ? "" : `-${read}`}`,
                  route,
                  text,
                  effect: "UNKNOWN_EFFECT",
                },
              ]
            : [],
        ),
      ),
    );
    const rider = riders[run % riders.length]!;
    const refusedReads = reads.flatMap((_, read) => (below(4) === 0 ? [read] : []));
    const told = (sent: readonly string[][]) =>
      sent.map((titles) =>
        [
          ...new Set(
            titles.flatMap((title) => {
              const [words, names = ""] = title.split("Resumed: ");
              return title.includes("Resumed: ")
                ? names.split(", ").map((name) => `${words}${name}`)
                : [title.replace(/^.*(?=: Service is)/u, "")];
            }),
          ),
        ].sort(),
      );
    expect(told(await pushes(reads, rider, { refusedReads })), JSON.stringify(reads)).toEqual(
      told(await pushes(reads, rider, { repeatsPerRoute: false, refusedReads })),
    );
  }
});
