import type { AgencyManifest } from "~/agencies/types";
import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import {
  type DatedPart,
  dayPeriod,
  HOLIDAY,
  isHolidayLabel,
  key,
  localDate,
  MONTH,
  partId,
  plain,
  type Publication,
  publicationOf,
  readableText,
  readSentence,
  sentencesOf,
  splitDatedSentences,
  WEEKDAY,
  WEEKDAYS,
} from "./datedSentences";
import { periodsForAlert } from "./periods";

type Agency = Partial<Pick<AgencyManifest, "name" | "shortName" | "modes">>;

/** Built on first use, as module evaluation must stay cheap. */
function compile() {
  const ordinal = String.raw`\d{1,2}(?:st|nd|rd|th)`;
  const date = String.raw`(?:${WEEKDAY}|${MONTH}|${HOLIDAY}|christmas|new year|\d{1,2}(?:st|nd|rd|th)?)\b`;
  return {
    noService: /^(?:there (?:will be|is) )?no (?:(?:bus|public|transit) ){0,2}service$/iu,
    subject: /^(?<subject>.+) will not (?:be )?(?:operate|run|operating|running)$/iu,
    everything:
      /^(?:we|(?:the )?buses|(?:all )?(?:bus|transit) services?|all (?:(?:bus|transit) )?(?:routes|services?|buses))$/iu,
    /** Links, phone numbers, clock times and greetings, whose words and digits state no day. */
    aside: new RegExp(
      [
        String.raw`https?://\S+|\b(?:[\w-]+\.)+(?:com|org|net|gov|us)\b\S*`,
        String.raw`(?:\+?1[ .-]?)?\(?\b\d{3}\)?[ .-]\d{3}[ .-]\d{4}\b`,
        String.raw`\b\d{1,2}(?::\d{2})? ?[ap](?:m\b|\.m\.)|\b\d{1,2}:\d{2}\b`,
        String.raw`\b(?:merry christmas|happy (?:holidays?|thanksgiving|new year(?:'?s)?))\b(?! (?:eve|day))`,
      ].join("|"),
      "giu",
    ),
    dated: new RegExp(
      String.raw`\b(?:${MONTH}\.? \d|${WEEKDAY}\b|${HOLIDAY}\b|christmas|new year|\d{1,2}/\d|${ordinal}\b)`,
      "iu",
    ),
    range: new RegExp(
      [
        String.raw`\b(?:through|thru|until|till|to|from|between|starting|beginning|effective|after|before|since|by)(?: (?:and|including|on|the|of))* ${date}`,
        String.raw`\b(?:${WEEKDAY}|\d{1,2}(?:st|nd|rd|th)?) ?[-\u2013\u2014] ?(?:${WEEKDAY}|(?:${MONTH} )?\d)`,
      ].join("|"),
      "iu",
    ),
    holiday: new RegExp(String.raw`\b(?:${HOLIDAY}|christmas|new year|xmas)\b`, "giu"),
    // A weekday beside its own date adds nothing to it.
    datedWeekday: new RegExp(String.raw`\b${WEEKDAY},? (?=${MONTH} \d)`, "giu"),
    weekday: new RegExp(String.raw`\b${WEEKDAY}\b`, "giu"),
    /** Wording that may reach every day of a notice, whatever date stands beside it. */
    everyDay:
      /\b(?:(?:these|those|both|each|all|that|said|same|either|other|the) (?:two )?(?:days?|dates?|holidays?)|daily|every ?day|week(?:day|end)s?)\b|:$/iu,
    /** Wording that names part of the service, so a notice about it is not about all of it. */
    part: /\b(?:routes?|stops?|lines?|stations?|terminals?|cent(?:er|re)s?|offices?|lobby|counters?|garage|shuttles?|trolleys?|paratransit|dial-a-ride|on-demand|microtransit|express|trips?)\b/iu,
    /** Service wording with no date of its own may be about the closed day. */
    undated:
      /\b(?:operat\w*|runs?|running|serv(?:e|es|ed|ing)|(?:re)?open\w*|clos\w+|available|provid\w*|resum\w*|continu\w*|still|extend\w*|cancel\w*|postpon\w*|reschedul\w*|chang\w*|except\w*|exclud\w*|unless|however|but|although|instead|only|limited|reduced|modified|normal\w*|regular\w*|no|not|never|cannot|\w+n't|may|might|if|pending|tentative\w*|subject|correction|today|tonight|tomorrow|now|currently)\b/iu,
  };
}
let compiled: ReturnType<typeof compile> | undefined;

const normalizedName = (name: string) => key(name).replace(/^the | (?:authority|district)$/gu, "");

/** True only for wording that covers everything the agency runs. */
function isWholeService(core: string | undefined, agency: Agency): boolean {
  if (!core) return false;
  // Other modes may still run while buses don't.
  if (agency.modes?.some((mode) => mode !== "bus") && /\bbus(?:es)?\b/iu.test(core)) return false;
  const { noService, subject, everything } = compiled!;
  if (noService.test(core)) return true;
  const named = subject.exec(core)?.groups?.subject;
  return (
    named !== undefined &&
    (everything.test(named) ||
      [agency.name, agency.shortName].some(
        (name) => name && normalizedName(name) === normalizedName(named),
      ))
  );
}

/** The day a holiday's name states, undefined for one that moves each year. */
function holidayDate(name: string): string | undefined {
  const text = name.toLowerCase().replace("'", "");
  if (/^(?:christmas|xmas)/u.test(text)) return text.endsWith("eve") ? "12-24" : "12-25";
  if (text.startsWith("new year")) return text.endsWith("eve") ? "12-31" : "01-01";
  return undefined;
}

/** True when a sentence may say anything about a day another sentence closes. */
function mayQualify(sentence: string, day: number): boolean {
  const { aside, dated, range, holiday, datedWeekday, weekday, everyDay, part, undated } =
    compiled!;
  const text = plain(sentence.replace(aside, " ").replace(/[.!]$/u, ""));
  if (everyDay.test(text)) return true;
  if (!dated.test(text)) return part.test(text) || undated.test(text);
  if (range.test(text)) return true;
  const date = new Date(day);
  const isNamed = [...text.matchAll(holiday)].some(([name]) => {
    const stated = holidayDate(name);
    return !stated || stated === date.toISOString().slice(5, 10);
  });
  return (
    isNamed ||
    new RegExp(String.raw`(?<!\d)0?${date.getUTCDate()}(?!\d)`, "u").test(text) ||
    [...text.replace(datedWeekday, "").matchAll(weekday)].some(([name]) =>
      name.toLowerCase().startsWith(WEEKDAYS[date.getUTCDay()]!),
    )
  );
}

/** Days one sentence plainly closes the whole service, each with that sentence. */
function sentenceClosures(
  alert: GenericAlert,
  text: string,
  publication: Publication,
  agency: Agency,
): ReadonlyMap<number, string> {
  const { part } = compiled!;
  const readOne = (sentence: string) => {
    const closed = readSentence(sentence, publication, ["closed"]);
    const reading = typeof closed === "object" ? closed : readSentence(sentence, publication);
    const isClosure =
      typeof reading === "object" &&
      (reading.kind === "closed" ||
        (reading.kind === "loss" && isWholeService(reading.core, agency)));
    return { sentence, reading, isClosure };
  };
  // A title that says more than the text is read as another sentence.
  const title = plain(alert.title);
  const isTitleRead =
    key(text).startsWith(key(title)) ||
    isHolidayLabel(title.replace(/\bclos(?:ed|ures?)\b/giu, "holiday"));
  const heading = isTitleRead ? undefined : readOne(title);
  // A heading that names part of the service bounds everything under it.
  if (heading && !heading.isClosure && part.test(title)) return new Map();
  const read = [...sentencesOf(text).map(readOne), ...(heading ? [heading] : [])];
  const closures = new Map<number, string>();
  for (const { reading, isClosure } of read)
    if (isClosure && typeof reading === "object")
      for (const day of reading.days)
        if (!closures.has(day)) closures.set(day, plain(reading.text));

  const others = read.filter(({ reading, isClosure }) => !isClosure && reading !== "harmless");
  for (const day of closures.keys()) {
    const isDoubted = others.some(
      ({ sentence, reading }) =>
        !(
          typeof reading === "object" &&
          reading.kind === "spanishLoss" &&
          reading.days.includes(day)
        ) && mayQualify(sentence, day),
    );
    if (isDoubted) closures.delete(day);
  }
  return closures;
}

/**
 * Splits a notice into its days when every sentence reads plainly. Otherwise the notice stays
 * exactly as published, with a severe part beside it for each day it plainly has no service.
 */
export function datedNotices(
  alert: GenericAlert,
  timeZone: string,
  agency: Agency = {},
): readonly DatedPart[] {
  const parts = splitDatedSentences(alert, timeZone);
  return parts.length === 1 && parts[0] === alert
    ? [alert, ...addedClosures(alert, timeZone, agency)]
    : parts;
}

function addedClosures(alert: GenericAlert, timeZone: string, agency: Agency): DatedPart[] {
  const text = readableText(alert);
  // A notice about trips, stops or equipment never closes the whole service.
  if (
    text === undefined ||
    alert.tripScoped ||
    alert.tripIds?.length ||
    alert.stopScoped ||
    alert.affectedStations?.length ||
    alert.fromStationId ||
    alert.toStationId ||
    alert.equipmentOutages?.length ||
    alert.targets?.some((target) => target.stopId)
  )
    return [];
  compiled ??= compile();
  const publication = withinFeedPeriod(alert, publicationOf(alert, timeZone), timeZone);
  const hasRoutes =
    Boolean(alert.routeIds?.length || alert.lineId) ||
    alert.targets?.some((target) => target.routeId) === true;
  return [...sentenceClosures(alert, text, publication, agency)].flatMap(
    ([day, sentence]): DatedPart[] => {
      const period = dayPeriod(alert, day, timeZone);
      if (!period) return [];
      return [
        {
          ...alert,
          id: partId(alert.id, day),
          // The day is an incident of its own, so the notice's own push never answers for it.
          incidentIdentity: alert.incidentIdentity && {
            ...alert.incidentIdentity,
            value: partId(alert.incidentIdentity.value, day),
          },
          copyIds: [...new Set([alert.id, ...(alert.copyIds ?? [])])],
          title: sentence,
          description: sentence,
          noticeText: text,
          statedClosure: true,
          sourceTranslations: undefined,
          effect: "NO_SERVICE",
          agencyWide: hasRoutes ? undefined : true,
          startsAt: period.startsAt,
          endsAt: period.endsAt,
          activePeriods: [period],
          impactPeriods: [period],
        },
      ];
    },
  );
}

/** A date without a year is the one nearest the notice's update, within the feed's period. */
function withinFeedPeriod(
  alert: GenericAlert,
  { since, updated }: Publication,
  timeZone: string,
): Publication {
  const periods = periodsForAlert(alert);
  const first = Math.min(...periods.map(({ startsAt }) => startsAt ?? 0));
  const last = Math.max(...periods.map(({ endsAt }) => endsAt ?? Infinity));
  const upper = Number.isFinite(last) ? localDate(last, timeZone) : updated;
  return { since, updated: Math.max(localDate(first, timeZone), Math.min(updated, upper)) };
}
