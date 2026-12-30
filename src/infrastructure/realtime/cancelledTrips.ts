import * as Data from "effect/Data";
import * as Effect from "effect/Effect";

import type { FeedAccept, FeedAuth } from "~/agencies/types";
import { alertEffectName } from "~/domain/alerts/rules";
import { TIMETABLE_HORIZON_MS } from "~/domain/surface/timetabledTimes";
import { logger } from "~/infrastructure/logging/logger";
import { redactFeedUrl } from "./feedAuth";
import { fetchDecodedFeeds, type FetchDecodedFeedsOptions } from "./fetchDecodedFeeds";
import { decodeGtfsRealtimeFeed, type DecodedFeed } from "./gtfsRealtimeDecoder";
import { ProtobufReader } from "./ProtobufReader";

/** The cancellation alerts feed could not be fetched or decoded. */
export class CancelledTripsFetchError extends Data.TaggedError("CancelledTripsFetchError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

/** Where an agency's GTFS-RT alerts name the trips it has cancelled. */
export interface CancelledTripsSource {
  readonly url: string;
  readonly auth?: FeedAuth | undefined;
  readonly accept?: FeedAccept | undefined;
}

/** The cancellation sources the given trip feeds declare through `cancelledTripsFrom`. */
export function cancelledTripsSources(
  feeds: readonly {
    readonly cancelledTripsFrom?: string | undefined;
    readonly auth?: FeedAuth | undefined;
    readonly accept?: FeedAccept | undefined;
  }[],
): readonly CancelledTripsSource[] {
  return feeds.flatMap((feed) =>
    feed.cancelledTripsFrom
      ? [{ url: feed.cancelledTripsFrom, auth: feed.auth, accept: feed.accept }]
      : [],
  );
}

/**
 * The trips a decoded alerts feed cancels now: every trip named by an alert
 * whose effect is `NO_SERVICE` and which is in force at `now`. An operator whose
 * trip feed keeps predicting a trip its alerts have cancelled is the reason; the
 * standard `schedule_relationship: CANCELED` is handled by the trip decoders.
 */
export function activeCancelledTripIds(feed: DecodedFeed, now: number): ReadonlySet<string> {
  const cancelled = new Set<string>();
  for (const alert of feed.alerts) {
    if (alertEffectName(alert.effect) !== "NO_SERVICE") continue;
    // Only an alert in force now cancels: trip ids repeat across days, so one
    // published for tomorrow must not remove today's predictions.
    if (now < alert.startsAt || (alert.endsAt !== undefined && now >= alert.endsAt)) continue;
    for (const tripId of alert.tripIds ?? []) cancelled.add(tripId);
  }
  return cancelled;
}

/**
 * The trips no timetable row may show as scheduled. The MBTA puts a cancellation in force only when
 * the train was due to leave, though its alert is out hours before, and files some under
 * `REDUCED_SERVICE`. So this also takes those that start within the timetable's horizon.
 */
export function withheldTripIds(feed: DecodedFeed, now: number): ReadonlySet<string> {
  return new Set(
    feed.alerts.flatMap(({ effect, startsAt, endsAt, tripIds }) =>
      ["NO_SERVICE", "REDUCED_SERVICE"].includes(alertEffectName(effect) ?? "") &&
      startsAt <= now + TIMETABLE_HORIZON_MS &&
      (endsAt === undefined || now < endsAt)
        ? (tripIds ?? [])
        : [],
    ),
  );
}

/** Whether a feed entity's alert has an effect that can cancel a trip, and names one. */
function mayCancelTrip(entity: ProtobufReader): boolean {
  let cancels = false;
  let namesTrip = false;
  while (entity.hasMore()) {
    const [field, wire] = entity.readTag() ?? [0, 0];
    if (field !== 5 || wire !== 2) {
      entity.skip(wire);
      continue;
    }
    const alert = entity.readSubReader();
    while (alert.hasMore()) {
      const [alertField, alertWire] = alert.readTag() ?? [0, 0];
      if (alertField === 7 && alertWire === 0) cancels = [1, 2].includes(alert.readVarint());
      else if (alertField === 5 && alertWire === 2) {
        const selector = alert.readSubReader();
        while (selector.hasMore()) {
          const [selectorField, selectorWire] = selector.readTag() ?? [0, 0];
          namesTrip ||= selectorField === 4;
          selector.skip(selectorWire);
        }
      } else alert.skip(alertWire);
    }
  }
  return cancels && namesTrip;
}

/**
 * The feed without the alerts that cancel no trip. Decoding every notice's text took a third of an
 * MBTA station read. Anything unreadable stays, so the decoder still reports it.
 */
function onlyCancellations(bytes: Uint8Array): Uint8Array {
  const reader = new ProtobufReader(bytes);
  const kept: Uint8Array[] = [];
  while (reader.hasMore()) {
    const start = reader.getOffset();
    let keeps = true;
    try {
      const [field, wire] = reader.readTag() ?? [0, 0];
      if (field === 2 && wire === 2) {
        const entity = reader.readSubReader();
        try {
          keeps = mayCancelTrip(entity);
        } catch {
          keeps = true;
        }
      } else reader.skip(wire);
    } catch {
      kept.push(bytes.subarray(start));
      break;
    }
    if (keeps) kept.push(bytes.subarray(start, reader.getOffset()));
  }
  const joined = new Uint8Array(kept.reduce((size, part) => size + part.length, 0));
  let at = 0;
  for (const part of kept) {
    joined.set(part, at);
    at += part.length;
  }
  return joined;
}

/** Predictions with the cancelled trips removed. */
export function dropCancelledTrips<T extends { readonly tripId: string }>(
  predictions: readonly T[],
  cancelled: ReadonlySet<string>,
): readonly T[] {
  return cancelled.size === 0
    ? predictions
    : predictions.filter((prediction) => !cancelled.has(prediction.tripId));
}

export interface CancelledTrips {
  readonly tripIds: ReadonlySet<string>;
  /** As `withheldTripIds` finds them. */
  readonly withheld: ReadonlySet<string>;
  /** A source could not be read, so a trip missing here may still be cancelled. */
  readonly failed: boolean;
}

/**
 * Reads the cancelled trips of every distinct source. This fails open: a source
 * that cannot be read contributes nothing and is logged, so predictions fall
 * back to the trip feed alone and a cancellation feed outage never takes
 * departures down with it.
 */
export function fetchCancelledTripIds(
  sources: readonly CancelledTripsSource[],
  options: FetchDecodedFeedsOptions,
  now: () => number,
): Effect.Effect<CancelledTrips, never> {
  const distinct = [...new Map(sources.map((source) => [source.url, source])).values()];
  if (distinct.length === 0)
    return Effect.succeed({ tripIds: new Set(), withheld: new Set(), failed: false });
  return fetchDecodedFeeds(
    distinct.map((source) => ({
      url: source.url,
      auth: source.auth,
      format: "protobuf" as const,
      accept: source.accept,
      decode: (bytes: Uint8Array) =>
        decodeGtfsRealtimeFeed(onlyCancellations(bytes)).pipe(
          Effect.filterOrFail(
            () => bytes.byteLength > 0,
            () => new Error("Empty GTFS-RT alert feed body"),
          ),
          Effect.tap((feed) =>
            Effect.sync(() => {
              if (feed.droppedEntities !== undefined) {
                logger.warn("cancelled-trip feed skipped malformed entities", {
                  source: redactFeedUrl(source.url),
                  droppedEntities: feed.droppedEntities,
                });
              }
            }),
          ),
          Effect.map((feed) => ({
            tripIds: activeCancelledTripIds(feed, now()),
            withheld: withheldTripIds(feed, now()),
            isWhole: feed.droppedEntities === undefined,
          })),
        ),
      mapError: (cause: unknown) =>
        new CancelledTripsFetchError({
          message: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    })),
    options,
  ).pipe(
    Effect.map(({ usable, firstError }) => {
      if (firstError !== undefined) {
        logger.warn("cancelled-trip alerts unavailable; predictions are not filtered", {
          source: distinct.map((source) => redactFeedUrl(source.url)),
          cause: firstError.message,
        });
      }
      return {
        tripIds: new Set(usable.flatMap(({ tripIds }) => [...tripIds])),
        withheld: new Set(usable.flatMap(({ withheld }) => [...withheld])),
        failed: firstError !== undefined || usable.some(({ isWhole }) => !isWhole),
      };
    }),
  );
}
