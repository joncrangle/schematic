import { parse, serializeOuter, type DefaultTreeAdapterTypes } from "parse5";
import { stripHtml } from "./stripHtml";
import { parseWallClock } from "./wallClock";
import type { DecodedFeed, GenericAlert } from "./gtfsRealtimeDecoder";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const POSTED = /^([A-Za-z]{3})[A-Za-z]*\.?\s+(\d{1,2}),\s*(\d{4})$/u;
const FOOTER = /^Route:\s*(.*)$/iu;
const LABEL_SEPARATOR = /\s*(?:,|;|\/|&|\band\b)\s*/iu;

const tag = (node: Node, name: string): node is Element =>
  "tagName" in node && node.tagName === name;
const parentOf = (node: Node): Element | null => {
  const parent = "parentNode" in node ? node.parentNode : null;
  return parent && "tagName" in parent ? parent : null;
};
const plain = (node: Node) => stripHtml(serializeOuter(node)).replace(/\s+/gu, " ").trim();

/** Template content never renders, so nothing inside one counts as a card part. */
function collect(node: Node, name: string, found: Element[] = []): Element[] {
  if (tag(node, "template")) return found;
  if (tag(node, name)) found.push(node);
  if ("childNodes" in node) for (const child of node.childNodes) collect(child, name, found);
  return found;
}
function identityHash(value: string): string {
  let hash = 2166136261;
  for (const byte of new TextEncoder().encode(value)) hash = Math.imul(hash ^ byte, 16777619) >>> 0;
  return hash.toString(16).padStart(8, "0");
}
function posted(value: string, timeZone: string): number {
  const match = POSTED.exec(value);
  const month = match ? MONTHS.indexOf(match[1].toLowerCase()) + 1 : 0;
  if (!match || !month) throw new Error("Unreadable posting date");
  const pad = (part: number | string) => String(part).padStart(2, "0");
  const instant = parseWallClock(`${match[3]}-${pad(month)}-${pad(match[2])} 00:00:00`, timeZone);
  if (!Number.isFinite(instant)) throw new Error("Unreadable posting date");
  return instant;
}

/**
 * Reads advisory cards that each hold a heading, a posting date, body text and a
 * `Route: <label>` footer. The page lists every operator route, so a footer naming
 * a route outside `routeNames` stays on the board as a network notice with its
 * label in the text rather than being dropped, and a card with no footer is kept
 * the same way. A card that cannot be read, or a page with no cards, fails: neither
 * proves that service is unaffected.
 */
export function decodeRouteFooterAlertCards(
  html: string,
  source: string,
  now: number,
  timeZone: string,
  routeNames: Readonly<Record<string, readonly string[]>> = {},
): DecodedFeed {
  if (!/<\/html\s*>/iu.test(html)) throw new Error("Truncated advisory page");
  const document = parse(html);
  const dates = collect(document, "p").filter((paragraph) => POSTED.test(plain(paragraph)));
  if (!dates.length) throw new Error("No advisory cards; recovery is unconfirmed");
  const headings = (node: Node) => collect(node, "h2");
  const postings = (node: Node) =>
    collect(node, "p").filter((paragraph) => POSTED.test(plain(paragraph)));
  let partial = false;
  const alerts = new Map<string, GenericAlert & { routeIds: string[] }>();
  const taken = new Set<Element>();
  for (const date of dates) {
    // Climb to the lowest ancestor holding a heading, then widen while the card stays single.
    let found = parentOf(date);
    while (found && !headings(found).length) found = parentOf(found);
    if (!found || found.tagName === "html") throw new Error("Posting date without a card heading");
    let card: Element = found;
    for (
      let up = parentOf(card);
      up &&
      up.tagName !== "body" &&
      up.tagName !== "html" &&
      headings(up).length === 1 &&
      postings(up).length === 1;
      up = parentOf(up)
    )
      card = up;
    if (headings(card).length !== 1 || postings(card).length !== 1)
      throw new Error("Ambiguous advisory card");
    if (taken.has(card)) throw new Error("Advisory card read twice");
    taken.add(card);

    const title = plain(headings(card)[0]);
    const paragraphs = collect(card, "p").filter((paragraph) => paragraph !== date);
    const footers = paragraphs.filter((paragraph) => FOOTER.test(plain(paragraph)));
    const body = paragraphs
      .filter((paragraph) => !footers.includes(paragraph))
      .map(plain)
      .filter(Boolean)
      .join("\n");
    if (!title || !body) throw new Error("Incomplete advisory card");
    const label = footers.map((footer) => FOOTER.exec(plain(footer))![1].trim()).join(", ");
    const tokens = [label, ...label.split(LABEL_SEPARATOR)]
      .map((token) => token.toLowerCase())
      .filter(Boolean);
    const routeIds = Object.entries(routeNames)
      .filter(([, aliases]) => aliases.some((alias) => tokens.includes(alias.toLowerCase())))
      .map(([id]) => id)
      .sort();
    let startsAt = 0;
    try {
      startsAt = posted(plain(date), timeZone);
    } catch {
      // An unreadable stamp keeps the notice active, but the read is no longer complete.
      partial = true;
    }
    const description = label ? `${body}\nRoute: ${label}` : body;
    const key = `${startsAt}|${title}|${description}`;
    if (alerts.has(key)) continue;
    alerts.set(key, {
      id: `${source}#${identityHash(key)}`,
      title,
      description,
      startsAt,
      routeIds,
      updatedAt: now,
    });
  }
  return {
    header: { version: "route-footer-alert-cards", timestamp: now },
    tripUpdates: [],
    vehiclePositions: [],
    alerts: [...alerts.values()],
    ...(partial ? { partial: true } : {}),
  };
}
