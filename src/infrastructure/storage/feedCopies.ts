import type { D1DatabaseBinding } from "./RuntimeBindings";
import { ensureSurfaceSchema } from "./surfaceStore/schema";

/** One feed document as its host sent it. */
export interface FeedCopy {
  readonly body: Uint8Array;
  readonly readAt: number;
}

export interface FeedCopyStore {
  readonly read: (keys: readonly string[]) => Promise<ReadonlyMap<string, FeedCopy>>;
  readonly write: (key: string, copy: FeedCopy) => Promise<void>;
}

const CHUNK = 32_768;
const encode = (body: Uint8Array): string => {
  let text = "";
  for (let at = 0; at < body.length; at += CHUNK)
    text += String.fromCharCode(...body.subarray(at, at + CHUNK));
  return btoa(text);
};
const decode = (text: string): Uint8Array =>
  Uint8Array.from(atob(text), (letter) => letter.charCodeAt(0));

/** The newest copy of each feed, beside the station reads every data centre can find. */
export function makeD1FeedCopies(db: D1DatabaseBinding, agencyId: string): FeedCopyStore {
  return {
    read: async (keys) => {
      await ensureSurfaceSchema(db);
      const { results } = await db
        .prepare(
          `SELECT board_key, read_at, calls FROM station_reads
           WHERE agency_id = ? AND board_key IN (SELECT value FROM json_each(?))`,
        )
        .bind(agencyId, JSON.stringify(keys))
        .all<{ board_key: string; read_at: number; calls: string }>();
      return new Map(
        (results ?? []).map((row) => [
          row.board_key,
          { body: decode(row.calls), readAt: Number(row.read_at) },
        ]),
      );
    },
    write: async (key, { body, readAt }) => {
      await ensureSurfaceSchema(db);
      await db
        .prepare(
          `INSERT INTO station_reads (agency_id, board_key, read_at, calls) VALUES (?, ?, ?, ?)
           ON CONFLICT (agency_id, board_key) DO UPDATE SET read_at = excluded.read_at, calls = excluded.calls
           WHERE excluded.read_at > station_reads.read_at`,
        )
        .bind(agencyId, key, readAt, encode(body))
        .run();
    },
  };
}
