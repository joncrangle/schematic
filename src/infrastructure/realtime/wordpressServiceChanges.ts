import * as Schema from "effect/Schema";
import { stripHtml } from "./stripHtml";
import { parseWallClock } from "./wallClock";

const OptionalText = Schema.optional(Schema.NullOr(Schema.String));
const Posts = Schema.Array(
  Schema.Struct({
    id: Schema.Int,
    link: OptionalText,
    title: Schema.Struct({ rendered: Schema.String }),
    acf: Schema.Struct({
      effective_date: Schema.String,
      description: Schema.String,
      service_change_expiration_date: OptionalText,
    }),
  }),
);

export const WORDPRESS_SERVICE_CHANGES_CATEGORY = "wordpress-service-changes";

/** WordPress returns ten posts unless the request asks for more. */
const DEFAULT_PAGE_SIZE = 10;

/** A title that is nothing but a route label, the only one that bounds a notice. */
const ROUTE_TITLE = /^routes?\s+(\d+[a-z]?(?:\s*(?:,|&|and)\s*\d+[a-z]?)*)$/i;
const ROUTE_MENTION = /\broutes?\s+(\d+[a-z]?(?:\s*(?:,|&|and)\s*\d+[a-z]?)*)\b/gi;
const EVERY_ROUTE =
  /\b(?:all|every|any)\s+(?:\w+\s+){0,2}(?:routes|service)\b|\bsystem[\s-]?wide\b/i;

export interface WordpressServiceChangeOptions {
  readonly timeZone: string;
  /** The request URL, whose `per_page` bounds how many posts one read can hold. */
  readonly url: string;
}

/**
 * The first instant of a `YYYYMMDD` day, or of the day after it. Null for a blank
 * bound, undefined for a value that can't be read.
 */
function dayBoundary(
  value: string | null | undefined,
  timeZone: string,
  dayAfter: boolean,
): number | null | undefined {
  const text = value?.trim();
  if (!text) return null;
  const match = /^(20\d{2})(\d{2})(\d{2})$/.exec(text);
  if (!match) return undefined;
  const [, year, month, day] = match.map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined;
  if (dayAfter) date.setUTCDate(day + 1);
  try {
    return parseWallClock(`${date.toISOString().slice(0, 10)} 00:00:00`, timeZone);
  } catch {
    return undefined;
  }
}

function routeList(list: string): string[] {
  return list.split(/\s*(?:,|&|\band\b)\s*/i).map((route) => route.toUpperCase());
}

/** The routes a post names, or undefined for the whole system. */
function postRoutes(title: string, description: string): string[] | undefined {
  const labelled = ROUTE_TITLE.exec(title);
  if (!labelled || EVERY_ROUTE.test(description)) return undefined;
  const mentioned = [...description.matchAll(ROUTE_MENTION)].flatMap((match) =>
    routeList(match[1]),
  );
  return [...new Set([...routeList(labelled[1]), ...mentioned])];
}

/**
 * Reads a WordPress REST list of `service-change` posts into generic notices. An
 * unreadable document or post throws, so it can't pass for a shorter list.
 */
export function normalizeWordpressServiceChanges(
  payload: unknown,
  options: WordpressServiceChangeOptions,
) {
  const posts = Schema.decodeUnknownSync(Posts)(payload);
  const pageSize = Number(new URL(options.url).searchParams.get("per_page") ?? DEFAULT_PAGE_SIZE);
  // A full page may have more behind it.
  let partial = !(posts.length < pageSize);
  const alerts = posts.map((post) => {
    const label = stripHtml(post.title.rendered).trim();
    const detail = stripHtml(post.acf.description).trim();
    const title = [label, detail.replaceAll("\n", " ")].filter(Boolean).join(": ");
    if (!title) throw new Error("Service change has no readable text");
    const start = dayBoundary(post.acf.effective_date, options.timeZone, false);
    const stated = dayBoundary(post.acf.service_change_expiration_date, options.timeZone, true);
    const reversed = typeof start === "number" && typeof stated === "number" && stated <= start;
    const end = reversed ? undefined : stated;
    partial ||= reversed || start === undefined || stated === undefined;
    const description = [detail, post.link?.trim()].filter(Boolean).join("\n\n");
    const routes = postRoutes(label, detail);
    return {
      id: `service-change-${post.id}`,
      title,
      ...(description ? { description } : {}),
      category: WORDPRESS_SERVICE_CHANGES_CATEGORY,
      ...(typeof start === "number" ? { start_time: new Date(start).toISOString() } : {}),
      ...(typeof end === "number" ? { expires_at: new Date(end).toISOString() } : {}),
      ...(routes ? { routes } : { affectsAllRoutes: true, agencyWide: true }),
      stopScoped: false,
    };
  });
  return { alerts, partial };
}
