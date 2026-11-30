import { parse, serializeOuter, type DefaultTreeAdapterTypes } from "parse5";
import { stripHtml } from "./stripHtml";
import { parseWallClock } from "./wallClock";
import { COMPLETE_PAGE } from "./newsFlashNoticesParser";
import type { DecodedFeed, GenericAlert } from "./gtfsRealtimeDecoder";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
// No `u` flag: word boundaries and case folding stay ASCII, matching the daemon.
const PUBLISHED =
  /^Published on (january|february|march|april|may|june|july|august|september|october|november|december) ([0-9]{1,2}), (20[0-9]{2})$/i;
const CATEGORY = "opencities-notices";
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

/** Wording is never read for scope or impact; manifest rules rate the category. */
const NETWORK_NOTICE = {
  effect: "UNKNOWN_EFFECT",
  category: CATEGORY,
  sourceFields: { category: CATEGORY },
  routeIds: [],
  stopScoped: false,
};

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

/**
 * Reads an OpenCities news listing or advisory content page. Every listed item is a
 * network notice with no end, and so is any other text or media in the content block.
 * Only the first listing page is read. A page cut short, without its content block,
 * or with an empty listing fails.
 */
export function decodeOpenCitiesNotices(
  html: string,
  source: string,
  now: number,
  timeZone: string,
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

  // Later pages need a form postback, so a listing with more of them is a partial read.
  const pages = byClass(content, "seamless-pagination-info");
  let partial = pages.length
    ? pages.some((page) => !/^Page 1 of 1$/i.test(plain(page)))
    : byClass(content, "seamless-pagination").length > 0;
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
    if (published === undefined) partial = true;
    alerts.push({
      id: link.href,
      title,
      description: `${body}${body ? "\n" : ""}[Notice](${link.href})`,
      ...NETWORK_NOTICE,
      startsAt: published ?? 0,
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
      ...NETWORK_NOTICE,
      startsAt: 0,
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
