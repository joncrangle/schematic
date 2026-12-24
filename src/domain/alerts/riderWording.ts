import type { AgencyAlert } from "~/agencies/types";
import { DEFAULT_UI_LOCALE, findByLocaleFallbacks, localeFallbacks } from "~/domain/locale";
import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";

type Wording = Pick<GenericAlert, "title" | "description">;

/**
 * Words a translated notice as the default language's riders see it, and keeps the rider's own
 * wording beside it. Every language then gets one rating, scope, set of days and identity.
 */
export function withSharedReading(alert: GenericAlert, agencyLocale: string): GenericAlert {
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

/** Gives interpreted alerts the rider's wording back, or undefined when every notice has it. */
export function riderWordingRestorer(
  alerts: readonly GenericAlert[],
  titleOf: (wording: Wording) => string,
): ((alert: AgencyAlert) => AgencyAlert) | undefined {
  if (!alerts.some(({ riderWording }) => riderWording)) return undefined;
  const wordings = new Map<string, Wording>();
  const textKey = (title: string, description: string | undefined) =>
    JSON.stringify([title, description ?? ""]);
  for (const alert of alerts) {
    if (!alert.riderWording) continue;
    wordings.set(alert.id, alert.riderWording);
    wordings.set(textKey(titleOf(alert), alert.description), alert.riderWording);
  }
  return (alert) => {
    // Its text finds a notice whose repeated ID was replaced, and its ID one split by day.
    const wording = [
      textKey(alert.title, alert.description),
      alert.id,
      ...(alert.copyIds ?? []),
    ].flatMap((key) => wordings.get(key) ?? [])[0];
    return wording
      ? {
          ...alert,
          title: titleOf(wording),
          description: wording.description ?? alert.description,
        }
      : alert;
  };
}
