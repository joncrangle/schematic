import type { AgencyAlert } from "~/agencies/types";
import { isPartId } from "~/domain/alerts/datedSentences";
import {
  canonicalTag,
  DEFAULT_UI_LOCALE,
  findByLocaleFallbacks,
  localeFallbacks,
} from "~/domain/locale";
import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";

type Wording = Pick<GenericAlert, "title" | "description">;

export const isSpanish = (language: string | null | undefined): boolean =>
  canonicalTag(language)?.split("-")[0] === "es";

/**
 * Words a translated notice as the default language's riders see it, and keeps the rider's own
 * wording beside it. Every language then gets one rating, scope, set of days and identity.
 */
export function withSharedReading(
  alert: GenericAlert,
  agencyLocale: string,
  locale: string,
): GenericAlert {
  if (alert.spanishCopy)
    return isSpanish(locale) ? { ...alert, riderWording: alert.spanishCopy } : alert;
  const translations = alert.sourceTranslations;
  if (!translations?.some(({ language }) => language !== translations[0]!.language)) return alert;
  const fallbacks = localeFallbacks(DEFAULT_UI_LOCALE, agencyLocale);
  const shared = (field: "title" | "description"): string | undefined => {
    const copies = translations.filter((copy) => copy.field === field);
    const own = copies.find(({ text }) => text === alert[field]);
    const read = findByLocaleFallbacks(copies, ({ language }) => language, fallbacks) ?? copies[0];
    if (!own || !read) return alert[field];
    // A feed may give a field twice, such as a spoken description after the written one.
    const inLanguage = (language: string | undefined) =>
      copies.filter((copy) => copy.language === language);
    const place = inLanguage(own.language).indexOf(own);
    return (inLanguage(read.language)[place] ?? read).text;
  };
  const [title, description] = [shared("title")!, shared("description")];
  if (title === alert.title && description === alert.description) return alert;
  return {
    ...alert,
    title,
    description,
    riderWording: {
      title: alert.title,
      ...(alert.description ? { description: alert.description } : {}),
    },
  };
}

interface KnownWording {
  /** What the rider is shown, when it isn't what was read. */
  readonly shown?: Wording;
  /** Read by an English restatement no rider may see, so what is shown names the notice. */
  readonly isRestated: boolean;
  readonly hasSpanish: boolean;
  /** Its text in each language, when it has several and none is Spanish. */
  readonly copies: readonly Partial<Wording>[];
}

/** The first title and description a notice gives in each of its languages. */
function languageCopies(alert: GenericAlert): readonly Partial<Wording>[] {
  const copies = new Map<string | undefined, { title?: string; description?: string }>();
  for (const { language, field, text } of alert.sourceTranslations ?? []) {
    const copy = copies.get(language) ?? {};
    copy[field] ??= text;
    copies.set(language, copy);
  }
  return copies.size > 1 ? [...copies.values()] : [];
}

/** Gives interpreted alerts the rider's wording back, or undefined when every notice has it. */
export function riderWordingRestorer(
  alerts: readonly GenericAlert[],
  restated: ReadonlySet<GenericAlert>,
  titleOf: (wording: Wording) => string,
): ((alert: AgencyAlert) => AgencyAlert) | undefined {
  const knownOf = (alert: GenericAlert): KnownWording | undefined => {
    const isRestated = restated.has(alert);
    const hasSpanish =
      isRestated ||
      alert.spanishCopy !== undefined ||
      alert.sourceTranslations?.some(({ language }) => isSpanish(language)) === true;
    const shown = alert.riderWording;
    const copies = hasSpanish ? [] : languageCopies(alert);
    return shown || hasSpanish || copies.length > 0
      ? { shown, isRestated, hasSpanish, copies }
      : undefined;
  };
  if (!alerts.some(knownOf)) return undefined;

  const textKey = ({ title, description }: Wording) => JSON.stringify([title, description ?? ""]);
  const noticeKey = (id: string, wording: Wording) => `${id} ${textKey(wording)}`;
  // A notice without its own wording is kept too, so it never takes that of one worded alike.
  const known = new Map<string, KnownWording | undefined>();
  const sharedTexts = new Set<string>();
  for (const alert of alerts) {
    const wording = knownOf(alert);
    const read = { title: titleOf(alert), description: alert.description };
    const text = textKey(read);
    if (known.has(text)) sharedTexts.add(text);
    known.set(noticeKey(alert.id, read), wording).set(text, wording).set(alert.id, wording);
  }
  for (const text of sharedTexts) known.delete(text);
  return (alert) => {
    const noticeId = isPartId(alert.id) ? alert.id.slice(0, alert.id.lastIndexOf("#")) : alert.id;
    // Its text finds a notice whose repeated ID was replaced, and its ID one split by day.
    const key = [
      noticeKey(noticeId, alert),
      textKey(alert),
      noticeId,
      ...(alert.copyIds ?? []),
    ].find((key) => known.has(key));
    const wording = key === undefined ? undefined : known.get(key);
    if (!wording) return alert;
    const { shown, isRestated, hasSpanish, copies } = wording;
    const own = shown && {
      title: titleOf(shown),
      description: shown.description ?? (isRestated ? undefined : alert.description),
    };
    const { title, description } = isRestated ? own! : alert;
    return {
      ...alert,
      ...own,
      ...(hasSpanish && { sharedText: { title, ...(description ? { description } : {}) } }),
      ...(copies.length > 0 && {
        otherWordings: [{}, ...copies].map((copy) => {
          const text = copy.description ?? description;
          return {
            title: copy.title ? titleOf({ title: copy.title, description: text }) : title,
            ...(text ? { description: text } : {}),
          };
        }),
      }),
    };
  };
}
