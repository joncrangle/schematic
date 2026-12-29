import * as Schema from "effect/Schema";
import { parseWallClock } from "./wallClock";

/** Marks every notice so interpretation rules can address this source alone. */
const CATEGORY = "connexionz-service-alerts";
const OptionalText = Schema.optional(Schema.NullOr(Schema.String));
const Notice = Schema.Struct({
  Title: OptionalText,
  Detail: OptionalText,
  Duration: Schema.optional(Schema.Unknown),
  Routes: Schema.optional(Schema.Unknown),
});
const Document = Schema.Struct({
  Projects: Schema.Array(Schema.Struct({ Tag: Schema.Int, Alerts: Schema.Array(Notice) })),
});
type Notice = Schema.Schema.Type<typeof Notice>;

const OPEN = /^until +further +notice\.?$/iu;
/** Dates are month first, as the published United States boards write them. */
const UNTIL = /^until +([0-9]{1,2})\/([0-9]{1,2})\/([0-9]{4})\.?$/iu;

export interface ConnexionzNoticeOptions {
  /** One host serves several operators' notices; only this project's are read. */
  readonly projectTag: number;
  readonly timeZone: string;
  /** The agency's static route IDs, or undefined when they can't be read. */
  readonly routeIds: ReadonlySet<string> | undefined;
  /** The host's route `No` to static route ID, where they differ. */
  readonly routeCodes?: Readonly<Record<string, string>> | undefined;
}

/** The end of the stated last day, undefined for an open or unreadable one. */
function end(value: unknown, timeZone: string): number | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (OPEN.test(text)) return undefined;
  const match = UNTIL.exec(text);
  if (!match) return undefined;
  const [month, day, year] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  if (year < 2000 || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day)
    return undefined;
  date.setUTCDate(date.getUTCDate() + 1);
  // A skipped midnight, or the day after year 9999, is unreadable and not a failed board.
  try {
    return parseWallClock(`${date.toISOString().slice(0, 10)} 00:00:00`, timeZone);
  } catch {
    return undefined;
  }
}

/**
 * Every listed route, undefined for a notice listing none or one that can't be
 * read. Only a fully read list narrows a notice.
 */
function routes(value: unknown): string[] | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const items = (value as { Items?: unknown }).Items;
  if (!Array.isArray(items) || items.length === 0) return undefined;
  const ids = new Set<string>();
  for (const item of items) {
    const no: unknown = (item as { No?: unknown } | null)?.No;
    const id = typeof no === "string" ? no.trim() : "";
    if (!id) return undefined;
    ids.add(id);
  }
  return [...ids];
}

/**
 * The static route IDs of a notice's listed routes. A list the map only partly covers is left as
 * published, so it can't narrow to the routes that happen to be mapped.
 */
function staticRoutes(listed: string[], codes: ConnexionzNoticeOptions["routeCodes"]): string[] {
  if (!codes || !listed.every((no) => Object.hasOwn(codes, no))) return listed;
  return [...new Set(listed.map((no) => codes[no]!))];
}

/**
 * Reads one project's notices from a Connexionz `ServiceAlert` document into
 * generic notices. An unreadable document or notice throws, so it can't pass
 * for a shorter board. A bad date or route only widens a notice.
 */
export function normalizeConnexionzServiceAlerts(
  payload: unknown,
  options: ConnexionzNoticeOptions,
) {
  const notices: readonly Notice[] = Schema.decodeUnknownSync(Document)(payload)
    .Projects.filter((project) => project.Tag === options.projectTag)
    .flatMap((project) => project.Alerts);
  // No capture shows how a quiet project answers, so no notices never proves one.
  const partial = notices.length === 0;
  const seen = new Map<string, number>();
  const alerts = notices.map((notice) => {
    const detail = notice.Detail?.trim() ?? "";
    const title = notice.Title?.trim() || detail;
    if (!title) throw new Error("Connexionz notice has no readable text");
    const identity = `${options.projectTag}:${title}`;
    const count = (seen.get(identity) ?? 0) + 1;
    seen.set(identity, count);
    const endsAt = end(notice.Duration, options.timeZone);
    const numbers = routes(notice.Routes);
    const listed = numbers && staticRoutes(numbers, options.routeCodes);
    // A route the static feed lacks would leave its notice on no line at all.
    const scoped = listed?.every((id) => options.routeIds?.has(id)) ? listed : undefined;
    return {
      id: count > 1 ? `${identity}#${count}` : identity,
      title,
      ...(detail && detail !== title ? { description: detail } : {}),
      ...(endsAt !== undefined ? { expires_at: new Date(endsAt).toISOString() } : {}),
      ...(scoped ? { routes: scoped } : { affectsAllRoutes: true, agencyWide: true }),
      category: CATEGORY,
      // Notices select no stops, so wording never bounds one to a station.
      stopScoped: false,
    };
  });
  return { alerts, partial };
}
