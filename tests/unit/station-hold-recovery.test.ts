import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { deriveLineStatuses, interpretSnapshot } from "~/domain/interpretSnapshot";
import type { UiLocale } from "~/domain/locale";
import type { AlertDeliveryRecord, PushSubscriptionRecord } from "~/domain/notifications/types";
import type { RouteNaming } from "~/domain/riderNames";
import type { AgencyAlert, Schematic, SchematicStationId } from "~/agencies/types";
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
import { makeTestSchematic } from "../helpers/agency-fixtures";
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

function snapshotOf(
  notices: readonly Notice[],
  now: number,
  schematic?: Schematic,
  stationIndex = network.stationIndex,
  routeLineMap: Record<string, string> = { "1": "R1", "2": "R2" },
) {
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
      routeLineMap,
      interpretation: { stopIdPattern: "Stop #(\\d+)" },
      stationIndex,
      schematic,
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

const following = (name: string) => ({
  ...stationRider,
  favouriteStations: stations(`Sample ${name}`),
});

const drawn = (id: string, name: string, ...served: string[]) => ({
  id: id as SchematicStationId,
  name,
  x: 0,
  y: 0,
  lines: served,
});
const mapped = makeTestSchematic({
  stationIndex: [...network.stationIndex!],
  stations: [
    drawn("quay", "Sample Quay", "R2"),
    drawn("park", "Sample Park", "R2"),
    drawn("hill", "Sample Hill", "R1"),
    drawn("mall", "Sample Mall", "R1", "R2"),
  ],
});
interface Read {
  readonly notices: readonly Notice[];
  readonly rejected?: boolean;
  readonly locale?: UiLocale;
  /** The rider's preferences from this read on, in place of the replay's. */
  readonly rider?: PushSubscriptionRecord;
  /** The rider's commute window is not open for this read. */
  readonly closed?: boolean;
  /** One source covers only part of the agency, so the read cannot end an incident. */
  readonly partial?: boolean;
  /** Alerts added as interpreted, such as one carrying a merged copy's own reading. */
  readonly extra?: readonly AgencyAlert[];
  /** The run is already past the time it may start station work. */
  readonly late?: boolean;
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
    schematic,
    drawnLineNames,
    interpretedIndex,
    routeLineMap,
    onClear,
    onDeferred,
    onRows,
  }: {
    rider?: PushSubscriptionRecord;
    store?: "memory" | "SQL";
    stationNetwork?: StationNetwork | null;
    routeNaming?: RouteNaming;
    /** The drawn map, whose station names an equipment title can name. */
    schematic?: Schematic;
    drawnLineNames?: ReadonlyMap<string, string>;
    /** The station index notices are interpreted against, where the shared one lacks a station. */
    interpretedIndex?: Schematic["stationIndex"];
    /** The feed route IDs the manifest maps to lines, where the shared map is not enough. */
    routeLineMap?: Record<string, string>;
    /** Receives the notice each accepted all-clear names. */
    onClear?: (alertId: string) => void;
    /**
     * Runs a caller's deferred work as the scheduler does, reporting which station rows
     * are marked absent before and after the station work.
     */
    onDeferred?: (before: boolean[], after: boolean[]) => void;
    /** Receives every row the rider holds once the last read is done. */
    onRows?: (rows: readonly AlertDeliveryRecord[]) => void;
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
      if (!payload.data?.url?.startsWith("/?alert=")) onClear?.(payload.data!.alertId!);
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
          ...(read.rider ?? rider),
          locale: read.locale ?? rider.locale,
          commuteSchedules: read.never
            ? []
            : read.closed
              ? [{ ...everyDay, start: clock(hour), end: clock(hour + 1) }]
              : rider.commuteSchedules,
        });
        const interpreted = snapshotOf(read.notices, now, schematic, interpretedIndex, routeLineMap);
        const snapshot = read.extra
          ? { ...interpreted, alerts: [...interpreted.alerts, ...read.extra] }
          : interpreted;
        const absence: Effect.Effect<void>[] = [];
        const stationWork: Effect.Effect<void>[] = [];
        yield* evaluator.evaluateAndDispatch(
          read.partial
            ? { ...snapshot, freshness: "stale", partialRead: true, partialCoverage: true }
            : snapshot,
          now,
          {
            stationNetwork: stationNetwork ?? undefined,
            routeNaming,
            drawnLineNames,
            titleWorkCutoff: read.late ? 0 : undefined,
            ...(onDeferred && {
              deferAbsenceObservation: (work) => absence.push(work),
              deferTitleDispatch: (work) => stationWork.push(work),
            }),
          },
        );
        if (onDeferred) {
          const marks = repo
            .getStationDeliveries("sample")
            .pipe(Effect.map((rows) => rows.map((row) => row.absentSince !== undefined)));
          yield* Effect.all(absence);
          const before = yield* marks;
          yield* Effect.all(stationWork);
          onDeferred(before, yield* marks);
        }
        pushes.push(accepted.sort());
      }
      if (onRows) onRows(yield* repo.getDeliveriesForSubscription("sample", rider.id));
      return pushes;
    }).pipe(
      Effect.provide(createLiveAlertEvaluatorService().pipe(Layer.provideMerge(dependencies))),
    ),
  );
}

describe.each(["memory", "SQL"] as const)(
  "a route-wide notice for station followers (%s)",
  (store) => {
    const bus: Notice = { id: "bus", title: "No service: route 15", routeIds: ["15"] };
    const parkOnRoute = { ...park, routeIds: ["2"] };
    const everywhere: Notice = { id: "network", title: "All service suspended", routeIds: [] };

    it.each([
      { route: "drawn", notice: lineNotice, cleared: "R2" },
      { route: "undrawn", notice: bus, cleared: "15" },
    ])(
      "pushes once and clears once for a station on a $route route",
      async ({ notice, cleared }) => {
        const pushes = await replay(
          [{ notices: [notice] }, { notices: [notice] }, { notices: [] }, { notices: [] }],
          { rider: stationRider, store },
        );

        expect(pushes).toEqual([[`alert ${notice.id}`], [], [`clear ${cleared}`], []]);
      },
    );

    it("sends a line and station follower one push and one all-clear per notice", async () => {
      const both = { ...lineNotice, routeIds: ["2", "15"] };

      const pushes = await replay(
        [{ notices: [both] }, { notices: [both, bus] }, { notices: [] }, { notices: [] }],
        { store },
      );

      expect(pushes).toEqual([["alert line"], ["alert bus"], ["clear 15", "clear R2"], []]);
    });

    it("pushes the route-wide notice but not a stop closure elsewhere on the route", async () => {
      const pushes = await replay([{ notices: [lineNotice, parkOnRoute] }], {
        rider: stationRider,
        store,
      });

      expect(pushes).toEqual([["alert line"]]);
    });

    it("reaches a station through a route its manifest maps to the station's line", async () => {
      const pushes = await replay([{ notices: [{ ...bus, routeIds: ["99"] }] }], {
        rider: stationRider,
        store,
        routeNaming: { alertInterpretation: { routeLineMap: { "99": "R2" } } },
      });

      expect(pushes).toEqual([["alert bus"]]);
    });

    it("reaches a station through an entry sharing its ID under another name", async () => {
      const renamed = {
        ...station("terminal", "Quay Terminal", ["R2"], ["77"]),
        schematicId: "quay",
      };

      const pushes = await replay([{ notices: [{ ...bus, routeIds: ["77"] }] }], {
        rider: stationRider,
        store,
        stationNetwork: { stations: [], stationIndex: [...network.stationIndex!, renamed] },
      });

      expect(pushes).toEqual([["alert bus"]]);
    });

    const copied = (scope: "station" | "route"): AgencyAlert => ({
      id: "merged",
      kind: "suspension",
      severity: "severe",
      lifecycle: "active",
      scope,
      title: "Closed: Sample Park",
      startsAt: START - MINUTE,
      updatedAt: START,
      affectedRouteIds: ["15"],
      affectedStations: [{ stationId: "park" as SchematicStationId, stationName: "Sample Park" }],
    });

    it("reads a merged copy that bounds no stop as route-wide", async () => {
      const merged: AgencyAlert = {
        ...copied("station"),
        severeCopies: [{ ...copied("route"), affectedStations: undefined }],
      };

      const pushes = await replay([{ notices: [], extra: [merged] }], {
        rider: stationRider,
        store,
      });

      expect(pushes).toEqual([["alert merged"]]);
    });

    it.each([
      { notice: "on a route that skips the station", rider: following("Park"), alerts: [bus] },
      {
        notice: "scoped to another stop on its route",
        rider: stationRider,
        alerts: [parkOnRoute],
      },
    ])("sends nothing for a notice $notice", async ({ rider, alerts }) => {
      const pushes = await replay([{ notices: alerts }], { rider, store });

      expect(pushes).toEqual([[]]);
    });

    it("sends nothing for a route-wide equipment notice", async () => {
      const equipment: AgencyAlert = {
        ...copied("route"),
        kind: "accessibility",
        affectedStations: undefined,
      };

      const pushes = await replay([{ notices: [], extra: [equipment] }], {
        rider: stationRider,
        store,
      });

      expect(pushes).toEqual([[]]);
    });

    it("sends a rejected push later, and its all-clear once the notice ends", async () => {
      const pushes = await replay(
        [{ notices: [bus], rejected: true }, { notices: [eased(bus)] }, { notices: [] }],
        { rider: stationRider, store },
      );

      expect(pushes).toEqual([[], ["alert bus"], ["clear 15"]]);
    });

    it("holds a station follower's line all-clear while another stop on the line is closed", async () => {
      const pushes = await replay(
        [{ notices: [lineNotice] }, { notices: [park] }, { notices: [] }, { notices: [] }],
        { rider: stationRider, store },
      );

      expect(pushes).toEqual([["alert line"], [], ["clear R2"], []]);
    });

    it("holds an all-clear naming no line, never closing it, while the route is closed", async () => {
      const pushes = await replay(
        [{ notices: [everywhere] }, { notices: [bus] }, { notices: [] }, { notices: [] }],
        { rider: stationRider, store },
      );

      expect(pushes).toEqual([["alert network"], ["alert bus"], ["clear 15", "clear service"], []]);
    });

    const closedRoutes = {
      kind: "suspension",
      severity: "severe",
      lifecycle: "active",
      title: "No service on some routes",
      startsAt: START - MINUTE,
      updatedAt: START,
      affectedLineIds: ["R2"],
      affectedRouteIds: ["2", "15"],
    } as const;
    const atPark = { stationId: "park" as SchematicStationId, stationName: "Sample Park" };
    const selectingRoutes: AgencyAlert = {
      ...closedRoutes,
      id: "selectors",
      scope: "station",
      affectedStations: [atPark],
      targets: [{ station: atPark }, { routeId: "R2" }, { routeId: "2" }, { routeId: "15" }],
    };

    it("pushes a station notice that also selects a whole route of the station", async () => {
      const pushes = await replay([{ notices: [], extra: [selectingRoutes] }], {
        rider: stationRider,
        store,
      });

      expect(pushes).toEqual([["alert selectors"]]);
    });

    it.each([
      { closedBy: "trips-only notice", closure: { ...closedRoutes, id: "trips", scope: "trip" } },
      { closedBy: "notice selecting whole routes", closure: selectingRoutes },
    ] as const)(
      "holds an all-clear naming no line while a $closedBy closes the station card",
      async ({ closure }) => {
        const pushes = await replay(
          [
            { notices: [quay] },
            { notices: [quay], extra: [closure] },
            { notices: [], extra: [closure] },
            { notices: [] },
            { notices: [] },
          ],
          { rider: stationRider, store, stationNetwork: mapped, schematic: mapped },
        );

        expect(pushes[2]).not.toContain("clear service");
        expect(pushes[3]).toContain("clear service");
      },
    );

    it("holds a station follower's line all-clear while a station it may speak for is closed", async () => {
      const bothStations = {
        id: "both",
        title: "Closed: Park and Hill",
        affectedStations: ["stop-park", "stop-hill"],
        routeIds: ["1", "2"],
      };

      const pushes = await replay(
        [
          { notices: [bothStations] },
          { notices: [bothStations, lineNotice] },
          { notices: [lineNotice] },
          { notices: [] },
          { notices: [] },
        ],
        { rider: following("Park"), store, stationNetwork: mapped, schematic: mapped },
      );

      expect(pushes).toEqual([["alert both"], ["alert line"], [], ["clear R1", "clear R2"], []]);
    });

    it("holds an all-clear for a station followed under its station data name", async () => {
      const renamed: StationNetwork = {
        ...mapped,
        stationIndex: [station("quay", "Quay Interchange", ["R2"], ["2", "15"])],
      };
      const trips: AgencyAlert = { ...closedRoutes, id: "trips", scope: "trip" };

      const pushes = await replay(
        [
          { notices: [everywhere] },
          { notices: [], extra: [trips] },
          { notices: [] },
          { notices: [] },
        ],
        {
          rider: { ...stationRider, favouriteStations: stations("Quay Interchange") },
          store,
          stationNetwork: renamed,
          schematic: mapped,
        },
      );

      expect(pushes).toEqual([["alert network"], [], ["clear service"], []]);
    });

    it("holds an all-clear naming no line while a raised copy covers a followed station's route", async () => {
      const raised: AgencyAlert = {
        ...copied("station"),
        severity: "degraded",
        severeCopies: [{ ...copied("route"), affectedStations: undefined, raisedFrom: "degraded" }],
      };

      const pushes = await replay(
        [
          { notices: [everywhere] },
          { notices: [], extra: [raised] },
          { notices: [] },
          { notices: [] },
        ],
        { rider: stationRider, store },
      );

      expect(pushes).toEqual([["alert network"], [], ["clear service"], []]);
    });

    it("closes a route row silently once the rider follows no station on the route", async () => {
      let rows: readonly AlertDeliveryRecord[] = [];

      const pushes = await replay([{ notices: [bus] }, { notices: [], rider: following("Park") }], {
        rider: stationRider,
        store,
        onRows: (held) => (rows = held),
      });

      expect(pushes).toEqual([["alert bus"], []]);
      expect(rows.filter((row) => row.status === "active_sent")).toEqual([]);
    });
  },
);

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

describe.each(["memory", "SQL"] as const)(
  "an equipment notice denying stop scope that closes its named station (%s)",
  (store) => {
    const lift = (name: string): Notice => ({
      id: "lift",
      title: `Sample ${name} elevator closed`,
      stopScoped: false,
      routeIds: ["2"],
    });
    const run = (
      reads: readonly Read[],
      rider: PushSubscriptionRecord,
      stationNetwork: StationNetwork = mapped,
    ) => replay(reads, { rider, store, stationNetwork, schematic: mapped });

    it("pushes to the station favourite", async () => {
      const pushes = await run([{ notices: [lift("Quay")] }], following("Quay"));

      expect(pushes).toEqual([["alert lift"]]);
    });

    it("sends the station favourite one all-clear once the notice ends", async () => {
      const pushes = await run(
        [
          { notices: [lift("Quay")] },
          { notices: [lift("Quay")] },
          { notices: [eased(lift("Quay"))] },
          { notices: [] },
          { notices: [] },
        ],
        following("Quay"),
      );

      expect(pushes).toEqual([["alert lift"], [], [], ["clear R2"], []]);
    });

    it("pushes once another suspension closes the rest of the station's lines", async () => {
      const rest = { ...closureAt("mall"), routeIds: ["1"] };

      const pushes = await run(
        [{ notices: [lift("Mall")] }, { notices: [lift("Mall"), rest] }],
        following("Mall"),
      );

      expect(pushes).toEqual([[], ["alert lift", "alert mall"]]);
    });

    it("pushes and clears once as route suspensions close then reopen a station", async () => {
      const bus = { ...lift("Hill"), routeIds: ["70"] };
      const drawnLine = { ...lineNotice, id: "r1", title: "No service: R1", routeIds: ["1"] };
      const boarding: StationNetwork = {
        ...mapped,
        stationIndex: [station("hill", "Sample Hill", ["R1"], ["1", "70"])],
      };
      let rows: readonly AlertDeliveryRecord[] = [];

      const pushes = await replay(
        [[bus], [bus, drawnLine], [bus], [], []].map((notices) => ({ notices })),
        {
          rider: following("Hill"),
          store,
          stationNetwork: boarding,
          schematic: mapped,
          onRows: (held) => (rows = held),
        },
      );

      expect(pushes).toEqual([
        [],
        ["alert lift", "alert r1"],
        [],
        ["clear R1", "clear service"],
        [],
      ]);
      expect(rows.map((row) => row.status)).toEqual(["cleared_sent", "cleared_sent"]);
    });

    it("holds the equipment all-clear while route suspensions keep the card closed", async () => {
      const bus = { ...lift("Hill"), routeIds: ["70"] };
      const drawnLine = { ...lineNotice, id: "r1", title: "No service: R1", routeIds: ["1"] };
      const both = { ...lineNotice, id: "both", title: "No service", routeIds: ["1", "70"] };

      const pushes = await run(
        [{ notices: [bus, drawnLine] }, { notices: [both] }, { notices: [] }, { notices: [] }],
        following("Hill"),
        {
          ...mapped,
          stationIndex: [station("hill", "Sample Hill", ["R1"], ["1", "70"])],
        },
      );

      expect(pushes).toEqual([
        ["alert lift", "alert r1"],
        ["alert both"],
        ["clear R1", "clear service"],
        [],
      ]);
    });

    it("reads a boarding route the map folds into a drawn line as that line", async () => {
      const folded: StationNetwork = {
        ...mapped,
        stationIndex: [station("hill", "Sample Hill", ["R1"], ["501", "70"])],
      };
      const drawnLine = { ...lineNotice, id: "r1", title: "No service: R1", routeIds: ["1"] };

      const pushes = await replay(
        [{ notices: [{ ...lift("Hill"), routeIds: ["70"] }, drawnLine] }],
        {
          rider: following("Hill"),
          store,
          stationNetwork: folded,
          routeNaming: { alertInterpretation: { routeLineMap: { "501": "R1" } } },
          schematic: mapped,
        },
      );

      expect(pushes).toEqual([["alert lift", "alert r1"]]);
    });

    it.each([
      { card: "reads Service Delay", rider: following("Mall"), notice: lift("Mall") },
      { card: "is off the notice's line", rider: following("Hill"), notice: lift("Hill") },
      { card: "is another station's", rider: following("Park"), notice: lift("Quay") },
      {
        card: "omits a stop-scoped notice",
        rider: following("Quay"),
        notice: { ...lift("Quay"), stopScoped: true },
      },
    ])("sends nothing when the followed station's card $card", async ({ rider, notice }) => {
      const pushes = await run([{ notices: [notice] }], rider);

      expect(pushes).toEqual([[]]);
    });

    const closedQuay = { ...quay, routeIds: ["2"] };

    it("sends a rider whose line also matches only the usual push", async () => {
      const rider = { ...following("Quay"), favouriteLines: lines("R2") };

      const pushes = await run([{ notices: [lift("Quay")] }], rider);

      expect(pushes).toEqual([["alert lift"]]);
    });

    it.each([
      {
        ends: "together",
        reads: [[lift("Quay")], [lift("Quay"), closedQuay], [], []],
        expected: [["alert lift"], ["alert quay"], ["clear R2"], []],
      },
      {
        ends: "first",
        reads: [[closedQuay], [lift("Quay"), closedQuay], [lift("Quay")], [], []],
        expected: [["alert quay"], ["alert lift"], [], ["clear R2"], []],
      },
    ])(
      "leaves the line's all-clear to another notice's row when it ends $ends",
      async ({ reads, expected }) => {
        const cleared: string[] = [];

        const pushes = await replay(
          reads.map((notices) => ({ notices })),
          {
            rider: following("Quay"),
            store,
            stationNetwork: mapped,
            schematic: mapped,
            onClear: (alertId) => cleared.push(alertId),
          },
        );

        expect(pushes).toEqual(expected);
        expect(cleared).toEqual(["quay"]);
      },
    );

    it.each([
      { read: "a quiet partial read", opening: [lift("Quay")], later: [] },
      { read: "a quiet partial read beside another row", opening: [lift("Quay"), quay], later: [] },
      { read: "a partial read with a suspension", opening: [lift("Quay")], later: [hill] },
    ])("observes station rows only with the station work on $read", async ({ opening, later }) => {
      const marks: [boolean[], boolean[]][] = [];

      await replay([{ notices: opening }, { notices: later, partial: true }], {
        rider: following("Quay"),
        store,
        stationNetwork: mapped,
        schematic: mapped,
        onDeferred: (before, after) => marks.push([before, after]),
      });

      expect(marks.at(-1)).toEqual([[false], [true]]);
    });

    it("starts no station push, all-clear or row work past the run's cutoff", async () => {
      const marks: [boolean[], boolean[]][] = [];

      const pushes = await replay(
        [
          { notices: [lift("Quay")], late: true },
          { notices: [lift("Quay")] },
          { notices: [], partial: true, late: true },
          { notices: [hill], partial: true, late: true },
          { notices: [], late: true },
          { notices: [] },
        ],
        {
          rider: following("Quay"),
          store,
          stationNetwork: mapped,
          schematic: mapped,
          onDeferred: (before, after) => marks.push([before, after]),
        },
      );

      expect(pushes).toEqual([[], ["alert lift"], [], [], [], ["clear R2"]]);
      // Neither the quiet partial read nor the one with a suspension marked the row.
      expect(marks.slice(2, 4)).toEqual([
        [[false], [false]],
        [[false], [false]],
      ]);
    });

    it("holds a station all-clear while a merged copy's own reading still closes its line", async () => {
      const merged: AgencyAlert = {
        id: "merged",
        kind: "delay",
        severity: "degraded",
        lifecycle: "active",
        scope: "line",
        affectedLineIds: ["R2"],
        title: "Delays on R2",
        startsAt: 0,
        updatedAt: 0,
        severeCopies: [
          { kind: "suspension", scope: "line", title: "No service on R2", affectedLineIds: ["R2"] },
        ],
      };

      const pushes = await run(
        [{ notices: [lift("Quay")] }, { notices: [], extra: [merged] }, { notices: [] }],
        following("Quay"),
      );

      expect(pushes).toEqual([["alert lift"], [], ["clear R2"]]);
    });

    it("leaves no earlier-target debt when a station push replaces its own row", async () => {
      const rider = {
        ...following("Quay"),
        favouriteStations: stations("Sample Quay", "Sample Hill"),
      };
      let rows: readonly AlertDeliveryRecord[] = [];

      const pushes = await replay(
        [{ notices: [lift("Quay")] }, { notices: [{ ...lift("Hill"), routeIds: ["1"] }] }],
        {
          rider,
          store,
          stationNetwork: mapped,
          schematic: mapped,
          onRows: (held) => (rows = held),
        },
      );

      expect(pushes).toEqual([["alert lift"], ["alert lift"]]);
      expect(rows.map((row) => row.lineId)).toEqual(["R1"]);
      expect(rows.filter((row) => row.alertId.includes("debt"))).toEqual([]);
    });

    it("sends one all-clear for two station pushes on one line", async () => {
      const escalator = { ...lift("Quay"), id: "stairs", title: "Sample Quay escalator closed" };

      const pushes = await run(
        [{ notices: [lift("Quay"), escalator] }, { notices: [] }, { notices: [] }],
        following("Quay"),
      );

      expect(pushes).toEqual([["alert lift", "alert stairs"], ["clear R2"], []]);
    });

    it("never holds another notice's all-clear", async () => {
      const everywhere = { id: "network", title: "All service suspended", routeIds: [] };

      const pushes = await run(
        [{ notices: [everywhere, lift("Quay")] }, { notices: [eased(lift("Quay"))] }],
        following("Quay"),
      );

      expect(pushes).toEqual([["alert lift", "alert network"], ["clear service"]]);
    });

    it("keeps the all-clear owed for an earlier version of the notice", async () => {
      const earlier = { id: "lift", title: "No service: 15", routeIds: ["15"] };
      const rider = { ...routeRider, favouriteStations: stations("Sample Quay") };

      const pushes = await run(
        [{ notices: [earlier] }, { notices: [lift("Quay")] }, { notices: [] }],
        rider,
      );

      expect(pushes).toEqual([["alert lift"], ["alert lift"], ["clear 15", "clear R2"]]);
    });

    it("keeps an owed push across a closed window", async () => {
      const rider = { ...routeRider, favouriteStations: stations("Sample Quay") };
      const works = { ...lineNotice, routeIds: ["15"] };

      const pushes = await run(
        [
          { notices: [lift("Quay")] },
          { notices: [lift("Quay"), works], rejected: true },
          { notices: [lift("Quay")], closed: true },
          { notices: [lift("Quay"), eased(works)] },
        ],
        rider,
      );

      expect(pushes).toEqual([["alert lift"], [], [], ["alert line"]]);
    });

    it("retries a rejected push on the next read", async () => {
      const pushes = await run(
        [
          { notices: [lift("Quay")], rejected: true, minutes: 1 },
          { notices: [lift("Quay")], minutes: 1 },
        ],
        following("Quay"),
      );

      expect(pushes).toEqual([[], ["alert lift"]]);
    });

    it.each([
      { target: "line", rider: lineRider, notice: lineNotice, id: "R2" },
      { target: "route", rider: routeRider, notice: { ...lineNotice, routeIds: ["15"] }, id: "15" },
    ])(
      "holds a $target all-clear while a station on it is closed",
      async ({ rider, notice, id }) => {
        const pushes = await run(
          [{ notices: [notice, lift("Quay")] }, { notices: [lift("Quay")] }, { notices: [] }],
          rider,
        );

        expect(pushes[1]).toEqual([]);
        expect(pushes[2]).toContain(`clear ${id}`);
      },
    );
  },
);

describe.each(["memory", "SQL"] as const)("a station inside a closed segment (%s)", (store) => {
  const drawn = makeTestSchematic({
    stations: ["West", "Quay", "Park"].map((name, index) => ({
      id: name.toLowerCase(),
      name: `Sample ${name}`,
      x: 100 + index * 100,
      y: 100,
      lines: ["R2"],
    })),
    sequences: { R2: ["west", "quay", "park"] },
  });
  const segment: Notice = {
    id: "segment",
    title: "No service",
    routeIds: ["2"],
    fromStationId: "Sample West",
    toStationId: "Sample Park",
  };

  it("pushes to its follower once and clears once the segment reopens", async () => {
    const pushes = await replay(
      [{ notices: [segment] }, { notices: [segment] }, { notices: [] }, { notices: [] }],
      { rider: stationRider, schematic: drawn, store },
    );

    expect(pushes).toEqual([["alert segment"], [], ["clear R2"], []]);
  });

  it("pushes a span a merged copy states in its title to a follower inside it", async () => {
    const titled = { id: "titled", title: "No service between Sample West and Sample Park" };
    const stopped = { ...titled, id: "stopped", affectedStations: ["stop-hill"] };
    const merged = [titled, stopped].map((notice) => ({ ...notice, routeIds: ["2"] }));

    const pushes = await replay([{ notices: merged }, { notices: [] }, { notices: [] }], {
      rider: stationRider,
      schematic: drawn,
      store,
    });

    expect(pushes).toEqual([["alert titled"], ["clear R2"], []]);
  });

  it("pushes a span on an undrawn route to a follower on it, and clears once it ends", async () => {
    const bus = { ...segment, routeIds: ["15"], toStationId: "Depot Road" };

    const pushes = await replay([{ notices: [bus] }, { notices: [] }, { notices: [] }], {
      rider: stationRider,
      schematic: drawn,
      store,
    });

    expect(pushes).toEqual([["alert segment"], ["clear 15"], []]);
  });

  const detoured = { ...segment, routeIds: ["15"], toStationId: "Depot Road" };
  const elsewhere = { id: "r1", title: "No service: R1", routeIds: ["1"] };
  const surfaceAndStations = (routeId: string, ...names: string[]) => ({
    ...lineRider,
    favouriteLines: lines("R1"),
    favouriteStations: stations(...names),
    favouriteSurfaceRoutes: [{ agencyId: "sample", routeId }],
  });

  it.each([
    {
      rider: "a surface route and a station",
      follows: surfaceAndStations("15", "Sample Quay"),
      span: detoured,
      cleared: "clear 15",
    },
    {
      rider: "a surface route and two stations",
      follows: surfaceAndStations("15", "Sample Quay", "Sample Hill"),
      span: detoured,
      cleared: "clear 15",
    },
  ])(
    "sends the all-clear of $rider while another line stays closed",
    async ({ follows, span, cleared }) => {
      const reads = [{ notices: [span, elsewhere] }, { notices: [elsewhere] }, { notices: [] }];

      expect(await replay(reads, { rider: follows, schematic: drawn, store })).toEqual([
        ["alert r1", "alert segment"],
        [cleared],
        ["clear R1"],
      ]);
    },
  );

  it.each([
    { rider: "a station follower", follows: stationRider, cleared: "clear R2", row: "line" },
    {
      rider: "a follower of the surface route the span names second",
      follows: { ...surfaceAndStations("2", "Sample Quay"), favouriteLines: [] },
      cleared: "clear 2",
      row: "route",
    },
  ])("records the span's own line or route for $rider", async ({ follows, cleared, row }) => {
    const span = { ...segment, routeIds: ["1", "2"] };
    const reads = [{ notices: [span, elsewhere] }, { notices: [elsewhere] }];
    const routeNaming = { alertInterpretation: { routeLineMap: { "1": "R1", "2": "R2" } } };

    let kinds: string[] = [];

    const pushes = await replay(reads, {
      rider: follows,
      schematic: drawn,
      routeNaming,
      onRows: (rows) =>
        (kinds = rows
          .filter(({ alertId }) => alertId === "segment")
          .map(({ lineId, routeId }) => (lineId ? "line" : routeId ? "route" : "none"))),
      store,
    });

    expect(pushes).toEqual([["alert segment"], [cleared]]);
    expect(kinds).toEqual([row]);
  });

  it.each([
    {
      span: "on an undrawn route with neither end on the map",
      notice: { ...segment, routeIds: ["15"], fromStationId: "Depot Road", toStationId: "Loop" },
      clear: "clear 15",
    },
    {
      span: "naming no route, from a station on the map to an end off it",
      notice: {
        ...segment,
        routeIds: undefined,
        fromStationId: "Sample Park",
        toStationId: "Loop",
      },
      clear: "clear R2",
    },
  ])("pushes a span $span to a follower it may reach", async ({ notice, clear }) => {
    const pushes = await replay([{ notices: [notice] }, { notices: [] }], {
      rider: stationRider,
      schematic: drawn,
      store,
    });

    expect(pushes).toEqual([["alert segment"], [clear]]);
  });

  it("pushes a span naming no route to a follower between two lines", async () => {
    const crossing = makeTestSchematic({
      stations: ["West", "Quay", "Hill"].map((name, index) => ({
        id: name.toLowerCase(),
        name: `Sample ${name}`,
        x: 100 + index * 100,
        y: 100,
        lines: name === "Quay" ? ["R2", "R1"] : [name === "West" ? "R2" : "R1"],
      })),
      sequences: { R2: ["west", "quay"], R1: ["quay", "hill"] },
    });
    const across = { ...segment, routeIds: undefined, toStationId: "Sample Hill" };

    const pushes = await replay([{ notices: [across] }, { notices: [] }], {
      rider: stationRider,
      schematic: crossing,
      store,
    });

    expect(pushes).toEqual([["alert segment"], ["clear R2"]]);
  });

  const closedR1 = { id: "r1", title: "No service: R1", routeIds: ["1"] };
  const unnamed = { ...segment, routeIds: undefined };

  it.each([
    { follows: "a station inside it", rider: stationRider },
    { follows: "its line", rider: lineRider },
    {
      follows: "a station at its end",
      rider: { ...stationRider, favouriteStations: stations("Sample Park") },
    },
  ])(
    "clears a span naming no route for $follows while another line stays closed",
    async ({ rider }) => {
      const follower = { ...rider, favouriteLines: [...rider.favouriteLines, ...lines("R1")] };
      const reads = [{ notices: [unnamed, closedR1] }, { notices: [closedR1] }, { notices: [] }];

      expect(await replay(reads, { rider: follower, schematic: drawn, store })).toEqual([
        ["alert r1", "alert segment"],
        ["clear R2"],
        ["clear R1"],
      ]);
    },
  );

  it("pushes a line follower for a span naming no route between neighbouring stations", async () => {
    const hop = { ...unnamed, toStationId: "Sample Quay" };

    const pushes = await replay([{ notices: [hop] }, { notices: [] }], {
      rider: lineRider,
      schematic: drawn,
      store,
    });

    expect(pushes).toEqual([["alert segment"], ["clear R2"]]);
  });

  it("holds a line all-clear while a span naming no route runs along the line", async () => {
    const reads = [{ notices: [lineNotice, unnamed] }, { notices: [unnamed] }, { notices: [] }];

    const pushes = await replay(reads, { rider: lineRider, schematic: drawn, store });

    expect(pushes).toEqual([["alert line", "alert segment"], [], ["clear R2"]]);
  });

  it.each([
    { reads: "a severe span until it ends", span: [unnamed, unnamed, undefined] },
    { reads: "a span that eases before it ends", span: [unnamed, eased(unnamed), undefined] },
  ])(
    "sends the line all-clear only once the line card reads normal for $reads",
    async ({ span }) => {
      const reads = span.map((notice) => ({ notices: notice ? [notice] : [] }));
      // Each read is evaluated 90 minutes after the last, as the replay does.
      const cards = reads.map(
        ({ notices }, index) =>
          deriveLineStatuses(
            snapshotOf(notices, START + (index + 1) * 90 * MINUTE, drawn).alerts,
            ["R1", "R2"],
          ).R2!.severity,
      );

      const pushes = await replay(reads, { rider: lineRider, schematic: drawn, store });

      expect(cards).toEqual(["degraded", "degraded", "normal"]);
      expect(pushes.map((sent) => sent.includes("clear R2"))).toEqual([false, false, true]);
    },
  );

  it.each([
    {
      route: "that only the description's numbers match",
      notice: { ...segment, description: "Expect waits of up to 7 minutes." },
      follows: "7",
      station: "Sample Quay",
    },
    {
      route: "the span names but runs past the station",
      notice: { ...segment, routeIds: ["2", "15"], toStationId: "Sample Quay" },
      follows: "15",
      station: "Sample Park",
    },
  ])(
    "records the span's line over a followed route $route",
    async ({ notice, follows, station }) => {
      const parkInside = makeTestSchematic({
        stations: drawn.stations,
        sequences: { R2: ["west", "park", "quay"] },
      });
      const rider = {
        ...stationRider,
        favouriteStations: stations(station),
        favouriteSurfaceRoutes: [{ agencyId: "sample", routeId: follows }],
      };

      const pushes = await replay([{ notices: [notice] }, { notices: [] }], {
        rider,
        schematic: station === "Sample Park" ? parkInside : drawn,
        store,
      });

      expect(pushes).toEqual([["alert segment"], ["clear R2"]]);
    },
  );

  it("records the boarding route a span runs along from an end on no drawn line", async () => {
    const depot = {
      id: "depot",
      name: "Sample Depot",
      x: 400,
      y: 100,
      lines: [],
    };
    const schematic = makeTestSchematic({
      stations: [...drawn.stations, depot],
      sequences: { R2: ["west", "quay", "park"] },
    });
    const stationIndex = [...network.stationIndex!, station("depot", "Sample Depot", [], ["15"])];
    const span = { ...unnamed, fromStationId: "Sample Depot", toStationId: "Loop" };
    let targets: unknown[] = [];

    const pushes = await replay([{ notices: [span] }, { notices: [] }], {
      rider: stationRider,
      schematic,
      stationNetwork: { stations: [], stationIndex },
      interpretedIndex: stationIndex,
      drawnLineNames: new Map([["R2", "R2"]]),
      onRows: (rows) => (targets = rows.map(({ lineId, routeId }) => ({ lineId, routeId }))),
      store,
    });

    expect(pushes).toEqual([["alert segment"], ["clear 15"]]);
    expect(targets).toEqual([{ lineId: undefined, routeId: "15" }]);
  });

  describe("a span naming no route, from an end on no drawn line", () => {
    const depot = { id: "depot", name: "Sample Depot", x: 400, y: 100, lines: [] };
    const schematic = makeTestSchematic({
      stations: [...drawn.stations, depot],
      sequences: { R2: ["west", "quay", "park"] },
    });
    const stationIndex = [...network.stationIndex!, station("depot", "Sample Depot", [], ["15"])];
    const span = { ...unnamed, fromStationId: "Sample Depot", toStationId: "Loop" };
    const options = {
      schematic,
      stationNetwork: { stations: [], stationIndex },
      interpretedIndex: stationIndex,
      drawnLineNames: new Map([["R2", "R2"]]),
      store,
    };

    it("sends the notice's own wording when a refused push is owed after it eases", async () => {
      const pushes = await replay(
        [{ notices: [span], rejected: true }, { notices: [eased(span)] }, { notices: [] }],
        { ...options, rider: stationRider },
      );

      expect(pushes).toEqual([[], ["alert segment"], ["clear 15"]]);
    });

    it("sends the notice's own wording to a route the manifest maps to a line", async () => {
      const routeLineMap = { "1": "R1", "2": "R2", "15": "R3" };
      const pushes = await replay(
        [{ notices: [span], rejected: true }, { notices: [eased(span)] }, { notices: [] }],
        {
          ...options,
          routeLineMap,
          routeNaming: { alertInterpretation: { routeLineMap } },
          rider: { ...routeRider, favouriteStations: [] },
        },
      );

      expect(pushes).toEqual([[], ["alert segment"], ["clear 15"]]);
    });

    it("pushes a follower of the boarding route and clears once", async () => {
      const pushes = await replay([{ notices: [span] }, { notices: [span] }, { notices: [] }], {
        ...options,
        rider: { ...routeRider, favouriteStations: [] },
      });

      expect(pushes).toEqual([["alert segment"], [], ["clear 15"]]);
    });
  });

  it("pushes nobody beyond the ends of a span naming no route across two lines", async () => {
    const station = (id: string, name: string, ...served: string[]) => ({
      id,
      name: `Sample ${name}`,
      x: 100,
      y: 100,
      lines: served,
    });
    const crossing = makeTestSchematic({
      stations: [
        station("west", "West", "R2"),
        station("quay", "Quay", "R2", "R1"),
        station("hill", "Hill", "R1"),
        station("mall", "Mall", "R1"),
      ],
      sequences: { R2: ["west", "quay"], R1: ["quay", "hill", "mall"] },
    });
    const across = { ...unnamed, toStationId: "Sample Hill" };

    const pushes = await Promise.all(
      ["Sample Quay", "Sample Mall"].map((name) =>
        replay([{ notices: [across] }], {
          rider: { ...stationRider, favouriteStations: stations(name) },
          schematic: crossing,
          store,
        }),
      ),
    );

    expect(pushes).toEqual([[["alert segment"]], [[]]]);
  });

  it("pushes a follower on either of two ways between the ends of a span naming no route", async () => {
    const station = (id: string, name: string, ...served: string[]) => ({
      id,
      name: `Sample ${name}`,
      x: 100,
      y: 100,
      lines: served,
    });
    const loop = makeTestSchematic({
      stations: [
        station("west", "West", "R1", "R3"),
        station("mall", "Mall", "R1", "R2"),
        station("quay", "Quay", "R3", "R4"),
        station("park", "Park", "R2", "R4"),
      ],
      sequences: {
        R1: ["west", "mall"],
        R2: ["mall", "park"],
        R3: ["west", "quay"],
        R4: ["quay", "park"],
      },
    });

    const pushes = await Promise.all(
      ["Sample Mall", "Sample Quay"].map((name) =>
        replay([{ notices: [unnamed] }], {
          rider: { ...stationRider, favouriteStations: stations(name) },
          schematic: loop,
          store,
        }),
      ),
    );

    expect(pushes).toEqual([[["alert segment"]], [["alert segment"]]]);
  });

  it("pushes and clears a station follower for a merged copy naming a pattern stop", async () => {
    const suspension = {
      title: "Route 15 suspended",
      description: "No service on route 15. Use Stop #900 instead.",
      routeIds: ["15"],
    };
    const copies = [
      { ...suspension, id: "whole" },
      { ...suspension, id: "stopped", affectedStations: ["stop-hill"] },
    ];

    const pushes = await replay([{ notices: copies }, { notices: [] }], {
      rider: stationRider,
      store,
    });

    expect(pushes).toEqual([["alert whole"], ["clear 15"]]);
  });

  it.each([
    { follower: "line", rider: lineRider },
    { follower: "station", rider: stationRider },
  ])(
    "pushes a $follower follower of the second line of merged copies stating only lines",
    async ({ rider }) => {
      const copies = ["R1", "R2"].map((lineId) => ({ id: "both", lineId }));

      const pushes = await replay([{ notices: copies }, { notices: [] }], { rider, store });

      expect(pushes).toEqual([["alert both"], ["clear R2"]]);
    },
  );

  it("holds an all-clear for another target serving that station", async () => {
    const detour = { ...lineNotice, routeIds: ["15"] };

    const pushes = await replay(
      [{ notices: [detour] }, { notices: [segment] }, { notices: [] }, { notices: [] }],
      { rider: routeRider, schematic: drawn, store },
    );

    expect(pushes).toEqual([["alert line"], [], ["clear 15"], []]);
  });
});
