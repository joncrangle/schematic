import { parse, serializeOuter, type DefaultTreeAdapterTypes } from "parse5";
import { stripHtml } from "./stripHtml";
import { parseWallClock } from "./wallClock";
import {
  amendmentClauses,
  assertClosedDocument,
  isStopOnlyNotice,
  STOP_NOTICE_CATEGORY,
} from "./serviceNoticeWording";
import type { DecodedFeed, GenericAlert } from "./gtfsRealtimeDecoder";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

const AMENDMENT_CATEGORY = "Service amendment";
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
const ALL_ROUTES = /^(?:all|all routes|system ?wide)$/iu;
/** An exclusion names the routes a notice spares, so it never narrows scope to them. */
const EXCLUSION = /\b(?:except(?:ing)?|excluding|other than|with the exception of|but not)\b/iu;
/** In amendment prose, exclusion wording counts only when routes follow it. */
const ROUTE_EXCLUSION =
  /\b(?:except(?:ing)?|excluding|other than|with the exception of|but not)\s+(?:(?:for|on|of|the|all|bus)\s+){0,3}(?:routes?\s*[0-9]|[0-9]{1,3}[a-z]{0,2}(?:$|\s*[,&;.)]|\s+and\b))/iu;
const DISRUPTION =
  /\bno\s+(?:[a-z0-9&,-]+\s+){0,5}?(?:service|bus(?:es)?|routes?)\b|\b(?:cancell?[a-z]*|clos(?:ed|ures?|ing)|suspen[a-z]+|discontinu[a-z]+|detour[a-z]*|re-?rout[a-z]+|delay[a-z]*|unavailable)\b|\b(?:not|won['’]t)\s+(?:be\s+)?(?:operat|run|serv|stop)[a-z]*/iu;
const NAMED_ROUTES =
  /\broutes?\s+([0-9]{1,3}[a-z]{0,2}(?:\s*(?:,|&|\/|\band\b)\s*[0-9]{1,3}[a-z]{0,2}\b)*)\b/giu;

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

function routeIds(
  label: string,
  routeNames: Readonly<Record<string, readonly string[]>>,
): string[] {
  if (ALL_ROUTES.test(label.replace(/\s+/gu, " ")) || EXCLUSION.test(label)) return [];
  const ids = label
    .split(/\s*(?:,|&|\/|\n|\band\b)\s*/iu)
    .map((token) => token.replace(/^routes?\s+/iu, "").trim())
    .filter(Boolean)
    .flatMap((token) => {
      const lower = token.toLowerCase();
      const mapped = Object.entries(routeNames)
        .filter(([, aliases]) => aliases.some((alias) => alias.toLowerCase() === lower))
        .map(([id]) => id);
      // An undeclared label keeps its published scope rather than turning systemwide.
      return mapped.length > 0 ? mapped : [token];
    });
  return [...new Set(ids)].sort();
}

/** The routes named where an amendment states its disruption; otherwise systemwide. */
function amendmentRouteIds(
  service: string,
  routeNames: Readonly<Record<string, readonly string[]>>,
): string[] {
  const clauses = amendmentClauses(service);
  const disrupted = clauses.filter((clause) => DISRUPTION.test(clause));
  const stated = disrupted.length > 0 ? disrupted : clauses;
  if (stated.some((clause) => ROUTE_EXCLUSION.test(clause))) return [];
  const labels = stated.flatMap((clause) =>
    [...clause.matchAll(NAMED_ROUTES)].map((match) => match[1]!),
  );
  return labels.length > 0 ? routeIds(labels.join(", "), routeNames) : [];
}

const stopNoticeFields = () => ({
  category: STOP_NOTICE_CATEGORY,
  sourceFields: { category: STOP_NOTICE_CATEGORY },
  stopScoped: true as const,
});

/** Reads the amendment and alert tables of a Connexionz `ServiceCalendar.aspx` page. */
export function decodeConnexionzServiceCalendar(
  html: string,
  source: string,
  now: number,
  timeZone: string,
  routeNames: Readonly<Record<string, readonly string[]>> = {},
): DecodedFeed {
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
      description: `${AMENDMENT_CATEGORY} for ${date}: ${service}`,
      ...(isStopOnlyNotice(service)
        ? stopNoticeFields()
        : { category: AMENDMENT_CATEGORY, sourceFields: { category: AMENDMENT_CATEGORY } }),
      routeIds: amendmentRouteIds(service, routeNames),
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
    // The spared routes appear only in the route cell, so keep that wording visible.
    if (EXCLUSION.test(published)) body.unshift(`Routes: ${published}`);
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
    const stopOnly = isStopOnlyNotice(`${title}\n${description}`);
    add(`alert:${published}:${title}`, {
      title,
      ...(description ? { description } : {}),
      routeIds: routeIds(label, routeNames),
      ...(window ?? { startsAt: 0 }),
      ...(stopOnly ? stopNoticeFields() : {}),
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
