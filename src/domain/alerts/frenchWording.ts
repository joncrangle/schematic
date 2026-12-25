import { DAY } from "./publishedImpactPeriod";

const MONTHS =
  "January|February|March|April|May|June|July|August|September|October|November|December".split(
    "|",
  );
const FRENCH_MONTHS =
  "janvier|fevrier|mars|avril|mai|juin|juillet|aout|septembre|octobre|novembre|decembre".split("|");
const FRENCH_DAYS = "dimanche|lundi|mardi|mercredi|jeudi|vendredi|samedi".split("|");
/** The dates French holiday names stand for, as month index and day. */
const HOLIDAYS: Readonly<Record<string, readonly [month: number, date: number]>> = {
  "veille de noel": [11, 24],
  noel: [11, 25],
  "lendemain de noel": [11, 26],
  "veille du jour de l'an": [11, 31],
  "jour de l'an": [0, 1],
  "nouvel an": [0, 1],
};
/** A longer span is a season, not a list of closed days. */
const MAX_SPAN = 14;

export const unaccented = (text: string) =>
  text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[\u2018\u2019]/gu, "'")
    .replace(/\p{Pd}/gu, "-")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();

/** Built on first use, and matched without accents. */
function compile() {
  const month = `(?:${FRENCH_MONTHS.join("|")})`;
  const weekday = `(?:${FRENCH_DAYS.join("|")})`;
  const date = String.raw`(?:${weekday},? )?(?:\d{1,2}|1er)(?: ${month})?(?: \d{4})?`;
  const holiday = String.raw`(?:(?:jour|fete) de )?(?:${Object.keys(HOLIDAYS)
    .sort((a, b) => b.length - a.length)
    .join("|")})`;
  const named = String.raw`(?:${holiday}(?:,? (?:le )?${date}| ?\( ?(?:le )?${date} ?\))?|${date}(?: ?\( ?${holiday} ?\))?|aujourd'hui)`;
  const to = String.raw`(?:(?:a|au|le|les|la|pour|ce) ){0,2}`;
  const days = String.raw`(?:${to}${named}(?:(?:,? (?:et|ainsi que)|,) ${to}${named}){0,7}|du ${date} au ${date}(?: inclusivement)?)`;
  const season = String.raw`(?:noel|(?:du )?jour de l'an|(?:du )?nouvel an|(?:des )?fetes|(?:du )?conge)`;
  // A cause never names what still runs, or where or when the loss is.
  const cause = String.raw`(?:(?!(?:sauf|excepte|mais|seulement|uniquement|sur|entre|vers|apres|avant|jusqu\w*|des|a|au|aux|et|lignes?|circuits?|parcours|arrets?|secteurs?)\b)[a-z'-]+ ?){1,6}`;
  const why = String.raw`(?:(?:en raison|a l'occasion|a cause) (?:de |du |des |d')(?:${season}|(?:la |l'|une? )?${cause}))`;
  const buses = String.raw`(?:d'autobus|de bus)`;
  const service = String.raw`services?(?: (?:${buses}|de transport(?: (?:en commun|collectif))?))?`;
  const stopped = String.raw`(?:ferme|suspendu|interrompu|annule)e?s?`;
  const willBe = String.raw`(?:sera|seront|est|sont)`;
  const loss = `(?:${[
    String.raw`(?:il n'y (?:aura|a) )?(?:aucun|pas de) ${service}(?: ne sera (?:offert|assure|disponible))?`,
    String.raw`(?:il n'y (?:aura|a) )?(?:aucun|pas d'|pas de )(?: ?)(?:autobus|bus)(?: (?:ne circulera|ne sera en (?:service|circulation)|en (?:service|circulation)))?`,
    String.raw`(?:il n'y (?:aura|a) )?(?:aucun|pas de) (?<metro>(?:service de )?metro)(?: ne sera (?:offert|assure|disponible))?`,
    String.raw`(?:le |les |notre |nos )?${service} (?:${willBe} )?${stopped}`,
    String.raw`(?:le |les |notre |nos )?${service} ne (?:sera|seront) pas (?:offert|assure|disponible|en fonction)s?`,
    String.raw`(?:les |nos )?(?:autobus|bus) ne (?:circuleront pas|seront pas en (?:service|circulation))`,
    String.raw`(?:le|notre|tout le|l'ensemble du) reseau ${willBe} ${stopped}`,
    String.raw`(?:tous|toutes) (?:les|nos) (?<all>services|circuits|lignes|parcours|autobus)(?: ${buses})? ${willBe} ${stopped}`,
  ].join("|")})`;
  const regular = "(?:regulier|normal|habituel)s?(?: de semaine)?|de semaine";
  const schedule = String.raw`(?:l'|les? |un )?(?:horaires?|services?) (?:(?:de type |du |de |des )?(?<what>samedi|dimanche|fin de semaine|(?:jours? )?feries?|reduit|modifie)|(?<regular>${regular}))(?: (?:sera|seront) en vigueur)?`;
  /** What happens and its days, in either order. */
  const dated = (what: string) => [
    new RegExp(`^(?:${why}, )?${what},? ?:? ?(?<days>${days})(?:,? ${why})?$`, "u"),
    new RegExp(
      `^(?:${why}, )?(?<days>${days}) ?[,:-]? ?(?:${why},? ?[:-]? ?)?${what}(?:,? ${why})?$`,
      "u",
    ),
  ];
  const office = String.raw`(?:(?:nos|les|le|notre) )?(?:bureaux?(?: administratifs?)?|service a la clientele|centre d'appels?|billetteries?|comptoirs?(?: de service)?)`;
  return {
    closure: dated(loss),
    schedule: dated(schedule),
    office: new RegExp(
      String.raw`^${office}(?: et ${office})? (?:sera|seront) (?:egalement |aussi )?fermee?s?(?: ${days})?$`,
      "u",
    ),
    resumption: new RegExp(
      String.raw`^(?:(?:le |les |nos )?(?:services?|horaires?|circuits|autobus)(?: (?:${regular}))? (?:reprendra|reprendront|sera de retour|seront de retour)|(?:reprise|retour) (?:du|au) service(?: (?:${regular}))?) (?<days>(?:le )?${date})$`,
      "u",
    ),
    courtesy:
      /^(?:joyeu(?:x noel|ses fetes)(?: (?:a tous|et bonne annee))?|bonne annee(?: \d{4})?|merci(?: de votre (?:comprehension|collaboration|patience))?)$/u,
    /** A title that says only what kind of notice it heads. */
    title:
      /^(?:(?:avis|alerte?|informations?|important|service|horaires?|fermetures?|conges?|feries?|jours?|fetes|noel|nouvel|an|de|des|du|pour|les|la|le|l'an|et|aux usagers|a la clientele|interruption|special|modifie|\d{4})(?: ?[-:,] ?| |$))+$/u,
    span: /^du .* au /u,
    day: new RegExp(
      String.raw`(?:(?<holiday>${Object.keys(HOLIDAYS)
        .sort((a, b) => b.length - a.length)
        .join(
          "|",
        )})|(?:(?<weekday>${weekday}),? )?\b(?<date>\d{1,2}|1er)\b(?: (?<month>${month}))?(?: (?<year>\d{4}))?|(?<today>aujourd'hui))(?<paired>,? (?:le )?(?=${weekday}|\d)| ?\( ?(?:le )?)?`,
      "gu",
    ),
  };
}
let compiled: ReturnType<typeof compile> | undefined;

/** The days a French notice is read against, as UTC midnights. */
export interface FrenchDates {
  /** A date without a year is the one nearest this day. */
  readonly near: number;
  /** The day "aujourd'hui" means, undefined where the feed doesn't say when it was posted. */
  readonly posted?: number;
}

interface NamedDay {
  readonly at: number;
  /** A holiday beside the date it falls on is one day. */
  readonly isPaired: boolean;
}

/** The days a list or span names, or undefined when one doesn't exist or isn't on its weekday. */
function namedDays(text: string, { near, posted }: FrenchDates): readonly number[] | undefined {
  const found = [...text.matchAll(compiled!.day)].map(({ groups }) => groups!);
  let [month, year]: (string | undefined)[] = [];
  const read: (NamedDay | undefined)[] = [];
  // "les 24 et 25 decembre 2026" gives the month and the year once, after its last date.
  for (const { holiday, weekday, date, today, paired, ...own } of found.reverse()) {
    if (today) {
      read.push(posted === undefined ? undefined : { at: posted, isPaired: false });
      continue;
    }
    if (own.month)
      [month, year] = [own.month, own.year ?? (own.month === month ? year : undefined)];
    const [monthIndex, dateOfMonth] = holiday
      ? HOLIDAYS[holiday]!
      : [FRENCH_MONTHS.indexOf(month ?? ""), Number.parseInt(date!, 10)];
    const thisYear = new Date(near).getUTCFullYear();
    const years = !holiday && year ? [Number(year)] : [thisYear - 1, thisYear, thisYear + 1];
    const at = years
      .map((candidate) => Date.UTC(candidate, monthIndex, dateOfMonth))
      .reduce((a, b) => (Math.abs(b - near) < Math.abs(a - near) ? b : a));
    const day = new Date(at);
    const isReal =
      monthIndex >= 0 &&
      day.getUTCDate() === dateOfMonth &&
      (!weekday || FRENCH_DAYS[day.getUTCDay()] === weekday);
    read.push(isReal ? { at, isPaired: Boolean(holiday && paired) } : undefined);
  }
  const days = read.reverse();
  if (days.length === 0 || days.some((day) => day === undefined)) return undefined;
  const known = days as readonly NamedDay[];
  if (compiled!.span.test(text)) {
    const [first, last] = known;
    const length = (last!.at - first!.at) / DAY + 1;
    return length > 1 && length <= MAX_SPAN
      ? Array.from({ length }, (_, index) => first!.at + index * DAY)
      : undefined;
  }
  const isMispaired = known.some(
    ({ at, isPaired }, index) =>
      isPaired &&
      new Date(at).toISOString().slice(5, 10) !==
        new Date(known[index + 1]?.at ?? 0).toISOString().slice(5, 10),
  );
  return isMispaired ? undefined : known.filter(({ isPaired }) => !isPaired).map(({ at }) => at);
}

const inEnglish = (day: number) => {
  const date = new Date(day);
  return `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()}`;
};

export interface FrenchReading {
  readonly english: string;
  /** Days nothing runs, as UTC midnights, which are none where it only gives schedules. */
  readonly days: readonly number[];
}

/**
 * Restates in English a French text about the days nothing runs, for the readers that date it.
 * Every sentence must be a closure of everything, a schedule or an office on stated days, the
 * return to service or a greeting, as one that isn't read may keep a route running. Undefined for
 * any other text.
 */
export function readFrenchClosure(
  text: string | undefined,
  dates: FrenchDates,
): FrenchReading | undefined {
  if (!text) return undefined;
  compiled ??= compile();
  const { closure, schedule, office, resumption, courtesy } = compiled;
  const closed = new Set<number>();
  const regular = new Set<number>();
  const match = (patterns: readonly RegExp[], sentence: string) => {
    for (const pattern of patterns) {
      const groups = pattern.exec(sentence)?.groups;
      if (groups) return groups;
    }
    return undefined;
  };
  const readOne = (sentence: string): string | undefined => {
    if (courtesy.test(sentence) || office.test(sentence)) return "";
    const lost = match(closure, sentence);
    if (lost) {
      const days = namedDays(lost.days!, dates);
      if (!days) return undefined;
      for (const day of days) closed.add(day);
      const isBus = /\b(?:auto)?bus\b/u.test(sentence);
      const named = lost.all && (lost.all === "lignes" ? "lines" : "routes");
      // "No bus service" says the same as every bus route closed, and is read where a metro runs.
      const isAll = named && lost.all !== "services" && !isBus;
      const kind = lost.metro ? "subway " : isBus ? "bus " : "";
      return days
        .map((day) =>
          isAll
            ? `All ${named} will be closed on ${inEnglish(day)}.`
            : `No ${kind}service on ${inEnglish(day)}.`,
        )
        .join(" ");
    }
    const run = match(schedule, sentence);
    if (run) {
      const days = namedDays(run.days!, dates);
      if (!days) return undefined;
      if (run.regular) {
        for (const day of days) regular.add(day);
        return "";
      }
      const what = run.what!;
      const kind =
        what === "samedi"
          ? "Saturday"
          : what === "dimanche"
            ? "Sunday"
            : what === "fin de semaine"
              ? "weekend"
              : what.includes("ferie")
                ? "holiday"
                : what === "reduit"
                  ? "reduced"
                  : "modified";
      return days
        .map((day) => `Service will operate on a ${kind} schedule on ${inEnglish(day)}.`)
        .join(" ");
    }
    const resumed = resumption.exec(sentence)?.groups;
    const [day] = (resumed && namedDays(resumed.days!, dates)) ?? [];
    return day === undefined ? undefined : `Regular service will resume on ${inEnglish(day)}.`;
  };
  const read = text
    .split(/(?<=[.!])\s+|[\r\n]+/u)
    .map((sentence) => unaccented(sentence).replace(/^[-*\u2022] ?| ?[.!]+$/gu, ""))
    .filter(Boolean)
    .map(readOne);
  if (read.includes(undefined) || [...regular].some((day) => closed.has(day))) return undefined;
  return { english: read.filter(Boolean).join(" "), days: [...closed] };
}

/** A cheap look for the words of a French closure, so other notices are never read for one. */
export const mayCloseInFrench = (text: string): boolean =>
  /(?<!\p{L})(?:aucun|pas d|(?:auto)?bus ne|services? |r[eé]seau|tou(?:s|tes) (?:les|nos))/iu.test(
    text,
  ) &&
  /janv|f[eé]vr|\bmars\b|avril|\bmai\b|juin|juil|ao[uû]t|septembre|octobre|novembre|d[eé]cembre|no[eë]l|l['\u2019]an\b|nouvel an|aujourd/iu.test(
    text,
  );

/** True for a French title that adds nothing to the notice under it. */
export const isPlainFrenchTitle = (title: string): boolean =>
  (compiled ??= compile()).title.test(unaccented(title));
