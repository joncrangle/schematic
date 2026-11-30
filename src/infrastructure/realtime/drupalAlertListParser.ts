import { parse, serializeOuter, type DefaultTreeAdapterTypes } from "parse5";
import { stripHtml } from "./stripHtml";
import { COMPLETE_PAGE } from "./newsFlashNoticesParser";
import { formatNoticeText } from "./htmlNoticeText";
import { stableAlertFallbackId } from "~/domain/alerts/stableAlertId";
import type { DecodedFeed, GenericAlert } from "./gtfsRealtimeDecoder";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;
type Parent = DefaultTreeAdapterTypes.ParentNode;

const CATEGORY = "drupal-alert-list";
/** The only wording that reads as an empty board. */
const EMPTY = /^No current service alerts\.?$/i;
/** HTML splits class lists on ASCII whitespace only. */
const CLASS_SPACE = /[\t\n\f\r ]+/;
const MEDIA = new Set(["img", "iframe", "video", "audio", "object", "embed", "svg", "canvas"]);
const INERT = new Set(["script", "style", "template", "noscript"]);

const attr = (node: Element, name: string) => node.attrs.find((a) => a.name === name)?.value;
const hasClass = (node: Element, name: string) =>
  attr(node, "class")?.split(CLASS_SPACE).includes(name) ?? false;
function elements(node: Node, found: Element[] = []): Element[] {
  if (!("childNodes" in node)) return found;
  for (const child of node.childNodes)
    if ("tagName" in child) {
      found.push(child);
      elements(child, found);
    }
  return found;
}
const plain = (node: Element) => stripHtml(serializeOuter(node)).replace(/\s+/gu, " ").trim();
const hasMedia = (node: Element) => elements(node).some((e) => MEDIA.has(e.tagName));
function prune(node: Parent, drop: (element: Element) => boolean): void {
  node.childNodes = node.childNodes.filter((child) => !("tagName" in child) || !drop(child));
  for (const child of node.childNodes) if ("tagName" in child) prune(child, drop);
}
const isAlertList = (node: Element) => node.tagName === "ul" && hasClass(node, "alert-list");
const isListRow = (node: Element) =>
  node.tagName === "li" &&
  !!node.parentNode &&
  "tagName" in node.parentNode &&
  isAlertList(node.parentNode);
const isBannerAlert = (node: Element) =>
  node.tagName === "article" && hasClass(node, "node--type-alert");
const isPager = (node: Element) => hasClass(node, "pager") || hasClass(node, "pagination");
/** Drupal's message slot is furniture only while nothing is written into it. */
const isEmptyMessageSlot = (node: Element) =>
  attr(node, "data-drupal-messages-fallback") !== undefined && !plain(node) && !hasMedia(node);

/**
 * Reads a Drupal alerts page: the `ul.alert-list` in `main`, plus banner content it omits.
 * Every notice is network-wide and open ended; no route, date or age is read from its text.
 * Only the stated empty sentence reads as clear. Anything unrecognized stays a notice or fails.
 */
export function decodeDrupalAlertList(html: string, source: string, now: number): DecodedFeed {
  if (!COMPLETE_PAGE.test(html)) throw new Error("Truncated advisory page");
  const document = parse(html);
  // Inert content is never shown, so it is neither a notice nor part of one.
  prune(document, (e) => INERT.has(e.tagName));
  const page = elements(document);
  const mains = page.filter((e) => e.tagName === "main");
  if (mains.length !== 1) throw new Error("No main content; recovery is unconfirmed");
  const [main] = mains;
  const inMain = elements(main);
  const headings = inMain.filter((e) => e.tagName === "h1");
  const pageTitle = headings[0] ? plain(headings[0]) : "";
  // Only a lone heading styled as the page title is surely that title; any other heading
  // may carry a notice.
  const titleHeading =
    headings.length === 1 && hasClass(headings[0]!, "title") && !hasMedia(headings[0]!)
      ? headings[0]
      : undefined;
  if (!pageTitle) throw new Error("No page title; recovery is unconfirmed");

  let partial = inMain.some(isPager);
  // A route counting alerts that the list may not carry cannot confirm a complete board.
  if (page.some((e) => hasClass(e, "alert-count") && attr(e, "data-count")?.trim() !== "0"))
    partial = true;

  const alerts: GenericAlert[] = [];
  const listed: string[] = [];
  const add = (title: string, body: string) => {
    const link = `[Notice](${source})`;
    alerts.push({
      id: stableAlertFallbackId(CATEGORY, source, body || title),
      title,
      description: body ? `${body}\n${link}` : link,
      effect: "UNKNOWN_EFFECT",
      category: CATEGORY,
      sourceFields: { category: CATEGORY },
      routeIds: [],
      stopScoped: false,
      startsAt: 0,
      updatedAt: now,
    });
  };
  const read = (node: Element) => {
    const text = plain(node);
    const media = hasMedia(node);
    if (!text && !media) throw new Error("Empty advisory entry");
    // An image cannot be read, only pointed to.
    if (media) partial = true;
    const [first] = elements(node).filter((e) => e.tagName === "strong");
    const headline = first ? plain(first) : "";
    listed.push(text);
    add(
      headline && text.startsWith(headline) ? headline : pageTitle,
      formatNoticeText(node, source).replace(/\s+/gu, " ").trim(),
    );
  };

  const lists = inMain.filter(isAlertList);
  for (const list of lists) {
    const items = list.childNodes.filter(
      (child): child is Element => "tagName" in child && child.tagName === "li",
    );
    if (!items.length) throw new Error("Empty advisory list; recovery is unconfirmed");
    items.forEach(read);
  }
  for (const banner of page.filter(isBannerAlert)) {
    const text = plain(banner);
    if (!text || !listed.some((entry) => entry.includes(text))) read(banner);
    else if (hasMedia(banner)) partial = true;
  }

  // Alert blocks outside `main` can carry markup the banner article rule does not know.
  for (const block of page.filter((e) => hasClass(e, "view-alerts") && !inMain.includes(e))) {
    prune(block, isBannerAlert);
    if (plain(block) || hasMedia(block)) {
      partial = true;
      read(block);
    }
  }

  prune(
    main,
    (e) =>
      e === titleHeading || isPager(e) || isEmptyMessageSlot(e) || isListRow(e) || isBannerAlert(e),
  );
  const rest = plain(main);
  const media = hasMedia(main);
  if (EMPTY.test(rest) && !media) {
    // The empty sentence beside a notice is a contradiction.
    if (alerts.length) partial = true;
  } else if (rest || media) {
    partial = true;
    add(pageTitle, formatNoticeText(main, source).replace(/\s+/gu, " ").trim());
  } else if (!alerts.length) {
    throw new Error("No advisory list or empty state; recovery is unconfirmed");
  }
  return {
    header: { version: CATEGORY, timestamp: now },
    tripUpdates: [],
    vehiclePositions: [],
    alerts,
    // The page answered, so unread content makes a partial read that still pushes, never a failed one.
    ...(partial ? { droppedEntities: 1 } : {}),
  };
}
