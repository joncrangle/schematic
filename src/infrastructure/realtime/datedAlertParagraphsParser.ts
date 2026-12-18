import { parse, serializeOuter, type DefaultTreeAdapterTypes } from "parse5";
import { stripHtml } from "./stripHtml";
import { COMPLETE_PAGE } from "./newsFlashNoticesParser";
import { hasWholeToken } from "./serviceAnnouncementBoardParser";
import type { DecodedFeed, GenericAlert } from "./gtfsRealtimeDecoder";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

const CATEGORY = "dated-alert-paragraphs";
// No `u` flag: word boundaries and case folding stay ASCII, matching the daemon.
const STAMP = /^([0-9]{1,2}\/[0-9]{1,2}\/20[0-9]{2} [0-9]{1,2}:[0-9]{2} [AP]M) ?- ?(.*)$/i;
const LIST = String.raw`[0-9]+[a-z]?(?:(?: ?, ?(?:and )?| and | ?& ?)[0-9]+[a-z]?)*`;
const HEADLINE_ROUTES = new RegExp(String.raw`^[^0-9]*\bon routes? (${LIST})$`, "i");
const ROUTE_WORD = /\broutes?\b/gi;
/** A headline that may reach past the routes it lists. */
const UNBOUNDED = /\b(?:all|but|every|except|other)\b/i;
const NETWORK_BODY = /\b(?:all|every) (?:[a-z]+ )?(?:routes?|buses|service)\b|system-?wide/i;
const INERT = new Set([
  "script",
  "style",
  "template",
  "noscript",
  "form",
  "nav",
  "footer",
  "aside",
]);
const MEDIA = new Set(["img", "iframe", "video", "object", "embed", "svg"]);

const isElement = (node: Node): node is Element => "tagName" in node;
const elements = (node: Node, found: Element[] = []): Element[] => {
  if (!("childNodes" in node)) return found;
  for (const child of node.childNodes)
    if (isElement(child) && !INERT.has(child.tagName)) {
      found.push(child);
      elements(child, found);
    }
  return found;
};
const lines = (node: Element) =>
  stripHtml(serializeOuter(node))
    .split("\n")
    .map((line) => line.replace(/\s+/gu, " ").trim())
    .filter(Boolean);
const isStamped = (node: Element) => node.tagName === "p" && STAMP.test(lines(node)[0] ?? "");

function identity(value: string): string {
  let hash = 2_166_136_261;
  for (const byte of new TextEncoder().encode(value))
    hash = Math.imul(hash ^ byte, 16_777_619) >>> 0;
  return hash.toString(16).padStart(8, "0");
}

function links(node: Element, source: string): string[] {
  return elements(node).flatMap((anchor) => {
    const href = anchor.attrs.find((attr) => attr.name === "href")?.value.trim();
    if (anchor.tagName !== "a" || !href) return [];
    try {
      const url = new URL(href, source);
      if (url.protocol !== "https:" && url.protocol !== "http:") return [];
      return [`[Notice](${url.href.replace(/\(/gu, "%28").replace(/\)/gu, "%29")})`];
    } catch {
      return [];
    }
  });
}

/**
 * Scope comes only from a headline that ends by naming its routes, all of them
 * declared. Anything else stays network-wide, so a notice never narrows on a guess.
 */
function routeScope(
  headline: string,
  body: string,
  routeNames: Readonly<Record<string, readonly string[]>>,
): string[] {
  const resolve = (token: string) =>
    Object.entries(routeNames).find(([id, names]) =>
      [id, ...names].some((name) => name.toLowerCase() === token.toLowerCase()),
    )?.[0];
  const tokens = (list: string) => list.match(/[0-9]+[a-z]?/gi) ?? [];
  const listed = HEADLINE_ROUTES.exec(headline);
  if (!listed || headline.match(ROUTE_WORD)?.length !== 1 || UNBOUNDED.test(headline)) return [];
  const headlineIds = tokens(listed[1]).map(resolve);
  if (headlineIds.some((id) => id === undefined) || NETWORK_BODY.test(body)) return [];
  const ids = new Set(headlineIds as string[]);
  for (const [id, names] of Object.entries(routeNames))
    if (names.some((name) => hasWholeToken(body, name))) ids.add(id);
  const mentions = new RegExp(String.raw`\broutes?:? (${LIST})`, "gi");
  for (const mention of body.matchAll(mentions))
    for (const token of tokens(mention[1])) {
      const id = resolve(token);
      if (id !== undefined) ids.add(id);
    }
  return [...ids].sort();
}

/**
 * Reads an alert board written as paragraphs that each open with a date and time,
 * such as `6/1/2026 9:46 AM - Stop Closure on Route 87: …`. A notice stays active
 * while listed. Anything else written beside the paragraphs is a network notice.
 * A page cut short or without a dated paragraph fails: neither proves service is
 * unaffected.
 */
export function decodeDatedAlertParagraphs(
  html: string,
  source: string,
  now: number,
  routeNames: Readonly<Record<string, readonly string[]>> = {},
): DecodedFeed {
  if (!COMPLETE_PAGE.test(html)) throw new Error("Truncated alert page");
  const main = elements(parse(html)).find((node) => node.tagName === "main");
  if (!main) throw new Error("Missing main service content");
  const boards = new Set(
    elements(main)
      .filter(isStamped)
      .map((node) => node.parentNode as Element),
  );
  if (!boards.size) throw new Error("No dated alert notices; recovery is unconfirmed");

  let partial = false;
  const alerts = new Map<string, GenericAlert>();
  const add = (title: string, description: string, routeIds: string[]) => {
    const id = `${source}#${identity(`${title}\n${description}`)}`;
    alerts.set(id, {
      id,
      title,
      ...(description ? { description } : {}),
      effect: "UNKNOWN_EFFECT",
      category: CATEGORY,
      sourceFields: { category: CATEGORY },
      routeIds,
      stopScoped: false,
      startsAt: 0,
      updatedAt: now,
    });
  };
  const stamped = (node: Element) => {
    const [first, ...rest] = lines(node);
    const [, stamp, opening] = STAMP.exec(first)!;
    const body = [opening, ...rest].filter(Boolean);
    const headed = /^([^:]+):(?: (.*))?$/.exec(body[0] ?? "");
    const title = headed?.[1] ?? body[0] ?? stamp;
    const remainder = [headed?.[2], ...body.slice(1)].filter((line): line is string => !!line);
    add(
      title,
      [...remainder, ...links(node, source), stamp].join("\n"),
      headed ? routeScope(title, remainder.join(" "), routeNames) : [],
    );
  };
  const loose = (node: Node) => {
    if (!isElement(node)) {
      const text = "value" in node ? node.value.replace(/\s+/gu, " ").trim() : "";
      if (text) add(text, "", []);
      return;
    }
    if (INERT.has(node.tagName)) return;
    if (isStamped(node)) return stamped(node);
    const inner = elements(node);
    if (inner.some(isStamped)) return node.childNodes.forEach(loose);
    const [title, ...rest] = lines(node);
    const media = [node, ...inner].some((element) => MEDIA.has(element.tagName));
    if (media) partial = true;
    if (title) add(title, [...rest, ...links(node, source)].join("\n"), []);
    // A picture of an advisory cannot be read, only pointed to.
    else if (media) add("Service alert", `[Notice](${source})`, []);
  };
  // A board inside another board is already read by the outer walk.
  const nested = (board: Element) => {
    for (let node = board.parentNode; node && "tagName" in node; node = node.parentNode)
      if (boards.has(node)) return true;
    return false;
  };
  for (const board of boards) if (!nested(board)) board.childNodes.forEach(loose);

  return {
    header: { version: CATEGORY, timestamp: now },
    tripUpdates: [],
    vehiclePositions: [],
    alerts: [...alerts.values()],
    ...(partial ? { partial: true } : {}),
  };
}
