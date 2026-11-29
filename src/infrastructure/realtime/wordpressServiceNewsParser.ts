import { parse, serializeOuter, type DefaultTreeAdapterTypes } from "parse5";
import { stripHtml } from "./stripHtml";
import { parseWallClock } from "./wallClock";
import type { DecodedFeed } from "./gtfsRealtimeDecoder";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

/** A news archive mixes promotions with advisories; only these words affect service. */
const DISRUPTION =
  /\b(?:detour(?:s|ed|ing)?|re-?rout(?:e|es|ed|ing)|closures?|closed|suspend(?:s|ed|ing)?|suspensions?|cancell?(?:s|ed|ing|ations?)|delays?|delayed|no service|not (?:be )?(?:service|serve|served|serving|operate|operating)|temporary stops?|stop relocations?|(?:service|schedule) (?:changes?|disruptions?|interruptions?|alerts?)|(?:holiday|modified|reduced) (?:service|schedule))\b/iu;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH =
  "(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept|Sep|Oct|Nov|Dec)";
/** A day, optionally joined to a second day of the same month, and an optional year. */
const DATES = new RegExp(
  `\\b${MONTH}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?![\\d:])(?:\\s*(?:-|–|—|&|and|to|through|thru)\\s*(\\d{1,2})(?:st|nd|rd|th)?(?![\\d:]|\\s*[ap]\\.?m))?(?:,?\\s+(20\\d{2})(?!\\d))?`,
  "gu",
);
const OPEN_START =
  /\b(?:until further notice|beginning|begins?|starting|starts?|effective|as of)\b/iu;
const STATED_END = new RegExp(`\\b(?:through|thru|until)\\s+(?:[A-Za-z]+day,?\\s+)?${MONTH}`, "iu");
const ROUTE_TOKEN = "\\d{1,3}[a-z]{0,2}(?![\\da-z:])";
const ROUTES = new RegExp(
  `\\broutes?\\s+(${ROUTE_TOKEN}(?:\\s*(?:,\\s*(?:and\\s+|&\\s*)?|&|/|and\\s+)\\s*${ROUTE_TOKEN})*)`,
  "giu",
);
const DAY_MS = 86_400_000;
const ARCHIVE_PAGE = /\/page\/\d+\/?$|[?&]paged=\d+/u;

function elements(node: Node, found: Element[] = []): Element[] {
  if ("tagName" in node) found.push(node);
  if ("childNodes" in node) for (const child of node.childNodes) elements(child, found);
  return found;
}
const attr = (node: Element, name: string) => node.attrs.find((a) => a.name === name)?.value;
const hasClass = (node: Element, name: string) =>
  attr(node, "class")?.split(/\s+/u).includes(name) === true;
const lines = (node: Node) => stripHtml(serializeOuter(node));
const plain = (node: Node) => lines(node).replace(/\s+/gu, " ").trim();

interface Post {
  readonly heading: Element;
  readonly title: string;
  readonly body: string;
  readonly published: number;
}

function readPost(article: Element): Post {
  const all = elements(article);
  const heading = all.find((node) => hasClass(node, "entry-title"));
  const content = all.find((node) => hasClass(node, "entry-content"));
  const time = all.find((node) => node.tagName === "time" && hasClass(node, "entry-date"));
  const published = Date.parse((time && attr(time, "datetime")) ?? "");
  const title = heading ? plain(heading) : "";
  const body = content ? lines(content).trim() : "";
  if (!heading || !title || !body || !Number.isFinite(published))
    throw new Error("Incomplete news post");
  return { heading, title, body, published };
}

/** Local days named in the text; undefined when one of them is not a real date. */
function statedDays(text: string, published: number, timeZone: string): number[] | undefined {
  const publishedYear = Number(
    new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric" }).format(published),
  );
  const days: number[] = [];
  for (const match of text.matchAll(DATES)) {
    const month = MONTHS.indexOf(match[1]!.slice(0, 3).toLowerCase());
    for (const value of [match[2], match[3]]) {
      if (value === undefined) continue;
      let year = Number(match[4] ?? publishedYear);
      // A yearless date long before the posting belongs to the following year.
      if (!match[4] && Date.UTC(year, month, Number(value)) < published - 90 * DAY_MS) year += 1;
      const date = new Date(Date.UTC(year, month, Number(value)));
      if (date.getUTCMonth() !== month || date.getUTCDate() !== Number(value)) return undefined;
      days.push(date.getTime());
    }
  }
  return days;
}

const localMidnight = (utcDay: number, timeZone: string) =>
  parseWallClock(`${new Date(utcDay).toISOString().slice(0, 10)} 00:00:00`, timeZone);

function routeIds(text: string, routeNames: Readonly<Record<string, readonly string[]>>): string[] {
  const ids = [...text.matchAll(ROUTES)].flatMap((match) =>
    [...match[1]!.matchAll(/\d{1,3}[a-z]{0,2}/giu)].flatMap(([token]) => {
      const lower = token.toLowerCase();
      const mapped = Object.entries(routeNames)
        .filter(([, aliases]) => aliases.some((alias) => alias.toLowerCase() === lower))
        .map(([id]) => id);
      return mapped.length > 0 ? mapped : [token];
    }),
  );
  return [...new Set(ids)].sort();
}

export interface WordpressServiceNewsOptions {
  readonly timeZone: string;
  /** The declared archive; it and its numbered pages list posts, and every other page is one article. */
  readonly archiveUrl: string;
  readonly routeNames?: Readonly<Record<string, readonly string[]>> | undefined;
  /** Bounds both the archive walk and notices whose wording states no end. */
  readonly maxAgeMinutes?: number | undefined;
}

/**
 * Reads a WordPress post archive and its articles. The archive only selects
 * service-affecting posts; each full article supplies the notice, so a truncated
 * excerpt never decides its dates.
 */
export function decodeWordpressServiceNews(
  html: string,
  source: string,
  now: number,
  options: WordpressServiceNewsOptions,
): { feed: DecodedFeed; pageUrls: string[] } {
  const { timeZone, archiveUrl, routeNames = {}, maxAgeMinutes } = options;
  const all = elements(parse(html));
  const articles = all.filter(
    (node) => node.tagName === "article" && hasClass(node, "hentry") && hasClass(node, "type-post"),
  );
  if (articles.length === 0) throw new Error("Missing news posts");
  const posts = articles.map(readPost);
  const feed: DecodedFeed = {
    header: { version: "wordpress-service-news", timestamp: now },
    tripUpdates: [],
    vehiclePositions: [],
    alerts: [],
  };
  const maxAge = maxAgeMinutes === undefined ? undefined : maxAgeMinutes * 60_000;
  const recent = (published: number) => maxAge === undefined || published + maxAge > now;
  const affectsService = (post: Post) => DISRUPTION.test(`${post.title}\n${post.body}`);

  const article = posts.length === 1 && posts[0]!.heading.tagName === "h1" ? posts[0] : undefined;
  // A redirected page of the wrong kind must not read as a board without advisories.
  if (Boolean(article) === (source === archiveUrl || ARCHIVE_PAGE.test(source)))
    throw new Error("Unexpected news page");
  if (article) {
    if (!affectsService(article)) return { feed, pageUrls: [] };
    const text = `${article.title}\n${article.body}`;
    const days = statedDays(text, article.published, timeZone);
    const expiry = maxAge === undefined ? undefined : article.published + maxAge;
    let startsAt = article.published;
    let endsAt = expiry;
    if (days && days.length > 0) {
      startsAt = localMidnight(Math.min(...days), timeZone);
      const closed = !OPEN_START.test(text) || STATED_END.test(text);
      endsAt = closed
        ? localMidnight(Math.max(...days) + DAY_MS, timeZone)
        : expiry === undefined
          ? undefined
          : Math.max(expiry, localMidnight(Math.max(...days) + DAY_MS, timeZone));
    }
    return {
      feed: {
        ...feed,
        alerts: [
          {
            id: source,
            title: article.title,
            description: article.body,
            routeIds: routeIds(text, routeNames),
            startsAt,
            ...(endsAt === undefined ? {} : { endsAt }),
            updatedAt: now,
          },
        ],
        ...(days ? {} : { partial: true }),
      },
      pageUrls: [],
    };
  }

  const link = (node: Element) => {
    const url = new URL(attr(node, "href") ?? "", source);
    if (!attr(node, "href") || url.origin !== new URL(source).origin)
      throw new Error("Unreadable news link");
    return url.href;
  };
  const pageUrls: string[] = [];
  for (const post of posts) {
    const anchor = elements(post.heading).find((node) => node.tagName === "a");
    if (!anchor) throw new Error("Missing news article link");
    if (!affectsService(post)) continue;
    const days = statedDays(`${post.title}\n${post.body}`, post.published, timeZone);
    const current = days?.some((value) => value + 2 * DAY_MS > now) === true;
    if (recent(post.published) || current) pageUrls.push(link(anchor));
  }
  // Older pages hold only older posts, so the walk ends at the first expired one.
  const next = all.find(
    (node) => node.tagName === "a" && hasClass(node, "next") && hasClass(node, "page-numbers"),
  );
  if (next && recent(posts.at(-1)!.published)) pageUrls.push(link(next));
  return { feed, pageUrls: [...new Set(pageUrls)] };
}
