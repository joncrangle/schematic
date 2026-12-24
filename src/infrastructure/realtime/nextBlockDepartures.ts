import * as Effect from "effect/Effect";
import type { BlockRunLookup } from "~/domain/surface/boarding";
import type { ArrivalPrediction } from "~/domain/surface/types";
import { serviceDaySeconds } from "./loneCallJoin";

/** How far ahead a tracked vehicle's coming trips are listed. */
const HORIZON_SECONDS = 60 * 60;
/** Short shuttle runs can put two departures inside the horizon. */
const TRIPS_AHEAD = 2;

/**
 * The timetabled departures of the trips a running vehicle's block works after its current one,
 * for a feed that lists none until the current one ends. They are never live: the vehicle is
 * still on another trip. A trip the feed lists or cancels is left to it.
 */
export function nextBlockDepartures(input: {
  /** The trip each vehicle is running now, with its static route. */
  readonly running: ReadonlyMap<string, string>;
  /** Trips the feed names itself, cancelled ones included. */
  readonly listed: ReadonlySet<string>;
  readonly lookup: BlockRunLookup;
  readonly timeZone: string;
  readonly stopIds: ReadonlySet<string>;
  readonly now: number;
}): Effect.Effect<readonly ArrivalPrediction[], unknown> {
  const { listed, lookup, timeZone, stopIds, now } = input;
  const secondsNow = serviceDaySeconds(now, timeZone);
  return Effect.gen(function* () {
    const departures = new Map<string, ArrivalPrediction>();
    let current = input.running;
    for (let ahead = 0; ahead < TRIPS_AHEAD && current.size > 0; ahead++) {
      const pairs = yield* lookup(current);
      const following = new Map<string, string>();
      for (const { next } of pairs.values()) {
        if (!next) continue;
        const wait = next.startSeconds - secondsNow(next.startSeconds);
        if (wait > HORIZON_SECONDS) continue;
        following.set(next.tripId, next.routeId);
        if (wait <= 0 || listed.has(next.tripId) || !stopIds.has(next.firstStopId)) continue;
        departures.set(next.tripId, {
          tripId: next.tripId,
          routeId: next.routeId,
          directionId: next.directionId,
          stopId: next.firstStopId,
          stopSequence: 0,
          predictedTime: now + wait * 1000,
          delaySeconds: 0,
          scheduleRelationship: "SCHEDULED",
          isRealtime: false,
          isTimetabled: true,
          departureConfirmed: true,
        });
      }
      current = following;
    }
    return [...departures.values()];
  });
}
