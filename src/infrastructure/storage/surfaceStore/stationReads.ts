import * as Effect from "effect/Effect";
import type { StationRead } from "~/domain/surface/sharedStationReads";
import type { D1DatabaseBinding } from "../RuntimeBindings";
import { ensureSurfaceSchema } from "./schema";

/** Data centres that answer at the same time still write the row once per interval. */
export const STATION_READ_WRITE_INTERVAL_MS = 60_000;

/** One agency's last complete station reads, kept where every data centre can find them. */
export function makeD1StationReads(db: D1DatabaseBinding, agencyId: string) {
  return {
    readStationCalls: (boardKey: string) =>
      Effect.tryPromise(async (): Promise<StationRead | undefined> => {
        await ensureSurfaceSchema(db);
        const row = await db
          .prepare("SELECT read_at, calls FROM station_reads WHERE agency_id = ? AND board_key = ?")
          .bind(agencyId, boardKey)
          .first<{ read_at: number; calls: string }>();
        return row ? { readAt: Number(row.read_at), calls: row.calls } : undefined;
      }),
    writeStationCalls: (boardKey: string, read: StationRead) =>
      Effect.tryPromise(async () => {
        await ensureSurfaceSchema(db);
        await db
          .prepare(
            `INSERT INTO station_reads (agency_id, board_key, read_at, calls) VALUES (?, ?, ?, ?)
             ON CONFLICT (agency_id, board_key) DO UPDATE SET read_at = excluded.read_at, calls = excluded.calls
             WHERE excluded.read_at >= station_reads.read_at + ${STATION_READ_WRITE_INTERVAL_MS}`,
          )
          .bind(agencyId, boardKey, read.readAt, read.calls)
          .run();
      }),
  };
}
