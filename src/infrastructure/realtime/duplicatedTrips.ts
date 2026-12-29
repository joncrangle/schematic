import { ProtobufReader } from "./ProtobufReader";

function lengthPrefix(field: number, length: number): number[] {
  const out = [(field << 3) | 2];
  let rest = length;
  while (rest > 127) {
    out.push((rest & 127) | 128);
    rest >>>= 7;
  }
  out.push(rest);
  return out;
}

function concat(parts: readonly ArrayLike<number>[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** The first body of each wanted length-delimited field; unread fields cost only a skip. */
function bodies(message: Uint8Array, wanted: readonly number[]): Map<number, Uint8Array> {
  const found = new Map<number, Uint8Array>();
  const reader = new ProtobufReader(message);
  while (reader.hasMore()) {
    const tag = reader.readTag();
    if (!tag) break;
    if (tag[1] === 2 && wanted.includes(tag[0]) && !found.has(tag[0]))
      found.set(tag[0], reader.readBytes());
    else reader.skip(tag[1]);
  }
  return found;
}

/** The message without one field, so a replacement can be written in its place. */
function without(message: Uint8Array, field: number): Uint8Array {
  const kept: Uint8Array[] = [];
  const reader = new ProtobufReader(message);
  while (reader.hasMore()) {
    const start = reader.getOffset();
    const tag = reader.readTag();
    if (!tag) break;
    reader.skip(tag[1]);
    if (tag[0] !== field) kept.push(message.subarray(start, reader.getOffset()));
  }
  return concat(kept);
}

/** The entity under its own `trip_properties.trip_id`, if it states one. */
function renamedEntity(entity: Uint8Array): Uint8Array | undefined {
  try {
    const update = bodies(entity, [3]).get(3);
    const trip = update && bodies(update, [1]).get(1);
    if (!update || !trip) return undefined;
    const properties = bodies(update, [6]).get(6);
    const ownId = properties && bodies(properties, [1]).get(1);
    if (!ownId?.length) return undefined;
    const renamed = concat([lengthPrefix(1, ownId.length), ownId, without(trip, 1)]);
    const body = concat([lengthPrefix(1, renamed.length), renamed, without(update, 1)]);
    return concat([without(entity, 3), lengthPrefix(3, body.length), body]);
  } catch {
    // The decoders count a malformed entity, so it has to reach them.
    return undefined;
  }
}

/**
 * A GTFS-RT feed's bytes with each extra run of a trip under its own ID. A cancelled extra run
 * would otherwise cancel the trip it copies. An unreadable entity, and everything after a cut,
 * stays as published so the decoders still report it.
 */
export function withDuplicatedTripIds(bytes: Uint8Array): Uint8Array {
  const kept: Uint8Array[] = [];
  const reader = new ProtobufReader(bytes);
  while (reader.hasMore()) {
    const start = reader.getOffset();
    try {
      const tag = reader.readTag();
      if (!tag) break;
      let own: Uint8Array | undefined;
      if (tag[0] === 2 && tag[1] === 2) own = renamedEntity(reader.readBytes());
      else reader.skip(tag[1]);
      if (own) kept.push(Uint8Array.from(lengthPrefix(2, own.length)), own);
      else kept.push(bytes.subarray(start, reader.getOffset()));
    } catch {
      kept.push(bytes.subarray(start));
      break;
    }
  }
  return concat(kept);
}
