import { parse, serializeOuter, type DefaultTreeAdapterTypes } from "parse5";
import { stripHtml } from "./stripHtml";
import { parseWallClock } from "./wallClock";
import { COMPLETE_PAGE } from "./newsFlashNoticesParser";
import type { DecodedFeed, GenericAlert } from "./gtfsRealtimeDecoder";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
// No `u` flag: word boundaries and case folding stay ASCII, matching the daemon.
const ADVISORY_TITLE = /\badvisor(?:y|ies)\b/i;
const ARCHIVE_CAPTION = /^(?:completed|archived|past|expired)\b/i;
const RULE_LINE = /^_{5,}$/;
const EFFECTIVE_DATE =
  /^(?:(?:effective|for immediate release):?\s+)?(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day,?\s+)?(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+([0-9]{1,2})(?:st|nd|rd|th)?,?\s+(20[0-9]{2})\b/i;
const ROUTE_LIST =
  /\broutes?\s+((?:[a-z]{1,5})?[0-9]{1,3}[a-z]?\b(?:(?:\s*[,&/]\s*(?:and\s+)?|\s+and\s+)(?:[a-z]{1,5})?[0-9]{1,3}[a-z]?\b)*)/gi;
const ROUTE_TOKEN = /(?:[a-z]{1,5})?[0-9]{1,3}[a-z]?\b/gi;
// A number still joined to the list is a range end or a route the list could not read.
const UNREAD_ROUTE =
  /^\s*(?:-|\u2013|\u2014|,|&|\/|(?:and|through|thru|to)\b)\s*(?:and\s+)?(?:[a-z]{1,5})?[0-9]/i;
const ANY_DATE =
  /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+([0-9]{1,2})(?:st|nd|rd|th)?,?\s+(20[0-9]{2})\b/gi;
const BOLD = new Set(["b", "strong"]);
const CONTAINERS = new Set(["div", "section", "article"]);
const INERT = new Set(["script", "style", "template"]);
const HEADING = /^h[1-6]$/;
/** HTML splits class lists on ASCII whitespace only. */
const CLASS_SPACE = /[\t\n\f\r ]+/;

function find(node: Node, test: (element: Element) => boolean, found: Element[] = []): Element[] {
  if ("tagName" in node && test(node)) found.push(node);
  if ("childNodes" in node) for (const child of node.childNodes) find(child, test, found);
  return found;
}
const byClass = (node: Node, name: string) =>
  find(node, (element) =>
    element.attrs.some(
      (attr) => attr.name === "class" && attr.value.split(CLASS_SPACE).includes(name),
    ),
  );
const plain = (node: Element) => stripHtml(serializeOuter(node)).replace(/\s+/gu, " ").trim();

/** Whether a paragraph's first line is wholly bold, which editors use as a notice title. */
function opensBold(paragraph: Element): boolean {
  let seen = false;
  let plainText = false;
  const walk = (node: Node, bold: boolean): boolean => {
    if (node.nodeName === "#text") {
      if ((node as DefaultTreeAdapterTypes.TextNode).value.trim()) {
        seen = true;
        plainText ||= !bold;
      }
      return false;
    }
    if (!("tagName" in node) || INERT.has(node.tagName)) return false;
    if (node.tagName === "br") return seen;
    return node.childNodes.some((child) => walk(child, bold || BOLD.has(node.tagName)));
  };
  walk(paragraph, false);
  return seen && !plainText;
}

interface Section {
  lines: string[];
  image: boolean;
}

/** Notices are separated by rules, headings, or bold titles, whichever the editor used. */
function sectionsOf(body: Element): Section[] {
  const sections: Section[] = [];
  let current: Section = { lines: [], image: false };
  const flush = () => {
    if (current.lines.length || current.image) sections.push(current);
    current = { lines: [], image: false };
  };
  const walk = (node: Element) => {
    for (const child of node.childNodes) {
      if (child.nodeName === "#text") {
        const text = (child as DefaultTreeAdapterTypes.TextNode).value.replace(/\s+/gu, " ").trim();
        if (text) current.lines.push(text);
        continue;
      }
      if (!("tagName" in child) || INERT.has(child.tagName)) continue;
      if (CONTAINERS.has(child.tagName)) {
        walk(child);
        continue;
      }
      const text = plain(child);
      if (child.tagName === "hr" || RULE_LINE.test(text)) {
        flush();
        continue;
      }
      const boldTitle =
        child.tagName === "p" &&
        current.lines.length > 1 &&
        !text.endsWith(":") &&
        effectiveDate(text, "UTC") === undefined &&
        opensBold(child);
      if ((HEADING.test(child.tagName) || boldTitle) && text) flush();
      if (text) current.lines.push(text);
      if (find(child, (element) => element.tagName === "img").length) current.image = true;
    }
  };
  walk(body);
  flush();
  return sections;
}

/** The stated local day, `null` for an impossible one, or `undefined` without a full date. */
function effectiveDate(line: string, timeZone: string): number | null | undefined {
  const match = EFFECTIVE_DATE.exec(line);
  if (!match) return undefined;
  const month = MONTHS.indexOf(match[1].slice(0, 3).toLowerCase()) + 1;
  const day = Number(match[2]);
  const date = new Date(Date.UTC(Number(match[3]), month - 1, day));
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  try {
    return parseWallClock(`${date.toISOString().slice(0, 10)} 00:00:00`, timeZone);
  } catch {
    return null;
  }
}

/** The routes named, or none when any is outside the catalog, as road numbers are. */
function routesNamed(text: string, catalog: ReadonlyMap<string, string>): string[] {
  const routes = new Set<string>();
  for (const list of text.matchAll(ROUTE_LIST)) {
    if (UNREAD_ROUTE.test(text.slice(list.index + list[0].length))) return [];
    for (const [token] of list[1].matchAll(ROUTE_TOKEN)) {
      const route = catalog.get(token.toUpperCase());
      if (route === undefined) return [];
      routes.add(route);
    }
  }
  return [...routes];
}

/**
 * Reads the current cards of an advisory accordion, skipping its archive. A notice
 * older than the age limit stays, marked as aged. That, or an empty list, leaves
 * the read partial: a neglected board cannot prove that service is unaffected.
 */
export function decodeCurrentAdvisoryAccordion(
  html: string,
  source: string,
  now: number,
  timeZone: string,
  maxAgeMinutes?: number,
  routeNames: Readonly<Record<string, readonly string[]>> = {},
): DecodedFeed {
  if (!COMPLETE_PAGE.test(html)) throw new Error("Truncated advisory page");
  const boards = byClass(parse(html), "accordion").filter((board) =>
    byClass(board, "widget-title").some((title) => ADVISORY_TITLE.test(plain(title))),
  );
  const cards = boards.flatMap((board) => byClass(board, "card"));
  let currentCards = 0;
  let partial = false;
  const catalog = new Map(
    Object.entries(routeNames).flatMap(([id, names]) =>
      [id, ...names].map((name) => [name.toUpperCase(), id] as const),
    ),
  );
  const isRecent = (date: number) => now - date <= (maxAgeMinutes ?? Infinity) * 60_000;
  const alerts = new Map<string, GenericAlert>();
  for (const card of cards) {
    const header = byClass(card, "card-header")[0];
    const toggle = header && find(header, (element) => element.tagName === "button")[0];
    const bodies = byClass(card, "card-body");
    if (!toggle || bodies.length !== 1) throw new Error("Unrecognized advisory card");
    if (ARCHIVE_CAPTION.test(plain(toggle))) continue;
    currentCards += 1;
    let previousTitle: string | undefined;
    for (const { lines } of sectionsOf(bodies[0])) {
      const [title, ...rest] = lines;
      if (title === undefined) {
        partial = true;
        continue;
      }
      // Editors repeat a title in bold; alone it is not another notice.
      if (!rest.length && title.toLowerCase() === previousTitle) continue;
      previousTitle = title.toLowerCase();
      const body = rest.filter((line) => line.toLowerCase() !== previousTitle);
      const date = body.length ? effectiveDate(body[0], timeZone) : undefined;
      if (date === null) partial = true;
      const text = [title, ...body].join("\n");
      // Any recent date may belong to a newer notice that no separator set apart.
      const aged =
        typeof date === "number" &&
        !isRecent(date) &&
        ![...text.matchAll(ANY_DATE)].some(([stated]) => {
          const other = effectiveDate(stated, timeZone);
          return typeof other === "number" && isRecent(other);
        });
      if (aged) partial = true;
      const description = [...body, `[Advisories](${source})`].join("\n");
      const slug = title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
      let id = `${source}#${slug}`;
      for (let copy = 2; alerts.has(id); copy += 1) {
        if (alerts.get(id)!.description === description) break;
        id = `${source}#${slug}-${copy}`;
      }
      alerts.set(id, {
        id,
        title,
        description,
        startsAt: date ?? 0,
        routeIds: routesNamed(text, catalog),
        effect: "UNKNOWN_EFFECT",
        ...(aged ? { agedNotice: true as const } : {}),
        updatedAt: now,
      });
    }
  }
  if (!currentCards) throw new Error("No current advisory card; recovery is unconfirmed");
  return {
    header: { version: "current-advisory-accordion", timestamp: now },
    tripUpdates: [],
    vehiclePositions: [],
    alerts: [...alerts.values()],
    ...(partial || !alerts.size ? { partial: true } : {}),
  };
}
