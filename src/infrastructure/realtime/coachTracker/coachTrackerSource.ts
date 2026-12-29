import * as Schema from "effect/Schema";
import type { RealtimeFeedConfig } from "~/agencies/types";
import type { RealtimeFetchOptions } from "~/domain/surface/realtimeSource";
import {
  createStopBoardRealtimeSource,
  fetchStopBoardArrivals,
  type BoardEstimate,
  type StopBoardOptions,
  type StopBoardVendor,
} from "../stopBoards";
import { readVendorDocument } from "../vendorDocument";
import { readRows } from "../vendorRows";

type Feed = Extract<RealtimeFeedConfig, { kind: "coachtracker_boards" }>;

const HOUR_SECONDS = 3600;
/** The rider page looks this far back, so a coach running hours late stays listed. */
const PAST_HOURS = 6;
/** Only coaches on the road have estimates, so later trips needn't be asked for. */
const AHEAD_HOURS = 12;

const flag = Schema.optional(Schema.NullOr(Schema.Boolean));
/** A wrong key or an unknown stop also answers HTTP 200, without `stops`. */
const Board = Schema.Struct({
  code: Schema.Literal(0),
  stops: Schema.Tuple([
    Schema.Struct({
      metadata: Schema.Struct({ id: Schema.String }),
      chronological_departures: Schema.Array(Schema.Unknown),
    }),
  ]),
});
const Row = Schema.Struct({
  trip: Schema.Struct({
    id: Schema.String,
    route_id: Schema.String,
    arrival_location_name: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  stop: Schema.Struct({
    scheduled_departure_time_unix: Schema.NullOr(Schema.Number),
    /** When the coach is expected to leave. Null for a trip that isn't tracked. */
    estimated_departure_time_unix: Schema.NullOr(Schema.Number),
  }),
  tracking: Schema.Struct({
    is_cancelled: flag,
    is_curtailed: flag,
    has_no_tracking: flag,
    has_no_vehicle: flag,
    has_no_gps: flag,
    has_departed_current_stop: flag,
    has_bypassed_current_stop: flag,
  }),
});

async function readBoard(
  feed: Feed,
  options: StopBoardOptions,
  stopId: string,
  trackerId: string,
): Promise<{ items: BoardEstimate[]; partial: boolean }> {
  const now = (options.now ?? Date.now)();
  // Whole hours, so reads in one poll interval share a URL and its cached reply.
  const hour = Math.floor(now / 1000 / HOUR_SECONDS);
  const path = [trackerId, hour - PAST_HOURS, hour + AHEAD_HOURS].map((part, index) =>
    index ? Number(part) * HOUR_SECONDS : encodeURIComponent(part),
  );
  const board = Schema.decodeUnknownSync(Board)(
    await readVendorDocument(
      options,
      `${feed.url.replace(/\/+$/u, "")}/public-departures-by-stop-v1/${path.join("/")}`,
      { interval: feed.pollIntervalSeconds, auth: feed.auth },
    ),
  );
  const [stop] = board.stops;
  if (stop.metadata.id !== trackerId) throw new Error("CoachTracker board names another stop");
  const routes = feed.stops[stopId]!.routes;
  return readRows(stop.chronological_departures, (value): BoardEstimate | undefined => {
    const { trip, stop: call, tracking } = Schema.decodeUnknownSync(Row)(value);
    const routeId = feed.routeMap[trip.route_id];
    // A shared tracker also lists the operator's other lines.
    if (!routeId || (routes && !routes.includes(trip.route_id))) return undefined;
    const predicted = (call.estimated_departure_time_unix ?? 0) * 1000;
    // `live_departure_time_unix` is when a coach left, so only an estimate still ahead is live.
    if (predicted <= now || Object.values(tracking).includes(true)) return undefined;
    return {
      stopId,
      routeIds: [routeId],
      tripId: trip.id,
      scheduled: (call.scheduled_departure_time_unix ?? predicted / 1000) * 1000,
      predicted,
      destination: trip.arrival_location_name?.trim() || undefined,
    };
  });
}

const vendor = (feed: Feed, options: StopBoardOptions): StopBoardVendor => ({
  kind: feed.kind,
  stopIds: Object.fromEntries(Object.entries(feed.stops).map(([stopId, { id }]) => [stopId, id])),
  readBoard: (stopId, trackerId) => readBoard(feed, options, stopId, trackerId),
});

export const fetchCoachTrackerArrivals = (
  feed: Feed,
  options: StopBoardOptions & RealtimeFetchOptions,
) => fetchStopBoardArrivals(vendor(feed, options), options);

export const createCoachTrackerRealtimeSource = ({
  feed,
  ...options
}: StopBoardOptions & { readonly feed: Feed }) =>
  createStopBoardRealtimeSource(vendor(feed, options), options);
