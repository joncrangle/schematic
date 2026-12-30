import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { TsimobileGtfsIndex } from "~/agencies/types";
import type { ArrivalPrediction, LiveVehiclePosition } from "~/domain/surface/types";
import { calculateFreshness } from "~/domain/freshness";
import { waitingTrainCall } from "../networkTrains";
import { readBearing } from "../vendorRows";

// Only the fields read here are declared, so an odd value elsewhere cannot cost a train.
const decodeStop = Schema.decodeUnknownSync(
  Schema.Struct({
    code: Schema.String,
    eta: Schema.String,
    departure: Schema.optional(
      Schema.Struct({
        scheduled: Schema.String,
        estimated: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
    cancelled: Schema.optional(Schema.Boolean),
    replaced: Schema.optional(Schema.Unknown),
  }),
);
const decodeTrain = Schema.decodeUnknownSync(
  Schema.Struct({
    instance: Schema.String,
    departed: Schema.Boolean,
    arrived: Schema.Boolean,
    times: Schema.Array(Schema.Unknown),
    lat: Schema.optional(Schema.Unknown),
    lng: Schema.optional(Schema.Unknown),
    speed: Schema.optional(Schema.Unknown),
    direction: Schema.optional(Schema.Unknown),
    poll: Schema.optional(Schema.NullOr(Schema.String)),
    alerts: Schema.optional(Schema.Unknown),
  }),
);
const DocumentSchema = Schema.Record(Schema.String, Schema.Unknown).check(
  Schema.makeFilter((document) =>
    Object.keys(document).length > 0
      ? undefined
      : "Empty network document has not been established as a valid quiet feed",
  ),
);

export interface TsimobileSnapshot {
  readonly vehicles: readonly LiveVehiclePosition[];
  readonly arrivals: readonly ArrivalPrediction[];
  readonly partial?: boolean;
}

function epoch(value: string): number | undefined {
  if (value === "&mdash;") return undefined;
  // The wire includes an offset. Never reinterpret a stop in the server zone.
  if (!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value))
    throw new Error(`Invalid tsimobile time: ${value}`);
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw new Error(`Invalid tsimobile time: ${value}`);
  return time;
}

const decodeNotices = Schema.decodeUnknownOption(
  Schema.Array(
    Schema.Struct({
      header: Schema.Struct({ en: Schema.String }),
      description: Schema.optional(Schema.Struct({ en: Schema.String })),
    }),
  ),
);
/** "Train 6 - Checked baggage cancelled" leaves the train running. */
const CANCELS_TRAIN =
  /[-\u2013\u2014:]\s*cancel|\btrains?\b[^.]{0,80}\b(?:is|are|was|were|been|be)\s+cancel|\btrains?\s+\d[^.:\u2013\u2014-]{0,60}\bcancel|\bcancel\w*:?\s+(?:of\s+)?(?:the\s+)?trains?\b/iu;

function isCancelled(alerts: unknown): boolean {
  return Option.getOrElse(decodeNotices(alerts), () => []).some(({ header, description }) =>
    CANCELS_TRAIN.test(`${header.en}. ${description?.en ?? ""}`),
  );
}

/** Wire decoding only: source timestamps, GTFS identities, and boarding times. */
export function decodeTsimobileDocument(
  bytes: Uint8Array,
  index: TsimobileGtfsIndex,
  now: number,
): TsimobileSnapshot {
  const document = Schema.decodeUnknownSync(DocumentSchema)(
    JSON.parse(new TextDecoder().decode(bytes)),
  );
  const vehicles: LiveVehiclePosition[] = [];
  const arrivals: ArrivalPrediction[] = [];
  let failure: { readonly cause: unknown } | undefined;
  /** An unreadable train, position or stop costs only itself. */
  const attempt = (read: () => void) => {
    try {
      read();
    } catch (cause) {
      failure ??= { cause };
    }
  };
  const readTrain = (key: string, value: unknown) => {
    const train = decodeTrain(value);
    if (train.arrived) return;
    const match = /^(\d+)(?: \(\d{2}-\d{2}\))?$/.exec(key);
    if (!match || !/^\d{4}-\d{2}-\d{2}$/.test(train.instance))
      throw new Error(`Invalid tsimobile train identity: ${key}`);
    const number = match[1];
    const trip = index.trains[number];
    const identity = `${number}:${train.instance}`;
    if (!train.departed) {
      if (!trip || isCancelled(train.alerts)) return;
      for (const [sequence, row] of train.times.entries())
        attempt(() => {
          const stop = decodeStop(row);
          const stopId = index.stops[stop.code];
          if (!stop.departure || stop.cancelled || stop.replaced || !stopId) return;
          const scheduled = epoch(stop.departure.scheduled);
          const call =
            scheduled === undefined
              ? undefined
              : waitingTrainCall(
                  scheduled,
                  stop.departure.estimated ? epoch(stop.departure.estimated) : undefined,
                  now,
                );
          if (!call) return;
          arrivals.push({
            tripId: identity,
            routeId: trip.routeId,
            directionId: trip.directionId,
            stopSequence: sequence + 1,
            stopId,
            scheduleRelationship: "SCHEDULED",
            headsign: trip.headsign,
            ...call,
          });
        });
      return;
    }
    const timestamp = train.poll ? epoch(train.poll) : undefined;
    // Missing fixes and frozen retained instances cannot establish live predictions.
    if (timestamp === undefined || now - timestamp > 15 * 60_000 || timestamp > now + 60_000)
      return;
    // Extra trains and temporary stops appear before the static feed lists them.
    // One of them must not hide every other train.
    if (!trip) return;
    const state = calculateFreshness(now, timestamp).state;
    const freshness = state === "unavailable" ? "stale" : state;
    attempt(() => {
      const { lat, lng, speed } = train;
      if (typeof lat !== "number" || typeof lng !== "number") return;
      if (!(Math.abs(lat) <= 90) || !(Math.abs(lng) <= 180))
        throw new Error(`Invalid train position: ${key}`);
      vehicles.push({
        vehicleId: identity,
        tripId: identity,
        routeId: trip.routeId,
        directionId: trip.directionId,
        latitude: lat,
        longitude: lng,
        bearing: readBearing(train.direction),
        speed: typeof speed === "number" ? speed / 3.6 : undefined,
        timestamp,
        freshness,
      });
    });
    for (const [sequence, row] of train.times.entries())
      attempt(() => {
        const stop = decodeStop(row);
        if (!stop.departure || stop.cancelled || stop.replaced || stop.eta === "ARR") return;
        const predictedTime = stop.departure.estimated
          ? epoch(stop.departure.estimated)
          : undefined;
        if (predictedTime === undefined || predictedTime <= now) return;
        const stopId = index.stops[stop.code];
        if (!stopId) return;
        const scheduled = epoch(stop.departure.scheduled);
        arrivals.push({
          tripId: identity,
          vehicleId: identity,
          routeId: trip.routeId,
          directionId: trip.directionId,
          stopSequence: sequence + 1,
          stopId,
          predictedTime,
          delaySeconds: scheduled === undefined ? 0 : (predictedTime - scheduled) / 1000,
          scheduleRelationship: "SCHEDULED",
          isRealtime: true,
          headsign: trip.headsign,
          freshness,
        });
      });
  };
  for (const [key, value] of Object.entries(document)) attempt(() => readTrain(key, value));
  // With nothing readable left, an outage would look like a quiet network.
  if (failure && vehicles.length === 0 && arrivals.length === 0) throw failure.cause;
  return { vehicles, arrivals, ...(failure ? { partial: true } : {}) };
}
