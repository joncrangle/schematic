import { createStaticFeedIdentity, type FeedIdentity } from "./feedIdentity";
import * as Data from "effect/Data";
// Downloads are held whole in memory, so this stays near twice the largest metro archive.
export const GTFS_MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
// Zip-bomb guard with headroom for large metro stop_times.txt; entries are streamed, never held whole.
export const GTFS_MAX_EXPANDED_ENTRY_BYTES = 1024 * 1024 * 1024;
export const GTFS_MAX_CSV_RECORD_BYTES = 1024 * 1024;

/** A published archive that cannot be used; `reason` is safe to log. */
export class GtfsArchiveError extends Data.TaggedError("GtfsArchiveError")<{
  readonly reason: string;
}> {
  override get message(): string {
    return this.reason;
  }
}

const invalid = (reason: string) => new GtfsArchiveError({ reason });

/** For platform parsers, whose own errors on corrupt bytes are untyped. */
function asArchiveError(error: unknown): never {
  if (error instanceof GtfsArchiveError || error instanceof EmptyGtfsEntryError) throw error;
  throw invalid(`Invalid GTFS archive (${error instanceof Error ? error.name : "Error"})`);
}

export class EmptyGtfsEntryError extends Data.TaggedError("EmptyGtfsEntryError")<{
  readonly entryName: string;
}> {
  override get message(): string {
    return `Required GTFS entry ${this.entryName} is empty`;
  }
}

export function assertGtfsArchiveSize(size: number): void {
  if (!Number.isSafeInteger(size) || size < 0 || size > GTFS_MAX_ARCHIVE_BYTES)
    throw invalid("GTFS archive exceeds the compressed byte limit");
}

async function releaseReader(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  try {
    await reader.cancel();
  } catch {
    // Cancellation must not replace the download or validation error.
  } finally {
    reader.releaseLock();
  }
}

/** Content-Length is only an early hint; count all actual bytes before retaining each chunk. */
export async function readGtfsArchiveResponse(
  response: Response,
  maxBytes = GTFS_MAX_ARCHIVE_BYTES,
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > GTFS_MAX_ARCHIVE_BYTES)
    throw new Error("Invalid GTFS archive byte limit");
  const reader = response.body?.getReader();
  try {
    if (response.headers.get("content-type")?.toLowerCase().includes("text/html"))
      throw invalid("GTFS archive endpoint returned HTML");
    const length = response.headers.get("content-length")?.trim();
    if (length && /^\d+$/.test(length) && Number(length) > maxBytes)
      throw invalid("GTFS archive exceeds the compressed byte limit");
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader) {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (chunk.value.byteLength > maxBytes - size)
          throw invalid("GTFS archive exceeds the compressed byte limit");
        size += chunk.value.byteLength;
        chunks.push(chunk.value);
      }
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  } finally {
    if (reader) await releaseReader(reader);
  }
}

const ARCHIVE_ATTEMPTS = 3;

/**
 * Downloads an archive, asking again while it won't open: some hosts end a download early and
 * still report success. A refused request is not repeated; its response comes back without bytes.
 */
export async function downloadGtfsArchive(
  request: () => Promise<Response>,
): Promise<{ readonly response: Response; readonly bytes?: Uint8Array }> {
  for (let attempt = 1; ; attempt++) {
    const response = await request();
    if (!response.ok) return { response };
    const bytes = await readGtfsArchiveResponse(response);
    try {
      readGtfsArchive(bytes);
      return { response, bytes };
    } catch (error) {
      if (attempt === ARCHIVE_ATTEMPTS) throw error;
    }
  }
}

interface ZipEntry {
  readonly bytes: Uint8Array;
  readonly method: number;
  readonly size: number;
  readonly crc: number;
}

/** Read the central directory, retaining compressed slices rather than expanded files. */
export interface GtfsArchive extends ReadonlyMap<string, ZipEntry> {
  readonly identity?: (field: string, value: string) => string;
  /** Published stop ids by the code that replaces them, read once per archive. */
  readonly stopCodes?: () => Promise<ReadonlyMap<string, string>>;
}
export function readGtfsArchive(bytes: Uint8Array, identity?: FeedIdentity): GtfsArchive {
  let entries: Map<string, ZipEntry>;
  try {
    entries = readZipEntries(bytes);
  } catch (error) {
    asArchiveError(error);
  }
  if (identity?.stopIdField !== "stop_code")
    return Object.assign(entries, { identity: createStaticFeedIdentity(identity) });
  let codes: Promise<ReadonlyMap<string, string>> | undefined;
  const published = new Map(entries);
  return Object.assign(entries, {
    identity: createStaticFeedIdentity(identity),
    stopCodes: () => (codes ??= readStopCodes(published)),
  });
}

/** Each stop's replacement id. A stop without a code keeps its own, and no two may share one. */
async function readStopCodes(archive: GtfsArchive): Promise<ReadonlyMap<string, string>> {
  const codes = new Map<string, string>();
  const taken = new Set<string>();
  await processArchiveCsv(archive, "stops.txt", ["stop_id", "stop_code"], (get) => {
    const id = get("stop_code") || get("stop_id");
    if (taken.has(id)) throw invalid(`GTFS stop code names several stops: ${id}`);
    taken.add(id);
    codes.set(get("stop_id"), id);
  });
  return codes;
}

function readZipEntries(bytes: Uint8Array): Map<string, ZipEntry> {
  assertGtfsArchiveSize(bytes.byteLength);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (
      view.getUint32(i, true) === 0x06054b50 &&
      i + 22 + view.getUint16(i + 20, true) <= bytes.length &&
      // Accept publisher trailers only after a footer whose directory ends here.
      view.getUint32(i + 16, true) + view.getUint32(i + 12, true) === i
    ) {
      end = i;
      break;
    }
  }
  if (end < 0) throw invalid("Invalid GTFS ZIP directory");
  if (view.getUint16(end + 4, true) || view.getUint16(end + 6, true))
    throw invalid("Multi-disk ZIP is unsupported");
  let pos = view.getUint32(end + 16, true);
  const entries = new Map<string, ZipEntry>();
  const count = view.getUint16(end + 10, true);
  const needed = new Set([
    "agency.txt",
    "routes.txt",
    "trips.txt",
    "stop_times.txt",
    "shapes.txt",
    "stops.txt",
    "calendar.txt",
    "calendar_dates.txt",
    "frequencies.txt",
  ]);
  for (let i = 0; i < count; i++) {
    if (view.getUint32(pos, true) !== 0x02014b50) throw invalid("Invalid GTFS ZIP entry");
    const nameLength = view.getUint16(pos + 28, true);
    const name = new TextDecoder().decode(bytes.subarray(pos + 46, pos + 46 + nameLength));
    if (needed.has(name)) {
      if (entries.has(name)) throw invalid(`Duplicate ZIP entry ${name}`);
      if (view.getUint16(pos + 8, true) & 1) throw invalid("Encrypted ZIP is unsupported");
      const method = view.getUint16(pos + 10, true);
      if (method !== 0 && method !== 8) throw invalid(`Unsupported ZIP compression ${method}`);
      let compressedSize = view.getUint32(pos + 20, true);
      let size = view.getUint32(pos + 24, true);
      let offset = view.getUint32(pos + 42, true);
      if ([compressedSize, size, offset].includes(0xffffffff)) {
        const extraStart = pos + 46 + nameLength,
          extraEnd = extraStart + view.getUint16(pos + 30, true);
        if (extraEnd > bytes.length) throw invalid("Truncated ZIP64 metadata");
        let found = false;
        for (let extra = extraStart; extra + 4 <= extraEnd;) {
          const kind = view.getUint16(extra, true),
            length = view.getUint16(extra + 2, true),
            limit = extra + 4 + length;
          if (limit > extraEnd) throw invalid("Truncated ZIP64 metadata");
          if (kind === 1) {
            let field = extra + 4;
            const value = () => {
              if (field + 8 > limit) throw invalid("Missing ZIP64 field");
              const number = view.getBigUint64(field, true);
              field += 8;
              if (number > BigInt(Number.MAX_SAFE_INTEGER))
                throw invalid("ZIP64 field exceeds safe byte bounds");
              return Number(number);
            };
            if (size === 0xffffffff) size = value();
            if (compressedSize === 0xffffffff) compressedSize = value();
            if (offset === 0xffffffff) offset = value();
            found = true;
            break;
          }
          extra = limit;
        }
        if (!found) throw invalid("Missing ZIP64 metadata");
      }
      if (size > GTFS_MAX_EXPANDED_ENTRY_BYTES)
        throw invalid(`GTFS expanded entry exceeds the byte limit: ${name}`);
      if (view.getUint32(offset, true) !== 0x04034b50) throw invalid("Invalid ZIP local header");
      const start =
        offset + 30 + view.getUint16(offset + 26, true) + view.getUint16(offset + 28, true);
      if (start + compressedSize > pos) throw invalid("Truncated GTFS ZIP entry");
      entries.set(name, {
        bytes: bytes.subarray(start, start + compressedSize),
        method,
        size,
        crc: view.getUint32(pos + 16, true),
      });
    }
    pos += 46 + nameLength + view.getUint16(pos + 30, true) + view.getUint16(pos + 32, true);
  }
  for (const name of ["routes.txt", "trips.txt", "stop_times.txt", "stops.txt"]) {
    const entry = entries.get(name);
    if (!entry) throw invalid(`Missing GTFS entry ${name}`);
    if (entry.size === 0) throw new EmptyGtfsEntryError({ entryName: name });
  }
  return entries;
}

const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 255]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function parseCsvLine(line: string): string[] {
  const result: string[] = [];
  let current = "",
    quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (quoted && line[i + 1] === '"') {
        current += '"';
        i++;
      } else quoted = !quoted;
    } else if (c === "," && !quoted) {
      result.push(current.trim());
      current = "";
    } else current += c;
  }
  if (quoted) throw invalid("Unterminated GTFS CSV field");
  result.push(current.trim());
  return result;
}

/** Never turn stop_times.txt into a whole-file string. Validate the ZIP CRC before mutation. */
export async function processArchiveCsv(
  archive: GtfsArchive,
  name: string,
  requiredColumns: readonly string[],
  onRow: (get: (column: string) => string) => void,
  /** Only stops.txt with a leading stop_id may skip unreferenced rows before width validation. */
  isRelevantStop?: (stopId: string) => boolean,
): Promise<void> {
  const entry = archive.get(name);
  if (!entry) throw invalid(`Missing GTFS entry ${name}`);
  if (entry.size > GTFS_MAX_EXPANDED_ENTRY_BYTES)
    throw invalid(`GTFS expanded entry exceeds the byte limit: ${name}`);
  const stopCodes = await archive.stopCodes?.();
  const identify = (column: string, value: string): string => {
    const named =
      stopCodes && (column === "stop_id" || column === "parent_station")
        ? (stopCodes.get(value) ?? value)
        : value;
    return archive.identity?.(column, named) ?? named;
  };
  let stream = new Blob([new Uint8Array(entry.bytes)]).stream();
  if (entry.method === 8) stream = stream.pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "",
    headers: string[] | undefined;
  let crc = 0xffffffff,
    size = 0,
    recordBytes = 0;
  const decode = (chunk?: Uint8Array) => {
    try {
      return decoder.decode(chunk, { stream: chunk !== undefined });
    } catch (error) {
      asArchiveError(error);
    }
  };
  const line = (text: string) => {
    if (!text.trim()) return;
    const row = parseCsvLine(text.trim());
    if (!headers) {
      headers = row;
      for (const column of requiredColumns)
        if (!headers.includes(column)) throw invalid(`Missing ${column} in ${name}`);
    } else {
      if (
        name === "stops.txt" &&
        headers[0] === "stop_id" &&
        isRelevantStop &&
        !isRelevantStop(identify("stop_id", row[0]))
      )
        return;
      if (row.length !== headers.length) throw invalid(`Invalid CSV row in ${name}`);
      const columns = headers;
      onRow((column) => identify(column, row[columns.indexOf(column)] ?? ""));
    }
  };
  try {
    while (true) {
      const chunk = await reader.read().catch(asArchiveError);
      if (chunk.done) break;
      if (chunk.value.byteLength > GTFS_MAX_EXPANDED_ENTRY_BYTES - size)
        throw invalid(`GTFS expanded entry exceeds the byte limit: ${name}`);
      if (chunk.value.byteLength > entry.size - size)
        throw invalid(`Invalid GTFS ZIP payload ${name}: expanded bytes exceed declared size`);
      size += chunk.value.byteLength;
      for (const byte of chunk.value) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
      let start = 0;
      while (start < chunk.value.byteLength) {
        const newline = chunk.value.indexOf(10, start);
        const end = newline < 0 ? chunk.value.byteLength : newline;
        if (end - start > GTFS_MAX_CSV_RECORD_BYTES - recordBytes)
          throw invalid(`GTFS CSV record exceeds the byte limit: ${name}`);
        recordBytes += end - start;
        // Decode only a bounded physical record segment, retaining partial UTF-8 across chunks.
        const next = newline < 0 ? end : end + 1;
        const text = decode(chunk.value.subarray(start, next));
        if (newline < 0) pending += text;
        else {
          line(pending + text.slice(0, -1));
          pending = "";
          recordBytes = 0;
        }
        start = next;
      }
    }
    line(pending + decode());
    if (!headers || size !== entry.size || (crc ^ 0xffffffff) >>> 0 !== entry.crc)
      throw invalid(`Invalid GTFS ZIP payload ${name}`);
  } finally {
    await releaseReader(reader);
  }
}
