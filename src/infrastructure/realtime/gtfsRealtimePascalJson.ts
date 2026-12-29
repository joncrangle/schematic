import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { withDuplicatedTripIds } from "./duplicatedTrips";
import { etransitFeedMessage } from "./etransitJson";

/**
 * GTFS-RT serialized as JSON with PascalCase keys (`Header`, `Entities`, `StopTimeUpdate`).
 * Trips and vehicles are re-encoded as protobuf so every protobuf rule applies to them
 * unchanged; alerts are renamed to the standard JSON mapping.
 */
export class PascalGtfsRealtimeError extends Data.TaggedError("PascalGtfsRealtimeError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

/** Even a quiet feed carries a header, so no bytes means the read failed, as with a refused key. */
export class EmptyFeedBodyError extends Data.TaggedError("EmptyFeedBodyError")<{
  readonly message: string;
}> {}

type Fields = Readonly<Record<string, unknown>>;

/** Repeated fields are published under either their protobuf or a pluralized name. */
const ALIASES: Readonly<Record<string, string>> = {
  entities: "entity",
  stop_time_updates: "stop_time_update",
  active_periods: "active_period",
  communication_periods: "communication_period",
  impact_periods: "impact_period",
  informed_entities: "informed_entity",
  translations: "translation",
};

const keyNames = new Map<string, string>();

function snakeKey(key: string): string {
  const known = keyNames.get(key);
  if (known !== undefined) return known;
  const snake = key
    .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1_$2")
    .toLowerCase();
  const name = ALIASES[snake] ?? snake;
  if (keyNames.size < 256) keyNames.set(key, name);
  return name;
}

/** Nulls are the serializer's absent fields. */
function snakeKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(snakeKeys);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, entry]) => entry !== null)
      .map(([key, entry]) => [snakeKey(key), snakeKeys(entry)]),
  );
}

function fields(value: unknown, name: string): Fields {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${name} is not an object`);
  return value as Fields;
}

function list(value: unknown, name: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new Error(`${name} is not a list`);
  return value;
}

/** A bare entity list publishes no header, so its entities stand in a minimal one. */
function readDocument(bytes: Uint8Array, entityList: boolean): unknown {
  const document = snakeKeys(JSON.parse(new TextDecoder().decode(bytes)));
  return entityList
    ? { header: { gtfs_realtime_version: "2.0" }, entity: list(document, "Entity list") }
    : document;
}

/** A missing header or entity list is an unreadable feed, never an empty one. */
function readMessage(bytes: Uint8Array, entityList = false) {
  const message = fields(readDocument(bytes, entityList), "Feed");
  const header = fields(message.header, "Header");
  if (typeof header.gtfs_realtime_version !== "string")
    throw new Error("Header has no GTFS-RT version");
  return {
    header,
    entities: list(message.entity, "Entities").map((entity) => fields(entity, "Entity")),
  };
}

const text = new TextEncoder();

function varint(value: bigint, out: number[]): void {
  let rest = BigInt.asUintN(64, value);
  while (rest > 127n) {
    out.push(Number(rest & 127n) | 128);
    rest >>= 7n;
  }
  out.push(Number(rest));
}

type FieldKind = "string" | "int" | "float" | "bool" | Shape | readonly [Shape];
interface Shape {
  readonly [name: string]: readonly [field: number, kind: FieldKind];
}

/** Some publishers sign headings west of north, which would fail the whole vehicle feed. */
function compassHeading(value: unknown): unknown {
  return typeof value === "number" && value < 0 && value >= -180 ? value + 360 : value;
}

function encodeMessage(source: Fields, shape: Shape): number[] {
  const out: number[] = [];
  const lengthDelimited = (field: number, body: ArrayLike<number>) => {
    varint(BigInt((field << 3) | 2), out);
    varint(BigInt(body.length), out);
    for (let index = 0; index < body.length; index++) out.push(body[index]!);
  };
  for (const [name, [field, kind]] of Object.entries(shape)) {
    const value = name === "bearing" ? compassHeading(source[name]) : source[name];
    if (value === undefined) continue;
    if (kind === "string") {
      if (typeof value !== "string") throw new Error(`${name} is not text`);
      if (value.trim()) lengthDelimited(field, text.encode(value));
    } else if (kind === "int" || kind === "bool") {
      const number = kind === "bool" && typeof value === "boolean" ? Number(value) : value;
      if (typeof number !== "number" || !Number.isSafeInteger(number))
        throw new Error(`${name} is not an integer`);
      varint(BigInt(field << 3), out);
      varint(BigInt(number), out);
    } else if (kind === "float") {
      if (typeof value !== "number" || !Number.isFinite(value))
        throw new Error(`${name} is not a number`);
      varint(BigInt((field << 3) | 5), out);
      const body = new Uint8Array(4);
      new DataView(body.buffer).setFloat32(0, value, true);
      out.push(...body);
    } else if (Array.isArray(kind)) {
      for (const entry of list(value, name))
        lengthDelimited(field, encodeMessage(fields(entry, name), kind[0]));
    } else {
      lengthDelimited(field, encodeMessage(fields(value, name), kind as Shape));
    }
  }
  return out;
}

const HEADER: Shape = { gtfs_realtime_version: [1, "string"], timestamp: [3, "int"] };
const TRIP: Shape = {
  trip_id: [1, "string"],
  start_time: [2, "string"],
  start_date: [3, "string"],
  schedule_relationship: [4, "int"],
  route_id: [5, "string"],
  direction_id: [6, "int"],
};
const VEHICLE: Shape = { id: [1, "string"], label: [2, "string"] };
const EVENT: Shape = { delay: [1, "int"], time: [2, "int"], uncertainty: [3, "int"] };
const STOP_TIME: Shape = {
  stop_sequence: [1, "int"],
  arrival: [2, EVENT],
  departure: [3, EVENT],
  stop_id: [4, "string"],
  schedule_relationship: [5, "int"],
};
const TRIP_UPDATE: Shape = {
  trip: [1, TRIP],
  stop_time_update: [2, [STOP_TIME]],
  vehicle: [3, VEHICLE],
  timestamp: [4, "int"],
  delay: [5, "int"],
};
const POSITION: Shape = {
  latitude: [1, "float"],
  longitude: [2, "float"],
  bearing: [3, "float"],
  speed: [5, "float"],
};
const VEHICLE_POSITION: Shape = {
  trip: [1, TRIP],
  position: [2, POSITION],
  current_stop_sequence: [3, "int"],
  current_status: [4, "int"],
  timestamp: [5, "int"],
  stop_id: [7, "string"],
  vehicle: [8, VEHICLE],
  occupancy_status: [9, "int"],
};
const ENTITY: Shape = {
  id: [1, "string"],
  is_deleted: [2, "bool"],
  trip_update: [3, TRIP_UPDATE],
  vehicle: [4, VEHICLE_POSITION],
};

/** An entity the decoders cannot read, so they count it and mark the feed partial. */
const UNREADABLE_ENTITY = [(2 << 3) | 0, 0];

/** Protobuf bytes for a snake_case trip and vehicle FeedMessage. */
function encodeGtfsRealtimeFeed(feed: {
  readonly header: Fields;
  readonly entity: readonly Fields[];
  readonly dropped?: boolean;
}): Uint8Array {
  const body = encodeMessage(feed, {
    header: [1, HEADER],
    entity: [2, [ENTITY]],
  });
  if (feed.dropped) body.push(...UNREADABLE_ENTITY);
  return Uint8Array.from(body);
}

function encodeFeed(bytes: Uint8Array): Uint8Array {
  const { header, entities } = readMessage(bytes);
  return encodeGtfsRealtimeFeed({
    header,
    entity: entities.map((entity) => {
      if (!entity.trip_update && !entity.vehicle && !entity.alert && entity.is_deleted !== true)
        throw new Error("Entity carries no recognized message");
      return entity;
    }),
  });
}

/** Bytes for the protobuf decoders, whichever wire form the feed declares. */
export function gtfsRealtimeBytes(
  feed: {
    readonly kind?: string;
    readonly jsonKeys?: "pascal-case" | "etransit" | undefined;
    readonly duplicateTripIdSuffixPattern?: string | undefined;
  },
  bytes: Uint8Array,
): Effect.Effect<Uint8Array, PascalGtfsRealtimeError | EmptyFeedBodyError> {
  if (bytes.byteLength === 0)
    return Effect.fail(new EmptyFeedBodyError({ message: "Empty GTFS-RT feed body" }));
  const own = (body: Uint8Array) =>
    feed.duplicateTripIdSuffixPattern ? withDuplicatedTripIds(body) : body;
  if (!feed.jsonKeys) return Effect.succeed(own(bytes));
  return Effect.try({
    try: () =>
      own(
        feed.jsonKeys === "etransit"
          ? encodeGtfsRealtimeFeed(etransitFeedMessage(feed.kind, bytes))
          : encodeFeed(bytes),
      ),
    catch: (cause) =>
      new PascalGtfsRealtimeError({
        message: cause instanceof Error ? cause.message : "Invalid GTFS-RT JSON",
        cause,
      }),
  });
}

const EFFECTS = [
  "NO_SERVICE",
  "REDUCED_SERVICE",
  "SIGNIFICANT_DELAYS",
  "DETOUR",
  "ADDITIONAL_SERVICE",
  "MODIFIED_SERVICE",
  "OTHER_EFFECT",
  "UNKNOWN_EFFECT",
  "STOP_MOVED",
  "NO_EFFECT",
  "ACCESSIBILITY_ISSUE",
];

/** A serialized default of 0 is an unset bound, not a period that ended in 1970. */
function statedBounds(periods: unknown): unknown {
  if (periods === undefined) return undefined;
  return list(periods, "Period").map((period) =>
    Object.fromEntries(
      Object.entries(fields(period, "Period")).filter(([, time]) => Number(time) !== 0),
    ),
  );
}

/**
 * The standard JSON mapping of a PascalCase alert feed. An unreadable alert fails the feed.
 * Effects are named so rules can match every value: an absent one reads as the protocol
 * default and an unrecognized one fails the feed. Selector directions are dropped because a
 * serialized default of 0 would hide the other direction.
 */
export function standardAlertPayload(bytes: Uint8Array, entityList = false): unknown {
  const { header, entities } = readMessage(bytes, entityList);
  return {
    header,
    entity: entities.map((entity) => {
      if (entity.is_deleted === true) return entity;
      const alert = fields(entity.alert, "Alert");
      const effect =
        alert.effect === undefined || alert.effect === null
          ? "UNKNOWN_EFFECT"
          : typeof alert.effect === "number"
            ? EFFECTS[alert.effect - 1]
            : String(alert.effect);
      // A stated effect this decoder can't name might be a suspension; fail rather than guess.
      if (!effect || !EFFECTS.includes(effect)) throw new Error("Alert effect is not recognized");
      const selectors =
        alert.informed_entity === undefined
          ? undefined
          : list(alert.informed_entity, "InformedEntity").map((entry) => {
              const { direction_id: _direction, trip, ...selector } = fields(entry, "Selector");
              if (trip === undefined) return selector;
              const { direction_id: _tripDirection, ...named } = fields(trip, "Trip");
              return { ...selector, trip: named };
            });
      return {
        ...entity,
        alert: {
          ...alert,
          effect,
          informed_entity: selectors,
          active_period: statedBounds(alert.active_period),
          communication_period: statedBounds(alert.communication_period),
          impact_period: statedBounds(alert.impact_period),
        },
      };
    }),
  };
}
