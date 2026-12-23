import type { AlertInterpretationConfig } from "~/agencies/types";
import { routeIdsMatch } from "./routeIds";
import type { ArrivalPrediction } from "./types";

/** A trip still calling before this hour set out on the day before. */
const SERVICE_DAY_START_MS = 3 * 60 * 60_000;

/**
 * Tests for timetable calls on a day the operator says it is closed, which vendors go on listing.
 * A call with live evidence always stays. Undefined when the agency states no closures.
 */
export function closedDayCallTest(
  closures: AlertInterpretationConfig["statedClosures"],
  timeZone: string,
  routeLineMap: Readonly<Record<string, string>> = {},
): ((call: ArrivalPrediction) => boolean) | undefined {
  if (!closures?.length) return undefined;
  // Canadian dates are written as the manifest writes them, YYYY-MM-DD.
  const days = new Intl.DateTimeFormat("en-CA", { timeZone, dateStyle: "short" });
  return (call) => {
    if (call.isRealtime) return false;
    const date = days.format(call.predictedTime - SERVICE_DAY_START_MS);
    return closures.some(
      (closure) =>
        closure.date === date &&
        (!closure.routeIds ||
          closure.routeIds.some(
            (id) =>
              routeIdsMatch(id, call.routeId) || routeIdsMatch(id, routeLineMap[call.routeId]),
          )),
    );
  };
}
