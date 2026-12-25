import { readRows } from "./vendorRows";

/**
 * eTransit rider JSON (the `GetVehiclePositions` and `GetTripUpdates` documents behind an
 * operator's tracker) read as a GTFS-RT FeedMessage, so the protobuf rules apply unchanged.
 * Timestamps are UTC without an offset, except departures, which are local clock times. Only calls
 * the document times become predictions.
 */
type Fields = Readonly<Record<string, unknown>>;

function fields(value: unknown, name: string): Fields {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${name} is not an object`);
  return value as Fields;
}

function text(value: unknown, name: string): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "string") return value.trim() || undefined;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  throw new Error(`${name} is not text`);
}

function number(value: unknown, name: string): number | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new Error(`${name} is not a number`);
  return value;
}

function integer(value: unknown, name: string): number | undefined {
  const parsed = number(value, name);
  if (parsed !== undefined && !Number.isSafeInteger(parsed))
    throw new Error(`${name} is not an integer`);
  return parsed;
}

/** Epoch seconds of a UTC stamp with or without its `Z`. */
function epoch(value: unknown, name: string): number | undefined {
  const stamp = text(value, name);
  if (stamp === undefined) return undefined;
  const parsed = Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/u.test(stamp) ? stamp : `${stamp}Z`);
  if (!Number.isFinite(parsed)) throw new Error(`${name} is not a time`);
  return Math.floor(parsed / 1000);
}

function compact(entries: Record<string, unknown>): Fields {
  return Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined));
}

function results(bytes: Uint8Array): { rows: readonly unknown[]; generated: number | undefined } {
  const document = fields(JSON.parse(new TextDecoder().decode(bytes)), "Document");
  if (document.success !== true || !Array.isArray(document.result))
    throw new Error("Document is not a successful result list");
  const rows: readonly unknown[] = document.result;
  const generated = readRows(rows, (row) =>
    epoch(fields(row, "Row").feedGeneratedAtUtc, "feedGeneratedAtUtc"),
  ).items.reduce<number | undefined>((latest, at) => Math.max(latest ?? at, at), undefined);
  return { rows, generated };
}

const DAY = 86_400;
const HALF_DAY = DAY / 2;
/** The same clock difference, read as the nearest one: within half a day either way. */
const nearest = (seconds: number) => ((((seconds + HALF_DAY) % DAY) + DAY) % DAY) - HALF_DAY;

function clock(value: unknown, name: string): number | undefined {
  const stamp = text(value, name);
  if (stamp === undefined) return undefined;
  const parts = /^(\d{1,2}):([0-5]\d):([0-5]\d)$/u.exec(stamp);
  if (!parts) throw new Error(`${name} is not a clock time`);
  return Number(parts[1]) * 3600 + Number(parts[2]) * 60 + Number(parts[3]);
}

/** Local time less UTC, which any arrival proves by stating both. */
function localOffset(calls: readonly Fields[]): number | undefined {
  for (const call of calls) {
    const local = clock(call.arrivalTime, "arrivalTime");
    const utc = epoch(call.arrivalTimeUtc, "arrivalTimeUtc");
    if (local !== undefined && utc !== undefined) return nearest(local - (utc % DAY));
  }
  return undefined;
}

function tripUpdate(row: Fields): Fields | undefined {
  const tripId = text(row.gtfsTripId, "gtfsTripId");
  if (!tripId) throw new Error("Trip update has no trip");
  if (!Array.isArray(row.stopTimeUpdates)) throw new Error("stopTimeUpdates is not a list");
  const calls = row.stopTimeUpdates.map((entry) => fields(entry, "Stop time update"));
  const offset = localOffset(calls);
  const arrivals = calls.map((call) => epoch(call.arrivalTimeUtc, "arrivalTimeUtc"));
  const updates = calls.flatMap((call, index) => {
    const arrival = arrivals[index];
    // The vendor misspells this field.
    const leaves = clock(call.depatureTime, "depatureTime");
    const near = arrival ?? arrivals.slice(index).find((time) => time !== undefined);
    const departure =
      leaves === undefined || offset === undefined || near === undefined
        ? undefined
        : near + nearest(leaves - offset - (near % DAY));
    // A call without a time carries no prediction.
    if (arrival === undefined && departure === undefined) return [];
    return [
      compact({
        stop_sequence: integer(call.stopSequence, "stopSequence"),
        stop_id: text(call.gtfsStopId, "gtfsStopId"),
        arrival: arrival === undefined ? undefined : { time: arrival },
        // A bus held at a timepoint is still boarding after it arrives.
        departure:
          departure === undefined || departure < (arrival ?? departure)
            ? undefined
            : { time: departure },
      }),
    ];
  });
  if (!updates.length) return undefined;
  const vehicleId = text(row.vehicleId, "vehicleId");
  return {
    id: tripId,
    trip_update: compact({
      trip: compact({
        trip_id: tripId,
        route_id: text(row.gtfsRouteId, "gtfsRouteId"),
        direction_id: integer(row.directionId, "directionId"),
      }),
      vehicle: vehicleId
        ? compact({ id: vehicleId, label: text(row.vehicleLabel, "vehicleLabel") })
        : undefined,
      stop_time_update: updates,
      timestamp: epoch(row.timestamp, "timestamp"),
    }),
  };
}

function vehiclePosition(row: Fields): Fields {
  const vehicleId = text(row.vehicleId, "vehicleId");
  if (!vehicleId) throw new Error("Vehicle has no id");
  const tripId = text(row.gtfsTripId, "gtfsTripId");
  const routeId = text(row.routeId, "routeId");
  return {
    id: vehicleId,
    vehicle: compact({
      trip: tripId || routeId ? compact({ trip_id: tripId, route_id: routeId }) : undefined,
      position: compact({
        latitude: number(row.latitude, "latitude"),
        longitude: number(row.longitude, "longitude"),
        bearing: number(row.bearing, "bearing"),
        speed: number(row.speed, "speed"),
      }),
      current_stop_sequence: integer(row.stopSequence, "stopSequence"),
      stop_id: text(row.gtfsStopId, "gtfsStopId"),
      current_status: integer(row.vehicleStopStatus, "vehicleStopStatus"),
      timestamp: epoch(row.timeStamp, "timeStamp"),
      vehicle: compact({ id: vehicleId, label: text(row.vehicleLabel, "vehicleLabel") }),
    }),
  };
}

/**
 * The FeedMessage fields for an eTransit trip-update or vehicle-position document. An unreadable
 * row costs only itself, and `dropped` says one was lost.
 */
export function etransitFeedMessage(
  kind: string | undefined,
  bytes: Uint8Array,
): { header: Fields; entity: readonly Fields[]; dropped: boolean } {
  if (kind !== "trip_updates" && kind !== "vehicle_positions")
    throw new Error("An eTransit document is a trip-update or vehicle-position feed");
  const { rows, generated } = results(bytes);
  const read = kind === "trip_updates" ? tripUpdate : vehiclePosition;
  const { items, partial } = readRows(rows, (row) => read(fields(row, "Row")));
  return {
    header: compact({ gtfs_realtime_version: "2.0", timestamp: generated }),
    entity: items,
    dropped: partial,
  };
}
