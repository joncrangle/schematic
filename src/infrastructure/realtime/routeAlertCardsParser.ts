import { parse, serializeOuter, type DefaultTreeAdapterTypes } from "parse5";
import { stripHtml } from "./stripHtml";
import { parseWallClock } from "./wallClock";
import type { DecodedFeed, GenericAlert } from "./gtfsRealtimeDecoder";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const STAMP = /^([A-Za-z]{3})[A-Za-z]*\.?\s+(\d{1,2}),\s*(\d{4})\s+(\d{1,2}):(\d{2})\s*([ap])m$/iu;
const NUMBERED_ROUTE = /^Route\s+([0-9A-Z]{1,5})$/iu;
const HEADLINE = /^(.*?[a-z0-9)]{3})\.\s+[A-Z]/u;

function byClass(node: Node, name: string, found: Element[] = []): Element[] {
  if (
    "tagName" in node &&
    node.attrs.some((attr) => attr.name === "class" && attr.value.split(/\s+/u).includes(name))
  )
    found.push(node);
  if ("childNodes" in node) for (const child of node.childNodes) byClass(child, name, found);
  return found;
}
const plain = (node: Node) => stripHtml(serializeOuter(node)).replace(/\s+/gu, " ").trim();
function field(card: Element, name: string): string {
  const found = byClass(card, name);
  if (found.length > 1) throw new Error(`Ambiguous advisory card ${name}`);
  return found[0] ? plain(found[0]) : "";
}
function instant(value: string, timeZone: string): number {
  const match = STAMP.exec(value);
  const month = match ? MONTHS.indexOf(match[1].toLowerCase()) + 1 : 0;
  const hour = Number(match?.[4]);
  if (!match || !month || hour < 1 || hour > 12) throw new Error("Unreadable advisory date");
  const pad = (part: number | string) => String(part).padStart(2, "0");
  return parseWallClock(
    `${match[3]}-${pad(month)}-${pad(match[2])} ${pad((hour % 12) + (match[6].toLowerCase() === "p" ? 12 : 0))}:${match[5]}:00`,
    timeZone,
  );
}
function identityHash(value: string): string {
  let hash = 2166136261;
  for (const byte of new TextEncoder().encode(value)) hash = Math.imul(hash ^ byte, 16777619) >>> 0;
  return hash.toString(16).padStart(8, "0");
}

/**
 * Reads route advisory cards with labelled start and optional end stamps; a card
 * without an end stays active while listed. A page without cards, or one cut
 * short, fails: neither proves that service is unaffected.
 */
export function decodeRouteAlertCards(
  html: string,
  source: string,
  now: number,
  timeZone: string,
  routeNames: Readonly<Record<string, readonly string[]>> = {},
): DecodedFeed {
  if (!/<\/html\s*>/iu.test(html)) throw new Error("Truncated advisory page");
  const cards = byClass(parse(html), "route-alert");
  if (!cards.length) throw new Error("No advisory cards; recovery is unconfirmed");
  let partial = false;
  const alerts = new Map<string, GenericAlert & { routeIds: string[] }>();
  for (const card of cards) {
    const label = field(card, "title"),
      body = field(card, "description"),
      variant = field(card, "route-variant"),
      start = field(card, "start-date").replace(/^Start:\s*/iu, ""),
      end = field(card, "end-date").replace(/^End:\s*/iu, "");
    if (!label || !body || !start) throw new Error("Incomplete advisory card");
    const lower = label.toLowerCase();
    const named = Object.entries(routeNames)
      .filter(([, aliases]) => aliases.some((alias) => alias.toLowerCase() === lower))
      .map(([id]) => id)
      .sort();
    const numbered = NUMBERED_ROUTE.exec(label)?.[1].toUpperCase();
    const routeIds = named.length ? named : numbered ? [numbered] : [];
    // An unread route label must never let that route look clear.
    if (!routeIds.length) {
      partial = true;
      continue;
    }
    let startsAt = 0;
    let endsAt: number | undefined;
    try {
      startsAt = instant(start, timeZone);
      if (end && !/^until further notice$/iu.test(end)) {
        const closing = instant(end, timeZone);
        if (closing <= startsAt) throw new Error("Advisory ends before it starts");
        endsAt = closing;
      }
    } catch {
      partial = true;
    }
    const description = variant ? `${variant}\n${body}` : body;
    // One notice repeated under several routes is one rider-facing alert.
    const key = JSON.stringify([startsAt, endsAt ?? null, description]);
    const existing = alerts.get(key);
    if (existing) {
      for (const id of routeIds) if (!existing.routeIds.includes(id)) existing.routeIds.push(id);
      continue;
    }
    alerts.set(key, {
      id: `${source}#${identityHash(`${startsAt}|${endsAt ?? ""}|${description}`)}`,
      title: HEADLINE.exec(body)?.[1] ?? body.replace(/\.$/u, ""),
      description,
      startsAt,
      ...(endsAt === undefined ? {} : { endsAt }),
      routeIds: [...routeIds],
      updatedAt: now,
    });
  }
  return {
    header: { version: "route-alert-cards", timestamp: now },
    tripUpdates: [],
    vehiclePositions: [],
    alerts: [...alerts.values()],
    ...(partial ? { partial: true } : {}),
  };
}
