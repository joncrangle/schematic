import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { RealtimeFeedConfig } from "~/agencies/types";
import {
  blockTripKey,
  staticTripIdOf,
  type BlockTrip,
  type BlockTripRequest,
  type BlockTripLookup,
  type SourceAgencyScopeLookup,
} from "~/domain/surface/boarding";
import {
  RealtimeError,
  type RealtimeFetchOptions,
  type RealtimeSource,
} from "~/domain/surface/realtimeSource";
import type { ScheduledStopLookup, ScheduledTrip } from "~/domain/surface/scheduledStopTimes";
import { inferVehicleDirectionFromTopology } from "~/domain/surface/topologyDirection";
import type { RouteTopology } from "~/domain/surface/topologySource";
import type { ArrivalPrediction, LiveVehiclePosition } from "~/domain/surface/types";
import { logger } from "~/infrastructure/logging/logger";
import { readStopAliases } from "../scheduledPredictions";
import { readVendorDocument, type VendorOptions } from "../vendorDocument";
import { readBearing, readRows } from "../vendorRows";

type Feed = Extract<RealtimeFeedConfig, { kind: "etaspot" }>;
type BoardFeed = Extract<RealtimeFeedConfig, { kind: "etaspot_boards" }>;
export interface EtaSpotOptions extends VendorOptions {
  readonly agencyId: string;
  readonly getScheduledStopTimes?: ScheduledStopLookup;
  readonly getSourceAgencyScope?: SourceAgencyScopeLookup;
  readonly getTripsByBlockStart?: BlockTripLookup;
}

const MINUTE_MS = 60_000;
const DAY_MINUTES = 1440;
/** The service keeps estimating for a bus that stopped reporting, from its last known place. */
const MAX_FIX_AGE_MS = 8 * MINUTE_MS;
/** A row whose clock and countdown disagree by more than this was computed long before it was sent. */
const MAX_ROW_LAG_MINUTES = 5;
/** Published times at most stops are interpolated, by the operator or here, so they differ a little. */
const MAX_JOIN_OFFSET_MS = 15 * MINUTE_MS;
/** A longer layover than this leaves the bus's next trip unnamed. */
const MAX_LAYOVER_MS = 60 * MINUTE_MS;
/** An export and a board that name one bus at one stop further apart than this mean two visits. */
const MAX_SAME_VISIT_MS = 10 * MINUTE_MS;
/** A longer list than this costs less as the unfiltered board, and keeps the address short. */
const MAX_REQUESTED_STOPS = 250;
/** Stop and route identities change with a schedule import, not between polls. */
const IDENTITY_INTERVAL_SECONDS = 3600;

const identity = Schema.Union([Schema.String, Schema.Number]);
const decodeCall = Schema.decodeUnknownSync(
  Schema.Struct({
    stopID: identity,
    routeID: identity,
    equipmentID: Schema.String,
    scheduleNumber: Schema.NullOr(Schema.String),
    minutes: Schema.Number,
    time: Schema.String,
    schedule: Schema.String,
    blockID: Schema.optional(Schema.Unknown),
  }),
);
type Call = ReturnType<typeof decodeCall>;
const decodeBus = Schema.decodeUnknownSync(
  Schema.Struct({
    equipmentID: Schema.String,
    routeID: identity,
    scheduleNumber: Schema.NullOr(Schema.String),
    inService: Schema.Number,
    receiveTime: Schema.Number,
    lat: Schema.Number.check(Schema.isBetween({ minimum: -90, maximum: 90 })),
    lng: Schema.Number.check(Schema.isBetween({ minimum: -180, maximum: 180 })),
    h: Schema.optional(Schema.Unknown),
    nextStopID: Schema.optional(Schema.Unknown),
  }),
);
type Bus = ReturnType<typeof decodeBus>;
const decodeStop = Schema.decodeUnknownSync(Schema.Struct({ id: identity, extID: identity }));
const decodeRoute = Schema.decodeUnknownSync(Schema.Struct({ id: identity, abbr: Schema.String }));

/** Every answer is an object holding one list under the operation's name; a refusal lacks it. */
async function readList(
  feed: Feed | BoardFeed,
  options: EtaSpotOptions,
  service: string,
  interval = feed.pollIntervalSeconds ?? 30,
  stopNumbers: readonly string[] = [],
) {
  const url = new URL(feed.url);
  url.searchParams.set("service", service);
  if (stopNumbers.length > 0) url.searchParams.set("stopIDs", stopNumbers.join(","));
  let observedAt = Number.NaN;
  const body = await readVendorDocument(options, url.href, {
    interval,
    auth: feed.auth,
    observeResponse: (response) => {
      observedAt = Date.parse(response.headers.get("Date") ?? "");
    },
  });
  const list = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(body);
  return {
    rows: Schema.decodeUnknownSync(Schema.Array(Schema.Unknown))(list[service]),
    observedAt: Number.isFinite(observedAt) ? observedAt : (options.now ?? Date.now)(),
  };
}

async function readBuses(feed: Feed | BoardFeed, options: EtaSpotOptions) {
  return readRows((await readList(feed, options, "get_vehicles")).rows, decodeBus);
}
const isTracked = (bus: Bus, now: number) =>
  bus.inService === 1 && Math.abs(now - bus.receiveTime) <= MAX_FIX_AGE_MS;

function clockMinutes(value: string): number {
  const match = /^(\d{1,2}):(\d{2})\s*([AP]M)$/u.exec(value);
  if (!match) throw new Error("Invalid ETA SPOT time");
  return (Number(match[1]) % 12) * 60 + Number(match[2]) + (match[3] === "PM" ? 720 : 0);
}
/**
 * Rows state a local clock without a date; the countdown beside it says which day is meant.
 * Undefined when the two disagree, as they do for an estimate made long before it was sent.
 */
function callTimes(call: Call, observedAt: number, observedMinute: number) {
  const shown = clockMinutes(call.time);
  const ahead = shown - observedMinute;
  const minutes = ahead + DAY_MINUTES * Math.round((call.minutes - ahead) / DAY_MINUTES);
  if (Math.abs(minutes - call.minutes) > MAX_ROW_LAG_MINUTES) return undefined;
  const early = clockMinutes(call.schedule) - shown;
  const predicted = Math.floor(observedAt / MINUTE_MS + minutes) * MINUTE_MS;
  return {
    predicted,
    scheduled: predicted + (early - DAY_MINUTES * Math.round(early / DAY_MINUTES)) * MINUTE_MS,
  };
}

/**
 * Buses are listed against their later runs too. Until one starts, its times only repeat the
 * timetable unless a delay carries over, and the vendor's own GTFS-Realtime export omits it.
 */
function isLive(call: Call, bus: Bus | undefined, now: number): boolean {
  if (call.equipmentID === "-" || (bus && !isTracked(bus, now))) return false;
  const isCurrentRun =
    bus?.scheduleNumber === call.scheduleNumber && String(bus.routeID) === String(call.routeID);
  return isCurrentRun || call.time !== call.schedule;
}

/**
 * Whether a bus due to run a later trip is close enough to it to be worth proving. On the boards
 * alone the trip's own stops say nothing more than the timetable, so only its start is.
 */
const mayStartSoon = (call: Call, bus: Bus | undefined, predicted: number, now: number) =>
  bus !== undefined &&
  isTracked(bus, now) &&
  blockOf(call) !== undefined &&
  predicted - now <= MAX_LAYOVER_MS;

interface PublishedCall {
  readonly trip: ScheduledTrip;
  readonly sequence: number;
  readonly time: number;
  readonly isFirst: boolean;
  readonly isLast: boolean;
}
const callKey = (routeId: string, stopId: string) => JSON.stringify([routeId, stopId]);
/** The trips' calls by route and stop, with untimed ones spread evenly between timepoints. */
function indexCalls(trips: readonly ScheduledTrip[], wanted: ReadonlySet<string>) {
  const index = new Map<string, PublishedCall[]>();
  for (const trip of trips) {
    const { routeId, startsAt, calls } = trip;
    const times = calls.map((call) => call.departure ?? call.arrival);
    let before = -1;
    calls.forEach((call, i) => {
      if (times[i] !== null) before = i;
      const listed = wanted.has(callKey(routeId, call.stopId));
      const after = listed ? times.findIndex((time, j) => j >= i && time !== null) : -1;
      if (before < 0 || after < 0) return;
      const [from, to] = [times[before]!, times[after]!];
      const share = after === before ? 0 : (i - before) / (after - before);
      const key = callKey(routeId, call.stopId);
      const published = {
        trip,
        sequence: call.sequence,
        time: startsAt + (from + (to - from) * share) * 1000,
        isFirst: i === 0,
        isLast: i === calls.length - 1,
      };
      const known = index.get(key);
      if (known) known.push(published);
      else index.set(key, [published]);
    });
  }
  return index;
}
/** One run can cover an outbound and a return trip, so where they meet the departure wins a tie. */
function nearestCall(calls: readonly PublishedCall[], scheduled: number) {
  const offset = (call: PublishedCall) =>
    Math.abs(call.time - scheduled) + (call.isLast ? MINUTE_MS : 0);
  let nearest: PublishedCall | undefined;
  // A trip the calendar removed that day explains a row only when no running one does.
  for (const isRemoved of [undefined, true] as const) {
    for (const call of calls)
      if (
        call.trip.isRemoved === isRemoved &&
        offset(call) <= (nearest ? offset(nearest) : MAX_JOIN_OFFSET_MS)
      )
        nearest = call;
    if (nearest) break;
  }
  return nearest;
}

/** The vendor sends `0` for a bus without a block. */
const blockOf = ({ blockID }: Call) => (blockID && blockID !== "0" ? String(blockID) : undefined);
interface EndingRun {
  readonly blockId: string;
  readonly end: PublishedCall;
}
const endingRunKey = ({ blockId, end }: EndingRun) =>
  JSON.stringify([blockId, end.trip.tripId, end.trip.startsAt]);
/** Asks which trip the block starts at this one's first departure. */
function startRequest(trip: ScheduledTrip, blockId: string): BlockTripRequest | undefined {
  const departure = trip.calls[0]?.departure;
  if (typeof departure !== "number") return undefined;
  return {
    routeId: trip.routeId,
    blockId,
    serviceDate: trip.serviceDate,
    startSeconds: trip.baseSeconds + departure,
    ...(trip.isRemoved ? { ignoreCalendarRemovals: true } : {}),
  };
}
/**
 * The trip each ending bus runs next, by `endingRunKey`, where the static block proves it, and
 * whether the block proves that a bus starts a trip.
 */
async function readBlockTrips(
  ending: readonly EndingRun[],
  starting: readonly BlockTripRequest[],
  trips: readonly ScheduledTrip[],
  options: EtaSpotOptions,
) {
  const next = new Map<string, ScheduledTrip>();
  const candidates = ending.map((run) => {
    const { blockId, end } = run;
    const later = trips.flatMap((trip) => {
      const request = startRequest(trip, blockId);
      if (!request || trip.serviceDate !== end.trip.serviceDate) return [];
      if (trip.startsAt + (request.startSeconds - trip.baseSeconds) * 1000 < end.time) return [];
      return [{ trip, request }];
    });
    return { run, later: later.sort((a, b) => a.request.startSeconds - b.request.startSeconds) };
  });
  const requests = [
    ...starting,
    ...candidates.flatMap(({ later }) => later.map(({ request }) => request)),
  ];
  const starts = (trip: ScheduledTrip, request: BlockTripRequest) =>
    blocks.get(blockTripKey(request))?.tripId === trip.tripId;
  let blocks: ReadonlyMap<string, BlockTrip> = new Map();
  if (requests.length === 0) return { next, starts };
  blocks = await Effect.runPromise(
    options.getTripsByBlockStart?.(requests) ??
      Effect.succeed(new Map<string, BlockTrip>() as ReadonlyMap<string, BlockTrip>),
  ).catch((cause: unknown) => {
    logger.warn(`${options.agencyId} next trips could not be read from static blocks`, {
      agencyId: options.agencyId,
      cause: String(cause),
    });
    return new Map<string, BlockTrip>();
  });
  for (const { run, later } of candidates) {
    const found = later.find(({ trip, request }) => starts(trip, request));
    if (found) next.set(endingRunKey(run), found.trip);
  }
  return { next, starts };
}

/** The static stop behind each vendor stop number, for a tenant that keeps its own numbering. */
async function readStopIds(feed: Feed | BoardFeed, options: EtaSpotOptions) {
  const stopIds = new Map<string, string>();
  const { stopIdAliases } = feed;
  if (stopIdAliases) {
    const [{ rows }, aliases] = await Promise.all([
      readList(feed, options, "get_stops", IDENTITY_INTERVAL_SECONDS),
      stopIdAliases === "static-id"
        ? undefined
        : Effect.runPromise(readStopAliases({ ...options, stopIdAliases })),
    ]);
    for (const stop of readRows(rows, decodeStop).items) {
      const stopId = aliases ? aliases.get(String(stop.extID)) : String(stop.extID);
      if (stopId) stopIds.set(String(stop.id), stopId);
    }
  }
  for (const [id, stopId] of Object.entries(feed.stopIdOverrides ?? {})) stopIds.set(id, stopId);
  // A vendor number that names no static stop must not pass for one that happens to match.
  const stopIdOf = (id: string) => stopIds.get(id) ?? (stopIdAliases ? `etaspot:${id}` : id);
  /** The vendor's numbers for the static stops, sorted so equal sets share one request. */
  const numbersOf = (wanted: ReadonlySet<string>) =>
    [
      ...new Set([
        ...[...stopIds].flatMap(([id, stopId]) => (wanted.has(stopId) ? [id] : [])),
        ...(stopIdAliases ? [] : [...wanted].filter((id) => stopIdOf(id) === id)),
      ]),
    ].sort();
  return { stopIdOf, numbersOf };
}

/**
 * The static route behind each vendor route number. The service lists only the routes running this
 * season, so a number the manifest couldn't learn is looked up by its public abbreviation.
 */
async function readRouteIds(
  feed: Feed | BoardFeed,
  options: EtaSpotOptions,
  numbers: readonly (string | number)[],
  canRequest = true,
): Promise<(id: string | number) => string | undefined> {
  const named = new Map<string, string>();
  const { routeAbbreviations } = feed;
  if (canRequest && routeAbbreviations && numbers.some((id) => !feed.routeMap[String(id)]))
    try {
      const { rows } = await readList(feed, options, "get_routes", IDENTITY_INTERVAL_SECONDS);
      for (const { id, abbr } of readRows(rows, decodeRoute).items) {
        const routeId = routeAbbreviations[abbr.trim()];
        if (routeId) named.set(String(id), routeId);
      }
    } catch {
      // Routes stay unknown, which callers report as a partial read.
    }
  return (id) => feed.routeMap[String(id)] ?? named.get(String(id));
}

const isSameCall = (listed: ArrivalPrediction, call: PublishedCall) =>
  staticTripIdOf(listed) === call.trip.tripId && listed.stopSequence === call.sequence;
/** The export's coming calls, by bus and by trip. A call already made covers no later one. */
function indexListed(calls: readonly ArrivalPrediction[], now: number) {
  const coming = calls.filter((call) => call.predictedTime > now);
  const trips = new Set(
    coming.map((call) => callKey(staticTripIdOf(call) ?? call.tripId, call.stopId ?? "")),
  );
  return {
    departs: (tripId: string, stopId: string) => trips.has(callKey(tripId, stopId)),
    visitOf(vehicleId: string, stopId: string, time: number) {
      const apart = (call: ArrivalPrediction) => Math.abs(call.predictedTime - time);
      return coming
        .filter((call) => call.vehicleId === vehicleId && call.stopId === stopId)
        .filter((call) => apart(call) <= MAX_SAME_VISIT_MS)
        .sort((a, b) => apart(a) - apart(b))[0];
    },
  };
}

export function fetchEtaSpotArrivals(
  feed: Feed,
  options: EtaSpotOptions & RealtimeFetchOptions,
): Promise<{ arrivals: ArrivalPrediction[]; partial: boolean }> {
  return readArrivals(feed, options);
}

interface BoardRead {
  /** Every stop the request names, so cards that ask for the same ones share it. */
  readonly requestStopIds: ReadonlySet<string>;
  /** Every current trip-update call at the wanted stops. */
  readonly listed: readonly ArrivalPrediction[];
}

/**
 * Departures the rider boards add to the vendor's GTFS-Realtime export, which lists only the trip
 * each bus is running now. A bus due at a hub is exported as an arrival that ends there, so its
 * next departure is on the boards alone. An exported departure always stands.
 */
export function fetchEtaSpotBoardCalls(
  feed: BoardFeed,
  options: EtaSpotOptions & RealtimeFetchOptions & BoardRead,
): Promise<{ arrivals: ArrivalPrediction[]; partial: boolean }> {
  return readArrivals(feed, options, options);
}

async function readArrivals(
  feed: Feed | BoardFeed,
  options: EtaSpotOptions & RealtimeFetchOptions,
  beside?: BoardRead,
): Promise<{ arrivals: ArrivalPrediction[]; partial: boolean }> {
  const budget = options.maxSubrequests ?? Infinity;
  const required = feed.stopIdAliases ? 3 : 2;
  if (budget < required) return { arrivals: [], partial: true };
  const stops = readStopIds(feed, options);
  const readBoard = async () => {
    if (!beside) return readList(feed, options, "get_stop_etas");
    const numbers = (await stops).numbersOf(beside.requestStopIds);
    if (numbers.length === 0) return { rows: [], observedAt: (options.now ?? Date.now)() };
    const requested = numbers.length > MAX_REQUESTED_STOPS ? [] : numbers;
    return readList(feed, options, "get_stop_etas", undefined, requested);
  };
  const [board, { stopIdOf }, fleet] = await Promise.all([
    readBoard(),
    stops,
    // Without the bus list, only estimates that differ from the timetable are known to be live.
    readBuses(feed, options).catch(() => ({ items: [] as Bus[], partial: true })),
  ]);
  const now = (options.now ?? Date.now)();
  const buses = new Map(fleet.items.map((bus) => [bus.equipmentID, bus]));
  const clock = new Intl.DateTimeFormat("en-US", {
    timeZone: feed.timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  }).format(board.observedAt);
  const observedMinute = clockMinutes(clock.replace(/\s/gu, " "));
  const listed = board.rows.flatMap((stop) => {
    const enRoute = (stop as { enRoute?: unknown } | null)?.enRoute;
    return Array.isArray(enRoute) ? (enRoute as unknown[]) : [stop];
  });
  let hasStale = false;
  const { items, partial: hasUnreadable } = readRows(listed, (row) => {
    const call = decodeCall(row);
    const times = callTimes(call, board.observedAt, observedMinute);
    if (times) return { call, ...times };
    // Beside the export one bus's old estimates cost nothing, but a whole board of them is stuck.
    if (!beside) throw new Error("Stale ETA SPOT estimate");
    hasStale = true;
    return undefined;
  });
  const maxOffset = (feed.maxScheduleOffsetMinutes ?? Infinity) * MINUTE_MS;
  const running = items.flatMap((item) => {
    if (Math.abs(item.predicted - item.scheduled) > maxOffset) return [];
    const bus = buses.get(item.call.equipmentID);
    if (isLive(item.call, bus, now)) return [{ ...item, needsProof: false }];
    // The export carries the bus's current run, so its next start is all that is missing.
    const isStart = beside && mayStartSoon(item.call, bus, item.predicted, now);
    return isStart ? [{ ...item, needsProof: true }] : [];
  });
  const routeIdOf = await readRouteIds(
    feed,
    options,
    running.map(({ call }) => call.routeID),
    budget > required,
  );
  let hasUnknownRoute = false;
  const live = running.flatMap(({ call, predicted, scheduled, needsProof }) => {
    const routeId = routeIdOf(call.routeID);
    if (!routeId) {
      hasUnknownRoute = true;
      return [];
    }
    const stopId = stopIdOf(String(call.stopID));
    const stops = options.stopIdsByRoute?.get(routeId) ?? options.stopIds;
    if (
      (options.routeIds?.size && !options.routeIds.has(routeId)) ||
      (stops?.size && !stops.has(stopId))
    )
      return [];
    return [{ call, predicted, scheduled, needsProof, routeId, stopId }];
  });
  const isStuck = hasStale && items.length === 0;
  const partial = fleet.partial || hasUnreadable || hasUnknownRoute || isStuck;
  if (live.length === 0) return { arrivals: [], partial };
  const times = live.map(({ scheduled }) => scheduled);
  const hasBlocks = live.some(({ call }) => blockOf(call));
  const trips = await Effect.runPromise(
    options.getScheduledStopTimes?.tripsBetween?.(
      // A bus can go on to another route.
      [
        ...new Set([
          ...live.map(({ routeId }) => routeId),
          ...(hasBlocks ? Object.values(feed.routeMap) : []),
        ]),
      ],
      Math.min(...times) - MAX_JOIN_OFFSET_MS,
      Math.max(...times) + (hasBlocks ? MAX_LAYOVER_MS : MAX_JOIN_OFFSET_MS),
      feed.ignoreCalendarRemovals,
    ) ?? Effect.fail(new Error("Static schedule resolver unavailable")),
  ).catch((cause: unknown) => {
    // Departures stay listed without a destination rather than failing with the timetable.
    logger.warn(`${options.agencyId} live runs could not be joined to the timetable`, {
      agencyId: options.agencyId,
      cause: String(cause),
    });
    return [];
  });
  const published = indexCalls(
    trips,
    new Set(live.map(({ routeId, stopId }) => callKey(routeId, stopId))),
  );
  const exported = indexListed(beside?.listed ?? [], now);
  const joined = live.flatMap((row) => {
    const calls = published.get(callKey(row.routeId, row.stopId)) ?? [];
    // The export names the trip a bus is on, which a row can only guess from its time.
    // A start is not that trip, even while the export still shows the bus arriving here.
    const visit = row.needsProof
      ? undefined
      : exported.visitOf(row.call.equipmentID, row.stopId, row.predicted);
    const visited = visit && calls.filter((call) => isSameCall(visit, call));
    const match = nearestCall(visited?.length ? visited : calls, row.scheduled);
    if (visit && !(visited?.length && match?.isLast)) return [];
    if (match && !match.isLast && exported.departs(match.trip.tripId, row.stopId)) return [];
    const blockId = blockOf(row.call);
    const start = row.needsProof && match?.isFirst && blockId && startRequest(match.trip, blockId);
    if (row.needsProof && !start) return [];
    return [
      {
        ...row,
        match,
        start: start || undefined,
        run: match?.isLast && blockId ? { blockId, end: match } : undefined,
      },
    ];
  });
  const blocks = await readBlockTrips(
    joined.flatMap(({ run }) => run ?? []),
    joined.flatMap(({ start }) => start ?? []),
    trips,
    options,
  );
  const matched = joined.filter(
    ({ match, start }) => !start || (match && blocks.starts(match.trip, start)),
  );
  // A late bus's next run can have a row of its own.
  const ownRows = new Set(
    matched.flatMap(({ match, stopId }) =>
      match && !match.isLast ? [callKey(match.trip.tripId, stopId)] : [],
    ),
  );
  const arrivals = matched.flatMap((row): ArrivalPrediction[] => {
    const { call, predicted, scheduled, routeId, stopId, match, run } = row;
    const next = run && blocks.next.get(endingRunKey(run));
    const start = next?.calls[0];
    const departs = next && start?.stopId === stopId ? next : undefined;
    if (departs && start) {
      const departure = departs.startsAt + (start.departure ?? 0) * 1000;
      const leaves = Math.max(predicted, departure);
      if (
        ownRows.has(callKey(departs.tripId, stopId)) ||
        exported.departs(departs.tripId, stopId) ||
        (options.routeIds?.size && !options.routeIds.has(departs.routeId))
      )
        return [];
      return [
        {
          tripId: `etaspot:${call.equipmentID}:${departs.routeId}:${departs.tripId}`,
          staticTripId: departs.tripId,
          routeId: departs.routeId,
          stopId,
          vehicleId: call.equipmentID,
          directionId: 0,
          directionInferred: true,
          departureConfirmed: true,
          stopSequence: start.sequence,
          predictedTime: leaves <= now ? now + MINUTE_MS / 2 : leaves,
          delaySeconds: (leaves - departure) / 1000,
          scheduleRelationship: "SCHEDULED",
          isRealtime: true,
        },
      ];
    }
    // The bus is known to leave from another stop, whose own row says when.
    if (beside && next && !departs) return [];
    return [
      {
        ...(match?.isLast ? { isOnwardTripUnknown: true } : {}),
        tripId: `etaspot:${call.equipmentID}:${call.routeID}:${call.scheduleNumber}`,
        staticTripId: match?.trip.tripId ?? null,
        routeId,
        stopId,
        vehicleId: call.equipmentID,
        directionId: 0,
        directionInferred: true,
        stopSequence: match?.sequence ?? 0,
        // A whole-minute "0" stays due for the rest of that minute.
        predictedTime: predicted <= now ? now + MINUTE_MS / 2 : predicted,
        delaySeconds: (predicted - scheduled) / 1000,
        scheduleRelationship: "SCHEDULED",
        isRealtime: true,
      },
    ];
  });
  return { arrivals, partial };
}

async function fetchVehicles(
  feed: Feed,
  options: EtaSpotOptions,
  routes: readonly RouteTopology[],
  filter: RealtimeFetchOptions | undefined,
): Promise<{ items: LiveVehiclePosition[]; partial: boolean }> {
  const { items, partial } = await readBuses(feed, options);
  const now = (options.now ?? Date.now)();
  const tracked = items.filter((bus) => isTracked(bus, now));
  const routeIdOf = await readRouteIds(
    feed,
    options,
    tracked.map((bus) => bus.routeID),
    (filter?.maxSubrequests ?? Infinity) > (filter?.vehiclesOnly ? 1 : feed.stopIdAliases ? 3 : 2),
  );
  // Both directions often share a street, where only the next stop tells them apart.
  const stopIdOf =
    !feed.stopIdAliases || (filter?.maxSubrequests ?? Infinity) >= 3
      ? await readStopIds(feed, options).then(
          (stops) => stops.stopIdOf,
          () => undefined,
        )
      : undefined;
  const vehicles = tracked.flatMap((bus): LiveVehiclePosition[] => {
    const routeId = routeIdOf(bus.routeID) ?? "";
    if (routeId && filter?.routeIds?.size && !filter.routeIds.has(routeId)) return [];
    const bearing = readBearing(bus.h);
    const nextStopId = stopIdOf?.(String(bus.nextStopID));
    const serving = routes.filter(
      (route) => route.routeId === routeId && route.stops.some(({ id }) => id === nextStopId),
    );
    return [
      {
        vehicleId: bus.equipmentID,
        routeId,
        directionId: inferVehicleDirectionFromTopology(
          serving.length > 0 ? serving : routes,
          routeId,
          bus.lat,
          bus.lng,
          bearing,
        ),
        latitude: bus.lat,
        longitude: bus.lng,
        bearing,
        timestamp: bus.receiveTime,
      },
    ];
  });
  return { items: vehicles, partial };
}

export function createEtaSpotRealtimeSource(
  options: EtaSpotOptions & { readonly feed: Feed },
): RealtimeSource {
  const { feed } = options;
  return {
    fetchRealtime: (topology, filter) =>
      Effect.tryPromise({
        try: async () => {
          const budget = Math.floor(filter?.maxSubrequests ?? 4);
          if (budget < 1) throw new Error("ETA SPOT request budget exhausted");
          // Both reads share one poll of the bus list, so it is counted once.
          const [positions, predictions] = await Promise.allSettled([
            fetchVehicles(feed, options, topology.routes, filter),
            filter?.vehiclesOnly
              ? { arrivals: [], partial: false }
              : fetchEtaSpotArrivals(feed, { ...options, ...filter, maxSubrequests: budget }),
          ]);
          // Without departures to keep, a lost vehicle list is a failed read, not an empty fleet.
          if (
            positions.status === "rejected" &&
            (filter?.vehiclesOnly || predictions.status === "rejected")
          )
            throw positions.reason;
          return {
            agencyId: options.agencyId,
            updatedAt: (options.now ?? Date.now)(),
            vehicles: positions.status === "fulfilled" ? positions.value.items : [],
            arrivals: predictions.status === "fulfilled" ? predictions.value.arrivals : [],
            partial:
              positions.status === "rejected" ||
              predictions.status === "rejected" ||
              positions.value.partial ||
              predictions.value.partial,
          };
        },
        catch: (cause) =>
          new RealtimeError({
            agencyId: options.agencyId,
            message: "ETA SPOT realtime unavailable",
            cause,
          }),
      }),
  };
}
