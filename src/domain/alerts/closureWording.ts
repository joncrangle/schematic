import {
  FIXED_HOLIDAY,
  HOLIDAY,
  key,
  MONTH,
  NEAR,
  plain,
  type Publication,
  sentencesOf,
  WEEKDAY,
  WEEKDAYS,
} from "./datedSentences";
import { GatedPattern } from "./gatedPattern";
import { DAY } from "./publishedImpactPeriod";

/** Built on first use, as module evaluation must stay cheap. */
function compile() {
  const ordinal = "(?:st|nd|rd|th)?";
  const calendarDay = String.raw`${MONTH} \d{1,2}${ordinal}(?:, \d{4})?`;
  const numericDay = String.raw`\d{1,2}/\d{1,2}(?:/(?:\d{4}|\d{2}))?`;
  const observedDay = String.raw`(?:when|if) a holiday falls on a (?:saturday|sunday),? (?:it|the holiday) (?:is usually|may be) observed (?:that monday|(?:either )?on the preceding friday or the following monday)`;
  const clock = String.raw`(?:\d{1,2}(?::\d{2})? ?[ap]\.?m\.?|noon)`;
  const exceptDay = String.raw`${FIXED_HOLIDAY} \(${WEEKDAY},? ${calendarDay}\)`;
  const noService = String.raw`(?:there (?:will be|is|are) )?no (?:[\p{L}&'-]+,? ){0,6}services?`;
  const monthDay = String.raw`${MONTH} \d{1,2}${ordinal}`;
  const day = String.raw`(?:${FIXED_HOLIDAY}|(?:${WEEKDAY},? )?${calendarDay})`;
  // A word that isn't a vehicle, a stop or what runs, so a desk's name can't hide one.
  const word = String.raw`(?:(?!(?:and|or|bus(?:es)?|trains?|routes?|services?|lines?|stops?|stations?|terminals?|trips?)\b)[\p{L}'-]+ )`;
  const desk = String.raw`(?:(?:the|our|all) )?(?:(?:customer (?:service|care)|administrati(?:ve|on)|business) (?:offices?|desks?|cent(?:er|re)s?|counters?)|${word}{0,4}(?:ticket (?:windows?|offices?|counters?|booths?)|transit offices?|booking (?:lines?|offices?)|call cent(?:er|re)s?))(?: at (?:${word}|\p{L}+(?= (?:and|will|are)\b)){1,3})?`;
  return {
    /** A holiday set off by a dash from its own weekday and date, which heads what follows it. */
    dayLabel: new GatedPattern(
      /[-\u2013\u2014] ?\(?(?:mon|tue|wed|thu|fri|sat|sun)/iu,
      String.raw`(?:^|(?<=[.!] ))(?<first>${HOLIDAY})(?:,? (?:(?:and|&) )?(?<second>${HOLIDAY}))? ?[-\u2013\u2014] ?(?:\((?<weekday1>${WEEKDAY}),? (?<numeric1>${numericDay})(?:,? (?:(?:and|&) )?(?<numeric2>${numericDay}))?\)|\(?(?<weekday2>${WEEKDAY}),? (?<named>${calendarDay})\)?)(?<end>: ?|$)`,
      "giu",
    ),
    /** A holiday with its own weekday and date, before a colon or after one. */
    colonLabel: new GatedPattern(
      /:/u,
      String.raw`^(?<holiday>${HOLIDAY})(?: \((?<beside>${WEEKDAY},? ${calendarDay})\) ?:|: (?<after>${WEEKDAY},? ${calendarDay}),) (?<rest>.+)$`,
      "iu",
    ),
    /** One day before a colon, as in "Friday, Dec. 25, 2026: Transit: No service". */
    dayColon: new GatedPattern(
      /: /u,
      String.raw`^(?<day>(?:${WEEKDAY},? )?${calendarDay}): (?:transit: )?(?<rest>[^:]+)$`,
      "iu",
    ),
    ownDate: new RegExp(String.raw`\b(?:${MONTH} \d|${HOLIDAY}\b|\d{1,2}/\d)`, "iu"),
    /** Days without service, each on its own bullet. */
    bulletedLoss: new GatedPattern(
      /\bservices? on ?:/iu,
      String.raw`(?<loss>(?<![\p{L}\d] )${noService}) on ?:\s*(?<days>(?:[-*\u2022]\s*${WEEKDAY},? ${calendarDay}(?: \(${HOLIDAY}\))?(?:\s+|$))+)`,
      "giu",
    ),
    /** "No service - all routes", heading the days it is about. */
    allRoutesLoss:
      /^(?<loss>no (?:(?:bus|transit) )?service) ?[:\u2013\u2014-] ?(?:on )?all routes:?$/iu,
    /** A day and the holiday it is, alone on a line. */
    headedDay: new RegExp(
      String.raw`^(?:[-*\u2022] ?)?(?<date>(?:${WEEKDAY},? )?${calendarDay})(?: ?[:\u2013\u2014-] ?(?<holiday>${HOLIDAY})| \((?<beside>${HOLIDAY})\))?$`,
      "iu",
    ),
    bulletedDay: new RegExp(
      String.raw`(?<date>${WEEKDAY},? ${calendarDay})(?: \((?<holiday>${HOLIDAY})\))?`,
      "giu",
    ),
    /** Several days joined to one loss, where a month may cover more than one of them. */
    listedLoss: new GatedPattern(
      /^(?:there|no) .*\bservices? on [a-z]/iu,
      String.raw`^(?<loss>${noService}) on (?<days>${monthDay}(?:(?:,? (?:and |& |or )(?:on )?|, )(?:${monthDay}|\d{4}|\d{1,2}${ordinal})(?!\d))+)(?: in (?:observance|observation) of (?:the )?${HOLIDAY}(?: holidays?)?)?(?<end>[.!]?)$`,
      "iu",
    ),
    listedPart: new RegExp(
      String.raw`(?<year>\d{4})|(?:(?<month>${MONTH}) )?(?<date>\d{1,2})${ordinal}`,
      "giu",
    ),
    /** A year's closed days, under a heading that says no service runs on them. */
    closingCalendar:
      /^(?:\d{4} )?holiday clos(?:ings|ures)\b(?<about>[^\n.]{0,40})\bno (?:(?:bus|transit|public) ){0,2}service:?$/iu,
    closingRow: new GatedPattern(
      /\d\/\d/u,
      String.raw`^[\p{L}.,&' ]+ (?<first>\d{1,2}/\d{1,2}/\d{2}(?:\d{2})?)(?: (?:and|&) (?<second>\d{1,2}/\d{1,2}/\d{2}(?:\d{2})?))?$`,
      "iu",
    ),
    /** A sentence that stops all service on the days in the table under it. */
    closedDaysTable:
      /^(?:(?:all|transit|public) ){0,2}services? will not be (?:provided|available) on (?:the )?holidays listed (?:on|in) the table below:?$/iu,
    tableRow: new GatedPattern(
      /, \d{4}$/u,
      String.raw`^(?<holiday>${HOLIDAY})(?<observed> \(observed\))? (?<weekday>${WEEKDAY}), (?<date>${MONTH} \d{1,2}, \d{4})$`,
      "iu",
    ),
    closedRow: new GatedPattern(
      / no service$/iu,
      String.raw`^(?<numeric>\d{2}/\d{2}/\d{4}) (?<holiday>${HOLIDAY}) [-\u2013] no service$`,
      "iu",
    ),
    standingList: new GatedPattern(
      / not (?:operate|run|provide services?) on /iu,
      String.raw`^(?:holiday schedules?: )?(?<subject>.{1,60}?) (?:does|do|will) not (?:operate|run|provide services?) on (?:(?:these|the following|\p{L}{3,6}) holidays(?: (?:each|every) year)?: )?(?<list>[\p{L}\d' ,&-]+)$`,
      "iu",
    ),
    observedOn: /\bholiday falls on a (saturday|sunday)\b/giu,
    closedDates:
      /^(?<subject>.{1,60}?) will be closed (?:on )?the following (?:dates|days|holidays):?$/iu,
    closedHoliday: /^(?<holiday>[\p{L}\d' ]+?) ?[-\u2013:] ?closed\.?$/iu,
    earlyHoliday: new GatedPattern(
      / then closed for the rest /iu,
      String.raw`^(?<holiday>[\p{L}\d' ]+?) ?[-\u2013:] ?service will (?:run|operate) from ${clock} (?:to|until) ${clock}\. then closed for the rest of the day\.?$`,
      "iu",
    ),
    lossExcept: new GatedPattern(
      /: no service except /iu,
      String.raw`^(?<days>${exceptDay}(?:,? (?:and|&) ${exceptDay})?): no service except (?:routes? )?(?<kept>\d{1,4}[a-z]?(?:(?:, |,? (?:and|&) )\d{1,4}[a-z]?)*)$`,
      "iu",
    ),
    exceptDay: new RegExp(
      String.raw`(?<holiday>${FIXED_HOLIDAY}) \((?<weekday>${WEEKDAY}),? (?<date>${calendarDay})\)`,
      "giu",
    ),
    /** Offices, ticket windows and phone lines alone, which close without their buses. */
    desks: new GatedPattern(
      / will be closed\b/iu,
      String.raw`^(?:on ${day}, )?${desk}(?:,? (?:and )?${desk}){0,3} will be closed(?: (?:on )?${day}(?:,? (?:(?:and|&) )?(?:on )?${day}){0,4})?(?:,? so [\p{L}, -]{1,60} will not be available for purchase)?$`,
      "iu",
    ),
    /** Advice, page furniture and moved stops, which state nothing about a closed day. */
    advice: new GatedPattern(
      /trip|adjusted|early closure|vanpools|questions|appeared first|patience|alerts|dialysis|noted above|own schedules|routes: \(all\)|our staff|we hope|upcoming holidays|holiday hours|fare-free|fare payment|we wish|wishes|as follows|office hours|more information|hiring|all other holidays|holiday falls|relocating|joins the nation|observed|partnership/iu,
      [
        String.raw`plan your trip`,
        String.raw`(?:please be advised: )?due to the holidays, service will be (?:significantly )?adjusted`,
        String.raw`view (?:the )?early closure schedule`,
        String.raw`(?:customers|passengers|riders) are encouraged to plan their trips in advance(?: and allow extra travel time)?(?: during the holiday season)?`,
        String.raw`[\p{L} ]+ encourages (?:customers|passengers|riders) to plan their trips(?: around the holiday(?: closure)?)?(?: and wishes [\p{L} ]+)?`,
        String.raw`for (?:route )?schedules and trip planning, visit \S+(?: or (?:call|contact) [\d -]+(?:, ${WEEKDAY} to ${WEEKDAY}, [\d:]+ ?[ap]\.?m(?:\.? to [\d:]+ ?[ap]\.?m)?)?)?`,
        String.raw`some vanpools may not operate(?:; call your vanpool driver for information)?`,
        String.raw`call [\d. -]+ with any questions(?: before the holiday)?`,
        String.raw`the post .+ appeared first on .+`,
        String.raw`[\p{L} ]+ thanks you for your patience and apologi[sz]es for any inconvenience this may cause`,
        String.raw`for information on schedules and to sign up for alerts, please visit .+`,
        String.raw`accessible transit will provide trips for dialysis patients only on those days`,
        String.raw`transit will operate on regular hours all other days except for those noted above`,
        String.raw`other transit agencies operate on their own schedules and may have modified or reduced service on holidays`,
        String.raw`routes: \(all\)`,
        String.raw`thank you for your understanding as our staff enjoy time with their families`,
        String.raw`we hope the same for you`,
        String.raw`due to the upcoming holidays,? we have (?:two|three|four) stats`,
        String.raw`transit holiday hours:`,
        String.raw`(?:on ${day}, )?fare-free service all day(?: on [\p{L}\d ,-]+)?`,
        String.raw`no fare payment (?:is )?required`,
        String.raw`(?:from all of us at [\p{L} -]+, )?we wish you and your family a [\p{L} ]+`,
        String.raw`[\p{L} ]+ wishes everyone a [\p{L} ]+`,
        String.raw`the schedule is as follows:`,
        String.raw`regular office hours will resume on [\p{L}\d ,:.]+`,
        String.raw`(?!.*\b(?:run|running|operat\w+|open|resum\w+|clos\w+|suspend\w*|cancel\w*)\b)more information (?:on|about) [\p{L} ]+ is available at .+`,
        String.raw`(?!.*\b(?:run|running|operat\w+|open|resum\w+|clos\w+|suspend\w*|cancel\w*)\b)for more information (?:on|about) [\p{L} ]+,? (?:please )?(?:visit|call) .+`,
        String.raw`[\p{L} ]+, a public-private partnership committed to [^.]+, manages [\p{L} ]+ on behalf of [\p{L} ]+`,
        // What a press release tells about the holiday itself.
        String.raw`[\p{L} ]+ joins the nation in (?:the )?(?:celebration|observance) of ${HOLIDAY}`,
        String.raw`it is observed on the (?:first|second|third|fourth|last) \p{L}+day in \p{L}+(?: in the u\.s\.?(?: and canada)?)?`,
        String.raw`(?:various u\.s\. )?states observed the holiday before \d{4}, when congress passed a bill making ${HOLIDAY} a national holiday`,
        String.raw`[\p{L} ]+ is (?:now |currently )?hiring [\p{L}\d -]+`,
        // A standing list's own policy, which moves a day without stating which.
        String.raw`regular (?:day )?service is provided on all other holidays`,
        // Two such sentences read as one, since a weekday's full stop can end an abbreviation.
        String.raw`(?:please note that )?${observedDay}(?: ${observedDay})?`,
        String.raw`due to the closure of (?:\p{L}+ ){1,3}(?:street|avenue|road|boulevard|drive)\b[^.;]*, the buses servicing [\p{L}\d ]+ will be relocating to .+`,
      ]
        .map((wording) => `^${wording}$`)
        .join("|"),
      "iu",
    ),
    /** An opening line that only says which holiday changes follow. */
    announcement: new GatedPattern(
      / following | in celebration of | announces /iu,
      [
        String.raw`^please be advised of the following changes to (?<subject1>.+?) services? during the holiday season:?$`,
        String.raw`^(?:(?:please be advised that,? )?due to (?:the )?(?:holiday season|christmas and new year'?s holidays),? )?(?:the )?(?<subject3>.+?) will (?:be operating on|operate on|observe) the following (?:service )?schedule(?: for the (?:christmas|new year's|thanksgiving) holiday)?:$`,
        String.raw`^(?<subject2>.+?)'s? schedules will be modified from ${calendarDay},? until ${calendarDay},? in celebration of the holiday season$`,
        String.raw`^(?<subject4>[^,.]+?)(?:, operated by [^,.]+,)? announces (?:their|its) (?:${FIXED_HOLIDAY}|christmas|new year's|and|holiday| )+ schedule$`,
      ].join("|"),
      "iu",
    ),
    /** The days one agency's own schedule covers, each of them named. */
    operatingDays: new GatedPattern(
      / will operate an? .*schedule on /iu,
      String.raw`^(?:${MONTH} [\d ,\u2013-]+ )?(?<subject>.+?) will operate an? (?:\p{L}+ ){1,4}schedule on ${monthDay}(?:(?:,? and |, )(?:${monthDay}|\d{1,2}))+$`,
      "iu",
    ),
    /** Both eves, on which the agency runs less. */
    operatingEves:
      /^christmas eve and new year'?s eve (?<subject>.+?) will be on an? (?:reduced|modified|limited) schedule$/iu,
    /** One day whose service ends early, and the last buses and pickups listed after it. */
    earlyDay: new GatedPattern(
      / service (?:(?:ends|will end) early$|at \d)/iu,
      String.raw`^(?:(?:holiday service hours: )?(?:on )?(?:${WEEKDAY},? )?${calendarDay},? service (?:ends|will end) early|we will (?:be stopping|stop) service at ${clock} on (?:${WEEKDAY},? )?${calendarDay})$`,
      "iu",
    ),
    lastTrips:
      /^(?:(?:, |,? and )?(?:the )?last (?:\p{L}+ )?(?:bus|pickup) (?:leaves (?:the )?(?:\p{L}+ ){1,4}at|is(?: at)?) \d{1,2}(?::\d{2})? ?[ap]\.?m)+$|^the last \p{L}+ is leaving (?:at )?\d{1,2}(?::\d{2})? ?[ap]\.?m and will depart from \p{L}+ at \d{1,2}(?::\d{2})? ?[ap]\.?m$/iu,
    /** What runs on the days just named. */
    operatingDetail:
      /^(?:- ?)?(?:we will be running the same hours as (?:mon|tues|wednes|thurs|fri|satur|sun)day(?:\.? we will be in operation from [\d:]+ ?[ap]\.?m\.? (?:until|to) [\d:]+ ?[ap]\.?m)?|there will be no [\p{L}\d]{1,4} service either day|routes operating: [\p{L}\d]{1,4}(?:(?:, and |,? and |, )[\p{L}\d]{1,4})*|bus service begins at [\d:]+ ?[ap]\.?m|last trips depart at [\d:]+ ?[ap]\.?m|paratransit service will operate during the same operating hours)$/iu,
    /** A sentence that opens with the one day it is about. */
    dayLead: new GatedPattern(
      /^on .*\d/iu,
      String.raw`^on (?:(?<holiday>${HOLIDAY}), )?(?<day>(?:${WEEKDAY}, )?${calendarDay}), (?<rest>.+)$`,
      "iu",
    ),
    /** Losses that a sentence about one day's early end leads to. */
    endingDetail:
      /^(?:the (?:final|last) buses will leave [\p{L} ]+ at [\d:]+ ?[ap]\.?m|trips that start before [\d:]+ ?[ap]\.?m\.? will be completed|(?:\p{L}+ ){1,3}will end service at [\d:]+ ?[ap]\.?m|routes? [\p{L}\d]{1,4}(?:-\p{L}+)?(?:(?:, and |,? and |, )[\p{L}\d]{1,4})*,? will not (?:operate|run|be in service))$/iu,
    bullet: /^\s*[-*\u2022] /u,
    /** A Spanish copy of one closed day, in a feed that may drop accented letters. */
    spanishDay:
      /^[\p{L} ]{4,30} - \((?:lunes|martes|miercoles|jueves|viernes|sabado|domingo) (?<date>\d{1,2})\/(?<month>\d{1,2})\): no habra? servicio(?: de (?<subject>[\p{L} ]+))?$/iu,
  };
}
let compiled: ReturnType<typeof compile> | undefined;
const wording = () => (compiled ??= compile());

/** A sentence with the day it is about. */
export const onDay = (day: string, sentence: string) =>
  `On ${day}, ${sentence.replace(/^No\b/u, "no")}`;

/** The month and day a holiday's name states, undefined for one that moves each year. */
export function holidayDate(name: string): string | undefined {
  const text = key(name).replace("'", "");
  if (/^(?:christmas|xmas)/u.test(text)) return text.endsWith("eve") ? "12-24" : "12-25";
  if (text === "boxing day") return "12-26";
  if (text.startsWith("new year")) return text.endsWith("eve") ? "12-31" : "01-01";
  return undefined;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const monthDay = (month: number, date: number) =>
  `${String(month).padStart(2, "0")}-${String(date).padStart(2, "0")}`;
const monthName = (month: number) =>
  new Date(Date.UTC(2000, month - 1, 1)).toLocaleDateString("en-US", {
    month: "long",
    timeZone: "UTC",
  });

/** A numeric day spelled out, when it is the day its holiday names. */
function spelledDay(numeric: string, holiday: string): string | undefined {
  const [month, date, year] = numeric.split("/").map(Number);
  if (holidayDate(holiday) !== monthDay(month!, date!)) return undefined;
  const calendarYear = year === undefined ? "" : `, ${year < 100 ? 2000 + year : year}`;
  return `${monthName(month!)} ${date}${calendarYear}`;
}

/** True when a named date is the day its holiday falls on, or the holiday moves each year. */
export function isHolidaysOwn(named: string, holiday: string): boolean {
  const [, month, date] = /^([a-z]{3})[a-z]*\.? (\d{1,2})/iu.exec(named) ?? [];
  if (!month) return false;
  const stated = holidayDate(holiday);
  return !stated || stated === monthDay(MONTHS.indexOf(month.toLowerCase()) + 1, Number(date));
}

/**
 * Gives what follows a label such as "Christmas Day - (Friday 12/25):" the day it names. A label
 * alone on its line becomes a date heading. One whose holiday and date differ stays as it is.
 */
export function withoutDayLabels(text: string): string {
  const { dayLabel, ownDate } = wording();
  return text
    .replace(/[\u2018\u2019]/gu, "'")
    .split(/\r?\n/u)
    .flatMap((line) => {
      const labels = dayLabel.matchAll(line).flatMap((match) => {
        const { first, second, weekday1, numeric1, numeric2, weekday2, named, end } = match.groups!;
        const days = named
          ? !second && isHolidaysOwn(named, first!) && `${weekday2}, ${named}`
          : numeric2
            ? second &&
              [spelledDay(numeric1!, first!), spelledDay(numeric2, second)].every(Boolean) &&
              `${spelledDay(numeric1!, first!)} and ${spelledDay(numeric2, second)}`
            : !second &&
              spelledDay(numeric1!, first!) &&
              `${weekday1}, ${spelledDay(numeric1!, first!)}`;
        return days ? [{ at: match.index, to: match.index + match[0].length, days, end }] : [];
      });
      if (labels.length === 0) return [line];
      const lead = line.slice(0, labels[0]!.at).trim();
      return [
        ...(lead ? [lead] : []),
        ...labels.flatMap(({ to, days }, index) => {
          const rest = line.slice(to, labels[index + 1]?.at).trim();
          if (!rest) return [days];
          return sentencesOf(rest).map((sentence, position) =>
            position > 0 && ownDate.test(sentence) ? sentence : onDay(days, sentence),
          );
        }),
      ];
    })
    .join("\n");
}

/** January's year is easily mistyped as the one just ended, so its weekday is trusted instead. */
function withoutStaleYear(day: string): string {
  const [, weekday, date, year] =
    /^(\p{L}{3})\p{L}*,? (jan\p{L}* \d{1,2})[a-z]*, (\d{4})$/iu.exec(day) ?? [];
  if (!weekday || !date || !year) return day;
  const falls = (inYear: number) =>
    new Date(`${date}, ${inYear} UTC`)
      .toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" })
      .toLowerCase() === weekday.toLowerCase();
  return !falls(Number(year)) && falls(Number(year) + 1)
    ? `${day.slice(0, -4)}${Number(year) + 1}`
    : day;
}

/** Rewrites wording that only sets a day apart from what happens on it. */
export function withPlainDays(text: string, title: string): string {
  const { colonLabel, dayColon, ownDate } = wording();
  let isFixedRouteLoss = false;
  const lines = text.split(/\r?\n/u);
  return lines
    .flatMap((line) => {
      // A calendar marks a fresh entry with a trailing "new".
      const bare = plain(line.replace(/[\u200b\ufeff]/gu, "")).replace(/(?<=\d)new$/u, "");
      if (lines.length > 1 && bare && key(bare) === key(title)) return [];
      if (!bare) return [line];
      const sentences = sentencesOf(bare)
        .map(plainLoss)
        .flatMap((sentence) => {
          const wasFixedRouteLoss = isFixedRouteLoss;
          isFixedRouteLoss = /^there will be no fixed-route service on /iu.test(
            sentence.replace(LEAD_IN, ""),
          );
          // Paratransit is beside the fixed routes that the sentence before it stops.
          if (wasFixedRouteLoss && /^ada paratransit will still operate\.?$/iu.test(sentence))
            return [];
          const label = colonLabel.exec(sentence)?.groups;
          const labelled = label && (label.beside ?? label.after)!;
          if (labelled && isHolidaysOwn(withoutWeekday(labelled), label.holiday!))
            return [onDay(labelled, withoutDeskNote(label.rest!))];
          const { day, rest } = dayColon.exec(sentence)?.groups ?? {};
          if (day && !ownDate.test(rest!)) return [onDay(withoutStaleYear(day), rest!)];
          return [plainSentence(sentence)];
        });
      // Each keeps its own end, as the next one starts on the same line.
      return sentences
        .map((sentence, index) =>
          index < sentences.length - 1 && !/[.!]$/u.test(sentence) ? `${sentence}.` : sentence,
        )
        .join(" ");
    })
    .join("\n");
}

const LEAD_IN =
  /^(?:attention (?:passengers|riders|customers), |please (?:be advised|note|remember) that |(?:just )?a (?:friendly |gentle )?reminder that |please note: |heads up: )/iu;
const withoutDeskNote = (words: string) =>
  words.replace(/(?<=\bno service) \(customer service closed\)(?=[.!]?$)/iu, "");

/** Drops what "all services" are listed to include, as only an exception changes the loss. */
const withoutInclusions = (words: string) =>
  words.replace(
    /(?<all>\ball (?:[\p{L}&'’-]+ ){0,5}services?), (?:(?!\b(?:but|except\w*|excluding|other|not|only|unless|until|after|before|from|on)\b)[^.;:()\d])+, (?=will not (?:be )?(?:operat|run))/iu,
    "$<all> ",
  );

/** Words a service out for the holiday as one that doesn't operate. */
const plainLoss = (sentence: string) =>
  withoutInclusions(sentence)
    .replace(/\bwill not be in service\b/iu, "will not operate")
    .replace(/\bno fixed route(?= (?:(?:bus|transit) )?(?:service|or|and)\b)/iu, "no fixed-route")
    // Another service lost beside the fixed routes takes nothing from their loss.
    .replace(
      /(?<=\bthere (?:will be|is) no fixed-route )(?:(?:bus|transit) )?(?:or|and) (?:(?!(?:on|after|before|until|except)\b)[\p{L}-]+ ){1,3}(?=service\b)/iu,
      "",
    )
    .replace(/ due to the holiday(?=[.!]?$)/iu, "")
    // What a loss of everything includes only repeats it.
    .replace(
      /^no (?<kind>(?:bus |transit )?services?) will be provided(?:,? including (?:(?!\b(?:but|except\w*|excluding|not|only|unless|until|after|before|from)\b)[^.;:])+)?(?=[.!]?$)/iu,
      "There will be no $<kind>",
    );

function plainSentence(sentence: string): string {
  const { shortLoss, dueTo, observedOn, weekdayFirst, officesToo, serviceFrom } = plainWording();
  return (
    sentence
      .replace(/^\*\s*/u, "")
      .replace(LEAD_IN, "")
      .replace(/^there(?= will be )/u, "There")
      .replace(dueTo, "$<day>, ")
      .replace(observedOn, "On $<day>, ")
      .replace(/\bwill be not be\b/iu, "will not be")
      .replace(/\bwill remain closed\b/iu, "will be closed")
      .replace(weekdayFirst, "$<holiday>, $<weekday>, ")
      .replace(officesToo, "$<day>, ")
      .replace(serviceFrom, "Regular service will resume on $<day>")
      // Only a day above 12 shows which number is the month.
      .replace(shortLoss, (whole, ...match) => {
        const { loss, month, date } = match.at(-1) as Record<string, string>;
        return Number(date) > 12 && Number(month) <= 12
          ? `${loss} on ${monthName(Number(month))} ${date}`
          : whole;
      })
  );
}

function compilePlain() {
  const day = String.raw`${MONTH} \d{1,2}(?:st|nd|rd|th)?(?:, \d{4})?`;
  return {
    /** "No service 12/25", which gives the day without a year. */
    shortLoss:
      /^(?<loss>no (?:\p{L}+ ){0,2}service) (?:on )?(?<month>\d{1,2})\/(?<date>\d{1,2})(?=[.!]?$)/iu,
    dueTo: new GatedPattern(
      /^on .* due to /iu,
      String.raw`^(?<day>on (?:${WEEKDAY}, )?${day}),? due to (?:the )?(?:christmas|new year'?s)(?: day)?(?: holidays?)? ?, `,
      "iu",
    ),
    /** A press release's opening, with its place before the holiday and the agency after the date. */
    observedOn: new GatedPattern(
      /\bin observance of .* on /iu,
      String.raw`^(?:\p{L}[\p{L}. ]{1,30}, ?\p{L}[\p{L}. ]{1,14},? ?[-\u2013\u2014]{1,2} ?)?in observance of (?:the )?${HOLIDAY}(?: holiday)? on (?<day>(?:${WEEKDAY}, )?${MONTH} \d{1,2}(?:, \d{4})?), (?:the (?:[\p{L}&'\u2019-]+ ){1,4}(?:transit|transportation)(?: (?:authority|district|agency|system))? announces that )?`,
      "iu",
    ),
    weekdayFirst: new GatedPattern(
      /, \d{1,2}\/\d/u,
      String.raw`(?<weekday>\b${WEEKDAY}), (?<holiday>${FIXED_HOLIDAY}), (?=\d{1,2}/\d{1,2}/\d{2})`,
      "iu",
    ),
    officesToo: new GatedPattern(
      / offices are closed and /iu,
      String.raw`^(?<day>on (?:${WEEKDAY}, )?${day}), offices are closed and (?=buses will not run\b)`,
      "iu",
    ),
    serviceFrom: new GatedPattern(
      /^regular service from /iu,
      String.raw`^regular service from (?<day>${day}) on(?=[.!]?$)`,
      "iu",
    ),
  };
}
let compiledPlain: ReturnType<typeof compilePlain> | undefined;
const plainWording = () => (compiledPlain ??= compilePlain());

/** Gives each bulleted day without service its own sentence. */
export function withoutBulletedLosses(text: string): string {
  const { bulletedLoss, bulletedDay } = wording();
  return text.replace(bulletedLoss, (...match) => {
    const { loss, days } = match.at(-1) as { loss: string; days: string };
    const [whole, at] = [match[0], match.at(-3) as number];
    // Wording joined to the last day may bound it.
    if (
      !/^(?:$|[\r\n]|(?!(?:After|Before|Except|From|If|Only|Unless|Until)\b)\p{Lu})/u.test(
        text.slice(at + whole.length),
      )
    )
      return whole;
    const sentences = [...days.matchAll(bulletedDay)].map(
      ({ groups }) => `${loss} on ${groups!.holiday ? `${groups!.holiday}, ` : ""}${groups!.date}.`,
    );
    return `\n${sentences.join("\n")}\n`;
  });
}

/**
 * Gives each day listed under "No service - all routes" its own sentence. A line right under them
 * that names another day may be one more of them, so the list then stays as it is.
 */
export function withoutHeadedDays(text: string): string {
  if (!/\bservice ?[:\u2013\u2014-] ?(?:on )?all routes\b/iu.test(text)) return text;
  const { allRoutesLoss, headedDay, ownDate } = wording();
  const lines = text.split(/\r?\n/u).filter((line) => line.trim());
  const at = lines.findIndex((line) => allRoutesLoss.test(plain(line)));
  const loss = allRoutesLoss.exec(plain(lines[at] ?? ""))?.groups?.loss;
  if (!loss) return text;
  const withoutStops = (line = "") => plain(line).replace(/(?<=\p{L})\.(?= )/gu, "");
  const days: string[] = [];
  for (const line of lines.slice(at + 1)) {
    const { date, holiday, beside } = headedDay.exec(withoutStops(line))?.groups ?? {};
    if (!date) break;
    const name = holiday ?? beside;
    days.push(`${loss.toLowerCase().replace("n", "N")} on ${name ? `${name}, ` : ""}${date}.`);
  }
  const rest = lines.slice(at + 1 + days.length);
  if (days.length === 0 || ownDate.test(withoutStops(rest[0]))) return text;
  return [...lines.slice(0, at), ...days, ...rest].join("\n");
}

/** Gives each day of "No service on Dec. 25 & 26, 2026, and on Jan. 1, 2027" its own sentence. */
export function splitListedLoss(sentence: string): readonly string[] {
  const { listedLoss, listedPart } = wording();
  const { loss, days, end } = listedLoss.exec(sentence)?.groups ?? {};
  if (!days) return [sentence];
  const listed: { month: string; date: string; year?: string }[] = [];
  let undatedFrom = 0;
  for (const { groups } of days.matchAll(listedPart)) {
    const { month, date, year } = groups!;
    if (date) listed.push({ month: month ?? listed.at(-1)!.month, date });
    // A year covers each day before it that has none, less one for those before New Year.
    else {
      const monthAt = (one: { month: string }) =>
        MONTHS.indexOf(one.month.slice(0, 3).toLowerCase());
      const last = monthAt(listed.at(-1)!);
      for (; undatedFrom < listed.length; undatedFrom++) {
        const one = listed[undatedFrom]!;
        one.year = monthAt(one) > last ? String(Number(year) - 1) : year;
      }
    }
  }
  // Two whole dates read as they stand.
  if (listed.length === 2 && days.match(new RegExp(MONTH, "giu"))!.length === 2) return [sentence];
  return listed.map(
    ({ month, date, year }) => `${loss} on ${month} ${date}${year ? `, ${year}` : ""}${end || "."}`,
  );
}

/** Reads a year's list of closed days, whose rows give each one a numeric date. */
export function closingCalendar(title: string, text: string): string | undefined {
  const { closingCalendar: heading, closingRow } = wording();
  const lines = text
    .split(/\r?\n/u)
    .map(plain)
    .filter((line) => line && !/^\[[^\]]*\]\([^)]*\)$/u.test(line));
  if (key(lines[0]) === key(title)) lines.shift();
  if (/^no service holidays$/iu.test(plain(title))) return closedDaysTable(lines);
  const alone = closedRows([plain(title), ...lines]);
  if (alone) return alone;
  const about = heading.exec(plain(title))?.groups?.about;
  if (
    about === undefined ||
    /\b(?:routes?|lines?|stations?|stops?|offices?|except)\b/iu.test(about)
  )
    return undefined;
  const rows = lines.map((line) => closingRow.exec(line)?.groups);
  if (rows.length === 0 || rows.includes(undefined)) return undefined;
  const days = rows.flatMap((row) => [row!.first!, ...(row!.second ? [row!.second] : [])]);
  const dates = days.map((day) => day.split("/").map(Number) as [number, number, number]);
  // A number above 12 shows that the month comes first.
  if (dates.some(([month]) => month > 12) || !dates.some(([, date]) => date > 12)) return undefined;
  return dates
    .map(
      ([month, date, year]) =>
        `No service on ${monthName(month)} ${date}, ${year < 100 ? 2000 + year : year}.`,
    )
    .join("\n");
}

/** The holidays a year's list names, by how each finds its date. */
const LISTED_HOLIDAYS: readonly (readonly [
  name: RegExp,
  date: (year: number, country: string | undefined) => number | undefined,
])[] = [
  [/^new year(?:'?s(?: day)?| day)$/iu, (year) => Date.UTC(year, 0, 1)],
  [/^(?:martin luther king|mlk)(?: jr)? day$/iu, (year) => nthWeekday(year, 0, 1, 3)],
  [/^president(?:s'?|'s) day$/iu, (year) => nthWeekday(year, 1, 1, 3)],
  [/^good friday$/iu, (year) => easter(year) - 2 * DAY],
  [/^easter day$/iu, easter],
  // The last Monday of May is the one after the 24th.
  [/^memorial day$/iu, (year) => weekdayFrom(year, 4, 25, 1)],
  [/^juneteenth$/iu, (year) => Date.UTC(year, 5, 19)],
  [/^canada day$/iu, (year) => Date.UTC(year, 6, 1)],
  [/^(?:independence day|july 4th|(?:4th|fourth) of july)$/iu, (year) => Date.UTC(year, 6, 4)],
  [/^labou?r day$/iu, (year) => nthWeekday(year, 8, 1, 1)],
  [
    /^(?:columbus(?: day)?|indigenous people'?s'? day|columbus(?: day)? (?:and|&) indigenous people'?s'? day)$/iu,
    (year, country) => (country === "us" ? nthWeekday(year, 9, 1, 2) : undefined),
  ],
  [/^veteran(?:s'?|'s) day$/iu, (year) => Date.UTC(year, 10, 11)],
  [
    /^thanksgiving(?: day)?$/iu,
    (year, country) =>
      country === "us"
        ? nthWeekday(year, 10, 4, 4)
        : country === "ca"
          ? nthWeekday(year, 9, 1, 2)
          : undefined,
  ],
  [
    /^(?:(?:the )?day after thanksgiving(?: day)?|thanksgiving friday)$/iu,
    (year, country) => (country === "us" ? nthWeekday(year, 10, 4, 4) + DAY : undefined),
  ],
  [/^christmas eve$/iu, (year) => Date.UTC(year, 11, 24)],
  [/^christmas(?: day)?$/iu, (year) => Date.UTC(year, 11, 25)],
  [/^boxing day$/iu, (year) => Date.UTC(year, 11, 26)],
  [/^new year'?s eve$/iu, (year) => Date.UTC(year, 11, 31)],
];

/** Easter Sunday, by the anonymous Gregorian algorithm. */
function easter(year: number): number {
  const century = Math.floor(year / 100);
  const golden = year % 19;
  const correction = Math.floor((century - Math.floor((century + 8) / 25) + 1) / 3);
  const epact = (19 * golden + century - Math.floor(century / 4) - correction + 15) % 30;
  const [centuryRest, yearOfCentury] = [century % 4, year % 100];
  const toSunday =
    (32 + 2 * centuryRest + 2 * Math.floor(yearOfCentury / 4) - epact - (yearOfCentury % 4)) % 7;
  const shift = Math.floor((golden + 11 * epact + 22 * toSunday) / 451);
  const days = epact + toSunday - 7 * shift + 114;
  return Date.UTC(year, Math.floor(days / 31) - 1, (days % 31) + 1);
}

/** The first such weekday on or after a date. */
function weekdayFrom(year: number, month: number, date: number, weekday: number): number {
  const from = new Date(Date.UTC(year, month, date));
  return Date.UTC(year, month, date + ((weekday - from.getUTCDay() + 7) % 7));
}
const nthWeekday = (year: number, month: number, weekday: number, nth: number) =>
  weekdayFrom(year, month, 1 + (nth - 1) * 7, weekday);

/** The holiday's dates around `now`, the nearest first, or none for one that isn't known. */
function holidayDates(name: string, now: number, country: string | undefined): readonly number[] {
  const dateIn = LISTED_HOLIDAYS.find(([pattern]) => pattern.test(name))?.[1];
  const year = new Date(now).getUTCFullYear();
  return [year - 1, year, year + 1]
    .flatMap((candidate) => dateIn?.(candidate, country) ?? [])
    .sort((a, b) => Math.abs(a - now) - Math.abs(b - now));
}
const written = (day: number) =>
  new Date(day).toLocaleDateString("en-US", { dateStyle: "long", timeZone: "UTC" });

/** The holiday's date nearest to `now`, written out, or undefined for one that isn't known. */
function nearestHoliday(name: string, now: number, country: string | undefined) {
  const [nearest] = holidayDates(name, now, country);
  return nearest === undefined ? undefined : written(nearest);
}

/**
 * Dates the holidays that a sentence only names, as in "No service on Thanksgiving Day", where the
 * reader itself knows only the eves and days of Christmas and New Year. Like those, each is the
 * first soon after the notice was published or updated. One further off is the nearest, so the
 * sentence never counts as a loss in force. A sentence with any date of its own is left alone.
 */
export function withListedHolidays(
  text: string,
  { since, updated }: Publication,
  country: string | undefined,
): string {
  const { namedHoliday, anyDate } = namedHolidayWording();
  if (!namedHoliday.test(plain(text))) return text;
  return text
    .split(/\r?\n/u)
    .map((line) => {
      if (!namedHoliday.test(plain(line))) return line;
      return sentencesOf(line)
        .map((sentence) =>
          anyDate.test(sentence)
            ? sentence
            : sentence.replace(new RegExp(namedHoliday, "giu"), (name) => {
                const soon = [since, updated].flatMap((from) =>
                  holidayDates(name, from, country).filter(
                    (day) => day >= from && day - from <= NEAR,
                  ),
                );
                const day = soon[0] ?? holidayDates(name, updated, country)[0];
                return day === undefined ? name : written(day);
              }),
        )
        .join(" ");
    })
    .join("\n");
}
function compileNamedHoliday() {
  const name = String.raw`(?:thanksgiving(?: day)?|memorial day|labou?r day|(?:martin luther king|mlk)(?: jr)? day|presidents'? day|president's day|juneteenth|veterans'? day|veteran's day|independence day|(?:4th|fourth) of july|good friday|canada day|boxing day)`;
  return {
    namedHoliday: new RegExp(
      String.raw`(?<=\bon (?:the )?|\bon (?:(?:the )?(?:${name}|${HOLIDAY})(?:,? (?:and|or|&) |, )(?:on )?){1,5})${name}(?=[.,!]|$| (?:and|or|&) )`,
      "iu",
    ),
    anyDate: new RegExp(String.raw`(?<!\bgood )\b(?:${WEEKDAY}|${MONTH}\.? \d|\d{1,2}/\d)`, "iu"),
  };
}
let compiledNamedHoliday: ReturnType<typeof compileNamedHoliday> | undefined;
const namedHolidayWording = () => (compiledNamedHoliday ??= compileNamedHoliday());

/**
 * Reads a year's holidays without service, such as "Fictional Transit does not operate on
 * Memorial Day, Labor Day or Christmas." It gives no dates, so each holiday closes its day nearest
 * to `now`. A list with a holiday that isn't known stays unread, as does one without a holiday
 * that moves, which may be about one season.
 */
export function standingList(sentence: string, now: number, country: string | undefined) {
  const { subject, list } = wording().standingList.exec(bareOf(sentence))?.groups ?? {};
  if (!subject || !list) return undefined;
  const listed = list
    .replace(/\bchristmas day (?:and|&) eve\b/iu, "Christmas Day, Christmas Eve")
    .split(/,? (?:and|or|&) |, /iu);
  // A day that only ends early isn't closed.
  const early = / - service will end (?:\d{1,2} (?:hours?|minutes) )?early$/iu;
  const names = listed.filter((name) => !early.test(name));
  if (
    listed.some(
      (name) => early.test(name) && !nearestHoliday(name.replace(early, ""), now, country),
    )
  )
    return undefined;
  const days = names.map((name) => nearestHoliday(name, now, country));
  const isYearly = names.some((name) => /^(?:memorial|labou?r|thanksgiving)/iu.test(name));
  return days.length < 3 || !isYearly || days.includes(undefined)
    ? undefined
    : { subject, sentences: days.map((day) => `No service on ${day}.`) };
}

/**
 * True on a weekday when the text says that a holiday on the weekend may be observed, without
 * saying whether service runs then.
 */
export function mayBeObserved(text: string, holidays: Iterable<number>, today: number): boolean {
  const { observedOn } = wording();
  const weekends = new Set([...text.matchAll(observedOn)].map((match) => match[1]!.toLowerCase()));
  return [...holidays].some((holiday) => {
    const weekday = new Date(holiday).getUTCDay();
    return weekday === 0
      ? weekends.has("sunday") && today === holiday + DAY
      : weekday === 6 &&
          weekends.has("saturday") &&
          (today === holiday - DAY || today === holiday + 2 * DAY);
  });
}

/**
 * Reads a list of closed holidays under a line such as "FT will be closed the following dates:".
 * A row may also say that service ends early, which closes no whole day. Any other row, or a
 * holiday named twice, leaves the list unread.
 */
export function closedHolidays(text: string, now: number, country: string | undefined) {
  const { closedDates, closedHoliday, earlyHoliday } = wording();
  const [heading = "", ...rows] = text
    .split(/\r?\n/u)
    .map(plain)
    .filter((line) => line && !/^\[[^\]]*\]\([^)]*\)$/u.test(line) && !isBesideService(line));
  const subject = closedDates.exec(heading)?.groups?.subject;
  const listed = rows.map((row) => {
    const closed = closedHoliday.exec(row)?.groups?.holiday;
    const holiday = closed ?? earlyHoliday.exec(row)?.groups?.holiday;
    // One operator's banner misspells it.
    const name = holiday?.replace(/^chistmas\b/iu, "Christmas");
    return { day: name && nearestHoliday(name, now, country), isClosed: closed !== undefined };
  });
  const days = listed.map(({ day }) => day);
  if (!subject || days.includes(undefined) || new Set(days).size !== days.length) return undefined;
  const closed = listed.filter(({ isClosed }) => isClosed);
  return closed.length === 0
    ? undefined
    : { subject, sentences: closed.map(({ day }) => `No service on ${day}.`) };
}

/**
 * Reads the holidays listed, without dates, under a line such as "Service is not provided on the
 * following holidays:". The line may be the notice's title. Any line that isn't a known holiday or
 * a standing remark leaves the whole list unread.
 */
export function listedHolidays(
  title: string,
  text: string,
  now: number,
  country: string | undefined,
  label?: string,
) {
  const { holidayHeading, whenBracket, usualHours, listNote, contactNote, changeNote } =
    listWording();
  const body = text
    .split(/\r?\n/u)
    .map((line) => plain(line).replace(LEAD_IN, ""))
    .filter((line) => line && !/^(?:\[[^\]]*\]\([^)]*\)|print page)$/iu.test(line));
  // The agency's own heading, which may say what stops in words of its own.
  const isDeclared = (line: string) =>
    label !== undefined && key(line.replace(/ ?:$/u, "")) === key(label);
  const isHeading = (line: string) => isDeclared(line) || holidayHeading.test(line);
  const lines =
    isHeading(plain(title)) && key(body[0]) !== key(title) ? [plain(title), ...body] : body;
  const at = lines.findIndex(isHeading);
  const isUsual = (sentence: string) => usualHours.test(bareOf(sentence));
  if (at < 0 || !lines.slice(0, at).every((line) => sentencesOf(line).every(isUsual)))
    return undefined;
  const rest = lines.slice(at + 1);
  const isNote = (sentence: string) => {
    const year = changeNote.exec(bareOf(sentence))?.groups?.year;
    // A change still to come may be to this list.
    return year
      ? Number(year) < new Date(now).getUTCFullYear()
      : listNote.test(bareOf(sentence)) || isBesideService(sentence);
  };
  // The full stop of "Ext." would end a sentence, so a contact line is read whole.
  const isNoteLine = (line: string) => contactNote.test(line) || sentencesOf(line).every(isNote);
  const end = rest.findIndex(isNoteLine);
  const rows = end < 0 ? rest : rest.slice(0, end);
  const notes = end < 0 ? [] : rest.slice(end);
  const days = rows.map((row) => {
    // "Memorial Day (Last Monday in May)" says when the holiday is, which must be its own month.
    const { name = row, month, fixedMonth } = whenBracket.exec(row)?.groups ?? {};
    const stated = month ?? fixedMonth;
    const day = nearestHoliday(name, now, country);
    return !stated || key(day).startsWith(stated.slice(0, 3).toLowerCase()) ? day : undefined;
  });
  if (
    days.length < 3 ||
    days.includes(undefined) ||
    new Set(days).size !== days.length ||
    !notes.every(isNoteLine)
  )
    return undefined;
  if (isDeclared(lines[at]!)) {
    return { subject: "services", sentences: days.map((day) => `No service on ${day}.`) };
  }
  const { subject, what, operator, buses, lost } = holidayHeading.exec(lines[at]!)!.groups!;
  return {
    // Told apart, so an agency that also runs trains isn't closed by its buses.
    subject:
      (operator && `${operator}${buses ? " buses" : ""}`) ??
      `${subject ?? ""} ${/^bus/iu.test(what ?? lost!) ? "buses" : "services"}`.trim(),
    sentences: days.map((day) => `No service on ${day}.`),
  };
}

/**
 * Reads a standing table headed "Holiday | Demand Response | Fixed Route", of which only the
 * fixed-route column is about the buses. An unknown holiday, value or line leaves it all unread.
 */
export function fixedRouteTable(
  title: string,
  text: string,
  now: number,
  country: string | undefined,
) {
  if (!/^holiday demand response fixed route$/iu.test(plain(title))) return undefined;
  const rows = text
    .split(/\r?\n/u)
    .map(plain)
    .filter((line) => line && !/^\[[^\]]*\]\([^)]*\)$/u.test(line))
    .map((line) => {
      const { holiday, service } =
        /^(?<holiday>.+?) (?:open|closed) (?<service>full service|reduced service|closed)$/iu.exec(
          line,
        )?.groups ?? {};
      const date = holiday && nearestHoliday(holiday, now, country);
      return date ? { date, service: service!.toLowerCase() } : undefined;
    });
  const daysOf = (service: string) =>
    rows.flatMap((row) => (row!.service === service ? [Date.parse(`${row!.date} UTC`)] : []));
  // A holiday listed twice may state two different services.
  return rows.length === 0 ||
    new Set(rows.map((row) => row?.date)).size !== rows.length ||
    rows.includes(undefined)
    ? undefined
    : { closed: daysOf("closed"), reduced: daysOf("reduced service") };
}

function compileLists() {
  return {
    exceptedHeading: new GatedPattern(
      / except (?:on )?the following holidays/iu,
      String.raw`^(?<subject>.{1,60}?) runs regular (?:hours|service) ${WEEKDAY} (?:through|to) ${WEEKDAY},? except (?:on )?the following holidays[.:]?$`,
      "iu",
    ),
    exceptedRow: new RegExp(
      String.raw`^(?<holiday>[^|]+?) ?\| ?(?<date>${MONTH} \d{1,2}, \d{4})$`,
      "iu",
    ),
    holidayHeading:
      /^(?:(?<subject>.{1,60}?) )??(?<what>(?:(?:bus|transit) )?services?) (?:(?:is|are|will be) not (?:provided|available|offered)|will not be (?:provided|available|offered)|(?:(?:is|are|will be) )?closed?)(?: on)?(?: the day of)? (?:the following|these) holidays:$|^(?<operator>.{1,60}?)(?<buses> public transit buses)? (?:does|do|will) not (?:operate|run) on(?: (?:the following|these)(?: federal)? holidays)? ?[-\u2013\u2014:]$|^no (?<lost>(?:(?:bus|transit) )?service) [-\u2013\u2014] customer service cent(?:er|re) closed$/iu,
    whenBracket: new RegExp(
      String.raw`^(?<name>[^()]+?) \((?:(?:last|\d(?:st|nd|rd|th)) ${WEEKDAY} (?:in|of) (?<month>${MONTH})|(?<fixedMonth>${MONTH}) \d{1,2}(?:st|nd|rd|th)?)\)$`,
      "iu",
    ),
    /** An opening remark on the days service usually runs, which holidays are the exceptions to. */
    usualHours: new GatedPattern(
      / runs |^please refer to /iu,
      String.raw`^(?:[\p{L}&' -]{1,60} runs ${WEEKDAY} (?:through|to) ${WEEKDAY}(?: with modified weekend service)?|please refer to the maps and schedules page for the exact hours of service on each route)$`,
      "iu",
    ),
    listNote:
      /^(?:in the event that any of the previous holidays fall on saturday or sunday, [\p{L}&' -]{1,60} administrati(?:on|ve) offices? will close in observ(?:ation|ance) of the holiday on a weekday|each closure date is detailed below|find more details below)$/iu,
    contactNote:
      /^for (?:further|more) information (?:on|about) holiday schedules?, please contact [\p{L}' ]{1,60} at [\d()+ .-]+(?:ext\.? ?\d+)?\.?$/iu,
    changeNote: /^service holidays and holiday closures will be changing in (?<year>\d{4})$/iu,
  };
}
let compiledLists: ReturnType<typeof compileLists> | undefined;
const listWording = () => (compiledLists ??= compileLists());

/**
 * Reads the dated rows under a line such as "FT runs regular hours Monday through Friday, except
 * on the following holidays." Each row is "Holiday | date". One that reads otherwise leaves the
 * whole table unread.
 */
export function exceptedHolidays(text: string) {
  const { exceptedHeading, exceptedRow } = listWording();
  const lines = text.split(/\r?\n/u).map(plain).filter(Boolean);
  const at = lines.findIndex((line) => exceptedHeading.test(line));
  if (at < 0) return undefined;
  const rest = lines.slice(at + 1);
  const end = rest.findIndex((line) => !line.includes("|"));
  const rows = (end < 0 ? rest : rest.slice(0, end)).map((row) => exceptedRow.exec(row)?.groups);
  return rows.every((row) => row && LISTED_HOLIDAYS.some(([name]) => name.test(row.holiday!)))
    ? {
        subject: exceptedHeading.exec(lines[at]!)!.groups!.subject!,
        rows: rows.map((row) => ({ holiday: row!.holiday!, date: row!.date! })),
      }
    : undefined;
}

/** Holidays on which every route but the ones named stops. */
export function lossExcept(sentence: string) {
  const { days, kept } =
    wording().lossExcept.exec(bareOf(sentence).replace(/^(?:br )+/iu, ""))?.groups ?? {};
  if (!days || !kept) return undefined;
  const dated = [...days.matchAll(wording().exceptDay)].map(({ groups }) => groups!);
  return dated.every(({ holiday, date }) => isHolidaysOwn(date!, holiday!))
    ? {
        days: dated.map(({ weekday, date }) => `${weekday}, ${date}`),
        kept: kept.split(/,? (?:and|&) |, /iu),
      }
    : undefined;
}

function compileDayList() {
  const holiday = HOLIDAY;
  // A day may give its own holiday before or after its date, and share the month before it.
  const day = (group: (name: string, words: string) => string) =>
    String.raw`(?:${group("before", holiday)}(?:,? | ?\())?(?:${group("weekday", WEEKDAY)},? )?(?:${group("month", MONTH)} ${group("date", String.raw`\d{1,2}`)}(?:st|nd|rd|th)?(?:,? ${group("year", String.raw`\d{4}`)})?|${group("numeric", String.raw`\d{1,2}/\d{1,2}(?:/(?:\d{4}|\d{2}))?`)}|${group("short", String.raw`\d{1,2}`)}(?:st|nd|rd|th)?(?:, ${group("shortYear", String.raw`\d{4}`)})?)(?![\d/])\)?(?: ?\(${group("inBrackets", holiday)}\)|, ${group("after", holiday)})?`;
  const range = String.raw`(?: ?[-\u2013\u2014] ?|,? (?:through|thru|to|until|till) )`;
  const joins = String.raw`(?:${range}|,? (?:and|&) (?:on )?|, )`;
  const plainDay = day((_, words) => words);
  const dayList = String.raw`${plainDay}(?:${joins}${plainDay}){0,7}`;
  const noService = String.raw`(?:there (?:will be|is|are) )?no (?:[\p{L}&'-]+,? ){0,6}services?`;
  return {
    /** Days before a colon, which head the loss after it. A title must confirm numeric ones. */
    heading: new GatedPattern(
      /: (?:there|no) /iu,
      String.raw`^(?!\d{1,2}/)(?<days>${dayList}): (?<loss>${noService})(?=[.!]?$)`,
      "iu",
    ),
    /** A range before its loss, as in "From December 25 to December 27, we will be closed". */
    leading: new GatedPattern(
      /^from .*, /iu,
      String.raw`^from (?<days>${plainDay}${range}${plainDay}),? (?<loss>(?:there|no|we|our|the|all) [^.;:()\d]+)(?=[.!]?$)`,
      "iu",
    ),
    list: new GatedPattern(
      /(?:\bservices?|\bclosed|\boperat(?:e|ing)|\brun(?:ning)?)\b.*\d/iu,
      String.raw`^(?:as a reminder, |in observance of (?:the )?(?:${holiday}|holidays?)(?: holiday)?, )?(?<loss>${noService}|[^.;:()\d]{1,80}? (?:closed|will not (?:be )?(?:operate|run|operating|running)))(?: \(no (?<services>[^()]{1,100}) services?\))?(?: on|:| ?[-\u2013\u2014])?(?: (?<weekly>${WEEKDAY})s (?:and|or))?(?<from> from)? (?<days>${dayList})(?:,? (?:per the holiday schedule|(?:for|in observance of) (?:the holidays?|${holiday}(?: holiday)?)))?[.!]?$`,
      "iu",
    ),
    day: new RegExp(`(?<join>${joins})?${day((name, words) => `(?<${name}>${words})`)}`, "giu"),
    isRange: new RegExp(`^${range}$`, "iu"),
    /** Named with the brackets of a closure, these leave no other service running. */
    everyRoute: /(?:^|, | or )(?:fixed-route|bus|transit)(?=,| or |$)/iu,
  };
}
let compiledDayList: ReturnType<typeof compileDayList> | undefined;

/** Longer ranges are more often a season than a closure. */
const MAX_CLOSED_RANGE = 16;

/**
 * Gives each day of a stated loss its own sentence, however the days are written: with numbers or
 * names, beside their holidays, or as a range. A day that contradicts its holiday, or numbers that
 * don't show which is the month, leave the sentence as it is.
 */
export function splitClosedDays(sentence: string, now: number): readonly string[] {
  const { heading, leading, list, day, isRange, everyRoute } = (compiledDayList ??=
    compileDayList());
  const { loss, services, days, weekly, from } =
    list.exec(
      sentence.replace(heading, "$<loss> on $<days>").replace(leading, "$<loss> from $<days>"),
    )?.groups ?? {};
  // A bracket that names only a side service may be all that closes.
  if (!loss || !days || (services && !everyRoute.test(services))) return [sentence];
  const listed = [...days.matchAll(day)].map(({ groups }) => groups as Groups);
  const numeric = listed.flatMap(({ numeric: date }) => date ?? []);
  const isMonthFirst = listed.some(({ numeric: date, weekday }) => {
    const [month, dayOfMonth, year] = date?.split("/").map(Number) ?? [];
    if (!month || !dayOfMonth) return false;
    return (
      dayOfMonth > 12 ||
      month === dayOfMonth ||
      (!!weekday &&
        !!year &&
        isOn(weekday, year, month, dayOfMonth) &&
        !isOn(weekday, year, dayOfMonth, month))
    );
  });
  if (numeric.length > 0 && !isMonthFirst) return [sentence];
  const read: { month: number; date: number; year?: number; weekday?: string }[] = [];
  for (const groups of listed) {
    const [month, date, year] = groups.numeric
      ? groups.numeric.split("/").map(Number)
      : [
          groups.month
            ? MONTHS.indexOf(groups.month.slice(0, 3).toLowerCase()) + 1
            : read.at(-1)?.month,
          Number(groups.date ?? groups.short),
          Number(groups.year ?? groups.shortYear) || undefined,
        ];
    if (!month || !date || month > 12) return [sentence];
    const named = `${monthName(month)} ${date}`;
    const holidays = [groups.before, groups.inBrackets, groups.after];
    if (!holidays.every((name) => !name || isHolidaysOwn(named, name))) return [sentence];
    const next = {
      month,
      date,
      year: year && year < 100 ? 2000 + year : year,
      weekday: groups.weekday,
    };
    if (groups.join && isRange.test(groups.join)) {
      const span = daysBetween(read.at(-1)!, next);
      if (!span) return [sentence];
      read.push(...span);
    }
    // A year after days that share its month covers them too.
    if (groups.shortYear)
      for (const before of read) if (before.month === month) before.year ??= next.year;
    read.push(next);
  }
  const ranges = listed.filter(({ join }) => join && isRange.test(join)).length;
  // "From" one day alone gives no end.
  if ((from || weekly) && (ranges !== 1 || listed.length !== 2)) return [sentence];
  if (weekly) {
    // A weekday beside a break stays closed on each side of it. Later ones are left unsaid.
    const [first, last] = [read[0]!, read.at(-1)!];
    const year = new Date(now).getUTCFullYear();
    const start = [year - 1, year, year + 1]
      .map((candidate) => Date.UTC(first.year ?? candidate, first.month - 1, first.date))
      .reduce((a, b) => (Math.abs(b - now) < Math.abs(a - now) ? b : a));
    const end = start + (read.length - 1) * DAY;
    const isStated = last.date === new Date(end).getUTCDate();
    if (!isStated) return [sentence];
    const weekday = WEEKDAYS.findIndex((name) => weekly.toLowerCase().startsWith(name));
    const on = (at: number) => {
      const day = new Date(at);
      return {
        month: day.getUTCMonth() + 1,
        date: day.getUTCDate(),
        year: day.getUTCFullYear(),
        weekday: undefined,
      };
    };
    const before = ((new Date(start).getUTCDay() - weekday + 6) % 7) + 1;
    const after = ((weekday - new Date(end).getUTCDay() + 6) % 7) + 1;
    read.unshift(on(start - before * DAY));
    read.push(on(end + after * DAY));
  }
  return read.map(
    ({ month, date, year, weekday }) =>
      `${loss[0]!.toUpperCase()}${loss.slice(1)} on ${weekday ? `${weekday}, ` : ""}${monthName(month)} ${date}${year ? `, ${year}` : ""}.`,
  );
}

/** The days between two others, undefined when they are out of order or too far apart. */
function daysBetween(
  first: { month: number; date: number; year?: number },
  last: { month: number; date: number; year?: number },
) {
  const lastYear = last.year ?? (first.year && first.year + Number(first.month > last.month));
  const firstYear = first.year ?? (lastYear && lastYear - Number(first.month > last.month));
  const end = Date.UTC(lastYear ?? 2002, last.month - 1, last.date);
  const start = Date.UTC(
    firstYear ?? 2002 - Number(first.month > last.month),
    first.month - 1,
    first.date,
  );
  const count = (end - start) / DAY;
  if (count < 1 || count >= MAX_CLOSED_RANGE) return undefined;
  return Array.from({ length: count - 1 }, (_, index) => {
    const at = new Date(start + (index + 1) * DAY);
    return {
      month: at.getUTCMonth() + 1,
      date: at.getUTCDate(),
      year: lastYear && at.getUTCFullYear(),
      weekday: undefined,
    };
  });
}

const isOn = (weekday: string, year: number, month: number, date: number): boolean =>
  fallsOn(weekday, `${monthName(month)} ${date}, ${year < 100 ? 2000 + year : year}`);

/** Leaves out pictographs, which operators put before a day or a loss. */
export const withoutEmoji = (text: string): string =>
  text.replace(/(?:\p{Extended_Pictographic}|\u200d|\ufe0f)+[ \t]*/gu, "");

const SPANISH_MONTHS = [
  "ene",
  "feb",
  "mar",
  "abr",
  "may",
  "jun",
  "jul",
  "ago",
  "sep",
  "oct",
  "nov",
  "dic",
];

/**
 * Leaves out the Spanish copy that a notice says stands below its English, under a dashed line.
 * One that names other days may say more, so it stays.
 */
export function withoutSpanishCopy(text: string): string {
  const parts = text.split(/^[ \t]*-{5,}[ \t]*$/mu);
  const [english, spanish] = parts;
  if (parts.length !== 2 || !/^\[en español abajo\]/iu.test(english!.trim())) return text;
  const spanishDays = [...spanish!.matchAll(/(\d{1,2}) de (\p{L}{3})/giu)].map(([, date, month]) =>
    monthDay(SPANISH_MONTHS.indexOf(month!.toLowerCase()) + 1, Number(date)),
  );
  const englishDays = [
    ...english!.matchAll(new RegExp(String.raw`\b(${MONTH})\.? (\d{1,2})`, "giu")),
  ].map(([, month, date]) =>
    monthDay(MONTHS.indexOf(month!.slice(0, 3).toLowerCase()) + 1, Number(date)),
  );
  const isSame = (days: readonly string[], others: readonly string[]) =>
    days.length > 0 && days.every((one) => others.includes(one));
  return isSame(spanishDays, englishDays) && isSame(englishDays, spanishDays)
    ? english!.replace(/^\s*\[[^\]]*\]\s*/u, "")
    : text;
}

const SPANISH_HOLIDAYS: readonly (readonly [name: RegExp, day: string])[] = [
  [/\bnavidad\b/u, "12-25"],
  [/\bano nuevo\b/u, "01-01"],
];
const spanishHolidays = (text: string) =>
  SPANISH_HOLIDAYS.flatMap(([name, day]) => (name.test(text) ? [day] : []));
const isSameDays = (days: readonly string[], others: readonly string[]) =>
  days.length > 0 && days.length === others.length && days.every((one) => others.includes(one));

/**
 * Reads "In observance of the Christmas and New Year's Day holidays, there will be no service on
 * Thursday, December 25, 2026 and Friday, January 1, 2027." by its dates alone. The holidays it
 * names confirm them, so a mistyped weekday costs no closed day. A Spanish copy of the same days
 * is left out.
 */
export function withObservedDays(text: string): string {
  if (!/^\s*in observance of /imu.test(text)) return text;
  const { observedLoss, observedDay, spanishLoss, spanishDate } = observedWording();
  const sentences = text.split(/(?<=\.)\s+|[\r\n]+/u).filter((sentence) => sentence.trim());
  const read = sentences.map((sentence) => {
    const { holidays, loss, days } = observedLoss.exec(bareOf(sentence))?.groups ?? {};
    if (!holidays || !loss || !days) return undefined;
    const named = holidays.split(/,? (?:and|&) |, /iu).map((name) => holidayDate(name) ?? "");
    const dates = [...days.matchAll(observedDay)].map(({ groups }) => groups!);
    const stated = dates.map(({ month, date }) =>
      monthDay(MONTHS.indexOf(month!.slice(0, 3).toLowerCase()) + 1, Number(date)),
    );
    if (!isSameDays(named, stated)) return undefined;
    const written = dates.map(
      ({ month, date, year }) => `${month} ${date}${year ? `, ${year}` : ""}`,
    );
    return {
      sentence: `${loss[0]!.toUpperCase()}${loss.slice(1)} ${written.join(" and ")}.`,
      days: stated,
    };
  });
  const closed = read.flatMap((one) => one?.days ?? []);
  if (closed.length === 0) return text;
  return sentences
    .flatMap((sentence, index) => {
      if (read[index]) return [read[index].sentence];
      const spanish = bareOf(sentence).normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
      const { days } = spanishLoss.exec(spanish)?.groups ?? {};
      const dates = [...(days ?? "").matchAll(spanishDate)].map(({ groups }) =>
        monthDay(SPANISH_MONTHS.indexOf(groups!.month!.slice(0, 3)) + 1, Number(groups!.date)),
      );
      return isSameDays(dates, closed) && isSameDays(spanishHolidays(spanish), closed)
        ? []
        : [sentence];
    })
    .join("\n");
}

/** Leaves out the Spanish half of a title such as "No service Christmas Day/ No hay servicio el Dia de Navidad". */
export function withoutSpanishTitle(title: string): string {
  const [, english, spanish] =
    /^([^/]+?) ?\/ ?(no hay servicio (?:(?:y|el|dia|de|navidad|ano|nuevo)(?: |$))+)$/iu.exec(
      title.normalize("NFD").replace(/\p{M}/gu, ""),
    ) ?? [];
  if (!english || !spanish) return title;
  const { holidayName } = observedWording();
  const named = [...english.matchAll(holidayName)].map(([name]) => holidayDate(name)!);
  return isSameDays(spanishHolidays(spanish.toLowerCase()), named) ? english : title;
}

function compileObserved() {
  const list = (one: string) => String.raw`${one}(?:(?:,? (?:and|&) |, )${one})*`;
  const observed = String.raw`(?:${FIXED_HOLIDAY}|christmas|new year'?s)`;
  const date = String.raw`(?:${WEEKDAY},? )?${MONTH} \d{1,2}(?:st|nd|rd|th)?(?:,? \d{4})?`;
  const spanishDate = String.raw`(?:el )?(?:(?:lunes|martes|miercoles|jueves|viernes|sabado|domingo),? )?\d{1,2} de (?:${SPANISH_MONTHS.join("|")})[a-z]*(?: del? \d{4})?`;
  return {
    observedLoss: new GatedPattern(
      /^in observance of /iu,
      String.raw`^in observance of (?:the )?(?<holidays>${list(observed)})(?: holidays?)?, (?<loss>there will be no (?:(?:bus|transit) )?service on) (?<days>${list(date)})$`,
      "iu",
    ),
    observedDay: new RegExp(
      String.raw`(?<month>${MONTH}) (?<date>\d{1,2})(?:st|nd|rd|th)?(?:,? (?<year>\d{4}))?`,
      "giu",
    ),
    holidayName: new RegExp(FIXED_HOLIDAY, "giu"),
    // Its last date may leave out the year.
    spanishLoss: new RegExp(
      String.raw`^en observan\p{L}* de\p{L}*(?: los)? festivos de [\p{L} ]+, no habra servicio(?: de (?:autobus(?:es)?|transporte))? (?<days>${spanishDate}(?: y ${spanishDate})*)$`,
      "iu",
    ),
    spanishDate: /(?<date>\d{1,2}) de (?<month>[a-z]+)/gu,
  };
}
let compiledObserved: ReturnType<typeof compileObserved> | undefined;
const observedWording = () => (compiledObserved ??= compileObserved());

/** Ends a sentence after a link, which has no full stop of its own. */
export const withLinksApart = (text: string): string =>
  text.replace(/(\bhttps?:\/\/\S+)[ \t]+(?=\p{Lu})/gu, "$1\n");

/** True for a sentence that only says which timetable a season has, or what else is out in it. */
export const isSeasonNote = (sentence: string): boolean =>
  /^(?!.*\b(?:regular|normal|usual|full)\b)[\p{L} ]{1,60} schedule (?:will )?(?:begins?|starts?|runs?) (?:on |from )?[\p{L}\d/, ]{1,40}? (?:and (?:will )?runs? )?(?:through|thru|until|to) [\p{L}\d/, ]{1,40}$|^there (?:will be|is|are) no (?:[\p{L}&'-]+ ){1,4}service during th(?:is|at) (?:time|period)$/iu.test(
    bareOf(sentence),
  );

function compileAreas() {
  const route = String.raw`[\p{L}\p{N}]{1,10}`;
  const clock = String.raw`\d{1,2}(?::\d{2})? ?[ap]\.?m\.?`;
  return {
    day: new RegExp(
      String.raw`^(?<weekday>${WEEKDAY}),? (?<date>${MONTH} \d{1,2}, \d{4}), (?<holiday>${HOLIDAY})$`,
      "iu",
    ),
    area: new RegExp(
      String.raw`^(?<area>[\p{L}\p{N} &'-]{1,40}?) service: (?:(?<loss>no service)|(?:operating hours )?${clock} ?[-\u2013\u2014] ?${clock}(?: runs hourly)?)$`,
      "iu",
    ),
    routes: new RegExp(
      String.raw`^\(?(?:(?<area>[\p{L}\p{N} &'-]{1,40}?) )?(?<routes>routes? ${route}(?:(?:, |,? (?:and|&) )(?:routes? )?${route}){0,5}) do(?:es)? not run on holidays\)?$`,
      "iu",
    ),
    /** Headings and pointers of the same notice, which state nothing about service. */
    furniture: new RegExp(
      String.raw`^(?:date/time:|routes?:|more info:|entire service area|in observance of the ${HOLIDAY} holiday|[\p{L}&' -]{1,60} will operate as follows:|the [\p{L}&' -]{1,60} office and dispatch will be closed|for updates to service & live tracking visit below links:)$`,
      "iu",
    ),
  };
}
let compiledAreas: ReturnType<typeof compileAreas> | undefined;

/**
 * Reads a holiday's notice that gives each area of the network its own line, such as "Hill
 * Service: No Service", with the routes that never run on a holiday. `rest` is every other line.
 */
export function areaLosses(text: string) {
  const { day, area, routes, furniture } = (compiledAreas ??= compileAreas());
  const lines = text.split(/\r?\n/u).map(bareOf).filter(Boolean);
  const days = lines.flatMap((line): Groups[] => {
    const groups = day.exec(line)?.groups;
    return groups ? [groups] : [];
  });
  const areas = lines.flatMap((line) => {
    const groups = area.exec(line)?.groups;
    return groups ? [{ line, area: groups.area!, isClosed: groups.loss !== undefined }] : [];
  });
  const [only] = days;
  if (!only || days.length > 1 || areas.length === 0 || !isHolidaysOwn(only.date!, only.holiday!))
    return undefined;
  return {
    day: `${only.weekday}, ${only.date}`,
    areas,
    routes: lines.flatMap((line) => {
      const groups = routes.exec(line)?.groups;
      const ids = groups?.routes!.replace(/\broutes? /giu, "").split(/,? (?:and|&) |, /iu);
      return ids ? [{ line: line.replace(/^\(|\)$/gu, ""), area: groups!.area, ids }] : [];
    }),
    rest: lines.filter((line) => ![day, area, routes, furniture].some((known) => known.test(line))),
  };
}

/** True when a sentence names one of these days by its date or its holiday's full name. */
export function namesDay(sentence: string, day: number): boolean {
  const date = new Date(day);
  const month = MONTHS[date.getUTCMonth()]!;
  return (
    new RegExp(String.raw`\b${month}[a-z]*\.? 0?${date.getUTCDate()}(?!\d)`, "iu").test(sentence) ||
    [...sentence.matchAll(new RegExp(FIXED_HOLIDAY, "giu"))].some(
      ([name]) => holidayDate(name) === date.toISOString().slice(5, 10),
    )
  );
}

/** The months a holiday that states no date of its own can fall in. */
const HOLIDAY_MONTHS: readonly (readonly [name: RegExp, months: readonly number[]])[] = [
  [/^(?:martin|mlk)/iu, [1]],
  [/^president/iu, [2]],
  [/^(?:good|easter)/iu, [3, 4]],
  [/^(?:memorial|victoria)/iu, [5]],
  [/^juneteenth/iu, [6]],
  [/^(?:independence|canada)/iu, [7]],
  [/^labou?r/iu, [9]],
  [/^(?:thanksgiving|veterans)/iu, [10, 11]],
];

/** Reads a notice made only of rows such as "12/25/2026 Christmas Day - No Service". */
function closedRows(lines: readonly string[]): string | undefined {
  const days = lines.map((line) => {
    const { numeric, holiday } = wording().closedRow.exec(line)?.groups ?? {};
    if (!numeric || !holiday) return undefined;
    const [month, date, year] = numeric.split("/").map(Number);
    if (holidayDate(holiday)) return spelledDay(numeric, holiday);
    const months = HOLIDAY_MONTHS.find(([name]) => name.test(holiday))?.[1];
    return months?.includes(month!) ? `${monthName(month!)} ${date}, ${year}` : undefined;
  });
  return days.includes(undefined)
    ? undefined
    : days.map((day) => `No service on ${day}.`).join("\n");
}

/** Reads a table of closed days, when each row is a holiday whose weekday and date agree. */
function closedDaysTable([opening, ...table]: readonly string[]): string | undefined {
  const { closedDaysTable: stopsAll, tableRow } = wording();
  if (!opening || !stopsAll.test(opening)) return undefined;
  const rows = /^holiday date$/iu.test(table[0] ?? "") ? table.slice(1) : table;
  const days = rows.map((row) => {
    const { holiday, observed, weekday, date } =
      tableRow.exec(row.replace(/\bjr\./iu, "Jr"))?.groups ?? {};
    return date && fallsOn(weekday!, date) && (observed || isHolidaysOwn(date, holiday!))
      ? date
      : undefined;
  });
  return days.length === 0 || days.includes(undefined)
    ? undefined
    : days.map((date) => `No service on ${date}.`).join("\n");
}

/** True when a date with its year exists and falls on the weekday. */
function fallsOn(weekday: string, date: string): boolean {
  const day = new Date(`${date} UTC`);
  return (
    day.getUTCDate() === Number(/ (\d{1,2}),/u.exec(date)![1]) &&
    weekday.toLowerCase().startsWith(WEEKDAYS[day.getUTCDay()]!)
  );
}

/** Gives each day of a list or row that states one loss its own sentence. */
export function withoutJoinedDays(text: string): string {
  const { theseDays, observedDay, twoDays, dayRow, partRow, singleDay } = joinedWording();
  const lines = serviceSchedule(text) ?? text.replace(/!{2,}/gu, "!").split(/\r?\n/u);
  return lines
    .flatMap((line, index) => {
      const bare = plain(line);
      const { list, count } = theseDays.exec(bare)?.groups ?? {};
      if (list) {
        const days = [...list.matchAll(observedDay)].map(({ groups }) => {
          const { holiday, date, observed, named } = groups!;
          const own = holidayDate(holiday!)!.split("-").map(Number);
          if (observed) return observed;
          if (named) return isHolidaysOwn(named, holiday!) ? named : undefined;
          return Number(date) === own[1] ? `${monthName(own[0]!)} ${date}` : undefined;
        });
        return days.length === COUNTS.indexOf(count!.toLowerCase()) && !days.includes(undefined)
          ? days.map((day) => `No service on ${day}.`)
          : [line];
      }
      const { first, second } = twoDays.exec(bare)?.groups ?? {};
      if (first) return [first, second].map((day) => `No transit or handyDART service on ${day}.`);
      const row = dayRow.exec(bare)?.groups;
      if (row) {
        const [from, to] = [Number(row.from), Number(row.to ?? row.from)];
        return from <= to && to - from < 7
          ? Array.from(
              { length: to - from + 1 },
              (_, day) => `No service on ${row.month} ${from + day}.`,
            )
          : [line];
      }
      // Between rows that start with their days, a line without one belongs to the row above it.
      const above = singleDay.exec(plain(lines[index - 1] ?? ""))?.groups?.day;
      return above && partRow.test(bare) && dayRow.test(plain(lines[index + 1] ?? ""))
        ? [onDay(above, bare)]
        : [line];
    })
    .join("\n");
}

/**
 * Reads "Fri, Dec 25, Closed." under "Holiday Schedule:". Only when another row states when service
 * ends, and every row is one of the two, is "closed" the service and not an office.
 */
function serviceSchedule(text: string): readonly string[] | undefined {
  const [heading, ...rows] = text.split(/\r?\n/u).map(plain).filter(Boolean);
  if (!/^holiday schedule:$/iu.test(heading ?? "")) return undefined;
  const read = rows.map((row) => joinedWording().scheduleRow.exec(row)?.groups);
  if (read.includes(undefined) || !read.some((row) => row!.ends)) return undefined;
  return read.map((row) =>
    row!.ends ? onDay(row!.day!, `${row!.ends}.`) : `No service on ${row!.day}.`,
  );
}

const COUNTS = ["", "", "two", "three", "four"];

function compileJoined() {
  const ordinal = "(?:st|nd|rd|th)?";
  const named = String.raw`${MONTH} \d{1,2}${ordinal}`;
  const holiday = `(?:${FIXED_HOLIDAY}|boxing day)`;
  const observed = (group: (name: string, words: string) => string) =>
    String.raw`${group("holiday", holiday)} (?:the ${group("date", String.raw`\d{1,2}`)}${ordinal}|which will be observed (?:on )?${group("observed", named)}|(?:on )?${group("named", named)})`;
  const day = observed((_, words) => words);
  const dated = String.raw`${WEEKDAY},? ${MONTH} \d{1,2}${ordinal}, \d{4}`;
  return {
    scheduleRow: new GatedPattern(
      /, (?:closed|service ends at )/iu,
      String.raw`^(?<day>${WEEKDAY}, ${named}), (?:closed|(?<ends>service ends at \d{1,2}(?::\d{2})? ?[ap]\.?m))\.?$`,
      "iu",
    ),
    /** Holidays with their dates, then one sentence that stops service on all of them. */
    theseDays: new GatedPattern(
      / no service on these /iu,
      String.raw`^(?<list>${day}(?:(?:,? and |, )${day}){1,3})\. there will be no service on these (?<count>two|three|four) days[.!]?$`,
      "iu",
    ),
    observedDay: new RegExp(
      observed((name, words) => `(?<${name}>${words})`),
      "giu",
    ),
    twoDays: new GatedPattern(
      / no service for transit /iu,
      String.raw`^(?<first>${dated}) and (?<second>${dated}),? there will be no service for transit or handydart(?:, as it is a stat(?:utory)? holiday)?[.!]?$`,
      "iu",
    ),
    dayRow: new GatedPattern(
      / no service$/iu,
      String.raw`^(?<month>${MONTH}) (?<from>\d{1,2})${ordinal}(?: ?[-\u2013] ?(?<to>\d{1,2})${ordinal})? no service$`,
      "iu",
    ),
    partRow: /^no (?:(?!service\b)[\p{L}-]+)(?: or (?!service\b)[\p{L}-]+){0,3}$/iu,
    singleDay: new GatedPattern(
      / service only\b/iu,
      String.raw`^(?<day>${named}) ?, .*\bservice only\b`,
      "iu",
    ),
  };
}
let compiledJoined: ReturnType<typeof compileJoined> | undefined;
const joinedWording = () => (compiledJoined ??= compileJoined());

/**
 * Gives the bullets under a line about one day that day, and the losses that follow its first
 * sentence. Any other wording after that sentence may be about every day of the notice.
 */
export function withoutDayDetails(text: string): string {
  const { dayLead, ownDate, endingDetail, bullet } = wording();
  let day: string | undefined;
  return text
    .split(/\r?\n/u)
    .flatMap((line) => {
      if (day && bullet.test(line))
        return sentencesOf(line.replace(bullet, "")).map((sentence) =>
          ownDate.test(sentence) ? sentence : onDay(day!, sentence),
        );
      const [first = "", ...rest] = sentencesOf(line);
      const lead = dayLead.exec(first)?.groups;
      day =
        lead &&
        !ownDate.test(lead.rest!) &&
        (!lead.holiday || isHolidaysOwn(withoutWeekday(lead.day!), lead.holiday))
          ? lead.day
          : undefined;
      if (!day) return [line];
      return [first, ...rest].map((sentence) =>
        endingDetail.test(bareOf(sentence)) ? onDay(day!, sentence) : sentence,
      );
    })
    .join("\n");
}

const withoutWeekday = (day: string) => day.replace(/^\p{L}+,? (?=\p{L})/u, "");
type Groups = Readonly<Record<string, string | undefined>>;
const bareOf = (sentence: string) => plain(sentence).replace(/[.!]$/u, "");

/** True for a sentence about desks and phone lines alone, or that only gives advice. */
export const isBesideService = (sentence: string): boolean =>
  wording().desks.test(bareOf(sentence)) || wording().advice.test(bareOf(sentence));

/** Whose holiday changes an opening line introduces. */
export function announcedAgency(sentence: string): string | undefined {
  const { subject1, subject2, subject3, subject4 } =
    wording().announcement.exec(bareOf(sentence))?.groups ?? {};
  return subject1 ?? subject2 ?? subject3 ?? subject4;
}

/** The agency and closed day a Spanish copy names, as month and day. */
export function spanishClosedDay(sentence: string) {
  const text = bareOf(sentence).normalize("NFD").replace(/\p{M}/gu, "");
  const { date, month, subject } = wording().spanishDay.exec(text)?.groups ?? {};
  return date && month ? { day: monthDay(Number(month), Number(date)), subject } : undefined;
}

export const operatingDaysAgency = (sentence: string) =>
  (wording().operatingDays.exec(bareOf(sentence)) ?? wording().operatingEves.exec(bareOf(sentence)))
    ?.groups?.subject;
export const isEarlyDay = (sentence: string) => wording().earlyDay.test(bareOf(sentence));
export const isLastTrips = (sentence: string) => wording().lastTrips.test(bareOf(sentence));
export const isOperatingDetail = (sentence: string) =>
  wording().operatingDetail.test(bareOf(sentence));

function compileSuspension() {
  // Wording that bounds or excepts part of a list leaves the sentence unread.
  const word = String.raw`(?:(?!(?:except\w*|excluding|but|not|other|only|some|unless|until|through|thru|after|before|from|if|on|route|routes)\b)[\p{L}&'-]+)`;
  const words = String.raw`${word}(?: ${word}){0,9}`;
  const date = String.raw`(?:${WEEKDAY},? )?${MONTH} \d{1,2}(?:st|nd|rd|th)?(?:, \d{4})?`;
  const day = String.raw`${HOLIDAY}(?: \(${date}\)|,? ${date})`;
  const item = String.raw`(?:${day}|${date}|${HOLIDAY})`;
  const range = String.raw`${date}(?: ?[-\u2013\u2014] ?|,? (?:through|thru|to|until|till) )(?:${date}|\d{1,2}(?:st|nd|rd|th)?(?:, \d{4})?)`;
  const days = String.raw`(?:(?:from )?${range}|${item}(?:(?:,? (?:and|&) |, )(?:on )?${item}){0,5})`;
  const numeric = String.raw`\d{1,2}/\d{1,2}(?:/(?:\d{4}|\d{2}))?`;
  const holidays = String.raw`(?:the )?(?:${HOLIDAY}|new year|holidays?)(?:,? (?:and|&) (?:${HOLIDAY}|new year))?(?: holidays?)?`;
  const observance = String.raw`in (?:observance|recognition|celebration|honou?r) of ${holidays}`;
  // A press release starts with its place, as in "LAREDO, Texas, \u2014 ".
  const opening = String.raw`(?:\p{L}[\p{L}. ]{1,30}, ?\p{L}[\p{L}. ]{1,14},? ?[-\u2013\u2014]{1,2} ?)?(?:${observance}, )?`;
  const reason = String.raw`(?:,? (?:${observance}|(?:for|due to) ${holidays}))?`;
  // Paratransit adds to the buses' loss, and alone is only a part of the service.
  const alongside = String.raw`(?:(?:, | and | & |, and )(?:(?!(?:route|routes|on|in|at)\b)[\p{L}'\u2019-]+ ){0,3}(?:paratransit|dial-a-ride))`;
  const plainKind = String.raw`(?:(?:all|its|our|the|of|regular|public|transit) )*(?:(?:(?:fixed[- ]route|bus)(?: bus)?${alongside}? )|(?=services?\b))`;
  const collection = String.raw`(?:residential |commercial |curbside )*(?:garbage|trash|refuse|recycling|yard waste|solid waste)(?:(?: and |, )(?:garbage|trash|refuse|recycling|yard waste))* (?:collection|pickup)`;
  return {
    /** Holidays, each with its date, on which an agency stops everything it runs. */
    suspendedDays: new GatedPattern(
      / suspend(?:ing)? all /iu,
      String.raw`^(?:as part of ${words}, )?(?<subject>${words}) (?:will suspend|will be suspending|is suspending) all (?<what>(?:(?:bus|transit|public) ){0,2})services?(?:,? including ${words},?)? on (?<days>${day}(?:(?:,? (?:and|&) |, )(?:on )?${day}){0,5})(?:,? (?:to allow|so that|so) ${words})?$`,
      "iu",
    ),
    suspendedDay: new RegExp(
      String.raw`(?<holiday>${HOLIDAY})(?: \(|,? )(?<date>${date})\)?`,
      "giu",
    ),
    /** The same loss of the agency's plain service, whichever is the subject. */
    activeSuspension: new GatedPattern(
      /\bsuspend(?:s|ing)? /iu,
      String.raw`^${opening}(?:(?<subject>${words}) (?:will |(?:will be|is|are) (?=suspending)|(?=suspends))|will (?=suspend )|(?=suspending))suspend(?:s|ing)? (?<what>${plainKind}services?) (?:on )?(?<days>${days})${reason}$`,
      "iu",
    ),
    /**
     * The same said of service nobody provides. "Regular service" stays unread, as another schedule
     * may run instead.
     */
    unprovided: new GatedPattern(
      / (?:provided|offered|available|operated) /iu,
      String.raw`^${opening}(?:(?!(?:\p{L}+ )*regular )(?:(?<what>${plainKind}services?)|(?<subject>${words})) (?:will not be|won't be|is not|are not|isn't|aren't)|(?:there (?:will be|is) )?no (?<lost>(?!(?:\p{L}+ )*regular )${plainKind}services?)(?: (?:will be|is|are))?) (?:provided|offered|available|operated) (?:on )?(?<days>${days})${reason}$`,
      "iu",
    ),
    /** Service back after a closure, on a date or a day worded only by the closure or its holiday. */
    resumption: new GatedPattern(
      / (?:resumes?|returns?) /iu,
      String.raw`^(?:(?:regular|normal|full|bus) ){0,2}services? (?:will )?(?:resumes?|returns?) (?:on )?the (?:(?:following|next) (?:business )?day|day after (?:the )?(?<holiday>[\p{L}' ]{4,40}?)(?: holiday)?)$`,
      "iu",
    ),
    datedResumption: new GatedPattern(
      / (?:resumes?|returns?) .*\d/iu,
      String.raw`^(?:(?:regular|normal|full|bus) ){0,2}services? (?:will )?(?:resumes?|returns?) (?:on )?(?:(?<weekday>${WEEKDAY}),? )?(?<date>${MONTH} \d{1,2})(?:st|nd|rd|th)?(?:,? (?<year>\d{4}))?(?:,? at (?:\d{1,2}(?::\d{2})? ?[ap]\.?m\.?|noon))?$`,
      "iu",
    ),
    /** A closure that names nobody, as in "Closed December 25" or "CLOSED: December 25". */
    bareClosure: new GatedPattern(
      /^closed\b/iu,
      String.raw`^closed(?::| on)? (?<days>${days}|${numeric}(?:(?:,? (?:and|&) |, )${numeric}){0,5})$`,
      "iu",
    ),
    /** Anything beside the network that a closure without a subject could be about. */
    otherSubject:
      /\b(?:offices?|lobb(?:y|ies)|counters?|customer|cent(?:er|re)s?|stations?|stops?|elevators?|escalators?|lifts?|roads?|streets?|avenues?|highways?|lanes?|bridges?|tunnels?|ramps?|trails?|park(?:s|ing|-and-ride)?|lots?|garages?|routes?|lines?|areas?|zones?|paratransit|dial-a-ride|on-demand|shuttles?|trolleys?|trips?|terminals?|platforms?|entrances?|depots?|facilit(?:y|ies)|buildings?|halls?|librar(?:y|ies)|museums?|pools?|schools?|stores?|shops?|kiosks?|booths?|windows?|desks?|tickets?|pass(?:es)?|sales?|phones?|call|hours|city|town|county|detours?)\b/iu,
    /** Its day put first, as in "On November 26, service will be suspended". */
    leadingDay: new GatedPattern(
      /\b(?:suspend|provided|offered|available|operated)/iu,
      String.raw`^(?:on (?<day>${item}(?:,? (?:and|&) (?:on )?${item})?)|from (?<span>${range})), (?<loss>.+)$`,
      "iu",
    ),
    passiveSuspension: new GatedPattern(
      / suspended /iu,
      String.raw`^${opening}(?:(?<what>${plainKind}services?|(?:all|all (?:its|our|the|of the)) (?:bus |transit |public )*(?:buses|routes))|(?<subject>${words})) (?:will be|is|are) suspended (?:on )?(?<days>${days})${reason}$`,
      "iu",
    ),
    /**
     * A day that heads its own loss: "Monday, January 18th - FT service will be suspended in
     * honor of Martin Luther King Jr.'s birthday." Only a holiday may follow as the reason.
     */
    headedSuspension: new GatedPattern(
      / suspended/iu,
      String.raw`^(?<date>${WEEKDAY}, ${MONTH} \d{1,2}(?:st|nd|rd|th)?(?:, \d{4})?) ?[-\u2013\u2014] ?(?:please be advised that )?(?<subject>${words}) (?:is|will be) suspended(?: (?:in (?:observance|observation|honou?r) (?:of|on)|for) (?:${HOLIDAY}|(?:dr\.? )?martin luther king(?:,? jr\.?)?['\u2019]s birthday))?$`,
      "iu",
    ),
    /** A title of only a holiday's stop, as in "MLK Day: Service suspended" or "FT announces Thanksgiving Day closure". */
    holidayHeadline: new GatedPattern(
      / (?:suspended|closure)/iu,
      String.raw`^(?:(?<holiday>${HOLIDAY}): service suspended|(?<announcer>${words}) announces (?<closed>${HOLIDAY}) closure(?: ?[-\u2013\u2014] ?(?<date>\d{1,2} ${MONTH},? \d{4}|${date}))?)$`,
      "iu",
    ),
    wasteCollection: new GatedPattern(
      / (?:collection|pickup) will /iu,
      String.raw`^${collection} will (?:continue|remain|operate|run) on (?:its|the|a) (?:normal|regular) schedule(?: during the holiday season)?(?:,? including [^.;:]+)?$`,
      "iu",
    ),
    /** Where a town takes its rubbish, which only a sentence about collection tells from a bus station. */
    wasteSite:
      /^the (?:city |county |town )?transfer station will be closed(?: to the public)? on the following (?:dates|days|holidays):$/iu,
    wasteSiteDay: new RegExp(String.raw`^(?:(?:the )?day after )?${HOLIDAY}, ${date}$`, "iu"),
    wasteSiteHours:
      /^following each holiday closure, the transfer station will reopen for its regular public hours:$/iu,
    hoursAlone: new RegExp(
      String.raw`^${WEEKDAY}(?: (?:through|to) ${WEEKDAY})?, \d{1,2}(?::\d{2})? ?[ap]m to \d{1,2}(?::\d{2})? ?[ap]m\.?$`,
      "iu",
    ),
  };
}
let compiledSuspension: ReturnType<typeof compileSuspension> | undefined;
const suspensionWording = () => (compiledSuspension ??= compileSuspension());

/**
 * Reads "FT will suspend all bus service on Thanksgiving Day (November 26) and Christmas Day
 * (December 25)" as a loss on each day. One holiday beside another's date leaves it unread.
 */
export function suspendedDays(sentence: string) {
  const { suspendedDays: wordingOf, suspendedDay } = suspensionWording();
  const { subject, what, days } = wordingOf.exec(bareOf(sentence))?.groups ?? {};
  if (!subject || !days) return undefined;
  const listed = [...days.matchAll(suspendedDay)].map(({ groups }) => groups!);
  return listed.every(({ holiday, date }) => isHolidaysOwn(withoutWeekday(date!), holiday!))
    ? {
        subject,
        sentences: listed.map(
          ({ holiday, date }) => `No ${what}service on ${holiday}, ${withoutStaleYear(date!)}.`,
        ),
      }
    : undefined;
}

/**
 * Reads "FT will suspend fixed-route bus service on Thursday, November 26" and "All service will
 * not be provided on December 24 and January 1" as no service on those days. A part of the service, a
 * holiday beside another's date, or anything else after the list leaves it unread.
 */
export function datedSuspension(sentence: string) {
  const { activeSuspension, passiveSuspension, unprovided, leadingDay, suspendedDay } =
    suspensionWording();
  const said = bareOf(sentence);
  const { span, day = span, loss } = leadingDay.exec(said)?.groups ?? {};
  const bare = day ? `${loss} on ${day}` : said;
  const read = activeSuspension.exec(bare) ?? passiveSuspension.exec(bare) ?? unprovided.exec(bare);
  const { subject, lost, what = lost, days } = read?.groups ?? {};
  if (!days) return undefined;
  const isDated = [...days.matchAll(suspendedDay)].every(({ groups }) =>
    isHolidaysOwn(withoutWeekday(groups!.date!), groups!.holiday!),
  );
  const isBuses = /\bbus(?:es)?\b/iu.test(what ?? "");
  return isDated
    ? {
        subject,
        isUnprovided: !/\bsuspend/iu.test(said),
        sentences: [`No ${isBuses ? "bus " : ""}service on ${days.replace(/^from /iu, "")}.`],
      }
    : undefined;
}

/**
 * True for "Regular service resumes the day after Thanksgiving", "the next business day" or a later
 * date, which only says that service is back after these closed days. A holiday must be one of them.
 */
export function resumesAfter(
  sentence: string,
  days: readonly number[],
  country: string | undefined,
): boolean {
  const read = suspensionWording().resumption.exec(bareOf(sentence));
  if (days.length === 0) return false;
  if (!read) return resumesOnDate(sentence, Math.max(...days));
  const holiday = read.groups?.holiday;
  return !holiday || days.some((day) => holidayDates(holiday, day, country).includes(day));
}

/** True when service resumes on a date after the last closed day, which its weekday must match. */
function resumesOnDate(sentence: string, last: number): boolean {
  const { weekday, date, year } =
    suspensionWording().datedResumption.exec(bareOf(sentence))?.groups ?? {};
  if (!date) return false;
  const closed = new Date(last).getUTCFullYear();
  // Without a year it is the first such date from the closed day on, and soon.
  const day = (year ? [Number(year)] : [closed, closed + 1])
    .map((candidate) => Date.parse(`${date} ${candidate} UTC`))
    .find((candidate) => year || candidate >= last);
  return (
    day !== undefined &&
    day > last &&
    day - last <= NEAR &&
    (!weekday || WEEKDAYS[new Date(day).getUTCDay()] === weekday.slice(0, 3).toLowerCase())
  );
}

/** The days of a closure that names nobody, undefined for any other sentence. */
export function bareClosedDays(sentence: string): string | undefined {
  const { bareClosure, suspendedDay } = suspensionWording();
  const days = bareClosure.exec(bareOf(sentence))?.groups?.days;
  const isDated = [...(days ?? "").matchAll(suspendedDay)].every(({ groups }) =>
    isHolidaysOwn(withoutWeekday(groups!.date!), groups!.holiday!),
  );
  return isDated ? days : undefined;
}
/** True for service back after some closure, whatever its days. */
export const isResumption = (sentence: string): boolean =>
  suspensionWording().resumption.test(bareOf(sentence)) ||
  suspensionWording().datedResumption.test(bareOf(sentence));
export const namesOtherSubject = (text: string): boolean =>
  suspensionWording().otherSubject.test(plain(text));

/** True for another schedule without a day of its own, which may run where service isn't provided. */
export const namesOtherSchedule = (sentence: string): boolean =>
  /\b(?:saturday|sunday|weekend|holiday|reduced|limited|modified|special) (?:services?|schedules?|hours)\b/iu.test(
    sentence,
  ) && !/\d|christmas|new year|thanksgiving| day\b|juneteenth|good friday/iu.test(sentence);

/** Reads a day heading its own suspension as no service on that day. */
export function headedSuspension(sentence: string) {
  const { subject, date } =
    suspensionWording().headedSuspension.exec(bareOf(sentence))?.groups ?? {};
  return date ? { subject: subject!, sentences: [`No service on ${date}.`] } : undefined;
}

/** True for a title naming only the stop and a holiday that falls on one of the closed days. */
export function headlinesClosedDay(
  title: string,
  days: readonly number[],
  country: string | undefined,
  isAgency: (name: string) => boolean,
) {
  const headline = suspensionWording().holidayHeadline.exec(bareOf(title).replace("’", "'"));
  const { holiday, announcer, closed, date } = headline?.groups ?? {};
  const listed = LISTED_HOLIDAYS.find(([name]) => name.test(holiday ?? closed ?? ""));
  if (!listed || (announcer && !isAgency(announcer))) return false;
  return days.some((day) => {
    const year = new Date(day).getUTCFullYear();
    if (listed[1](year, country) !== day) return false;
    if (!date) return true;
    const dated = withoutWeekday(date)
      .replace(/,/gu, "")
      .replace(/(?<=\d)(?:st|nd|rd|th)\b/iu, "");
    return Date.parse(`${/\d{4}$/u.test(dated) ? dated : `${dated} ${year}`} UTC`) === day;
  });
}

/** Drops what a city's holiday notice says about rubbish, whose closed days aren't the buses'. */
export function withoutWasteLines(text: string): string {
  const wording = suspensionWording();
  const lines = text.split(/\r?\n/u);
  if (!lines.some((line) => wording.wasteCollection.test(bareOf(line)))) return text;
  let rows: RegExp | undefined;
  return lines
    .filter((line) => {
      const bare = plain(line);
      if (wording.wasteSite.test(bare)) rows = wording.wasteSiteDay;
      else if (wording.wasteSiteHours.test(bare)) rows = wording.hoursAlone;
      else if (!rows?.test(bare)) {
        rows = undefined;
        return !wording.wasteCollection.test(bareOf(line));
      }
      return false;
    })
    .join("\n");
}

/**
 * Dates a list titled with the label its agency declares, as "2026 Remaining Holiday Closures", whose
 * rows are each a full date over the name of its day. Undefined when any line is something else.
 */
export function closureCards(
  title: string,
  text: string,
  label: string | undefined,
): string | undefined {
  const heading = /^(?:(?<year>\d{4}) )?(?:remaining )?(?<label>.+)$/iu.exec(title)?.groups;
  if (!label || key(heading?.label) !== key(label)) return undefined;
  const lines = text
    .split(/\r?\n/u)
    .map((line) => plain(line).replace(/[\u2018\u2019]/gu, "'"))
    .filter((line) => line && key(line) !== key(title) && !/^\[[^\]]*\]\([^)]*\)$/u.test(line));
  const { cardDay } = cardWording();
  const days = lines.flatMap((line, index) => {
    if (index % 2 > 0) return [];
    const { weekday, date, year } = cardDay.exec(line)?.groups ?? {};
    const day = date && `${date.replace(/(?<=\d)(?:st|nd|rd|th)$/iu, "")}, ${year}`;
    // The name is one the date can't contradict, such as "Christmas Eve Day".
    const name = lines[index + 1]?.replace(/(?<=\beve) day$/iu, "") ?? "";
    return day &&
      fallsOn(weekday!, day) &&
      (heading!.year ?? year) === year &&
      /^(?!.*\b(?:open|service|schedule|regular|limited|reduced|office|offices)\b)[\p{L}' .]+$/iu.test(
        name,
      ) &&
      isHolidaysOwn(day, name)
      ? [`${weekday}, ${day}`]
      : [];
  });
  return days.length > 0 && days.length * 2 === lines.length
    ? days.map((day) => `No service on ${day}.`).join("\n")
    : undefined;
}

let compiledCards: { readonly cardDay: RegExp } | undefined;
const cardWording = () =>
  (compiledCards ??= {
    cardDay: new RegExp(
      String.raw`^(?<weekday>${WEEKDAY}), (?<date>${MONTH} \d{1,2}(?:st|nd|rd|th)?), (?<year>\d{4})$`,
      "iu",
    ),
  });

/** Dates the weekdays right after a holiday, as in "early on Christmas Eve and closed both Friday and Saturday". */
export function withDatedWeekdays(text: string, now: number, country: string | undefined): string {
  const { nextWeekdays } = nextWording();
  return text.replace(nextWeekdays, (whole, ...rest) => {
    const { head, holiday, first, second } = rest.at(-1) as Record<string, string | undefined>;
    const eve = nearestHoliday(holiday!.replace(/[\u2018\u2019]/gu, "'"), now, country);
    if (!eve) return whole;
    const days = [first!, ...(second ? [second] : [])].map((weekday, index) => {
      const date = new Date(Date.parse(`${eve} UTC`) + (index + 1) * DAY);
      const day = date.toLocaleDateString("en-US", { dateStyle: "long", timeZone: "UTC" });
      return fallsOn(weekday, day) ? `${weekday}, ${day}` : undefined;
    });
    return days.includes(undefined) ? whole : `${head}on ${days.join(" and ")}`;
  });
}

let compiledNext: { readonly nextWeekdays: GatedPattern } | undefined;
const nextWording = () =>
  (compiledNext ??= {
    nextWeekdays: new GatedPattern(
      / and .* closed .*(?:mon|tue|wed|thu|fri|sat|sun)/iu,
      String.raw`(?<head>\bon (?<holiday>${FIXED_HOLIDAY}),? and (?:we|[\p{L}&'-]+) (?:will be|are) closed )(?:(?:both|on) )?(?<first>${WEEKDAY})(?: (?:and|&) (?<second>${WEEKDAY}))?(?=[.!]|$)`,
      "gimu",
    ),
  });

function compileNumeric() {
  return {
    // Money, fractions, phone numbers and longer runs of numbers are no dates.
    day: /(?<![\d/.$#])(?<!(?<![\d/])\d+-)(?<first>\d{1,2})\/(?<second>\d{1,2})(?:\/(?<year>\d{4}|\d{2}))?(?![\d/%]|\.\d|-\d{3}| ?-?(?:hours?|hrs?|minutes?|mins?|miles?|mi|km|blocks?|inch(?:es)?|price[ds]?|fares?|off|cents?|days?|weeks?|years?|full|size|scale)\b)/giu,
    weekdayBefore: new RegExp(String.raw`\b(?<weekday>${WEEKDAY}),? \(?$`, "iu"),
    fixedHoliday: new RegExp(FIXED_HOLIDAY, "giu"),
    /** A line that only names the holidays its notice is about, as "Labor Day Holiday Closure". */
    holidayLine: new RegExp(
      String.raw`^(?:(?:(?:the )?day after )?(?:${HOLIDAY}|(?:(?!(?:and|or|bus|route|line|stop|station|every|each|all|week|same)\b)[\p{L}'.-]+ ){1,3}day)(?:,? (?:and|&) |, )?)+ holiday (?:closures?|closings?|service|schedules?|hours)$`,
      "iu",
    ),
    /** The end of service on one day, which leaves the rest of that day running. */
    partDayLoss:
      /^(?:(?<subject>[^.;:]{1,60}?) will not (?:operate|run|have)|(?:there (?:will be|is|are) )?no)(?: (?:any|bus|transit|trips?|buses|services?)){0,3} after (?:about )?(?:\d{1,2}(?::\d{2})? ?[ap]\.?m\.?|noon) (?:on )?(?<day>[^;:]+)$/iu,
    oneDay: new RegExp(
      String.raw`^(?:${FIXED_HOLIDAY}|(?:(?:${FIXED_HOLIDAY}|${WEEKDAY}),? )*${MONTH} \d{1,2}(?:st|nd|rd|th)?(?:, \d{4})?)$`,
      "iu",
    ),
  };
}
let compiledNumeric: ReturnType<typeof compileNumeric> | undefined;
const numericWording = () => (compiledNumeric ??= compileNumeric());

/**
 * Spells out each numeric day of a notice, as "12/25", so it reads like a named one. The agency's
 * country gives the order in the United States. Elsewhere a number above 12 must show it, and a day
 * that could be either stays as it is. Two of the agency's own lines, as in "no service on 1/2",
 * stay too, unless something else shows that they are a day.
 */
export function numericDays(
  notice: string,
  country: string | undefined,
  lineIds: readonly string[] = [],
): (text: string) => string {
  if (!/\d\/\d/u.test(notice)) return (text) => text;
  const { day, weekdayBefore, fixedHoliday } = numericWording();
  const found = [...notice.matchAll(day)].map((match) => ({
    pair: [match.groups!.first!, match.groups!.second!] as const,
    first: Number(match.groups!.first),
    second: Number(match.groups!.second),
    isDated: match.groups!.year !== undefined || weekdayBefore.test(notice.slice(0, match.index)),
  }));
  const isMonthFirst = found.some(({ first, second }) => first <= 12 && second > 12);
  const isDayFirst = found.some(({ first, second }) => second <= 12 && first > 12);
  const order =
    isMonthFirst && isDayFirst
      ? undefined
      : isMonthFirst || (country === "us" && !isDayFirst)
        ? "month"
        : isDayFirst && country !== "us"
          ? "day"
          : undefined;
  const holidays = [...notice.replace(/[\u2018\u2019]/gu, "'").matchAll(fixedHoliday)].map(
    ([name]) => holidayDate(name),
  );
  const isLine = (id: string) => lineIds.includes(id) || lineIds.includes(String(Number(id)));
  const mayBeLines =
    lineIds.length > 0 &&
    found.every(
      ({ pair, first, second, isDated }) =>
        !isDated &&
        !holidays.includes(monthDay(first, second)) &&
        !holidays.includes(monthDay(second, first)) &&
        (lineIds.includes(pair.join("/")) || pair.every(isLine)),
    );
  if (mayBeLines) return (text) => text;
  return (text) => {
    // A part of a notice under its own numeric day is read with the title's days.
    if (/^\d{1,2}\/\d{1,2} ?[-\u2013\u2014:] /u.test(text)) return text;
    return text.replace(day, (whole, ...match) => {
      const { first, second, year } = match.at(-1) as Record<string, string | undefined>;
      const [one, two] = [Number(first), Number(second)];
      const isMonth = one === two || order === "month" || (!order && country !== "us" && two > 12);
      if (!isMonth && order !== "day" && !(country !== "us" && one > 12)) return whole;
      const [month, date] = isMonth ? [one, two] : [two, one];
      if (month < 1 || month > 12 || date < 1 || date > 31) return whole;
      const inYear = year && `, ${year.length === 2 ? `20${year}` : year}`;
      return `${monthName(month)} ${date}${inYear ?? ""}`;
    });
  };
}

/** True for a line that only names a notice's holidays, and says nothing of its own. */
export const isHolidayLine = (sentence: string): boolean =>
  numericWording().holidayLine.test(bareOf(sentence).replace(/\bjr\./giu, "Jr"));

/** Whose service a sentence ends for the rest of one named day, empty when it names nobody. */
export function partDaySubject(sentence: string): string | undefined {
  const { partDayLoss, oneDay } = numericWording();
  const { subject = "", day } = partDayLoss.exec(bareOf(sentence))?.groups ?? {};
  return day && oneDay.test(day) ? subject : undefined;
}

function compileOffices() {
  const owner = String.raw`(?:city|county|town(?:ship)?|village|borough|parish|municipal|state|federal|government)(?: of (?:[\p{L}'-]+ ){0,2}[\p{L}'-]+)?`;
  const kind = String.raw`(?:(?:administrati(?:ve|on)|customer (?:service|care)|business|main|billing) )?`;
  const place = String.raw`${kind}(?:offices?|facilit(?:y|ies)|lobb(?:y|ies)|departments?|buildings?|customer service(?: (?:cent(?:er|re)|desk)s?)?|ticket (?:counters?|windows?|offices?|booths?))`;
  const places = String.raw`${place}(?:(?:,? (?:and|&) |, )${place})*`;
  return {
    /** Offices the agency shares with its city, as "RTA and city offices". */
    shared: new RegExp(
      String.raw`^(?<name>.+?)(?: (?:and|&)|(?:, ${owner})+,? (?:and|&)) ${owner} ${places}$`,
      "iu",
    ),
    /** Offices alone, whoever's they are. */
    alone: new RegExp(String.raw`^(?:(?:its|our|the|all) ){0,2}(?:${owner} )?${places}$`, "iu"),
    /** What runs, closed together with offices, as "Metro service and offices". */
    withService: new RegExp(
      String.raw`^(?<service>.+? (?:services?|routes|lines)) (?:and|&) (?:(?:its|our|the|all) ){0,2}(?:${owner} )?${places}$`,
      "iu",
    ),
    /** The same with the offices first, as "all offices and all routes". */
    beforeService: new RegExp(
      String.raw`^(?:(?:its|our|the|all) ){0,2}(?:${owner} )?${places} (?:and|&) (?<service>all .+)$`,
      "iu",
    ),
  };
}
let compiledOffices: ReturnType<typeof compileOffices> | undefined;
const officeWording = () => (compiledOffices ??= compileOffices());

/**
 * Who shares closed offices with a city. "Metro and its offices" and "Metro and offices" may close
 * Metro itself, so neither is one.
 */
export const officeSharer = (subject: string): string | undefined =>
  officeWording().shared.exec(plain(subject))?.groups?.name;

/** True when the words name offices and nothing that runs. */
export const isOffices = (subject: string): boolean => officeWording().alone.test(plain(subject));

/** The service that closes along with offices. */
export const serviceWithOffices = (subject: string): string | undefined =>
  (
    officeWording().withService.exec(plain(subject)) ??
    officeWording().beforeService.exec(plain(subject))
  )?.groups?.service;

const undatedLoss =
  /^(?<loss>(?:there (?:will be|is|are) )?no (?:[\p{L}&'-]+ ){0,6}services?|(?:[\p{L}&'-]+ ){1,6}will not (?:be )?(?:operate|run|operating|running))(?:,? (?:on )?(?:(?<one>(?:that|this) day)|(?:those|these|both) (?:two )?(?:days|dates|holidays)))?[.!]?$/iu;

/**
 * Gives a loss without a day the days its paragraph's last sentence closes, as in "Our offices
 * will be closed on December 25. There will be no bus service." A loss with a time, place or day
 * of its own keeps its words, as does one on another line.
 */
export function withClosedDaysCarried(
  text: string,
  isWholeLoss: (loss: string) => boolean,
  closedDays: (sentence: string) => readonly number[],
): string {
  if (!/[.!][ \t]+\S[^.!\n]*\b(?:services?|not)\b/iu.test(text)) return text;
  return text
    .split("\n")
    .map((line) => {
      if (!/\bclosed\b.*[.!]\s.*\bno/iu.test(line)) return line;
      const sentences = sentencesOf(line);
      const read = sentences.flatMap((sentence, index) => {
        const { loss, one } = undatedLoss.exec(sentence)?.groups ?? {};
        const before = sentences[index - 1];
        if (!loss || !before || !isWholeLoss(loss)) return [sentence];
        const days = closedDays(before);
        const isSameCount =
          loss === sentence.replace(/[.!]$/u, "") || !!one === (days.length === 1);
        if (days.length === 0 || !isSameCount) return [sentence];
        return days.map((day) => {
          const date = new Date(day);
          return `${loss} on ${monthName(date.getUTCMonth() + 1)} ${date.getUTCDate()}, ${date.getUTCFullYear()}.`;
        });
      });
      return read.every((sentence, index) => sentence === sentences[index]) ? line : read.join(" ");
    })
    .join("\n");
}

/** True when a sentence may say that service stops, whatever else it says. */
export const mayStopService = (sentence: string): boolean => {
  const said = plain(sentence).replace(/\bcustomer service\b/giu, " ");
  return (
    /\b(?:no|not|without|cannot|\w+n't)\b[^.;]*\b(?:services?|bus(?:es)?|transit|routes?|trips?|run\w*|operat\w*)\b/iu.test(
      said,
    ) ||
    /\b(?:services?|bus(?:es)?|transit|routes?|trips?)\b[^.;]*\b(?:suspend|cancel|clos|stop|ceas|halt|end)\w*/iu.test(
      said,
    )
  );
};
