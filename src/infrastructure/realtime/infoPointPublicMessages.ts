import * as Schema from "effect/Schema";
import { stripHtml } from "./stripHtml";
import { parseWallClock } from "./wallClock";

const OptionalText = Schema.optional(Schema.NullOr(Schema.String));
const Messages = Schema.Array(
  Schema.Struct({
    MessageId: Schema.Union([Schema.Int, Schema.String]),
    Header: OptionalText,
    Message: OptionalText,
    URL: OptionalText,
    Effect: Schema.optional(Schema.Unknown),
    Routes: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
    FromDate: Schema.optional(Schema.Unknown),
    ToDate: Schema.optional(Schema.Unknown),
  }),
);
type Message = Schema.Schema.Type<typeof Messages>[number];

/** A .NET JSON date: UTC milliseconds followed by the publisher's offset. */
const DOTNET_DATE = /^\/Date\((-?\d{1,15})([+-])(\d{2})(\d{2})\)\/$/;

export interface InfoPointNoticeOptions {
  readonly timeZone: string;
  /** The agency's static route IDs, or undefined when they can't be read. */
  readonly routeIds: ReadonlySet<string> | undefined;
}

/**
 * The first instant of the published calendar day, or of the day after it. Null
 * for a bound the publisher left open, undefined for a value that can't be read.
 */
function dayBoundary(
  value: unknown,
  timeZone: string,
  dayAfter: boolean,
): number | null | undefined {
  if (value === undefined || value === null) return null;
  const match = typeof value === "string" ? DOTNET_DATE.exec(value) : null;
  if (!match) return undefined;
  const [, epoch, sign, hours, minutes] = match;
  if (Number(hours) > 14 || Number(minutes) > 59) return undefined;
  const offset = (Number(hours) * 60 + Number(minutes)) * (sign === "-" ? -60_000 : 60_000);
  const local = new Date(Number(epoch) + offset);
  const year = local.getUTCFullYear();
  // .NET's minimum and maximum dates, shifted by an offset, stand for no bound.
  if (year === 0 || year === 1 || year === 9999 || year === 10_000) return null;
  if (!(year >= 2000 && year < 9999)) return undefined;
  if (dayAfter) local.setUTCDate(local.getUTCDate() + 1);
  try {
    return parseWallClock(`${local.toISOString().slice(0, 10)} 00:00:00`, timeZone);
  } catch {
    return undefined;
  }
}

/** Whole days, so a daily clock or a date-only end never retires a running notice early. */
function period(message: Message, timeZone: string) {
  const start = dayBoundary(message.FromDate, timeZone, false);
  const end = dayBoundary(message.ToDate, timeZone, true);
  const reversed = typeof start === "number" && typeof end === "number" && end <= start;
  return {
    start: reversed ? undefined : (start ?? undefined),
    end: reversed ? undefined : (end ?? undefined),
    unreadable: reversed || start === undefined || end === undefined,
  };
}

function routeToken(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  return Number.isSafeInteger(value) ? String(value) : undefined;
}

/** A purely numeric route ID without its leading zeros, so `045` and `45` read as one route. */
function numericRouteKey(id: string): string | undefined {
  return /^\d+$/.test(id) ? id.replace(/^0+(?=\d)/, "") : undefined;
}

/** The seeded route IDs sharing each number, for an InfoPoint ID that drops a zero padding. */
function routesByNumber(known: ReadonlySet<string>): ReadonlyMap<string, readonly string[]> {
  const byNumber = new Map<string, string[]>();
  for (const id of known) {
    const key = numericRouteKey(id);
    if (key !== undefined) byNumber.set(key, [...(byNumber.get(key) ?? []), id]);
  }
  return byNumber;
}

/** The seeded ID for a listed route: an exact match, else the one ID with the same number. */
function seededRoute(
  token: string | undefined,
  known: ReadonlySet<string>,
  byNumber: ReadonlyMap<string, readonly string[]>,
): string | undefined {
  if (token === undefined || known.has(token)) return token;
  const key = numericRouteKey(token);
  const sameNumber = key === undefined ? undefined : byNumber.get(key);
  return sameNumber?.length === 1 ? sameNumber[0] : undefined;
}

/**
 * Every listed route, or undefined for the whole system: a message listing none,
 * or any route the static feed lacks, is never narrowed to the rest.
 */
function mappedRoutes(
  listed: Message["Routes"],
  known: ReadonlySet<string> | undefined,
  byNumber: ReadonlyMap<string, readonly string[]>,
): string[] | undefined {
  if (!listed?.length || !known) return undefined;
  const routes = listed.map((route) => seededRoute(routeToken(route), known, byNumber));
  return routes.every((route): route is string => route !== undefined)
    ? [...new Set(routes)]
    : undefined;
}

/**
 * Reads an Availtec InfoPoint `PublicMessages` list into generic notices. An
 * unreadable document or message throws, so it can't pass for a shorter board.
 */
export function normalizeInfoPointPublicMessages(
  payload: unknown,
  options: InfoPointNoticeOptions,
) {
  const messages = Schema.decodeUnknownSync(Messages)(payload);
  // No capture shows how a quiet board answers, so an empty list never proves one.
  let partial = messages.length === 0;
  const seen = new Map<string, number>();
  const byNumber = routesByNumber(options.routeIds ?? new Set());
  const alerts = messages.map((message) => {
    const identity = String(message.MessageId).trim();
    if (!identity) throw new Error("InfoPoint message has no identity");
    const [header, body] = [message.Header, message.Message].map((text) => {
      const raw = text?.trim() ?? "";
      return stripHtml(raw).trim() ? raw : "";
    });
    const title = header || body;
    if (!title) throw new Error("InfoPoint message has no readable text");
    const count = (seen.get(identity) ?? 0) + 1;
    seen.set(identity, count);
    const detail = body && stripHtml(body) !== stripHtml(title) ? body : "";
    const description = [detail, message.URL?.trim()].filter(Boolean).join("\n\n");
    const { start, end, unreadable } = period(message, options.timeZone);
    const routes = mappedRoutes(message.Routes, options.routeIds, byNumber);
    // Without static routes, a routed notice is wider than published until a later read.
    partial ||= unreadable || (!options.routeIds && !!message.Routes?.length);
    return {
      id: count > 1 ? `${identity}#${count}` : identity,
      title,
      ...(description ? { description } : {}),
      ...(Number.isSafeInteger(message.Effect) ? { effect: message.Effect as number } : {}),
      ...(start !== undefined ? { start_time: new Date(start).toISOString() } : {}),
      ...(end !== undefined ? { expires_at: new Date(end).toISOString() } : {}),
      ...(routes ? { routes } : { affectsAllRoutes: true, agencyWide: true }),
      // Messages select no stops, so wording never bounds one to a station.
      stopScoped: false,
    };
  });
  return { alerts, partial };
}
