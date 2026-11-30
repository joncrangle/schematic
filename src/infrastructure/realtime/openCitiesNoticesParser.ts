import { parse, serializeOuter, type DefaultTreeAdapterTypes } from "parse5";
import { stripHtml } from "./stripHtml";
import { parseWallClock } from "./wallClock";
import { COMPLETE_PAGE, statedEnd } from "./newsFlashNoticesParser";
import type { DecodedFeed, GenericAlert } from "./gtfsRealtimeDecoder";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
// No `u` flag: word boundaries and case folding stay ASCII, matching the daemon.
const PUBLISHED =
  /^Published on (january|february|march|april|may|june|july|august|september|october|november|december) ([0-9]{1,2}), (20[0-9]{2})$/i;
// Words between "no" and "service" are beyond a manifest phrase rule.
const NO_SERVICE = /\bno[ \n]+(?:[a-z0-9&/'-]+,?[ \n]+){0,4}service\b/i;
const STAYS_OPEN = /\b(?:further notice|ongoing|indefinitely|extended)\b/i;
/** HTML splits class lists on ASCII whitespace only. */
const CLASS_SPACE = /[\t\n\f\r ]+/;
const MEDIA = new Set(["img", "iframe", "video", "object", "embed"]);
const INERT = new Set(["script", "style", "template", "noscript"]);
/** Page furniture that never carries an advisory. */
const FURNITURE = [
  "list-item-container",
  "listing-results",
  "search-filter",
  "seamless-pagination",
  "seamless-pagination-info",
  "se-form-container",
];

const attr = (node: Element, name: string) => node.attrs.find((a) => a.name === name)?.value;
const hasClass = (node: Element, name: string) =>
  attr(node, "class")?.split(CLASS_SPACE).includes(name) ?? false;
function elements(node: Node, found: Element[] = []): Element[] {
  if (!("childNodes" in node)) return found;
  for (const child of node.childNodes)
    if ("tagName" in child && !INERT.has(child.tagName)) {
      found.push(child);
      elements(child, found);
    }
  return found;
}
const byClass = (node: Node, name: string) => elements(node).filter((e) => hasClass(e, name));
const plain = (node: Element) => stripHtml(serializeOuter(node)).replace(/\s+/gu, " ").trim();
function prune(node: Element, drop: (element: Element) => boolean): void {
  node.childNodes = node.childNodes.filter(
    (child) => !("tagName" in child) || !(INERT.has(child.tagName) || drop(child)),
  );
  for (const child of node.childNodes) if ("tagName" in child) prune(child, drop);
}
const isSubscribeButton = (node: Element) =>
  node.tagName === "a" &&
  hasClass(node, "styled-button-calltoaction") &&
  (attr(node, "href") ?? "").startsWith("https://public.govdelivery.com/") &&
  /^subscribe\b/i.test(plain(node));

/** Local midnight of the posting date, or `undefined` when unreadable. */
function publishedAt(text: string, timeZone: string): number | undefined {
  const match = PUBLISHED.exec(text);
  if (!match) return undefined;
  const month = MONTHS.indexOf(match[1].slice(0, 3).toLowerCase()) + 1;
  const day = Number(match[2]);
  const date = new Date(Date.UTC(Number(match[3]), month - 1, day));
  if (date.getUTCDate() !== day) return undefined;
  try {
    return parseWallClock(`${date.toISOString().slice(0, 10)} 00:00:00`, timeZone);
  } catch {
    return undefined;
  }
}

const effectOf = (text: string) => (NO_SERVICE.test(text) ? "NO_SERVICE" : "UNKNOWN_EFFECT");

/**
 * Reads an OpenCities news listing or advisory content page. Every listed item is a
 * network notice, and so is any other text or media in the content block. A page
 * cut short, without its content block, or with an empty listing fails.
 */
export function decodeOpenCitiesNotices(
  html: string,
  source: string,
  now: number,
  timeZone: string,
  maxAgeMinutes?: number,
): DecodedFeed {
  if (!COMPLETE_PAGE.test(html)) throw new Error("Truncated advisory page");
  const contents = elements(parse(html)).filter((e) => attr(e, "id") === "main-content");
  if (contents.length !== 1) throw new Error("No content block; recovery is unconfirmed");
  const [content] = contents;
  const [heading] = byClass(content, "oc-page-title");
  const pageTitle = heading ? plain(heading) : "";
  if (!pageTitle) throw new Error("No page title; recovery is unconfirmed");
  const items = byClass(content, "list-item-container");
  if (!items.length && byClass(content, "news-list-container").length)
    throw new Error("Empty news listing; recovery is unconfirmed");

  let partial = false;
  const alerts: GenericAlert[] = [];
  for (const item of items) {
    const [titleNode] = byClass(item, "list-item-title");
    const title = titleNode ? plain(titleNode) : "";
    const href = elements(item)
      .filter((e) => e.tagName === "a")
      .map((e) => attr(e, "href")?.trim())
      .find(Boolean);
    if (!title || !href) throw new Error("Incomplete news item");
    const link = new URL(href, source);
    if (link.protocol !== "https:" && link.protocol !== "http:")
      throw new Error("Unsupported news item link");
    const [dateNode] = byClass(item, "published-on");
    const published = dateNode ? publishedAt(plain(dateNode), timeZone) : undefined;
    prune(item, (e) =>
      ["list-item-title", "published-on", "tagged-as-list", "oc-thumbnail-image"].some((name) =>
        hasClass(e, name),
      ),
    );
    const body = plain(item);
    const text = `${title}\n${body}`;
    let end = statedEnd(text, timeZone);
    if (end === null || (typeof end === "number" && end <= (published ?? 0))) {
      partial = true;
      end = undefined;
    }
    if (published === undefined) partial = true;
    else if (end === undefined && maxAgeMinutes !== undefined && !STAYS_OPEN.test(text))
      end = published + maxAgeMinutes * 60_000;
    alerts.push({
      id: link.href,
      title,
      description: `${body}${body ? "\n" : ""}[Notice](${link.href})`,
      effect: effectOf(text),
      startsAt: published ?? 0,
      ...(typeof end === "number" ? { endsAt: end } : {}),
      routeIds: [],
      stopScoped: false,
      updatedAt: now,
    });
  }

  prune(
    content,
    (e) =>
      hasClass(e, "oc-page-title") ||
      FURNITURE.some((name) => hasClass(e, name)) ||
      isSubscribeButton(e),
  );
  const rest = plain(content);
  const media = elements(content).some((e) => MEDIA.has(e.tagName));
  if (rest || media) {
    // An image-only advisory cannot be read, only pointed to.
    if (media) partial = true;
    alerts.push({
      id: source,
      title: pageTitle,
      description: `${rest}${rest ? "\n" : ""}[Notice](${source})`,
      effect: effectOf(rest),
      startsAt: 0,
      routeIds: [],
      stopScoped: false,
      updatedAt: now,
    });
  }
  return {
    header: { version: "opencities-notices", timestamp: now },
    tripUpdates: [],
    vehiclePositions: [],
    alerts,
    ...(partial ? { partial: true } : {}),
  };
}
