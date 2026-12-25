import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import {
  type FrenchDates,
  isPlainFrenchTitle,
  mayCloseInFrench,
  readFrenchClosure,
} from "./frenchWording";
import { PLACEHOLDER_ALERT_TITLE } from "./placeholderTitle";
import { isSpanish } from "./riderWording";

/** A first look every notice pays for, so it stays one small pattern. */
const SPANISH_WORD =
  /(?<![\p{L}\d])(?:servicios?|autob(?:ús|uses|úses)|rutas?|paradas?|hoy|desv[ií]os?|desviad[oa]s?|horarios?|l[ií]neas|ascensor(?:es)?|elevador(?:es)?|retrasos?|cerrad[oa]s?|suspendid[oa]s?|cancelad[oa]s?|debido|tren(?:es)?)(?![\p{L}\d])/iu;

const DAYS = "Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday".split("|");
const SPANISH_DAYS = "domingo|lunes|martes|miercoles|jueves|viernes|sabado".split("|");
const MONTHS =
  "January|February|March|April|May|June|July|August|September|October|November|December".split(
    "|",
  );
const SPANISH_MONTHS =
  "enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre".split(
    "|",
  );

const ACCENTS: Readonly<Record<string, string>> = {
  a: "[aá]",
  e: "[eé]",
  i: "[ií]",
  o: "[oó]",
  u: "[uúü]",
  n: "[nñ]",
};
/** Latin letters, as `\p{L}` is slow to compile for any case. */
const LETTER = "a-zß-ÿ";
/** A whole-word pattern written without accents, which feeds often drop. */
const phrase = (source: string) =>
  new RegExp(
    String.raw`(?<![${LETTER}\d])(?:${source.replace(/\\\w(?:\{[^}]*\})?|\(\?<?[!=:]|\[[^\]]*\]|[aeioun]/gu, (part) => ACCENTS[part] ?? part)})(?![${LETTER}\d])`,
    "gi",
  );

/** Built on first use, as only a Spanish notice with no other copy needs it. */
function compile() {
  const day = SPANISH_DAYS.join("|");
  const month = SPANISH_MONTHS.map((name) => `${name}|${name.slice(0, 3)}\\.?`).join("|");
  const mode =
    "autobus|autobuses|bus|transporte|transito|tren ligero|tren|trenes|metro|tranvias?|ferry|ferris|transbordador(?:es)?|barcos?";
  const kind = `(?: de (${mode})(?: publico)?(?: (?:y|e|o|u|ni)(?: de)? (${mode}))?)?`;
  const modeName = (word: string) => {
    if (/ ligero$/iu.test(word)) return "light rail";
    if (/^tranv/iu.test(word)) return "streetcar";
    if (/^tr[aá]ns(?:p|it)/iu.test(word)) return "transit";
    // An agency's metro may be its rail or its subway, and "train" is either.
    if (/^(?:tren|metro)/iu.test(word)) return "train";
    return /^(?:f|trans|barco)/iu.test(word) ? "ferry" : "bus";
  };
  const what = `(?: (local|regular|expreso))?${kind}`;
  const service = (kindOf?: string, quality?: string, other?: string) =>
    [
      quality?.replace(/^expreso$/iu, "express"),
      kindOf && modeName(kindOf),
      other && `or ${modeName(other)}`,
    ]
      .filter(Boolean)
      .concat("service")
      .join(" ");
  const stopped = (state: string) => (/^s/iu.test(state) ? "suspended" : "cancelled");
  const run = "(?:oper|circul|funcion)";
  const being = "(?:esta|estan|se encuentran?|permanecen?|quedan?)(?: temporalmente)?";
  const willBe = "(?:estara|seran?|quedaran?|permanecera)n?(?: temporalmente)?";
  const vehicles = "(?:autobuses|buses|rutas|trenes|tranvias|ferris|barcos)";
  const dayName = (name: string) =>
    DAYS[SPANISH_DAYS.indexOf(name.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase())]!;
  const monthName = (name: string) =>
    MONTHS[SPANISH_MONTHS.findIndex((full) => full.startsWith(name.slice(0, 3).toLowerCase()))]!;
  const date = `(?:(${day}),? )?(\\d{1,2}|primero)(?:ro|o|°|º)? (?:de )?(${month})(?:(?: del?|,)? (20\\d\\d))?`;
  const named = ([name, on, of, year]: readonly (string | undefined)[]) =>
    `${name ? `${dayName(name)}, ` : ""}${monthName(of!)} ${/^p/iu.test(on!) ? 1 : on}${year ? `, ${year}` : ""}`;
  type Replacement = string | ((whole: string, ...groups: (string | undefined)[]) => string);
  const entries: readonly (readonly [string, Replacement])[] = [
    // Days
    [
      `(?:del|desde el) ${date} (?:al|hasta el) ${date}`,
      (_, ...parts) => `from ${named(parts.slice(0, 4))} through ${named(parts.slice(4))}`,
    ],
    [
      `(?:el |del )?(?:(${day}),? )?(?:el )?(\\d{1,2}|primero)(?:ro|o|°|º)? (?:al|a) (\\d{1,2}) de (${month})(?:(?: del?|,)? (20\\d\\d))?`,
      (_, _name, first, last, of, year) =>
        `from ${monthName(of!)} ${first === "primero" ? 1 : first} through ${monthName(of!)} ${last}${year ? `, ${year}` : ""}`,
    ],
    [
      `(?:(el) )?(?:(${day}),? )?(?:el )?(\\d{1,2}|primero)(?:ro|o|°|º)?(?: (?:y|e|ni) (?:el )?(\\d{1,2}))? (?:de )?(${month})(?:(?: del?|,)? (20\\d\\d))?`,
      (_, on, name, date, other, of, year) =>
        `${on ? "on " : ""}${name ? `${dayName(name)}, ` : ""}${monthName(of!)} ${/^p/iu.test(date!) ? 1 : date}${other ? ` and ${other}` : ""}${year ? `, ${year}` : ""}`,
    ],
    // Some feeds put the day first.
    [
      "(1[3-9]|2\\d|3[01])/(\\d{1,2})(/\\d{2,4})?",
      (whole, date, of, year = "") =>
        Number(of) <= 12 && whole !== "24/7" ? `${of}/${date}${year}` : whole,
    ],
    ["(?:el )?(?:dia de )?(?:la )?(?:vispera de navidad|nochebuena)", "Christmas Eve"],
    ["(?:el )?(?:dia de )?(?:la )?(?:vispera de (?:ano nuevo)|nochevieja)", "New Year's Eve"],
    ["(?:el )?dia de navidad|(?<!(?:de|la|feliz) )navidad", "Christmas Day"],
    ["(?:el )?(?:dia de )?(?<!feliz )ano nuevo", "New Year's Day"],
    ["(?:el )?dia de accion de gracias", "Thanksgiving Day"],
    [`(?:los )(${day})s?`, (_, name) => `on ${dayName(name!)}s`],
    [`(el )?(${day})`, (_, on, name) => `${on ? "on " : ""}${dayName(name!)}`],
    [
      "(?:por|durante) (?:el resto|lo que queda|lo que resta) del dia(?: de hoy)?",
      "for the rest of the day",
    ],
    ["(?:durante )?todo el dia", "all day"],
    ["hasta nuevo aviso", "until further notice"],
    ["(?:el dia de )?hoy", "today"],
    ["esta noche", "tonight"],
    ["(?:por|de|en) la manana", "in the morning"],
    ["manana", "tomorrow"],
    ["ahora|actualmente|en este momento", "currently"],
    // Service that isn't there
    [
      `no (?:hay|habra) servicios?(?: (local|regular))? de (?!(?:${mode})\\b|ruta|linea|fin |el |la |las |los )([${LETTER}\ue000-\uf8ff\\d]+)(?: (?:ni|y|o)(?: de)? ([${LETTER}\ue000-\uf8ff\\d]+))?`,
      (whole, quality, operator, other) =>
        /^[\p{Lu}\p{Co}]/u.test(operator!) && (!other || /^[\p{Lu}\p{Co}]/u.test(other))
          ? `no ${quality ? `${quality} ` : ""}${operator}${other ? ` or ${other}` : ""} service`
          : whole,
    ],
    [
      `no (?:se )?(?:hay|habra|(?<=se )(?:prest|ofrec|proporcion|brind)(?:a|e|ara|era)) (?:ningun )?servicios?${what}`,
      (_, quality, of, other) => `no ${service(of, quality, other)}`,
    ],
    [
      `no (?:(?:prest|ofrec|proporcion|brind)(?:amos|emos|aremos|eremos)|tenemos|tendremos) (?:ningun )?servicios?${what}`,
      (_, quality, of, other) => `we will not provide ${service(of, quality, other)}`,
    ],
    [
      `no (?:(?:prest|ofrec|proporcion|brind)(?:an?|en?|aran?|eran?)|tiene|tendran?) (?:ningun )?servicios?${what}`,
      (_, quality, of, other) => `will not provide ${service(of, quality, other)}`,
    ],
    [`sin servicios?${what}`, (_, quality, of, other) => `no ${service(of, quality, other)}`],
    [`no (?:hay|habra) (?:ningun )?(?:autobus|autobuses|buses)`, "no buses"],
    ["no (?:hay|habra) (?:ningun )?tren(?:es)?", "no trains"],
    [
      `no ${run}(?:a|an|ara|aran) (?:ningun|los|las) (?:autobus|autobuses|buses)`,
      "no buses will operate",
    ],
    [`no ${run}(?:a|an|ara|aran) (?:(?:ningun|los) )?tren(?:es)?`, "no trains will operate"],
    [`(${vehicles}) no ${run}an`, (_, of) => `${of} are not operating`],
    [`no ${run}aran?|no estaran? (?:en servicio|operativ[oa]s?)`, "will not operate"],
    ["no (?:seran?|estaran?) atendid[oa]s?|no se atenderan?", "will not be served"],
    // A stop that ends is no route's loss.
    [
      "(paradas?(?![^.;\\n]*(?:servicio|ruta|linea))[^.;\\n]*) se suspenderan?",
      (_, stop) => `${stop} will be closed`,
    ],
    ["suspension (?:del?|de todo el) servicio", "suspension of service"],
    ["fuera de servicio", "out of service"],
    ["en servicio", "in service"],
    // Its state
    [`tarifas? (?:${being}|${willBe}|han sido) suspendidas?`, "fares are free"],
    [`no ${being} (?:suspendid|cancelad)[oa]s?`, "is operating"],
    [
      "(?:ha|han) sido (suspend|cancel)(?:id|ad)[oa]s?",
      (_, state) => `has been ${stopped(state!)}`,
    ],
    ["(?:hemos|ha|han) (suspend|cancel)(?:id|ad)o", (_, state) => `has ${stopped(state!)}`],
    ["se suspenderan?", "will be suspended"],
    ["se cancelaran?", "will be cancelled"],
    ["suspenderan?", "will suspend"],
    [`(?:se )?(?:ha|han)(?: sido)? (?:reanudad|restablecid|normalizad)[oa]s?`, "has resumed"],
    ["se reanudaran?", "will resume"],
    ["reanudad[oa]s?|restablecid[oa]s?", "resumed"],
    ["reabiert[oa]s?", "reopened"],
    [`no ${being}`, "is not"],
    [willBe, "will be"],
    [being, "is"],
    ["estamos", "we are"],
    ["estaremos|permaneceremos", "we will be"],
    ["suspendid[oa]s?", "suspended"],
    ["cancelad[oa]s?", "cancelled"],
    ["cerrad[oa]s?", "closed"],
    ["cierres? de (?:las )?(?:carreteras|calles|vias)", "road closures"],
    ["cierres?", "closure"],
    // What it is about
    ["(?:se )?desviaran?|(?:will be )?desviad[oa]s?", "detoured"],
    ["se desvian?", "detours"],
    ["desvios?", "detour"],
    ["retrasos?|demoras?", "delays"],
    ["retrasad[oa]s?", "delayed"],
    ["ascensor(?:es)?|elevador(?:es)?", "elevator"],
    ["escaleras? (?:mecanicas?|electricas?)", "escalator"],
    ["avisos? de servicio festivo", "holiday service notice"],
    ["avisos? de servicio", "service notice"],
    ["avisos?(?: importantes?)?|alertas?", "notice"],
    ["todo el servicio|todos los servicios", "all service"],
    ["todas (?:las|nuestras) rutas de (?:autobus|autobuses|buses)", "all bus routes"],
    ["todas (?:las|nuestras) lineas de (?:autobus|autobuses|buses)", "all bus lines"],
    // An agency's own name is masked, so this can't be a part such as an express line.
    [
      "todas (?:las|nuestras) (rutas|lineas) (?:de )?([\ue000-\uf8ff])",
      (_, of, name) => `all ${name} ${/^r/iu.test(of!) ? "routes" : "lines"}`,
    ],
    ["todas (?:las|nuestras) rutas", "all routes"],
    ["todas (?:las|nuestras) lineas", "all lines"],
    ["todos los (?:autobuses|buses)", "all buses"],
    [
      `(?:(?:el|los) )?servicios? de (${mode})(?: publico)?(?: y(?: de)? (${mode}))?`,
      (_, of, other) => `${modeName(of!)}${other ? ` and ${modeName(other)}` : ""} service`,
    ],
    ["(?:el )?servicio local", "local service"],
    ["(?:el |los )?servicios?", "service"],
    ["(?:los )?(?:autobuses|buses)", "buses"],
    ["(?:los )?trenes", "trains"],
    ["(?:los )?tranvias", "streetcars"],
    ["(?:los )?(?:ferris|transbordadores|barcos)", "ferries"],
    ["(?:la )?rutas?(?= [\\d#])", "route"],
    ["(?:las )?rutas", "routes"],
    ["(?:la )?ruta", "route"],
    ["(?:la )?linea", "line"],
    ["(?:la )?parada(?: de (?:autobus|autobuses))?", "stop"],
    ["(?:las )?paradas(?: de (?:autobus|autobuses))?", "stops"],
    ["(?:la )?estacion", "station"],
    ["(?:el )?centro de (?:transito|transporte)", "transit center"],
    ["(?:nuestra |la )?oficinas?", "office"],
    ["atencion al cliente", "customer service"],
    ["tarifas?", "fares"],
    [`horario (?:de|del) (?:dia )?(${DAYS.join("|")})`, (_, name) => `${name} schedule`],
    ["horario (?:de|del) fin de semana", "weekend schedule"],
    ["fin(?:es)? de semana", "weekend"],
    ["horario (?:festivo|de dias? festivos?)", "holiday schedule"],
    ["horarios? (?:reducidos?|limitados?|modificados?)", "reduced schedule"],
    ["horarios?", "schedule"],
    [`${run}aran?`, "will operate"],
    [`${run}an?`, "operate"],
    ["con normalidad|normalmente", "normally"],
    // How it is joined, which may bound or date it
    ["(?:debido a|a causa de|por causa de)(?: las?| los)?|(?:debido al|a causa del)", "due to"],
    ["a partir del?", "starting"],
    ["hasta(?: el| la| las)?", "until"],
    ["desde(?: el| la| las)?", "from"],
    ["antes del?", "before"],
    ["despues del?", "after"],
    ["entre", "between"],
    ["excepto|salvo|menos", "except"],
    ["si|en caso de", "if"],
    ["podrian?|puede|pueden", "may"],
    ["solo|solamente|unicamente", "only"],
    ["este|esta", "this"],
    ["(?:trabajos|obras)(?: de construccion)?|construccion", "construction"],
    ["nieve", "snow"],
    ["hielo", "ice"],
    ["tormentas?", "storm"],
    ["inundacion(?:es)?", "flooding"],
    ["clima|mal tiempo", "weather"],
    ["huelga", "strike"],
    ["en(?: el| la| las| los)?(?= on )", ""],
    ["en(?: el| la| las| los)?", "on"],
    ["calle", "street"],
    ["carreteras?", "roads"],
    ["y|e", "and"],
    ["o|u|ni", "or"],
  ];
  return entries.map(([source, english]) => ({ pattern: phrase(source), english }) as const);
}
let glossary: ReturnType<typeof compile> | undefined;

/** Wording that shows a text is, or also holds, another language's own. */
const OTHER_LANGUAGE =
  /(?<![\p{L}\d'’])(?:the|and|will|is|are|be|been|has|have|with|due|closed|cancell?ed|suspended|holiday|detour(?:s|ed)?|delay(?:s|ed)?|for|from|until|our|we|you|please|not|service|schedule|des|et|au|aux|une|est|sont|pour|dans|avec|aucun|votre|notre|nous|vous)(?![\p{L}\d'’])/iu;
/** Private-use characters, which no text or pattern holds. */
const NAME_MARK = 0xe000;
const LINKS = /\[([^\]]*)\]\([^)]*\)|https?:\/\/\S+|\S+@\S+/gu;

/**
 * Restates a Spanish text's service wording in English, for the readers that rate and date it. It
 * is never shown. Undefined when the text isn't Spanish alone, so another language reads as it did.
 */
function inEnglish(
  text: string | undefined,
  names: readonly string[],
  isBesideSpanish = false,
): string | undefined {
  if (!text || !(isBesideSpanish || SPANISH_WORD.test(text))) return undefined;
  // A name such as "ESTA" is no Spanish word, and "Transit Service" no English one.
  const masked = names.reduce(
    (rest, name, index) => rest.replaceAll(name, String.fromCodePoint(NAME_MARK + index)),
    text.normalize("NFC"),
  );
  const bare = masked.replace(LINKS, " ");
  if (!(isBesideSpanish || SPANISH_WORD.test(bare)) || OTHER_LANGUAGE.test(bare)) return undefined;
  glossary ??= compile();
  const english = glossary.reduce(
    (rest, { pattern, english: words }) =>
      typeof words === "string"
        ? rest.replace(pattern, words)
        : rest.replace(pattern, (whole, ...groups) => words(whole, ...groups)),
    masked,
  );
  return names.reduce(
    (rest, name, index) => rest.replaceAll(String.fromCodePoint(NAME_MARK + index), name),
    english,
  );
}

/** Common words that show a sentence after a Spanish one goes on in Spanish. */
const SPANISH_FILLER =
  /(?<![\p{L}\d])(?:el|la|los|las|de|del|feliz|felices|gracias|y)(?![\p{L}\d])/iu;

/**
 * Splits a text that says a thing in English and then in Spanish, or the other way round.
 * Undefined unless each language is one unbroken run, so nothing is read out of its order.
 */
export function spanishHalf(
  text: string,
): { readonly spanish: string; readonly rest: string } | undefined {
  if (!SPANISH_WORD.test(text) || !OTHER_LANGUAGE.test(text)) return undefined;
  const parts = text.split(/\s*[\r\n]+\s*|\s+[/|]\s+|(?<=[.!?])\s+/u).filter(Boolean);
  const marks: boolean[] = [];
  for (const part of parts)
    marks.push(
      !OTHER_LANGUAGE.test(part) &&
        (SPANISH_WORD.test(part) || (marks.at(-1) === true && SPANISH_FILLER.test(part))),
    );
  const changes = marks.filter((mark, index) => index > 0 && mark !== marks[index - 1]).length;
  if (changes !== 1) return undefined;
  const joined = (isSpanishPart: boolean) =>
    parts.filter((_, index) => marks[index] === isSpanishPart).join("\n");
  return { spanish: joined(true), rest: joined(false) };
}

interface FrenchClosure {
  readonly title: string;
  readonly description: string | undefined;
  readonly days: readonly number[];
}

/** A French notice that says plainly which days nothing runs, or undefined for any other. */
function frenchClosure(
  { title, description }: Pick<GenericAlert, "title" | "description">,
  names: readonly string[],
  dates: FrenchDates,
): FrenchClosure | undefined {
  if (!mayCloseInFrench(`${title}\n${description ?? ""}`)) return undefined;
  const isLabel =
    title === PLACEHOLDER_ALERT_TITLE ||
    isPlainFrenchTitle(names.reduce((rest, name) => rest.replaceAll(name, " "), title));
  const none = { english: "", days: [] };
  const heading = isLabel ? none : readFrenchClosure(title, dates);
  const body = description ? readFrenchClosure(description, dates) : none;
  if (!heading || !body) return undefined;
  const days = [...new Set([...heading.days, ...body.days])];
  if (days.length === 0) return undefined;
  return {
    title: heading.english || "Holiday notice",
    description: description && (body.english || heading.english),
    days,
  };
}

/** Stands in for "aujourd'hui" where the feed doesn't say which day that is. */
const UNDATED_TODAY = Date.UTC(9999, 0, 1);
const undatedToday = (text: string | undefined) => text?.replaceAll("on January 1, 9999", "today");

/** {@link frenchClosure}, which keeps "today" as it is where the day isn't known. */
function restatedFrench(
  alert: GenericAlert,
  names: readonly string[],
  posted: number | undefined,
): Pick<FrenchClosure, "title" | "description"> | undefined {
  const near = alert.startsAt || alert.updatedAt;
  if (posted !== undefined) return frenchClosure(alert, names, { near, posted });
  const closure = frenchClosure(alert, names, { near, posted: UNDATED_TODAY });
  return (
    closure && {
      title: undatedToday(closure.title)!,
      description: undatedToday(closure.description),
    }
  );
}

/**
 * A notice worded only in Spanish, or a French one that says which days nothing runs, restated for
 * the readers. Undefined for any other. Give the day it was posted only where the feed states it.
 */
export function restatedInEnglish(
  alert: GenericAlert,
  names: readonly string[],
  posted?: number,
): GenericAlert | undefined {
  const french = restatedFrench(alert, names, posted);
  const description = french ? french.description : inEnglish(alert.description, names);
  // A short title, such as "Aviso", is known as Spanish by its description.
  const title = french
    ? french.title
    : alert.title === PLACEHOLDER_ALERT_TITLE
      ? undefined
      : inEnglish(alert.title, names, description !== undefined);
  if (title === undefined && description === undefined) return undefined;
  const restated = new Map([
    [alert.title, title],
    [alert.description, description],
  ]);
  const others = alert.sourceTranslations?.filter(({ text }) => !restated.get(text));
  // Another copy already says it in a language the readers know.
  const isRepeated = (field: "title" | "description", english: string | undefined) =>
    english !== undefined &&
    others?.some((copy) => copy.field === field && !isSpanish(copy.language));
  if (isRepeated("title", title) || isRepeated("description", description)) return undefined;
  return {
    ...alert,
    title: title ?? alert.title,
    description: description ?? alert.description,
    riderWording: alert.riderWording ?? {
      title: alert.title,
      ...(alert.description ? { description: alert.description } : {}),
    },
    sourceTranslations: alert.sourceTranslations?.map((copy) => {
      const english = restated.get(copy.text);
      return english === undefined ? copy : { ...copy, text: english, language: "en" };
    }),
  };
}
