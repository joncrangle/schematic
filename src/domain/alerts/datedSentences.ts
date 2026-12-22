import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { periodsForAlert } from "./periods";
import { PLACEHOLDER_ALERT_TITLE } from "./placeholderTitle";
import {
  calendarCaption,
  DAY,
  readableDate,
  zonedFormatter,
  zonedPeriod,
} from "./publishedImpactPeriod";
import { alertEffectName } from "./rules";

/** One dated sentence of a notice, with the whole notice kept for riders. */
export type DatedPart = GenericAlert & { readonly noticeText?: string };

const HOLIDAY = String.raw`(?:christmas(?: eve| day)?|new year's(?: eve| day)?|thanksgiving(?: day)?|independence day|memorial day|labou?r day|martin luther king(?: jr)? day|mlk day|presidents'? day|juneteenth|veterans day|easter(?: sunday| monday)?|good friday|boxing day|canada day|victoria day)`;
const WEEKDAY = String.raw`(?:mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:rs?(?:day)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)`;
const MONTH = String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)`;
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** Built on first use, as module evaluation must stay cheap. */
function compile() {
  const date = String.raw`(?:(?<weekday>${WEEKDAY}),? )?(?<month>${MONTH}) (?<day>\d{1,2})(?:st|nd|rd|th)?(?:,? (?<year>\d{4}))?`;
  const when = String.raw`(?:on )?(?:${HOLIDAY},? )?${date}`;
  const why = String.raw`(?:,? (?:for|in observance of|in recognition of|in honou?r of) (?:the )?${HOLIDAY}(?: holiday)?)?`;
  // A word that bounds or widens a date in the subject leaves the sentence unread.
  const subject = String.raw`(?:(?!(?:until|through|thru|from|after|before|starting|beginning|effective|since|except|unless|currently|now|today|also|while|no|not)\b)[\p{L}\p{N}&'/-]+ ){1,6}`;
  const loss = String.raw`(?:(?:there (?:will be|is) )?no (?:(?:regular|bus|transit|public) ){0,2}service|${subject}will not (?:be )?(?:operate|run|operating|running))`;
  const change = String.raw`${subject}will (?:be )?(?:operate|run|follow|operating|running|following) (?:on )?(?:an? |its |the )?(?:(?:regular|modified|reduced|limited) )?(?:saturday|sunday|weekend|holiday|modified|reduced|limited)(?: level)? (?:service|schedule|hours)`;
  const sentence = (core: string) => [
    new RegExp(`^${when}, ${core}${why}$`, "iu"),
    new RegExp(`^${core},? ${when}${why}$`, "iu"),
  ];
  return {
    loss: sentence(loss),
    change: sentence(change),
    resume: [
      new RegExp(
        String.raw`^(?:(?:regular|normal|full) )?(?:bus )?service (?:will )?resumes? ${when}$`,
        "iu",
      ),
    ],
    courtesy:
      /^(?:please plan (?:your trips? |ahead ?)?(?:accordingly)?|thank you for riding [\p{L} ]+|we apologi[sz]e for any inconvenience|https?:\/\/\S+)$/iu,
    title: new RegExp(
      String.raw`^(?:(?:${HOLIDAY}|holidays?|services?|schedules?|hours|transit|bus|and|&|for|the|on|notice|update|reminder|${date})(?:[ ,:-]+|$))+$`,
      "iu",
    ),
  };
}
let compiled: ReturnType<typeof compile> | undefined;

const plain = (text: string) =>
  text
    .replace(/[\u2018\u2019]/gu, "'")
    .replace(/\s+/gu, " ")
    .trim();
const key = (text: string | undefined) => plain(text ?? "").toLowerCase();

function sentencesOf(text: string): string[] {
  return (
    text
      // An abbreviation's full stop ends no sentence.
      .replace(new RegExp(String.raw`\b(${WEEKDAY}|${MONTH}|jr)\.(?=,?[ \t])`, "giu"), "$1")
      .split(/(?<=[.!])\s+|[\r\n]+/u)
      .map((sentence) => plain(sentence))
      .filter(Boolean)
  );
}

interface DatedSentence {
  readonly kind: "loss" | "change" | "resume";
  readonly text: string;
  /** The calendar day as UTC midnight. */
  readonly day: number;
}

/** The sentence's one date, undefined when it states none, a wrong weekday or anything else. */
function readSentence(text: string, reference: number): DatedSentence | "courtesy" | undefined {
  compiled ??= compile();
  const bare = text.replace(/[.!]$/u, "");
  if (compiled.courtesy.test(bare)) return "courtesy";
  for (const kind of ["loss", "change", "resume"] as const) {
    for (const pattern of compiled[kind]) {
      const date = pattern.exec(bare)?.groups;
      if (!date) continue;
      const calendar = readableDate(() =>
        calendarCaption(
          `${date.month.slice(0, 3)} ${date.day}${date.year ? `, ${date.year}` : ""}`,
          reference,
        ),
      );
      if (!calendar) return undefined;
      const weekday = WEEKDAYS[new Date(calendar.startsAt).getUTCDay()]!;
      if (date.weekday && !date.weekday.toLowerCase().startsWith(weekday)) return undefined;
      return { kind, text, day: calendar.startsAt };
    }
  }
  return undefined;
}

const SPLIT_EFFECTS = new Set([
  "UNKNOWN_EFFECT",
  "OTHER_EFFECT",
  "NO_SERVICE",
  "REDUCED_SERVICE",
  "MODIFIED_SERVICE",
]);

/**
 * Gives each sentence that names one date its own day. Every sentence must read plainly, or the
 * notice stays whole on its feed times, so nothing current is ever put off.
 */
export function splitDatedSentences(alert: GenericAlert, timeZone: string): readonly DatedPart[] {
  const parts = readableParts(alert, timeZone);
  return parts ?? [alert];
}

function readableParts(alert: GenericAlert, timeZone: string): readonly DatedPart[] | undefined {
  const effect = alertEffectName(alert.effect);
  if (alert.impactPeriods?.length || alert.raisingEffects?.length) return undefined;
  if (effect && !SPLIT_EFFECTS.has(effect)) return undefined;
  const text = alert.description?.trim() || alert.title;
  // Another language or a spoken copy may say more than the sentences read here.
  const known = new Set([key(alert.title), key(alert.description)]);
  if (alert.sourceTranslations?.some((translation) => !known.has(key(translation.text))))
    return undefined;

  const reference = localDate(alert.updatedAt, timeZone);
  const read = sentencesOf(text).map((sentence) => readSentence(sentence, reference));
  if (read.includes(undefined)) return undefined;
  const dated = read.filter((sentence) => typeof sentence === "object");
  const impacts = dated.filter(({ kind }) => kind !== "resume");
  if (impacts.length === 0) return undefined;
  const days = new Set(impacts.map(({ day }) => day));
  if (days.size !== impacts.length) return undefined;
  // A later return implies unstated days without service.
  const resumed = dated.filter(({ kind }) => kind === "resume");
  if (resumed.some(({ day }) => day !== Math.max(...days) + DAY)) return undefined;

  // Some boards cut the text short to make the title.
  const titleIsText = key(text).startsWith(key(alert.title));
  compiled ??= compile();
  if (
    !titleIsText &&
    alert.title !== PLACEHOLDER_ALERT_TITLE &&
    !compiled.title.test(plain(alert.title))
  )
    return undefined;

  const published = periodsForAlert(alert);
  const parts: DatedPart[] = [];
  for (const { kind, text: sentence, day } of impacts) {
    const period = readableDate(() => zonedPeriod({ startsAt: day, endsAt: day + DAY }, timeZone));
    // A day outside the feed's own period contradicts it.
    if (
      !period ||
      !published.some(
        ({ startsAt, endsAt }) =>
          (startsAt ?? -Infinity) < period.endsAt && (endsAt ?? Infinity) > period.startsAt,
      )
    )
      return undefined;
    parts.push({
      ...alert,
      id: `${alert.id}#date-${new Date(day).toISOString().slice(0, 10)}`,
      // The whole notice is still published, so a push sent for it is still held.
      copyIds: [...new Set([alert.id, ...(alert.copyIds ?? [])])],
      title: titleIsText ? sentence : alert.title,
      description: sentence,
      noticeText: text,
      sourceTranslations: undefined,
      // The notice's own effect may describe its other day; one spelling lets copies merge.
      effect: kind === "change" && effect !== "MODIFIED_SERVICE" ? "REDUCED_SERVICE" : effect,
      startsAt: period.startsAt,
      endsAt: period.endsAt,
      activePeriods: [period],
      impactPeriods: [period],
    });
  }
  return parts;
}

export function localDate(timestamp: number, timeZone: string): number {
  const parts = zonedFormatter(timeZone).formatToParts(timestamp);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((entry) => entry.type === type)?.value);
  return Date.UTC(part("year"), part("month") - 1, part("day"));
}
