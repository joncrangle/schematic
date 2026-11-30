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
 * Free text is never read for route or stop scope, so every notice stays systemwide.
 */
export function decodeConnexionzServiceCalendar(
  html: string,
  source: string,
  now: number,
  timeZone: string,
): DecodedFeed {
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
  ) => {
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    const id = `${source}#${key}${count > 1 ? `:${count}` : ""}`;
    alerts.push({
      ...alert,
      id,
      routeIds: [],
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
    add(`alert:${published}:${title}`, {
      title,
      ...(description ? { description } : {}),
      ...(window ?? { startsAt: 0 }),
    });
  }

  return {
    header: { version: "connexionz-service-calendar", timestamp: now },
    tripUpdates: [],
    vehiclePositions: [],
    alerts,
    ...(partial ? { partial: true } : {}),
  };
}
