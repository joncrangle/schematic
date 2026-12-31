import * as Effect from "effect/Effect";
import type { FeedAccept, FeedAuth } from "~/agencies/types";
import { routeIdsMatch } from "~/domain/surface/routeIds";
import type { ScheduledStopLookup, ScheduledTrip } from "~/domain/surface/scheduledStopTimes";
import { TIMETABLE_HORIZON_MS } from "~/domain/surface/timetabledTimes";
import type { ArrivalPrediction } from "~/domain/surface/types";
import { logger } from "~/infrastructure/logging/logger";
import { redactFeedUrl } from "./feedAuth";
import { fetchDecodedFeeds, type FetchDecodedFeedsOptions } from "./fetchDecodedFeeds";
import { decodeGtfsRealtimeFeed } from "./gtfsRealtimeDecoder";

/**
 * A train the feed doesn't name may still be running late, so its row outlasts its time. On
 * 2026-12-28 Metra left out trains that were up to 9.8 minutes late at stops they had yet to reach.
 */
export const LATE_MS = 10 * 60_000;

const NUMBERS = String.raw`#?\d+(?:(?:\s*,\s*|\s*&\s*|\s+)(?:and\s+)?#?\d+)*`;
/**
 * A whole sentence opening "SWS #805 will not operate today". The clause must end there, because
 * "will not operate via", "between" or "tomorrow" leaves the train running today. The train's
 * own times may come between: "train #1271, scheduled to depart Hub at 5:35 PM, will not operate".
 */
const CANCELLATION = new RegExp(
  String.raw`(?:^|[.!\n]\s*)(?:[A-Z]+(?:-[A-Z]+)?\s+)?(?:trains?\s+(?:nos?\.?\s+)?|(?=#))(${NUMBERS})` +
    String.raw`(?:\s*,\s*scheduled\s+to\s+[^,.!?\n]{1,120},)?\s+` +
    String.raw`(?:will\s+not\s+(?:operate|run)|(?:is|are|has\s+been|have\s+been)\s+(?:cancell?ed|annulled))` +
    String.raw`(?:\s+today)?(?=\s*(?:[.,;:!]|-\s|$|due\s+to\b))`,
  "giu",
);

const trainKey = (routeId: string, number: string): string =>
  `train\u0000${routeId}\u0000${number}`;

/** The numbers of the trains a notice plainly says will not run. Unclear wording names none. */
export function trainsCancelledBy(text: string): readonly string[] {
  return [...text.matchAll(CANCELLATION)].flatMap(([, numbers]) => numbers!.match(/\d+/gu) ?? []);
}

/**
 * The trains current alerts cancel in their wording, each on the one line its alert names. A
 * failed read is reported, because the timetable would then list a cancelled train as scheduled.
 */
export function cancelledTrainNumbers(
  source: { readonly url: string; readonly auth?: FeedAuth; readonly accept?: FeedAccept },
  options: FetchDecodedFeedsOptions,
): Effect.Effect<{ readonly trains: readonly string[]; readonly failed: boolean }> {
  return fetchDecodedFeeds(
    [
      {
        url: source.url,
        auth: source.auth,
        format: "protobuf" as const,
        accept: source.accept,
        decode: (bytes: Uint8Array) =>
          bytes.byteLength === 0
            ? Effect.fail(new Error("Empty GTFS-RT alert feed body"))
            : decodeGtfsRealtimeFeed(bytes),
        mapError: (cause: unknown) => cause,
      },
    ],
    options,
  ).pipe(
    Effect.map(({ usable, firstError }) => {
      if (firstError !== undefined)
        logger.warn("cancelled-train notices unavailable; timetable rows may list one", {
          source: redactFeedUrl(source.url),
          cause: firstError instanceof Error ? firstError.message : String(firstError),
        });
      return {
        failed: firstError !== undefined,
        trains: usable.flatMap(({ alerts }) =>
          alerts.flatMap(({ title, description, routeIds }) =>
            routeIds?.length === 1
              ? trainsCancelledBy(`${title}\n${description ?? ""}`).map((number) =>
                  trainKey(routeIds[0]!, number),
                )
              : [],
          ),
        ),
      };
    }),
  );
}

type LiveCall = ArrivalPrediction & { readonly stopId: string };

/** How far a bus can run from its trip's own times before the feed must have named another trip. */
const NAMED_LATE_MS = 20 * 60_000;
const NAMED_EARLY_MS = 10 * 60_000;
/** How long before now a trip can have ended and still explain a late bus. */
const ENDED_MS = 60 * 60_000;

const median = (values: readonly number[]) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

/** How far the live calls run behind the trip's own times; undefined where none can be compared. */
function lateness(live: readonly LiveCall[], trip: ScheduledTrip): number | undefined {
  const gaps = live.flatMap((row) => {
    const call = trip.calls.find(
      ({ sequence, stopId }) => sequence === row.stopSequence && stopId === row.stopId,
    );
    const seconds = call?.departure ?? call?.arrival;
    return seconds == null ? [] : [row.predictedTime - (trip.startsAt + seconds * 1000)];
  });
  return gaps.length > 0 ? median(gaps) : undefined;
}

/**
 * Tests for timetabled calls that a bus under another trip's name could be running. On 2026-12-30
 * Passio's feeds named a 6:30 trip for a bus on the 12:30, so the 12:30 looked untracked.
 *
 * A live trip far from its own times is running some trip of its line that sets out before its last
 * live call, so none of those is listed. Nor is a call near any live one at its stop.
 */
function misnamedTripTest(
  live: readonly LiveCall[],
  trips: readonly ScheduledTrip[],
): (call: { tripId: string; routeId: string; stopId: string; time: number }) => boolean {
  const byTrip = new Map<string, LiveCall[]>();
  const byStop = new Map<string, LiveCall[]>();
  for (const row of live) {
    const trip = byTrip.get(row.tripId);
    if (trip) trip.push(row);
    else byTrip.set(row.tripId, [row]);
    const stop = byStop.get(row.stopId);
    if (stop) stop.push(row);
    else byStop.set(row.stopId, [row]);
  }
  const starts = new Map<ScheduledTrip, number>();
  for (const trip of trips) {
    const seconds = trip.calls[0]?.departure ?? trip.calls[0]?.arrival;
    if (seconds != null) starts.set(trip, trip.startsAt + seconds * 1000);
  }
  const held = new Set<string>();
  for (const [tripId, rows] of byTrip) {
    const isOnItsTrip = trips.some((trip) => {
      if (trip.tripId !== tripId) return false;
      const late = lateness(rows, trip);
      return late !== undefined && late >= -NAMED_EARLY_MS && late <= NAMED_LATE_MS;
    });
    if (isOnItsTrip) continue;
    held.add(tripId);
    const end = Math.max(...rows.map(({ predictedTime }) => predictedTime));
    for (const trip of trips)
      if (
        routeIdsMatch(trip.routeId, rows[0]!.routeId) &&
        (starts.get(trip) ?? -Infinity) <= end + NAMED_EARLY_MS
      )
        held.add(trip.tripId);
  }
  return (call) =>
    held.has(call.tripId) ||
    byStop
      .get(call.stopId)
      ?.some(
        (row) =>
          routeIdsMatch(row.routeId, call.routeId) &&
          Math.abs(row.predictedTime - call.time) <= NAMED_LATE_MS,
      ) === true;
}

/**
 * The timetabled calls of trips the feed doesn't name, for a feed that lists a trip only once it
 * is about to run. They are never live. A trip the feed lists or cancels is left to it.
 */
export function untrackedTripCalls(input: {
  /** Trips the feed names itself, cancelled ones included. */
  readonly named: ReadonlySet<string>;
  /** Where a named trip's update stops short, the last stop sequence it lists. */
  readonly listedThrough?: ReadonlyMap<string, number>;
  /** Trips and trains that will not run. */
  readonly withdrawn: ReadonlySet<string> | undefined;
  readonly tripNumberPattern: string | undefined;
  readonly callsAt: NonNullable<ScheduledStopLookup["callsAt"]>;
  /** The feed's live calls and the lines' trips, where it can name the wrong trip. */
  readonly misnamed?: {
    readonly live: readonly LiveCall[];
    readonly tripsBetween: NonNullable<ScheduledStopLookup["tripsBetween"]>;
  };
  readonly routeIds: readonly string[];
  readonly stopIds: ReadonlySet<string>;
  readonly now: number;
  /** How long a row outlasts its time. */
  readonly lateMs?: number;
}): Effect.Effect<readonly (ArrivalPrediction & { readonly stopId: string })[], unknown> {
  const { named, listedThrough, withdrawn, callsAt, routeIds, stopIds, now } = input;
  const { lateMs = LATE_MS } = input;
  const numberPattern = input.tripNumberPattern && new RegExp(input.tripNumberPattern, "u");
  const isWithdrawn = (tripId: string, routeId: string) => {
    if (withdrawn?.has(tripId)) return true;
    const number = numberPattern && numberPattern.exec(tripId)?.[1];
    return !!number && withdrawn?.has(trainKey(routeId, number)) === true;
  };
  const horizon = now + TIMETABLE_HORIZON_MS;
  const couldBeLive = input.misnamed
    ? input.misnamed.tripsBetween(routeIds, now - ENDED_MS, horizon + NAMED_EARLY_MS).pipe(
        Effect.map((trips) =>
          misnamedTripTest(
            input.misnamed!.live.filter(({ predictedTime }) => predictedTime <= horizon),
            trips,
          ),
        ),
      )
    : Effect.succeed(undefined);
  return Effect.all([callsAt(routeIds, stopIds), couldBeLive]).pipe(
    Effect.map(([calls, isMisnamed]) =>
      calls.flatMap(({ tripId, routeId, stopId, stopSequence, time, boardable }) =>
        boardable &&
        time > now - lateMs &&
        time <= horizon &&
        (!named.has(tripId) || stopSequence > (listedThrough?.get(tripId) ?? Infinity)) &&
        !isWithdrawn(tripId, routeId) &&
        !withdrawn?.has(`${tripId}\u0000${stopId}`) &&
        !isMisnamed?.({ tripId, routeId, stopId, time })
          ? [
              {
                tripId,
                routeId,
                stopId,
                stopSequence,
                // The trip's own static direction and destination replace this when known.
                directionId: 0,
                directionInferred: true,
                predictedTime: time,
                delaySeconds: 0,
                scheduleRelationship: "SCHEDULED" as const,
                isRealtime: false,
                isTimetabled: true,
                departureConfirmed: true,
                departureHold: { graceMs: lateMs },
              },
            ]
          : [],
      ),
    ),
  );
}
