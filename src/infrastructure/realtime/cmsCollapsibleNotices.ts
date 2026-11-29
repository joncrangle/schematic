import { parseFragment, serializeOuter, type DefaultTreeAdapterTypes } from "parse5";
import * as Schema from "effect/Schema";
import { hasWholeToken } from "./serviceAnnouncementBoardParser";
import { stripHtml } from "./stripHtml";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

const PageDocument = Schema.Struct({ content: Schema.String });

const isElement = (node: Node): node is Element => "tagName" in node;
const children = (node: Node): readonly Node[] => ("childNodes" in node ? node.childNodes : []);
const attribute = (element: Element, name: string): string =>
  element.attrs.find((attr) => attr.name === name)?.value ?? "";
const hasClass = (element: Element, name: string): boolean =>
  attribute(element, "class").split(/\s+/u).includes(name);
const collapse = (text: string): string => text.replace(/\s+/gu, " ").trim();
const textOf = (element: Element): string => stripHtml(serializeOuter(element));
const LINE_RANGE = /\bbetween\b|\b(?:north|south)\s+of\b|\bfrom\b.+\bto\b/iu;

function descendants(node: Node, match: (element: Element) => boolean): Element[] {
  return children(node).flatMap((child) => [
    ...(isElement(child) && match(child) ? [child] : []),
    ...descendants(child, match),
  ]);
}

function linkLine(anchor: Element): string[] {
  let url: URL;
  try {
    url = new URL(attribute(anchor, "href"));
  } catch {
    return [];
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return [];
  const label = collapse(textOf(anchor).replace(/[[\]]/gu, ""));
  const href = url.href.replace(/\(/gu, "%28").replace(/\)/gu, "%29");
  return [`[${label || url.hostname}](${href})`];
}

/**
 * Reads the collapsible panels of a CMS page document. Content outside the panels marks the read
 * partial, and a page with no panels fails, since neither proves that service is clear.
 */
export function normalizeCmsCollapsibleNotices(
  payload: unknown,
  stopNames: Readonly<Record<string, readonly string[]>> = {},
): { alerts: unknown[]; partial: boolean } {
  const { content } = Schema.decodeUnknownSync(PageDocument)(payload);
  const panels: Element[] = [];
  let partial = false;
  const walk = (node: Node): void => {
    for (const child of children(node)) {
      if (child.nodeName === "#text") {
        if (collapse((child as DefaultTreeAdapterTypes.TextNode).value)) partial = true;
      } else if (isElement(child)) {
        if (hasClass(child, "collapsible-item")) panels.push(child);
        else if (!["h1", "script", "style"].includes(child.tagName)) {
          if (child.tagName === "img" || child.tagName === "iframe") partial = true;
          walk(child);
        }
      }
    }
  };
  walk(parseFragment(content));
  if (!panels.length) throw new Error("No recognizable notices; recovery is unconfirmed");

  const ids = new Set<string>();
  const alerts = panels.map((panel) => {
    const part = (name: string) => descendants(panel, (element) => hasClass(element, name));
    const [heading, ...otherHeadings] = part("collapsible-item-title");
    const [body, ...otherBodies] = part("collapsible-item-body");
    const title = heading ? collapse(textOf(heading)) : "";
    if (
      !title ||
      !body ||
      otherHeadings.length ||
      otherBodies.length ||
      part("collapsible-item").length
    )
      throw new Error("Unreadable notice panel");
    const id = `cms-notice:${collapse(attribute(panel, "id")) || title}`;
    if (ids.has(id)) throw new Error("Repeated notice identity");
    ids.add(id);
    const text = textOf(body);
    const links = descendants(body, (element) => element.tagName === "a").flatMap(linkLine);
    if (!text && !links.length) partial = true;
    const description = [text, ...links].filter(Boolean).join("\n");
    // Only a headline names the affected station; body copy also lists alternatives.
    // A range's endpoints would narrow a line disruption to those two stations.
    const stops = LINE_RANGE.test(title)
      ? []
      : Object.entries(stopNames)
          .filter(([, names]) => names.some((name) => hasWholeToken(title, name)))
          .map(([stopId]) => stopId)
          .sort();
    return {
      id,
      title,
      ...(description ? { description } : {}),
      ...(stops.length ? { stops, targets: stops.map((stopId) => ({ stopId })) } : {}),
    };
  });
  return { alerts, partial };
}
