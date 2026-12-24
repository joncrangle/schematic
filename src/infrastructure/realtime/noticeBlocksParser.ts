import { parse, serializeOuter, type DefaultTreeAdapterTypes } from "parse5";
import { namedRoutes, routesOfLabels } from "./namedRoutes";
import { plainText } from "./stripHtml";
import { parseWallClock } from "./wallClock";
import { captionedDays, statedDays } from "./statedDays";
import { COMPLETE_PAGE } from "./newsFlashNoticesParser";
import { DAY } from "~/domain/alerts/publishedImpactPeriod";
import type { DecodedFeed, GenericAlert } from "./gtfsRealtimeDecoder";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;
type Parent = DefaultTreeAdapterTypes.ParentNode;

/** A class or attribute, optionally narrowed to its direct children of one tag. */
const BLOCK_SELECTOR = /^(?:\.([\w-]+)|\[([a-z-]+)(?:\^="([^"\\]+)")?\])((?: > [a-z][a-z0-9]*)*)$/;

/** A tag, or a `.class` where the headings are plain boxes. */
type SectionHeading = "h1" | "h2" | "h3" | "h4" | "strong" | `.${string}`;

export interface NoticeBlocks {
  readonly block: string;
  /** The block is one flat list, and each of its headings starts a notice. */
  readonly sections?: {
    readonly heading: SectionHeading | readonly SectionHeading[];
    /** A heading that is only a date says when the notices below it were posted. */
    readonly postedDates?: true;
    readonly until?: string;
  };
  /** The line above a list of `December 25, 2026: …` lines, the only wording to read. */
  readonly datedLines?: string;
  /** The URL is an index, linking each month's page as `December 2026` and these words. */
  readonly monthLink?: string;
  /** The URL is a listing that cuts notices short, so each block's title links to the page to read. */
  readonly detailPages?: true;
  /** Also reads what stands outside the page's main content. */
  readonly wholePage?: true;
  readonly title?: string;
  readonly body?: string;
  readonly emptyTexts?: readonly string[];
  /** An element the page always has, for a site that removes the block when there is no notice. */
  readonly pageMarker?: string;
  readonly routes?: string;
  readonly titleRoutes?: true;
  /** Times a notice from its own `Start Date:` and `End Date:` lines, and nothing else. */
  readonly labelledDates?: true;
  /** Reads route names from the lines above `Start Date:`. */
  readonly routeLine?: true;
  /** Starts the line that lists a notice's routes, such as `Route(s) 4, 7.` */
  readonly routeLabel?: string;
  readonly fragment?: true;
  readonly archiveAfterMinutes?: number;
  /** Holds the date the page's one notice was posted, such as `Posted on November 9, 2026`. */
  readonly posted?: string;
}

const CATEGORY = "notice-blocks";
/** HTML splits class lists on ASCII whitespace only. */
const CLASS_SPACE = /[\t\n\f\r ]+/;
const INERT = new Set(["script", "style", "template", "noscript"]);
const MEDIA = new Set(["img", "iframe", "video", "object", "embed", "picture", "svg"]);
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const PUBLISHED = /^Published:?\s+(.+)$/i;
const EFFECTIVE = /^Effective:?\s+([0-9]{1,2})\/([0-9]{1,2})\/([0-9]{4})$/i;
/** A sentence that brings the whole service back, unlike a route's or a detour's. */
const SERVICE_RESUMES = /(?:^|[.!?] )(?:(?:regular|normal|all|bus) )?service (?:will )?resumes? /i;
const PERIOD = /^Starts\s+(.+?)(?:\s*·\s*Ends\s+(.+))?$/i;
const STAMP =
  /^([a-z]{3})[a-z]*\.?\s+([0-9]{1,2}),\s*([0-9]{4})(?:\s+at\s+([0-9]{1,2}):([0-9]{2})\s*([ap])m(?:\s+[a-z]{2,5})?)?$/i;
/** The stamp a site builder leaves for machines, such as `2026-12-16T08:58:35-07:00`. */
const ISO_STAMP = /^[0-9]{4}(?:-[0-9]{2}){2}T[0-9]{2}(?::[0-9]{2}){2}(?:Z|[+-][0-9]{2}:[0-9]{2})$/;
/** Fragments state `start | served | end` in Unix seconds ahead of their markup. */
const FRAGMENT_PERIOD = /^\s*<!--\s*([0-9]{1,11})\s*\|\s*[0-9]+\s*\|\s*([0-9]{1,11})\s*-->/;
const START_DATE = /^start date(?: & time)?:/i;
/** `Estimated End Date:` is left out, because an estimate doesn't end a notice. */
const END_DATE = /^end date(?: & time)?:/i;
/** `December 18, 2026` or `10/19/2026`, with an optional `at 5:00 PM`. */
const LABELLED_DATE =
  /^(?:([a-z]{3,9})\.? ([0-9]{1,2}), ([0-9]{4})|([0-9]{1,2})\/([0-9]{1,2})\/([0-9]{4}))(?:,? at ([0-9]{1,2}):([0-9]{2}) ?([ap])\.?m)?\.?$/i;
const OPEN_ENDED = /\buntil further notice\b/i;
const POSTED_LINE = /^date:/i;
const EXPIRES = /^Expires:?\s+([0-9]{1,2})\/([0-9]{1,2})\/([0-9]{4})$/gim;
const SLASH_DATE = /[0-9]+(?:\/[0-9]+)+/g;
/** A date stated as the day itself, after `on`, a colon or nothing. */
const ON_DAY = /(?:^|:|\bon) *([0-9]+(?:\/[0-9]+)+)( *[-–—])?/gim;
/** Wording that can stretch a notice beyond the day it names. */
const OTHER_TIME =
  /\b(?:through|thru|until|till|since|start(?:s|ed|ing)?|beg[ai]n(?:s|ning)?|continu(?:e|es|ing)|ongoing|current(?:ly)?|now|today|tonight|tomorrow|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? *[0-9])/i;
const FRAGMENT_END = /<\/[a-z][a-z0-9]*\s*>\s*$/i;
const NUMBERED_STOP_CLOSED =
  /^(?:bus )?stop #?([0-9]+) (?:is )?(?:temporarily |permanently )?closed\.?$/i;
/** The numbered stop's own place, or the closed street it stands on. Anything else may be wider. */
const STOP_CLOSED_LINE =
  /^(?:(?:(?:North|South|East|West|In|Out)bound )?[Ss]top (?:on|at) (?:[A-Z0-9][A-Za-z0-9'’-]*\.? (?:(?:and|at|&) )?){1,8}|(?:[A-Z0-9][A-Za-z0-9'’-]*\.? ){1,4}(?:St|Street|Ave?|Avenue|Rd|Road|Dr|Drive|Blvd|Boulevard|Ln|Lane|Ct|Court|Pl|Place|Pkwy|Parkway|Hwy|Highway)\.? )is (?:temporarily |permanently )?closed(?: (?:due to|for) (?:(?:road|street|utility|sidewalk|water main) )?(?:construction|repairs?|maintenance|work))?\.?$/;
const MORE = / ?\b(?:learn|read) more ?\.?$/i;
/** The icon text of an expand and collapse control, which says nothing about the notice. */
const TOGGLE = /^\+ ?[-−–—]$/;
/** A whole date with its year, such as `Friday, December 11, 2026`. */
const DATE_LINE =
  /^(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day,? )?([a-z]{3,9}\.? [0-9]{1,2})(?:st|nd|rd|th)?,? ([0-9]{4})$/i;
/** A line about its own day or days, such as `November 26-27, 2026: No service`. */
const DATED_LINE = /^([a-z]{3,9}\.?) ([0-9]{1,2})(?: ?[-–—] ?([0-9]{1,2}))?, ([0-9]{4}): \S/i;
const DAY_LINE = /^([a-z]{3})[a-z]{0,6}\.? [0-9]{1,2}(?![0-9])[^:]*: \S/i;
const TITLE_LIMIT = 120;

function find(node: Node, test: (element: Element) => boolean, found: Element[] = []): Element[] {
  if ("tagName" in node && test(node)) found.push(node);
  if ("childNodes" in node) for (const child of node.childNodes) find(child, test, found);
  return found;
}
const attr = (node: Element, name: string) =>
  node.attrs.find((entry) => entry.name === name)?.value ?? "";
function matcher(selector: string): (element: Element) => boolean {
  const match = BLOCK_SELECTOR.exec(selector);
  if (!match) throw new Error("Unsupported notice block selector");
  const [, name, attribute, prefix = "", path = ""] = match;
  const steps = path.split(" > ").slice(1).reverse();
  const isNamed = (element: Element) =>
    name === undefined
      ? element.attrs.some((entry) => entry.name === attribute && entry.value.startsWith(prefix))
      : attr(element, "class").split(CLASS_SPACE).includes(name);
  return (element) => {
    let node: Element = element;
    for (const tag of steps) {
      if (node.tagName !== tag || !node.parentNode || !("tagName" in node.parentNode)) return false;
      node = node.parentNode;
    }
    return isNamed(node);
  };
}
const plain = (node: Element) => plainText(node).replace(/\s+/gu, " ").trim();
/** An editor's leftover link names nothing; a picture or a spoken name may be a route we can't read. */
const isBlank = (node: Element) =>
  !plain(node) &&
  !find(node, (inner) => MEDIA.has(inner.tagName) || !!attr(inner, "aria-label").trim()).length &&
  !attr(node, "title").trim();
function dropInert(node: Parent): void {
  node.childNodes = node.childNodes.filter((child) => !INERT.has(child.nodeName));
  for (const child of node.childNodes) if ("childNodes" in child) dropInert(child);
}

const SECTION = "data-notice-section";
/** Wraps each heading of a flat list, with everything up to the next one, in its own block. */
function sectioned(
  document: Node,
  isBlock: (element: Element) => boolean,
  { heading, postedDates, until }: NonNullable<NoticeBlocks["sections"]>,
  now: number,
  timeZone: string,
): string {
  const headings: readonly string[] = typeof heading === "string" ? [heading] : heading;
  const isHeading = (node: Node) => {
    if (!("tagName" in node) || !plain(node)) return false;
    const classes = attr(node, "class").split(CLASS_SPACE);
    if (headings.includes(node.tagName) || classes.some((name) => headings.includes(`.${name}`)))
      return true;
    if (!headings.includes("strong")) return false;
    const [bold] = find(node, ({ tagName }) => tagName === "strong");
    return node.tagName === "p" && !!bold && plain(bold) === plain(node);
  };
  const ends = (node: Node) =>
    until !== undefined &&
    "tagName" in node &&
    (plain(node) === until ||
      find(node, ({ tagName }) => /^h[1-6]$/.test(tagName))
        .map(plain)
        .find(Boolean) === until);
  /** A date still to come is the day a notice is about, not the day it was posted. */
  const isPosted = (node: Node) => {
    const date = "tagName" in node ? DATE_LINE.exec(plain(node)) : null;
    const day = date ? instant(`${date[1]}, ${date[2]}`, timeZone) : undefined;
    return day !== undefined && day <= now;
  };
  /** Editors nest pasted wording in boxes, so a box that holds a heading is opened up. */
  const contents = (node: Element): Node[] =>
    node.childNodes.flatMap((child) =>
      "tagName" in child &&
      child.tagName === "div" &&
      !isHeading(child) &&
      !ends(child) &&
      find(child, isHeading).length
        ? contents(child)
        : [child],
    );
  const sections: string[][] = [];
  for (const block of find(document, isBlock)) {
    let current: string[] | undefined;
    for (const child of contents(block)) {
      if (ends(child)) break;
      if (isHeading(child)) {
        sections.push((current = []));
        // Wording right under the date is a notice, which the date would wrongly time.
        if (postedDates && isPosted(child)) continue;
      }
      current?.push(serializeOuter(child));
    }
  }
  return sections.map((parts) => `<div ${SECTION}>${parts.join("")}</div>`).join("");
}

/** The local days that a dated line is about, through the end of the last one. */
function linePeriod(line: string, timeZone: string) {
  const [, month, first, last = first, year] = DATED_LINE.exec(line) ?? [];
  const startsAt = instant(`${month} ${first}, ${year}`, timeZone);
  const lastDay = Date.UTC(
    Number(year),
    MONTHS.indexOf(month?.slice(0, 3).toLowerCase() ?? ""),
    Number(last),
  );
  const endsAt =
    startsAt === undefined || instant(`${month} ${last}, ${year}`, timeZone) === undefined
      ? undefined
      : midnight(lastDay + DAY, timeZone);
  return startsAt === undefined || endsAt === undefined || endsAt <= startsAt
    ? undefined
    : { startsAt, endsAt };
}

/** True for a line about days of its own, even ones that `linePeriod` can't read. */
const isDayLine = (line: string) => MONTHS.includes(DAY_LINE.exec(line)?.[1]?.toLowerCase() ?? "");

/** Puts each dated line under the one `heading` in its own block, up to the next bold line. */
function datedLines(
  document: Node,
  isBlock: (element: Element) => boolean,
  heading: string,
): string {
  const lists = find(document, isBlock).flatMap((block) => {
    const linesOf = (element: Element) => plainText(element).split("\n").filter(Boolean);
    const headings = new Set(
      find(block, ({ tagName }) => /^(?:h[1-6]|strong|b)$/.test(tagName)).flatMap(linesOf),
    );
    const lines = linesOf(block);
    return lines.flatMap((line, index) => {
      if (line !== heading) return [];
      const list = lines.slice(index + 1);
      const end = list.findIndex((next) => headings.has(next) && !isDayLine(next));
      return [end < 0 ? list : list.slice(0, end)];
    });
  });
  if (lists.length !== 1) throw new Error("Dated lines need their one heading");
  return lists[0]!
    .filter(isDayLine)
    .map((line) => line.replaceAll("&", "&amp;").replaceAll("<", "&lt;"))
    .map((line) => `<div ${SECTION}>${line}</div>`)
    .join("");
}

/** Finds the current month's page. Another month's page would miss or misstate today. */
export function noticeMonthPage(
  html: string,
  source: string,
  now: number,
  timeZone: string,
  words: string,
): string {
  if (!COMPLETE_PAGE.test(html)) throw new Error("Truncated notice index");
  const month = new Date(now).toLocaleDateString("en-US", {
    month: "long",
    year: "numeric",
    timeZone,
  });
  const name = `${month} ${words}`.toLowerCase();
  const pages = new Set(
    find(parse(html), ({ tagName }) => tagName === "a")
      .filter((anchor) => [name, `${name}s`].includes(plain(anchor).toLowerCase()))
      .map((anchor) => {
        const link = webLink(attr(anchor, "href"), source);
        return link === undefined ? undefined : link.split("#")[0];
      }),
  );
  const [page] = pages;
  if (
    pages.size !== 1 ||
    !page ||
    new URL(page).origin !== new URL(source).origin ||
    page === source
  )
    throw new Error("No single page for the current month");
  return page;
}

/** Finds the page of every notice a listing holds. One without its own page can't be read whole. */
export function noticeDetailPages(html: string, source: string, blocks: NoticeBlocks): string[] {
  if (!COMPLETE_PAGE.test(html)) throw new Error("Truncated notice listing");
  const page = parse(blocks.wholePage ? html : mainContent(html));
  const listed = find(page, matcher(blocks.block));
  if (!listed.length) throw new Error("No notice blocks; recovery is unconfirmed");
  const isTitle =
    blocks.title === undefined
      ? ({ tagName }: Element) => /^h[1-6]$/.test(tagName)
      : matcher(blocks.title);
  const pages = listed
    .filter((block) => !blocks.emptyTexts?.includes(plain(block)))
    .map((block) => {
      const anchor = find(block, isTitle).flatMap((title) =>
        find(title, ({ tagName }) => tagName === "a"),
      )[0];
      const link = anchor && webLink(attr(anchor, "href"), source);
      if (!link || new URL(link).origin !== new URL(source).origin)
        throw new Error("A listed notice has no page of its own");
      return link;
    });
  return [...new Set(pages)];
}

/** Site builders inline most of a page as scripts, so only the main content is parsed. */
function mainContent(html: string): string {
  const start = html.search(/<main[\s>]/i);
  const end = [...html.matchAll(/<\/main/gi)].at(-1)?.index ?? -1;
  return start >= 0 && end > start ? html.slice(start, end) : html;
}

/** Only block tags break a line, not source newlines. Adjoining cells and links stay apart. */
const blockLines = (html: string) =>
  html
    .replace(/\s+/g, " ")
    .trim()
    .replace(/<\/t[dh] ?>/gi, " $&")
    .replace(/<\/a ?>(?=<a )/gi, "$& ")
    .replace(/<(?:p|div|li|h[1-6]|tr|table|ul|ol|section|article)[ >]/gi, "\n$&");

function instant(value: string, timeZone: string): number | undefined {
  const match = STAMP.exec(value);
  const month = match ? MONTHS.indexOf(match[1]!.toLowerCase()) + 1 : 0;
  if (!match || !month) return undefined;
  const hour = match[4] === undefined ? 12 : Number(match[4]);
  if (hour < 1 || hour > 12) return undefined;
  const afternoon = match[6]?.toLowerCase() === "p" ? 12 : 0;
  return local(match[3]!, month, match[2]!, timeZone, (hour % 12) + afternoon, match[5] ?? "00");
}
function local(
  year: string,
  month: number | string,
  day: string,
  timeZone: string,
  hour = 0,
  minute = "00",
): number | undefined {
  const pad = (part: number | string) => String(part).padStart(2, "0");
  try {
    return parseWallClock(`${year}-${pad(month)}-${pad(day)} ${pad(hour)}:${minute}:00`, timeZone);
  } catch {
    return undefined;
  }
}

/** Local midnight on a calendar day given as UTC midnight. */
function midnight(day: number, timeZone: string): number | undefined {
  const date = new Date(day);
  return local(
    String(date.getUTCFullYear()),
    date.getUTCMonth() + 1,
    String(date.getUTCDate()),
    timeZone,
  );
}

/** When the page's one notice was posted. Without it, a date without a year has no safe reading. */
function postingDate(page: Node, selector: string, now: number, timeZone: string): number {
  const [date, ...others] = find(page, matcher(selector));
  const text = date ? plain(date).replace(/^posted(?: on)?:? /i, "") : "";
  const stamp = ISO_STAMP.test(text) ? Date.parse(text) : NaN;
  const at = Number.isNaN(stamp) ? instant(text, timeZone) : stamp;
  if (at === undefined || others.length || at > now)
    throw new Error("Notice page has no single posting date");
  return at;
}

type Period = { startsAt: number; endsAt?: number; publishedAt?: number };
/** Reads labelled caption lines only. Anything unreadable or repeated leaves the notice open. */
function period(lines: readonly string[], timeZone: string, now: number): Period {
  const effective = lines.flatMap((line) => {
    const match = EFFECTIVE.exec(line);
    return match ? [local(match[3]!, match[1]!, match[2]!, timeZone)] : [];
  });
  const stated = lines.flatMap((line) => {
    const match = PERIOD.exec(line);
    const start = match ? instant(match[1]!, timeZone) : undefined;
    return start === undefined
      ? []
      : [{ start, end: match![2] ? instant(match![2], timeZone) : undefined }];
  });
  const published = lines.flatMap((line) => {
    const match = PUBLISHED.exec(line);
    return match ? [instant(match[1]!, timeZone)] : [];
  });
  const publishedAt =
    published.length === 1 && published[0] !== undefined && published[0] <= now
      ? published[0]
      : undefined;
  const base = publishedAt === undefined ? {} : { publishedAt };
  if (stated.length === 1 && !effective.length) {
    const { start, end } = stated[0]!;
    if (end === undefined) return { ...base, startsAt: start };
    if (end > start) return { ...base, startsAt: start, endsAt: end };
  }
  if (effective.length === 1 && !stated.length) return { ...base, startsAt: effective[0] ?? 0 };
  return { ...base, startsAt: publishedAt ?? 0 };
}

/** A date without a time starts its day, or lasts through it as an end. */
function labelledInstant(value: string, isEnd: boolean, timeZone: string): number | undefined {
  const match = LABELLED_DATE.exec(value);
  if (!match) return undefined;
  const [, name, day, year, slashMonth, slashDay, slashYear, hour, minute, half] = match;
  const month = name ? MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1 : Number(slashMonth);
  const date = [year ?? slashYear!, month, day ?? slashDay!] as const;
  const start = local(date[0], date[1], date[2], timeZone);
  if (start === undefined) return undefined;
  if (hour === undefined)
    return isEnd
      ? midnight(Date.UTC(Number(date[0]), month - 1, Number(date[2])) + DAY, timeZone)
      : start;
  if (Number(hour) < 1 || Number(hour) > 12) return undefined;
  const afternoon = half!.toLowerCase() === "p" ? 12 : 0;
  return local(date[0], date[1], date[2], timeZone, (Number(hour) % 12) + afternoon, minute);
}

/**
 * The period the labelled lines state. A missing, repeated, reversed or unreadable date leaves
 * that bound open, so a notice only ends when it says so.
 */
function labelledPeriod(lines: readonly string[], timeZone: string): Period {
  const read = (label: RegExp, isEnd: boolean) => {
    const [line, ...others] = lines.filter((entry) => label.test(entry));
    if (line === undefined || others.length) return undefined;
    return labelledInstant(line.replace(label, "").trim(), isEnd, timeZone);
  };
  const startsAt = read(START_DATE, false) ?? 0;
  const endsAt = lines.some((line) => OPEN_ENDED.test(line)) ? undefined : read(END_DATE, true);
  if (endsAt === undefined) return { startsAt };
  return endsAt > startsAt ? { startsAt, endsAt } : { startsAt: 0 };
}

/** The routes named on the lines above `Start Date:`, such as `4 Wells/Ludwig & 4 Parkview`. */
function headerRoutes(
  lines: readonly string[],
  title: string,
  routeNames: Readonly<Record<string, readonly string[]>>,
): string[] {
  const start = lines.findIndex((line) => START_DATE.test(line));
  return listedRoutes(
    lines.slice(0, Math.max(0, start)).filter((line) => line !== title && !POSTED_LINE.test(line)),
    routeNames,
  );
}

/** The routes on the lines that start with the publisher's own label, such as `Route(s) 4, 7.` */
function labelledRoutes(
  lines: readonly string[],
  label: string,
  routeNames: Readonly<Record<string, readonly string[]>>,
): string[] {
  const prefix = label.toLowerCase();
  return listedRoutes(
    lines
      .filter((line) => line.toLowerCase().startsWith(prefix))
      .map((line) => line.slice(prefix.length).replace(/^ ?:/, "").replace(/\.$/, "")),
    routeNames,
  );
}

function listedRoutes(
  lines: readonly string[],
  routeNames: Readonly<Record<string, readonly string[]>>,
): string[] {
  const labels = lines
    .flatMap((line) =>
      line
        .replace(/\([^()]*\)/g, " ")
        .replace(/#/g, " ")
        .split(/&|,| and /i),
    )
    .map((label) =>
      label
        .replace(/ ?\/ ?/g, "/")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter(Boolean);
  return labels.length ? routesOfLabels(labels, routeNames) : [];
}

/**
 * The one day a notice is about: its title names the day it expires, and
 * nothing in it names another time. Any doubt leaves the notice open.
 */
function singleDay(title: string, lines: readonly string[], timeZone: string) {
  const text = lines.join("\n");
  const expires = [...text.matchAll(EXPIRES)];
  if (expires.length !== 1) return undefined;
  const [, month, day, year] = expires[0]!;
  const date = [month, day, year].map(Number);
  const rest = `${title}\n${text.replace(EXPIRES, "")}`;
  const isDay = ([, stated, range]: RegExpMatchArray) => {
    const parts = stated!.split("/").map(Number);
    return !range && parts.length <= 3 && parts.every((part, index) => part === date[index]);
  };
  const named = [...rest.matchAll(ON_DAY)];
  const isSingle =
    !OTHER_TIME.test(rest) &&
    [...title.matchAll(ON_DAY)].length > 0 &&
    named.every(isDay) &&
    named.length === [...rest.matchAll(SLASH_DATE)].length;
  const startsAt = isSingle ? local(year!, month!, day!, timeZone) : undefined;
  const endsAt = midnight(Date.UTC(Number(year), Number(month) - 1, Number(day)) + DAY, timeZone);
  return startsAt === undefined || endsAt === undefined ? undefined : { startsAt, endsAt };
}

function shortTitle(line: string): string {
  const text = line.replace(MORE, "") || line;
  const characters = [...text];
  if (characters.length <= TITLE_LIMIT) return text;
  const cut = characters.slice(0, TITLE_LIMIT).join("");
  const space = cut.lastIndexOf(" ");
  return `${space > 0 ? cut.slice(0, space) : cut}…`;
}

function webLink(href: string, source: string): string | undefined {
  if (!href || href.startsWith("#") || !URL.canParse(href, source)) return undefined;
  const link = new URL(href, source);
  if (link.protocol !== "https:" && link.protocol !== "http:") return undefined;
  return link.href.replaceAll("(", "%28").replaceAll(")", "%29");
}

/** One label no route is declared for may be the wider half of the scope, so it goes systemwide. */
function scope(
  labels: readonly string[],
  routeNames: Readonly<Record<string, readonly string[]>>,
): string[] {
  const idsOf = (label: string) => {
    const names = [label, label.split(":")[0]!].map((name) => name.trim().toLowerCase());
    return Object.entries(routeNames)
      .filter(([, aliases]) => aliases.some((alias) => names.includes(alias.toLowerCase())))
      .map(([id]) => id);
  };
  const routeIds = new Set<string>();
  for (const label of labels) {
    const whole = idsOf(label);
    // Some publishers list every route in one label, such as `4, 7`.
    const parts = whole.length ? [whole] : label.split(",").map(idsOf);
    if (parts.some((ids) => !ids.length)) return [];
    // A list of every route is about the whole network, so a closure in it closes the network.
    if (parts.length > 1 && new Set(parts.flat()).size === Object.keys(routeNames).length)
      return [];
    for (const id of parts.flat()) routeIds.add(id);
  }
  return [...routeIds].sort();
}

/** The public number of the one stop a notice closes, if every line says that and no more. */
function closedStop(title: string, lines: readonly string[]): string | undefined {
  const code = NUMBERED_STOP_CLOSED.exec(title)?.[1];
  return lines.every((line) => line === title || STOP_CLOSED_LINE.test(line)) ? code : undefined;
}

/**
 * Reads repeated notice blocks, such as cards, slides, rows or a banner, that the
 * manifest names by selector. Every block is a notice, whatever its wording. The
 * read is always partial: nothing outside the blocks is read, so the page cannot
 * prove that service is unaffected.
 */
export function decodeNoticeBlocks(
  html: string,
  source: string,
  now: number,
  timeZone: string,
  blocks: NoticeBlocks,
  routeNames: Readonly<Record<string, readonly string[]>> = {},
): DecodedFeed {
  if (!(blocks.fragment ? FRAGMENT_END : COMPLETE_PAGE).test(html))
    throw new Error("Truncated notice page");
  const page = parse(blockLines(blocks.wholePage ? html : mainContent(html)));
  dropInert(page);
  const { sections } = blocks;
  const isListed = blocks.datedLines !== undefined;
  const document = isListed
    ? parse(datedLines(page, matcher(blocks.block), blocks.datedLines!))
    : sections
      ? parse(sectioned(page, matcher(blocks.block), sections, now, timeZone))
      : page;
  const isBlock = matcher(isListed || sections ? `[${SECTION}]` : blocks.block);
  const isTitle = blocks.title === undefined ? undefined : matcher(blocks.title);
  const isBody = blocks.body === undefined ? undefined : matcher(blocks.body);
  const saysEmpty = (element: Element) => blocks.emptyTexts?.includes(plain(element)) === true;
  const isRoute = blocks.routes === undefined ? undefined : matcher(blocks.routes);
  const matched = new Set(find(document, isBlock));
  const posted =
    blocks.posted === undefined ? undefined : postingDate(page, blocks.posted, now, timeZone);
  if (posted !== undefined && matched.size !== 1)
    throw new Error("A posting date needs the one notice it dates");
  const nested = new Set([...matched].flatMap((block) => find(block, isBlock).slice(1)));
  const stated = blocks.fragment ? FRAGMENT_PERIOD.exec(html) : null;
  const alerts = new Map<string, GenericAlert>();
  // Numbering repeated titles from the bottom keeps the older notices' IDs.
  for (const block of [...matched].filter((entry) => !nested.has(entry)).reverse()) {
    const text = plainText(block).split("\n").filter(Boolean);
    if (!text.length && !find(block, (node) => MEDIA.has(node.tagName)).length) continue;
    if (saysEmpty(block)) continue;
    const lines = text.filter((line) => !TOGGLE.test(line));
    const heading = find(block, isTitle ?? ((node) => /^h[1-6]$/.test(node.tagName)))
      .map(plain)
      .find(Boolean);
    const bodyLines = isBody
      ? find(block, isBody)
          .flatMap((entry) => plainText(entry).split("\n"))
          .filter((line) => line && !TOGGLE.test(line))
      : [];
    // Beside route labels, the block's own first line may only be a label.
    const firstLine = (isRoute && bodyLines[0]) || lines[0];
    // An image-only notice still lists, pointing the rider at the page.
    const title = heading ?? (firstLine ? shortTitle(firstLine) : "Notice");
    const labelled = isRoute ? find(block, isRoute) : [];
    const isLink = (node: Element) => node.tagName === "a";
    // A container of route links holds one label per link.
    const labels = labelled.flatMap((entry) => {
      const linked = find(entry, isLink);
      return linked.length ? linked : [entry];
    });
    // Cards often link one page twice, so only the first link to it is kept.
    const linked = new Set<string>();
    const links = find(block, isLink).flatMap((anchor) => {
      if (labels.includes(anchor)) return [];
      const link = webLink(attr(anchor, "href"), source);
      if (link && linked.has(link)) return [];
      if (link) linked.add(link);
      const label = plain(anchor).replace(/[[\]]/g, "");
      return link
        ? [`[${anchor === block || label === title || !label ? "Details" : label}](${link})`]
        : [];
    });
    const wording = bodyLines.length ? bodyLines : lines;
    const listed = isListed ? linePeriod(lines[0] ?? "", timeZone) : undefined;
    const times: Period =
      listed ??
      (blocks.labelledDates ? labelledPeriod(lines, timeZone) : period(lines, timeZone, now));
    if (posted !== undefined) {
      if (times.startsAt === (times.publishedAt ?? 0)) times.startsAt = posted;
      times.publishedAt = posted;
    }
    const [from, until] = stated ? [Number(stated[1]) * 1000, Number(stated[2]) * 1000] : [0, 0];
    if (until > from && times.startsAt === 0 && times.endsAt === undefined) {
      times.startsAt = from;
      times.endsAt = until;
    }
    // Labelled dates are the only ones such a page's notices are timed by.
    const isOpen = () =>
      !blocks.labelledDates &&
      times.startsAt === (times.publishedAt ?? 0) &&
      times.endsAt === undefined;
    if (isOpen()) {
      const unpublished = lines.filter((line) => !PUBLISHED.test(line));
      const days = captionedDays(title, unpublished, now, timeZone);
      const startsAt = days?.first === undefined ? times.startsAt : midnight(days.first, timeZone);
      const endsAt = days && midnight(days.last + DAY, timeZone);
      if (startsAt !== undefined && endsAt !== undefined && endsAt > startsAt)
        Object.assign(times, { startsAt, endsAt });
    }
    if (!blocks.labelledDates && times.startsAt === 0 && times.endsAt === undefined)
      Object.assign(times, singleDay(title, lines, timeZone));
    // An `Effective` day only starts a notice. One that says when service resumes also ends.
    if (
      times.endsAt === undefined &&
      lines.some((line) => EFFECTIVE.test(line)) &&
      wording.some((line) => SERVICE_RESUMES.test(line))
    ) {
      const stated = wording.filter((line) => !EFFECTIVE.test(line) && !PUBLISHED.test(line));
      const days = statedDays(title, stated, times.publishedAt ?? now, timeZone);
      const first = days && midnight(days.first, timeZone);
      const endsAt = days && midnight(days.last + DAY, timeZone);
      if (first !== undefined && endsAt !== undefined && first >= times.startsAt)
        times.endsAt = endsAt;
    }
    // A publication date only stands in for a period the notice does not state.
    if (isOpen()) {
      const stated = wording.filter((line) => !PUBLISHED.test(line));
      const days = statedDays(title, stated, times.publishedAt ?? now, timeZone);
      const startsAt = days && midnight(days.first, timeZone);
      const endsAt = days && midnight(days.last + DAY, timeZone);
      if (startsAt !== undefined && endsAt !== undefined)
        Object.assign(times, { startsAt, endsAt });
    }
    const archived =
      blocks.archiveAfterMinutes !== undefined &&
      times.publishedAt !== undefined &&
      now - times.publishedAt > blocks.archiveAfterMinutes * 60_000;
    const published = labels.filter((label) => !isBlank(label)).map(plain);
    const routeIds = blocks.routeLabel
      ? labelledRoutes(lines, blocks.routeLabel, routeNames)
      : blocks.routeLine
        ? headerRoutes(lines, title, routeNames)
        : blocks.titleRoutes && !published.length
          ? namedRoutes(title, wording.join("\n"), routeNames)
          : scope(published, routeNames);
    // A label or route the page states beside the stop keeps the notice as wide as it was.
    const code = published.length || routeIds.length ? undefined : closedStop(title, lines);
    const stop = `Stop ${code}`;
    const isUnrouted = (blocks.titleRoutes || blocks.routeLabel) && !routeIds.length;
    const suffix = archived ? "-archive" : isUnrouted ? "-unrouted" : "";
    const category = `${CATEGORY}${suffix}`;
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
      description: [
        ...wording.filter((line) => line !== title),
        ...(links.length ? new Set(links) : [`[Details](${source})`]),
      ].join("\n"),
      effect: "UNKNOWN_EFFECT",
      category,
      sourceFields: { category },
      routeIds,
      ...(code
        ? {
            affectedStations: [stop],
            targets: [{ stopId: stop, stopCode: code }],
            stopScoped: true,
          }
        : { stopScoped: false }),
      startsAt: times.startsAt,
      ...(times.endsAt === undefined ? {} : { endsAt: times.endsAt }),
      // Dates without a year are read from it, so an old page never means this year's.
      updatedAt: posted ?? now,
    });
  }
  // A block that is there but can't be read is never a quiet page.
  const isWithoutBlock =
    blocks.pageMarker !== undefined &&
    !find(page, matcher(blocks.block)).length &&
    find(page, matcher(blocks.pageMarker)).length > 0;
  if (!alerts.size && !isListed && !isWithoutBlock && !find(document, saysEmpty).length)
    throw new Error("No notice blocks; recovery is unconfirmed");
  return {
    header: { version: CATEGORY, timestamp: now },
    tripUpdates: [],
    vehiclePositions: [],
    alerts: [...alerts.values()].reverse(),
    partial: true,
  };
}
