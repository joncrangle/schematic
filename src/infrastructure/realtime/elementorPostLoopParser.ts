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
const plain = (node: Element) => stripHtml(serializeOuter(node)).replace(/\s+/gu, " ").trim();

/**
 * Reads a WordPress Elementor post loop: one `e-loop-item` per post, holding one
 * `time`, one `elementor-heading-title` and one `elementor-button-link`. Loop items
 * with neither a date nor a heading are category tiles, not posts. Listings carry
 * no body or end date, so a post stays active while listed. A title matching a
 * declared exclusion is not a service notice and is dropped. A page without posts,
 * a post missing a part, or a page cut short fails: none of that proves service is
 * unaffected.
 */
export function decodeElementorPostLoop(
  html: string,
  source: string,
  now: number,
  excludedTitleIncludes: readonly string[] = [],
  maxAgeMinutes?: number,
): DecodedFeed {
  if (!COMPLETE_PAGE.test(html)) throw new Error("Truncated news page");
  const excluded = excludedTitleIncludes.map((phrase) => phrase.toLowerCase());
  const items = elements(parse(html)).filter((node) => hasClass(node, "e-loop-item"));
  const alerts = new Map<string, GenericAlert>();
  let posts = 0;
  for (const item of items) {
    const within = elements(item);
    const dates = within.filter((node) => node.tagName === "time");
    const headings = within.filter((node) => hasClass(node, "elementor-heading-title"));
    if (!dates.length && !headings.length) continue;
    const anchors = within.filter(
      (node) => node.tagName === "a" && hasClass(node, "elementor-button-link"),
    );
    if (dates.length !== 1 || headings.length !== 1 || anchors.length !== 1)
      throw new Error("Unrecognized post");
    const date = plain(dates[0]);
    const title = plain(headings[0]);
    const href = anchors[0].attrs.find((attr) => attr.name === "href")?.value.trim() ?? "";
    if (!POST_DATE.test(date) || !title || !href) throw new Error("Incomplete post");
    posts += 1;
    if (excluded.some((phrase) => title.toLowerCase().includes(phrase))) continue;
    const [, monthName, day, year] = POST_DATE_PARTS.exec(date) ?? [];
    const month = MONTHS.indexOf(monthName ?? "");
    if (month < 0) throw new Error("Incomplete post");
    // The listing gives a calendar day only. Day-level precision is enough for an age limit.
    const postedAt = Date.UTC(Number(year), month, Number(day));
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
  if (!posts) throw new Error("No posts; recovery is unconfirmed");
  return {
    header: { version: "elementor-post-loop", timestamp: now },
    tripUpdates: [],
    vehiclePositions: [],
    alerts: [...alerts.values()],
  };
}
