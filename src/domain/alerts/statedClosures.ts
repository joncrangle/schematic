import type { AgencyManifest } from "~/agencies/types";
import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import {
  type DatedPart,
  dayPeriod,
  FIXED_HOLIDAY,
  HOLIDAY,
  isHolidayLabel,
  key,
  localDate,
  MONTH,
  NEAR,
  PAGE_AGE,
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
  withHolidayNames,
  withPlainDates,
} from "./datedSentences";
import {
  announcedAgency,
  areaLosses,
  closedHolidays,
  closingCalendar,
  closureCards,
  exceptedHolidays,
  fixedRouteTable,
  holidayDate,
  isBesideService,
  isEarlyDay,
  isHolidayLine,
  isOffices,
  isHolidaysOwn,
  isLastTrips,
  isOperatingDetail,
  isSeasonNote,
  listedHolidays,
  lossExcept,
  mayBeObserved,
  mayStopService,
  namesDay,
  numericDays,
  officeSharer,
  onDay,
  operatingDaysAgency,
  partDaySubject,
  serviceWithOffices,
  spanishClosedDay,
  splitClosedDays,
  splitListedLoss,
  standingList,
  suspendedDays,
  headedSuspension,
  headlinesClosedDay,
  namesOtherSchedule,
  resumesAfter,
  bareClosedDays,
  isResumption,
  namesOtherSubject,
  withListedHolidays,
  datedSuspension,
  withDatedWeekdays,
  withLinksApart,
  withPlainDays,
  withoutBulletedLosses,
  withoutDayDetails,
  withoutEmoji,
  withoutHeadedDays,
  withoutDayLabels,
  withoutJoinedDays,
  withoutSpanishCopy,
  withoutSpanishTitle,
  withClosedDaysCarried,
  withObservedDays,
  withoutWasteLines,
} from "./closureWording";
import { GatedPattern } from "./gatedPattern";
import {
  lastDayLongPast,
  lastOtherDay,
  lossDays,
  mayBeInForce,
  type StatedDays,
} from "./laterLosses";
import { partClosures } from "./partClosures";
import { periodsForAlert } from "./periods";
import { PLACEHOLDER_ALERT_TITLE } from "./placeholderTitle";
import { calendarCaption, DAY, readableDate } from "./publishedImpactPeriod";
import { apartFromRunning } from "./runningClause";

type Agency = Partial<
  Pick<AgencyManifest, "name" | "shortName" | "modes" | "jurisdiction" | "alertInterpretation">
>;

/** Built on first use, as module evaluation must stay cheap. */
function compile() {
  const ordinal = String.raw`\d{1,2}(?:st|nd|rd|th)`;
  const date = String.raw`(?:${WEEKDAY}|${MONTH}|${HOLIDAY}|christmas|new year|\d{1,2}(?:st|nd|rd|th)?)\b`;
  const calendarDay = String.raw`${MONTH} \d{1,2}(?:st|nd|rd|th)?(?:, \d{4})?`;
  const officeKind = String.raw`(?:customer (?:service|care)|administrati(?:ve|on)|business)`;
  const offices = String.raw`(?:(?:${officeKind} )?offices?|${officeKind} (?:cent(?:er|re)s?|counters?))`;
  const closing = String.raw`(?:${offices}|lobb(?:y|ies)|customer (?:service|care)|call cent(?:er|re)s?)`;
  const statedDay = String.raw`(?:${FIXED_HOLIDAY}|(?:${WEEKDAY}, )?${calendarDay})(?: \((?:${WEEKDAY}, )?${calendarDay}\))?`;
  const hours = String.raw`\d{1,2}(?::\d{2})? ?[ap]\.?m\.?`;
  const period = String.raw`${MONTH} \d{1,2} ?[-\u2013\u2014] ?(?:${MONTH} )?\d{1,2}, \d{4}`;
  const namedDay = String.raw`(?:${statedDay}|${FIXED_HOLIDAY}, (?:${calendarDay}|\d{1,2}/\d{1,2}))`;
  const ownDay = String.raw`(?:(?:${FIXED_HOLIDAY},? )?(?:${WEEKDAY},? )?${calendarDay}|${FIXED_HOLIDAY})`;
  const clock = String.raw`(?:about )?\d{1,2}(?::[\do]{2})? ?[ap](?:m|\.m\.?)`;
  return {
    /** A day with no service, joined to the sentence before it. */
    joinedLoss: /^(?<head>.+?), (?:and )?with (?<loss>no service on .+)$/iu,
    /** Shorter hours on one day, listed before a day with no service. */
    shortHours: new GatedPattern(
      /^(?:reduced|limited|modified) /iu,
      String.raw`^(?<head>(?:reduced|limited|modified) (?:hours(?: of service)?|service|schedule) on ${statedDay}),(?: and)? (?<loss>no service on ${statedDay})$`,
      "iu",
    ),
    /** A day without service between the evening it stops and the day it is back. */
    stopBetween: new GatedPattern(
      / service at .*, there will be no /iu,
      String.raw`^(?<head>we will (?:be stopping|stop) service at ${clock} on (?:${WEEKDAY},? )?${calendarDay}), there will be no services? (?:running )?on (?<day>(?:${WEEKDAY},? )?${calendarDay})(?: and (?<resume>we will resume service on ${WEEKDAY}(?: at ${clock})?))?$`,
      "iu",
    ),
    /** The whole service closing early on one day, then for all of the next, as one subject does. */
    earlyThenClosed: new GatedPattern(
      / clos(?:e|es|ing) .* closed /iu,
      String.raw`^(?<subject>.+?) (?:will (?:close|be closing)|closes?)(?: early)? at (?<time>${hours}|noon) on (?<eve>${namedDay}),? and (?:will )?be closed (?:all day )?on (?<day>${namedDay})$`,
      "iu",
    ),
    /** A closed day whose clause says again that nothing runs. */
    closedAndLost: new GatedPattern(
      / closed .*(?:\bno | not )/iu,
      String.raw`^(?<head>[^.;:]{1,80}? (?:will be|is|are) closed) (?:on )?(?<days>${ownDay}(?: and (?:on )?${ownDay})?),? and (?<loss>(?:there will be )?no (?:(?:bus|transit|public) )*services?(?: will (?:operate|run))?|buses will not (?:operate|run))$`,
      "iu",
    ),
    /** A closed day of the agency's own, joined to another sentence. */
    joinedClosure: new GatedPattern(
      / and .* closed /iu,
      String.raw`^(?<head>.+?),? and (?<loss>(?<subject>.{1,60}?)(?:(?: are| is|'re| will be) closed) (?:on )?${statedDay}(?: and (?:on )?${statedDay})?)$`,
      "iu",
    ),
    /** A place or desk before a joined clause, which its "we" may mean instead of the agency. */
    place:
      /\b(?:offices?|lobby|lobbies|counters?|windows?|desks?|kiosks?|booths?|cent(?:er|re)s?|buildings?|facilit(?:y|ies)|headquarters|garages?|depots?|stations?|terminals?|stores?|shops?|outlets?|librar(?:y|ies)|sales?|sold|tickets?|pass(?:es)?|customer|call|phones?|staff)\b/iu,
    /** Wording before a joined clause that may make it depend on something. */
    condition:
      /\b(?:if|unless|when\w*|should|may|might|could|would|whether|pending|tentative\w*|possibl[ey]|in case|provided|depend\w*|until|not|no)\b/iu,
    /** A closure that may not happen closes nothing. */
    conditional:
      /\b(?:if|when(?:ever)?|unless|should|whether|in case|in the event|depend(?:s|ing) on|(?:weather|conditions) permitting)\b/iu,
    /** The only wording that may stand before it: a service ending early one day. */
    earlyEnd: new GatedPattern(
      / (?:end|stop)s? /iu,
      String.raw`^(?<subject>.+?) (?:will )?(?:end|stop)s?(?: early)? at (?:\d{1,2}(?::\d{2})? ?[ap]\.?m\.?|noon|midnight) on (?:${WEEKDAY}, )?(?:${FIXED_HOLIDAY}|${calendarDay})(?: \((?:${FIXED_HOLIDAY}|(?:${WEEKDAY}, )?${calendarDay})\))?$`,
      "iu",
    ),
    /** A clock time's full stop that the next word shows ends no sentence. */
    clockStop: /(?<=\d ?[ap])\.m\.(?= (?:on|until) )/giu,
    /** A part of a notice that starts with its own day, as in "12/25 - Buses do not run." */
    label: /(?<!\S)(?=\d{1,2}\/\d{1,2} ?[-\u2013\u2014:] )/u,
    labelled: /^(\d{1,2})\/(\d{1,2}) ?[-\u2013\u2014:] ((?!\d)[^]*)$/u,
    cityBullet: new GatedPattern(
      /^[\u2022*-] .* will not /iu,
      String.raw`^[\u2022*-] (?<services>[^.;:]{1,80}?) will not (?:be in service|operate|run) (?:on )?(?<days>${MONTH} \d{1,2}(?:, \d{4})?(?:,? (?:and|&) ${MONTH} \d{1,2}(?:, \d{4})?)?)\.?$`,
      "iu",
    ),
    cityIntro: /\bservice (?:adjustments|changes) will be in effect:$/iu,
    transitWord:
      /\b(?:bus(?:es)?|transit|routes?|lines?|shuttles?|trolleys?|trains?|rail|rid(?:es?|ers?|ing)|passengers?|paratransit|dial-a-ride|services?|stops?|fares?|trips?)\b/u,
    /** A salutation to the agency's own riders, with any "please be aware that" after it. */
    greeting:
      /^(?:(?:attn|attention):? (?:all )?|dear (?:all )?)(?<owner>(?:[\p{L}&'-]+ ){0,6}?)(?:passengers|riders|customers)[:,] +(?:please be (?:aware|advised) that +)?/iu,
    /** A holiday named over the salutation of the notice that dates it. */
    greetingHeading:
      /^holiday schedule: (?:christmas(?: eve| day)?|new year['\u2019]?s(?: eve| day)?)[ \t]*\r?\n(?=dear )/imu,
    joined:
      /(?:\b(?:from|to|through|thru|until|till|and|or|after|before|by)|[&,\u2013\u2014-])\s*$/iu,
    titleDays: new RegExp(
      String.raw`\b(?<month>${MONTH})\.? (?<dates>\d{1,2}(?:(?: ?(?:&|,|and) ?)\d{1,2})*)(?![\d/]| ?[-\u2013\u2014])`,
      "giu",
    ),
    /** Numeric days in a title, where a dash joins the first and last of them. */
    titleNumericDays:
      /(?<![\d/])(?<month>\d{1,2})\/(?<dates>\d{1,2}(?: ?(?:&|,|and|[-\u2013\u2014]) ?\d{1,2}(?![\d/]))*)(?:, (?<year>\d{4}))?(?![\d/])/giu,
    /** A date in a title, with its weekday and year. */
    titleDate: new RegExp(
      String.raw`(?:\b${WEEKDAY},? )?(?:\b(?<month>${MONTH})\.? (?<date>\d{1,2})(?:st|nd|rd|th)?(?:, \d{4})?|(?<![\d/.])(?<numericMonth>\d{1,2})[/.](?<numericDate>\d{1,2})(?:[/.](?:\d{4}|\d{2}))?)(?![\d/.])`,
      "giu",
    ),
    titleHolidays: new RegExp(String.raw`\b${FIXED_HOLIDAY}\b`, "giu"),
    /** One holiday's eve and day named together, as in "New Years Eve & Day". */
    eveAndDay: /\b(?<holiday>christmas|new year'?s) eve (?:&|and) day\b/giu,
    /** Wording that a labelled day may lose service, unless only named routes or offices do. */
    lossWord:
      /\b(?:no|not|never|none|without|\w+n't|clos\w*|suspen\w*|cancel\w*|ceas\w*|halt\w*)\b/iu,
    /** Wording beside read closures that may state another loss, so the notice keeps its rating. */
    otherLoss:
      /\b(?:no|not|never|none|without|cannot|\w+n't|clos\w*|suspen\w*|cancel\w*|ceas\w*|halt\w*|paus\w*|shut(?!tle)\w*|stop(?:s|ped|ping)? (?:run|operat)\w*|strikes?|detour\w*|emergency|out of service|unavailable|off the roads?|until further notice|indefinite\w*|immediately|today|tonight|now|currently)\b/iu,
    /** Service that runs, but less of it. */
    changed:
      /\b(?:reduced|limited|modified|early|end(?:s|ing)? (?:service )?at|until \d|not? [^.;]*\bafter (?:\d[\d:]*(?: ?[ap]\.?m)?|noon)|(?:saturday|sunday|weekend) (?:service|schedule|level))\b/iu,
    routeLoss: /^no routes? [\p{L}\p{N}]{1,4}(?:(?:,| &| and) [\p{L}\p{N}]{1,4})* service$/iu,
    officeClause:
      /^(?:(?:all|our|the) )?(?:offices?|csc|customer service(?: cent(?:er|re)s?)?)(?: ?(?:&|and) ?(?:offices?|csc|customer service(?: cent(?:er|re)s?)?))*(?: (?:are|will be))? closed$/iu,
    lossClause: /^(?:all )?(?:buses|bus service|service) (?:do|does|will) not (?:run|operate)$/iu,
    noService:
      /^(?:there (?:will be|is|are) )?no (?<what>(?:[\p{L}&'-]+,? )*)services?(?: (?:at all|in operation|will (?:operate|run)))?$/iu,
    /** Service of no kind, or of the agency's buses along with every other kind it names. */
    anyService:
      /^(?:(?:(?:bus|public|transit) ){0,2}|fixed-route (?:bus )?|(?:bus|transit)(?:(?:,|,? (?:and|or)) (?:paratransit|handydart|streetcar|trolley|microtransit|on-demand|dial-a-ride))+ )$/iu,
    closedAgency: /^(?<subject>.+?) (?:(?:will be|is|are) )?closed$/iu,
    /** A brand written as one word, which stands for the agency without its city. */
    brand: /(?<= )\p{Lu}\p{Ll}+\p{Lu}\p{L}*$/u,
    /** One heading over several days, each with its weekday, date and holiday. */
    dayList: new GatedPattern(
      / closed .*on the following (?:day|date)/iu,
      String.raw`(?<subject>(?:[\p{L}&'-]+ ){1,5})will be closed(?: and no services? will (?:operate|run))? on the following (?:days?|dates)(?: in observance of [\p{L}' ]{1,40})?: (?<days>(?:(?:- )?${WEEKDAY}, ${MONTH} \d{1,2}(?:, \d{4})?(?: ?[-\u2013\u2014] ?| )${FIXED_HOLIDAY}(?:[ ,;]+|$))+)(?<rest>[^\r\n]*)`,
      "giu",
    ),
    listedDay: new RegExp(
      String.raw`(?<date>${WEEKDAY}, ${MONTH} \d{1,2}(?:, \d{4})?)(?: ?[-\u2013\u2014] ?| )(?<holiday>${FIXED_HOLIDAY})`,
      "giu",
    ),
    /** Rows under this heading are the exceptions to the wording above it. */
    exceptionList: new GatedPattern(
      / exceptions:/iu,
      String.raw`^(?<before>[^]*?)^(?:please )?(?:note )?the following holiday (?:service )?(?:schedule )?exceptions:[ \t]*\n(?<rows>(?:(?:[-*\u2022][ \t]*)?(?:${WEEKDAY},? )?${MONTH} \d{1,2}(?:st|nd|rd|th)?(?:, \d{4})? ?\| ?[^\n|]+(?:\n|$))+)`,
      "imu",
    ),
    /** Wording about what a ride costs. */
    fare: /\b(?:fares?|free (?:rides?|(?:access|service)\b)|free-fare|identification cards?)\b/iu,
    /** Wording that says more than a fare, so a sentence with it is never only about one. */
    beyondFare:
      /\b(?:operat\w*|runs?|running|(?:re)?open\w*|clos\w+|cancel\w*|suspen\w*|resum\w*|extend\w*|chang\w*|except\w*|unless|however|but|although|instead|only|limited|reduced|modified|regular\w*|normal\w*)\b/iu,
    /** A category that covers every route. */
    allRoutes: /^all routes$/iu,
    /** A heading over dated rows that covers everything the agency runs. */
    agencyHeading: /^(?<subject>.+) will (?:operate|run) ?:$/iu,
    /** A caption of the days a notice is posted for. */
    postedRange: /^(\d{1,2}\/\d{1,2}\/\d{2}) ?[-\u2013\u2014] ?(\d{1,2}\/\d{1,2}\/\d{2})$/u,
    allOf: /^all (?<name>.+?)(?: fixed(?:[- ]route)?)? (?:services?|routes|buses|lines)$/iu,
    /** What may stand before a closure without changing it: a label, a holiday, or both. */
    opening: new GatedPattern(
      /^[^:,]*(?:: |\bobserv|\bhono|\brecognition|\bcelebration)/iu,
      String.raw`^(?:(?:(?:${HOLIDAY}|new year|holiday|service|schedule|closure|closing|transit|bus) ){1,5}(?:announcement|notice|alert|update|reminder|advisory): )?(?:in (?:observance|recognition|celebration|honou?r) of (?:the )?(?:${HOLIDAY}|new year|holidays?)(?: (?:and|&) (?:${HOLIDAY}|new year))?(?: holidays?)?, )?(?=\S)`,
      "iu",
    ),
    /** A named holiday set off by a dash from its own weekday and date. */
    dashedHoliday: new GatedPattern(
      / (?:eve|day) [-\u2013\u2014] /iu,
      String.raw`\b(?<holiday>${FIXED_HOLIDAY}) [-\u2013\u2014] (?=${WEEKDAY}, ${MONTH} \d)`,
      "giu",
    ),
    /** Offices that close along with the service add nothing to its loss. */
    closedOffices:
      /(?<=^there (?:will be|is|are) no (?:[\p{L}&'-]+ ){0,4}service),? and (?:(?:the|our) )?(?:[\p{L}&'-]+ ){0,3}offices? will (?:also )?be closed(?= on )/iu,
    /** Offices that close beside a loss whose days come first. */
    officesClosed:
      /(?<=\bthere (?:will be|is|are) no (?:(?:bus|transit|public) ){0,2}service),? and (?:(?:all|our|the) )?administrative offices (?:are|will be) closed(?=[.!]?$)/iu,
    /** Offices alone, checked against the agency's own name, on days they give or none. */
    ownOffices: new GatedPattern(
      / closed\b/iu,
      String.raw`^(?:(?:all|the|our|its) ){0,2}(?<owner>(?:[\p{L}&'-]+ ){0,8}?)${closing}(?:(?:, (?:and )?| (?:and|&) )(?:the |our )?${closing})*(?: (?:will (?:also )?be|is|are))? closed(?: on ${statedDay}(?: and (?:on )?${statedDay})?)?$`,
      "iu",
    ),
    /** A label alone on the line above a closure. */
    openingLabel:
      /^(?:(?:christmas|new year(?:'?s)?|thanksgiving|eve|day|holiday|service|schedule|closure) ){1,5}(?:announcement|notice|alert|update|reminder|advisory):$/iu,
    /** What a closure of every route also covers, which narrows nothing. */
    alsoClosed: /(?<=^all [^,.;:]{1,40}),? including [^.;:]{1,80},(?= (?:will be|are) closed\b)/iu,
    closedFor: new GatedPattern(
      / closed for /iu,
      String.raw`(?<= closed) for (?:the )?(?:${HOLIDAY}|new year|holidays?)(?: holidays?)?(?=,? (?:on )?(?:${WEEKDAY}|${MONTH})\b)`,
      "iu",
    ),
    /** An opening line that only says a holiday notice follows. */
    announcement:
      /^(?<subject>.+) announces (?:schedule|service) changes for the (?:\d{4} )?holidays?(?: season)?$/iu,
    /** A caption of the routes a notice is posted under. */
    routesCaption:
      /^routes?(?: affected)?: (?<routes>[\p{L}\p{N}]{1,4}(?:(?:, ?| & | )[\p{L}\p{N}]{1,4})*)$/iu,
    /** A caption of the day a notice took effect. */
    effectiveDate: /^effective date: (\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})$/iu,
    /** A heading over each route's hours on the day named before it. */
    hoursHeading: /^the (?:full )?(?:service )?schedule is as follows:$/iu,
    /** A row that only says when a route's buses run, and what follows its last trip. */
    hoursRow: new GatedPattern(
      / will (?:operate|run|end) /iu,
      String.raw`^[\p{L}\p{N} ]{1,40} will (?:(?:operate|run) (?:until ${clock}|as scheduled)|end at ${clock})(?:, with the last (?<trips>.+))?$`,
      "iu",
    ),
    /** Wording that service ends, which may be for good or on any day. */
    ending:
      /\b(?:end(?:s|ed|ing)?|done|finish\w*|conclud\w*|terminat(?:e|es|ed|ing)|stopped|stopping)\b/iu,
    /** What leaves the rest of the day running. */
    endsEarly: new RegExp(String.raw`\bearl(?:y|ier)\b|${clock}|\b(?:noon|midnight)\b`, "iu"),
    /** A row of the place and time one bus stops for the day, which never closes another day. */
    lastStop: new RegExp(
      String.raw`^(?:(?<block>\d{1,2}(?:-\d{1,2}){1,3})|(?:\p{L}+ ){1,3}route)(?<place> (?:stops? )?(?:at )?[\p{L}\p{N}.& ]{2,40}?)(?<time>(?: at)? ${clock})?$`,
      "iu",
    ),
    /** The days a weekly timetable under it covers, as in "December 19 \u2013 24, 2026". */
    hoursPeriod: new GatedPattern(
      /\d ?[-\u2013\u2014] ?.*\d{4}$/u,
      String.raw`^${period}(?:,? (?:and|&) ${period})*$`,
      "iu",
    ),
    /** A row of that timetable: a label, its weekdays, and their hours or none. */
    hoursTableRow: new GatedPattern(
      /(?:day|mon|tue|wed|thu|fri|sat|sun)\b.*(?:\d ?[ap]\.?m|\bno service\b)/iu,
      String.raw`^(?:(?!(?:no|not|closed|on|from|until|before|after|except)\b)[\p{L}'\u2019]+ ){0,3}${WEEKDAY}(?: ?(?:[-\u2013\u2014]|and|&) ?${WEEKDAY})? (?:${hours} ?[-\u2013\u2014] ?${hours}(?: every \d{1,2} (?:hours|minutes))?|no service)$`,
      "iu",
    ),
    /** A title that says whose timetable it heads. */
    operatingHoursTitle: /^(?<subject>.+?) hours of operation$/iu,
    /** A title that only says what kind of notice this is. */
    plainTitle: /^(?:(?:no|modified) service|(?:global - )?all routes - \d+ alerts?)$/iu,
    /** Days that run together within one month. */
    monthRange: new GatedPattern(
      /\d ?[-\u2013] ?\d/u,
      String.raw`\b(?<month>${MONTH}) (?<first>\d{1,2}) ?[-\u2013] ?(?<last>\d{1,2})(?![\d/])`,
      "giu",
    ),
    /** The days a title's holidays span. */
    titleSpan: new GatedPattern(
      /\d to /iu,
      String.raw` ${MONTH}\.? \d{1,2}, \d{4} to ${MONTH}\.? \d{1,2}, \d{4}$`,
      "iu",
    ),
    numericDay: new GatedPattern(
      / \d{1,2}\/\d/u,
      String.raw`\b${WEEKDAY},? \d{1,2}/\d{1,2}/(?:\d{4}|\d{2})\b`,
      "giu",
    ),
    /** A caption of the days and times a notice is posted for. */
    postedTimes: new GatedPattern(
      /^\d.* through \d/iu,
      String.raw`^(?<first>\d{1,2}/\d{1,2}/\d{4}) \d{1,2}:\d{2} ?[ap]m through (?<last>\d{1,2}/\d{1,2}/\d{4}) \d{1,2}:\d{2} ?[ap]m$`,
      "iu",
    ),
    /** A caption of the last day a notice is posted for. */
    effectiveUntil: /^effective until (\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2}):$/iu,
    /** A title that only says a holiday's service ends early. */
    earlyTitle: new GatedPattern(
      /\bearly service /iu,
      String.raw`^(?:${HOLIDAY} )?(?:half ?- ?day )?early service (?:termination|end(?:ing)?)$`,
      "iu",
    ),
    /** A line with only a weekday and its date, which heads the lines under it. */
    dateHeading: new GatedPattern(
      /^(?:mon|tue|wed|thu|fri|sat|sun).* \d/iu,
      String.raw`^(?<weekday>${WEEKDAY}),? (?:(?<month>\d{1,2})/(?<day>\d{1,2})/(?<year>\d{4}|\d{2})|(?<named>${calendarDay})(?:, (?<holiday>${FIXED_HOLIDAY}|day before christmas))?):?$`,
      "iu",
    ),
    /** A line that heads the times of one holiday, as in "Christmas Eve Schedule - December 24". */
    scheduleHeading: new GatedPattern(
      / (?:schedule|hours)\b.*\d/iu,
      String.raw`^(?<holiday>${FIXED_HOLIDAY}) (?:service )?(?:schedule|hours) ?[-\u2013\u2014:] ?(?<named>${calendarDay})$`,
      "iu",
    ),
    /** A line with only a date, which heads its lines when the notice has more than one. */
    bareDate: new RegExp(
      String.raw`^(?<day>${MONTH}\.? \d{1,2}(?:st|nd|rd|th)?(?:, \d{4})?):?$`,
      "iu",
    ),
    /** The whole of what a dated section says when nothing runs, with or without the offices. */
    sectionLoss:
      /^(?:(?:(?:all|our|the) )?(?:administrative )?offices? (?:is|are|will be) closed and )?there (?:is|are|will be) (?<loss>no (?:(?:bus|transit) )?service)$/iu,
    sectionOffice:
      /^(?:(?:all|our|the) )?(?:administrative )?offices? (?:(?:is|are|will be) )?closed(?: ?[-\u2013\u2014] ?(?:federal |state )?holiday)?$/iu,
    /** A line that heads the routes running, or not, on one day. */
    routesHeading: new GatedPattern(
      /^routes \(/iu,
      String.raw`^routes \((?:in|not)\)(?: in)? service on (?<weekday>${WEEKDAY}),? (?<named>${calendarDay})$`,
      "iu",
    ),
    /** Offices and a transit centre that close with every service add nothing to the loss. */
    closedCentre:
      /(?<=\bservices will not (?:be )?(?:operate|run|operating|running)),? and (?:all |our |the )?offices(?: and the (?:[\p{L}&'-]+ ){0,3}transit cent(?:er|re))? will (?:also )?be closed(?= on )/iu,
    /** A trailing reason that names no day. */
    observance: /,? in observance of (?:the )?(?:related )?holidays(?=[.!]?$)/iu,
    /** A title that only names the agency's holiday schedules. */
    holidaySchedules: /^(?<subject>.+?) holiday schedules?$/iu,
    /** A date alone, as when a notice was posted. */
    dateAlone: new RegExp(String.raw`^(?<date>${MONTH} \d{1,2}, \d{4})$`, "iu"),
    /** Page furniture and pointers that state nothing about service. */
    pointer:
      /^(?:close (?:banner|alert|notice|message)|if you have any questions,? please (?:contact|call) [\p{L} ]+(?: at)?|please (?:find|see|view|refer to) the (?:[\p{L}]+ )?(?:schedules?|tables?) below(?: for [\p{L} ]{1,40} information)?|(?:for )?more info(?:rmation)? ?:?|(?:(?:please )?see (?:the )?)?(?:specifics|(?:more )?details)(?: at)? ?:?|view the (?:[\p{L}]+ ){1,5}below for the last departure times? of each route that is ending service early)$/iu,
    /** Two eves named in short, with both dates beside them. */
    twoEves:
      /\bchristmas (?:and|&) (?=new year'?s eve ?\( ?december 24(?:th)?,? (?:and|&) (?:december )?31(?:st)? ?\))/giu,
    /** The kind of schedule a dated sentence runs, not another day. */
    schedule: new RegExp(
      String.raw`\b(?:weekday|weekend|${WEEKDAY}) (?:level )?(?:service|schedules?)\b`,
      "giu",
    ),
    lateRun:
      /(?:\buntil |\bextended to |\d ?[ap]\.?m\.? ?[-\u2013] ?)(?<hour>[1-6])(?::(?<minute>[0-5]\d))? ?a(?:m\b|\.m\.)/iu,
    subject:
      /^(?<subject>.+) will not (?:(?:be )?(?:operate|run|operating|running)|(?:operate|provide) (?:(?:bus|transit|public) )?service)$/iu,
    everything:
      /^(?:we|(?:the )?buses|(?:all )?(?:bus|transit) services?|all (?:(?:of )?our )?(?:(?:bus|transit|fixed[- ]route) )?(?:routes|services?|buses|lines)(?: and (?:routes|services|buses))?|all (?:(?:of )?our )?fixed routes)$/iu,
    /** A time that bounds only its own day, as in "no trips after 8 p.m. on December 24". */
    dayTime: new RegExp(
      String.raw`\b(?:after|before) (?:about )?(?:\d{1,2}(?::\d{2})? ?[ap](?:\.m\.|m\b)|noon\b)(?= (?:on )?(?:(?:${WEEKDAY}|${MONTH}|${HOLIDAY})\b|\d{1,2}/\d))`,
      "giu",
    ),
    /** Links, phone numbers, clock times and greetings, whose words and digits state no day. */
    aside: new RegExp(
      [
        String.raw`https?://\S+|\b(?:[\w-]+\.)+(?:com|org|net|gov|us)\b\S*`,
        String.raw`(?:\+?1[ .-]?)?\(?\b\d{3}\)?[ .-]\d{3}[ .-]\d{4}\b(?: #\d{1,4}\b)?`,
        String.raw`\b\d{1,2}(?::\d{2})? ?[ap](?:m\b|\.m\.)|\b\d{1,2}:\d{2}\b`,
        String.raw`\bholiday service changes?\b|\bdue to the holidays?\b`,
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
    part: /\b(?:routes?|stops?|lines?|stations?|terminals?|cent(?:er|re)s?|offices?|lobby|counters?|garage|shuttles?|trolleys?|paratransit|dial-a-ride|on-demand|micro(?:transit| ?bus)|express|trips?)\b/iu,
    /** Service wording with no date of its own may be about the closed day. */
    undated:
      /\b(?:operat\w*|runs?|running|serv(?:e|es|ed|ing)|(?:re)?open\w*|clos\w+|available|provid\w*|resum\w*|continu\w*|still|extend\w*|cancel\w*|postpon\w*|reschedul\w*|chang\w*|except\w*|exclud\w*|unless|however|but|although|instead|only|limited|reduced|modified|normal\w*|regular\w*|no|not|never|cannot|\w+n't|may|might|if|pending|tentative\w*|subject|correction|today|tonight|tomorrow|now|currently)\b/iu,
  };
}
let compiled: ReturnType<typeof compile> | undefined;

/** The letters an agency goes by, undefined for a single word. */
function initials(name: string): string | undefined {
  const words = key(name).replace(/^the /u, "").split(" ");
  return words.length > 1 ? words.map((word) => word[0]).join("") : undefined;
}
const normalizedName = (name: string) => key(name).replace(/^the | (?:authority|district)$/gu, "");

/** Says "we" for an agency whose own name would read as two sentences or two services. */
const withoutSplitName = (text: string, { name = "" }: Agency): string =>
  /[^\p{L}\p{N} ]| and /u.test(name) ? text.replaceAll(`${name} will `, "We will ") : text;

const ownNames = ({ name, shortName, alertInterpretation }: Agency) => [
  name,
  shortName,
  ...(alertInterpretation?.closureNames ?? []),
];

/** True for one of the agency's names, or one of several words before "Transit" ("El Metro Transit"). */
const isNamed = (own: string, words: string): boolean => {
  const [name, named] = [normalizedName(own), normalizedName(words)];
  return name === named || (name.includes(" ") && named === `${name} transit`);
};

/** True when the words name the agency, or the agency along with another. */
function namesAgency(words: string, agency: Agency): boolean {
  const { brand, part } = compiled!;
  const names = plain(words).split(/,? (?:and|&) (?:the )?|, /iu);
  // After a comma, a route or a place may be all that the sentence is about.
  if (words.includes(",") && names.some((named) => part.test(named) || /\d/u.test(named)))
    return false;
  return [plain(words), ...names].some((named) =>
    ownNames(agency).some(
      (own) =>
        own &&
        (isNamed(own, named) ||
          key(brand.exec(own)?.[0]) === key(named) ||
          initials(own) === key(named) ||
          initials(named) === key(own)),
    ),
  );
}

/** True only for the agency's own name, with nothing beside it. */
const isOwnName = (words: string, agency: Agency): boolean =>
  ownNames(agency).some((own) => own && isNamed(own, words));

/** A title without any of `closureNames`, as "Shuttle Closure" says no more than "Closure". */
function withoutClosureNames(title: string, { alertInterpretation }: Agency): string {
  const names = alertInterpretation?.closureNames?.map((name) =>
    escaped(name.replace(/^the /iu, "")),
  );
  return names
    ? plain(
        title.replace(
          new RegExp(
            String.raw`(?<![\p{L}\d])(?:the )?(?:${names.sort((a, b) => b.length - a.length).join("|")})(?![\p{L}\d])`,
            "giu",
          ),
          " ",
        ),
      )
    : title;
}

/** What a title says after the agency's own name. */
function withoutOwnName(title: string, { name, shortName }: Agency): string {
  const own = [name, shortName].find((entry) => entry && key(title).startsWith(`${key(entry)} `));
  return own ? title.slice(plain(own).length + 1) : title;
}

/** Leaves out the agency's name set before a title by a bar, as in "FT | No service Christmas Day". */
function withoutOwnLabel(title: string, agency: Agency): string {
  const named = plain(title);
  const rest = withoutOwnName(named, agency);
  return rest !== named && rest.startsWith("| ") ? rest.slice(2) : named;
}

/** What an agency's name may stand before, as in "no Fictional Transit bus service". */
const ownBuses = /(?<=\S) (?:bus services?|bus ?$|buses$|services$)/iu;

/** True for words such as "all routes" or "all FT lines", or the agency's name alone. */
function namesWholeService(words: string, agency: Agency): boolean {
  // Where buses run beside trains, "all lines" may be the trains alone, and "all buses" are a part.
  if (/\blines$/iu.test(words) && (agency.modes?.length ?? 1) > 1) return false;
  if (agency.modes?.some((mode) => mode !== "bus") && /\bbus(?:es)?\b/iu.test(words)) return false;
  const { everything, allOf } = compiled!;
  const all = allOf.exec(words)?.groups?.name;
  return (
    everything.test(words) ||
    namesAgency(all ?? words, agency) ||
    namesAgency(words.replace(ownBuses, ""), agency) ||
    (all !== undefined && namesAgency(all.replace(ownBuses, ""), agency))
  );
}

/** True only for wording that covers everything the agency runs. */
function isWholeService(core: string | undefined, agency: Agency): boolean {
  if (!core) return false;
  // Other modes may still run while buses don't.
  if (agency.modes?.some((mode) => mode !== "bus") && /\bbus(?:es)?\b/iu.test(core)) return false;
  const { noService, anyService, closedAgency, subject } = compiled!;
  if (/^we(?:'re| are| will)\b/iu.test(core)) return true;
  const what = noService.exec(core)?.groups?.what;
  // "No Ours or Theirs service" stops ours, whatever else it names.
  if (what !== undefined)
    return (
      anyService.test(what) ||
      what.split(/ or /iu).some((one) => namesAgency(one.replace(ownBuses, ""), agency))
    );
  const closed = closedAgency.exec(core)?.groups?.subject;
  const service = closed && serviceWithOffices(closed);
  if (
    service &&
    (namesWholeService(service, agency) ||
      namesAgency(service.replace(/ (?:bus )?services?$/iu, ""), agency))
  )
    return true;
  const named = closed ?? subject.exec(core)?.groups?.subject;
  if (named === undefined) return false;
  return namesWholeService(named, agency);
}

/** True when only offices close, which the agency shares with its city. */
function closesSharedOffices(core: string | undefined, agency: Agency): boolean {
  const closed = core && compiled!.closedAgency.exec(core)?.groups?.subject;
  const sharer = closed && officeSharer(closed);
  return !!sharer && !isOwnName(closed, agency) && namesAgency(sharer, agency);
}

/** True when a sentence closes only offices, whoever's they are, so it says nothing of service. */
function closesOffices(core: string | undefined, agency: Agency): boolean {
  const closed = core && compiled!.closedAgency.exec(core)?.groups?.subject;
  return !!closed && isOffices(withoutOwnName(plain(closed).replace(/^the /iu, ""), agency));
}

/** The days a sentence closes offices or everything the agency runs, and nothing in between. */
function wholeClosedDays(
  sentence: string,
  publication: Publication,
  agency: Agency,
  now: number,
): readonly number[] {
  const { conditional, range } = compiled!;
  if (conditional.test(sentence) || range.test(sentence)) return [];
  const read = splitClosedDays(sentence, now).map((one) => {
    const closed = readSentence(one, publication, ["closed"]);
    if (typeof closed !== "object") return [];
    const isClosing =
      closesOffices(closed.core, agency) ||
      closesSharedOffices(closed.core, agency) ||
      isWholeService(closed.core, agency);
    return isClosing ? closed.days : [];
  });
  return read.every((days) => days.length > 0) ? read.flat() : [];
}

/** True when the words name the agency's whole service, and no route, stop, day type or place. */
function isAgencyService(subject: string, agency: Agency): boolean {
  const { part, everything } = compiled!;
  // "Fixed-route" describes the agency's buses and names no route.
  const bare = subject.replace(/ fixed[- ]route\b/giu, "");
  if (part.test(bare) || /\d/u.test(bare)) return false;
  if (agency.modes?.some((mode) => mode !== "bus") && /\bbus(?:es)?\b/iu.test(bare)) return false;
  if (everything.test(subject) || /^(?:all )?services?$/iu.test(subject)) return true;
  const named = bare.replace(/ (?:services?|routes|buses)$/iu, "").replace(/^all /iu, "");
  return namesAgency(named, agency);
}

const escaped = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** Reads "no Regular Route on Friday" as the service of that name. */
function withServiceNames(text: string, { alertInterpretation }: Agency): string {
  const names = alertInterpretation?.closureNames?.map(escaped).join("|");
  return names
    ? text.replace(
        new RegExp(String.raw`\bno (?:service for (?:the )?)?(?<name>${names}) (?=on )`, "giu"),
        "no $<name> service ",
      )
    : text;
}

/** Drops a salutation, unless it is to the riders of a route or of another agency. */
const withoutGreeting = (text: string, agency: Agency): string =>
  text
    .replace(compiled!.greetingHeading, "")
    .split(/\r?\n/u)
    .map((line) =>
      line.replace(compiled!.greeting, (greeting, ...match) => {
        const { owner } = match.at(-1) as { owner: string };
        return !owner || isOwnName(owner.trim(), agency) ? "" : greeting;
      }),
    )
    .join("\n");

/** Drops a caption over the names of nearly every route, which a page may run together. */
const withoutRouteCaption = (text: string, { alertInterpretation }: Agency): string =>
  text.replace(/^affected routes:[ \t]*\n(?<names>.+)$/imu, (caption, names: string) => {
    const lineIds = [...(alertInterpretation?.lineIds ?? [])].sort((a, b) => b.length - a.length);
    let rest = names.toUpperCase();
    let found = 0;
    for (const id of lineIds) {
      if (!rest.includes(id.toUpperCase())) continue;
      found += 1;
      rest = rest.replace(id.toUpperCase(), " ");
    }
    const isNamesAlone = rest.split(/[\s,]+/u).every((left) => left.length <= 3);
    return lineIds.length > 1 && found >= lineIds.length * 0.75 && isNamesAlone ? "" : caption;
  });

/** Gives each holiday of the agency's standing list its nearest day. */
function withoutStandingLists(text: string, agency: Agency, now: number): string {
  return text
    .split(/\r?\n/u)
    .flatMap((line) => {
      // The full stop of "Jr." would end the sentence.
      const stated = plain(line).replace(/\bjr\. (?=day\b)/giu, "Jr ");
      const label = agency.alertInterpretation?.closedHolidaysLabel;
      const bare =
        label && key(stated).startsWith(`${key(label)}: `)
          ? `${agency.name} does not operate on the following holidays${stated.slice(label.length)}`
          : stated;
      if (!/\b(?:do(?:es)?|will) not (?:operate|run|provide)\b/iu.test(bare)) return [line];
      const sentences = sentencesOf(bare);
      const lists = sentences.map((sentence) => {
        const listed = standingList(sentence, now, agency.jurisdiction?.country);
        return listed &&
          !compiled!.conditional.test(sentence) &&
          isAgencyService(listed.subject, agency)
          ? listed.sentences
          : undefined;
      });
      if (!lists.some(Boolean)) return [line];
      return sentences.flatMap((sentence, index) => lists[index] ?? [sentence]);
    })
    .join("\n");
}

/** The sentence's days without service, where the agency suspends or doesn't provide it on them. */
function suspensionOf(
  sentence: string,
  agency: Agency,
  notice: string,
): readonly string[] | undefined {
  const read = suspendedDays(sentence) ?? headedSuspension(sentence);
  if (read && isAgencyService(read.subject, agency)) return read.sentences;
  const plain = datedSuspension(sentence);
  if (plain?.isUnprovided && sentencesOf(notice).some(namesOtherSchedule)) return undefined;
  return plain && (!plain.subject || isAgencyService(plain.subject, agency))
    ? plain.sentences
    : undefined;
}

/**
 * True when nothing in the notice, its title included, says that "Closed December 25" may be about
 * anything but the agency. Every other sentence must be one known to say nothing of the kind.
 */
function closesAgencyBarely(alert: GenericAlert, text: string, agency: Agency): boolean {
  const { title } = alert;
  if (!/\bclosed\b/iu.test(`${title}\n${text}`) || namesRoutes(alert)) return false;
  const own = [title, ...sentencesOf(text)].map((sentence) =>
    withoutLastStop(withoutOwnName(plain(withoutEmoji(sentence)), agency)),
  );
  if (!own.some((sentence) => bareClosedDays(sentence) !== undefined)) return false;
  return own.every(
    (sentence) =>
      bareClosedDays(sentence) !== undefined ||
      isOwnName(sentence, agency) ||
      (!namesOtherSubject(sentence) &&
        (isHolidayLabel(sentence) ||
          /^holiday (?:closed|closures?|closings?)$/iu.test(sentence) ||
          isResumption(sentence) ||
          GREETING.test(sentence) ||
          isBesideService(sentence) ||
          isSeasonNote(sentence) ||
          isHolidayLine(sentence) ||
          /^\[[^\]]*\]\([^)]*\)$/u.test(sentence))),
  );
}
const GREETING =
  /^(?:happy|merry|season['\u2019]?s greetings|(?:please )?have a|enjoy|we wish|wishing|thank you)\b(?!.*\b(?:clos\w+|open\w*|run\w*|operat\w*)\b)[\p{L}'\u2019&, ]{0,80}$/iu;
const withoutLastStop = (sentence: string) => sentence.replace(/[.!]+$/u, "");

/** Gives a closure that names nobody the agency as its subject. */
const withClosureSubject = (text: string): string =>
  text
    .split(/\r?\n/u)
    .flatMap((line) =>
      /^closed\b|[.!] +closed\b/iu.test(line)
        ? sentencesOf(line).map((sentence) => {
            const days = bareClosedDays(sentence);
            return days ? `We are closed on ${days}.` : sentence;
          })
        : [line],
    )
    .join("\n");

const mayLoseDay = (text: string): boolean =>
  /\b(?:suspend|(?:provided|offered|available|operated) (?:on )?\p{L}|(?:provided|offered|available|operated)[.!]?$)/imu.test(
    text,
  );

/** States each day on which the agency suspends or doesn't provide its service as one without. */
function withoutSuspendedDays(text: string, agency: Agency): string {
  return text
    .split(/\r?\n/u)
    .flatMap((line) => {
      if (!mayLoseDay(line)) return [line];
      return sentencesOf(line).flatMap(
        (sentence) => suspensionOf(sentence, agency, text) ?? [sentence],
      );
    })
    .join("\n");
}

/** Dates a list of the agency's closed holidays, whose title may only say what it lists. */
function holidayClosures(title: string, text: string, agency: Agency, now: number) {
  const isTitleRead =
    /^(?:holiday )?(?:closures?|closings?)(?: for (?:the holidays|christmas(?: (?:and|&) new year'?s?)?))?$/iu.test(
      withoutOwnName(title, agency),
    );
  const country = agency.jurisdiction?.country;
  const label = agency.alertInterpretation?.closedHolidaysLabel;
  // A title that isn't the list's own first line may say which part of the service it is about.
  const isOwnTitle =
    isTitleRead ||
    isHolidayLabel(title) ||
    (label !== undefined && key(title.replace(/ ?:$/u, "")) === key(label)) ||
    key(text).startsWith(key(title.replace(/\s*(?:\u2026|\.{3})$/u, ""))) ||
    /\b(?:(?:the following|these) holidays:|not (?:operate|run) on ?[-\u2013\u2014:]|^no (?:(?:bus|transit) )?service [-\u2013\u2014] .+ closed)$/iu.test(
      title,
    );
  const listed =
    (isTitleRead ? closedHolidays(text, now, country) : undefined) ??
    (isOwnTitle ? listedHolidays(title, text, now, country, label) : undefined);
  return listed && isAgencyService(listed.subject, agency)
    ? listed.sentences.join("\n")
    : undefined;
}

/**
 * Days closed by the one bullet about the agency in its city's holiday notice. No other wording
 * may be about transit, whatever days the city's own offices close.
 */
function cityListClosures(
  title: string,
  text: string,
  publication: Publication,
  agency: Agency,
): ReadonlyMap<number, string> {
  const { cityBullet, cityIntro, transitWord } = compiled!;
  const none = new Map<number, string>();
  const lines = text
    .split(/\r?\n/u)
    .map(plain)
    .filter((line) => line && !/^\[[^\]]*\]\([^)]*\)$/u.test(line));
  const bullets = lines.filter((line) => cityBullet.test(line));
  const { services, days } = cityBullet.exec(bullets.length === 1 ? bullets[0]! : "")?.groups ?? {};
  if (!services || !days) return none;
  const separate = agency.alertInterpretation?.separateServices?.map(key) ?? [];
  const names = services.split(/,? (?:and|&) |, /iu).map((name) => name.replace(/^the /iu, ""));
  if (
    !names.some((name) => isOwnName(name, agency)) ||
    !names.every((name) => isOwnName(name, agency) || separate.includes(key(name)))
  )
    return none;
  const others = lines.filter((line) => line !== bullets[0]);
  const ownNames = [agency.name, agency.shortName, ...separate].filter(Boolean).map(key);
  if (
    !others.some((line) => /^[\u2022*-] /u.test(line)) ||
    [title, ...others].some((line) => {
      const said = key(line.replace(cityIntro, ""));
      return transitWord.test(said) || ownNames.some((name) => said.includes(name));
    })
  )
    return none;
  const sentence = `${services.replace(/^the /u, "The ")} will not be in service ${days}.`;
  const read = days
    .split(/,? (?:and|&) /iu)
    .map((day) => readSentence(`No service on ${day}.`, publication));
  return new Map(
    read.flatMap((reading) =>
      typeof reading === "object" ? reading.days.map((day) => [day, sentence] as const) : [],
    ),
  );
}

/**
 * Days a table excepts from the agency's regular hours. The page around it describes ordinary
 * service, so only the table is read.
 */
function exceptedClosures(
  text: string,
  publication: Publication,
  agency: Agency,
): ReadonlyMap<number, string> {
  const read = exceptedHolidays(text);
  if (!read || !isOwnName(read.subject, agency)) return new Map();
  return new Map(
    read.rows.flatMap(({ holiday, date }) => {
      const day = readSentence(`No service on ${date}.`, publication);
      return typeof day === "object"
        ? day.days.map((one) => [one, `No service on ${holiday}, ${date}.`] as const)
        : [];
    }),
  );
}

const namesRoutes = (alert: GenericAlert): boolean =>
  Boolean(alert.routeIds?.length || alert.lineId) ||
  alert.targets?.some((target) => target.routeId) === true;

/** The feed's own IDs of the routes on these lines. */
function feedRouteIds(
  lines: readonly string[],
  { routeLineMap = {} }: NonNullable<Agency["alertInterpretation"]> = {},
): readonly string[] {
  return lines.flatMap((id) => {
    const mapped = Object.keys(routeLineMap).filter((routeId) => routeLineMap[routeId] === id);
    return mapped.length > 0 ? mapped : [id];
  });
}

/** A holiday on which some of the operator's named areas close, with the routes that stop. */
function areaClosures(
  alert: GenericAlert,
  text: string,
  publication: Publication,
  { alertInterpretation }: Agency,
): ReturnType<typeof closuresExcept> {
  const { lineIds = [], serviceAreas } = alertInterpretation ?? {};
  const none = new Map<number, { sentence: string; routeIds: string[] }>();
  const read = serviceAreas && !namesRoutes(alert) ? areaLosses(text) : undefined;
  if (!read) return none;
  const linesIn = (area: string) =>
    Object.entries(serviceAreas!).find(([name]) => key(name) === key(area))?.[1];
  const stopped = [
    ...read.areas.map(({ area, isClosed }) => (isClosed ? linesIn(area) : linesIn(area) && [])),
    ...read.routes.map(({ area, ids }) => {
      const known = area === undefined ? lineIds : linesIn(area);
      const lines = ids.map((id) => known?.find((line) => key(line) === key(id)));
      return lines.every((line) => line !== undefined) ? lines : undefined;
    }),
  ];
  const day = readSentence(`No service on ${read.day}.`, publication);
  // An area or route that isn't known leaves in doubt which ones stop.
  if (stopped.includes(undefined) || typeof day !== "object") return none;
  const lines = new Set(stopped.flatMap((ids) => ids ?? []));
  const [closed] = day.days;
  if (lines.size === 0 || read.rest.some((line) => mayQualify(line, closed!))) return none;
  const sentence = [...read.areas.filter(({ isClosed }) => isClosed), ...read.routes]
    .map(({ line }) => `${line}.`)
    .join(" ");
  return new Map([
    [closed!, { sentence, routeIds: feedRouteIds([...lines], alertInterpretation) }],
  ]);
}

/** Closed days that leave some routes running, each with the feed's IDs of the routes that stop. */
function closuresExcept(
  alert: GenericAlert,
  text: string,
  publication: Publication,
  { alertInterpretation }: Agency,
): ReadonlyMap<number, { readonly sentence: string; readonly routeIds: readonly string[] }> {
  const { lineIds = [] } = alertInterpretation ?? {};
  const none = new Map<number, { sentence: string; routeIds: string[] }>();
  if (namesRoutes(alert)) return none;
  const sentences = sentencesOf(text);
  const stated = sentences.flatMap((sentence) => {
    const read = lossExcept(sentence);
    return read ? [{ ...read, sentence }] : [];
  });
  const [only] = stated;
  // A route that keeps running must be known, or the ones that stop aren't certain.
  if (!only || stated.length > 1 || !only.kept.every((id) => lineIds.includes(id.toUpperCase())))
    return none;
  const kept = new Set(only.kept.map((id) => id.toUpperCase()));
  const routeIds = feedRouteIds(
    lineIds.filter((id) => !kept.has(id)),
    alertInterpretation,
  );
  if (routeIds.length === 0) return none;
  const days = only.days.map((day) => readSentence(`No service on ${day}.`, publication));
  const read = days.flatMap((day) => (typeof day === "object" ? day.days : []));
  const isDoubted = sentences.some(
    (sentence) => sentence !== only.sentence && read.some((day) => namesDay(sentence, day)),
  );
  if (isDoubted || read.length !== only.days.length) return none;
  const sentence = plain(only.sentence).replace(/^(?:br )+/iu, "");
  return new Map(read.map((day) => [day, { sentence, routeIds }]));
}

/** True for a sentence only about a service that the operator runs beside its network. */
function isSeparateService(sentence: string, { alertInterpretation }: Agency): boolean {
  const names = alertInterpretation?.separateServices?.map(escaped).join("|");
  return (
    !!names &&
    new RegExp(
      `^(?:(?:the )?(?:${names}) will (?:run|operate) (?:as usual|on an? (?:${WEEKDAY}|weekend|holiday|regular) schedule(?: from [\\d: apmnoon.\u2013-]+)?)|there will be no service for (?:the )?(?:${names}) on (?:(?!\\b(?:and|or)\\b)[^.!;])+|(?:on (?:${WEEKDAY}, )?${MONTH} \\d{1,2}(?:, \\d{4})?,? )?(?:there will be )?no (?:${names}) services?(?: on (?:${WEEKDAY}, )?${MONTH} \\d{1,2}(?:, \\d{4})?)?)[.!]?$`,
      "iu",
    ).test(sentence)
  );
}

/** True when a notice polled stop by stop covers every line the agency has. */
function coversEveryLine({ targets }: GenericAlert, { alertInterpretation }: Agency): boolean {
  const { lineIds = [], routeLineMap = {} } = alertInterpretation ?? {};
  const linesOf = (routes: typeof targets) =>
    new Set(routes?.flatMap(({ routeId }) => (routeId ? [routeLineMap[routeId] ?? routeId] : [])));
  const coversAll = (lines: ReadonlySet<string>) => lineIds.every((id) => lines.has(id));
  // One stop with every route may be all that closes.
  return (
    lineIds.length > 1 &&
    targets?.every(({ routeId }) => routeId) === true &&
    coversAll(linesOf(targets)) &&
    !targets.some(({ stopId }) =>
      coversAll(linesOf(targets.filter((one) => one.stopId === stopId))),
    )
  );
}

/** Reads a day with no service apart from the agency's early end that it is joined to. */
function splitJoinedLoss(sentence: string, agency: Agency): readonly string[] {
  const { joinedLoss, joinedClosure, shortHours, condition, place, earlyEnd } = compiled!;
  const stop = compiled!.stopBetween.exec(sentence.replace(/[.!]$/u, ""))?.groups;
  // The evening comes last, so the last trips that follow are read as its hours.
  if (stop)
    return [
      `There will be no service on ${stop.day}.`,
      ...(stop.resume ? [`${stop.resume}.`] : []),
      `${stop.head}.`,
    ];
  const closed = compiled!.closedAndLost.exec(sentence.replace(/[.!]$/u, ""))?.groups;
  // Offices alone may head it, so what doesn't run is read as well.
  if (closed)
    return [
      `${closed.head} on ${closed.days}.`,
      `${closed.loss![0]!.toUpperCase()}${closed.loss!.slice(1)} on ${closed.days}.`,
    ];
  const early = compiled!.earlyThenClosed.exec(sentence.replace(/[.!]$/u, ""))?.groups;
  if (early && (isOwnName(early.subject!, agency) || isAgencyService(early.subject!, agency)))
    return [
      `${early.subject} will end early at ${early.time} on ${early.eve}.`,
      `${early.subject} will be closed on ${early.day}.`,
    ];
  const joined = joinedClosure.exec(sentence.replace(/[.!]$/u, ""))?.groups;
  if (
    joined &&
    !condition.test(joined.head!) &&
    // "City offices and Metro" close as one, so the offices are no sentence of their own.
    !isOffices(joined.head!) &&
    (/^we$/iu.test(joined.subject!)
      ? !place.test(joined.head!)
      : isOwnName(joined.subject!, agency))
  )
    return [`${joined.head}.`, joined.loss!];
  const short = shortHours.exec(sentence.replace(/[.!]$/u, ""))?.groups;
  if (short) return [`${short.head}.`, short.loss!];
  const { head, loss } = joinedLoss.exec(sentence)?.groups ?? {};
  const subject = head && earlyEnd.exec(head)?.groups?.subject;
  if (subject && isAgencyService(subject, agency)) return [`${head}.`, loss!];
  const apart = apartFromRunning(sentence.replace(/[.!]$/u, ""));
  return apart ? [`${apart.stopped}.`, `${apart.running}.`] : [sentence];
}

/** True when a sentence may say anything about a day another sentence closes. */
function mayQualify(sentence: string, day: number): boolean {
  const { aside, dated, range, holiday, datedWeekday, weekday, everyDay, part, undated } =
    compiled!;
  const { pointer, allRoutes, twoEves, schedule } = compiled!;
  const { numericDay, monthRange } = compiled!;
  const date = new Date(day);
  const whole = plain(
    sentence.replace(compiled!.dayTime, " ").replace(aside, " ").replace(/[.!]$/u, ""),
  )
    .replace(numericDay, (named) => headedDay(named) ?? named)
    // Days that run together say nothing of one outside them.
    .replace(monthRange, (span, ...match) => {
      const { month, first, last } = match.at(-1) as Record<string, string>;
      const [from, to] = [first, last].map((dayOfMonth) =>
        Date.parse(`${month} ${dayOfMonth}, ${date.getUTCFullYear()} UTC`),
      );
      return from! < to! && (day < from! || day > to!) ? `${month} ${first}` : span;
    });
  if (pointer.test(whole) || allRoutes.test(whole)) return false;
  const alone = compiled!.dateAlone.exec(whole)?.groups?.date;
  if (alone && Date.parse(`${alone} UTC`) !== day) return false;
  const eves = whole.replace(twoEves, "Christmas Eve and ");
  const withoutSchedule = eves.replace(schedule, " ");
  const text = dated.test(withoutSchedule) ? withoutSchedule : eves;
  if (everyDay.test(text)) return true;
  if (!dated.test(text)) return part.test(text) || undated.test(text);
  if (range.test(text)) return true;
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

/** Gives each day under one closure heading its own sentence. */
function withoutDayLists(text: string): string {
  const { dayList, listedDay } = compiled!;
  return text.replace(/[\u2018\u2019]/gu, "'").replace(dayList, (whole: string, ...match) => {
    const { subject, days, rest } = match.at(-1) as Record<"subject" | "days" | "rest", string>;
    // What follows may bound the last day, or be a day that doesn't read.
    if (rest && !/^\p{Lu}(?!\p{L}*day\b)/u.test(rest)) return whole;
    const sentences = [...days.matchAll(listedDay)].map(
      ({ groups }) => `${subject}will be closed on ${groups!.holiday}, ${groups!.date}.`,
    );
    return `\n${sentences.join("\n")}\n${rest}`;
  });
}

/**
 * Reads each row of a list of holiday exceptions as a sentence. Fares described above the list
 * say nothing about whether buses run on its days, unless they name one of them.
 */
function withoutExceptionList(text: string): string {
  const { exceptionList, fare, beyondFare, holiday } = compiled!;
  const listed = exceptionList.exec(text);
  if (!listed) return text;
  const { before, rows } = listed.groups as { before: string; rows: string };
  const dates = [...rows.matchAll(/ (\d{1,2})(?:st|nd|rd|th)?(?:, \d{4})? ?\|/gu)].map(([, date]) =>
    Number(date),
  );
  const kept = sentencesOf(before).filter((sentence) => {
    // A fare's whole month ends on a number that may also be a listed day.
    const words = plain(sentence).replace(
      /\bentire month of \p{L}+ 1 ?[-\u2013\u2014] ?(?:28|29|30|31)\b/iu,
      " ",
    );
    const namesDay =
      words.search(holiday) >= 0 ||
      [...words.matchAll(/(?<!\d)\d{1,2}(?!\d)/gu)].some(([date]) => dates.includes(Number(date)));
    return !fare.test(words) || beyondFare.test(words) || namesDay;
  });
  const sentences = rows
    .split("\n")
    .filter(Boolean)
    .map((row) => row.replace(/^[-*\u2022]\s*/u, "").replace(/ ?\| ?/u, ", "));
  return [...kept, ...sentences, text.slice(listed[0].length)].join("\n");
}

/** True for a caption whose posted days include the closed one, so it says nothing more. */
function isPostedOver(
  sentence: string,
  day: number,
  posted: Pick<RegExp, "exec"> = compiled!.postedRange,
): boolean {
  const [, first, last] = posted.exec(sentence) ?? [];
  if (!first || !last) return false;
  const [from, to] = [first, last].map((date) => {
    const [month, dayOfMonth, year] = date.split("/").map(Number);
    return Date.UTC(2000 + (year! % 100), month! - 1, dayOfMonth);
  });
  return from! <= day && day <= to!;
}

/** True for a caption that keeps a notice posted through the closed day. */
function isPostedUntil(sentence: string, day: number): boolean {
  const [, month, date, year] = compiled!.effectiveUntil.exec(sentence) ?? [];
  return (
    !!year &&
    Date.UTC(
      year.length > 2 ? Number(year) : Number(year) + 2000,
      Number(month) - 1,
      Number(date),
    ) >= day
  );
}

/** When buses the day before run past midnight, the closure starts once they stop. */
function lateRunEnd(text: string, day: number): number {
  const eve = new Date(day - DAY);
  const { lateRun, dated } = compiled!;
  const named = new RegExp(String.raw`(?<!\d)0?${eve.getUTCDate()}(?!\d)`, "u");
  return Math.max(
    0,
    ...sentencesOf(text.replace(compiled!.clockStop, "m")).map((sentence) => {
      const run = lateRun.exec(sentence);
      const namesEve =
        dated.test(sentence) &&
        (named.test(sentence.replace(lateRun, "")) ||
          [...sentence.replace(/[\u2018\u2019]/gu, "'").matchAll(compiled!.holiday)].some(
            ([name]) => holidayDate(name) === eve.toISOString().slice(5, 10),
          ));
      return run && namesEve
        ? Number(run.groups!.hour) * 3_600_000 + Number(run.groups!.minute ?? 0) * 60_000
        : 0;
    }),
  );
}

/** True for a sentence that names only the agency's own offices, or that opens or files a notice. */
function saysNothingOfService(sentence: string, agency: Agency): boolean {
  const { ownOffices, announcement, routesCaption } = compiled!;
  if (isBesideService(sentence) || isSeasonNote(sentence) || isHolidayLine(sentence)) return true;
  if (/ schedules?$/iu.test(sentence) && isHolidayLabel(sentence)) return true;
  const bare = plain(sentence).replace(/[.!]$/u, "");
  // Tabs and buttons of the page the notice was read from.
  if (/^(?:all|current|close banner)$/iu.test(bare)) return true;
  if (compiled!.openingLabel.test(bare)) return true;
  const owner = ownOffices.exec(bare)?.groups?.owner;
  // "Metro and its offices" also closes what runs, so only the name itself may own them.
  if (owner !== undefined) return !owner || isOwnName(owner.trim().replace(/'s?$/u, ""), agency);
  const announcer = announcement.exec(bare)?.groups?.subject ?? announcedAgency(sentence);
  if (announcer !== undefined) return isOwnName(announcer.replace(/ \(\p{Lu}+\)$/u, ""), agency);
  const listed = routesCaption
    .exec(bare)
    ?.groups?.routes?.toUpperCase()
    .split(/[ ,&]+/u);
  const lineIds = agency.alertInterpretation?.lineIds ?? [];
  if (!listed || lineIds.length === 0) return false;
  // A caption of only some routes may be all that a closure below it reaches.
  return lineIds.filter((id) => listed.includes(id)).length >= lineIds.length * 0.75;
}

/** The day a heading gives, spelled out. Undefined when either number could be the month. */
function headedDay(line: string): string | undefined {
  const schedule = compiled!.scheduleHeading.exec(line)?.groups;
  if (schedule)
    return isHolidaysOwn(schedule.named!, schedule.holiday!) ? schedule.named : undefined;
  const { weekday, month, day, year, named, holiday } =
    compiled!.dateHeading.exec(line)?.groups ?? {};
  if (
    holiday &&
    !isHolidaysOwn(named!, holiday.replace(/^day before christmas$/iu, "christmas eve"))
  )
    return undefined;
  if (!weekday || named) return weekday && `${weekday}, ${named}`;
  const dayOf = (monthOfYear: number, date: number) => {
    const at = new Date(Date.UTC((Number(year) % 100) + 2000, monthOfYear - 1, date));
    const isNamed =
      at.getUTCMonth() === monthOfYear - 1 &&
      weekday.toLowerCase().startsWith(WEEKDAYS[at.getUTCDay()]!);
    return isNamed ? at : undefined;
  };
  const at = dayOf(Number(month), Number(day));
  if (!at || (month !== day && dayOf(Number(day), Number(month)))) return undefined;
  const text = at.toLocaleDateString("en-US", { dateStyle: "long", timeZone: "UTC" });
  return `${weekday}, ${text}`;
}

/** True when a day's weekday is the one its date falls on. */
function fitsItsWeekday(day: string, reference: number): boolean {
  const date = readableDate(() =>
    calendarCaption(
      day.replace(/^\p{L}+, /u, "").replace(/(?<=\d)(?:st|nd|rd|th)/iu, ""),
      reference,
    ),
  );
  const weekday = date && WEEKDAYS[new Date(date.startsAt).getUTCDay()];
  return weekday !== undefined && day.toLowerCase().startsWith(weekday);
}

/** Gives each line under a date heading that date, up to a blank line or one with its own date. */
function withoutDateHeadings(text: string, reference: number): string {
  const { aside, dated, routesHeading } = compiled!;
  const lines: string[] = [];
  let day: string | undefined;
  let section: string | undefined;
  let isHeading = false;
  const readHeading = (line: string) => {
    const headed = headedDay(line);
    if (headed) return (section = headed);
    const { weekday, named } = routesHeading.exec(line)?.groups ?? {};
    if (!weekday || !named) return undefined;
    const listed = `${weekday}, ${named}`;
    if (fitsItsWeekday(listed, reference)) return listed;
    // A mistyped date still names its section's weekday.
    return section &&
      key(section).startsWith(`${key(weekday)},`) &&
      fitsItsWeekday(section, reference)
      ? section
      : undefined;
  };
  for (const line of text.split(/\r?\n/u)) {
    const bare = plain(line);
    const isDated = dated.test(bare.replace(aside, " "));
    if (!day || !bare || isDated) {
      day = readHeading(bare);
      isHeading = day !== undefined;
      lines.push(line);
      continue;
    }
    if (/^\[[^\]]*\]\([^)]*\)$/u.test(bare)) {
      lines.push(line);
      continue;
    }
    // The heading has given its date to the line under it.
    if (isHeading) lines.pop();
    isHeading = false;
    lines.push(
      ...sentencesOf(line.replace(/^\s*[-\u2013\u2022*] /u, "")).map((sentence) =>
        isBesideService(sentence) ? sentence : onDay(day!, sentence),
      ),
    );
  }
  return lines.join("\n");
}

/** Gives what stands under each bare date that date, in a notice laid out as one part per day. */
function withoutBareDates(text: string, { alertInterpretation }: Agency): string {
  const { bareDate, sectionLoss, sectionOffice } = compiled!;
  const lines = text.split(/\r?\n/u).map(plain).filter(Boolean);
  const headings = lines.map((line) => bareDate.exec(line)?.groups?.day);
  const days = headings.filter((day) => day !== undefined);
  // Dates in a row, or one alone, may be a list or when the notice was posted.
  if (
    days.length < 2 ||
    new Set(days.map(key)).size !== days.length ||
    headings.some((day, index) => day && (index + 1 === lines.length || headings[index + 1]))
  )
    return text;
  const beside = alertInterpretation?.separateServices?.map((name) => `no ${key(name)} service`);
  let day: string | undefined;
  return lines
    .flatMap((line, index) => {
      if (headings[index]) {
        day = headings[index]!.replace(".", "");
        return [];
      }
      if (/^\[[^\]]*\]\([^)]*\)$/u.test(line)) return [line];
      if (!day) return isHolidayLabel(line) ? [] : [line];
      return sentencesOf(line).flatMap((sentence) => {
        const bare = sentence.replace(/[.!]$/u, "");
        const loss = sectionLoss.exec(bare)?.groups?.loss;
        if (loss) return [`${loss.replace(/^n/u, "N")} on ${day}.`];
        if (sectionOffice.test(bare) || beside?.includes(key(bare))) return [];
        return [isBesideService(sentence) ? sentence : onDay(day!, sentence)];
      });
    })
    .join("\n");
}

/** Stands for a list of last stops, so the full stops in its street names end no sentence. */
const LAST_STOPS = "[last stops]";

/** Reads two or more rows of last stops as one sentence. */
function withoutLastStops(text: string): string {
  const { lastStop, lossWord, undated, holiday, dated } = compiled!;
  const isRow = (line: string) => {
    const { block, place, time } = lastStop.exec(plain(line))?.groups ?? {};
    // A street may be numbered, so only a named day or month makes a place a date.
    const words = place?.replace(/\b\d+(?:st|nd|rd|th)\b/giu, " ") ?? "";
    return (
      place !== undefined &&
      Boolean(block || time) &&
      words.search(holiday) < 0 &&
      ![lossWord, undated, dated].some((wording) => wording.test(words))
    );
  };
  const lines: string[] = [];
  let rows: string[] = [];
  const endList = () => {
    lines.push(...(rows.length > 1 ? [LAST_STOPS] : rows));
    rows = [];
  };
  for (const line of text.split(/\r?\n/u)) {
    if (isRow(line)) rows.push(line);
    else {
      endList();
      lines.push(line);
    }
  }
  endList();
  return lines.join("\n");
}

/** True when a timetable's heading gives both ends of each period it covers, none with this day. */
function isTimetableOfOtherDays(sentence: string, day: number): boolean {
  if (!compiled!.hoursPeriod.test(sentence)) return false;
  return sentence.split(/,? (?:and|&) /u).every((period) => {
    const { from, month, to, year } =
      /^(?<from>\p{L}+ \d+) ?[-\u2013\u2014] ?(?<month>\p{L}+ )?(?<to>\d+), (?<year>\d{4})$/u.exec(
        period,
      )!.groups!;
    const first = Date.parse(`${from}, ${year} UTC`);
    const last = Date.parse(`${month ?? from!.replace(/\d+$/u, "")}${to}, ${year} UTC`);
    return first <= last && (day < first || day > last);
  });
}

/** Which sentences only list hours or last stops under a sentence about another day. */
function hoursOfAnotherDay(
  body: readonly { readonly sentence: string; readonly isClosure: boolean }[],
  day: number,
  agency: Agency,
): ReadonlySet<number> {
  const { hoursHeading, hoursRow, hoursTableRow, dated, lossWord, undated } = compiled!;
  const rows = new Set<number>();
  for (const [index, { sentence }] of body.entries()) {
    const operator = operatingDaysAgency(sentence);
    if (operator && isOwnName(operator, agency) && !mayQualify(sentence, day))
      for (let next = index + 1; isOperatingDetail(body[next]?.sentence ?? ""); next++)
        rows.add(next);
    if (isEarlyDay(sentence) && !mayQualify(sentence, day))
      for (let next = index + 1; isLastTrips(body[next]?.sentence ?? ""); next++) rows.add(next);
    if (isTimetableOfOtherDays(sentence, day))
      for (let next = index + 1; hoursTableRow.test(body[next]?.sentence ?? ""); next++)
        rows.add(index).add(next);
    const isHeading = hoursHeading.test(sentence);
    if (!isHeading && sentence !== LAST_STOPS) continue;
    // Nothing stops on a closed day, so a closure between them leaves the list to the open one.
    const before = body
      .slice(0, index)
      .filter(({ isClosure }) => !isClosure)
      .at(-1)?.sentence;
    if (!before || !dated.test(before) || mayQualify(before, day)) continue;
    rows.add(index);
    for (let next = index + 1; isHeading && next < body.length; next++) {
      const row = hoursRow.exec(body[next]!.sentence.replace(/[.!]$/u, ""));
      const trips = row?.groups?.trips ?? "";
      if (!row || [dated, lossWord, undated].some((wording) => wording.test(trips))) break;
      rows.add(next);
    }
  }
  return rows;
}

/** True for a Spanish sentence that closes the same day. */
function restatesInSpanish(sentence: string, day: number, agency: Agency): boolean {
  const spanish = spanishClosedDay(sentence);
  return (
    spanish?.day === new Date(day).toISOString().slice(5, 10) &&
    (spanish.subject === undefined || isOwnName(spanish.subject, agency))
  );
}

/** Leaves out the agency's own route labels, such as "25-Saturday", which state no day. */
function withoutRouteLabels(sentence: string, { alertInterpretation }: Agency): string {
  const lineIds = alertInterpretation?.lineIds ?? [];
  return sentence.replace(/\b(\d{1,3})-\p{L}{3,}\b/gu, (label, id: string) =>
    lineIds.includes(id) ? "route" : label,
  );
}

/** The day a notice says it took effect, when that has come. */
function effectiveDay(sentences: readonly string[], { updated }: Publication): number | undefined {
  for (const sentence of sentences) {
    const [, month, date, year] = compiled!.effectiveDate.exec(sentence) ?? [];
    if (!month || !date || !year) continue;
    const day = Date.UTC((Number(year) % 100) + 2000, Number(month) - 1, Number(date));
    return new Date(day).getUTCMonth() === Number(month) - 1 && day <= updated ? day : undefined;
  }
  return undefined;
}

/** A sentence that may state another loss, or that service is reduced or shorter. */
interface Loss {
  readonly sentence: string;
  /** Without days it may hold on any day. */
  readonly days?: StatedDays;
  readonly isChange?: true;
}

/** Days one sentence plainly closes the whole service, each with that sentence. */
function sentenceClosures(
  alert: GenericAlert,
  text: string,
  publication: Publication,
  agency: Agency,
  now: number,
  isUndeclared: boolean,
): {
  readonly closures: ReadonlyMap<number, string>;
  readonly isDoubted: boolean;
  /** What may state another loss beside the closed days. */
  readonly losses: readonly Loss[];
} {
  const { part } = compiled!;
  /** Service may stop on a day that doesn't read, so offices closing still count as a closure. */
  let mayCloseMore = false;
  const readOne = (sentence: string, reference = publication) => {
    const bare = sentence
      .replace(compiled!.dashedHoliday, "$<holiday>, ")
      .replace(compiled!.closedOffices, "")
      .replace(compiled!.closedCentre, "")
      .replace(compiled!.officesClosed, "")
      .replace(compiled!.observance, "");
    const closed = readSentence(bare, reference, ["closed"]);
    const reading = typeof closed === "object" ? closed : readSentence(sentence, reference);
    const isClosure =
      typeof reading === "object" &&
      (reading.kind === "closed" || reading.kind === "loss") &&
      !compiled!.conditional.test(sentence) &&
      isWholeService(reading.core, agency);
    if (!isClosure || mayCloseMore || !closesSharedOffices(reading.core, agency))
      return { sentence, reading, isClosure, isSharedOffice: false };
    return { sentence, reading: "harmless" as const, isClosure: false, isSharedOffice: true };
  };
  /** Gives each day its own sentence, unless one of them doesn't read or they are out of order. */
  const splitDays = (sentence: string): readonly string[] => {
    if (readOne(sentence).reading) return [sentence];
    const split = splitClosedDays(sentence, now);
    const days = split.flatMap((one) => {
      const { reading } = readOne(one);
      return typeof reading === "object" ? reading.days : [];
    });
    const isInOrder = days.every((day, index) => index === 0 || day > days[index - 1]!);
    return days.length === split.length && isInOrder ? split : [sentence];
  };
  // A title that says more than the text is read as another sentence.
  const title = withoutSpanishTitle(
    withoutOwnLabel(
      withHolidayNames(withPlainDates(withoutEmoji(alert.title))).replace(
        / ?\/ ?alerta de servicio\b| (?:&|and) fare-free (?:travel|service|rides)$/iu,
        "",
      ),
      agency,
    ),
  );
  const withDays = (words: string) =>
    withListedHolidays(words, publication, agency.jurisdiction?.country);
  const datedTitle = withDays(title);
  const calendar =
    closingCalendar(title, text) ??
    holidayClosures(title, text, agency, now) ??
    closureCards(title, text, agency.alertInterpretation?.closedHolidaysLabel);
  const scheduled = compiled!.holidaySchedules.exec(title)?.groups?.subject;
  const unnamedTitle = withoutClosureNames(title, agency);
  const timetabled = compiled!.operatingHoursTitle.exec(title)?.groups?.subject;
  const isTitleRead =
    calendar !== undefined ||
    (unnamedTitle !== title &&
      (compiled!.plainTitle.test(unnamedTitle) ||
        isHolidayLabel(unnamedTitle.replace(/\bclos(?:ed|ures?)\b/giu, "holiday")))) ||
    (scheduled !== undefined && namesAgency(scheduled, agency)) ||
    (timetabled !== undefined && namesAgency(timetabled, agency)) ||
    compiled!.plainTitle.test(title) ||
    (/^all /iu.test(title) && namesWholeService(title, agency)) ||
    // Some boards mark where they cut the text short to make the title.
    key(alert.description).startsWith(key(alert.title)) ||
    key(text).startsWith(key(title.replace(/\s*(?:\u2026|\.{3})$/u, ""))) ||
    compiled!.earlyTitle.test(title) ||
    isHolidayLabel(
      title.replace(compiled!.titleSpan, "").replace(/^temporary (?=service\b)/iu, ""),
    ) ||
    isHolidayLabel(withoutOwnName(titledDays(title).heading, agency)) ||
    isHolidayLabel(
      sentencesOf(title)
        .join(" ")
        .replace(/\bclos(?:ed|ures?)\b/giu, "holiday"),
    );
  const named = numericDays(
    `${title}\n${text}`,
    agency.jurisdiction?.country,
    agency.alertInterpretation?.lineIds,
  );
  const carried = withClosedDaysCarried(
    text,
    (loss) => isWholeService(loss, agency),
    (sentence) => wholeClosedDays(named(sentence), publication, agency, now),
  );
  const listed = withoutLastStops(
    withoutDayLists(
      withoutExceptionList(
        withoutDateHeadings(
          withoutDayDetails(
            withoutBulletedLosses(
              withoutDayLabels(
                withPlainDays(
                  withoutJoinedDays(
                    withServiceNames(
                      withDays(
                        withoutStandingLists(
                          withoutSuspendedDays(
                            withoutWasteLines(
                              withoutBareDates(
                                withLinksApart(
                                  withoutRouteCaption(
                                    withoutGreeting(
                                      calendar ??
                                        withDatedWeekdays(
                                          withObservedDays(
                                            withoutSpanishCopy(
                                              withoutHeadedDays(withoutEmoji(carried)),
                                            ),
                                          ),
                                          now,
                                          agency.jurisdiction?.country,
                                        ),
                                      agency,
                                    ),
                                    agency,
                                  ),
                                ),
                                agency,
                              ),
                            ),
                            agency,
                          ),
                          agency,
                          now,
                        ),
                      ).replace(compiled!.clockStop, "m"),
                      agency,
                    ),
                  ),
                  title,
                ),
              ),
            ),
          ),
          publication.updated,
        ),
      ),
    ),
  ).replace(compiled!.clockStop, "m");
  const split = (sentence: string) =>
    splitJoinedLoss(sentence, agency).flatMap(splitListedLoss).flatMap(splitDays);
  /** Numeric days are spelled out only where that closes a day, as other readers take them bare. */
  const withNamedDays = (stated: string): readonly string[] => {
    const { opening, alsoClosed, closedFor } = compiled!;
    const bare = stated.replace(opening, "").replace(alsoClosed, "").replace(closedFor, "");
    const isBareClosure = bare !== stated && split(bare).every((one) => readOne(one).isClosure);
    const sentence = isBareClosure ? bare : stated;
    const written = split(sentence);
    const spelled = named(sentence);
    if (spelled === sentence || written.some((one) => typeof readOne(one).reading === "object"))
      return written;
    const read = split(spelled);
    return read.some((one) => {
      const { reading, isClosure, isSharedOffice } = readOne(one);
      return (
        isClosure ||
        isSharedOffice ||
        (typeof reading === "object" && closesOffices(reading.core, agency))
      );
    })
      ? read
      : written;
  };
  const sentencesRead = () => sentencesOf(listed).flatMap(withNamedDays);
  let sentences = sentencesRead();
  mayCloseMore = [datedTitle, ...sentences].some(
    (sentence) =>
      mayStopService(sentence) &&
      !withNamedDays(sentence).some((one) => {
        const { reading, isClosure } = readOne(one);
        return isClosure || reading === "harmless";
      }),
  );
  if (mayCloseMore) sentences = sentencesRead();
  const effective = effectiveDay(sentences, publication);
  const firstRead = sentences.map((sentence) => {
    const now = readOne(sentence);
    if (now.reading !== undefined || effective === undefined) return now;
    // Once its holiday passes, a name alone still means the first one since the notice took effect.
    const then = readOne(sentence, { since: effective, updated: effective });
    return then.isClosure ? then : now;
  });
  const bodyDays = firstRead.flatMap(({ reading, isClosure }) =>
    isClosure && typeof reading === "object" ? reading.days : [],
  );
  const reread = (now: ReturnType<typeof readOne>) => {
    if (now.reading !== undefined || bodyDays.length === 0) return now;
    // Once its holidays pass, wording that names them alone still means the text's days.
    const since = Math.min(...bodyDays);
    const then = readOne(now.sentence, { since, updated: since });
    return then.isClosure &&
      typeof then.reading === "object" &&
      then.reading.days.every((day) => bodyDays.includes(day))
      ? then
      : now;
  };
  const body = firstRead.map(reread);
  const headings =
    isTitleRead ||
    headlinesClosedDay(title, bodyDays, agency.jurisdiction?.country, (name) =>
      isOwnName(name, agency),
    ) ||
    (isUndeclared && restatesClosure(title, bodyDays, agency))
      ? []
      : sentencesOf(withPlainDays(datedTitle, ""))
          .flatMap(withNamedDays)
          .map((sentence) => reread(readOne(sentence)));
  // A shared feed's other operators head their notices with names that don't read.
  if (isUndeclared && headings.some(({ reading }) => reading === undefined))
    return {
      closures: new Map(),
      isDoubted: !namesAgency(titledDays(title).heading, agency),
      losses: [],
    };
  // A heading that names part of the service bounds everything under it.
  if (
    headings.some(({ isClosure, isSharedOffice }) => !isClosure && !isSharedOffice) &&
    part.test(title) &&
    !namesAgency(titledDays(title).heading, agency)
  )
    return { closures: new Map(), isDoubted: true, losses: [] };
  const read = [...body, ...headings];
  const closures = new Map<number, string>();
  for (const { sentence, reading, isClosure } of read)
    if (isClosure && typeof reading === "object")
      for (const day of reading.days) if (!closures.has(day)) closures.set(day, plain(sentence));

  // A weekday beside its own numeric date names no other day, but a range is told by its numbers.
  const withOwnDates = (sentence: string) =>
    compiled!.range.test(sentence) ? sentence : named(sentence);
  const isAgencyHeading = (sentence: string) => {
    const subject = compiled!.agencyHeading.exec(plain(sentence))?.groups?.subject;
    return subject !== undefined && namesAgency(subject, agency);
  };
  const others = read
    .map((one, index) => ({ ...one, index }))
    .filter(
      ({ sentence, reading, isClosure }) =>
        !isClosure &&
        reading !== "harmless" &&
        !(typeof reading === "object" && closesOffices(reading.core, agency)) &&
        !isAgencyHeading(sentence) &&
        !saysNothingOfService(sentence, agency) &&
        !isSeparateService(sentence, agency) &&
        !resumesAfter(sentence, [...closures.keys()], agency.jurisdiction?.country),
    );
  // Posted days close a notice. Anywhere else a range may be about what follows it.
  const last = body.filter(({ sentence }) => !/^\[[^\]]*\]\([^)]*\)$/u.test(sentence)).at(-1);
  const stated = closures.size;
  for (const day of closures.keys()) {
    const elsewhere = hoursOfAnotherDay(body, day, agency);
    const isDoubted = others.some(
      ({ index, sentence, reading }) =>
        !elsewhere.has(index) &&
        !(sentence === last?.sentence && isPostedOver(sentence, day)) &&
        !isPostedOver(sentence, day, compiled!.postedTimes) &&
        !isPostedUntil(sentence, day) &&
        !(
          typeof reading === "object" &&
          reading.kind === "spanishLoss" &&
          reading.days.includes(day)
        ) &&
        !restatesInSpanish(sentence, day, agency) &&
        mayQualify(withoutRouteLabels(withOwnDates(sentence), agency), day),
    );
    if (isDoubted) closures.delete(day);
  }
  const daysOf = (sentence: string, index: number, isPartOfDay: boolean) =>
    lossDays(
      sentence,
      Math.max(...closures.keys()),
      agency.jurisdiction?.country,
      read.slice(0, index).flatMap((one) => (one.isClosure ? [] : [one.sentence])),
      isPartOfDay,
    );
  const changes = others.flatMap(({ index, sentence }): readonly Loss[] =>
    compiled!.changed.test(sentence)
      ? [{ sentence, days: daysOf(sentence, index, true), isChange: true }]
      : [],
  );
  // A title alone, as in "Modified Service", gives its change no day.
  if (changes.length === 0 && compiled!.changed.test(alert.title))
    changes.push({ sentence: alert.title, isChange: true });
  const losses = others.flatMap(({ index, sentence, reading }): readonly Loss[] => {
    if (
      typeof reading === "object" &&
      (reading.kind === "change" ||
        reading.kind === "resume" ||
        (reading.kind === "spanishLoss" && reading.days.every((day) => closures.has(day))))
    )
      return [];
    if (
      [...closures.keys()].some((day) => restatesInSpanish(sentence, day, agency)) ||
      endsServiceEarly(named(sentence), agency)
    )
      return [];
    const mayLose = compiled!.otherLoss.test(plain(sentence).replace(compiled!.aside, " "));
    if (!mayLose && !mayEndDay(sentence, read[index - 1]?.sentence)) return [];
    const isEarlyEnd = !mayLose && compiled!.endsEarly.test(sentence);
    // "Both eves" are the days before the closed ones.
    if (isEarlyEnd && /\b(?:both|the) eves\b/iu.test(sentence)) {
      const last = Math.max(...closures.keys()) - DAY;
      return [{ sentence, days: { has: (day) => closures.has(day + DAY), last } }];
    }
    return [{ sentence, days: daysOf(sentence, index, isEarlyEnd) }];
  });
  return { closures, isDoubted: closures.size < stated, losses: [...losses, ...changes] };
}

/**
 * True when weather, a strike or an end of service may cost a whole day or one that isn't named.
 * An hour without a day, as in "All services will be done by 6 pm", is about the day whose early
 * end stands before it.
 */
function mayEndDay(sentence: string, before = ""): boolean {
  const { ending, endsEarly, dated, aside } = compiled!;
  if (mayBeInForce(sentence)) return true;
  if (!ending.test(sentence)) return false;
  const isDatedEnd = (one: string) => endsEarly.test(one) && dated.test(one.replace(aside, " "));
  return !isDatedEnd(sentence) && !(endsEarly.test(sentence) && isDatedEnd(before));
}

/** True when the agency's service ends early on one named day, which closes no whole one. */
function endsServiceEarly(sentence: string, agency: Agency): boolean {
  const subject = partDaySubject(sentence);
  return subject !== undefined && (!subject || isAgencyService(subject, agency));
}

/** True for a title that only says nothing runs on days the text itself closes. */
function restatesClosure(title: string, days: readonly number[], agency: Agency): boolean {
  if (days.length === 0) return false;
  const { titleDate, titleHolidays } = compiled!;
  const stated: string[] = [];
  const rest = title
    .replace(titleDate, (...match) => {
      const { month, date, numericMonth, numericDate } = match.at(-1) as Record<string, string>;
      const index = month
        ? new Date(`${month.slice(0, 3)} 1, 2000 UTC`).getUTCMonth() + 1
        : Number(numericMonth);
      stated.push(`${index}-${Number(date ?? numericDate)}`);
      return " ";
    })
    .replace(titleHolidays, (name) => {
      stated.push(holidayDate(name)!.split("-").map(Number).join("-"));
      return " ";
    })
    .replace(/[():,-]|\b(?:on|and|or)\b/giu, " ");
  const read = days.map((day) => {
    const date = new Date(day);
    return `${date.getUTCMonth() + 1}-${date.getUTCDate()}`;
  });
  return (
    stated.length > 0 &&
    stated.every((day) => read.includes(day)) &&
    /^no (?:(?:bus|transit) )?services?$/iu.test(plain(withoutOwnName(plain(rest), agency)))
  );
}

/** The days a title names, each once, and the title without them. */
function titledDays(title: string) {
  const { titleDays, titleNumericDays, titleHolidays, eveAndDay } = compiled!;
  const days: { readonly day: string; readonly year?: number }[] = [];
  let isMonthNamed = false;
  const heading = plain(title)
    .replace(eveAndDay, "$<holiday> eve $<holiday> day")
    .replace(titleDays, (...match) => {
      const { month, dates } = match.at(-1) as { month: string; dates: string };
      const index = new Date(`${month.slice(0, 3)} 1, 2000 UTC`).getUTCMonth() + 1;
      for (const date of dates.match(/\d+/gu)!) days.push({ day: `${index}-${Number(date)}` });
      isMonthNamed = true;
      return " ";
    })
    .replace(titleNumericDays, (...match) => {
      const { month, dates, year } = match.at(-1) as Record<"month" | "dates" | "year", string>;
      for (const span of dates.split(/&|,|and/iu)) {
        const [first, last = first] = span.match(/\d+/gu)!.map(Number);
        for (let date = first!; date <= last!; date++)
          days.push({ day: `${Number(month)}-${date}`, year: year ? Number(year) : undefined });
      }
      return " ";
    })
    .replace(titleHolidays, (name) => {
      const [month, date] = holidayDate(name)!.split("-").map(Number);
      days.push({ day: `${month}-${date}` });
      isMonthNamed = true;
      return " ";
    })
    .replace(/[\s:&-]+$/u, "");
  return { days, isMonthNamed, heading };
}

/**
 * Closures in a notice whose parts each start with a numeric day. The title must name the same
 * days. A month or holiday it spells out, or a number above 12, shows which number is the month.
 */
function labelledClosures(
  alert: GenericAlert,
  text: string,
  { updated }: Publication,
  agency: Agency,
): {
  readonly closures: ReadonlyMap<number, string>;
  readonly isDoubted: boolean;
  readonly losses: readonly Loss[];
} {
  const none = { closures: new Map<number, string>(), isDoubted: false, losses: [] };
  const {
    label,
    labelled,
    joined,
    officeClause,
    lossClause,
    lossWord,
    otherLoss,
    changed,
    routeLoss,
    everyDay,
  } = compiled!;
  const pieces = text.split(label);
  const parts = pieces.flatMap((piece) => {
    const [, month, date, body] = labelled.exec(piece) ?? [];
    return month && date && body ? [{ month, date, body }] : [];
  });
  const preamble = pieces.length > parts.length ? pieces[0]! : "";
  if (parts.length === 0 || pieces.length > parts.length + 1) return none;
  if (pieces.slice(0, -1).some((piece) => joined.test(piece))) return none;

  const { days: titled, isMonthNamed, heading } = titledDays(alert.title);
  const stated = parts.map(({ month, date }) => `${Number(month)}-${Number(date)}`);
  if (
    new Set(stated).size !== stated.length ||
    new Set(titled.map(({ day }) => day)).size !== stated.length ||
    titled.some(({ day }) => !stated.includes(day)) ||
    !(isMonthNamed || parts.some(({ date }) => Number(date) > 12))
  )
    return none;
  const isHeadingQualifying = (day: number) =>
    !namesAgency(heading, agency) && (everyDay.test(heading) || mayQualify(heading, day));

  const closures = new Map<number, string>();
  const beside: Loss[] = sentencesOf(preamble).map((sentence) => ({ sentence }));
  let isDoubted = false;
  for (const [index, { month, date, body }] of parts.entries()) {
    const [first, ...rest] = sentencesOf(body);
    const clauses = (first ?? "").replace(/[.!]$/u, "").split(/, (?:and )?|; /u);
    const losses = clauses.filter(
      (clause) => !officeClause.test(clause) && !closesSharedOffices(clause, agency),
    );
    const isClosed =
      losses.length > 0 &&
      losses.every((clause) => lossClause.test(clause) || isWholeService(clause, agency)) &&
      !(agency.modes?.some((mode) => mode !== "bus") && /\bbus(?:es)?\b/iu.test(first!));
    // Another part's sentences are about its own day unless they say otherwise.
    const elsewhere = parts.flatMap((part, other) =>
      other === index
        ? []
        : sentencesOf(part.body).map((sentence) => `${part.month}/${part.date} ${sentence}`),
    );
    const day = nearestDay(Number(month), Number(date), updated);
    for (const sentence of [...rest, ...(isClosed ? [] : losses)])
      beside.push({
        sentence,
        days:
          day === undefined || mayBeInForce(sentence)
            ? undefined
            : { has: (one) => one === day, last: day },
      });
    const year = titled.find((title) => title.day === stated[index])?.year;
    if (
      isClosed &&
      day !== undefined &&
      (year === undefined || year === new Date(day).getUTCFullYear()) &&
      !isHeadingQualifying(day) &&
      ![...sentencesOf(preamble), ...rest, ...elsewhere].some((sentence) =>
        mayQualify(sentence, day),
      )
    )
      closures.set(day, `${month}/${date} - ${first}`);
    else if (
      isClosed ||
      [...losses, ...rest].some((clause) => lossWord.test(plain(clause)) && !routeLoss.test(clause))
    )
      isDoubted = true;
  }
  const stating = beside.filter(({ sentence }) => !saysNothingOfService(sentence, agency));
  const losses = stating.flatMap((loss): readonly Loss[] => {
    const { sentence } = loss;
    const mayLose = otherLoss.test(plain(sentence)) || mayEndDay(sentence);
    return [
      ...(mayLose ? [loss] : []),
      ...(changed.test(sentence) ? [{ ...loss, isChange: true as const }] : []),
    ];
  });
  return { closures, isDoubted, losses };
}

/** The nearest such calendar day, undefined when it doesn't exist or isn't near. */
function nearestDay(month: number, date: number, reference: number): number | undefined {
  const year = new Date(reference).getUTCFullYear();
  return [year - 1, year, year + 1]
    .map((candidate) => Date.UTC(candidate, month - 1, date))
    .find((day) => Math.abs(day - reference) <= NEAR && new Date(day).getUTCMonth() === month - 1);
}

/**
 * Splits a notice into its days when every sentence reads plainly. Otherwise the notice stays
 * exactly as published, with a severe part beside it for each day it plainly has no service.
 * When every closed day it states was read, it carries `sourceFields.closedDaysRead` for a
 * manifest rule to rate its other days. A source without any times still shows the notice at
 * `now`, which its dates without a year are read from.
 */
export function datedNotices(
  alert: GenericAlert & { readonly sourceCopies?: readonly GenericAlert[] },
  timeZone: string,
  agency: Agency = {},
  now = alert.updatedAt,
): readonly DatedPart[] {
  const parts = splitDatedSentences(alert, timeZone);
  if (parts.length !== 1 || parts[0] !== alert) {
    compiled ??= compile();
    if (isAboutPart(alert, agency) || namesRoutes(alert)) return parts;
    const publication = publicationOf(alert, timeZone);
    return parts.map((part) => {
      const read = readSentence(part.description ?? "", publication);
      return typeof read === "object" && read.kind === "loss" && isWholeService(read.core, agency)
        ? { ...part, statedClosure: true, agencyWide: true }
        : part;
    });
  }
  const read = addedClosures(alert, timeZone, agency, now);
  const { added, isEveryDayRead } = read;
  const left = leftOn(localDate(now, timeZone), read);
  if (!isEveryDayRead) return [alert, ...added];
  const asRead = <Copy extends GenericAlert>(copy: Copy) => ({
    ...copy,
    sourceFields: { ...copy.sourceFields, closedDaysRead: true },
    ...left,
  });
  // Each copy is rated on its own, so one with the same words was read as well.
  const sourceCopies = alert.sourceCopies?.map((copy) =>
    key(copy.title) === key(alert.title) && key(copy.description) === key(alert.description)
      ? asRead(copy)
      : copy,
  );
  return [asRead({ ...alert, ...(sourceCopies ? { sourceCopies } : {}) }), ...added];
}

/**
 * A loss in the notice's own words, as reading its day may have moved or dropped some. A sentence
 * that states more than this one loss is left alone.
 */
function asWritten(loss: string, sentences: readonly string[]): string {
  const words = (text: string) => key(text).match(/[\p{L}\p{N}]+/gu) ?? [];
  const lossWords = (text: string) => plain(text).split(compiled!.otherLoss).length;
  const wanted = words(loss.replace(/^On [^,]+(?:, \d{4})?, /u, ""));
  const states = (sentence: string) => {
    let next = 0;
    for (const word of words(sentence)) if (word === wanted[next]) next += 1;
    return next === wanted.length && lossWords(sentence) === lossWords(loss);
  };
  return sentences.find(states) ?? loss;
}

/** What a notice still loses or changes on a day, undefined when its closures are in doubt. */
const leftOn = (
  day: number,
  { losses, lastOther }: Pick<ReturnType<typeof addedClosures>, "losses" | "lastOther">,
):
  | {
      readonly lossLeft: string;
      readonly changeLeft: boolean;
      readonly isOver: boolean;
    }
  | undefined =>
  losses && {
    isOver: lastOther !== undefined && lastOther < day,
    lossLeft: losses
      .filter(({ days, isChange }) => !isChange && (!days || days.has(day)))
      .map(({ sentence }) => sentence)
      .join("\n"),
    // A change still ahead keeps the notice above plain information, as riders plan by it. So does a
    // route or trip lost today, which its own words may not rate at all.
    changeLeft: losses.some(({ days, isChange }) =>
      isChange ? !days || days.last >= day : days?.has(day),
    ),
  };

/**
 * What a notice still loses today when every day it closes is long past, undefined otherwise.
 * Months later a day given without its year no longer reads, so the notice is read as of the last
 * day it names.
 */
export function leftLongAfter(
  alert: GenericAlert,
  timeZone: string,
  agency: Agency,
  now: number,
): ReturnType<typeof leftOn> {
  if (isAboutPart(alert, agency) || !mayCloseDay(alert)) return undefined;
  const today = localDate(now, timeZone);
  const text = `${alert.title}\n${alert.description ?? ""}`;
  const last = lastDayLongPast(text, today, agency.jurisdiction?.country);
  if (last === undefined) return undefined;
  const then = last + DAY / 2;
  const undated = { ...alert, startsAt: 0, endsAt: undefined, activePeriods: undefined };
  const isUndeclared = !agency.alertInterpretation?.datedSentencesTimezone;
  const read = addedClosures({ ...undated, updatedAt: then }, timeZone, agency, then, isUndeclared);
  return leftOn(today, read);
}

/** A cheap look for wording that may close a day, so other notices are never read for one. */
const mayCloseDay = ({ title, description = "" }: GenericAlert): boolean => {
  const text = `${title}\n${description}`;
  return (
    /\b(?:no\b[^.!\n]{0,60}\b(?:services?|buses)|not (?:be )?(?:operat|run|provid|offered|available|in service)|\w+n['\u2019]t (?:be )?(?:provided|offered|available|operated)|closed|suspend)/iu.test(
      text,
    ) &&
    /christmas|x-?mas|new year|holiday|thanksgiving|(?:independence|memorial|labou?r|king(?: jr)?|mlk|president'?s'?|veteran'?s'?|canada|boxing) day|juneteenth|good friday|(?:4th|fourth) of july|\d\/\d|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\p{L}*\.? \d/iu.test(
      text,
    )
  );
};

/**
 * The closed days of a notice whose agency declares no way to date one. The notice is never
 * split, and only wording that leaves no doubt marks it as stating nothing but closed days.
 */
export function defaultDatedNotices(
  alert: GenericAlert & { readonly sourceCopies?: readonly GenericAlert[] },
  timeZone: string,
  agency: Agency = {},
  now = alert.updatedAt,
): readonly DatedPart[] {
  if (isAboutPart(alert, agency) || !mayCloseDay(alert)) return [alert];
  // A page gives no start, so a holiday it only names may be the one just past.
  const dated = alert.startsAt ? alert : { ...alert, startsAt: now - PAGE_AGE };
  const read = addedClosures(dated, timeZone, agency, now, true);
  const first = Math.min(...read.added.map((part) => part.startsAt));
  // The first day keeps the notice's title, so a push sent before its days were read covers it.
  // One that stops only some routes says which, as "Modified Service" would not. A loss on a day of
  // its own may have pushed under that title already, so the closed day then says its own.
  const others = (read.losses ?? []).filter(({ isChange }) => !isChange);
  const isTitleTaken = others.length > 0 && others.every(({ days }) => days);
  const added = read.added.map((part) =>
    part.startsAt === first &&
    !isTitleTaken &&
    alert.title !== PLACEHOLDER_ALERT_TITLE &&
    (part.agencyWide || namesRoutes(alert))
      ? { ...part, title: alert.title }
      : part,
  );
  const left = leftOn(localDate(now, timeZone), read);
  if (!left) return [alert, ...added];
  const sourceCopies = alert.sourceCopies?.map((copy) =>
    key(copy.title) === key(alert.title) && key(copy.description) === key(alert.description)
      ? { ...copy, ...left }
      : copy,
  );
  return [{ ...alert, ...(sourceCopies && { sourceCopies }), ...left }, ...added];
}

/** The notice's words, which are in its title alone when only a link stands under it. */
function closureText(alert: GenericAlert): string | undefined {
  const text = readableText(alert);
  return text && /^\[[^\]]*\]\([^)]*\)$/u.test(text) && !/(?:\u2026|\.{3})$/u.test(alert.title)
    ? alert.title
    : text;
}

/** A notice about trips, stops or equipment never closes the whole service. */
const isAboutPart = (alert: GenericAlert, agency: Agency): boolean =>
  Boolean(
    alert.tripScoped ||
    alert.tripIds?.length ||
    alert.stopScoped ||
    alert.affectedStations?.length ||
    alert.fromStationId ||
    alert.toStationId ||
    alert.equipmentOutages?.length ||
    (alert.targets?.some((target) => target.stopId) && !coversEveryLine(alert, agency)),
  );

/** A part for each day the notice plainly closes the service, whatever else it says. */
export function addedClosures(
  alert: GenericAlert,
  timeZone: string,
  agency: Agency,
  now: number,
  /** The manifest declares no dating, so the notice may be another operator's on a shared feed. */
  isUndeclared = false,
): {
  readonly added: readonly DatedPart[];
  readonly isEveryDayRead: boolean;
  /** What else is lost, once the closed days are certain and in the feed's period. */
  readonly losses?: readonly Loss[];
  /** The last day any of it is about, closed days aside. Undefined when that was never read. */
  readonly lastOther?: number;
} {
  const unread = { added: [], isEveryDayRead: false };
  if (isAboutPart(alert, agency)) return unread;
  const readable = closureText(alert);
  // Unread translations leave the notice as a whole in doubt, but not one sentence about a part.
  const text = readable ?? readableText(alert, true);
  if (text === undefined) return unread;
  compiled ??= compile();
  const publication = withinFeedPeriod(
    alert,
    publicationOf({ ...alert, updatedAt: alert.updatedAt || now }, timeZone),
    timeZone,
  );
  const isBare = closesAgencyBarely(alert, text, agency);
  const hasRoutes = namesRoutes(alert);
  const table =
    readable === undefined
      ? undefined
      : fixedRouteTable(plain(alert.title), text, now, agency.jurisdiction?.country);
  const { updated: today } = publicationOf({ ...alert, updatedAt: now }, timeZone);
  // A standing table lists the whole year, so only its near days are stated.
  const tabled = (days: readonly number[], what: string) =>
    days
      .filter((day) => Math.abs(day - today) <= NEAR)
      .map((day) => {
        const date = new Date(day).toLocaleDateString("en-US", {
          dateStyle: "long",
          timeZone: "UTC",
        });
        return [day, `${what} service on ${date}.`] as const;
      });
  const reduced = new Map(table && tabled(table.reduced, "Reduced"));
  const stated = table
    ? {
        closures: new Map([...tabled(table.closed, "No"), ...reduced]),
        isDoubted: false,
        losses: [],
      }
    : readable === undefined
      ? { closures: new Map<number, string>(), isDoubted: true, losses: [] }
      : sentenceClosures(
          isBare
            ? {
                ...alert,
                title: isOwnName(alert.title, agency)
                  ? PLACEHOLDER_ALERT_TITLE
                  : withClosureSubject(alert.title),
              }
            : alert,
          withoutSplitName(isBare ? withClosureSubject(text) : text, agency),
          publication,
          agency,
          now,
          isUndeclared,
        );
  const heading = withoutOwnName(titledDays(alert.title).heading, agency);
  const labelled =
    readable === undefined ||
    (isUndeclared && heading && !isHolidayLabel(heading) && !namesAgency(heading, agency))
      ? { closures: new Map<number, string>(), isDoubted: false, losses: [] }
      : labelledClosures(alert, text, publication, agency);
  // A sentence about a part never settles what the rest of the notice says.
  const named = hasRoutes
    ? new Map<number, { sentence: string; routeIds: readonly string[] }>()
    : new Map(
        [...partClosures(text, publication, agency.alertInterpretation ?? {})].map(
          ([day, { sentence, lines }]) =>
            [day, { sentence, routeIds: feedRouteIds(lines, agency.alertInterpretation) }] as const,
        ),
      );
  const settled =
    readable === undefined
      ? new Map<number, { sentence: string; routeIds: readonly string[] }>()
      : new Map([
          ...closuresExcept(alert, text, publication, agency),
          ...areaClosures(alert, text, publication, agency),
        ]);
  const partial = new Map([...named, ...settled]);
  const listed =
    readable === undefined
      ? new Map<number, string>()
      : new Map([
          ...cityListClosures(alert.title, text, publication, agency),
          ...exceptedClosures(text, publication, agency),
        ]);
  const closures = new Map([
    ...listed,
    ...[...partial].map(([day, { sentence }]) => [day, sentence] as const),
    ...labelled.closures,
    ...stated.closures,
  ]);
  let past = 0;
  const added = [...closures].flatMap(([day, sentence]): DatedPart[] => {
    // A feed may post a notice for the first of its closed days alone.
    const wholeDay =
      dayPeriod(alert, day, timeZone) ??
      (closures.get(day - DAY) !== undefined && dayPeriod(alert, day - DAY, timeZone)
        ? dayPeriod(
            { ...alert, startsAt: 0, endsAt: undefined, activePeriods: undefined },
            day,
            timeZone,
          )
        : undefined);
    // A board that keeps old notices would otherwise list last year's closures.
    if (!wholeDay || day < publication.updated - NEAR) {
      if (day < today) past += 1;
      return [];
    }
    const isWhole = labelled.closures.has(day) || stated.closures.has(day) || listed.has(day);
    const routeIds = isWhole ? undefined : partial.get(day)?.routeIds;
    const period = { ...wholeDay, startsAt: wholeDay.startsAt + lateRunEnd(text, day) };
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
        statedClosure: reduced.has(day) ? undefined : true,
        sourceTranslations: undefined,
        effect: reduced.has(day) ? "REDUCED_SERVICE" : "NO_SERVICE",
        agencyWide: hasRoutes || routeIds ? undefined : true,
        ...(routeIds ? { routeIds, targets: undefined } : {}),
        startsAt: period.startsAt,
        endsAt: period.endsAt,
        activePeriods: [period],
        impactPeriods: [period],
      },
    ];
  });
  if (table) return { added, isEveryDayRead: true, losses: [] };
  const isEveryDayRead =
    [stated.closures, labelled.closures, listed, settled].some(({ size }) => size > 0) &&
    !stated.isDoubted &&
    !labelled.isDoubted &&
    // Other closed days don't settle one that leaves some routes running.
    (settled.size > 0 || !sentencesOf(text).some(lossExcept)) &&
    !mayBeObserved(text, closures.keys(), today);
  if (!isEveryDayRead || added.length + past !== closures.size) return { added, isEveryDayRead };
  const losses = [stated, labelled].find((read) => read.closures.size === closures.size)?.losses;
  const whole = `${alert.title}\n${alert.description ?? ""}`;
  const written = losses?.length
    ? // The stops of "2:30 p.m." end no sentence.
      sentencesOf(whole.replace(/(?<= ?[ap])\.m\.(?= \p{Ll})/gu, "\u2024m\u2024")).map((sentence) =>
        sentence.replaceAll("\u2024", "."),
      )
    : [];
  const reference = Math.max(...closures.keys());
  const lastOther = Math.max(
    0,
    ...sentencesOf(whole).map(
      (sentence) =>
        lastOtherDay(sentence, reference, agency.jurisdiction?.country, (day) =>
          closures.has(day),
        ) ?? 0,
    ),
  );
  return {
    added,
    isEveryDayRead,
    lastOther,
    // A closed day has a part of its own, so a loss dated to it adds nothing.
    losses: losses?.map(({ days, sentence, ...loss }) => ({
      ...loss,
      sentence: asWritten(sentence, written),
      days: days && { ...days, has: (day: number) => !closures.has(day) && days.has(day) },
    })),
  };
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
