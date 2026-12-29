import { localDate, MONTH, plain, WEEKDAY, WEEKDAYS } from "./datedSentences";
import type { FrenchPartialLoss } from "./frenchPartialLoss";
import { calendarCaption, readableDate } from "./publishedImpactPeriod";

export interface NamedRouteLoss extends FrenchPartialLoss {
  /** The loss was only for "today", under a date of the notice's own that has passed. */
  readonly isOver: boolean;
}

/** Built on first use, as module evaluation must stay cheap. */
function compile() {
  const route = String.raw`#?(?:\d{1,4}[a-z]?|[a-z]\d{1,3}|[a-z])`;
  const list = String.raw`(?<routes>${route}(?:(?:, (?:and |& )?|,? (?:and|&) | ?/ ?)${route})*)`;
  const loss = String.raw`(?:there (?:is|will be) )?no (?:bus |transit )?service`;
  const when = String.raw`(?<when> (?:today|tonight))?(?: until further notice)?`;
  return {
    headed: new RegExp(
      String.raw`^(?:bus )?(?:routes?|lines?) ${list}(?: ?[:\u2013\u2014-] ?| (?:has|have|will have) )${loss}${when}$`,
      "iu",
    ),
    placed: new RegExp(
      String.raw`^${loss}(?<first> (?:today|tonight))? (?:on|for) (?:(?:bus|regional|local) )?(?:routes?|lines?) ${list}${when}$`,
      "iu",
    ),
    /** Any other word of a loss or limit may reach past the routes. */
    otherLoss:
      /\b(?:no|not|none|never|without|cannot|only|except\w*|excluding|clos(?:e|ed|es|ing|ures?)|suspen\w*|cancel\w*|ceas\w*|halt\w*|paus\w*|shut(?!tle)\w*|stop(?:s|ped|ping)|out of service|unavailable|strikes?|emergency|evacuat\w*|off the roads?)\b|n['\u2019]t\b/iu,
    wide: /\b(?:all|every|entire|whole|other|remaining|rest of|system|network)\b|\b(?:system|network|service)-?wide\b/iu,
    runs: /\b(?:run(?:s|ning)?|operat(?:e|es|ing)|resum\w+|normally|restored|(?:normal|regular) (?:service|schedules?))\b/iu,
    /** A later word on the day a notice was written, which may move what "today" means. */
    revised: /\b(?:updat\w*|post(?:ed|ing)|revis\w*|issued|as of|effective|starting|beginning)\b/iu,
    anyDate: new RegExp(String.raw`\b(?:${MONTH}\.? \d|${WEEKDAY}\b)|\d/\d`, "iu"),
    dateLine: new RegExp(
      String.raw`^(?:(?<weekday>${WEEKDAY}),? )?(?<date>${MONTH}\.? \d{1,2}(?:st|nd|rd|th)?,? \d{4})$`,
      "iu",
    ),
  };
}
let compiled: ReturnType<typeof compile> | undefined;

/**
 * Reads an English notice whose every loss is worded for routes it lists, as in "Routes 20 and 199:
 * No service today". Undefined for any other notice, and where any other words may lose more.
 */
export function namedRouteLoss(
  texts: readonly string[],
  now: number,
  timeZone: string | undefined,
): NamedRouteLoss | undefined {
  if (!texts.some((text) => /\bno (?:bus |transit )?service\b/iu.test(text))) return undefined;
  const { headed, placed, otherLoss, wide, runs, dateLine, revised, anyDate } = (compiled ??=
    compile());
  const sentences = [
    ...new Set(
      texts
        .flatMap((text) => text.replace(/\]\([^)]*\)/gu, "]").split(/[.!?;](?=\s|$)|[\r\n]+/u))
        .map((sentence) => plain(sentence.replace(/^\s*[-*\u2022] /u, "")))
        .filter(Boolean),
    ),
  ];
  const lines: string[] = [];
  let isToday = true;
  for (const sentence of sentences) {
    const found = (headed.exec(sentence) ?? placed.exec(sentence))?.groups;
    if (found) {
      lines.push(...found.routes!.toLowerCase().match(/[a-z]?\d+[a-z]?|\b[a-z]\b/gu)!);
      isToday &&= Boolean(found.when ?? found.first) && !/further notice/iu.test(sentence);
    } else if (otherLoss.test(sentence) || (wide.test(sentence) && !runs.test(sentence)))
      return undefined;
  }
  if (lines.length === 0) return undefined;
  // One date of its own says which day "today" is, beside none but the day service is back.
  const dated = sentences.filter((sentence) => anyDate.test(sentence));
  const [heading, ...others] = dated;
  const { date, weekday } = dateLine.exec(heading ?? "")?.groups ?? {};
  const isDated =
    date && others.every((sentence) => /\bresum/iu.test(sentence) && !revised.test(sentence));
  const read =
    isToday && timeZone && isDated
      ? readableDate(() =>
          calendarCaption(
            date.replace(/\.|(?<=\d)(?:st|nd|rd|th)/giu, "").replace(/,? (?=\d{4}$)/u, ", "),
            now,
          ),
        )
      : undefined;
  const own =
    read &&
    (!weekday || weekday.toLowerCase().startsWith(WEEKDAYS[new Date(read.startsAt).getUTCDay()]!))
      ? read
      : undefined;
  return {
    scope: "route",
    lines: [...new Set(lines)],
    hasArea: false,
    isOver: own !== undefined && own.startsAt < localDate(now, timeZone!),
  };
}
