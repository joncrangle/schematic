import type { RealtimeFeedConfig } from "~/agencies/types";
import { calculateHaversineMeters } from "~/domain/map/MapGeometry";
import type { ArrivalPrediction, LiveVehiclePosition } from "./types";

/** Covers a long platform and a stop coordinate set off from where trains wait. */
const CLEAR_OF_STOP_METERS = 500;
/** Rides out short position gaps; an older fix says nothing about this call. */
const FIX_MAX_AGE_MS = 10 * 60_000;

export function departureGraceMs(feed: RealtimeFeedConfig): number | undefined {
  return feed.kind === "trip_updates" && feed.departureGraceSeconds !== undefined
    ? feed.departureGraceSeconds * 1000
    : undefined;
}

/** Attaches each call's hold, with the newest vehicle position naming its trip. */
export function withDepartureHold(
  predictions: readonly ArrivalPrediction[],
  vehicles: readonly LiveVehiclePosition[],
  graceMs: number | undefined,
): readonly ArrivalPrediction[] {
  if (graceMs === undefined) return predictions;
  const fixes = new Map<string, LiveVehiclePosition>();
  for (const vehicle of vehicles) {
    if (!vehicle.tripId) continue;
    const known = fixes.get(vehicle.tripId);
    if (!known || vehicle.timestamp > known.timestamp) fixes.set(vehicle.tripId, vehicle);
  }
  return predictions.map((prediction) => {
    const fix = fixes.get(prediction.tripId);
    return {
      ...prediction,
      departureHold: {
        graceMs,
        ...(fix
          ? {
              fix: {
                latitude: fix.latitude,
                longitude: fix.longitude,
                currentStopSequence: fix.currentStopSequence,
                timestamp: fix.timestamp,
              },
            }
          : {}),
      },
    };
  });
}

/** Whether a call past its predicted time may still be waiting for its vehicle to leave. */
export function awaitsDeparture(
  prediction: ArrivalPrediction,
  stop: { readonly lat: number; readonly lon: number },
  now: number,
): boolean {
  const hold = prediction.departureHold;
  if (!hold) return false;
  const inGrace = now - prediction.predictedTime <= hold.graceMs;
  const fix = hold.fix;
  if (fix?.currentStopSequence === undefined || now - fix.timestamp > FIX_MAX_AGE_MS) {
    return inGrace;
  }
  // The sequence can advance as a vehicle arrives, so it only counts once clear of the stop.
  if (
    calculateHaversineMeters(fix.latitude, fix.longitude, stop.lat, stop.lon) <=
    CLEAR_OF_STOP_METERS
  ) {
    return true;
  }
  if (fix.currentStopSequence <= prediction.stopSequence) return true;
  // Before the first call it already names the second, so a far vehicle may not have arrived.
  return prediction.stopSequence <= 1 && inGrace;
}
