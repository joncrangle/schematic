import { parse, serializeOuter, type DefaultTreeAdapterTypes } from "parse5";
import { inlineText, stripHtml } from "./stripHtml";
import { COMPLETE_PAGE } from "./newsFlashNoticesParser";
import type { DecodedFeed, GenericAlert } from "./gtfsRealtimeDecoder";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

const CATEGORY = "elementor-accordion-notices";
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
const MEDIA = new Set(["img", "iframe", "video", "object", "embed"]);
const INERT = new Set(["script", "style", "template", "noscript"]);
/** HTML splits class lists on ASCII whitespace only. */
const CLASS_SPACE = /[\t\n\f\r ]+/;

function find(node: Node, test: (element: Element) => boolean, found: Element[] = []): Element[] {
  if ("tagName" in node && test(node)) found.push(node);
  if ("childNodes" in node) for (const child of node.childNodes) find(child, test, found);
  return found;
}
const byClass = (node: Node, name: string) =>
  find(node, (element) =>
    element.attrs.some(
      (attr) => attr.name === "class" && attr.value.split(CLASS_SPACE).includes(name),
    ),
  );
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

/**
 * Reads an Elementor accordion widget used as a rider bulletin board: one notice
 * per item. No route, date or impact is read from the wording, so manifest rules
 * rate the category. The read is always partial, because editors leave old items
 * listed and the page cannot prove that service it does not mention is unaffected.
 */
export function decodeElementorAccordionNotices(
  html: string,
  source: string,
  now: number,
): DecodedFeed {
  if (!COMPLETE_PAGE.test(html)) throw new Error("Truncated bulletin page");
  const document = parse(html);
  dropNoscript(document);
  const items = byClass(document, "elementor-accordion-item");
  if (!items.length) throw new Error("No bulletin items; recovery is unconfirmed");
  // A bulletin in markup the items don't cover would otherwise vanish from the board.
  if (
    byClass(document, "elementor-tab-title").length !== items.length ||
    byClass(document, "elementor-tab-content").length !== items.length ||
    byClass(document, "e-n-accordion-item").length
  )
    throw new Error("Unrecognized bulletin markup");
  const alerts = new Map<string, GenericAlert>();
  // Boards list newest first. Numbering repeated titles from the bottom keeps the
  // older notices' IDs when the operator reuses a title for a new one.
  for (const item of items.reverse()) {
    const titles = byClass(item, "elementor-tab-title");
    const bodies = byClass(item, "elementor-tab-content");
    if (titles.length !== 1 || bodies.length !== 1) throw new Error("Unrecognized bulletin item");
    const title = plain(titles[0]);
    const lines = linesOf(bodies[0]);
    // An image-only bulletin still lists, pointing the rider at the page.
    if (!title || (!lines.length && !find(bodies[0], (node) => MEDIA.has(node.tagName)).length))
      throw new Error("Incomplete bulletin item");
    const description = [...lines, `[Rider alerts](${source})`].join("\n");
    const slug =
      title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "") || "notice";
    let id = `${source}#${slug}`;
    for (let copy = 2; alerts.has(id); copy += 1) {
      const other = alerts.get(id)!;
      if (other.title === title && other.description === description) break;
      id = `${source}#${slug}-${copy}`;
    }
    alerts.set(id, {
      id,
      title,
      description,
      effect: "UNKNOWN_EFFECT",
      category: CATEGORY,
      sourceFields: { category: CATEGORY },
      routeIds: [],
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
    partial: true,
  };
}
