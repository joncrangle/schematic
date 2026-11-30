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
// Words between "no" and "service" or "trips" are beyond a manifest phrase rule.
const NO_SERVICE =
  /\bno[ \n]+(?:(?:[a-z0-9&/'().#:-]|’)+,?[ \n]+){0,8}(?:services?|trips?)\b|\b(?:on[ \n]+pause|paus(?:e[sd]?|ing)|discontinu(?:e[sd]?|ing|ations?)|eliminat(?:e[sd]?|ing|ions?)|(?:will[ \n]+no[ \n]+longer|does[ \n]+not)[ \n]+operate|will[ \n]+not[ \n]+(?:be[ \n]+(?:in[ \n]+service|available|provided|operational)|serve)|out[ \n]+of[ \n]+service|not[ \n]+serving|halt(?:s|ed|ing)?|shut(?:s|ting)?[ \n-]*down|ceas(?:e[sd]?|ing)|service[ \n]+interruptions?|cancel(?:s|l?ed|l?ing|l?ations?)?|trips[ \n]+are[ \n]+being[ \n]+cut|temporarily[ \n]+unavailable)\b/i;
const STAYS_OPEN = /\b(?:further notice|ongoing|indefinitely|extended)\b/i;
const HEDGED_END = /\bat\s+(?:least|the\s+earliest)\b/i;
const START_WORD = /\b(?:starting|beginning|as\s+of|effective)\b/gi;
/** A start word is paired only when its own date runs straight into the end word. */
const PAIRED_START =
  /^(?:starting|beginning|as\s+of|effective)\s+(?:on\s+)?(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day,?\s+)?(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+[0-9]{1,2}(?:st|nd|rd|th)?(?:,?\s+20[0-9]{2})?,?\s+(?:through|thru)\b/i;
/** A month with its day or list of days, and the year when written. */
const MONTH_DAYS =
  /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s*([0-9]{1,2}(?:st|nd|rd|th)?\b(?:\s*(?:-|–|—|&|,|and\b|to\b)\s*[0-9]{1,2}(?:st|nd|rd|th)?\b)*)(?:,?\s*(20[0-9]{2})\b)?/gi;
const NUMERIC_DAY = /\b(1[0-2]|0?[1-9])\/(3[01]|[12][0-9]|0?[1-9])(?:\/((?:20)?[0-9]{2}))?\b/g;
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

/**
 * Whether the wording may run past its stated end: a hedged end, a start that no
 * end answers, or a later month and day. A yearless date up to six months on
 * counts as later.
 */
function mayOutlast(text: string, end: number | null | undefined, timeZone: string): boolean {
  if (HEDGED_END.test(text)) return true;
  for (const word of text.matchAll(START_WORD))
    if (!PAIRED_START.test(text.slice(word.index))) return true;
  if (typeof end !== "number") return false;
  // `end` is the midnight after the stated day.
  const last = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(end - 1);
  const [year, month, day] = last.split("-").map(Number);
  const later = (m: number, d: number, y: number | undefined) =>
    y === undefined
      ? m * 100 + d > month * 100 + day || [1, 2, 3, 4, 5, 6].includes((m - month + 12) % 12)
      : y * 10_000 + m * 100 + d > year * 10_000 + month * 100 + day;
  for (const match of text.matchAll(MONTH_DAYS)) {
    const m = MONTHS.indexOf(match[1].slice(0, 3).toLowerCase()) + 1;
    const y = match[3] === undefined ? undefined : Number(match[3]);
    if ((match[2].match(/[0-9]+/g) ?? []).some((d) => later(m, Number(d), y))) return true;
  }
  for (const match of text.matchAll(NUMERIC_DAY)) {
    const y = match[3] === undefined ? undefined : 2000 + (Number(match[3]) % 100);
    if (later(Number(match[1]), Number(match[2]), y)) return true;
  }
  return false;
}

const effectOf = (text: string) => (NO_SERVICE.test(text) ? "NO_SERVICE" : "UNKNOWN_EFFECT");

/**
 * Reads an OpenCities news listing or advisory content page. Every listed item is a
 * network notice, and so is any other text or media in the content block. Only the
 * first listing page is read. A page cut short, without its content block, or with an empty listing fails.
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
    const text = `${title}\n${body}`;
    let end = statedEnd(text, timeZone);
    const outlasts = mayOutlast(text, end, timeZone);
    if (end === null || (typeof end === "number" && end <= (published ?? 0))) {
      partial = true;
      end = undefined;
    }
    if (outlasts) end = undefined;
    if (published === undefined) partial = true;
    else if (
      end === undefined &&
      maxAgeMinutes !== undefined &&
      !outlasts &&
      !STAYS_OPEN.test(text)
    )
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
