import { parse, serializeOuter, type DefaultTreeAdapterTypes } from "parse5";
import { stripHtml } from "./stripHtml";
import { parseWallClock } from "./wallClock";
import {
  assertClosedDocument,
  cellRouteLabels,
  isRouteNumber,
  isStopOnlyNotice,
  routeList,
  SERVICE_LOSS_CATEGORY,
  statesServiceLoss,
  STOP_NOTICE_CATEGORY,
} from "./serviceNoticeWording";
import type { DecodedFeed, GenericAlert } from "./gtfsRealtimeDecoder";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

/** Marks every calendar row so interpretation rules can address this source alone. */
const CALENDAR_CATEGORY = "Service calendar";
/** Dates are month first, as the published United States boards write them. */
const DATE = "(\\d{1,2}/\\d{1,2}/\\d{4})";
const RANGE_JOIN = "\\s*(?:-|–|to|until|through)\\s*";
const AMENDMENT_DATES = new RegExp(
  `^(?:[a-z]+,?\\s+)?${DATE}(?:${RANGE_JOIN}(?:[a-z]+,?\\s+)?${DATE})?$`,
  "iu",
);
const EFFECTIVE = new RegExp(
  `^effective\\s+(?:(immediately|until further notice)|(?:until|through|to)\\s+${DATE}|(?:from\\s+)?${DATE}(?:\\s+until further notice|${RANGE_JOIN}${DATE})?)\\s*(?:[:.].*)?$`,
  "iu",
);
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
  if (parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== date)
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

type RouteNames = Readonly<Record<string, readonly string[]>>;

const declaredRoutes = (label: string, routeNames: RouteNames) =>
  Object.entries(routeNames)
    .filter(([, aliases]) => aliases.some((alias) => alias.toLowerCase() === label.toLowerCase()))
    .map(([id]) => id);

const isRoute = (label: string, routeNames: RouteNames) =>
  isRouteNumber(label) || declaredRoutes(label, routeNames).length > 0;

function routeIds(labels: readonly string[], routeNames: RouteNames): string[] {
  const ids = labels.flatMap((label) => {
    const declared = declaredRoutes(label, routeNames);
    // An undeclared route number keeps its published scope.
    return declared.length > 0 ? declared : [label];
  });
  return [...new Set(ids)].sort();
}

/** An alert's route cell scopes it only when every item is a route. */
function routeCellIds(cell: string, routeNames: RouteNames): string[] {
  const labels = routeList(cell.replace(/\s*[/\n]\s*/gu, ", "))
    .map((label) => label.replace(/^routes?\s+/iu, "").trim())
    .filter(Boolean);
  return labels.every((label) => isRoute(label, routeNames)) ? routeIds(labels, routeNames) : [];
}

const categoryFields = (category: string) => ({ category, sourceFields: { category } });

function noticeFields(lines: readonly string[], stopNames: readonly string[], routes = "") {
  if (isStopOnlyNotice(lines, stopNames, routes))
    return { ...categoryFields(STOP_NOTICE_CATEGORY), stopScoped: true as const };
  const loss = statesServiceLoss([routes, ...lines].join("\n"));
  return categoryFields(loss ? SERVICE_LOSS_CATEGORY : CALENDAR_CATEGORY);
}

/** Reads the amendment and alert tables of a Connexionz `ServiceCalendar.aspx` page. */
export function decodeConnexionzServiceCalendar(
  html: string,
  source: string,
  now: number,
  timeZone: string,
  routeNames: RouteNames = {},
  stopNames: Readonly<Record<string, readonly string[]>> = {},
): DecodedFeed {
  const knownStops = Object.values(stopNames).flat();
  assertClosedDocument(html);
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
  const add = (key: string, alert: Omit<GenericAlert, "id" | "updatedAt">) => {
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    const id = `${source}#${key}${count > 1 ? `:${count}` : ""}`;
    alerts.push({ ...alert, id, updatedAt: now });
  };

  for (const [dateCell, serviceCell] of amendments) {
    const date = plain(dateCell!);
    const service = plain(serviceCell!);
    if (!date || !service) throw new Error("Incomplete service amendment row");
    const dates = AMENDMENT_DATES.exec(date);
    const window = dates ? period(dates[1], dates[2] ?? dates[1], timeZone) : undefined;
    if (!window) partial = true;
    add(`amendment:${date}:${service}`, {
      title: `${service} (${date})`,
      description: `Service amendment for ${date}: ${service}`,
      ...noticeFields([service], knownStops),
      routeIds: routeIds(
        cellRouteLabels(service, (label) => isRoute(label, routeNames)),
        routeNames,
      ),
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
    const scope = routeCellIds(label, routeNames);
    // A systemwide notice keeps the route cell's wording visible.
    if (scope.length === 0 && published) body.unshift(`Routes: ${published}`);
    const description = body.join("\n");
    const effective = lines.find((line) => /^effective\b/iu.test(line));
    let window: { startsAt: number; endsAt?: number } | undefined = { startsAt: 0 };
    if (effective) {
      const match = EFFECTIVE.exec(effective);
      window = !match
        ? undefined
        : match[1]
          ? { startsAt: 0 }
          : period(match[3], match[2] ?? match[4], timeZone);
    }
    if (!window) partial = true;
    add(`alert:${published}:${title}`, {
      title,
      ...(description ? { description } : {}),
      routeIds: scope,
      ...(window ?? { startsAt: 0 }),
      ...noticeFields([title, ...lines], knownStops, published),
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
