import * as Effect from "effect/Effect";
import type { BlockRun, BlockRunLookup, BlockRunPair, TripRoute } from "~/domain/surface/boarding";
import { walkFeedMessage } from "./feedMessageWalk";
import { decodeTripDescriptor } from "./gtfsTripDescriptor";
import type { ProtobufReader } from "./ProtobufReader";
import { readLiveStopUpdate } from "./scheduledPredictions";
import { parseWallClock } from "./wallClock";

const DAY_MS = 86_400_000;
/** Feeds round times, so a departure can read this much before its timetable. */
const MAX_EARLY_SECONDS = 120;
/** Past this, a loop's lone call at its shared first and last stop is its arrival. */
const MAX_OWN_START_LATE_SECONDS = 600;

interface LoneCall {
  readonly tripId: string;
  readonly routeId?: string;
  readonly stopId: string;
  readonly time: number;
}

/** Trips holding exactly one call, found by counting calls so the rest are never decoded. */
function readLoneCalls(bytes: Uint8Array, stopIds: ReadonlySet<string> | undefined): LoneCall[] {
  const calls: LoneCall[] = [];
  const readUpdate = (update: ProtobufReader): LoneCall | undefined => {
    let trip: ProtobufReader | undefined;
    let call: ProtobufReader | undefined;
    while (update.hasMore()) {
      const tag = update.readTag();
      if (!tag) break;
      if (tag[0] === 1 && tag[1] === 2) trip = update.readSubReader();
      else if (tag[0] === 2 && tag[1] === 2) {
        if (call) return undefined;
        call = update.readSubReader();
      } else update.skip(tag[1]);
    }
    if (!trip || !call) return undefined;
    const { stopId, departure, arrival } = readLiveStopUpdate(call, {});
    if (!stopId || (stopIds && !stopIds.has(stopId))) return undefined;
    const { tripId, routeId, canceled, deleted } = decodeTripDescriptor(trip);
    const time = departure?.predictedTime ?? arrival?.predictedTime;
    return tripId && time !== undefined && !canceled && !deleted
      ? { tripId, routeId, stopId, time }
      : undefined;
  };
  walkFeedMessage(bytes, {
    onEntity(entity) {
      while (entity.hasMore()) {
        const tag = entity.readTag();
        if (!tag) break;
        if (tag[0] !== 3 || tag[1] !== 2) {
          entity.skip(tag[1]);
          continue;
        }
        const call = readUpdate(entity.readSubReader());
        if (call) calls.push(call);
      }
    },
  });
  return calls;
}

/** Reads a time as GTFS seconds, counted from whichever service day puts it nearest a reference. */
export function serviceDaySeconds(time: number, timeZone: string): (reference: number) => number {
  const localDay = new Intl.DateTimeFormat("en-CA", { timeZone });
  // A trip past midnight still belongs to the service day before.
  const [today, yesterday] = [0, DAY_MS].map((back) => {
    // GTFS counts from twelve hours before noon, which is not midnight when clocks change.
    const noon = parseWallClock(`${localDay.format(time - back)} 12:00:00`, timeZone);
    return (time - noon + DAY_MS / 2) / 1000;
  });
  return (reference) =>
    Math.abs(today! - reference) <= Math.abs(yesterday! - reference) ? today! : yesterday!;
}

/** The trip that leaves from the call's stop around its time, or none when the call is an arrival. */
function departingRun(
  call: LoneCall,
  { own, lastStopId, next }: BlockRunPair,
  timeZone: string,
): BlockRun | undefined {
  // Away from the trip's own last stop, the vehicle can only be waiting to start its next one.
  if (next?.firstStopId === call.stopId && call.stopId !== lastStopId) return next;
  const seconds = serviceDaySeconds(call.time, timeZone)(own.startSeconds);
  const leaves = (run: BlockRun) =>
    run.firstStopId === call.stopId && seconds >= run.startSeconds - MAX_EARLY_SECONDS;
  if (next && leaves(next)) return next;
  return leaves(own) && seconds <= own.startSeconds + MAX_OWN_START_LATE_SECONDS ? own : undefined;
}

/** Names each lone call by the trip its vehicle's block starts there. */
export function joinLoneCalls(
  bytes: Uint8Array,
  timeZone: string,
  tripRoutes: ReadonlyMap<string, TripRoute> | undefined,
  lookup: BlockRunLookup,
  stopIds?: ReadonlySet<string>,
) {
  return Effect.gen(function* () {
    const calls = (yield* Effect.try(() => readLoneCalls(bytes, stopIds))).flatMap((call) => {
      const routeId = tripRoutes?.get(call.tripId)?.routeId ?? call.routeId;
      return routeId ? [{ ...call, routeId }] : [];
    });
    const staticTripIds = new Map<string, string>();
    if (calls.length === 0) return { tripRoutes, staticTripIds };
    const blocks = yield* lookup(new Map(calls.map(({ tripId, routeId }) => [tripId, routeId])));
    const routes = new Map(tripRoutes);
    for (const call of calls) {
      const pair = blocks.get(call.tripId);
      const run = pair && departingRun(call, pair, timeZone);
      if (!run) continue;
      staticTripIds.set(call.tripId, run.tripId);
      routes.set(call.tripId, {
        routeId: run.routeId,
        directionId: run.directionId,
        replacesFeedRoute: true,
      });
    }
    return { tripRoutes: routes as ReadonlyMap<string, TripRoute>, staticTripIds };
  });
}
