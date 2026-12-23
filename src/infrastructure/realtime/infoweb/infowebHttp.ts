import * as Schema from "effect/Schema";
import { readVendorDocument, type VendorOptions } from "../vendorDocument";
import { parseWallClock } from "../wallClock";

export const CONCURRENCY = 4;
const DAY_SECONDS = 86_400;

const Reply = Schema.Struct({ result: Schema.Tuple([Schema.Unknown]) });

/** Calls one method of the rider planner's JSON-RPC service, which needs no session. */
export async function callInfoWeb<T>(
  options: VendorOptions,
  origin: string,
  method: string,
  params: Readonly<Record<string, unknown>>,
  schema: Schema.Codec<T, unknown>,
  interval?: number,
): Promise<T> {
  const url = new URL("/InfoWeb", origin).href;
  const body = await readVendorDocument(options, url, {
    interval,
    body: { version: "1.1", method, params },
  });
  return Schema.decodeUnknownSync(schema)(Schema.decodeUnknownSync(Reply)(body).result[0]);
}

/** Asks for one stop's board. Every line that serves the stop is listed, with its remarks. */
export function boardRequest(stopId: string, times: number) {
  return {
    LinesRequest: {
      StopId: stopId,
      Radius: "0",
      GetStopTimes: "1",
      GetStopTripInfo: "0",
      NumStopTimes: String(times),
      NumTimesPerLine: "-1",
      SuppressLinesUnloadOnly: "1",
      Client: "MobileWeb",
    },
  };
}

/** `days` after the calendar date `YYYYMMDD`. */
function shiftDate(date: string, days: number): string {
  const match = /^(\d{4})(\d{2})(\d{2})$/u.exec(date);
  if (!match) throw new Error("Invalid InfoWeb date");
  const day = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days);
  return new Date(day).toISOString().slice(0, 10);
}

/** The instant the local clock shows `seconds` past midnight on `date`, or later days past 24:00. */
export function localInstant(date: string, seconds: number, timeZone: string, near?: number) {
  const day = shiftDate(date, Math.floor(seconds / DAY_SECONDS));
  const clock = new Date((seconds % DAY_SECONDS) * 1000).toISOString().slice(11, 19);
  return parseWallClock(`${day} ${clock}`, timeZone, near);
}

/**
 * Planners differ on whether a time after midnight counts from its service day or its own, so a
 * board time takes the day that puts it nearest to now.
 */
export function nearestInstant(seconds: number, timeZone: string, now: number): number {
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  })
    .format(now)
    .replaceAll("-", "");
  const nearest = [-1, 0, 1]
    .flatMap((days) => {
      // A neighbouring day may skip this clock entirely.
      try {
        const date = shiftDate(today, days).replaceAll("-", "");
        return [localInstant(date, seconds, timeZone, now)];
      } catch {
        return [];
      }
    })
    .sort((a, b) => Math.abs(a - now) - Math.abs(b - now))[0];
  if (nearest === undefined) throw new Error("Invalid InfoWeb board time");
  return nearest;
}
