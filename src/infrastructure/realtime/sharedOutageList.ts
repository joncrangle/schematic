import { Effect } from "effect";
import * as Schema from "effect/Schema";
import type { SharedStationReads, StationRead } from "~/domain/surface/sharedStationReads";
import { logger } from "~/infrastructure/logging/logger";

const MAX_AGE_MS = 24 * 3_600_000;
/** An unchanged list is stored again this often, so it can't expire while it still reads. */
const RENEW_MS = 6 * 3_600_000;

/** Another instance may have stored a different list since, so the row is read again this often. */
const RECHECK_MS = 3_600_000;

/** What this instance last saw stored, and when, so an unchanged list seldom costs a query. */
const seen = new Map<string, { readonly at: number; readonly read: StationRead }>();

const Alerts = Schema.fromJsonString(Schema.Array(Schema.Record(Schema.String, Schema.Unknown)));

/** An outage list's last good read, kept where every data centre can find it. */
export function sharedOutageList(agencyId: string, url: string, reads: SharedStationReads) {
  const key = `outages:${url}`;
  const memoKey = `${agencyId}\u0000${key}`;
  const quietly = <T>(work: Effect.Effect<T, unknown>) =>
    work.pipe(
      Effect.catch((cause) =>
        Effect.sync(() => {
          logger.warn(`${agencyId} shared outage list unavailable`, {
            agencyId,
            cause: cause instanceof Error ? cause.name : "unknown",
          });
          return undefined;
        }),
      ),
    );
  return {
    /** The last good list, or nothing once it is a day old. */
    read: (now: number) =>
      quietly(
        Effect.gen(function* () {
          const read = yield* reads.read(key);
          if (!read || now - read.readAt > MAX_AGE_MS) return undefined;
          const alerts = yield* Schema.decodeUnknownEffect(Alerts)(read.calls);
          return { readAt: read.readAt, alerts };
        }),
      ),
    /** Stores a list that changed. A data centre holding an older read never replaces a newer one. */
    write: (alerts: unknown, readAt: number) => {
      const calls = JSON.stringify(alerts);
      const isStored = (read: StationRead | undefined) =>
        read !== undefined &&
        (read.readAt >= readAt || (read.calls === calls && readAt - read.readAt < RENEW_MS));
      return quietly(
        Effect.gen(function* () {
          const last = seen.get(memoKey);
          if (last && readAt - last.at < RECHECK_MS && isStored(last.read)) return;
          const read = yield* reads.read(key);
          if (read) seen.set(memoKey, { at: readAt, read });
          if (!isStored(read)) yield* reads.write(key, { readAt, calls });
        }),
      );
    },
  };
}
