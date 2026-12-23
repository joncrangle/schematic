import * as Schema from "effect/Schema";
import type { RealtimeFeedConfig } from "~/agencies/types";
import type { RealtimeFetchOptions } from "~/domain/surface/realtimeSource";
import { nearestInstant } from "../boardClock";
import {
  createStopBoardRealtimeSource,
  fetchStopBoardArrivals,
  type BoardEstimate,
  type BoardNames,
  type StopBoardOptions,
  type StopBoardVendor,
} from "../stopBoards";
import { readRows } from "../vendorRows";
import { boardRequest, callInfoWeb } from "./infowebHttp";

type Feed = Extract<RealtimeFeedConfig, { kind: "infoweb" }>;

/** Far more rows than a stop has live, so a busy one is never cut short. */
const MAX_ROWS = 100;
const CANCELLED = 4;

const identity = Schema.Union([Schema.String, Schema.Number]);
const Board = Schema.Struct({
  StopTimeResult: Schema.Tuple([
    Schema.Struct({
      Lines: Schema.optional(
        Schema.Array(Schema.Struct({ Fault: Schema.optional(Schema.Unknown) })),
      ),
      StopTimesOutput: Schema.optional(Schema.Array(Schema.Unknown)),
    }),
  ]),
  /** Sent only with something to say, such as why there are no departures. */
  Validation: Schema.optional(
    Schema.Array(Schema.Struct({ Message: Schema.optional(Schema.String) })),
  ),
});
const Row = Schema.Struct({
  LineAbbr: Schema.String,
  StopPublicId: identity,
  TripId: identity,
  /** Scheduled time, in seconds of the local day. */
  ETimeUnadjusted: Schema.Number,
  DestinationSign: Schema.optional(Schema.String),
  /** Predicted time in the same form. Absent, or null, for a bus the planner doesn't track. */
  RealTime: Schema.optional(Schema.NullOr(Schema.Number)),
  /** The rider page shows the timetable instead of `RealTime` where this is set. */
  IgnoreAdherence: Schema.Boolean,
  VehicleNumber: Schema.optional(Schema.String),
  ServiceAdjustmentTypes: Schema.optional(
    Schema.Array(Schema.Struct({ ServiceAdjustmentType: Schema.Number })),
  ),
  ServiceAdjustmentDetail: Schema.optional(
    Schema.Array(Schema.Struct({ AdjustmentType: Schema.Number })),
  ),
});

/** "3 Downtown Tacoma (Pierce Transit)" names the line and operator around the destination. */
function destinationOf(sign: string | undefined, line: string): string | undefined {
  const text = sign?.replace(/\s*\([^()]*\)\s*$/u, "").trim() ?? "";
  return (text.startsWith(`${line} `) ? text.slice(line.length).trim() : text) || undefined;
}

async function readBoard(
  feed: Feed,
  options: StopBoardOptions,
  stopId: string,
  plannerId: string,
  names: BoardNames,
): Promise<{ items: BoardEstimate[]; partial: boolean }> {
  const board = await callInfoWeb(
    options,
    feed.url,
    "GetBusTimes",
    boardRequest(plannerId, MAX_ROWS),
    Board,
    feed.pollIntervalSeconds,
  );
  const [stop] = board.StopTimeResult;
  if (stop.Lines?.some((line) => line.Fault !== undefined)) throw new Error("Unknown InfoWeb stop");
  if (!stop.StopTimesOutput) {
    if (
      board.Validation?.some(({ Message }) =>
        /\bno service at the requested\b/iu.test(Message ?? ""),
      )
    )
      return { items: [], partial: false };
    throw new Error("InfoWeb board has no departures list");
  }
  const now = (options.now ?? Date.now)();
  return readRows(stop.StopTimesOutput, (value): BoardEstimate | undefined => {
    const row = Schema.decodeUnknownSync(Row)(value);
    // A planner that renumbered its stops would answer with another stop's buses.
    if (!names.stopsByCode?.get(String(row.StopPublicId))?.includes(stopId))
      throw new Error("InfoWeb board names another stop");
    const isCancelled =
      row.ServiceAdjustmentTypes?.some((entry) => entry.ServiceAdjustmentType === CANCELLED) ||
      row.ServiceAdjustmentDetail?.some((entry) => entry.AdjustmentType === CANCELLED);
    if (row.RealTime == null || row.IgnoreAdherence || isCancelled) return undefined;
    const line = row.LineAbbr.trim();
    // A shared planner also lists other operators' lines at a stop.
    const routeIds = names.routesByShortName?.get(line);
    if (!routeIds?.length) return undefined;
    return {
      stopId,
      routeIds,
      tripId: String(row.TripId),
      scheduled: nearestInstant(row.ETimeUnadjusted, feed.timeZone, now),
      predicted: nearestInstant(row.RealTime, feed.timeZone, now),
      vehicleId: row.VehicleNumber?.trim() || undefined,
      destination: destinationOf(row.DestinationSign, line),
    };
  });
}

const vendor = (feed: Feed, options: StopBoardOptions): StopBoardVendor => ({
  kind: feed.kind,
  stopIds: feed.stopIds,
  readBoard: (stopId, plannerId, names) => readBoard(feed, options, stopId, plannerId, names),
});

export const fetchInfoWebArrivals = (
  feed: Feed,
  options: StopBoardOptions & RealtimeFetchOptions,
) => fetchStopBoardArrivals(vendor(feed, options), options);

export const createInfoWebRealtimeSource = ({
  feed,
  ...options
}: StopBoardOptions & { readonly feed: Feed }) =>
  createStopBoardRealtimeSource(vendor(feed, options), options);
