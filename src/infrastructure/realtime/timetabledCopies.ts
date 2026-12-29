import { staticTripIdOf } from "~/domain/surface/boarding";
import type { ArrivalPrediction } from "~/domain/surface/types";

/** Calls of one trip at a station this close together are one visit across its kerbs. */
export const SAME_VISIT_MS = 5 * 60_000;
/** A late bus is this far, at most, from the timetable time its next kerb still gives. */
const LATE_COPY_MS = 10 * 60_000;

/** A board without trip IDs numbers its rows, so the same trip has another ID at each stop. */
const namesNoTrip = ({ tripId, rawEntityId }: ArrivalPrediction) =>
  rawEntityId?.startsWith(`${tripId}|`) === true;

/**
 * The timetable times that repeat a trip another of the station's rows lists, so that none is
 * shown both live and as scheduled. A live row is never among them.
 *
 * Where the board names no trip, calls at two stops are paired closest first, each with at most
 * one at the other stop. A second bus close behind therefore stays listed.
 */
export function timetabledCopies(
  rows: readonly ArrivalPrediction[],
): ReadonlySet<ArrivalPrediction> {
  const copies = new Set<ArrivalPrediction>();
  if (!rows.some((row) => row.isTimetabled)) return copies;

  const scheduledTime = (row: ArrivalPrediction) => row.predictedTime - row.delaySeconds * 1000;
  const unnamed = new Map<string, ArrivalPrediction[]>();
  const liveTimes = new Map<string, number[]>();
  for (const row of rows) {
    if (namesNoTrip(row)) {
      const service = JSON.stringify([row.routeId, row.directionId, row.headsign]);
      unnamed.set(service, [...(unnamed.get(service) ?? []), row]);
    } else if (!row.isTimetabled) {
      // A rider board files a row under its own ID and names the timetable trip beside it.
      const tripId = staticTripIdOf(row);
      if (tripId) liveTimes.set(tripId, [...(liveTimes.get(tripId) ?? []), scheduledTime(row)]);
    }
  }
  for (const row of rows) {
    const isListedLive = liveTimes
      .get(row.tripId)
      ?.some((time) => Math.abs(time - scheduledTime(row)) < SAME_VISIT_MS);
    if (row.isTimetabled && isListedLive) copies.add(row);
  }

  for (const calls of unnamed.values()) {
    const pairs = calls
      .flatMap((first, index) => calls.slice(index + 1).map((second) => ({ first, second })))
      .map((pair) => ({
        ...pair,
        gap: Math.abs(pair.first.predictedTime - pair.second.predictedTime),
      }))
      .filter(
        ({ first, second, gap }) =>
          first.stopId !== second.stopId &&
          gap < (first.isTimetabled && second.isTimetabled ? SAME_VISIT_MS : LATE_COPY_MS),
      )
      .sort((a, b) => a.gap - b.gap);
    const pairedStops = new Map(calls.map((call) => [call, new Set<string | undefined>()]));
    for (const { first, second } of pairs) {
      if (copies.has(first) || copies.has(second)) continue;
      const firstStops = pairedStops.get(first)!;
      const secondStops = pairedStops.get(second)!;
      if (firstStops.has(second.stopId) || secondStops.has(first.stopId)) continue;
      firstStops.add(second.stopId);
      secondStops.add(first.stopId);
      const isFirstCopy =
        first.isTimetabled && (!second.isTimetabled || first.predictedTime > second.predictedTime);
      if (isFirstCopy) copies.add(first);
      else if (second.isTimetabled) copies.add(second);
    }
  }
  return copies;
}
