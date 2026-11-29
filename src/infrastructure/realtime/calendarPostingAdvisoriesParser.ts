import { parse, serializeOuter, type DefaultTreeAdapterTypes } from "parse5";
import { stripHtml } from "./stripHtml";
import { parseWallClock } from "./wallClock";
import type { DecodedFeed, GenericAlert } from "./gtfsRealtimeDecoder";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];
const ENTRY_ID = /[?&]calendar_entry_id=(\d+)(?:&|$)/u;
const ROUTE = /[?&]route=([^&#]+)/u;
const MANIFEST = /^\s*(?:\d+\s*,\s*)+$/u;
const BLOCKS = new Set(["br", "div", "li", "ol", "p", "ul"]);
const ROUTE_LAYOUT = new Set(["table", "tbody", "td", "tr"]);
const STAMP = /^[A-Za-z]{3}, ([A-Za-z]+) (\d{1,2}) (\d{1,2}):(\d{2}) ([AP])M (\d{4})$/u;

const isElement = (node: Node): node is Element => "tagName" in node;
const children = (node: Node): readonly Node[] => ("childNodes" in node ? node.childNodes : []);
const childElements = (node: Node, tag: string): Element[] =>
  children(node).filter((child): child is Element => isElement(child) && child.tagName === tag);
const attribute = (element: Element, name: string): string =>
  element.attrs.find((attr) => attr.name === name)?.value ?? "";
const collapse = (text: string): string => text.replace(/\s+/gu, " ").trim();

function elements(node: Node, tag: string, found: Element[] = []): Element[] {
  if (isElement(node) && node.tagName === tag) found.push(node);
  for (const child of children(node)) elements(child, tag, found);
  return found;
}

function textOf(node: Node): string {
  if (node.nodeName === "#text") return (node as DefaultTreeAdapterTypes.TextNode).value;
  if (!isElement(node)) return "";
  const text = stripHtml(serializeOuter(node));
  return BLOCKS.has(node.tagName) ? ` ${text} ` : text;
}

/** Unrecognized route-cell content fails the read rather than widening a notice's scope. */
function routeLinks(node: Node): Element[] {
  return children(node).flatMap((child) => {
    if (child.nodeName === "#comment") return [];
    if (isElement(child)) {
      if (child.tagName === "a") return [child];
      if (child.tagName === "caption") return [];
      if (ROUTE_LAYOUT.has(child.tagName)) return routeLinks(child);
    } else if (!collapse(textOf(child))) return [];
    throw new Error("Unreadable posting route list");
  });
}

function manifests(node: Node, found: string[] = []): string[] {
  if (node.nodeName === "#comment") {
    const data = (node as DefaultTreeAdapterTypes.CommentNode).data;
    if (MANIFEST.test(data)) found.push(data);
  }
  for (const child of children(node)) manifests(child, found);
  return found;
}

interface Posting {
  readonly entryId: string;
  readonly routes: Element;
  readonly detail: Element;
  readonly title: Element;
}

function posting(table: Element): Posting | undefined {
  const rows = [table, ...childElements(table, "tbody")].flatMap((parent) =>
    childElements(parent, "tr"),
  );
  if (rows.length !== 1) return undefined;
  const [routes, detail, ...extra] = childElements(rows[0]!, "td");
  if (!routes || !detail || extra.length) return undefined;
  const title = childElements(detail, "a").find((link) => ENTRY_ID.test(attribute(link, "href")));
  if (!title) return undefined;
  return { entryId: ENTRY_ID.exec(attribute(title, "href"))![1]!, routes, detail, title };
}

function stamp(text: string, timeZone: string): number {
  const match = STAMP.exec(text);
  const month = match ? MONTHS.indexOf(match[1]!.toLowerCase()) + 1 : 0;
  const hour = Number(match?.[3]);
  if (!match || !month || hour < 1 || hour > 12) throw new Error("Unreadable posting date");
  const clock = (hour % 12) + (match[5] === "P" ? 12 : 0);
  const pad = (value: string | number) => String(value).padStart(2, "0");
  return parseWallClock(
    `${match[6]}-${pad(month)}-${pad(match[2]!)} ${pad(clock)}:${match[4]}:00`,
    timeZone,
  );
}

/** `Starting: <date>` stays open while listed; `<date> to <date>` is a bounded window. */
function period(text: string, timeZone: string): { startsAt: number; endsAt?: number } {
  const open = /^Starting: (.+)$/u.exec(text);
  if (open) return { startsAt: stamp(open[1]!, timeZone) };
  const [from, to, ...extra] = text.split(" to ");
  if (!from || !to || extra.length) throw new Error("Unreadable posting period");
  const startsAt = stamp(from, timeZone);
  const endsAt = stamp(to, timeZone);
  if (endsAt < startsAt) throw new Error("Reversed posting period");
  return { startsAt, endsAt };
}

/**
 * Reads a calendar-posting advisory list. Its trailing comment names every posting, so a
 * truncated, empty or changed page fails instead of reading as clear.
 */
export function decodeCalendarPostingAdvisories(
  html: string,
  source: string,
  now: number,
  timeZone: string,
  routeNames: Readonly<Record<string, readonly string[]>> = {},
): DecodedFeed {
  const document = parse(html);
  const postings = elements(document, "table")
    .map(posting)
    .filter((entry): entry is Posting => entry !== undefined);
  const listed = manifests(document);
  const expected = listed.length === 1 ? listed[0]!.match(/\d+/gu)!.sort() : [];
  const found = postings.map((entry) => entry.entryId).sort();
  if (!found.length || expected.join(",") !== found.join(","))
    throw new Error("Incomplete or unrecognized advisory list");

  let partial = false;
  const alerts: GenericAlert[] = [];
  for (const { entryId, routes, detail, title } of postings) {
    const tokens = routeLinks(routes).map((link) => {
      const token = ROUTE.exec(attribute(link, "href"))?.[1];
      if (!token) throw new Error("Unreadable posting route");
      return token.toLowerCase();
    });
    const mapped = tokens.map((token) =>
      Object.entries(routeNames)
        .filter(([, aliases]) => aliases.some((alias) => alias.toLowerCase() === token))
        .map(([routeId]) => routeId),
    );
    if (mapped.some((ids) => !ids.length)) partial = true;
    const routeIds = [...new Set(mapped.flat())].sort();
    // An unread route list must never widen a notice to the whole network.
    if (tokens.length && !routeIds.length) continue;

    const heading = collapse(textOf(title));
    if (!heading) throw new Error("Untitled posting");
    const blocks = childElements(detail, "div");
    const dated = blocks.find((block) =>
      elements(block, "a").some((link) => ENTRY_ID.test(attribute(link, "href"))),
    );
    if (!dated) throw new Error("Missing posting date block");
    const labelled = blocks.find((block) => block !== dated && childElements(block, "b").length);
    const category = labelled ? collapse(textOf(labelled)) : "";
    const body = collapse(
      children(detail)
        .filter((node) => node !== title && node !== dated && node !== labelled)
        .map(textOf)
        .join(""),
    );
    const dateNodes = children(dated);
    const firstBreak = dateNodes.findIndex((node) => isElement(node) && node.tagName === "br");
    let window: { startsAt: number; endsAt?: number } = { startsAt: 0 };
    try {
      const caption = firstBreak < 0 ? dateNodes : dateNodes.slice(0, firstBreak);
      window = period(collapse(caption.map(textOf).join("")), timeZone);
    } catch {
      partial = true;
    }
    const link = new URL(attribute(title, "href"), source).href;
    alerts.push({
      id: `${source}#${entryId}`,
      title: heading,
      description: [category, body, `More information: ${link}`].filter(Boolean).join("\n"),
      ...window,
      routeIds,
      ...(category ? { category, sourceFields: { category } } : {}),
      updatedAt: now,
    });
  }
  return {
    header: { version: "calendar-posting-advisories", timestamp: now },
    tripUpdates: [],
    vehiclePositions: [],
    alerts,
    ...(partial ? { partial: true } : {}),
  };
}
