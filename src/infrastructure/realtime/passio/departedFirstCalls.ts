import { calculateHaversineMeters } from "~/domain/map/MapGeometry";
import type { ScheduledCall } from "~/domain/surface/scheduledStopTimes";
import { TIMETABLE_HORIZON_MS } from "~/domain/surface/timetabledTimes";
import type { ArrivalPrediction, LiveVehiclePosition } from "~/domain/surface/types";
import { SAME_BUS_MS } from "../timetableStandIns";

/** A later stop this much sooner than the first one was reached on the trip under way. */
const SOONER_MS = 60_000;
/** A bus nearer than this to its first stop may still be waiting there. */
const AWAY_METERS = 300;
const VEHICLE_FIX_MS = 3 * 60_000;

/** A time from the timetable, still a bus to list. */
export const SCHEDULED_ROW = {
  isRealtime: false,
  isTimetabled: true,
  listedDeparture: true,
} as const;

/** A row's place on its pattern, where 1 is the trip's first stop, and the board's own time. */
export interface BoardPosition {
  readonly arrival: ArrivalPrediction;
  readonly position: number;
  /** Epoch seconds. */
  readonly time: number;
}
export type StopLocations = ReadonlyMap<string, { readonly lat: number; readonly lon: number }>;

const placeOf = ({ routeId, stopId }: { readonly routeId: string; readonly stopId?: string }) =>
  JSON.stringify([routeId, stopId]);
const isLive = ({ isRealtime, isDelayed }: ArrivalPrediction) => isRealtime && !isDelayed;
const isDeparture = (call: ScheduledCall) => call.first && call.boardable;

const sameFirstCall = (a: ArrivalPrediction, b: ArrivalPrediction) =>
  a.vehicleId === b.vehicleId && placeOf(a) === placeOf(b);

/**
 * The departures due by now that a first-stop row may name. Two reads can sign one call with
 * different trips, and either can be the trip under way.
 */
const pastDepartures = (
  row: ArrivalPrediction,
  board: readonly BoardPosition[],
  calls: readonly ScheduledCall[],
  now: number,
): ScheduledCall[] => {
  const tripIds = new Set(
    board
      .filter(({ arrival, position }) => position === 1 && sameFirstCall(arrival, row))
      .map(({ arrival }) => arrival.tripId),
  );
  return calls.filter(
    (call) =>
      isDeparture(call) &&
      call.time <= now &&
      tripIds.has(call.tripId) &&
      placeOf(call) === placeOf(row),
  );
};

/** Whether any row could name a departure that has gone, which vehicles would help to tell. */
export const mayHaveDeparted = (
  arrivals: readonly ArrivalPrediction[],
  board: readonly BoardPosition[],
  calls: readonly ScheduledCall[],
  now: number,
) => arrivals.some((row) => isLive(row) && pastDepartures(row, board, calls, now).length > 0);

/**
 * A board keeps listing a loop's first stop, under the trip that left it, for when the bus is back.
 * Such a row takes the timetable's next departure that no other bus stands for: live where the bus
 * is due near or after its time, and otherwise at that time. A row with none is left out.
 * `withdrawn` keys the departures that have gone, by trip and stop, so nothing lists them again.
 */
export function withoutDepartedFirstCalls(
  arrivals: readonly ArrivalPrediction[],
  board: readonly BoardPosition[],
  calls: readonly ScheduledCall[],
  vehicles: readonly LiveVehiclePosition[],
  stopLocations: StopLocations,
  now: number,
): { arrivals: readonly ArrivalPrediction[]; withdrawn: ReadonlySet<string> } {
  const later = board.filter((row) => row.position > 1 && isLive(row.arrival));
  const fixes = vehicles.flatMap((vehicle) =>
    vehicle.tripId && now - vehicle.timestamp <= VEHICLE_FIX_MS
      ? [{ ...vehicle, tripId: vehicle.tripId.replace(/^-/, "") }]
      : [],
  );
  const hasLeft = (row: ArrivalPrediction, estimate: number, tripId: string) => {
    if (
      later.some(
        ({ arrival, time }) =>
          arrival.vehicleId === row.vehicleId &&
          arrival.tripId === tripId &&
          time * 1000 < estimate - SOONER_MS,
      )
    )
      return true;
    const stop = stopLocations.get(row.stopId!);
    return (
      stop !== undefined &&
      fixes.some(
        (fix) =>
          fix.vehicleId === row.vehicleId &&
          fix.tripId === tripId &&
          (fix.currentStopSequence ?? 0) > 1 &&
          calculateHaversineMeters(fix.latitude, fix.longitude, stop.lat, stop.lon) > AWAY_METERS,
      )
    );
  };
  /** The departures due by now that the row's bus has left its stop on. */
  const departuresLeft = (row: ArrivalPrediction, estimate: number) =>
    calls.filter(
      (call) =>
        isDeparture(call) &&
        call.time <= now &&
        placeOf(call) === placeOf(row) &&
        hasLeft(row, estimate, call.tripId),
    );
  const isRunByAnother = (row: ArrivalPrediction, tripId: string) =>
    later.some(({ arrival }) => arrival.tripId === tripId && arrival.vehicleId !== row.vehicleId) ||
    fixes.some((fix) => fix.tripId === tripId && fix.vehicleId !== row.vehicleId);

  const estimates = new Map(
    board.filter((row) => row.position === 1).map((row) => [row.arrival, row.time * 1000]),
  );
  /** Each place's departed rows, with the bus's estimate and its last departure there. */
  const departed = new Map<string, { row: ArrivalPrediction; estimate: number; last: number }[]>();
  const withdrawn = new Set<string>();
  for (const row of arrivals) {
    const estimate = estimates.get(row);
    if (estimate === undefined || !isLive(row)) continue;
    const left = departuresLeft(row, estimate);
    const last = Math.max(...left.map(({ time }) => time));
    // A bus out on a later departure has also left on the earlier one it is still signed with.
    if (!pastDepartures(row, board, calls, now).some(({ time }) => time <= last)) continue;
    for (const { tripId, stopId } of left) withdrawn.add(`${tripId}\u0000${stopId}`);
    const place = placeOf(row);
    departed.set(place, [...(departed.get(place) ?? []), { row, estimate, last }]);
  }

  const replaced = new Map<ArrivalPrediction, ArrivalPrediction | undefined>();
  for (const [place, rows] of departed) {
    const free = new Set(calls.filter((call) => isDeparture(call) && placeOf(call) === place));
    const nearest = (estimate: number, fits: (call: ScheduledCall) => boolean) =>
      [...free]
        .filter(fits)
        .sort((a, b) => Math.abs(a.time - estimate) - Math.abs(b.time - estimate))[0];
    const listedBuses = new Set<string | undefined>();
    for (const row of arrivals) {
      const estimate = estimates.get(row);
      if (estimate === undefined || placeOf(row) !== place) continue;
      if (rows.some((other) => other.row === row)) continue;
      listedBuses.add(row.vehicleId);
      const call =
        nearest(estimate, ({ tripId }) => tripId === row.tripId) ??
        nearest(estimate, ({ time }) => Math.abs(time - estimate) <= SAME_BUS_MS);
      if (call) free.delete(call);
    }
    const take = (row: ArrivalPrediction, call: ScheduledCall, change: object = {}) => {
      free.delete(call);
      listedBuses.add(row.vehicleId);
      const { tripId, stopSequence } = call;
      replaced.set(row, { ...row, tripId, stopSequence, ...change });
    };
    const isOpen = ({ row, last }: (typeof rows)[number], { time, tripId }: ScheduledCall) =>
      time > last && !(time <= now && isRunByAnother(row, tripId));
    rows.sort((a, b) => a.estimate - b.estimate);
    const early = rows.filter((bus) => {
      const { row, estimate } = bus;
      const call =
        nearest(
          estimate,
          (next) => isOpen(bus, next) && Math.abs(next.time - estimate) <= SAME_BUS_MS,
        ) ??
        // The bus is running late for its next departure.
        nearest(estimate, (next) => isOpen(bus, next) && next.time < estimate);
      if (call) take(row, call);
      return !call;
    });
    for (const bus of early) {
      const { row, estimate } = bus;
      const call = listedBuses.has(row.vehicleId)
        ? undefined
        : nearest(estimate, (next) => isOpen(bus, next) && next.time <= now + TIMETABLE_HORIZON_MS);
      if (call) take(row, call, { ...SCHEDULED_ROW, predictedTime: call.time });
      else replaced.set(row, undefined);
    }
  }
  return {
    arrivals: arrivals.flatMap((row) => (replaced.has(row) ? (replaced.get(row) ?? []) : row)),
    withdrawn,
  };
}
