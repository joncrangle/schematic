import type { AgencyAlert } from "~/agencies/types";
import { type DatedPart, localDate } from "./datedSentences";
import { agencyDate } from "./manifestClosures";
import { periodsForAlert } from "./periods";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A longer loss is a season's break or works, whose end the operator dates. */
const LONGEST_DAYS = 4;
const NO_SERVICE =
  /\bno\b[^.!\n]{0,60}\bservices?\b|\bnot (?:be )?(?:operat|run|provid|in service)|\bclos(?:ed|ure)|\bsuspen[ds]|\b(?:aucun|pas de) service|\bne (?:circul|fonctionn|roul)/iu;
const FRENCH_MONTHS = [
  "janvier",
  "février",
  "mars",
  "avril",
  "mai",
  "juin",
  "juillet",
  "août",
  "septembre",
  "octobre",
  "novembre",
  "décembre",
];

/** Whether words name a calendar day, other than as the end of a longer span. */
function namesDay(text: string, day: number): boolean {
  const date = new Date(day);
  const [month, number] = [date.getUTCMonth(), date.getUTCDate()];
  const english = date.toLocaleDateString("en-US", { month: "long", timeZone: "UTC" });
  const holiday =
    month === 11 && number === 25
      ? "|christmas(?! eve)|no[eë]l"
      : month === 0 && number === 1
        ? "|new year'?s?(?! eve)"
        : "";
  return new RegExp(
    `(?<!\\b(?:until|till|through|thru|to|jusqu'au|au) (?:\\p{L}+,? )?)(?<![\\p{L}\\d/])(?:${english.slice(0, 3)}\\p{L}*\\.? ${number}(?!\\d)|0?${month + 1}/0?${number}(?!\\d)|${number}(?:er)? ${FRENCH_MONTHS[month]}${holiday})`,
    "iu",
  ).test(text);
}

/**
 * The last day of the closed days a severe notice states, as YYYY-MM-DD, while it is in force. It
 * only words the all-clear, so it reads more notices than may push as a closed day.
 */
export function noticeClosedDay(
  source: DatedPart,
  alert: AgencyAlert,
  timeZone: string,
  now: number,
): string | undefined {
  if (alert.severity !== "severe" || alert.lifecycle !== "active") return undefined;
  const periods = periodsForAlert(alert).map(({ startsAt = 0, endsAt = Infinity }) => ({
    startsAt,
    endsAt,
  }));
  const current = periods.find(({ startsAt, endsAt }) => startsAt <= now && now < endsAt);
  if (!current) return undefined;
  let { startsAt, endsAt } = current;
  // A feed may list each closed day apart.
  for (const next of [...periods].sort((a, b) => a.startsAt - b.startsAt))
    if (next.startsAt <= endsAt && next.endsAt > endsAt) endsAt = next.endsAt;
  if (!Number.isFinite(endsAt)) return undefined;
  // Some feeds end a day by its last bus, or by a neighbouring zone's clock.
  const last = agencyDate(endsAt - 6 * HOUR, timeZone);
  if (source.statedClosure) return last;
  if (!["network", "line", "route"].includes(alert.scope)) return undefined;
  if (endsAt - startsAt < 12 * HOUR || endsAt - startsAt > LONGEST_DAYS * DAY) return undefined;
  const text = `${alert.title}\n${alert.description ?? ""}`.replaceAll("’", "'");
  if (!NO_SERVICE.test(text)) return undefined;
  for (let day = localDate(startsAt, timeZone); day <= Date.parse(last); day += DAY)
    if (namesDay(text, day)) return last;
  return undefined;
}
