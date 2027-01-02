import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { key, MONTH, WEEKDAY } from "./datedSentences";
import { AGENCY, compilePartialWording, LINE, STATION } from "./partialWording";
import { PLACEHOLDER_ALERT_TITLE } from "./placeholderTitle";
import { alertEffectName, STRUCTURED_ALERT_EFFECTS } from "./rules";

/** What a notice plainly states, when nothing in it may be lost service. */
export type PlainImpact = "harmless" | "delay" | "detour";

/** A loss limited to named places or part of the day, and where it is. */
export interface PartialImpact {
  /** Set when service is lost outright there, rather than delayed or shortened. */
  readonly isLost: boolean;
  /** Station IDs, or both ends of a stretch. All three are empty when the notice bounds nothing. */
  readonly stationIds: readonly string[];
  readonly stretch?: readonly [from: string, to: string];
  readonly lineIds: readonly string[];
}

/** Stations and lines a notice may name. */
export interface NamedNetwork {
  readonly stations: readonly { readonly id: string; readonly name: string }[];
  readonly stationAliases?: Readonly<Record<string, string>>;
  readonly lines?: readonly { readonly id: string; readonly name: string }[];
}

/** Built on first use, as module evaluation must stay cheap. */
function compile() {
  const runs = String.raw`(?:bus(?:es)?|trains?|trams?|trolleys?|streetcars?|ferr(?:y|ies)|boats?|vans?|vehicles?|shuttles?|services?|routes?|lines?|trips?|transit|rail|metro|subway|operations?|system)`;
  const office = String.raw`(?:(?:ticket|customer (?:service|care)|administrati(?:ve|on)|business|sales) (?:offices?|windows?|counters?|cent(?:er|re)s?|desks?|booths?)|offices?)`;
  const parking = String.raw`parking (?:lots?|garages?|areas?|structures?|decks?|spaces?)`;
  // One entrance only, as closing them all closes the station.
  const entrance = String.raw`(?<!\b(?:all|only|every|both|each|sole)\b[^,;:]{0,40})entrance`;
  const facility = String.raw`(?:elevators?|escalators?|stairways?|staircases?|${entrance}|${parking}|${office}|(?:rest|bath|wash)rooms?|toilets?|lavator(?:y|ies))`;
  // Where it is. A joined subject, or anything that runs, may be what the state is about.
  const place = String.raw`(?:(?: (?:at|in|near|on|to|for|from|inside|that|which|serving)) (?:(?!(?:or|but|as|while|so|is|are|was|has|have|will|be|${runs})\b)(?!(?<!\d(?:st|nd|rd|th) )and\b(?! [\w/]+ (?:directions?|streets?|st|ave)\b))(?=\S*[\w&])[\w&./'#()-]+ ){1,24}| )`;
  const state = String.raw`(?:(?:is|are|will|be|been|has|have|remains?|remain|to|now|both|currently|temporarily) )*(?:closed?|closing|out of (?:service|order)|unavailable|not (?:working|available|in service|operating)|inoperable|down|offline)\b(?: to (?:the public|customers|riders))?`;
  const day = String.raw`(?:${WEEKDAY}s?|${MONTH}|today|tonight|tomorrow|christmas|new year'?s?|thanksgiving|eve|day)`;
  return {
    abbreviation: new RegExp(
      String.raw`\b(St|Ave|Blvd|Rd|Dr|Mt|Ft|Jr|Sr|approx|${WEEKDAY}|${MONTH})\.(?=\s)`,
      "giu",
    ),
    /** One entrance, elevator, parking area or office that is shut, and nothing beside it. */
    facility: new RegExp(
      [
        String.raw`\b${facility}(?:,? and (?:(?:the|a|an|its|adjacent|nearby) )*${facility})*${place}${state}`,
        String.raw`\b(?:elevator|escalator): (?:(?!${runs}\b)[\w./'-]+ ){1,8}(?:is )?(?:out of (?:service|order)|unavailable)\b`,
        String.raw`\b(?:temporary )?(?:closure of the ${facility}|${facility} (?:outages?|closures?|repairs?|maintenance|replacement))\b`,
      ].join("|"),
      "gu",
    ),
    /** Phrases whose own words would otherwise read as a loss. */
    exempt: new RegExp(
      [
        // What riders do, and where work ends rather than service.
        String.raw`\barrive early\b`,
        String.raw`\btap off\b`,
        String.raw`\b(?:call|contact) customer service\b`,
        String.raw`\b(?:until )?(?:it|(?:the |this )?(?:work|construction|project)) (?:concludes|ends|is (?:complete|completed|finished))\b`,
        String.raw`\bprotection against (?:\w+ )?disruptions?\b`,
        String.raw`\bfinal destinations?\b`,
        String.raw`\bfrom two tracks to one\b`,
        String.raw`\bover the next few (?:days|weeks|months)\b`,
        String.raw`\bminor delays? to the (?:final|last) (?:train|bus) transfers?\b`,
        String.raw`\bthe final transfer to [\w ]+ will be (?:coordinated|timed)\b`,
        String.raw`\breplac(?:e|es|ing) the temporary stops?\b`,
        String.raw`\b(?:until further notice|(?:any|this|the) inconvenience)\b`,
        String.raw`^effective [\d/]+ only:?$`,
        // Why something is late.
        String.raw`\bdue to (?:an? |the )?(?:earlier )?(?:(?:train|vehicle|car) blocking (?:the )?(?:road|crossing|intersection)|(?:mechanical|operational|technical|operations) issues?|(?:heavy )?traffic|(?:road ?|track ?)?(?:construction|maintenance|works?)|special event)(?=$|[,;:)])`,
      ].join("|"),
      "gu",
    ),
    /** Read only in a notice whose title is about an elevator or entrance. */
    facilityAdvice: new RegExp(
      [
        String.raw`\bcan't (?:enter|exit) (?:the )?station:`,
        String.raw`\bduring (?:this|the) outage\b`,
        String.raw`\breturning the unit to service\b`,
        String.raw`\bemergency repairs\b`,
        String.raw`\brequires immediate replacement\b`,
        String.raw`\bcrews will replace the [a-z]+(?: [a-z]+)?\b`,
        String.raw`\bif an? (?:elevator|escalator) is in service\b`,
        String.raw`\bgo back to\b`,
        String.raw`\ban accessible van\b`,
        String.raw`\b(?:hydraulic|motor|door) (?:\w+ )?failure\b`,
        String.raw`\bwhich may make platforms? inaccessible\b`,
        String.raw`\bbus shuttles? (?:is|are|will be) available to take (?:customers|riders|passengers) to (?:the )?(?:next|nearest) accessible station\b`,
        String.raw`\b(?:the )?only (?:[\w-]+ ){0,5}(?:elevator|escalator)\b`,
        String.raw`\balternate (?:station )?(?:elevators?|entrances?)\b`,
      ].join("|"),
      "gu",
    ),
    /** Any of these, anywhere else in a notice, may be lost service. */
    loss: new RegExp(
      String.raw`\b(?:no|not|cannot|cant|wont|never|none|nothing|nobody|neither|nor|without|unable|un(?:available|served|safe)|zero|lack\w*|only|except\w*|exclud\w*|unless|stopp(?:ed|ing|age)|end(?:s|ed|ing)?|finish\w*|ceas\w*|conclud\w*|terminat\w*|clos(?:e|es|ed|er|ing|ures?)|shut\w*|halt\w*|discontinu\w*|suspen\w*|cancel\w*|annul\w*|eliminat\w*|abandon\w*|withdr\w*|remov\w*|bypass\w*|skip\w*|miss(?:ed|es|ing)?|omit\w*|drop\w*|los[et]|loses|losing|loss(?:es)?|outages?|out|down|offline|in(?:operative|operable|accessible)|disabled|fail\w*|brok\w*|break\w*|strik\w*|picket\w*|walk-?outs?|lock-?outs?|unions?(?! (?:station|square|city|st|street|ave)\b)|home|shelter\w*|avoid\w*|emergenc\w*|evacuat\w*|block\w*|impass\w*|flood\w*|fires?|crash\w*|derail\w*|collision\w*|accidents?|police|threat\w*|paus\w*|hold(?:s|ing)?|held|stuck|strand\w*|stall\w*|frozen|ground(?:ed|ing)|park(?:ed|s)|replac\w*|substitut\w*|instead|alternat\w*|shuttles?|bus bridges?|other (?:plans?|travel|transit|options?|arrangements?)|pass(?:es|ing)? (?:through|by)|(?:buses|trains|services?|trips)(?: [\w-]+){0,3} until (?:\d|noon)|minimal|skeleton|essential|last|final|early|earlier|resum\w*|restor\w*|reopen\w*|interrupt\w*|disrupt\w*|curtail\w*|cut(?:s|ting|back)?|postpon\w*|pulled|scrapped|affected|turn(?:s|ed|ing)? (?:back|around)|short-?turn\w*|limited stops?|temporary (?:bus )?stops?|use (?:the )?(?:[\w-]+ ){0,2}stops?|next (?:bus|train|trip|departure|service)|(?:buses|trains|services?) (?:will )?(?:start|begin)s? (?:on )?${day})\b|\p{L}n't\b|\b(?:will|to|must|have|and|we|buses|trains|trams|ferries|boats|services?|operations|trips|routes|lines) stop\b(?! at (?!\d|noon|midnight))(?<!\b(?:to|and) stop(?= (?:\d|#)))|\b(?:bus|train|tram|ferry|service|route|line|it) stops\b(?! (?:at (?!\d|noon|midnight)|\d|#|id\b))`,
      "u",
    ),
    delay: new RegExp(
      String.raw`\bdelay(?:s|ed)?\b|\bbehind schedule\b|\brunning (?:\w+ ){0,3}late\b|\b(?:minutes?|mins?) late\b|\bsingle[- ]track(?:ing|ed)?\b|\breduced from two tracks to one\b|\b(?:modified|reduced|revised|adjusted|holiday|weekend|saturday|sunday)(?: \w+)? (?:schedules?|timetables?|service|hours)\b|\bschedules? (?:will change|changes?|adjustments?)\b|\bservice amendment for [\d/ -]+: (?:saturday|sunday|weekend|holiday)\b|^(?:saturday|sunday|weekend|holiday) \([\d/]+\)$`,
      "u",
    ),
    detour: /\b(?:detour(?:s|ed|ing)?|re-?rout(?:e|es|ed|ing))\b/u,
    harmless: new RegExp(
      [
        String.raw`\b(?:fares?|fees?|ticket(?:s|ing)?|tap (?:on|off|your)|parking|hiring|recruit(?:ing|ment)|careers?|job (?:fair|openings?)|expo|festival|open house|survey|public (?:meeting|hearing|comment)s?|elevators?|escalators?|entrances?)\b`,
        String.raw`\b(?:monthly|day|weekly|student|\w+) ?pass(?:es)?(?: program)?\b`,
        String.raw`\brid(?:e|es|ing) free\b|\bfree rides?\b`,
        String.raw`\b(?:new stop(?: location)?|stop added|open for service|now serv(?:e|ice)s? stop)\b`,
        String.raw`\b(?:regular|normal) (?:\w+ )?(?:service|schedule)\b|\b(?:additional|extra) (?:service|trains|buses|trips)\b`,
      ].join("|"),
      "u",
    ),
    /** Says nothing on its own about how service runs. */
    neutral: new RegExp(
      [
        String.raw`^(?:[\w.&'-]+ ){0,3}(?:alert|notice|advisory|update|news|reminder|announcement|bulletin)s?$`,
        String.raw`^(?:routes?|rt|lines?):? ?#?[\w, ]{1,20}(?:bound)?$`,
        String.raw`^(?:effective|starting|beginning)?(?: |[\d/:,()-]|\b(?:${day}|\d+(?:st|nd|rd|th)|am|pm|to|through|until|from|on|and|only)\b)+:?$`,
        String.raw`^(?:thank(?:s| you)|we apologi[sz]e|sorry|we appreciate|please (?:plan|allow|visit|check|see|call|contact|use caution|observe|board)|plan ahead|allow extra|use caution|(?:for )?(?:more|additional) (?:info|information|details)|(?:for )?(?:info|details|assistance|questions)\b|visit|click here|learn more|read more|see (?:the|our|below|details|more|schedules?)|customers? (?:can|should)|riders? (?:can|should)|(?:passengers|riders|customers) requiring)\b`,
        String.raw`^(?:new year, new rules|office hours)$`,
        String.raw`^${MONTH} [\d-]+ \(between\b`,
        String.raw`^change at [\w ./&-]+ station beginning\b`,
      ].join("|"),
      "u",
    ),
    /** Why something else happens. Beside harmless wording alone, its effect on riders is unsaid. */
    works:
      /\b(?:work|construction|project|crews|maintenance|infrastructure|communications|article)\b/u,
    subject: new RegExp(
      String.raw`\b(?:${runs}|network|run(?:s|ning)?|operat(?:e|es|ing|ors?)|drivers?|crews?|staff|we|us|everyone|everybody|stations?|stops?|departures?|schedules?|timetables?|travel(?:ing|ling)?)\b`,
      "u",
    ),
    /** What a notice about a shut elevator or entrance may still say about service. */
    running: new RegExp(String.raw`\b(?:${runs}|we|us|everyone|everybody|drivers?)\b`, "u"),
    linking:
      /^(?:at|to|from|between|near|in|via|for|of|towards?|through|the|and|or|serving|on|by|leaving|departing|take|&|\/)$/u,
    beforePlace:
      /^(?:st|street|ave|avenue|rd|road|dr|drive|blvd|pike|way|stations?|line|county|city|airport|transit|metro)$/u,
    number: /^(?:#?[a-z]{0,2}\d[\w:/.,-]*|\$[\d.]+|[a-z])$/u,
    known: new Set(
      // What runs, and who rides.
      (
        "bus buses train trains tram trams trolley trolleys streetcar streetcars ferry ferries service services route routes rt line lines trip trips transit rail metro subway operations system network station stations stop stops platform platforms track tracks departure departures schedule schedules timetable timetables transfer transfers rider riders passenger passengers customer customers operator operators agent " +
        // How it runs.
        "run runs running operate operates operating operated serve serves serving travel traveling travelling traveled ride rides riding board boarding exit exiting enter entering arrive arriving arrives depart departing departs leave leaving continue continues go going take use using meet reach follow expect expected experiencing experience experiences cause caused causing using start starts starting begin begins beginning scheduled planned change changes changed changing adjustment adjustments modified reduced revised adjusted regular normal weekend weekday weekdays weekends holiday holidays special additional extra extended new temporary temporarily usual improved open available added timed coordinated minor major moderate short longer slight significant approximately about up " +
        "delay delays delayed late behind minute minutes min mins hour hours hourly detour detours detoured detouring reroute rerouted single tracking tracked " +
        // Fares, facilities and works.
        "fare fares fee fees free ticket tickets pass passes parking elevator elevators escalator escalators entrance entrances accessible working card tap work works construction maintenance project crossing overpass street road roads traffic installed install fiber optic cable technology infrastructure modernize modernization upgrade upgrades effort control communications dedicated support supporting digital railway strengthen adding critical redundancy pathways expanded improve resilience systems help provide greater protection " +
        // When and where.
        "am pm noon midnight morning afternoon evening evenings night nights overnight daily each every day days week weeks month months year years date dates today tonight tomorrow now next currently between along various locations location located direction directions northbound southbound eastbound westbound nb sb eb wb inbound outbound north south east west side near under over around across city county area areas some two three four " +
        // Grammar.
        "a an the this that these those and or but so as if of to in on at by for from with into onto until before after during through thru while when where which who than more most its it their your our we us you they is are was were be been being has have had will would may might can could should shall do does please notify contact require requires use due because just part all any other both also there here via per effective id amendment remain still happen hiring join team career careers job jobs fair following desired appreciate level including towards toward able item news alert notice advisory update call visit plan ahead allow time thank thanks patience apologize inconvenience info information details"
      ).split(" "),
    ),
    calendar: new RegExp(`^${day}$`, "u"),
  };
}
let compiled: ReturnType<typeof compile> | undefined;

/** Removes links and page furniture, which state nothing, and evens out punctuation. */
const readable = (text: string) =>
  text
    .replace(/&nbsp;|\u00a0/gu, " ")
    .replace(/&amp;/gu, "&")
    // A link alone on its line, or a bare address.
    .replace(/^\[[^\]]*\]\([^)]*\)$/gmu, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(
      /\b(?:https?:\/\/)?(?:[\w-]+\.)+(?:com|org|gov|net|edu|ca|us|info)\b(?:\/[\w/#?=&%.-]*[\w/])?/giu,
      "",
    )
    .replace(/[\u2018\u2019\u02bc]/gu, "'")
    .replace(/[\u2010-\u2015]/gu, "-")
    .replace(/\b([ap])\.m\./giu, "$1m");

/** A notice's text as {@link plainImpactOf} reads it, without links and page furniture. */
export const readNoticeText = readable;

/**
 * Whether lowercase text may state lost, late or rerouted service, for a notice about an elevator
 * or escalator whose own outage is already taken out.
 */
export function statesServiceChange(text: string): boolean {
  compiled ??= compile();
  const { facilityAdvice, exempt, loss, delay, detour } = compiled;
  const rest = text.replace(facilityAdvice, " ").replace(exempt, " ");
  return loss.test(rest) || delay.test(rest) || detour.test(rest);
}

/** Sentences and list items, in their own case. Splitting too often only leaves more unread. */
const partsOf = (text: string): string[] =>
  readable(text)
    .replace(compiled!.abbreviation, "$1")
    .split(/[\r\n•*]+|(?<=[.!?;])(?=\s|[\p{Lu}(]|$)/u)
    .map((part) => part.replace(/^[\s,.()-]+|[\s.!?;,()-]+$/gu, "").replace(/\s+/gu, " "))
    .filter(Boolean);

/** What a partial reading adds to the words above. */
interface Wider {
  readonly known: ReadonlySet<string>;
  readonly linking: RegExp;
  /** Collects names that are no known station or line. */
  readonly unresolved: string[];
}

/** Whether every word is one that is known to be harmless, a number, or plainly a name. */
function isFamiliar(
  part: string,
  masked: string,
  names: ReadonlySet<string>,
  wider?: Wider,
): boolean {
  const { known, linking, beforePlace, number, calendar } = compiled!;
  const left = new Set(
    masked.match(wider ? /[\p{L}\d]+/gu : /[\p{L}\d'$#][\p{L}\d'$#:/.,-]*|&/gu) ?? [],
  );
  // Capitals mark no names in a heading that is all capitals.
  const hasCase = /\p{Ll}{2}/u.test(part);
  const words = part.match(/[\p{L}\d'$#]+(?:[:.,]\d+)*|[&/]/gu) ?? [];
  let previous = "";
  let isAfterName = false;
  return words.every((word, index) => {
    const lower = word.toLowerCase().replace(/'(?:s|re|ll|ve)?$/u, "");
    const next = words[index + 1]?.toLowerCase() ?? "";
    const isPlain =
      known.has(lower) ||
      wider?.known.has(lower) ||
      number.test(lower) ||
      calendar.test(lower) ||
      /^[&/]$/u.test(word);
    const isName =
      names.has(lower) ||
      (hasCase &&
        /^\p{Lu}/u.test(word) &&
        (linking.test(previous) ||
          wider?.linking.test(previous) ||
          isAfterName ||
          number.test(previous) ||
          beforePlace.test(next)));
    if (isName && !isPlain && !names.has(lower)) wider?.unresolved.push(word);
    const isRead =
      isPlain ||
      isName ||
      !(wider
        ? (lower.match(/[\p{L}\d]+/gu) ?? []).some((token) => left.has(token))
        : [...left].some((token) => token.includes(lower)));
    previous = lower;
    isAfterName = isName && !isPlain;
    return isRead;
  });
}

type Reading = PlainImpact | "works" | "neutral" | undefined;

function readPart(
  part: string,
  isFacility: boolean,
  names: ReadonlySet<string>,
  agency: readonly string[],
  wider?: Wider & { readonly exempt: readonly RegExp[] },
): Reading {
  const {
    facility,
    facilityAdvice,
    exempt,
    loss,
    delay,
    detour,
    harmless,
    neutral,
    subject,
    running,
    works,
  } = compiled!;
  const text = part.toLowerCase();
  const closed = text.replace(facility, " ");
  const masked = (wider?.exempt ?? []).reduce(
    (rest, pattern) => rest.replace(pattern, " "),
    (isFacility ? closed.replace(facilityAdvice, " ") : closed).replace(exempt, " "),
  );
  if (loss.test(masked)) return undefined;
  const unnamed = agency
    // A name made of everyday words, such as "The Bus", may mean its vehicles.
    .filter((own) => !own.split(" ").every((word) => compiled!.known.has(word)))
    .reduce((rest, own) => rest.replaceAll(own, " "), masked);
  if ((isFacility ? running : subject).test(unnamed) && !isFamiliar(part, masked, names, wider))
    return undefined;
  if (detour.test(masked)) return "detour";
  if (delay.test(text)) return "delay";
  if (closed !== text || harmless.test(text)) return "harmless";
  // An agency signs a notice with a clerk's initials.
  if (masked !== closed || neutral.test(text) || /^\p{Lu}{2,3}$/u.test(part)) return "neutral";
  if (works.test(text)) return "works";
  // Directions around a shut elevator or entrance.
  if (isFacility && (!/\bstations?\b(?! agent)/u.test(masked) || isFamiliar(part, masked, names)))
    return "neutral";
  return undefined;
}

/** Whether a notice has English text and no category that states a loss. */
function isReadable(alert: GenericAlert): boolean {
  // Another language repeats its English copy. Without one, this can't read it.
  const translations = alert.sourceTranslations ?? [];
  if (
    translations.some(
      (copy) =>
        !isEnglish(copy) &&
        !translations.some((other) => other.field === copy.field && isEnglish(other)),
    )
  )
    return false;
  return !(alert.category && compiled!.loss.test(key(alert.category)));
}
const isEnglish = ({ language }: { readonly language?: string | null }) =>
  !language || /^en\b/iu.test(language);
const shownTitle = (alert: GenericAlert) =>
  alert.title === PLACEHOLDER_ALERT_TITLE ? "" : alert.title;
const nameWords = (agency: readonly string[]) =>
  new Set(agency.flatMap((own) => own.split(/[^\p{L}\d]+/u)).filter(Boolean));

const readings = new WeakMap<GenericAlert, Map<string, PlainImpact | undefined>>();

function read(alert: GenericAlert, agency: readonly string[]): PlainImpact | undefined {
  const effect = alertEffectName(alert.effect);
  const structured = effect ? STRUCTURED_ALERT_EFFECTS[effect] : undefined;
  compiled ??= compile();
  const { loss, facility, exempt } = compiled;
  if (!isReadable(alert)) return undefined;
  const title = shownTitle(alert);
  const names = nameWords(agency);
  const heading = key(readable(title));
  const isFacility =
    heading.search(facility) >= 0 &&
    !loss.test(heading.replace(facility, " ").replace(exempt, " "));
  // Beside a shut elevator, "no service" is the elevator's.
  if (
    structured?.severity === "severe" &&
    !(isFacility && /\b(?:elevator|escalator)s?\b/u.test(heading))
  )
    return undefined;
  const readAll = (text: string) =>
    partsOf(text).map((part) => readPart(part, isFacility, names, agency));
  const body = readAll(alert.description ?? "");
  const translated = (alert.sourceTranslations ?? [])
    .filter(isEnglish)
    .flatMap(({ text }) => readAll(text));
  const all = [...readAll(title), ...body, ...translated];
  if (all.includes(undefined)) return undefined;
  // A heading alone, or beside a bare link, leaves the impact unsaid.
  if (body.every((reading) => reading === "neutral" || reading === "works")) return undefined;
  if (all.includes("detour") || structured?.serviceChange === "detour") return "detour";
  if (all.includes("delay") || structured?.severity === "degraded") return "delay";
  return all.includes("works") && !isFacility ? undefined : "harmless";
}

/**
 * What a notice plainly states, or undefined when any part of its title or body may be lost
 * service or can't be read with confidence. Every sentence must be recognised, so unfamiliar
 * wording is never rated low.
 */
export function plainImpactOf(
  alert: GenericAlert,
  { name = "", shortName = "" }: { readonly name?: string; readonly shortName?: string } = {},
): PlainImpact | undefined {
  const agency = [name, shortName].filter(Boolean).map((own) => own.toLowerCase());
  const named = agency.join("\n");
  let byAgency = readings.get(alert);
  if (!byAgency) readings.set(alert, (byAgency = new Map()));
  if (!byAgency.has(named)) byAgency.set(named, read(alert, agency));
  return byAgency.get(named);
}

let partialWording: ReturnType<typeof compilePartialWording> | undefined;

interface PlaceReader {
  /** Puts a plain word where a known station or line is named, and lists which. */
  readonly mask: (part: string) => {
    readonly text: string;
    readonly stationIds: readonly string[];
    readonly lineIds: readonly string[];
  };
}
const placeReaders = new WeakMap<NamedNetwork, PlaceReader>();

/** A name's pattern: "Street" may be short, and a slash may lose its spaces. */
const namePattern = (name: string) =>
  name
    .trim()
    .split(/[\s/,&-]+/u)
    .filter(Boolean)
    .map((word) =>
      /^st(?:reet)?\.?$/iu.test(word)
        ? String.raw`(?:street|st)\.?`
        : word.replace(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`),
    )
    .join(String.raw`[\s/,&-]+`);

function placeReader(network: NamedNetwork): PlaceReader {
  const known = placeReaders.get(network);
  if (known) return known;
  const ids = new Map<string, Set<string>>();
  const add = (name: string, id: string) => {
    const pattern = namePattern(name).toLowerCase();
    if (pattern) ids.set(pattern, (ids.get(pattern) ?? new Set()).add(id));
  };
  const named = [
    ...network.stations.map(({ id, name }) => [name, id] as const),
    // A stop ID isn't part of any name.
    ...Object.entries(network.stationAliases ?? {}).filter(([alias]) => !alias.startsWith("stop:")),
  ];
  for (const [name, id] of named) add(name, id);
  const whole = new Set(ids.keys());
  // "Bay Point" or "SFO" alone, where only one station's name holds it and no ordinary words.
  for (const [name, id] of named) {
    for (const piece of name.split(/[/()]/u).map((text) => text.trim())) {
      const isPlainWords = piece
        .toLowerCase()
        .split(/\s+/u)
        .every((word) => compiled!.known.has(word) || partialWording!.known.has(word));
      if (piece.length < 3 || isPlainWords || whole.has(namePattern(piece).toLowerCase())) continue;
      add(piece, id);
    }
  }
  const patterns = [...ids].filter(([, own]) => own.size === 1);
  const stationNames = patterns.map(([pattern]) => pattern).sort((a, b) => b.length - a.length);
  const stationOf = patterns.map(
    ([pattern, own]) => [new RegExp(`^${pattern}$`, "iu"), [...own][0]!] as const,
  );
  // "Red Line" may be listed as "Red, Yellow and Blue lines".
  const lineStems = (network.lines ?? []).flatMap(({ id, name }) => {
    const stem = /^(.*\S)\s+line$/iu.exec(name.trim())?.[1];
    return stem ? [{ id, stem: namePattern(stem) }] : [];
  });
  const lineOf = lineStems.map(
    ({ id, stem }) => [new RegExp(String.raw`(?:^|[\s/])${stem}(?=[\s,/]|$)`, "iu"), id] as const,
  );
  const stems = lineStems
    .map(({ stem }) => stem)
    .sort((a, b) => b.length - a.length)
    .join("|");
  const stations = stationNames.length
    ? new RegExp(String.raw`(?<![\p{L}\d])(?:${stationNames.join("|")})(?![\p{L}\d])`, "giu")
    : undefined;
  const lineList = stems
    ? new RegExp(
        String.raw`(?<![\p{L}\d])(?:(?:${stems})(?:(?: line)?(?:, and |, | and | or |/)))*(?:${stems}) (?:lines?(?![\p{L}\d])|(?=trains?\b))`,
        "giu",
      )
    : undefined;
  const reader: PlaceReader = {
    mask: (part) => {
      const lineIds: string[] = [];
      const stationIds: string[] = [];
      let text = part;
      // Lowercase words are no names.
      const isName = (match: string) => /^[\p{Lu}\d]/u.test(match);
      if (lineList)
        text = text.replace(lineList, (match) => {
          if (!isName(match)) return match;
          for (const [pattern, id] of lineOf) if (pattern.test(match)) lineIds.push(id);
          return /\s$/u.test(match) ? `${LINE} ` : LINE;
        });
      if (stations)
        text = text.replace(stations, (match) => {
          if (!isName(match)) return match;
          stationIds.push(stationOf.find(([pattern]) => pattern.test(match))![1]);
          return STATION;
        });
      return { text, stationIds: [...new Set(stationIds)], lineIds: [...new Set(lineIds)] };
    },
  };
  placeReaders.set(network, reader);
  return reader;
}

type PartialReading =
  | {
      readonly kind: "background" | "aside" | "added-hours";
      readonly isService?: boolean;
    }
  | {
      readonly kind: "impact";
      readonly stationIds: readonly string[];
      readonly lineIds: readonly string[];
      readonly isStretch?: boolean;
      readonly isLost?: boolean;
      /** It also names somewhere unknown, so what is known doesn't bound it. */
      readonly isUnbounded: boolean;
    };

function readPartially(
  part: string,
  names: ReadonlySet<string>,
  agency: readonly string[],
  places: PlaceReader,
  { isAddedHours, previous }: { readonly isAddedHours: boolean; readonly previous?: string },
): PartialReading | undefined {
  const wording = partialWording!;
  const { loss, subject } = compiled!;
  const { text: masked, stationIds, lineIds } = places.mask(part);
  const unresolved: string[] = [];
  const text = masked.replace(wording.directions, (direction) => {
    unresolved.push(direction);
    return "bound";
  });
  const lower = text.toLowerCase();
  if (wording.addedHours.test(lower)) return { kind: "added-hours" };
  if (wording.addedHeading.test(lower)) return { kind: "background" };
  const lost = { kind: "impact", stationIds, lineIds, isLost: true, isUnbounded: false } as const;
  if (wording.closedStretch.test(lower)) return { ...lost, isStretch: true };
  // Hours added after the regular day take nothing from it.
  const isLeftOut = isAddedHours && lower.search(wording.withinAddedHours) >= 0;
  if (!isLeftOut && (wording.closedStations.test(lower) || wording.closedLines.test(lower)))
    return lost;
  // Hours that end early, or start late, leave part of a normal day without service.
  const hours = lower.match(wording.hours) ?? [];
  if (
    !wording.slowed.test(lower) &&
    (wording.lateStart.test(lower) || hours.some((range) => !wording.fullDay.test(range)))
  )
    return undefined;
  if (wording.followsAside.test(lower)) {
    if (previous !== "aside") return undefined;
    return { kind: "aside" };
  }
  const wider = { known: wording.known, linking: wording.linking, unresolved };
  const added = isAddedHours ? [wording.withinAddedHours] : [];
  const phrases = [wording.limited, ...added, wording.exempt];
  const isAside =
    wording.aside.test(lower) && !wording.runs.test(lower) && !wording.everyone.test(lower);
  if (isAside) {
    const rest = phrases
      .reduce((left, pattern) => left.replace(pattern, " "), lower.replace(compiled!.exempt, " "))
      .replace(wording.asideLimits, " ");
    if (loss.test(rest)) return undefined;
    // An ordinary word in the agency's name, such as "area", doesn't mean the agency.
    const isOrdinary = (word: string) => compiled!.known.has(word) || wording.known.has(word);
    const named = new Set([...[...names].filter((word) => !isOrdinary(word)), STATION, LINE]);
    if (!subject.test(rest) && !rest.split(/[^\p{L}\d]+/u).some((word) => named.has(word)))
      return { kind: "aside" };
    return isFamiliar(text, rest, names, wider) ? { kind: "aside" } : undefined;
  }
  const isLimited = [wording.limited, ...added].some((pattern) => lower.search(pattern) >= 0);
  const reading = readPart(text, false, names, agency, { ...wider, exempt: phrases });
  const rest = phrases.reduce(
    (left, pattern) => left.replace(pattern, " "),
    lower.replace(compiled!.exempt, " "),
  );
  // Read for every sentence, as it also lists the names that are no known place.
  const isEveryWordKnown = isFamiliar(text, rest, names, wider);
  const impact = {
    kind: "impact",
    stationIds,
    lineIds,
    isUnbounded: isAddedHours || !isEveryWordKnown || unresolved.length > 0,
  } as const;
  const named = agency.reduce((left, own) => left.replaceAll(own, AGENCY), rest);
  if (!isAddedHours && wording.doubtful.test(named)) return undefined;
  if (reading === "delay" || reading === "detour") {
    const isPart = !isAddedHours && !wording.slowed.test(lower) && wording.stretch.test(rest);
    return isPart && reading === "delay" ? undefined : impact;
  }
  if (reading === undefined && (loss.test(rest) || !isEveryWordKnown)) return undefined;
  if (isLimited || wording.running.test(lower) || isAddedHours) return impact;
  const isService = reading !== "neutral" && wording.runs.test(rest);
  if (reading) return { kind: "background", isService };
  // "Trains run until noon" is no loss word away from a shutdown.
  return isService && wording.bounded.test(rest) ? undefined : { kind: "background", isService };
}

/** Sentences a rich-text page runs together, split where its spacing marks a new one. */
const paragraphsOf = (text: string) =>
  text
    .replace(/(?:&nbsp;|\u00a0)+(?= ?[\p{Lu}\d])/gu, "\n")
    .replace(/(?<=\p{Ll}[.!?]?)(?=(?:Christmas|New Year|[A-Z]{4,} staff)\b)/gu, "\n")
    .split(/\n[^\S\n]*\n+/u);

const partialReadings = new WeakMap<
  GenericAlert,
  { readonly network: NamedNetwork; readonly impact: PartialImpact | undefined }
>();

/**
 * Where a notice limits what is lost, or undefined unless every sentence is recognised and each
 * loss is at a named place, in part of the day, or in hours added after it. A named place that
 * loses all service is only bounded, never lowered, and one that isn't known stays unread.
 */
export function partialImpactOf(
  alert: GenericAlert,
  { name = "", shortName = "" }: { readonly name?: string; readonly shortName?: string } = {},
  network: NamedNetwork = NO_NETWORK,
): PartialImpact | undefined {
  const known = partialReadings.get(alert);
  if (known?.network === network) return known.impact;
  const agency = [name, shortName].filter(Boolean).map((own) => own.toLowerCase());
  const impact = readPartialImpact(alert, agency, network);
  partialReadings.set(alert, { network, impact });
  return impact;
}
const NO_NETWORK: NamedNetwork = { stations: [] };

function readPartialImpact(
  alert: GenericAlert,
  agency: readonly string[],
  network: NamedNetwork,
): PartialImpact | undefined {
  compiled ??= compile();
  partialWording ??= compilePartialWording();
  const effect = alertEffectName(alert.effect);
  if (effect && STRUCTURED_ALERT_EFFECTS[effect]?.severity === "severe") return undefined;
  if (!isReadable(alert)) return undefined;
  const names = nameWords(agency);
  const places = placeReader(network);
  const impacts: Extract<PartialReading, { kind: "impact" }>[] = [];
  let isWide = false;
  let saysMore = false;
  /** Whether a text states an impact, or undefined when a sentence is unread. */
  const readAll = (text: string): boolean | undefined => {
    let hasImpact = false;
    for (const block of paragraphsOf(text)) {
      let isAddedHours = false;
      let previous: string | undefined;
      for (const part of partsOf(block)) {
        const reading = readPartially(part, names, agency, places, { isAddedHours, previous });
        if (!reading) return undefined;
        previous = reading.kind;
        isWide ||= partialWording!.wide.test(part.toLowerCase());
        if (reading.kind === "added-hours") isAddedHours = true;
        if (reading.kind !== "impact") {
          saysMore ||= reading.isService === true;
          continue;
        }
        impacts.push(reading);
        hasImpact = true;
      }
    }
    return hasImpact;
  };
  if (readAll(shownTitle(alert)) === undefined) return undefined;
  // A heading alone leaves the impact unsaid.
  if (!readAll(alert.description ?? "")) return undefined;
  const copies = (alert.sourceTranslations ?? []).filter(isEnglish);
  if (copies.some(({ text }) => readAll(text) === undefined)) return undefined;
  const isBounded =
    !isWide &&
    impacts.every(
      ({ stationIds, lineIds, isUnbounded }) =>
        !isUnbounded && stationIds.length + lineIds.length > 0,
    );
  const isLost = impacts.some((impact) => impact.isLost);
  // Beside a closure, anything more said of service may be about the rest of it.
  if (isLost && saysMore) return undefined;
  if (!isBounded) return isLost ? undefined : { isLost, stationIds: [], lineIds: [] };
  const stationIds = [...new Set(impacts.flatMap((impact) => impact.stationIds))];
  const lineIds = [...new Set(impacts.flatMap((impact) => impact.lineIds))];
  const stretches = impacts.filter((impact) => impact.isStretch);
  if (stretches.length > 0) {
    // One stretch alone has two known ends. Beside another loss, its middle would go unsaid.
    return impacts.every((impact) => impact.isStretch) && stationIds.length === 2
      ? { isLost, stationIds: [], stretch: [stationIds[0]!, stationIds[1]!], lineIds: [] }
      : undefined;
  }
  // A sentence about a whole line reaches past the stations another one names.
  if (stationIds.length > 0 && impacts.some((impact) => impact.stationIds.length === 0))
    return isLost ? undefined : { isLost, stationIds: [], lineIds: [] };
  return { isLost, stationIds, lineIds };
}
