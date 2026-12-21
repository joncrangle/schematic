/**
 * eTransit rider JSON (the `GetVehiclePositions` and `GetTripUpdates` documents behind an
 * operator's tracker) read as a GTFS-RT FeedMessage, so the protobuf rules apply unchanged.
 * Timestamps are UTC without an offset. Only calls the document times become predictions.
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

function results(bytes: Uint8Array): { rows: readonly Fields[]; generated: number | undefined } {
  const document = fields(JSON.parse(new TextDecoder().decode(bytes)), "Document");
  if (document.success !== true || !Array.isArray(document.result))
    throw new Error("Document is not a successful result list");
  const rows = document.result.map((row) => fields(row, "Row"));
  const stamps = rows.flatMap((row) => epoch(row.feedGeneratedAtUtc, "feedGeneratedAtUtc") ?? []);
  return { rows, generated: stamps.length ? Math.max(...stamps) : undefined };
}

function tripUpdate(row: Fields): Fields | undefined {
  const tripId = text(row.gtfsTripId, "gtfsTripId");
  if (!tripId) throw new Error("Trip update has no trip");
  const calls = row.stopTimeUpdates;
  if (!Array.isArray(calls)) throw new Error("stopTimeUpdates is not a list");
  const updates = calls.flatMap((entry) => {
    const call = fields(entry, "Stop time update");
    const time = epoch(call.arrivalTimeUtc, "arrivalTimeUtc");
    // A call without a time carries no prediction.
    if (time === undefined) return [];
    return [
      compact({
        stop_sequence: integer(call.stopSequence, "stopSequence"),
        stop_id: text(call.gtfsStopId, "gtfsStopId"),
        arrival: { time },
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

/** The FeedMessage fields for an eTransit trip-update or vehicle-position document. */
export function etransitFeedMessage(
  kind: string | undefined,
  bytes: Uint8Array,
): { header: Fields; entity: readonly Fields[] } {
  const { rows, generated } = results(bytes);
  const header = compact({ gtfs_realtime_version: "2.0", timestamp: generated });
  if (kind === "trip_updates")
    return {
      header,
      entity: rows.flatMap((row) => {
        const entity = tripUpdate(row);
        return entity ? [entity] : [];
      }),
    };
  if (kind === "vehicle_positions") return { header, entity: rows.map(vehiclePosition) };
  throw new Error("An eTransit document is a trip-update or vehicle-position feed");
}
