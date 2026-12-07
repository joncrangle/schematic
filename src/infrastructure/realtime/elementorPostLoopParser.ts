import { parse, serializeOuter, type DefaultTreeAdapterTypes } from "parse5";
import { stripHtml } from "./stripHtml";
import { COMPLETE_PAGE } from "./newsFlashNoticesParser";
import type { DecodedFeed, GenericAlert } from "./gtfsRealtimeDecoder";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

/** HTML splits class lists on ASCII whitespace only. */
const CLASS_SPACE = /[\t\n\f\r ]+/;
// No `u` flag: the daemon twin matches the same ASCII pattern.
const POST_DATE = /^[A-Z][a-z]+ [1-9][0-9]?, [1-9][0-9]{3}$/;
const POST_DATE_PARTS = /^([A-Z][a-z]+) ([1-9][0-9]?), ([1-9][0-9]{3})$/;
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

function elements(node: Node, found: Element[] = []): Element[] {
  if ("tagName" in node) found.push(node);
  if ("childNodes" in node) for (const child of node.childNodes) elements(child, found);
  return found;
}
const hasClass = (node: Element, name: string) =>
  node.attrs.some((attr) => attr.name === "class" && attr.value.split(CLASS_SPACE).includes(name));
const attr = (node: Element, name: string) =>
  node.attrs.find((entry) => entry.name === name)?.value.trim() ?? "";
const plain = (node: Element) => stripHtml(serializeOuter(node)).replace(/\s+/gu, " ").trim();

// Any sign of a further page: Yoast's rel=next, Elementor's pager links or its load-more anchor.
const linksNextPage = (node: Element) =>
  ((node.tagName === "link" || node.tagName === "a") &&
    node.attrs.some(
      (entry) =>
        entry.name === "rel" && entry.value.toLowerCase().split(CLASS_SPACE).includes("next"),
    )) ||
  (node.tagName === "a" && hasClass(node, "page-numbers")) ||
  (hasClass(node, "e-load-more-anchor") && attr(node, "data-next-page") !== "");

/** Decodes an Elementor post loop; an odd item, an unread page or no posts fails the read. */
export function decodeElementorPostLoop(
  html: string,
  source: string,
  now: number,
  maxAgeMinutes?: number,
): DecodedFeed {
  if (!COMPLETE_PAGE.test(html)) throw new Error("Truncated news page");
  const nodes = elements(parse(html));
  const items = nodes.filter((node) => hasClass(node, "e-loop-item"));
  const alerts = new Map<string, GenericAlert>();
  const postedDates: number[] = [];
  for (const item of items) {
    const within = elements(item);
    const dates = within.filter((node) => node.tagName === "time");
    const headings = within.filter((node) => hasClass(node, "elementor-heading-title"));
    const anchors = within.filter(
      (node) => node.tagName === "a" && hasClass(node, "elementor-button-link"),
    );
    if (!dates.length && !headings.length) {
      const tile = anchors.length === 1 ? attr(anchors[0], "href") : "";
      if (!tile || !new URL(tile, source).pathname.split("/").includes("category"))
        throw new Error("Unrecognized post");
      continue;
    }
    if (dates.length !== 1 || headings.length !== 1 || anchors.length !== 1)
      throw new Error("Unrecognized post");
    const date = plain(dates[0]);
    const title = plain(headings[0]);
    const href = attr(anchors[0], "href");
    if (!POST_DATE.test(date) || !title || !href) throw new Error("Incomplete post");
    const [, monthName, day, year] = POST_DATE_PARTS.exec(date) ?? [];
    const month = MONTHS.indexOf(monthName ?? "");
    // The listing gives a calendar day only, which is enough for an age limit.
    const postedAt = Date.UTC(Number(year), month, Number(day));
    const posted = new Date(postedAt);
    if (month < 0 || posted.getUTCMonth() !== month || posted.getUTCDate() !== Number(day))
      throw new Error("Incomplete post");
    postedDates.push(postedAt);
    if (maxAgeMinutes !== undefined && now - postedAt > maxAgeMinutes * 60_000) continue;
    const link = new URL(href, source);
    if (link.protocol !== "https:" && link.protocol !== "http:")
      throw new Error("Unsupported post link");
    const description = `Posted ${date}.\n[Notice](${link.href})`;
    const existing = alerts.get(link.href);
    if (existing) {
      if (existing.title !== title || existing.description !== description)
        throw new Error("Conflicting posts share a link");
      continue;
    }
    alerts.set(link.href, {
      id: link.href,
      title,
      description,
      startsAt: 0,
      routeIds: [],
      updatedAt: now,
    });
  }
  if (!postedDates.length) throw new Error("No posts; recovery is unconfirmed");
  // Unread pages are safe only when the listing runs newest first and ends past the age limit.
  const readsToLimit =
    maxAgeMinutes !== undefined &&
    now - postedDates[postedDates.length - 1]! > maxAgeMinutes * 60_000 &&
    postedDates.every((at, index) => index === 0 || at <= postedDates[index - 1]!);
  if (nodes.some(linksNextPage) && !readsToLimit)
    throw new Error("Listing continues past the first page");
  return {
    header: { version: "elementor-post-loop", timestamp: now },
    tripUpdates: [],
    vehiclePositions: [],
    alerts: [...alerts.values()],
  };
}
