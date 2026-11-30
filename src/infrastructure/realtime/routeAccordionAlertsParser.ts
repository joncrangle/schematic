import { parse, serializeOuter, type DefaultTreeAdapterTypes } from "parse5";
import { stripHtml } from "./stripHtml";
import { parseWallClock } from "./wallClock";
import type { DecodedFeed, GenericAlert } from "./gtfsRealtimeDecoder";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
// No `u` flag: case folding stays ASCII, matching the daemon.
const COMPLETE_PAGE = /<\/html\s*>(?:\s|<!--(?:(?!-->)[\s\S])*-->)*$/i;
const STAMP =
  "(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\\.?,?\\s+)?([a-z]{3})[a-z]*\\.?\\s+([0-9]{1,2}),?\\s+([0-9]{4})\\s+([0-9]{1,2}):([0-9]{2})\\s*([ap])m";
const PERIOD = new RegExp(`^${STAMP}\\s*-\\s*(?:until further notice|${STAMP})$`, "i");
const ROUTE = /^[0-9A-Z]{1,5}$/i;
const COUNT = /^([0-9]+) Alerts?$/i;
const DIGIT = /[0-9]/;
/** A section title that names advisories without stating one. */
const SECTION_TITLE = /\balerts (?:&|and) detours\b/gi;
const ADVISORY =
  /\b(?:detour|suspen|cancel|delay|closed|closure|disrupt|emergency|snow|no service|not (?:currently )?(?:be |being )?(?:served|running|operating)|will not (?:run|operate))/i;
const MEDIA = new Set(["img", "iframe", "object", "embed", "video", "picture", "svg", "canvas"]);
const INERT = new Set(["script", "style", "template"]);
/** HTML splits class lists on ASCII whitespace only. */
const CLASS_SPACE = /[\t\n\f\r ]+/;

const isElement = (node: Node): node is Element => "tagName" in node;
const children = (node: Node): Node[] => ("childNodes" in node ? node.childNodes : []);
const hasClass = (node: Node, name: string) =>
  isElement(node) &&
  node.attrs.some((attr) => attr.name === "class" && attr.value.split(CLASS_SPACE).includes(name));
function byClass(node: Node, name: string, found: Element[] = []): Element[] {
  if (hasClass(node, name)) found.push(node as Element);
  for (const child of children(node)) byClass(child, name, found);
  return found;
}
const plain = (node: Element) => stripHtml(serializeOuter(node)).replace(/\s+/gu, " ").trim();

/** Whether anything outside the skipped nodes says something this parser does not read. */
function hasUnreadContent(node: Node, skip: (node: Node) => boolean): boolean {
  if (skip(node)) return false;
  if (node.nodeName === "#text")
    return (node as DefaultTreeAdapterTypes.TextNode).value.trim() !== "";
  if (isElement(node)) {
    if (INERT.has(node.tagName)) return false;
    if (MEDIA.has(node.tagName)) return true;
  }
  return children(node).some((child) => hasUnreadContent(child, skip));
}

const isReadPart = (node: Node) =>
  hasClass(node, "accordion-toggle") || hasClass(node, "alert-item");

/** A list entry that is only a link is a menu entry, not an advisory. */
function isMenuEntry(node: Element): boolean {
  if (node.tagName !== "li") return false;
  const said = node.childNodes.filter((child) => hasUnreadContent(child, () => false));
  return said.length === 1 && isElement(said[0]!) && said[0].tagName === "a";
}

/** Text of the content column around the groups, leaving out menus. */
function surroundingText(node: Node, groups: ReadonlySet<Node>, parts: string[] = []): string[] {
  if (groups.has(node)) return parts;
  if (node.nodeName === "#text") parts.push((node as DefaultTreeAdapterTypes.TextNode).value);
  if (isElement(node) && (INERT.has(node.tagName) || node.tagName === "nav" || isMenuEntry(node)))
    return parts;
  for (const child of children(node)) surroundingText(child, groups, parts);
  return parts;
}

function contentColumn(group: Element): Element {
  let node = group;
  while (node.tagName !== "main" && node.tagName !== "body" && isElement(node.parentNode!))
    node = node.parentNode as Element;
  return node;
}

function instant(parts: readonly string[], timeZone: string): number {
  const [word, day, year, hourText, minute, half] = parts;
  const month = MONTHS.indexOf(word.toLowerCase()) + 1;
  const hour = Number(hourText);
  if (!month || hour < 1 || hour > 12) throw new Error("Unreadable advisory date");
  const pad = (part: number | string) => String(part).padStart(2, "0");
  return parseWallClock(
    `${year}-${pad(month)}-${pad(day)} ${pad((hour % 12) + (half.toLowerCase() === "p" ? 12 : 0))}:${minute}:00`,
    timeZone,
  );
}
function period(caption: string, timeZone: string): { startsAt: number; endsAt?: number } {
  const match = PERIOD.exec(caption);
  if (!match) throw new Error("Unreadable advisory period");
  const startsAt = instant(match.slice(1, 7), timeZone);
  if (match[7] === undefined) return { startsAt };
  const endsAt = instant(match.slice(7, 13), timeZone);
  if (endsAt <= startsAt) throw new Error("Advisory ends before it starts");
  return { startsAt, endsAt };
}
function identityHash(value: string): string {
  let hash = 2166136261;
  for (const byte of new TextEncoder().encode(value)) hash = Math.imul(hash ^ byte, 16777619) >>> 0;
  return hash.toString(16).padStart(8, "0");
}

/**
 * Reads an advisories page that lists one accordion per route, each item headed by
 * its period. Anything unread marks the read partial. A page without route groups,
 * or one cut short, fails: neither proves that service is unaffected.
 */
export function decodeRouteAccordionAlerts(
  html: string,
  source: string,
  now: number,
  timeZone: string,
): DecodedFeed {
  if (!COMPLETE_PAGE.test(html)) throw new Error("Truncated advisory page");
  const document = parse(html);
  const groups = byClass(document, "alerts-accordion");
  if (!groups.length) throw new Error("No route advisory groups; recovery is unconfirmed");
  const known: ReadonlySet<Node> = new Set<Node>(groups);
  const containers = new Set(groups.map((group) => group.parentNode!));
  const around = surroundingText(contentColumn(groups[0]!), known).join(" ").replace(/\s+/gu, " ");
  let partial =
    ADVISORY.test(around.replace(SECTION_TITLE, "")) ||
    [...containers].some((container) => hasUnreadContent(container, (node) => known.has(node))) ||
    groups.some((group) => group.childNodes.some((child) => hasUnreadContent(child, isReadPart)));
  let grouped = 0;
  const alerts = new Map<string, GenericAlert & { routeIds: string[] }>();
  for (const group of groups) {
    const numbers = byClass(group, "route-number");
    const label = numbers.length === 1 ? plain(numbers[0]).toUpperCase() : "";
    // A label without a digit may name the whole network, so it must not narrow its notices.
    const route = ROUTE.test(label) && DIGIT.test(label) ? label : undefined;
    const items = byClass(group, "alert-item");
    grouped += items.length;
    const counts = byClass(group, "number-alerts");
    const stated = counts.length === 1 ? COUNT.exec(plain(counts[0]))?.[1] : undefined;
    if (!items.length || Number(stated) !== items.length) partial = true;
    if (!route) partial = true;
    for (const item of items) {
      const heading = item.childNodes.find(
        (child): child is Element => isElement(child) && child.tagName === "b",
      );
      const caption = heading ? plain(heading) : "";
      let span: { startsAt: number; endsAt?: number } = { startsAt: 0 };
      let dated = false;
      try {
        span = period(caption, timeZone);
        dated = true;
      } catch {
        partial = true;
      }
      // A heading that is not a period is part of the advisory.
      const childNodes = item.childNodes.filter((child) => !dated || child !== heading);
      const body = stripHtml(serializeOuter({ ...item, childNodes }));
      const description = body || caption;
      if (!body) partial = true;
      if (!description) continue;
      const identity = `${span.startsAt}|${span.endsAt ?? ""}|${description}`;
      // One notice repeated under several routes is one rider-facing alert.
      const existing = alerts.get(identity);
      if (existing) {
        // An empty list is network scope, which a routed copy never narrows.
        if (!route) existing.routeIds = [];
        else if (existing.routeIds.length && !existing.routeIds.includes(route))
          existing.routeIds.push(route);
        continue;
      }
      alerts.set(identity, {
        id: `${source}#${identityHash(identity)}`,
        title: description.split("\n")[0],
        description,
        ...span,
        routeIds: route ? [route] : [],
        updatedAt: now,
      });
    }
  }
  if (grouped !== byClass(document, "alert-item").length) partial = true;
  return {
    header: { version: "route-accordion-alerts", timestamp: now },
    tripUpdates: [],
    vehiclePositions: [],
    alerts: [...alerts.values()],
    ...(partial ? { partial: true } : {}),
  };
}
