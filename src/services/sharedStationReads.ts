import * as Effect from "effect/Effect";
import type { SharedStationReads, StationRead } from "~/domain/surface/sharedStationReads";
import type { SurfaceDataStoreService } from "~/infrastructure/storage/SurfaceDataStore";
import { STATION_READ_WRITE_INTERVAL_MS } from "~/infrastructure/storage/surfaceStore/stationReads";

type StationReadStore = Pick<SurfaceDataStoreService, "readStationCalls" | "writeStationCalls">;

/** One refusing isolate serves many boards, so they share a query for as long as a refusal lasts. */
const READ_REUSE_MS = 12_000;
/** A D1 row holds 2 MB. */
const MAX_CALLS_LENGTH = 1_000_000;

// Kept for the isolate: interchange boards build a new source for every request.
const writtenAt = new Map<string, number>();
const answers = new Map<string, { readonly at: number; readonly read: StationRead | undefined }>();

/** The D1 copy of an agency's last complete reads, limited to one write a minute per isolate. */
export function createSharedStationReads(
  agencyId: string,
  getStore: Effect.Effect<StationReadStore, unknown, never>,
): SharedStationReads {
  const memoKey = (boardKey: string) => `${agencyId}\u0000${boardKey}`;
  return {
    read: (boardKey) =>
      Effect.gen(function* () {
        const known = answers.get(memoKey(boardKey));
        if (known && Date.now() - known.at < READ_REUSE_MS) return known.read;
        const store = yield* getStore;
        const read = store.readStationCalls ? yield* store.readStationCalls(boardKey) : undefined;
        answers.set(memoKey(boardKey), { at: Date.now(), read });
        return read;
      }),
    write: (boardKey, read) =>
      Effect.gen(function* () {
        const last = writtenAt.get(memoKey(boardKey)) ?? -Infinity;
        if (read.readAt - last < STATION_READ_WRITE_INTERVAL_MS) return;
        if (read.calls.length > MAX_CALLS_LENGTH) return;
        writtenAt.set(memoKey(boardKey), read.readAt);
        const store = yield* getStore;
        if (store.writeStationCalls) yield* store.writeStationCalls(boardKey, read);
      }),
  };
}
