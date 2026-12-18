import { parse, serializeOuter, type DefaultTreeAdapterTypes } from "parse5";
import { inlineText, stripHtml } from "./stripHtml";
import { COMPLETE_PAGE } from "./newsFlashNoticesParser";
import type { DecodedFeed, GenericAlert } from "./gtfsRealtimeDecoder";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

const CATEGORY = "rider-alert-drawer";
const CONTAINERS = new Set([
  "div",
  "section",
  "article",
  "ul",
  "ol",
  "table",
  "thead",
  "tbody",
  "tfoot",
]);
const MEDIA = new Set(["img", "iframe", "video", "object", "embed", "picture"]);
const INERT = new Set(["script", "style", "template", "noscript"]);
/** HTML splits class lists on ASCII whitespace only. */
const CLASS_SPACE = /[\t\n\f\r ]+/;
const ROUTE_CLASS = /^route-([0-9]+)$/;
/** A filter label leads with the route designator, then a spaced dash and its name. */
const LABEL_DASH = /\s+[-–—]\s+/u;
const TRAILING_DASH = /[\s\-–—]+$/u;

function find(node: Node, test: (element: Element) => boolean, found: Element[] = []): Element[] {
  if ("tagName" in node && test(node)) found.push(node);
  if ("childNodes" in node) for (const child of node.childNodes) find(child, test, found);
  return found;
}
const attr = (node: Element, name: string) =>
  node.attrs.find((entry) => entry.name === name)?.value ?? "";
const classes = (node: Element) => attr(node, "class").split(CLASS_SPACE).filter(Boolean);
const hasClass = (node: Element, name: string) => classes(node).includes(name);
const byClass = (node: Node, name: string) => find(node, (element) => hasClass(element, name));
const byTag = (node: Node, name: string) => find(node, (element) => element.tagName === name);
const plain = (node: Element) => stripHtml(serializeOuter(node)).replace(/\s+/gu, " ").trim();

/** `<noscript>` never renders for a scripted rider, and the daemon serializes it differently. */
function dropNoscript(node: Element | DefaultTreeAdapterTypes.Document): void {
  node.childNodes = node.childNodes.filter((child) => child.nodeName !== "noscript");
  for (const child of node.childNodes) if ("childNodes" in child) dropNoscript(child);
}

function linesOf(root: Element, lines: string[] = []): string[] {
  for (const child of root.childNodes) {
    if (child.nodeName === "#text") {
      const text = (child as DefaultTreeAdapterTypes.TextNode).value.replace(/\s+/gu, " ").trim();
      if (text) lines.push(text);
    } else if ("tagName" in child && !INERT.has(child.tagName)) {
      if (CONTAINERS.has(child.tagName)) linesOf(child, lines);
      else {
        // A timetable row is one line; plain text would glue its cells together.
        const text = child.tagName === "tr" ? inlineText(child.childNodes) : plain(child);
        if (text) lines.push(text);
      }
    }
  }
  return lines;
}

function webLink(href: string, source: string): string | undefined {
  if (!href || href.startsWith("#") || !URL.canParse(href, source)) return undefined;
  const link = new URL(href, source);
  return link.protocol === "https:" || link.protocol === "http:" ? link.href : undefined;
}

type Notice = { title: string; lines: string[]; links: string[]; routeIds: string[] };

/**
 * Scope comes from the route filter tags. A tag the filter or the manifest cannot
 * name, or a number in the title that no tag covers, leaves the notice systemwide.
 */
function scope(
  item: Element,
  title: string,
  labels: ReadonlyMap<string, string>,
  routeNames: Readonly<Record<string, readonly string[]>> | undefined,
): string[] {
  const routeIds = new Set<string>();
  const designators = new Set<string>();
  for (const name of classes(item)) {
    const term = ROUTE_CLASS.exec(name)?.[1];
    if (term === undefined) continue;
    const designator = labels.get(term)?.split(LABEL_DASH)[0]?.trim();
    if (!designator) return [];
    designators.add(designator.toUpperCase());
    const ids = routeNames
      ? Object.entries(routeNames)
          .filter(([, names]) => names.includes(designator))
          .map(([id]) => id)
      : [designator];
    if (!ids.length) return [];
    for (const id of ids) routeIds.add(id);
  }
  const named = title.match(/\b[0-9]+[A-Za-z]?\b/g) ?? [];
  return named.every((token) => designators.has(token.toUpperCase())) ? [...routeIds] : [];
}

function drawerNotices(
  document: DefaultTreeAdapterTypes.Document,
  source: string,
  routeNames: Readonly<Record<string, readonly string[]>> | undefined,
): Notice[] {
  const drawers = byClass(document, "sb-alert-drawer");
  if (drawers.length !== 1) throw new Error("No rider alert list; recovery is unconfirmed");
  const [drawer] = drawers as [Element];
  const lists = byClass(drawer, "sb-alert-list");
  const items = lists.length === 1 ? byClass(lists[0]!, "sb-alert-list__item") : [];
  if (lists.length !== 1 || byClass(document, "sb-alert-list__item").length !== items.length)
    throw new Error("Unrecognized rider alert markup");
  // The heading states how many alerts are listed, so a short or reshaped list fails.
  const counts = byClass(drawer, "sb-alert-drawer__top")
    .flatMap((top) => byTag(top, "h2"))
    .flatMap((heading) => byTag(heading, "span"))
    .map(plain);
  if (counts.length !== 1 || counts[0] !== String(items.length))
    throw new Error("Rider alert count does not match the list");
  const labels = new Map(
    byTag(drawer, "option").map((option) => [attr(option, "value"), plain(option)]),
  );
  const more = byClass(drawer, "sb-alert-drawer__bottom")
    .flatMap((bottom) => byTag(bottom, "a"))
    .map((anchor) => webLink(attr(anchor, "href"), source))
    .find((link) => link !== undefined);
  return items.map((item) => {
    const contents = byClass(item, "sb-alert-list__content");
    if (contents.length !== 1) throw new Error("Unrecognized rider alert");
    const [content] = contents as [Element];
    const lines = linesOf(content);
    const strong = byTag(content, "strong")[0];
    const title = (strong ? plain(strong) : "") || lines[0] || "";
    // An image-only alert still lists, pointing the rider at the page.
    if (!title && !find(content, (node) => MEDIA.has(node.tagName)).length)
      throw new Error("Incomplete rider alert");
    return {
      title: title || "Rider alert",
      lines: lines.filter((line) => line.replace(TRAILING_DASH, "") !== title),
      links: [`[Rider alerts](${more ?? source})`],
      routeIds: scope(item, title, labels, routeNames),
    };
  });
}

/** Announcements sit between the page top and the home banner, outside the alert drawer. */
function announcements(document: DefaultTreeAdapterTypes.Document, source: string): Notice[] {
  const main = byTag(document, "main");
  const blocks = main.length === 1 ? main[0]!.childNodes.filter((node) => "tagName" in node) : [];
  const banner = blocks.findIndex((block) => hasClass(block, "sb-banner--home"));
  if (banner < 0) throw new Error("Unrecognized announcement layout");
  return blocks.slice(0, banner).flatMap((block) => {
    const lines = INERT.has(block.tagName) ? [] : linesOf(block);
    if (!lines.length && !find(block, (node) => MEDIA.has(node.tagName)).length) return [];
    const heading = find(block, (node) => /^h[1-6]$/.test(node.tagName))[0];
    const title = (heading ? plain(heading) : "") || lines[0] || "Announcement";
    const links = byTag(block, "a").flatMap((anchor) => {
      const link = webLink(attr(anchor, "href"), source);
      return link ? [`[${plain(anchor) || "Details"}](${link})`] : [];
    });
    return [
      {
        title,
        lines: lines.filter((line) => line !== title),
        links: links.length ? links : [`[Details](${source})`],
        routeIds: [],
      },
    ];
  });
}

/**
 * Reads the rider alert drawer a public page embeds, plus the announcements above
 * its home banner. No date or impact is read from the wording.
 */
export function decodeRiderAlertDrawer(
  html: string,
  source: string,
  now: number,
  routeNames?: Readonly<Record<string, readonly string[]>>,
): DecodedFeed {
  if (!COMPLETE_PAGE.test(html)) throw new Error("Truncated rider alert page");
  const document = parse(html);
  dropNoscript(document);
  const notices = [
    ...announcements(document, source),
    ...drawerNotices(document, source, routeNames),
  ];
  const alerts = new Map<string, GenericAlert>();
  // Numbering repeated titles from the bottom keeps the older notices' IDs.
  for (const { title, lines, links, routeIds } of notices.reverse()) {
    const description = [...lines, ...links].join("\n");
    const slug =
      title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "") || "notice";
    let id = `${source}#${slug}`;
    for (let copy = 2; alerts.has(id); copy += 1) id = `${source}#${slug}-${copy}`;
    alerts.set(id, {
      id,
      title,
      description,
      effect: "UNKNOWN_EFFECT",
      category: CATEGORY,
      sourceFields: { category: CATEGORY },
      routeIds,
      stopScoped: false,
      startsAt: 0,
      updatedAt: now,
    });
  }
  return {
    header: { version: CATEGORY, timestamp: now },
    tripUpdates: [],
    vehiclePositions: [],
    alerts: [...alerts.values()].reverse(),
  };
}
