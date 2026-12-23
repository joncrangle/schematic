import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { key, MONTH, WEEKDAY } from "./datedSentences";
import { PLACEHOLDER_ALERT_TITLE } from "./placeholderTitle";
import { alertEffectName, STRUCTURED_ALERT_EFFECTS } from "./rules";

/** What a notice plainly states, when nothing in it may be lost service. */
export type PlainImpact = "harmless" | "delay" | "detour";

/** Built on first use, as module evaluation must stay cheap. */
function compile() {
  const runs = String.raw`(?:bus(?:es)?|trains?|trams?|trolleys?|streetcars?|ferr(?:y|ies)|boats?|vans?|vehicles?|shuttles?|services?|routes?|lines?|trips?|transit|rail|metro|subway|operations?|system)`;
  const office = String.raw`(?:(?:ticket|customer (?:service|care)|administrati(?:ve|on)|business|sales) (?:offices?|windows?|counters?|cent(?:er|re)s?|desks?|booths?)|offices?)`;
  const parking = String.raw`parking (?:lots?|garages?|areas?|structures?|decks?|spaces?)`;
  // One entrance only, as closing them all closes the station.
  const entrance = String.raw`(?<!\b(?:all|only|every|both|each|sole)\b[^,;:]{0,40})entrance`;
  const facility = String.raw`(?:elevators?|escalators?|stairways?|staircases?|${entrance}|${parking}|${office}|restrooms?)`;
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

/** Sentences and list items, in their own case. Splitting too often only leaves more unread. */
const partsOf = (text: string): string[] =>
  readable(text)
    .replace(compiled!.abbreviation, "$1")
    .split(/[\r\n•*]+|(?<=[.!?;])(?=\s|[\p{Lu}(]|$)/u)
    .map((part) => part.replace(/^[\s,.()-]+|[\s.!?;,()-]+$/gu, "").replace(/\s+/gu, " "))
    .filter(Boolean);

/** Whether every word is one that is known to be harmless, a number, or plainly a name. */
function isFamiliar(part: string, masked: string, names: ReadonlySet<string>): boolean {
  const { known, linking, beforePlace, number, calendar } = compiled!;
  const left = new Set(masked.match(/[\p{L}\d'$#][\p{L}\d'$#:/.,-]*|&/gu) ?? []);
  // Capitals mark no names in a heading that is all capitals.
  const hasCase = /\p{Ll}{2}/u.test(part);
  const words = part.match(/[\p{L}\d'$#]+(?:[:.,]\d+)*|[&/]/gu) ?? [];
  let previous = "";
  let isAfterName = false;
  return words.every((word, index) => {
    const lower = word.toLowerCase().replace(/'(?:s|re|ll|ve)?$/u, "");
    const next = words[index + 1]?.toLowerCase() ?? "";
    const isPlain =
      known.has(lower) || number.test(lower) || calendar.test(lower) || /^[&/]$/u.test(word);
    const isName =
      names.has(lower) ||
      (hasCase &&
        /^\p{Lu}/u.test(word) &&
        (linking.test(previous) || isAfterName || number.test(previous) || beforePlace.test(next)));
    const isRead = isPlain || isName || ![...left].some((token) => token.includes(lower));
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
  const masked = (isFacility ? closed.replace(facilityAdvice, " ") : closed).replace(exempt, " ");
  if (loss.test(masked)) return undefined;
  const unnamed = agency
    // A name made of everyday words, such as "The Bus", may mean its vehicles.
    .filter((own) => !own.split(" ").every((word) => compiled!.known.has(word)))
    .reduce((rest, own) => rest.replaceAll(own, " "), masked);
  if ((isFacility ? running : subject).test(unnamed) && !isFamiliar(part, masked, names))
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

const readings = new WeakMap<GenericAlert, Map<string, PlainImpact | undefined>>();

function read(alert: GenericAlert, agency: readonly string[]): PlainImpact | undefined {
  const effect = alertEffectName(alert.effect);
  const structured = effect ? STRUCTURED_ALERT_EFFECTS[effect] : undefined;
  compiled ??= compile();
  const { loss, facility, exempt } = compiled;
  // Another language repeats its English copy. Without one, this can't read it.
  const translations = alert.sourceTranslations ?? [];
  const isEnglish = ({ language }: { readonly language?: string | null }) =>
    !language || /^en\b/iu.test(language);
  if (
    translations.some(
      (copy) =>
        !isEnglish(copy) &&
        !translations.some((other) => other.field === copy.field && isEnglish(other)),
    )
  )
    return undefined;
  if (alert.category && loss.test(key(alert.category))) return undefined;
  const title = alert.title === PLACEHOLDER_ALERT_TITLE ? "" : alert.title;
  const names = new Set(agency.flatMap((own) => own.split(/[^\p{L}\d]+/u)).filter(Boolean));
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
  const translated = translations.filter(isEnglish).flatMap(({ text }) => readAll(text));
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
