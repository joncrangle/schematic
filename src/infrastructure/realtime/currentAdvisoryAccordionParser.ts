import { parse, serializeOuter, type DefaultTreeAdapterTypes } from "parse5";
import { stripHtml } from "./stripHtml";
import { COMPLETE_PAGE } from "./newsFlashNoticesParser";
import type { DecodedFeed, GenericAlert } from "./gtfsRealtimeDecoder";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

// No `u` flag: word boundaries and case folding stay ASCII, matching the daemon.
const ADVISORY_TITLE = /\badvisor(?:y|ies)\b/i;
const ARCHIVE_CAPTION = /^(?:completed|archived|past|expired)\b/i;
const RULE_LINE = /^_{5,}$/;
const CATEGORY = "current-advisory-accordion";
const BOLD = new Set(["b", "strong"]);
const CONTAINERS = new Set(["div", "section", "article"]);
const MEDIA = new Set(["img", "iframe", "video", "object", "embed"]);
const INERT = new Set(["script", "style", "template"]);
const HEADING = /^h[1-6]$/;
/** HTML splits class lists on ASCII whitespace only. */
const CLASS_SPACE = /[\t\n\f\r ]+/;

/** Wording is never read for scope, dates or impact; manifest rules rate the category. */
const NETWORK_NOTICE = {
  effect: "UNKNOWN_EFFECT",
  category: CATEGORY,
  sourceFields: { category: CATEGORY },
  routeIds: [],
  stopScoped: false,
  startsAt: 0,
};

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

/** Whether a paragraph's first line is wholly bold, which editors use as a notice title. */
function opensBold(paragraph: Element): boolean {
  let seen = false;
  let plainText = false;
  const walk = (node: Node, bold: boolean): boolean => {
    if (node.nodeName === "#text") {
      if ((node as DefaultTreeAdapterTypes.TextNode).value.trim()) {
        seen = true;
        plainText ||= !bold;
      }
      return false;
    }
    if (!("tagName" in node) || INERT.has(node.tagName)) return false;
    if (node.tagName === "br") return seen;
    return node.childNodes.some((child) => walk(child, bold || BOLD.has(node.tagName)));
  };
  walk(paragraph, false);
  return seen && !plainText;
}

interface Section {
  lines: string[];
  media: boolean;
}

/** How a board walk treats an element: leave it out, or keep its sections to itself. */
type Role = "skip" | "apart";

/** Notices are separated by rules, headings, or bold titles, whichever the editor used. */
function sectionsOf(root: Element, roles = new Map<Element, Role>()): Section[] {
  const sections: Section[] = [];
  let current: Section = { lines: [], media: false };
  const flush = () => {
    if (current.lines.length || current.media) sections.push(current);
    current = { lines: [], media: false };
  };
  const walk = (node: Element) => {
    for (const child of node.childNodes) {
      if (child.nodeName === "#text") {
        const text = (child as DefaultTreeAdapterTypes.TextNode).value.replace(/\s+/gu, " ").trim();
        if (text) current.lines.push(text);
        continue;
      }
      if (!("tagName" in child) || INERT.has(child.tagName)) continue;
      const role = roles.get(child);
      if (role === "skip") continue;
      if (role === "apart") {
        flush();
        walk(child);
        flush();
        continue;
      }
      if (CONTAINERS.has(child.tagName) || find(child, (element) => roles.has(element)).length) {
        walk(child);
        continue;
      }
      const text = plain(child);
      if (child.tagName === "hr" || RULE_LINE.test(text)) {
        flush();
        continue;
      }
      const boldTitle =
        child.tagName === "p" &&
        current.lines.length > 1 &&
        !text.endsWith(":") &&
        opensBold(child);
      if ((HEADING.test(child.tagName) || boldTitle) && text) flush();
      if (text) current.lines.push(text);
      if (find(child, (element) => MEDIA.has(element.tagName)).length) current.media = true;
    }
  };
  walk(root);
  flush();
  return sections;
}

/**
 * Reads the current cards of an advisory accordion, skipping its archive. Every
 * notice is systemwide with no stated period. The read is always partial: the
 * board cannot prove that service it does not mention is unaffected.
 */
export function decodeCurrentAdvisoryAccordion(
  html: string,
  source: string,
  now: number,
): DecodedFeed {
  if (!COMPLETE_PAGE.test(html)) throw new Error("Truncated advisory page");
  const document = parse(html);
  dropNoscript(document);
  const boards = byClass(document, "accordion").flatMap((board) => {
    const title = byClass(board, "widget-title").find((element) =>
      ADVISORY_TITLE.test(plain(element)),
    );
    return title ? [{ board, title, cards: byClass(board, "card") }] : [];
  });
  let currentCards = 0;
  const alerts = new Map<string, GenericAlert>();
  const add = (sections: Section[], heading: string) => {
    let previousTitle: string | undefined;
    for (const { lines } of sections) {
      // Media without text cannot be read, so the board's own heading points to it.
      const [title = heading, ...rest] = lines;
      // Editors repeat a title in bold; alone it is not another notice.
      if (lines.length === 1 && title.toLowerCase() === previousTitle) continue;
      previousTitle = title.toLowerCase();
      const body = rest.filter((line) => line.toLowerCase() !== previousTitle);
      const description = [...body, `[Advisories](${source})`].join("\n");
      const slug = title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
      let id = `${source}#${slug}`;
      for (let copy = 2; alerts.has(id); copy += 1) {
        const other = alerts.get(id)!;
        if (other.title === title && other.description === description) break;
        id = `${source}#${slug}-${copy}`;
      }
      alerts.set(id, { ...NETWORK_NOTICE, id, title, description, updatedAt: now });
    }
  };
  for (const { board, title, cards } of boards) {
    const roles = new Map<Element, Role>([[title, "skip"]]);
    const current: Element[] = [];
    for (const card of cards) {
      const header = byClass(card, "card-header")[0];
      const toggle = header && find(header, (element) => element.tagName === "button")[0];
      const bodies = byClass(card, "card-body");
      if (!toggle || bodies.length !== 1) throw new Error("Unrecognized advisory card");
      const archived = ARCHIVE_CAPTION.test(plain(toggle));
      roles.set(card, archived ? "skip" : "apart");
      if (archived) continue;
      roles.set(toggle, "skip").set(bodies[0], "skip");
      current.push(bodies[0]);
    }
    currentCards += current.length;
    const heading = plain(title);
    // Whatever the board holds beside its cards' own parts is a notice too.
    add(sectionsOf(board, roles), heading);
    for (const body of current) add(sectionsOf(body), heading);
  }
  if (!currentCards && !alerts.size) {
    throw new Error("No current advisory card; recovery is unconfirmed");
  }
  return {
    header: { version: CATEGORY, timestamp: now },
    tripUpdates: [],
    vehiclePositions: [],
    alerts: [...alerts.values()],
    partial: true,
  };
}
