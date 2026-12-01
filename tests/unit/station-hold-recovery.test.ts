import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import type { UiLocale } from "~/domain/locale";
import type { PushSubscriptionRecord } from "~/domain/notifications/types";
import type { RouteNaming } from "~/domain/riderNames";
import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { createMockVapidClient } from "~/infrastructure/notifications/VapidClient";
import {
  createD1SubscriptionRepository,
  createMemorySubscriptionRepository,
  SubscriptionRepository,
} from "~/infrastructure/storage/SubscriptionRepository";
import {
  AlertEvaluatorService,
  createLiveAlertEvaluatorService,
  type StationNetwork,
} from "~/services/notifications/AlertEvaluatorService";
import { createMemoryD1 } from "../helpers/memoryD1";

const MINUTE = 60_000;
// Behind the real clock, which times delivery claims, so a replayed backoff has passed.
const START = Date.now() - 24 * 60 * MINUTE;

const station = (id: string, name: string, lines: string[], departureRouteIds: string[]) => ({
  id: `feed-${id}`,
  schematicId: id,
  name,
  lat: 43.5,
  lon: -79.5,
  lines,
  platformIds: [`stop-${id}`],
  departureRouteIds,
});

const network: StationNetwork = {
  stations: [],
  stationIndex: [
    station("quay", "Sample Quay", ["R2"], ["2", "15"]),
    station("park", "Sample Park", ["R2"], ["2"]),
    station("hill", "Sample Hill", ["R1"], ["1"]),
    station("mall", "Sample Mall", ["R1"], ["1", "2A"]),
  ],
};

type Notice = Partial<GenericAlert> & Pick<GenericAlert, "id">;

const lineNotice: Notice = { id: "line", title: "No service: R2", routeIds: ["2"] };
const closureAt = (id: string): Notice => ({
  id,
  title: `Closed: ${id}`,
  affectedStations: [`stop-${id}`],
});
const quay = closureAt("quay");
const park = closureAt("park");
const hill = closureAt("hill");
const eased = (source: Notice): Notice => ({
  ...source,
  title: `Delays: ${source.id}`,
  effect: "SIGNIFICANT_DELAYS",
});

function snapshotOf(notices: readonly Notice[], now: number) {
  return interpretSnapshot(
    {
      header: { version: "2.0", timestamp: now },
      tripUpdates: [],
      vehiclePositions: [],
      alerts: notices.map((entry) => ({
        effect: "NO_SERVICE",
        title: "No service",
        startsAt: START - MINUTE,
        updatedAt: START,
        ...entry,
      })),
    },
    {
      agencyId: "sample",
      now,
      lineIds: ["R1", "R2"],
      routeLineMap: { "1": "R1", "2": "R2" },
      stationIndex: network.stationIndex,
    },
  );
}

const everyDay = {
  id: "all-day",
  label: "All day",
  enabled: true,
  days: [0, 1, 2, 3, 4, 5, 6],
  start: "00:00",
  end: "23:59",
};

const lines = (...ids: string[]) => ids.map((lineId) => ({ agencyId: "sample", lineId }));
const stations = (...names: string[]) =>
  names.map((stationName) => ({ agencyId: "sample", stationName }));

const lineRider: PushSubscriptionRecord = {
  id: "rider",
  endpoint: "https://push.example.test/rider",
  p256dh: "fictional-key",
  auth: "fictional-auth",
  locale: "en-CA",
  timezone: "UTC",
  favouriteLines: lines("R2"),
  favouriteStations: [],
  favouriteSurfaceRoutes: [],
  commuteSchedules: [everyDay],
  createdAt: START,
  updatedAt: START,
};
const lineAndStationRider = { ...lineRider, favouriteStations: stations("Sample Quay") };
const stationRider = { ...lineAndStationRider, favouriteLines: [] };
const routeRider: PushSubscriptionRecord = {
  ...lineRider,
  favouriteLines: [],
  favouriteSurfaceRoutes: [{ agencyId: "sample", routeId: "15" }],
};

interface Read {
  readonly notices: readonly Notice[];
  readonly rejected?: boolean;
  readonly locale?: UiLocale;
  /** The rider's commute window is not open for this read. */
  readonly closed?: boolean;
  /** The rider has no commute window that could ever open. */
  readonly never?: boolean;
  readonly minutes?: number;
}

/** Replays reads in order and returns the pushes each one had accepted, sorted. */
async function replay(
  reads: readonly Read[],
  {
    rider = lineAndStationRider,
    store = "memory",
    stationNetwork = network,
    routeNaming,
  }: {
    rider?: PushSubscriptionRecord;
    store?: "memory" | "SQL";
    stationNetwork?: StationNetwork | null;
    routeNaming?: RouteNaming;
  } = {},
) {
  let now = START;
  let rejected = false;
  let accepted: string[] = [];
  const repository =
    store === "SQL"
      ? createD1SubscriptionRepository(await createMemoryD1(), { fallbackTimezone: "UTC" })
      : createMemorySubscriptionRepository();
  const dependencies = Layer.merge(
    repository,
    createMockVapidClient(async (_subscription, payload) => {
      if (rejected) return { success: false, statusCode: 503, expired: false };
      accepted.push(
        // Only an all-clear's link names no alert.
        !payload.data?.url?.startsWith("/?alert=")
          ? `clear ${payload.data?.routeId ?? payload.data?.lineId ?? "service"}`
          : `alert ${payload.data?.alertId}`,
      );
      return { success: true, statusCode: 201, expired: false };
    }),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const repo = yield* SubscriptionRepository;
      const evaluator = yield* AlertEvaluatorService;
      const pushes: string[][] = [];
      for (const read of reads) {
        now += (read.minutes ?? 90) * MINUTE;
        rejected = read.rejected ?? false;
        accepted = [];
        const hour = (new Date(now).getUTCHours() + 12) % 23;
        const clock = (value: number) => `${String(value).padStart(2, "0")}:00`;
        yield* repo.upsertSubscription({
          ...rider,
          locale: read.locale ?? rider.locale,
          commuteSchedules: read.never
            ? []
            : read.closed
              ? [{ ...everyDay, start: clock(hour), end: clock(hour + 1) }]
              : rider.commuteSchedules,
        });
        yield* evaluator.evaluateAndDispatch(snapshotOf(read.notices, now), now, {
          stationNetwork: stationNetwork ?? undefined,
          routeNaming,
        });
        pushes.push(accepted.sort());
      }
      return pushes;
    }).pipe(
      Effect.provide(createLiveAlertEvaluatorService().pipe(Layer.provideMerge(dependencies))),
    ),
  );
}

describe.each(["memory", "SQL"] as const)("a station closed on a cleared target (%s)", (store) => {
  it("holds the line all-clear until a followed station on it reopens", async () => {
    const pushes = await replay(
      [{ notices: [lineNotice, quay] }, { notices: [quay] }, { notices: [] }, { notices: [] }],
      { store },
    );

    expect(pushes).toEqual([["alert line", "alert quay"], [], ["clear R2", "clear service"], []]);
  });

  it.each([
    { target: "line", rider: lineRider, notice: lineNotice, closed: park, id: "R2" },
    {
      target: "route",
      rider: routeRider,
      notice: { ...lineNotice, routeIds: ["15"] },
      closed: quay,
      id: "15",
    },
  ])(
    "holds a favourite $target while any station on it is closed",
    async ({ rider, notice, closed, id }) => {
      const pushes = await replay(
        [
          { notices: [notice] },
          { notices: [notice, closed] },
          { notices: [closed] },
          { notices: [] },
          { notices: [] },
        ],
        { rider, store },
      );

      expect(pushes).toEqual([["alert line"], [], [], [`clear ${id}`], []]);
    },
  );

  it("pushes the line suspension again when it returns during the hold", async () => {
    const pushes = await replay(
      [
        { notices: [lineNotice, quay] },
        { notices: [quay] },
        { notices: [lineNotice, quay] },
        { notices: [quay] },
        { notices: [] },
        { notices: [] },
      ],
      { store },
    );

    expect(pushes).toEqual([
      ["alert line", "alert quay"],
      [],
      ["alert line"],
      [],
      ["clear R2", "clear service"],
      [],
    ]);
  });

  it("sends one all-clear for a line whose rows were all held", async () => {
    const other = { ...lineNotice, id: "other", title: "Closed: R2 yard" };

    const pushes = await replay(
      [
        { notices: [lineNotice, other] },
        { notices: [park] },
        { notices: [park] },
        { notices: [] },
        { notices: [] },
      ],
      { rider: lineRider, store },
    );

    expect(pushes).toEqual([["alert line", "alert other"], [], [], ["clear R2"], []]);
  });

  it("retries a released all-clear that was rejected once", async () => {
    const pushes = await replay(
      [
        { notices: [lineNotice] },
        { notices: [park] },
        { notices: [], rejected: true },
        { notices: [] },
        { notices: [] },
      ],
      { rider: lineRider, store },
    );

    expect(pushes).toEqual([["alert line"], [], [], ["clear R2"], []]);
  });

  it("keeps a held all-clear for the next commute window", async () => {
    const pushes = await replay(
      [
        { notices: [lineNotice] },
        { notices: [park] },
        { notices: [], closed: true },
        { notices: [] },
      ],
      { rider: lineRider, store },
    );

    expect(pushes).toEqual([["alert line"], [], [], ["clear R2"]]);
  });

  it.each([
    { rider: "with a commute window", never: false, released: ["clear R2"] },
    { rider: "who can never be notified", never: true, released: [] },
  ])("holds it past eight days only for a rider $rider", async ({ never, released }) => {
    const pushes = await replay(
      [
        { notices: [lineNotice] },
        { notices: [park] },
        { notices: [park], never, minutes: 9 * 24 * 60 },
        { notices: [] },
      ],
      { rider: lineRider, store },
    );

    expect(pushes).toEqual([["alert line"], [], [], released]);
  });

  it.each([
    {
      follows: "no station",
      rider: lineRider,
      opening: [lineNotice],
      closed: park,
      first: [["alert line"], []],
      released: ["clear R2"],
    },
    {
      follows: "the closed station",
      rider: lineAndStationRider,
      opening: [lineNotice, quay],
      closed: quay,
      first: [["alert line", "alert quay"], []],
      released: ["clear R2", "clear service"],
    },
  ])(
    "keeps a held all-clear through a language change for a rider following $follows",
    async ({ rider, opening, closed, first, released }) => {
      const pushes = await replay(
        [
          { notices: opening },
          { notices: [closed] },
          { notices: [closed], locale: "fr-CA" },
          { notices: [], locale: "fr-CA" },
        ],
        { rider, store },
      );

      expect(pushes.slice(0, 2)).toEqual(first);
      expect(pushes[3]).toEqual(released);
    },
  );
});

describe("the stations an all-clear speaks for", () => {
  it.each([
    { closed: "a station on another line", rider: lineRider, notice: hill },
    {
      closed: "a followed station on another line",
      rider: { ...lineRider, favouriteStations: stations("Sample Hill") },
      notice: hill,
    },
    { closed: "a station only delayed", rider: lineRider, notice: eased(park) },
  ])("clears the line beside $closed", async ({ rider, notice }) => {
    const pushes = await replay([{ notices: [lineNotice] }, { notices: [notice] }], { rider });

    expect(pushes[1]).toContain("clear R2");
  });

  it.each([
    {
      reach: "any followed station when the agency lists no stations",
      rider: { ...lineRider, favouriteStations: stations("Sample Hill") },
      notice: hill,
      stationNetwork: null,
    },
    {
      reach: "a followed station the agency does not list",
      rider: { ...lineRider, favouriteStations: stations("Sample Pier") },
      notice: { id: "pier", title: "Closed", affectedStations: ["Sample Pier"] },
    },
    {
      reach: "a followed station named only in text",
      rider: lineAndStationRider,
      notice: { id: "text", title: "Sample Quay station closed", routeIds: ["1"] },
    },
  ])("holds the line for $reach", async ({ rider, notice, stationNetwork }) => {
    const pushes = await replay([{ notices: [lineNotice] }, { notices: [notice] }], {
      rider,
      stationNetwork,
    });

    expect(pushes[1]).not.toContain("clear R2");
  });

  it.each([
    { favourite: "line a boarding route maps to", rider: lineRider, notice: lineNotice },
    {
      favourite: "boarding route that maps to a line",
      rider: { ...routeRider, favouriteSurfaceRoutes: [{ agencyId: "sample", routeId: "2A" }] },
      notice: { ...lineNotice, routeIds: ["2A"] },
    },
  ])("holds a favourite $favourite while its station is closed", async ({ rider, notice }) => {
    const pushes = await replay([{ notices: [notice] }, { notices: [closureAt("mall")] }], {
      rider,
      routeNaming: { alertInterpretation: { routeLineMap: { "2A": "R2" } } },
    });

    expect(pushes).toEqual([["alert line"], []]);
  });

  it("holds a station rider's line all-clear for another followed station", async () => {
    const rider = { ...stationRider, favouriteStations: stations("Sample Quay", "Sample Hill") };
    const atQuay = { ...lineNotice, affectedStations: ["stop-quay"] };

    const pushes = await replay(
      [{ notices: [atQuay] }, { notices: [hill] }, { notices: [] }, { notices: [] }],
      { rider },
    );

    expect(pushes).toEqual([["alert line"], ["alert hill"], ["clear R2", "clear service"], []]);
  });

  it("holds an all-clear naming no line while a station on a favourite line is closed", async () => {
    const everywhere = { id: "network", title: "All service suspended", routeIds: [] };

    const pushes = await replay(
      [{ notices: [everywhere] }, { notices: [park] }, { notices: [] }, { notices: [] }],
      { rider: lineRider },
    );

    expect(pushes).toEqual([["alert network"], [], ["clear service"], []]);
  });
});
