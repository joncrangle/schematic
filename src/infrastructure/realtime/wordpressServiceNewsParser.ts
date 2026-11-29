import { parse, serializeOuter, type DefaultTreeAdapterTypes } from "parse5";
import { stripHtml } from "./stripHtml";
import { parseWallClock } from "./wallClock";
import {
  assertClosedDocument,
  isStopOnlyNotice,
  STOP_NOTICE_CATEGORY,
} from "./serviceNoticeWording";
import type { DecodedFeed } from "./gtfsRealtimeDecoder";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

/** A news archive mixes promotions with advisories; only these words affect service. */
const DISRUPTION =
  /\b(?:detour(?:s|ed|ing)?|re-?rout(?:e|es|ed|ing)|closures?|closed|suspend(?:s|ed|ing)?|suspensions?|cancell?(?:s|ed|ing|ations?)|delays?|delayed|no(?:\s+(?:bus|transit|weekday|weekend|saturday|sunday|holiday|pasadena|dial-a-ride))*\s+service|(?:not|won't) (?:be )?(?:service|serve|served|serving|operate|operating|run|running|stop|stopping)|temporary stops?|stop relocations?|stops?\s+(?:(?:is|are|was|were|will\s+be|has\s+been|have\s+been)\s+(?:being\s+)?)?(?:temporarily\s+)?(?:moved|moving|relocated)|moved\s+(?:bus\s+)?stops?|(?:service|schedule) (?:changes?|disruptions?|interruptions?|alerts?)|(?:holiday|modified|reduced) (?:service|schedule))\b/iu;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
/** Capitalized or upper case only, so the verb "may" never reads as a month. */
const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "Jun",
  "Jul",
  "Aug",
  "Sept",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];
const MONTH = `(${[...MONTH_NAMES, ...MONTH_NAMES.map((name) => name.toUpperCase())].join("|")})`;
const SUFFIX = "(?:st|nd|rd|th|ST|ND|RD|TH)";
/** A day number that does not run on into a longer number or a clock. */
const DAY = `(\\d{1,2})(?!\\d|${SUFFIX}?:\\d)${SUFFIX}?`;
const MONTH_DAY = new RegExp(`\\b${MONTH}\\.?\\s+${DAY}`, "gu");
const SECOND_DAY = new RegExp(
  `^\\s*(?:-|–|—|&|and|AND|to|TO|through|THROUGH|thru|THRU)\\s*${DAY}`,
  "u",
);
/** After a second number, wording that makes it a time or a count rather than a day. */
const NOT_A_DAY =
  /^(?:\s*[ap]\.?m|\s+(?:(?:more|other|bus|temporary)\s+)*(?:stops?|routes?|trips?|buses|minutes?|hours?)\b)/iu;
const YEAR = /^,?\s+(20\d{2})(?!\d)/u;
const NUMERIC_DATE = /\b(\d{1,2})(?:\.(\d{1,2})\.|\/(\d{1,2})\/)(20\d{2})(?!\d)/gu;
const MONTH_END = new RegExp(
  `\\b(?:[Tt]hrough|THROUGH|[Tt]hru|THRU|[Uu]ntil|UNTIL)\\s+(?:(?:the\\s+|THE\\s+)?(?:end\\s+of|END\\s+OF)\\s+)?${MONTH}(?![A-Za-z])\\.?`,
  "gu",
);
/** A month and day written without a year, where the wording shows it is a date. */
const YEARLESS_NUMERIC =
  /\b(?:on|from|through|thru|until|beginning|starting|effective|[a-z]+day,?)\s+(?:1[0-2]|0?[1-9])\/(?:3[01]|[12]\d|0?[1-9])(?![\d/])/iu;
/** The lead-in of a date that restores service, which the notice does not cover. */
const RESUMES = /(?:\bresum[a-z]*|\breturn[a-z]*\s+to\s+(?:regular|normal))[^.!?\n\d]{0,40}$/iu;
/** Resumed disruption, which restores nothing. */
const DISRUPTION_RESUMES =
  /\b(?:detours?|closures?|construction|work)\s+(?:will\s+)?resum[a-z]*[^.!?\n\d]{0,40}$/iu;
const OPEN_START =
  /\b(?:until further notice|beginning|begins?|starting|starts?|effective|as of)\b/iu;
const OPEN_END =
  /\b(?:until further notice|indefinitely|(?:remainder|rest|duration) of (?:the )?(?:project|construction|work|closure|detour)|until (?:the )?(?:project|construction|work)|(?:through|thru|until) (?:(?:early|mid|late|spring|summer|fall|autumn|winter|completion)|(?:the )?end of (?:the )?(?:project|construction|year|spring|summer|fall|winter)))\b/iu;
const WHOLE_SPAN = /\b(?:remainder|rest|duration) of\b/iu;
const STATED_END = new RegExp(`\\b(?:through|thru|until)\\s+(?:[A-Za-z]+day,?\\s+)?${MONTH}`, "iu");
const ROUTE_TOKEN = "\\d{1,3}[a-z]{0,2}(?![\\da-z:])";
const ROUTES = new RegExp(
  `\\broutes?\\s+(${ROUTE_TOKEN}(?:\\s*(?:,\\s*(?:and\\s+|&\\s*)?|&|/|and\\s+)\\s*${ROUTE_TOKEN})*)`,
  "giu",
);
/** An excluded route proves the notice reaches beyond it, so no route is taken from the text. */
const EXCEPTED_ROUTE = /\bexcept(?:ing)?(?:\s+for)?\s+(?:the\s+)?(?:routes?|rts?\.?)\s*\d/iu;
const DAY_MS = 86_400_000;
const ARCHIVE_PAGE = /\/page\/\d+\/?(?:\?|$)|[?&]paged=\d+/u;
/** The archive query that lists posts by their latest update rather than publication. */
const UPDATE_ORDER = /[?&]orderby=modified(?:&|$)/u;
/** Pages one news read may request, counting the archive pages and followed articles. */
export const NEWS_MAX_CRAWL_PAGES = 13;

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
  readonly updated: number;
}

function readPost(article: Element): Post {
  const all = elements(article);
  const heading = all.find((node) => hasClass(node, "entry-title"));
  const content = all.find((node) => hasClass(node, "entry-content"));
  const time = all.find((node) => node.tagName === "time" && hasClass(node, "entry-date"));
  const revision = all.find((node) => node.tagName === "time" && hasClass(node, "updated"));
  const published = Date.parse((time && attr(time, "datetime")) ?? "");
  const updated = revision ? Date.parse(attr(revision, "datetime") ?? "") : published;
  const title = heading ? plain(heading) : "";
  const body = content ? lines(content).trim() : "";
  if (!heading || !title || !body || !Number.isFinite(published) || !Number.isFinite(updated))
    throw new Error("Incomplete news post");
  return { heading, title, body, published, updated };
}

interface StatedDates {
  /** UTC midnights standing for local days the notice covers. */
  readonly days: number[];
  /** First day after each month the text runs through. */
  readonly monthEnds: number[];
  /** Days on which the text says service is restored. */
  readonly resumes: number[];
  /** A date the text states cannot be read. */
  readonly unread: boolean;
}

function statedDates(text: string, published: number, timeZone: string): StatedDates {
  const publishedYear = Number(
    new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric" }).format(published),
  );
  const days: number[] = [];
  const monthEnds: number[] = [];
  const resumes: number[] = [];
  let unread = YEARLESS_NUMERIC.test(text);
  const monthIndex = (name: string) => MONTHS.indexOf(name.slice(0, 3).toLowerCase());
  // A yearless date long before the posting belongs to the following year.
  const rolled = (time: number) => (time < published - 90 * DAY_MS ? 1 : 0);
  const add = (index: number, year: number, month: number, day: number) => {
    const date = new Date(Date.UTC(year, month, day));
    if (date.getUTCMonth() !== month || date.getUTCDate() !== day) {
      unread = true;
      return;
    }
    const lead = text.slice(Math.max(0, index - 80), index);
    const restores = RESUMES.test(lead) && !DISRUPTION_RESUMES.test(lead);
    (restores ? resumes : days).push(date.getTime());
  };

  for (const match of text.matchAll(MONTH_DAY)) {
    const month = monthIndex(match[1]!);
    const values = [Number(match[2])];
    let end = match.index + match[0].length;
    const second = SECOND_DAY.exec(text.slice(end));
    if (second) {
      const after = end + second[0].length;
      if (Number(second[1]) >= values[0]! && !NOT_A_DAY.test(text.slice(after))) {
        values.push(Number(second[1]));
        end = after;
      }
    }
    const stated = YEAR.exec(text.slice(end))?.[1];
    for (const value of values) {
      const year = stated
        ? Number(stated)
        : publishedYear + rolled(Date.UTC(publishedYear, month, value));
      add(match.index, year, month, value);
    }
  }
  for (const match of text.matchAll(NUMERIC_DATE)) {
    add(match.index, Number(match[4]), Number(match[1]) - 1, Number(match[2] ?? match[3]));
  }
  for (const match of text.matchAll(MONTH_END)) {
    const rest = text.slice(match.index + match[0].length);
    if (/^\s*\d{1,2}(?!\d)/u.test(rest)) continue;
    const month = monthIndex(match[1]!);
    const stated = YEAR.exec(rest)?.[1];
    const year = stated
      ? Number(stated)
      : publishedYear + rolled(Date.UTC(publishedYear, month + 1, 1));
    monthEnds.push(Date.UTC(year, month + 1, 1));
  }
  return { days, monthEnds, resumes, unread };
}

/** The notice period. An end the text leaves open or unreadable stays open and partial. */
function noticeWindow(
  text: string,
  published: number,
  timeZone: string,
): { startsAt: number; endsAt?: number; partial: boolean } {
  const { days, monthEnds, resumes, unread } = statedDates(text, published, timeZone);
  if (unread) return { startsAt: published, partial: true };
  const afterDays = days.map((day) => day + DAY_MS);
  let end: number | undefined;
  if (!OPEN_END.test(text)) {
    if (monthEnds.length > 0) end = Math.max(...monthEnds, ...afterDays);
    else if (days.length > 0 && (!OPEN_START.test(text) || STATED_END.test(text)))
      end = Math.max(...afterDays);
    else if (resumes.length > 0) end = Math.max(...resumes);
  }
  let startsAt = published;
  if (days.length > 0) {
    startsAt = localMidnight(Math.min(...days), timeZone);
    // A closure already under way is not postponed by a later date in the same post.
    if (WHOLE_SPAN.test(text) || (monthEnds.length > 0 && !OPEN_START.test(text)))
      startsAt = Math.min(startsAt, published);
  }
  if (end === undefined) return { startsAt, partial: true };
  const endsAt = localMidnight(end, timeZone);
  return { startsAt: Math.min(startsAt, endsAt), endsAt, partial: false };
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

const affectsService = (post: Post) => DISRUPTION.test(`${post.title}\n${post.body}`);
const namesRoute = (post: Post) => `${post.title}\n${post.body}`.search(ROUTES) >= 0;

export interface WordpressServiceNewsOptions {
  readonly timeZone: string;
  /** The declared archive; it and its numbered pages list posts, and every other page is one article. */
  readonly archiveUrl: string;
  readonly routeNames?: Readonly<Record<string, readonly string[]>> | undefined;
  /** Posts last updated longer ago than this are not read unless a stated date is current. */
  readonly maxAgeMinutes?: number | undefined;
}

/**
 * Reads a WordPress post archive and its articles. The archive only selects the
 * posts that name a route or a disruption; each full article is then classified
 * and supplies the notice, so a truncated excerpt never decides its meaning.
 */
export function decodeWordpressServiceNews(
  html: string,
  source: string,
  now: number,
  options: WordpressServiceNewsOptions,
): { feed: DecodedFeed; pageUrls: string[] } {
  const { timeZone, archiveUrl, routeNames = {}, maxAgeMinutes } = options;
  assertClosedDocument(html);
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
  const recent = (updated: number) => maxAge === undefined || updated + maxAge > now;

  const article = posts.length === 1 && posts[0]!.heading.tagName === "h1" ? posts[0] : undefined;
  // A redirected page of the wrong kind must not read as a board without advisories.
  if (Boolean(article) === (source === archiveUrl || ARCHIVE_PAGE.test(source)))
    throw new Error("Unexpected news page");
  if (article) {
    // A followed page naming neither a route nor a disruption is not the listed post.
    if (!affectsService(article))
      return { feed: namesRoute(article) ? feed : { ...feed, partial: true }, pageUrls: [] };
    const text = `${article.title}\n${article.body}`;
    const { startsAt, endsAt, partial } = noticeWindow(text, article.published, timeZone);
    const stopOnly = isStopOnlyNotice(text);
    return {
      feed: {
        ...feed,
        alerts: [
          {
            id: source,
            title: article.title,
            description: article.body,
            routeIds: EXCEPTED_ROUTE.test(text) ? [] : routeIds(text, routeNames),
            startsAt,
            ...(endsAt === undefined ? {} : { endsAt }),
            ...(stopOnly
              ? {
                  category: STOP_NOTICE_CATEGORY,
                  sourceFields: { category: STOP_NOTICE_CATEGORY },
                  stopScoped: true as const,
                }
              : {}),
            updatedAt: now,
          },
        ],
        ...(partial ? { partial: true } : {}),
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
    if (!affectsService(post) && !namesRoute(post)) continue;
    const { days, monthEnds } = statedDates(
      `${post.title}\n${post.body}`,
      post.published,
      timeZone,
    );
    const current = [...days.map((day) => day + DAY_MS), ...monthEnds].some(
      (end) => end + DAY_MS > now,
    );
    if (recent(post.updated) || current) pageUrls.push(link(anchor));
  }
  const next = all.find(
    (node) => node.tagName === "a" && hasClass(node, "next") && hasClass(node, "page-numbers"),
  );
  if (!next) return { feed, pageUrls: [...new Set(pageUrls)] };
  // Only an update-ordered archive proves that older pages hold no recently updated post.
  const byUpdate =
    UPDATE_ORDER.test(archiveUrl) &&
    posts.every((post, index) => index === 0 || post.updated <= posts[index - 1]!.updated);
  const last = posts.at(-1)!;
  if (recent(byUpdate ? last.updated : last.published)) pageUrls.push(link(next));
  else if (!byUpdate) return { feed: { ...feed, partial: true }, pageUrls: [...new Set(pageUrls)] };
  return { feed, pageUrls: [...new Set(pageUrls)] };
}
