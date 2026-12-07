import { parse, serializeOuter, type DefaultTreeAdapterTypes } from "parse5";
import { stripHtml } from "./stripHtml";
import { parseWallClock } from "./wallClock";
import type { DecodedFeed, GenericAlert } from "./gtfsRealtimeDecoder";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

/** Marks every calendar row so interpretation rules can address this source alone. */
const CALENDAR_CATEGORY = "Service calendar";
const CLOSED_DOCUMENT = /<\/html\s*>(?:\s|<!--[\s\S]*?-->)*$/iu;
/** Dates are month first, as the published United States boards write them. */
const DATE = "(\\d{1,2}/\\d{1,2}/\\d{4})";
const RANGE_JOIN = "\\s*(?:-|–|to|until|through)\\s*";
const AMENDMENT_DATES = new RegExp(
  `^(?:[a-z]+,?\\s+)?${DATE}(?:${RANGE_JOIN}(?:[a-z]+,?\\s+)?${DATE})?$`,
  "iu",
);
/** Anything but punctuation after the period may revise it, so the whole line must match. */
const EFFECTIVE = new RegExp(
  `^effective\\s+(?:(immediately|until further notice)|(?:until|through|to)\\s+${DATE}|(?:from\\s+)?${DATE}(?:\\s+until further notice|${RANGE_JOIN}${DATE})?)[\\p{P}\\s]*$`,
  "iu",
);
const EFFECTIVE_MENTION = /\beffective\b/giu;
/** Wording that can outlast a stated end; it only ever holds a notice open. */
const OUTLASTS_END = /\b(?:exten(?:d|s)|continu)|\buntil\s+further\s+notice\b/iu;
/** The page script's "new" marker wraps an icon inside italics; it is not notice wording. */
const NEW_MARKER = /<i\b[^>]*>[^<]*<img\b[^>]*>[^<]*<\/i>/giu;
/**
 * Service is lost or ended: the notice keeps the category's severe rating. Wide on
 * purpose: a notice read as a detour stops pushing, so anything that may say service
 * stopped, however it is phrased, counts here.
 */
const SERVICE_LOST =
  /\b(?:no|not|never|without|cannot|unable|unavailable|[a-z]+n['’]t|cancel(?:l?ed|s|ing)?|cancellations?|suspen(?:d|ds|ded|ding|sions?)|clos(?:ed|es|ing|ures?)|(?:will|to|shall)\s+close|out[\s-]+of[\s-]+service|discontinu(?:e|es|ed|ing|ation)|shuts?[\s-]?down|shutting\s+down|halt(?:s|ed|ing)?|terminat(?:e|es|ed|ing|ion)|stopp(?:ed|ing\s+(?:service|running|operat(?:e|es|ed|ing)))|stops?\s+(?:service|running|operat(?:e|es|ed|ing))|(?:ends?|ended|ending)\s+(?:early|service|operations?)|(?:lines?|routes?|buses|service)\s+(?:stops?|ends?|ending|ended)|ceas(?:e|es|ed|ing)|paus(?:e|es|ed|ing)|on\s+hold|interrupt(?:ed|s|ion|ions)?|withdr(?:aw|awn|ew|aws|awal)|abandon(?:ed|s)?|curtail(?:ed|s|ment)?|inoperative|eliminat(?:e|es|ed|ion))\b/iu;
/** Service still runs, changed: a detour, construction or a closed stop. */
const SERVICE_CHANGED_SOURCE =
  "\\b(?:detour(?:s|ed)?|re-?rout(?:e|es|ed|ing)|construction|road\\s?work|road\\s+closures?|stop\\s+closures?|closed\\s+stops?|stops?\\s+(?:(?:is|are)\\s+)?(?:closed|out\\s+of\\s+service|relocated|moved)|nearest\\s+(?:available\\s+)?stop)\\b";
const SERVICE_CHANGED = new RegExp(SERVICE_CHANGED_SOURCE, "iu");
const SERVICE_CHANGED_ALL = new RegExp(SERVICE_CHANGED_SOURCE, "giu");
/** A notice for the whole network keeps its published words over any route it also names. */
const WHOLE_NETWORK =
  /\b(?:(?:all|every|any)\s+(?:[a-z'-]+\s+){0,3}(?:routes?|lines?|buses|bus|services?|trips|runs)|system[- ]?wide|network[- ]?wide|city[- ]?wide|(?:entire|whole)\s+(?:[a-z]+\s+)?(?:system|network|fleet|service)|rest\s+of\s+(?:the\s+)?(?:system|network|routes|lines|buses|service)|other\s+(?:routes?|lines?|buses|services?))\b/iu;
const ROUTE_INTRODUCER = /\b(?:routes?|rts?)\b\.?/giu;
/** A full stop after the introducer ("Rt. 5") belongs to it, not to a sentence end. */
const INTRODUCER_STOP = /\b(rts?|routes?)\./giu;
/** Where one statement ends and the next begins. A route list is masked out first. */
const CLAUSE_END = /[,;:.!?\n–—…]|\s-\s|\b(?:and|but|while|so|though|however|as)\b/giu;
const MASK = "\u0001";
const LIST_SEPARATOR =
  /^[ \t]*(?:,|&|\/|\+|;|and\b|or\b|plus\b|along\s+with\b|as\s+well\s+as\b)(?:[ \t]*(?:,|&|\/|\+|and\b|or\b|plus\b))*/iu;
/** A route token is no route when a time or a full date continues it. */
const CLOCK_OR_DATE = /^(?:[:.][0-9]|\/[0-9]{1,2}\/[0-9]|\s*[ap]\.?m\b)/iu;
/** "7-12", "7 to 12" and "7 through 12" name routes this reader cannot enumerate. */
const RANGE_MARK = /^[ \t]*(?:[-\u2010-\u2015\u2212]|to\b|through\b|thru\b)[ \t]*/iu;
/** A number or code the agency does not declare, or the start of one: more routes than were read. */
const ROUTE_LIKE = /^[ \t#]*(?:\p{L}{0,3}[0-9]|\p{Lu}(?![\p{L}\p{N}]))/u;
const ROUTE_FILLER = /^[ \t]*(?:the|also|both)\s+/iu;
const routeLike = (rest: string) => ROUTE_LIKE.test(rest.replace(ROUTE_FILLER, ""));

type RouteNames = Readonly<Record<string, readonly string[]>>;
interface RouteToken {
  readonly text: string;
  readonly ids: readonly string[];
  readonly exact: boolean;
}

/** Longest first, so "Peak 1" is read before "1". A one-letter token must match its own case. */
function routeTokens(routeNames: RouteNames): readonly RouteToken[] {
  const found = new Map<string, { text: string; ids: string[]; exact: boolean }>();
  for (const [id, names] of Object.entries(routeNames)) {
    for (const name of [id, ...names]) {
      const text = name.trim().replace(/\s+/gu, " ");
      if (!text) continue;
      const exact = /^\p{L}$/u.test(text);
      const key = exact ? text : text.toLowerCase();
      const entry = found.get(key) ?? { text: key, ids: [], exact };
      if (!entry.ids.includes(id)) entry.ids.push(id);
      found.set(key, entry);
    }
  }
  return [...found.values()].sort((a, b) => b.text.length - a.text.length);
}

function continuesAsRange(tail: string): boolean {
  const mark = RANGE_MARK.exec(tail);
  if (!mark) return false;
  const target = tail.slice(mark[0].length);
  const end = /^[0-9]{1,3}/u.exec(target) ?? /^\p{Lu}(?![\p{L}\p{N}])/u.exec(target);
  if (!end) return false;
  const after = target.slice(end[0].length);
  return !/^[\p{L}\p{N}]/u.test(after) && !CLOCK_OR_DATE.test(after);
}

interface RouteLists {
  readonly ids: string[];
  /** Where each explicit list sits in the text, as start and end offsets. */
  readonly spans: (readonly [number, number])[];
}
const UNREAD: RouteLists = { ids: [], spans: [] };

/**
 * Only an explicit `Route`/`Routes`/`Rt` list names routes, never a bare number in prose.
 * A list this cannot read to its end names none, so the notice stays systemwide.
 */
function readRouteLists(text: string, tokens: readonly RouteToken[]): RouteLists {
  const ids = new Set<string>();
  const spans: [number, number][] = [];
  for (const introducer of text.matchAll(ROUTE_INTRODUCER)) {
    let position = introducer.index + introducer[0].length;
    let listed = false;
    let end = position;
    for (;;) {
      while (/[ \t#:]/u.test(text[position] ?? "")) position += 1;
      const rest = text.slice(position);
      const token = tokens.find((candidate) => {
        const head = rest.slice(0, candidate.text.length);
        if ((candidate.exact ? head : head.toLowerCase()) !== candidate.text) return false;
        const after = rest.slice(candidate.text.length);
        return !/^[\p{L}\p{N}]/u.test(after) && !CLOCK_OR_DATE.test(after);
      });
      if (!token) {
        // A route after a joiner that is not declared leaves the list unread to its end.
        if (listed && routeLike(rest)) return UNREAD;
        break;
      }
      for (const id of token.ids) ids.add(id);
      position += token.text.length;
      end = position;
      listed = true;
      const separator = LIST_SEPARATOR.exec(text.slice(position));
      if (!separator) {
        const tail = text.slice(position);
        if (continuesAsRange(tail) || routeLike(tail)) return UNREAD;
        break;
      }
      position += separator[0].length;
    }
    if (listed) spans.push([introducer.index, end]);
  }
  return { ids: [...ids].sort(), spans };
}

/** Service is lost: a detour or a closed stop beside it does not make the notice a detour. */
const serviceLost = (text: string) => SERVICE_LOST.test(text.replace(SERVICE_CHANGED_ALL, " "));

/**
 * A notice narrows to the routes it lists, unless some statement in it says service is
 * lost without touching a list: that statement may concern every route.
 */
function scopedRouteIds(text: string, tokens: readonly RouteToken[]): string[] {
  const words = text.replace(INTRODUCER_STOP, "$1");
  const { ids, spans } = readRouteLists(words, tokens);
  if (ids.length === 0) return ids;
  let masked = words;
  for (const [start, end] of spans)
    masked = masked.slice(0, start) + MASK.repeat(end - start) + masked.slice(end);
  const bounds = [...masked.matchAll(CLAUSE_END)].map((found) => [
    found.index,
    found.index + found[0].length,
  ]);
  let from = 0;
  for (const [end, next] of [...bounds, [words.length, words.length]] as [number, number][]) {
    if (serviceLost(words.slice(from, end)) && !masked.slice(from, end).includes(MASK)) return [];
    from = next;
  }
  return ids;
}

function elements(node: Node, tagName: string, found: Element[] = []): Element[] {
  if ("tagName" in node && node.tagName === tagName) found.push(node);
  if ("childNodes" in node) for (const child of node.childNodes) elements(child, tagName, found);
  return found;
}

const plain = (node: Node) => stripHtml(serializeOuter(node)).replace(/\s+/gu, " ").trim();
const cells = (row: Element, tagName: string) =>
  row.childNodes.filter((node): node is Element => "tagName" in node && node.tagName === tagName);

/** A table is read only when its rows, or the publisher's empty marker, account for it. */
function tableRows(
  tables: readonly Element[],
  className: string,
  headings: readonly [string, string],
  emptyMarker: RegExp,
): Element[][] {
  const matches = tables.filter((table) =>
    table.attrs.some(
      (attr) => attr.name === "class" && attr.value.split(/\s+/u).includes(className),
    ),
  );
  if (matches.length !== 1) throw new Error(`Missing service calendar table: ${className}`);
  const table = matches[0]!;
  const header = elements(table, "th").map(plain);
  if (header.join("|") !== headings.join("|"))
    throw new Error(`Unrecognized service calendar columns: ${className}`);
  const footers = elements(table, "tfoot");
  const footerRows = new Set(footers.flatMap((footer) => elements(footer, "tr")));
  const rows = elements(table, "tr")
    .filter((row) => !footerRows.has(row))
    .map((row) => cells(row, "td"))
    .filter((row) => row.length > 0);
  const footer = footers.map(plain).join(" ").trim();
  if (rows.length === 0 ? !emptyMarker.test(footer) : footer !== "")
    throw new Error(`Unrecognized service calendar board: ${className}`);
  if (rows.some((row) => row.length !== 2)) throw new Error("Incomplete service calendar row");
  return rows;
}

/** Local midnight opening the stated day, or closing it when `after` is set. */
function day(value: string, timeZone: string, after = false): number {
  const [month, date, year] = value.split("/").map(Number) as [number, number, number];
  const parsed = new Date(Date.UTC(year, month - 1, date));
  if (year < 2000 || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== date)
    throw new Error("Invalid service calendar date");
  if (after) parsed.setUTCDate(parsed.getUTCDate() + 1);
  return parseWallClock(`${parsed.toISOString().slice(0, 10)} 00:00:00`, timeZone);
}

function period(
  start: string | undefined,
  end: string | undefined,
  timeZone: string,
): { startsAt: number; endsAt?: number } | undefined {
  try {
    const startsAt = start === undefined ? 0 : day(start, timeZone);
    if (end === undefined) return { startsAt };
    const endsAt = day(end, timeZone, true);
    return endsAt > startsAt ? { startsAt, endsAt } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads the amendment and alert tables of a Connexionz `ServiceCalendar.aspx` page.
 * A notice is systemwide unless its wording names routes the agency declares in
 * `routeNames` in an explicit route list. No stop is read from free text.
 */
export function decodeConnexionzServiceCalendar(
  html: string,
  source: string,
  now: number,
  timeZone: string,
  routeNames: RouteNames = {},
): DecodedFeed {
  const tokens = routeTokens(routeNames);
  // A page cut off in transit lacks its closing tag and must not read as complete.
  if (!CLOSED_DOCUMENT.test(html)) throw new Error("Truncated service page");
  if (html.match(/<table\b/giu)?.length !== html.match(/<\/table\s*>/giu)?.length)
    throw new Error("Truncated service calendar table");
  const tables = elements(parse(html), "table");
  const amendments = tableRows(
    tables,
    "tableAmendment",
    ["Date", "Service"],
    /^no service amendments at present\.?$/iu,
  );
  const notices = tableRows(
    tables,
    "tableAlert",
    ["Routes", "Detail"],
    /^no service alerts at present\.?$/iu,
  );
  const alerts: GenericAlert[] = [];
  const seen = new Map<string, number>();
  let partial = false;
  const add = (
    key: string,
    alert: Pick<GenericAlert, "title" | "description" | "startsAt" | "endsAt">,
    reads = false,
  ) => {
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    const id = `${source}#${key}${count > 1 ? `:${count}` : ""}`;
    // A changed service day on the amendments table is a whole-network matter.
    const text = reads ? `${alert.title}\n${alert.description ?? ""}` : "";
    const routeIds = reads && !WHOLE_NETWORK.test(text) ? scopedRouteIds(text, tokens) : [];
    const changed = reads && !serviceLost(text) && SERVICE_CHANGED.test(text);
    alerts.push({
      ...alert,
      id,
      routeIds,
      ...(changed ? { effect: "DETOUR" } : {}),
      stopScoped: false,
      category: CALENDAR_CATEGORY,
      sourceFields: { category: CALENDAR_CATEGORY },
      updatedAt: now,
    });
  };

  for (const [dateCell, serviceCell] of amendments) {
    const date = plain(dateCell!);
    const service = plain(serviceCell!);
    if (!date || !service) throw new Error("Incomplete service amendment row");
    const dates = AMENDMENT_DATES.exec(date);
    let window = dates ? period(dates[1], dates[2] ?? dates[1], timeZone) : undefined;
    if (OUTLASTS_END.test(service)) window = undefined;
    if (!window) partial = true;
    add(`amendment:${date}:${service}`, {
      title: `${service} (${date})`,
      description: `Service amendment for ${date}: ${service}`,
      ...(window ?? { startsAt: 0 }),
    });
  }

  for (const [routeCell, detailCell] of notices) {
    const label = stripHtml(serializeOuter(routeCell!)).trim();
    const detail = serializeOuter(detailCell!).replace(NEW_MARKER, "");
    const lines = stripHtml(detail)
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const bold = elements(detailCell!, "b")[0];
    const headline = bold ? plain(bold) : "";
    const title =
      headline && !/^effective\b/iu.test(headline)
        ? headline
        : (lines.find((line) => !/^effective\b/iu.test(line)) ?? lines[0]);
    if (!title) throw new Error("Incomplete service alert row");
    const titleLine = lines.indexOf(title);
    const published = label.replace(/\s+/gu, " ");
    const body = lines.filter((_, index) => index !== titleLine);
    // The route cell stays visible as wording, without scoping the notice.
    if (published) body.unshift(`Routes: ${published}`);
    const description = body.join("\n");
    const effective = lines.find((line) => /^effective\b/iu.test(line));
    let window: { startsAt: number; endsAt?: number } | undefined = { startsAt: 0 };
    if (effective) {
      const wording = lines.join(" ");
      // A second mention may restate the period, so neither one is trusted.
      const match =
        wording.match(EFFECTIVE_MENTION)?.length === 1 ? EFFECTIVE.exec(effective) : null;
      window = !match
        ? undefined
        : match[1]
          ? { startsAt: 0 }
          : period(match[3], match[2] ?? match[4], timeZone);
      if (window?.endsAt !== undefined && OUTLASTS_END.test(wording)) window = undefined;
    }
    if (!window) partial = true;
    add(
      `alert:${published}:${title}`,
      {
        title,
        ...(description ? { description } : {}),
        ...(window ?? { startsAt: 0 }),
      },
      true,
    );
  }

  return {
    header: { version: "connexionz-service-calendar", timestamp: now },
    tripUpdates: [],
    vehiclePositions: [],
    alerts,
    ...(partial ? { partial: true } : {}),
  };
}
