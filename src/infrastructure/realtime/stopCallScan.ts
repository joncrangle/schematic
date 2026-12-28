/**
 * Stop IDs as a feed writes them, grouped by their last two bytes. A large station has a hundred
 * gates with neighbouring numbers, which differ at the end.
 */
export type StopIdBytes = readonly (readonly Uint8Array[] | undefined)[];

export function stopIdBytes(stopIds: Iterable<string>): StopIdBytes {
  const encoder = new TextEncoder();
  const groups = Array.from<Uint8Array[] | undefined>({ length: 1024 });
  for (const stopId of stopIds) {
    const id = encoder.encode(stopId);
    (groups[ending(id, 0, id.length)] ??= []).push(id);
  }
  return groups;
}

/** The group of the ID of `length` bytes at `start`. */
function ending(bytes: Uint8Array, start: number, length: number): number {
  const last = bytes[start + length - 1]! & 31;
  return length > 1 ? (last << 5) | (bytes[start + length - 2]! & 31) : last;
}

/**
 * Whether a feed entity could give a call at one of these stops. A station board needs a few dozen
 * of a city's thousands of trips, so this compares stop IDs as bytes and allocates nothing, which
 * costs far less than decoding every trip to discard it. Whatever it can't judge counts as yes: a
 * call that names no stop or pads its ID, or a field framed wrongly, which the decoder then handles as usual.
 */
export function mayCallAt(entity: Uint8Array, stopIds: StopIdBytes): boolean {
  let at = 0;
  /** The next varint, or -1 where it is cut short or too long for a tag or a length. */
  const varint = (end: number): number => {
    let value = 0;
    for (let shift = 0; shift < 28; shift += 7) {
      if (at >= end) return -1;
      const byte = entity[at++]!;
      value |= (byte & 0x7f) << shift;
      if (byte < 0x80) return value;
    }
    return -1;
  };
  /** Passes one field's value; false where it is framed wrongly. */
  const skip = (wire: number, end: number): boolean => {
    if (wire === 0) {
      while (at < end) if (entity[at++]! < 0x80) return true;
      return false;
    }
    const length = wire === 2 ? varint(end) : wire === 1 ? 8 : wire === 5 ? 4 : -1;
    at += length;
    return length >= 0 && at <= end;
  };
  /** Padding the decoder trims, or a character that may be a space in Unicode. */
  const isPadding = (byte: number): boolean => byte <= 0x20 || byte > 0x7f;
  const isWanted = (length: number): boolean => {
    if (length === 0 || isPadding(entity[at]!) || isPadding(entity[at + length - 1]!)) return true;
    const group = stopIds[ending(entity, at, length)];
    if (!group) return false;
    for (const id of group) {
      if (id.length !== length) continue;
      let index = 0;
      while (index < length && entity[at + index] === id[index]) index += 1;
      if (index === length) return true;
    }
    return false;
  };

  const end = entity.length;
  while (at < end) {
    const tag = varint(end);
    if (tag !== TRIP_UPDATE) {
      if (tag < 0 || !skip(tag & 7, end)) return true;
      continue;
    }
    const updateLength = varint(end);
    const updateEnd = at + updateLength;
    if (updateLength < 0 || updateEnd > end) return true;
    while (at < updateEnd) {
      const updateTag = varint(updateEnd);
      if (updateTag !== STOP_TIME_UPDATE) {
        if (updateTag < 0 || !skip(updateTag & 7, updateEnd)) return true;
        continue;
      }
      const callLength = varint(updateEnd);
      const callEnd = at + callLength;
      if (callLength < 0 || callEnd > updateEnd) return true;
      let namesStop = false;
      while (at < callEnd) {
        const callTag = varint(callEnd);
        if (callTag !== STOP_ID) {
          if (callTag < 0 || !skip(callTag & 7, callEnd)) return true;
          continue;
        }
        const length = varint(callEnd);
        if (length < 0 || at + length > callEnd || isWanted(length)) return true;
        namesStop = true;
        at += length;
      }
      if (!namesStop) return true;
    }
  }
  return false;
}

/** Wire tags of the length-delimited fields that lead to a stop ID. */
const TRIP_UPDATE = (3 << 3) | 2;
const STOP_TIME_UPDATE = (2 << 3) | 2;
const STOP_ID = (4 << 3) | 2;
