const MONTHS =
  "January|February|March|April|May|June|July|August|September|October|November|December".split(
    "|",
  );
const FRENCH_MONTHS =
  "janvier|fevrier|mars|avril|mai|juin|juillet|aout|septembre|octobre|novembre|decembre".split("|");
const DAYS = "Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday".split("|");
const FRENCH_DAYS = "dimanche|lundi|mardi|mercredi|jeudi|vendredi|samedi".split("|");

const unaccented = (text: string) =>
  text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[\u2018\u2019]/gu, "'")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();

/** Built on first use, and matched without accents. */
function compile() {
  const date = String.raw`(?:(?:${FRENCH_DAYS.join("|")}),? )?(?:\d{1,2}|1er) (?:${FRENCH_MONTHS.join("|")})(?: \d{4})?`;
  const dates = String.raw`(?:le )?${date}(?:,? et (?:le )?${date}|, (?:le )?${date}){0,5}`;
  const holiday = String.raw`(?:noel|(?:du )?jour de l'an|(?:du )?nouvel an|(?:des )?fetes|(?:du )?conge)`;
  return {
    closure: new RegExp(
      String.raw`^(?:(?:en raison|a l'occasion) (?:de |du |des |d')${holiday}, )?(?:tous|toutes) (?:les|nos) (?<what>services|circuits|lignes|parcours|autobus)(?<bus> d'autobus| de bus)? (?:seront|sont) (?<state>ferme|suspendu|interrompu|annule)e?s (?<days>${dates})$`,
      "u",
    ),
    resumption: new RegExp(
      String.raw`^(?:le |les |nos )?(?:services?|horaires?|circuits|autobus)(?: (?:regulier|normal|habituel)s?)? (?:reprendra|reprendront|sera de retour|seront de retour) (?<days>(?:le )?${date})$`,
      "u",
    ),
    courtesy:
      /^(?:joyeu(?:x noel|ses fetes)(?: (?:a tous|et bonne annee))?|bonne annee(?: \d{4})?|merci(?: de votre (?:comprehension|collaboration|patience))?)$/u,
    /** A title that says only what kind of notice it heads. */
    title:
      /^(?:(?:avis|important|service|horaires?|fermetures?|conges?|feries?|jours?|fetes|noel|nouvel|an|de|des|du|pour|les|la|le|l'an|et|aux usagers|a la clientele)(?: ?[-:,] ?| |$))+$/u,
    day: new RegExp(
      String.raw`(?:(?<weekday>${FRENCH_DAYS.join("|")}),? )?(?<date>\d{1,2}|1er) (?<month>${FRENCH_MONTHS.join("|")})(?: (?<year>\d{4}))?`,
      "gu",
    ),
  };
}
let compiled: ReturnType<typeof compile> | undefined;

/**
 * Restates in English a French text that closes every route on days it names, for the readers that
 * date it. Every sentence must be the closure, the return to service or a greeting, as one that
 * isn't read may keep a route running. Undefined for any other text.
 */
export function frenchClosureInEnglish(text: string | undefined): string | undefined {
  if (!text || !/\btou(?:s|tes) (?:les|nos)\b/iu.test(text)) return undefined;
  const { closure, resumption, courtesy, day } = (compiled ??= compile());
  const inEnglish = (days: string) =>
    [...days.matchAll(day)]
      .map(({ groups }) => {
        const { weekday, date, month, year } = groups!;
        return `${weekday ? `${DAYS[FRENCH_DAYS.indexOf(weekday)]}, ` : ""}${MONTHS[FRENCH_MONTHS.indexOf(month!)]} ${Number.parseInt(date!, 10)}${year ? `, ${year}` : ""}`;
      })
      .join(" and ");
  let isClosed = false;
  const read = text
    .split(/(?<=[.!])\s+|[\r\n]+/u)
    .map((sentence) => unaccented(sentence).replace(/ ?[.!]+$/u, ""))
    .filter(Boolean)
    .map((sentence) => {
      const closed = closure.exec(sentence)?.groups;
      if (closed) {
        isClosed = true;
        const what =
          closed.what === "lignes" ? "lines" : closed.what === "services" ? "services" : "routes";
        const of = closed.bus || closed.what === "autobus" ? "bus " : "";
        return `All ${of}${what} will be closed on ${inEnglish(closed.days!)}.`;
      }
      const resumed = resumption.exec(sentence)?.groups;
      if (resumed) return `Regular service will resume on ${inEnglish(resumed.days!)}.`;
      return courtesy.test(sentence) ? "" : undefined;
    });
  return isClosed && read.every((sentence) => sentence !== undefined)
    ? read.filter(Boolean).join(" ")
    : undefined;
}

/** True for a French title that adds nothing to the notice under it. */
export const isPlainFrenchTitle = (title: string): boolean =>
  (compiled ??= compile()).title.test(unaccented(title));
