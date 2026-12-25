import type { AgencyManifest } from "~/agencies/types";
import { canonicalTag } from "~/domain/locale";
import type { DecodedFeed, GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import {
  hasPublishedStart,
  isPartId,
  localDate,
  MONTH,
  WEEKDAY,
  type DatedPart,
} from "./datedSentences";
import { mayCloseInFrench } from "./frenchWording";
import { PLACEHOLDER_ALERT_TITLE } from "./placeholderTitle";
import { DAY } from "./publishedImpactPeriod";
import { restatedInEnglish, spanishHalf } from "./spanishWording";
import { datedNotices, defaultDatedNotices } from "./statedClosures";

type Agency = Partial<
  Pick<
    AgencyManifest,
    "name" | "shortName" | "modes" | "alertInterpretation" | "jurisdiction" | "timezone"
  >
>;

/**
 * Marks the posts of a page or RSS feed whose only date is both their start and their last change,
 * which would otherwise look like the time of a read. A GTFS feed gives a start of its own.
 */
export const withStatedStarts = (feed: DecodedFeed): DecodedFeed => ({
  ...feed,
  alerts: feed.alerts.map((alert) =>
    alert.startsAt > 0 &&
    alert.startsAt === alert.updatedAt &&
    alert.startsAt < feed.header.timestamp - 60_000
      ? { ...alert, startStated: true as const }
      : alert,
  ),
});

/** Built on first use, as module evaluation must stay cheap. */
function compile() {
  // A cause never names what still runs, or where or when the loss is.
  const cause = String.raw`(?:due to|because of) (?:(?!(?:except|excluding|but|only|until|till|after|before|on|at|in|between|from|for|if|unless|so|all|no|today|tonight|tomorrow|routes?|lines?|stops?|stations?)\b)[\p{L}'\u2019-]+(?: |\b)){1,8}`;
  return {
    causeBefore: new RegExp(String.raw`(?<=^|[.!\n] ?)${cause}, ?`, "giu"),
    causeAfter: new RegExp(String.raw`(?<=\btoday),? ${cause}(?=\s*(?:[.!\n]|$))`, "giu"),
    /** Its own date after it says the same day. */
    beforeDate: new RegExp(
      String.raw`\b(?:for )?today,? (?:on )?(?=(?:${WEEKDAY},? )?${MONTH}\.? \d)`,
      "giu",
    ),
    today: /(?:(?<=^|[.!\n] ?)(?<leads>today),? |\b(?:for )?today\b)(?!['\u2019]s)(?: only\b)?/giu,
    tomorrow: /\b(?:on )?tomorrow\b(?!['\u2019]s)/giu,
    /** Weather and safety advice, which says nothing of what runs. */
    advice:
      /(?<=^|[.!\n]\s*)(?=[^.!\n]*\b(?:roads?|streets|highways|weather|snow|ice|icy|safe|safety|safely|warm|home)\b)(?![^.!\n]*\b(?:bus(?:es)?|services?|routes?|lines?|trains?|trips?|transit|we|run\w*|operat\w*|stops?|clos\w*|suspen\w*|cancel\w*|no|not|only|except\w*|today|tomorrow|tonight)\b)[^.!\n]+(?:[.!]+\s*|$)/gimu,
  };
}
let compiled: ReturnType<typeof compile> | undefined;

const written = (day: number) =>
  new Date(day).toLocaleDateString("en-US", { dateStyle: "long", timeZone: "UTC" });

/** Gives "today" the date a notice was posted on, and leaves a text that doesn't say it. */
function withPostedDay(text: string | undefined, posted: number): string | undefined {
  if (!text || !/\btoday\b/iu.test(text)) return text;
  const { advice, beforeDate, causeBefore, causeAfter, today, tomorrow } = (compiled ??= compile());
  return text
    .replace(advice, "")
    .replace(causeBefore, "")
    .replace(causeAfter, "")
    .replace(beforeDate, "on ")
    .replace(today, (_, leads: string | undefined) => `on ${written(posted)}${leads ? ", " : ""}`)
    .replace(tomorrow, `on ${written(posted + DAY)}`)
    .trim();
}

const riderWordingOf = ({ riderWording, title, description }: GenericAlert) =>
  riderWording ?? { title, ...(description ? { description } : {}) };

const languageOf = (language: string | undefined) => canonicalTag(language)?.split("-")[0];

interface WithoutCopies {
  /** The notice in the one language that is left. */
  readonly read: GenericAlert;
  /** What was taken out, each as a notice of its own. */
  readonly copies: readonly GenericAlert[];
}

/** Takes the French and Spanish copies out of a notice, or undefined where it has neither. */
function withoutCopies(alert: GenericAlert): WithoutCopies | undefined {
  const copies: GenericAlert[] = [];
  const alone = (title: string | undefined, description: string | undefined): GenericAlert => ({
    ...alert,
    title: title ?? PLACEHOLDER_ALERT_TITLE,
    description,
    riderWording: undefined,
    sourceTranslations: undefined,
  });
  const isBeside = ({ text }: { text: string }) =>
    text !== alert.title && text !== alert.description;
  let translations = alert.sourceTranslations ?? [];
  for (const language of ["fr", "es"]) {
    const isCopy = (copy: (typeof translations)[number]) =>
      languageOf(copy.language) === language && isBeside(copy);
    const own = translations.filter(isCopy);
    if (own.length === 0) continue;
    const [title, description] = (["title", "description"] as const).map((field) =>
      own.filter((copy) => copy.field === field),
    );
    // A spoken version beside the written one may say more than it.
    if (title!.length > 1 || description!.length > 1) return undefined;
    const copy = alone(title![0]?.text, description![0]?.text);
    if (language === "fr" && !mayCloseInFrench(`${copy.title}\n${copy.description ?? ""}`))
      return undefined;
    copies.push(copy);
    translations = translations.filter((copy) => !isCopy(copy));
  }
  // One field may hold both languages, one after the other.
  const [title, description] = [alert.title, alert.description ?? ""].map(spanishHalf);
  if (title || description) {
    copies.push(alone(title?.spanish, description?.spanish));
    const halves = new Map([
      [alert.title, title?.rest],
      [alert.description, description?.rest],
    ]);
    return {
      read: {
        ...alert,
        title: title?.rest ?? alert.title,
        description: description?.rest ?? alert.description,
        sourceTranslations: translations.map((copy) => ({
          ...copy,
          text: halves.get(copy.text) ?? copy.text,
        })),
      },
      copies,
    };
  }
  return copies.length > 0
    ? { read: { ...alert, sourceTranslations: translations }, copies }
    : undefined;
}

/**
 * The notice as the readers take it, and whether its words were restated for them: a French or
 * Spanish one in English, and "today" as the day it was posted where the source states that day.
 */
export function readableNotice(
  alert: GenericAlert,
  agency: Agency = {},
  /** The manifest says how the agency's notices are dated. */
  isDeclared = false,
): { readonly read: GenericAlert; readonly isRestated: boolean } {
  const { name, shortName, timezone } = agency;
  const names = [name, shortName].filter((own) => own !== undefined);
  const isStated = alert.startStated ?? (alert.startsAt > 0 && hasPublishedStart(alert));
  const posted =
    timezone && isStated && !alert.activePeriods?.length
      ? localDate(alert.startsAt, timezone)
      : undefined;
  const english = restatedInEnglish(alert, names, posted);
  const notice = english ?? alert;
  if (!timezone) return { read: notice, isRestated: english !== undefined };

  // Read as on its own day, so the reading holds however long the notice stays up.
  const readAt = isStated ? alert.startsAt : alert.updatedAt;
  const closedDays = (read: GenericAlert): readonly number[] => {
    const then = { ...read, updatedAt: readAt };
    const parts: readonly DatedPart[] = isDeclared
      ? datedNotices(then, timezone, agency, readAt)
      : defaultDatedNotices(then, timezone, agency, readAt);
    return parts.flatMap(({ id, effect, startsAt }) =>
      isPartId(id) && effect !== "REDUCED_SERVICE" && effect !== "MODIFIED_SERVICE"
        ? [localDate(startsAt, timezone)]
        : [],
    );
  };
  const split = withoutCopies(notice);
  const base = split?.read ?? notice;
  const dated =
    posted === undefined
      ? undefined
      : {
          ...base,
          title: withPostedDay(base.title, posted)!,
          description: withPostedDay(base.description, posted),
          sourceTranslations: base.sourceTranslations?.map((translation) =>
            translation.text === base.title || translation.text === base.description
              ? { ...translation, text: withPostedDay(translation.text, posted)! }
              : translation,
          ),
        };
  const isDated =
    dated !== undefined && (dated.title !== base.title || dated.description !== base.description);
  const candidate = isDated ? dated : split?.read;
  if (!candidate) return { read: notice, isRestated: english !== undefined };
  const days = closedDays(candidate);
  // A copy is left out only where it closes the same days as the text that is read.
  const isRead =
    days.length > 0 &&
    (!isDated || days.includes(posted!)) &&
    (split?.copies ?? []).every((copy) => {
      const own = closedDays(readableNotice(copy, agency, isDeclared).read);
      return own.length === days.length && days.every((day) => own.includes(day));
    });
  if (!isRead) return { read: notice, isRestated: english !== undefined };
  const isReworded =
    candidate.title !== notice.title || candidate.description !== notice.description;
  return isReworded
    ? { read: { ...candidate, riderWording: riderWordingOf(notice) }, isRestated: true }
    : { read: candidate, isRestated: english !== undefined };
}
