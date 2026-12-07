import { parse, serializeOuter, type DefaultTreeAdapterTypes } from "parse5";
import { stripHtml } from "./stripHtml";
import { COMPLETE_PAGE } from "./newsFlashNoticesParser";
import type { DecodedFeed, GenericAlert } from "./gtfsRealtimeDecoder";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

/** HTML splits class lists on ASCII whitespace only. */
const CLASS_SPACE = /[\t\n\f\r ]+/;
// No `u` flag: the daemon twin matches the same ASCII pattern.
const POST_DATE = /^[A-Z][a-z]+ [1-9][0-9]?, [0-9]{4}$/;
const POST_DATE_PARTS = /^([A-Z][a-z]+) ([1-9][0-9]?), ([0-9]{4})$/;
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

const hasRelNext = (node: Element) =>
  (node.tagName === "link" || node.tagName === "a") &&
  node.attrs.some(
    (attr) => attr.name === "rel" && attr.value.toLowerCase().split(CLASS_SPACE).includes("next"),
  );

/**
 * Reads a WordPress Elementor post loop: one `e-loop-item` per post, holding one
 * `time`, one `elementor-heading-title` and one `elementor-button-link`. A loop item
 * with neither a date nor a heading is skipped only when it is a lone link into a
 * `/category/` listing. Listings carry no body or end date, so a post stays active
 * while listed. A page without posts, a post or tile missing a part, or a page cut
 * short fails: none of that proves service is unaffected. A listing that links a next
 * page fails unless a listed post is already past `maxAgeMinutes`, because posts on
 * the unread page could still be current.
 */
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
  let posts = 0;
  let agedOut = 0;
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
    posts += 1;
    const [, monthName, day, year] = POST_DATE_PARTS.exec(date) ?? [];
    const month = MONTHS.indexOf(monthName ?? "");
    if (month < 0) throw new Error("Incomplete post");
    // The listing gives a calendar day only. Day-level precision is enough for an age limit.
    const postedAt = Date.UTC(Number(year), month, Number(day));
    if (maxAgeMinutes !== undefined && now - postedAt > maxAgeMinutes * 60_000) {
      agedOut += 1;
      continue;
    }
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
  if (!posts) throw new Error("No posts; recovery is unconfirmed");
  if (nodes.some(hasRelNext) && !agedOut) throw new Error("Listing continues past the first page");
  return {
    header: { version: "elementor-post-loop", timestamp: now },
    tripUpdates: [],
    vehiclePositions: [],
    alerts: [...alerts.values()],
  };
}
