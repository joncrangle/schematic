import { serializeOuter, type DefaultTreeAdapterTypes } from "parse5";
import { parsedPage } from "./parsedPage";
import { stripHtml } from "./stripHtml";
import { parseWallClock } from "./wallClock";
import type { DecodedFeed, GenericAlert } from "./gtfsRealtimeDecoder";
import type { PublicationReference } from "./headingServiceNoticesParser";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;
const months = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];
const datePattern =
  /\b(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(20\d{2}))?\b/giu;
function elements(node: Node): Element[] {
  return "childNodes" in node
    ? node.childNodes.flatMap((child) =>
        "tagName" in child ? [child, ...elements(child)] : elements(child),
      )
    : [];
}
const hasClass = (node: Element, name: string) =>
  node.attrs
    .find((a) => a.name === "class")
    ?.value.split(/\s+/u)
    .includes(name);
const plain = (node: Node) => stripHtml(serializeOuter(node)).replace(/\s+/gu, " ").trim();
const serviceText =
  /\b(?:detour|construction|service reductions?|suspend(?:ed|sion)?|cancel(?:led|ed|lations?)?|service schedule|(?:saturday|sunday|holiday|modified) (?:schedule|service|hours))\b/iu;
const LOSS =
  /\b(?:no (?:[a-z'’-]+ ){0,2}(?:service|buses|transit)|(?:not|won['’]t) (?:be )?(?:running|operating|run|operate|in service)|end service|closed|cancel(?:led|ed|lations?)|suspend(?:ed|sion)?)\b/giu;
/** On a detour post, a closed street or cancelled stop is not a day without service. */
const DETOUR_LOSS =
  /\b(?:no (?:[a-z'’-]+ ){0,2}(?:service|buses|transit)|(?:not|won['’]t) (?:be )?(?:running|operating|run|operate|in service)|end service)\b/giu;
const RUNS =
  /\b(?:(?:saturday|sunday|weekday|weekend|holiday|modified|reduced|regular|normal) (?:schedule|service|hours)|service schedule|resum(?:e|es|ing)|return(?:s|ing)?|reopen(?:s|ing)?|will (?:run|operate))\b/giu;
const UNCHANGED =
  /\bno (?:changes?|interruptions?|disruptions?|impacts?|delays?|effects?) (?:to|in|on|for) (?:[a-z'’-]+ ){0,2}service\b/giu;
const NEGATED_RUN =
  /\b(?:saturday|sunday|weekday|weekend|holiday|modified|reduced|regular|normal) (service|schedule|hours) ((?:(?:will|is|are|has|have|been|be) ){0,3}(?:not|cancel|suspend))/giu;
const EARLY_END = /end service\b.*?\bat (\d{1,2}):(\d{2})\s*([AP])\.?M/iu;
const WEEKDAY = "(?:(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?\\.?,?\\s+)?";
const RANGE_JOIN = new RegExp(`^\\s*(?:-|–|—|to|through|until|till)\\s*${WEEKDAY}$`, "iu");
const BARE_DAY = new RegExp(
  `^\\s*(,\\s*(?:and|&|or)?|and|&|or|-|–|—|to|through)\\s*${WEEKDAY}(\\d{1,2})(?:st|nd|rd|th)?\\b`,
  "iu",
);
const NOT_A_DAY = /^(?:[:/%]|\s*(?:[ap]\.?m\b|min|hour|bus|route|trip|stop))/iu;
const OPENS = new RegExp(
  `\\b(?:starting|beginning|effective|as of|since|from)\\s+(?:on\\s+)?${WEEKDAY}$`,
  "iu",
);
const CLOSES = new RegExp(`\\b(?:until|through|till)\\s+${WEEKDAY}$`, "iu");
const DAY_MS = 86400000;

const monthOf = (name: string) => months.findIndex((m) => m.startsWith(name.toLowerCase())) + 1;

/** The year putting a yearless date nearest its post, which is short-lived. */
function nearestYear(month: number, day: number, anchor: number): number {
  const year = new Date(anchor).getUTCFullYear();
  const distance = (candidate: number) => Math.abs(Date.UTC(candidate, month - 1, day) - anchor);
  return [year - 1, year, year + 1].reduce((best, candidate) =>
    distance(candidate) < distance(best) ? candidate : best,
  );
}

/** A widget states only a post's age, "5 days ago". */
function postedAt(age: string | undefined, now: number): number | undefined {
  const match = /^(\d+) (minute|hour|day|week|month)s? ago$/iu.exec(age ?? "");
  if (!match) return undefined;
  const hours = { minute: 1 / 60, hour: 1, day: 24, week: 168, month: 730 }[
    match[2].toLowerCase() as "minute"
  ];
  return now - Number(match[1]) * hours * 3600000;
}

type StatedDays = { index: number; end: number; first: number; last: number };
/** Every day a statement names, "December 25, 26 and January 1" and ranges included. */
function statedDays(text: string, anchor: number): StatedDays[] {
  const found: StatedDays[] = [];
  const add = (index: number, end: number, year: number, month: number, day: number) => {
    const at = Date.UTC(year, month - 1, day);
    if (new Date(at).getUTCDate() !== day) return;
    const previous = found.at(-1);
    if (previous && at >= previous.first && RANGE_JOIN.test(text.slice(previous.end, index)))
      Object.assign(previous, { end, last: at });
    else found.push({ index, end, first: at, last: at });
  };
  for (const match of text.matchAll(datePattern)) {
    const month = monthOf(match[1]);
    let day = Number(match[2]);
    const year = Number(match[3] ?? nearestYear(month, day, anchor));
    let end = match.index + match[0].length;
    add(match.index, end, year, month, day);
    for (;;) {
      const bare = BARE_DAY.exec(text.slice(end));
      if (!bare || Number(bare[2]) <= day || NOT_A_DAY.test(text.slice(end + bare[0].length)))
        break;
      day = Number(bare[2]);
      const index = end + bare[0].search(/\d/u);
      end += bare[0].length;
      add(index, end, year, month, day);
    }
  }
  return found;
}

/** Sentences and lines, leaving abbreviations and "December 25: no service" whole. */
function statements(message: string): string[] {
  return message.split("\n").flatMap((line) => {
    const parts: string[] = [];
    let from = 0;
    for (const cut of line.matchAll(/[.!?;:]\s+|,?\s+but\s+/giu)) {
      const before = line.slice(from, cut.index);
      const after = line.slice(cut.index + cut[0].length);
      if (cut[0].startsWith(":") && before.search(datePattern) >= 0) continue;
      if (cut[0].startsWith(".")) {
        if (
          /^\d/u.test(after) ||
          /\b(?:mon|tues?|wed|thu(?:rs?)?|fri|sat|sun|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec|st|dr|ave|rd|blvd)$/iu.test(
            before,
          )
        )
          continue;
        if (
          /\b[ap]\.?m$/iu.test(before) &&
          !/^(?:No|All|There|Regular|Normal|Buses|Service|We)\b/u.test(after)
        )
          continue;
      }
      const end = cut.index + Number(cut[0].startsWith(":"));
      parts.push(line.slice(from, end));
      from = cut.index + cut[0].length;
    }
    return [...parts, line.slice(from)];
  });
}

type Marker = { index: number; lost: boolean; clock?: number };
type Period = { startsAt?: number; endsAt?: number };
/** The days a post states have no service, or an early end, one period each. */
function lostPeriods(
  message: string,
  anchor: number,
  timeZone: string,
  posted: number | undefined,
): Period[] {
  const lossPattern = /\b(?:detour|construction)\b/iu.test(message) ? DETOUR_LOSS : LOSS;
  const read = statements(message).map((raw) => {
    const text = raw.replace(UNCHANGED, "regular service").replace(NEGATED_RUN, "$1 $2");
    const early = EARLY_END.exec(text);
    const clock =
      early &&
      (Number(early[1]) % 12) + (early[3].toUpperCase() === "P" ? 12 : 0) + Number(early[2]) / 60;
    const losses = [...text.matchAll(lossPattern)].map((match) => ({
      index: match.index,
      end: match.index + match[0].length,
      lost: true,
      ...(early && match.index === early.index ? { clock: clock! } : {}),
    }));
    const markers: Marker[] = [
      ...losses,
      ...[...text.matchAll(RUNS)]
        .filter((match) => !losses.some((l) => match.index >= l.index && match.index < l.end))
        .map((match) => ({ index: match.index, lost: false })),
    ].sort((a, b) => a.index - b.index);
    const days = statedDays(text, anchor);
    const relative = /\b(?:today|tonight|tomorrow)\b/iu.exec(text);
    if (relative && posted !== undefined && !days.length && losses.length) {
      const local = new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(posted);
      const day = Date.parse(local) + (/^tomorrow$/iu.test(relative[0]) ? DAY_MS : 0);
      const end = relative.index + relative[0].length;
      days.push({ index: relative.index, end, first: day, last: day });
    }
    return { text, markers, days };
  });
  const periods: Period[] = [];
  const midnight = (day: number, hours = 0) => {
    const time = `${String(Math.floor(hours)).padStart(2, "0")}:${String(Math.round((hours % 1) * 60)).padStart(2, "0")}:00`;
    return parseWallClock(`${new Date(day).toISOString().slice(0, 10)} ${time}`, timeZone);
  };
  const lose = (text: string, days: StatedDays, marker: Marker) => {
    const lead = text.slice(0, days.index);
    const single = days.first === days.last;
    if (single && marker.clock === undefined && CLOSES.test(lead))
      periods.push({ endsAt: midnight(days.last + DAY_MS) });
    else if (single && (OPENS.test(lead) || /\buntil further notice\b/iu.test(text)))
      periods.push({ startsAt: midnight(days.first) });
    else if (marker.clock === undefined)
      periods.push({ startsAt: midnight(days.first), endsAt: midnight(days.last + DAY_MS) });
    else
      for (let day = days.first; day <= days.last; day += DAY_MS)
        periods.push({ startsAt: midnight(day, marker.clock), endsAt: midnight(day + DAY_MS) });
  };
  read.forEach(({ text, markers, days }, at) => {
    const leadsWithDay = days.length > 0 && !(markers[0]?.index < days[0].index);
    const endsWithDay = days.length > 0 && (markers.at(-1)?.index ?? -1) < days.at(-1)!.index;
    for (const named of days) {
      const previous = markers.filter((marker) => marker.index < named.index).at(-1);
      const next = markers.find((marker) => marker.index > named.index);
      const marker =
        !previous || (leadsWithDay && !endsWithDay)
          ? next
          : !next || (!leadsWithDay && endsWithDay)
            ? previous
            : [previous, next].find(({ lost }) => lost);
      if (marker?.lost) lose(text, named, marker);
    }
    // "No service on:" or a lone "No service" takes its days from the lines beside it.
    const marker = markers.find(({ lost }) => lost);
    if (days.length || !marker) return;
    const isDayList = (index: number) =>
      read[index] !== undefined && read[index].days.length > 0 && !read[index].markers.length;
    const beside: number[] = [];
    if (isDayList(at - 1) && !/:$|\bfollowing\b/iu.test(text)) beside.push(at - 1);
    else for (let index = at + 1; isDayList(index); index++) beside.push(index);
    for (const index of beside)
      for (const named of read[index].days) lose(read[index].text, named, marker);
  });
  return periods;
}

/** Embedded public posts and bulletin cards are bounded independently of site navigation. */
export function embeddedServiceNotices(
  html: string,
  source: string,
  now: number,
  routeNames: Readonly<Record<string, readonly string[]>>,
  timeZone: string,
  reference?: PublicationReference,
): DecodedFeed | undefined {
  const all = elements(parsedPage(html));
  const social = all.filter((n) => hasClass(n, "fts-jal-single-fb-post"));
  const bulletins: Element[] = [];
  let section = "";
  for (const node of all) {
    if (node.tagName === "h3") section = plain(node);
    if (
      /^Service Bulletins$/iu.test(section) &&
      hasClass(node, "list-group-item") &&
      elements(node).some((child) => hasClass(child, "fa-exclamation-triangle"))
    )
      bulletins.push(node);
  }
  if (!social.length && !bulletins.length) return undefined;
  const alerts: GenericAlert[] = [];
  for (const card of social.length ? social : bulletins) {
    const children = elements(card);
    const message = social.length ? children.find((n) => hasClass(n, "fts-jal-fb-message")) : card;
    const heading = children.find((n) => /^h[1-6]$/u.test(n.tagName));
    if (!message || !plain(message) || (!social.length && !heading))
      throw new Error("Incomplete embedded service notice");
    let description = plain(message)
      .replace(/last updated \d{1,2}\/\d{1,2}\/\d{4} \d{1,2}:\d{2}:\d{2} [AP]M/iu, "")
      .trim();
    if (social.length && !serviceText.test(description) && description.search(LOSS) < 0) continue;
    let title = heading ? plain(heading) : description.split(/(?<=[.!?])\s/u)[0];
    if (/^No weather bulletins$/iu.test(title)) continue;
    if (/^Heads up[,!]/iu.test(title))
      title =
        description
          .slice(title.length)
          .trim()
          .split(/(?<=[.!?])\s/u)[0] || title;
    if (!social.length) description = description.slice(title.length).trim();
    const full = `${title} ${description}`;
    const updated = /last updated (\d{1,2})\/(\d{1,2})\/(\d{4})/iu.exec(plain(card));
    const age = children.find((n) => hasClass(n, "fts-jal-fb-post-time"));
    const posted = postedAt(age && plain(age), now);
    const anchor = updated
      ? Date.UTC(Number(updated[3]), Number(updated[1]) - 1, Number(updated[2]))
      : (posted ?? now);
    const dates = [...full.matchAll(datePattern)];
    const first = dates[0];
    const year =
      first && (updated || reference)
        ? nearestYear(monthOf(first[1]), Number(first[2]), anchor)
        : undefined;
    let startsAt = 0;
    let endsAt: number | undefined;
    if (first && (first[3] || year)) {
      const month = monthOf(first[1]);
      const date = `${first[3] || year}-${String(month).padStart(2, "0")}-${first[2].padStart(2, "0")}`;
      startsAt = parseWallClock(`${date} 00:00:00`, timeZone);
      const clock = EARLY_END.exec(full);
      if (clock)
        startsAt = parseWallClock(
          `${date} ${String((Number(clock[1]) % 12) + (clock[3].toUpperCase() === "P" ? 12 : 0)).padStart(2, "0")}:${clock[2]}:00`,
          timeZone,
        );
      if (
        !/\b(?:starting|begin|beginning|until|through)\b/iu.test(full) ||
        /not be running|end service/iu.test(full)
      ) {
        const next = new Date(Date.parse(`${date}T12:00:00Z`) + 86400000)
          .toISOString()
          .slice(0, 10);
        endsAt = parseWallClock(`${next} 00:00:00`, timeZone);
      }
      if (
        /\b(?:detour ends|return to regular service|regular service.*resume)\b/iu.test(full) &&
        !/end service|not be running/iu.test(full)
      ) {
        endsAt = parseWallClock(`${date} 00:00:00`, timeZone);
        startsAt = 0;
      }
    }
    const lost = social.length
      ? lostPeriods(stripHtml(serializeOuter(message)), anchor, timeZone, posted)
      : [];
    if (lost.length) {
      startsAt = Math.min(...lost.map((period) => period.startsAt ?? 0));
      endsAt = lost.some((period) => period.endsAt === undefined)
        ? undefined
        : Math.max(...lost.map((period) => period.endsAt!));
    }
    const routeTokens = [
      ...full.matchAll(
        /\broutes?\s+(\d+[A-Za-z]?(?:-\d+)?(?:(?:\s*,\s*(?:and\s+)?|\s+(?:and|&)\s+|\s*\/\s*)\d+[A-Za-z]?(?:-\d+)?)*)/giu,
      ),
    ].map((m) => m[1]);
    const routeIds = Object.entries(routeNames)
      .filter(([, names]) =>
        names.some((name) =>
          routeTokens.some((s) =>
            [...s.matchAll(/\d+[A-Za-z]?(?:-\d+)?/gu)].some(
              (t) => t[0].toLowerCase() === name.toLowerCase(),
            ),
          ),
        ),
      )
      .map(([id]) => id)
      .sort();
    const scopeText = full.replace(/\b(St|Dr|Ave|Rd|Blvd)\./giu, "$1");
    const closed = scopeText.match(
      /\b(?:unable to service|not servic(?:e|ing)|not serv(?:e|ing)|closed)\s+stops?\b[^.!?]*/iu,
    )?.[0];
    const stops = closed ? [...new Set([...closed.matchAll(/\b\d{3,}\b/gu)].map((m) => m[0]))] : [];
    const targets = stops.flatMap((stopId) =>
      (routeIds.length ? routeIds : [undefined]).map((routeId) => ({
        stopId,
        ...(routeId ? { routeId } : {}),
      })),
    );
    alerts.push({
      id: `${source}#${title}`,
      title,
      description,
      startsAt,
      ...(endsAt === undefined ? {} : { endsAt }),
      // One period per day keeps the served days between them clear.
      ...(lost.length > 1 ? { activePeriods: lost } : {}),
      routeIds,
      ...(targets.length ? { targets, affectedStations: stops } : {}),
      updatedAt: now,
    });
  }
  return {
    header: { version: "embedded-service-notices", timestamp: now },
    tripUpdates: [],
    vehiclePositions: [],
    alerts,
  };
}
