import type { AgencyManifest } from "~/agencies/types";
import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import {
  key,
  localDate,
  MONTH,
  readableText,
  sentencesOf,
  WEEKDAY,
  withHolidayNames,
} from "./datedSentences";
import { mayBeInForce } from "./laterLosses";
import { DAY } from "./publishedImpactPeriod";
import { coversToday, runModes, type RunMode } from "./wholeServiceStop";

type Agency = Partial<Pick<AgencyManifest, "name" | "shortName" | "modes">>;

/** The plain nouns for each mode, unaccented. Spanish ones are those its restatement leaves. */
const MODE_NOUNS = {
  subway: "subways?",
  metro: "metros?",
  lightRail: "light[ -]rail|lrt|tren ligero|(?:trains?|metros?) legers?|slr|tlr",
  train: "trains?|tren(?:es)?",
  streetcar: "streetcars?|trams?|tramways?|tranvias?",
  ferry: "ferry|ferries|ferrys|traversiers?|ferris?|transbordador(?:es)?",
  bus: "bus(?:es)?|autobus(?:es)?",
} as const;
type ModeNoun = keyof typeof MODE_NOUNS;

const FRENCH_MONTHS =
  "janvier|fevrier|mars|avril|mai|juin|juillet|aout|septembre|octobre|novembre|decembre".split("|");
const FRENCH_DAYS = "dimanche|lundi|mardi|mercredi|jeudi|vendredi|samedi".split("|");
const MONTHS =
  "january|february|march|april|may|june|july|august|september|october|november|december".split(
    "|",
  );
const DAYS = "sunday|monday|tuesday|wednesday|thursday|friday|saturday".split("|");

/** Every word a cause may hold, so that no second stop can hide in one. */
const CAUSE_WORDS =
  "(?:(?:an?|the|une?|la|le|un|una|el|planned|scheduled|emergency|routine|ongoing|unplanned|urgent|heavy|severe|extreme|freezing) |l')*";
const LOCAL_CAUSES =
  "(?:(?:(?:track|rail|signal|switch|mechanical|equipment|technical|bridge|tunnel|station) )?(?:maintenance|construction|work|repairs?|upgrades?|inspections?|failure|problems?|issues?|fault)|police (?:activity|investigation)|medical emergency|derailment|panne(?: (?:de signalisation|d'equipement|mecanique))?|travaux(?: d'entretien)?|entretien|mantenimiento|reparaciones|averia)";
/** Causes that may stop every mode, so beside them no other mode is known to run. */
const WIDE_CAUSES =
  "(?:strike|labou?r (?:action|dispute)|(?:snow|ice|wind|winter|tropical)? ?storms?|snow|snowfall|ice|rain|wind|winds|flooding|fog|cold|heat|hurricane|weather(?: conditions)?|power (?:outage|failure)|staff(?:ing)? shortage|holiday|greve|tempete|neige|verglas|inondation|mauvais temps|conditions meteorologiques|jour ferie|tormenta|nieve|mal tiempo|dia feriado)";

/** Built on first use, as module evaluation must stay cheap. */
function compile() {
  // Longer nouns go first, so "metro leger" is no metro.
  const noun = `(?:${[MODE_NOUNS.lightRail, ...Object.values(MODE_NOUNS)].join("|")})`;
  const adverb =
    "(?: (?:now|currently|temporarily|completely|entirely|fully|all|both|still|also|actuellement|presentement|temporairement|completement|entierement))*";
  const date = String.raw`(?:(?:${WEEKDAY},? )?${MONTH}\.? \d{1,2}(?:st|nd|rd|th)?(?:,? \d{4})?|${WEEKDAY}|(?:christmas|new year's) (?:eve|day))`;
  const when = String.raw`(?:today|tonight|now|tomorrow|all day|for the day|for the (?:rest|remainder) of (?:the day|today)|until further notice|(?:(?:on|from|starting|beginning|effective|until|through|to|and|-|&) )*${date})`;
  const cause = `(?:due to|because of) ${CAUSE_WORDS}(?:${LOCAL_CAUSES}|${WIDE_CAUSES})`;
  const opening = "(?:(?:please note(?: that)?|attention|alert|notice|update|important)[:,!]? )?";
  const lead = String.raw`${opening}(?:${when},? )?`;
  const nouns = `${noun}(?:(?:,|,? (?:and|&)) (?:(?:the|all|our|el|la|los|las) )*${noun})*`;
  const tail = `(?:,? (?:as well|too|also))?:?(?:,? (?:${when}|temporarily))*(?:,? ${cause})?(?:,? ${when})*$`;
  const frenchMonth = FRENCH_MONTHS.join("|");
  const frenchDay = FRENCH_DAYS.join("|");
  return {
    nouns,
    opening,
    date,
    noun: new RegExp(String.raw`\b(?:${noun})\b`, "gu"),
    closed: (own: string) =>
      new RegExp(
        String.raw`^${lead}(?:(?:the|all|our|entire|whole|el|la|los|las) )*(?:(?:${own})(?:'s)? )?(?<modes>${nouns})(?: (?:services?|system|network|lines|routes))?(?<verb>${adverb} (?:is|are|will be|remains?|has been|have been)${adverb})? closed${tail}`,
        "u",
      ),
    /** "No metro service", which leaves nothing else in doubt. */
    lost: new RegExp(
      String.raw`^${lead}(?:there (?:will be|is) )?(?<none>no) (?<modes>${noun}(?:(?:,|,? (?:and|or|nor|&)) (?:no )?${noun})*) services?${tail}`,
      "u",
    ),
    /** The nouns that `stoppedModes` doesn't know, so only these are read here. */
    ownNoun: new RegExp(String.raw`\b(?:${MODE_NOUNS.metro}|lrt)\b`, "u"),
    /** What "closed" says in French, whose nouns the English pattern knows. */
    frenchClosed: new RegExp(
      String.raw`^(?:(?:veuillez noter que|avis|alerte|attention)(?: ?:)? )?(?:(?<lead>[^,]{1,40}), )?(?:(?:le|la|les|tout|tous|toutes) |l')*(?:(?:service|reseau|lignes) (?:de |du |des |d')(?:la |l')?)?(?<modes>${noun}(?: et (?:(?:le|la|les) |l')?${noun})*) (?<verb>est|sont|sera|seront|restent?|demeurent?|a ete|ont ete)${adverb} fermee?s?\b(?<tail>.*)$`,
      "u",
    ),
    french: [
      [/\baujourd'hui\b/gu, "today"],
      [/\bce soir\b/gu, "tonight"],
      [/\bdemain\b/gu, "tomorrow"],
      [/\btoute la journee\b/gu, "all day"],
      [/\bpour le reste de la journee\b/gu, "for the rest of the day"],
      [/\bjusqu'a nouvel ordre\b/gu, "until further notice"],
      [/\b(?:le jour de|a) noel\b/gu, "on christmas day"],
      [/\ble jour de l'an\b/gu, "on new year's day"],
      [/\b(?:en raison|a cause|pour cause) (?:de la |de l'|du |des |de |d')/gu, "due to "],
      [/\btemporairement\b/gu, "temporarily"],
      [
        new RegExp(
          String.raw`\bdu (\d{1,2}|1er)(?: (${frenchMonth}))? au (\d{1,2}) (${frenchMonth})`,
          "gu",
        ),
        "du $1 $2#$4 au $3 $4",
      ],
      [/\b([a-z]+)#[a-z]+/gu, "$1"],
      [/ #/gu, " "],
      [
        new RegExp(
          String.raw`\b(?:(jusqu'au|au|du|le) )?(?:(${frenchDay}) )?(\d{1,2}|1er) (${frenchMonth})\b`,
          "gu",
        ),
        (_: string, joined = "", name = "", day: string, month: string) =>
          `${joined.endsWith("au") ? "through " : joined === "du" ? "from " : "on "}${name ? `${DAYS[FRENCH_DAYS.indexOf(name)]}, ` : ""}${MONTHS[FRENCH_MONTHS.indexOf(month)]} ${Number.parseInt(day, 10)}`,
      ],
      [
        new RegExp(String.raw`\b(?<!\b(?:le|les|chaque) )(${frenchDay})\b`, "gu"),
        (_: string, name: string) => DAYS[FRENCH_DAYS.indexOf(name)]!,
      ],
    ] as readonly (readonly [RegExp, string | ((...parts: string[]) => string)])[],
    /** Another line that says less of the mode is shut, or that it runs again. */
    smaller:
      /\b(?:only|seulement|uniquement|entrances?|entrees?|lobby|office|section|segment|portion|part of|(?:north|south|east|west)bound|direction|except|sauf|excluding)\b/u,
    stretch: /\b(?:between|entre)\b|\bfrom .+ to\b/u,
    restored: /\b(?:re-?opened|has resumed|have resumed|restored|rouverts?|retablis?|a repris)\b/u,
    replacement: /\b(?:shuttles?|replacement|navettes?|instead)\b/u,
    /** A title about one place or route, which bounds what follows unless the feed selects it. */
    place: /\b(?:station|stop|platform|terminal|route|line|arret|ligne|quai)\b/u,
    condition: /\b(?:if|in the event|in case|unless|when|si|en cas)\b.*[:,]$/u,
    dated: new RegExp(String.raw`\b${MONTH}\.? \d|\b(?:christmas|new year's) (?:eve|day)\b`, "u"),
    undated: new RegExp(
      String.raw`\b(?:today|tonight|tomorrow|christmas|new year's|${date})\b`,
      "u",
    ),
  };
}
let compiled: ReturnType<typeof compile> | undefined;

/**
 * Whole sentences that lose no service. Each is made of listed words alone: a wildcard could hold
 * the stop of another mode.
 */
function compileHarmless({ nouns, opening, date }: ReturnType<typeof compile>) {
  const label = `(?:service|riders?|customers?|passengers?|travel|transit|holidays?|important|special|christmas|new year's|eve|day|schedules?|hours|alerts?|notices?|advisory|updates?|information|info|announcement|reminder|avis|alerte|aviso|horaires?|clients?|clientele|usagers|voyageurs|fetes|for|the|of|de|du|des|aux?|la|le|les|${date}|20\\d{2}|[:&,-])`;
  const things = String.raw`(?:(?:all|the|our|regular|replacement|shuttle|les|tous|toutes|nos|des|el|los|las) |l')*(?:(?<modes>${nouns})(?: (?:services?|routes|lines|shuttles?|de remplacement|de reemplazo))?|(?:shuttles?|navettes?)(?: (?:services?|buses))?|(?:all )?other (?:services|routes|lines)|(?:toutes les |tous les |les )?autres (?:services|lignes))`;
  const normally =
    "(?:normally|as (?:normal|usual|scheduled|planned)|on (?:time|schedule)|(?:on|con) (?:an? |the |its |their )?(?:(?:regular|normal|usual|weekend|weekday|saturday|sunday) )+(?:service|schedules?)|instead|normalement|comme (?:d'habitude|prevu)|selon l'horaire (?:habituel|regulier|normal|prevu|du (?:samedi|dimanche)))";
  // Service said to run on a named day, or "other" buses, may leave some not running now.
  const now =
    "(?:,? (?:today|now|all day|for the day|until further notice|aujourd'hui|toute la journee))*";
  const runs =
    "(?:(?:(?:is|are|will be|remains?|will remain) )?(?:still )?(?:running|operating|available|provided|in service|in operation|unaffected|not affected)|(?:will |continues? to |will continue to )?(?:still )?(?:run|runs|operate|operates)|(?:est|sont|sera|seront|restent?) (?:en service|en fonction|offerte?s?|disponibles?)|circulent|circuleront|fonctionnent|fonctionneront|roulent)";
  const site = String.raw`(?:https?:\/\/)?(?:[a-z\d-]+\.)+[a-z]{2,}(?:\/[\w./?=&%#-]*)?|(?:our|the|notre|nuestr[oa]) (?:website|web site|app|site(?: web)?|sitio web)|\+?[\d(][\d ().-]{5,}`;
  const more =
    "(?:(?:more|further|additional|plus (?:de |d')|mas) ?)*(?:information|info|informations|details|updates|renseignements|informacion|detalles)";
  const time = String.raw`(?: (?:at|by|a) \d{1,2}(?::\d{2}|h(?:\d{2})?)?(?: ?[ap]\.?m\.?)?)?`;
  const back = `(?:,? (?:tomorrow|demain|manana|(?:on |le )?${date}))?`;
  return {
    label: new RegExp(`^(?:${label} ?)+$`, "u"),
    modeLabel: new RegExp(
      `^(?:${label} )*(?<modes>${nouns})(?: (?:services?|lines?|system))?(?: ?[:-])? (?:closures?|closed|shutdown|suspension|alert|update|ferme)$|^fermeture (?:du |de la |de l'|des )(?<french>${nouns})$`,
      "u",
    ),
    running: new RegExp(
      `^${opening}(?:(?:today|aujourd'hui|hoy),? )?${things} ${runs}(?: ${normally})?${now}$`,
      "u",
    ),
    replaced: new RegExp(
      `^(?:(?:the|replacement|shuttle) )*buses (?:are |will be |will )?(?:replac(?:e|ing)|run(?:ning)? in place of) (?:the )?(?<modes>${nouns})(?: services?)?${now}$`,
      "u",
    ),
    returns: new RegExp(
      `^(?:(?:the|regular|normal|full|el|la|le) )*(?<modes>${nouns})(?: services?)? (?:(?:will|is expected to) )?(?:resumes?|reopens?|reabrira|rouvrira|reprendra)${time}${back}${time}$`,
      "u",
    ),
    cause: new RegExp(
      `^(?:this|the closure) is (?:due to|because of|for) ${CAUSE_WORDS}${LOCAL_CAUSES}$`,
      "u",
    ),
    wideCause: new RegExp(String.raw`\b(?:due to|because of) ${CAUSE_WORDS}${WIDE_CAUSES}\b`, "u"),
    information: new RegExp(
      `^(?:(?:for|pour|para) ${more},? )?(?:please |veuillez )?(?:visit|see|call|check|contact|go to|visitez|consultez|consulter|appelez|visite|consulte|llame al?)(?: (?:${site}))?(?: (?:for|pour|para) ${more})?$|^\\+?[\\d(][\\d ().-]{5,}$`,
      "u",
    ),
    courtesy:
      /^(?:(?:please )?plan (?:ahead|accordingly|your trips? accordingly)|(?:please )?allow (?:extra|additional) (?:travel )?time|(?:we )?thank you(?: for your (?:patience|understanding|cooperation)(?: and (?:patience|understanding|cooperation))?)?|we (?:apologi[sz]e|are sorry) for (?:any|the|this) inconvenience(?: this may cause)?|sorry for (?:any|the) inconvenience|(?:happy|merry) (?:holidays|christmas|new year)|(?:nous vous remercions|merci) (?:de|pour) votre (?:patience|comprehension)|nous (?:nous excusons|sommes desoles) (?:de|des|pour les) (?:tout )?inconvenients?|joyeux noel|joyeuses fetes|bonne annee|gracias por su (?:paciencia|comprension)|disculpen? las molestias|lamentamos las molestias|feliz navidad|felices fiestas)$/u,
  };
}
let harmless: ReturnType<typeof compileHarmless> | undefined;
const closedPatterns = new Map<string, RegExp>();

function closedPattern(agency: Agency): RegExp {
  const own = [agency.name, agency.shortName]
    .flatMap((name) => (name ? [unaccented(name)] : []))
    .map((name) => name.replace(/[\\^$.*+?()[\]{}|]/gu, String.raw`\$&`))
    .join("|");
  let found = closedPatterns.get(own);
  if (!found) closedPatterns.set(own, (found = compiled!.closed(own || "(?!)")));
  return found;
}

const unaccented = (text: string) => key(text).normalize("NFD").replace(/\p{M}/gu, "");
const lineOf = (text: string) =>
  unaccented(text)
    .replace(/\s*[‐‑‒–—]\s*/gu, " - ")
    .replace(/^[^\p{L}\d]+|[\s.!]+$/gu, "");

/** The French of a closed mode in English, so that one pattern reads both. */
function frenchInEnglish(line: string): string | undefined {
  const found = compiled!.frenchClosed.exec(line)?.groups;
  if (!found) return undefined;
  const english = (text = "") =>
    compiled!.french
      .reduce(
        (rest, [pattern, words]) =>
          typeof words === "string" ? rest.replace(pattern, words) : rest.replace(pattern, words),
        text,
      )
      .replace(/\s+/gu, " ")
      .trim();
  const lead = found.lead ? `${english(found.lead)}, ` : "";
  return `${lead}${found.modes!.replaceAll(/ et (?:(?:le|la|les) |l')?/gu, " and ")} is closed ${english(found.tail)}`.trim();
}

/** The modes a noun means at an agency, which is none where it runs nothing by that name. */
function modesNamed(word: string, ran: readonly RunMode[], agency: Agency): readonly RunMode[] {
  const noun = (Object.keys(MODE_NOUNS) as ModeNoun[]).find((name) =>
    new RegExp(`^(?:${MODE_NOUNS[name]})$`, "u").test(word),
  );
  const runs = (...modes: RunMode[]) => modes.filter((mode) => ran.includes(mode));
  if (noun === "metro") {
    // An agency called Metro may mean all it runs.
    if (/metro/iu.test(`${agency.name ?? ""} ${agency.shortName ?? ""}`)) return ran;
    return runs("subway").length > 0 ? ["subway"] : runs("rail");
  }
  if (noun === "train") return runs("rail", "subway");
  if (noun === "lightRail") return runs("rail");
  return noun ? runs(noun) : [];
}

/** The words of a line that says a mode is closed or has no service, and nothing else. */
function closureIn(line: string, agency: Agency) {
  const text = key(withHolidayNames(frenchInEnglish(line) ?? line));
  const found = (closedPattern(agency).exec(text) ?? compiled!.lost.exec(text))?.groups;
  return found && { text, found };
}

/** Closed beside something else, which the sentence doesn't name. */
const ADDS_TO_ANOTHER = /\b(?:as well|too|also)\b/u;

const linesOf = (alert: GenericAlert) =>
  [alert.title, ...sentencesOf(alert.description ?? "")].map(lineOf);

/**
 * True when a notice says only that some modes are closed on dates that don't include today, so
 * nothing it states is lost now. Anything unread, or a cause with no set end, leaves it in force.
 */
export function closesModesOnOtherDays(
  alert: GenericAlert,
  timeZone: string,
  agency: Agency,
  now: number,
): boolean {
  if (runModes(agency.modes).length < 2 || readableText(alert) === undefined) return false;
  if (!/\bclosed\b|\bno\b/iu.test(`${alert.title} ${alert.description ?? ""}`)) return false;
  compiled ??= compile();
  const today = localDate(now, timeZone);
  const posted = localDate(alert.startsAt || alert.updatedAt, timeZone);
  const [title, ...lines] = linesOf(alert);
  harmless ??= compileHarmless(compiled);
  const { label, courtesy, information } = harmless;
  const stated = (!title || label.test(title) ? lines : [title, ...lines]).filter(
    (line) => !courtesy.test(line) && !information.test(line),
  );
  return (
    stated.length > 0 &&
    stated.every((line) => {
      const text = closureIn(line, agency)?.text;
      return (
        text !== undefined &&
        !ADDS_TO_ANOTHER.test(text) &&
        !mayBeInForce(text) &&
        compiled!.dated.test(text) &&
        coversToday(text, today, posted) === false
      );
    })
  );
}

/**
 * The modes a sentence plainly says are closed today, such as "The subway is closed today" in
 * English or French, or "No metro service today". The sentence must hold nothing else, so a closed station, entrance or
 * stretch, a condition, a past closure and a weekly one all stay unread.
 */
export function closedModes(
  alert: GenericAlert,
  timeZone: string,
  agency: Agency,
  now: number,
): readonly RunMode[] {
  if (alert.sourceFields?.closedDaysRead) return [];
  if (!/\bclosed\b|\bferm[ée]|\bno\b/iu.test(`${alert.title} ${alert.description ?? ""}`))
    return [];
  compiled ??= compile();
  const lines = linesOf(alert);
  const { noun, ownNoun, place, smaller, stretch, restored, replacement, condition, undated } =
    compiled;
  const today = localDate(now, timeZone);
  const posted = localDate(alert.startsAt || alert.updatedAt, timeZone);
  const ran = runModes(agency.modes);
  const isSelected = Boolean(
    alert.routeIds?.length || alert.lineId || alert.affectedStations?.length,
  );
  const closed = new Set<RunMode>();
  for (const [index, line] of lines.entries()) {
    const closure = closureIn(line, agency);
    if (!closure) continue;
    const { text, found } = closure;
    if (found.none && !ownNoun.test(found.modes!)) continue;
    const others = lines.filter((other) => other !== line);
    const isLess = others.some(
      (other) =>
        restored.test(other) ||
        smaller.test(other) ||
        // Buses that replace a closed mode run between places, which a bare headline can't tell.
        (stretch.test(other) && !(found.verb && replacement.test(other))),
    );
    if (index > 0 && !isSelected && place.test(lines[0]!)) continue;
    if (isLess || (index > 0 && condition.test(sentenceBefore(alert, index)))) continue;
    const covers = () => {
      const stated =
        coversToday(text, today, posted) ?? coversToday(`${lines[0]}. ${text}`, today, posted);
      if (stated !== undefined) return stated;
      if (coversToday(text, today, posted, posted)) return true;
      // An undated closure outlasts midnight, and as long as its feed says.
      return !undated.test(text) && ((alert.endsAt ?? 0) > now || today - posted <= DAY);
    };
    if (!covers()) continue;
    for (const [word] of found.modes!.matchAll(noun))
      for (const mode of modesNamed(word, ran, agency)) closed.add(mode);
  }
  return ran.filter((mode) => closed.has(mode));
}

/** Whether a text only closes modes on dates that don't include today. */
export function closesOnOtherDay(
  text: string,
  alert: GenericAlert,
  timeZone: string,
  agency: Agency,
  now: number,
): boolean {
  compiled ??= compile();
  const closure = closureIn(lineOf(text), agency);
  if (!closure) return false;
  const posted = localDate(alert.startsAt || alert.updatedAt, timeZone);
  return coversToday(closure.text, localDate(now, timeZone), posted) === false;
}

/**
 * True when every sentence beside the closure of some modes is known to lose nothing more, in each
 * copy and language of the notice. Riders of the other modes are told of anything unread.
 */
export function closesOnlyModes(
  alert: GenericAlert & {
    readonly sourceCopies?: readonly GenericAlert[];
    readonly mergedWording?: readonly { readonly title: string; readonly description?: string }[];
  },
  closed: readonly RunMode[],
  timeZone: string,
  agency: Agency,
  now: number,
): boolean {
  compiled ??= compile();
  harmless ??= compileHarmless(compiled);
  const { noun } = compiled;
  const { label, modeLabel, running, replaced, returns, cause, wideCause, information, courtesy } =
    harmless;
  const ran = runModes(agency.modes);
  const modesIn = (words = "") =>
    [...words.matchAll(noun)].map(([word]) => modesNamed(word, ran, agency));
  const onlyNames = (words?: string) =>
    modesIn(words).every(
      (modes) => modes.length > 0 && modes.every((mode) => closed.includes(mode)),
    );
  const isHarmless = (text: string, index: number, all: readonly string[]) => {
    const line = lineOf(text);
    if (!line) return true;
    const closure = closureIn(line, agency);
    if (closure) {
      if (wideCause.test(closure.text)) return false;
      const isFirst = !all.slice(0, index).some((before) => closureIn(lineOf(before), agency));
      if (isFirst && ADDS_TO_ANOTHER.test(closure.text)) return false;
      return onlyNames(closure.found.modes) || closesOnOtherDay(text, alert, timeZone, agency, now);
    }
    if ([label, cause, information, courtesy].some((pattern) => pattern.test(line))) return true;
    const named = modeLabel.exec(line)?.groups;
    if (named) return onlyNames(named.modes ?? named.french);
    const ofClosed = (returns.exec(line) ?? replaced.exec(line))?.groups;
    if (ofClosed) return onlyNames(ofClosed.modes);
    const runs = running.exec(line)?.groups;
    // A closed mode said to run contradicts the notice.
    return (
      runs !== undefined &&
      !modesIn(runs.modes)
        .flat()
        .some((mode) => closed.includes(mode))
    );
  };
  const wordings: readonly Partial<GenericAlert>[] = [
    alert,
    ...(alert.sourceCopies ?? []),
    ...(alert.mergedWording ?? []),
  ];
  return wordings.every(
    ({ title = "", description = "", sourceTranslations = [] }) =>
      [title, ...sentencesOf(description)].every(isHarmless) &&
      sourceTranslations.every(({ text }) => sentencesOf(text).every(isHarmless)),
  );
}

const sentenceBefore = (alert: GenericAlert, index: number) =>
  unaccented([alert.title, ...sentencesOf(alert.description ?? "")][index - 1]!);
