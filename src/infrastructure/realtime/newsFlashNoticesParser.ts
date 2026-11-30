import { parse, serializeOuter, type DefaultTreeAdapterTypes } from "parse5";
import { stripHtml } from "./stripHtml";
import { parseWallClock } from "./wallClock";
import type { DecodedFeed, GenericAlert } from "./gtfsRealtimeDecoder";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
// No `u` flag: word boundaries and case folding stay ASCII, matching the daemon.
export const COMPLETE_PAGE = /<\/html\s*>(?:\s|<!--(?:(?!-->)[\s\S])*-->)*$/i;
const OPEN_WORD = /\b(?:extended|originally|ongoing|indefinitely)\b/i;
const END_WORD = /\b(?:through|thru|until)\b/gi;
const END_DATE =
  /^(?:through|thru)\s+(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day,?\s+)?(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+([0-9]{1,2})(?:st|nd|rd|th)?,?\s+([2-9][0-9]{3})\b/i;
const WEEKDAY_RANGE = /\b(?:mon|tues|wednes|thurs|fri|satur|sun)days?\s+$/i;
/** HTML splits class lists on ASCII whitespace only. */
const CLASS_SPACE = /[\t\n\f\r ]+/;

function byClass(node: Node, name: string, found: Element[] = []): Element[] {
  if (
    "tagName" in node &&
    node.attrs.some((attr) => attr.name === "class" && attr.value.split(CLASS_SPACE).includes(name))
  )
    found.push(node);
  if ("childNodes" in node) for (const child of node.childNodes) byClass(child, name, found);
  return found;
}
function firstHref(node: Node): string {
  if ("tagName" in node && node.tagName === "a") {
    const href = node.attrs.find((attr) => attr.name === "href")?.value.trim();
    if (href) return href;
  }
  if ("childNodes" in node)
    for (const child of node.childNodes) {
      const href = firstHref(child);
      if (href) return href;
    }
  return "";
}
const plain = (node: Element) => stripHtml(serializeOuter(node)).replace(/\s+/gu, " ").trim();

/**
 * The instant a notice says it ends, or `null` for an impossible date. Only wording
 * whose every end phrase names the same full date counts; anything else, or text
 * saying the end moved or is unknown, stays open.
 */
export function statedEnd(text: string, timeZone: string): number | null | undefined {
  if (OPEN_WORD.test(text)) return undefined;
  const days = new Set<string>();
  for (const word of text.matchAll(END_WORD)) {
    const match = END_DATE.exec(text.slice(word.index));
    if (!match || WEEKDAY_RANGE.test(text.slice(0, word.index))) return undefined;
    const month = MONTHS.indexOf(match[1].slice(0, 3).toLowerCase()) + 1;
    days.add(`${match[3]}-${month}-${Number(match[2])}`);
  }
  if (days.size !== 1) return undefined;
  const [year, month, day] = [...days][0].split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  // The stated day is included, so the notice ends at the following local midnight.
  date.setUTCDate(day + 1);
  try {
    return parseWallClock(`${date.toISOString().slice(0, 10)} 00:00:00`, timeZone);
  } catch {
    return null;
  }
}

/**
 * Reads CivicPlus News Flash widgets. A notice stays active while listed unless its
 * wording states a full end date. A page without a widget or notices, or one cut
 * short, fails: neither proves that service is unaffected.
 */
export function decodeNewsFlashNotices(
  html: string,
  source: string,
  now: number,
  timeZone: string,
): DecodedFeed {
  if (!COMPLETE_PAGE.test(html)) throw new Error("Truncated news page");
  const widgets = byClass(parse(html), "widgetNewsFlash");
  if (!widgets.length) throw new Error("No news widget; recovery is unconfirmed");
  let partial = false;
  const alerts = new Map<string, GenericAlert>();
  for (const widget of widgets) {
    const items = byClass(widget, "widgetItem");
    if (!items.length) throw new Error("Empty news widget; recovery is unconfirmed");
    for (const item of items) {
      const [heading, ...extraHeadings] = byClass(item, "widgetTitle");
      const [summary, ...extraSummaries] = byClass(item, "widgetDesc");
      if (!heading || !summary || extraHeadings.length || extraSummaries.length)
        throw new Error("Unrecognized news item");
      const title = plain(heading);
      const readOn = byClass(summary, "readOn")[0];
      const more = readOn ? plain(readOn) : "";
      const full = plain(summary);
      const body = more && full.endsWith(more) ? full.slice(0, -more.length).trim() : full;
      const href = firstHref(heading);
      if (!title || !body || !href) throw new Error("Incomplete news item");
      const link = new URL(href, source);
      if (link.protocol !== "https:" && link.protocol !== "http:")
        throw new Error("Unsupported news item link");
      const description = `${body}\n[Notice](${link.href})`;
      const end = statedEnd(`${title}\n${body}`, timeZone);
      if (end === null) partial = true;
      const existing = alerts.get(link.href);
      if (existing) {
        if (existing.title !== title || existing.description !== description)
          throw new Error("Conflicting news items share a link");
        continue;
      }
      alerts.set(link.href, {
        id: link.href,
        title,
        description,
        startsAt: 0,
        ...(typeof end === "number" ? { endsAt: end } : {}),
        routeIds: [],
        updatedAt: now,
      });
    }
  }
  return {
    header: { version: "news-flash-notices", timestamp: now },
    tripUpdates: [],
    vehiclePositions: [],
    alerts: [...alerts.values()],
    ...(partial ? { partial: true } : {}),
  };
}
