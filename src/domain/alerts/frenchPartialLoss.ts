import type { AgencyManifest, Schematic } from "~/agencies/types";
import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { unaccented } from "./frenchWording";

/** Where a French notice says service is lost, when that is less than the whole network. */
export interface FrenchPartialLoss {
  /** "route" for lines and areas, or "station" where every place is a stop. */
  readonly scope: "route" | "station";
  /** What the notice calls the lines, unaccented and in lower case, such as "5" or "verte". */
  readonly lines: readonly string[];
  /** It loses an area, whose lines it doesn't name. */
  readonly hasArea: boolean;
}

const NUMBER = String.raw`(?:(?:no|n°|#) ?)?[a-z]{0,2}\d{1,4}[a-z]{0,2}(?![\p{L}\d])`;
const AFTER = String.raw`(?![\p{L}\d])`;

/** Built on first use, and matched without accents. */
function compile() {
  const service = "(?:service|autobus|bus|metro|train)s?";
  const stopped = "(?:interrompu|suspendu|annule)e?s?";
  const loss = String.raw`(?<![\p{L}'])(?:(?:aucun|pas de|pas d') ?${service}|services? (?:(?:est|sont|sera|seront) )?(?:temporairement )?${stopped}|services? (?:ne (?:sera|seront|sont)|n'est) pas (?:offert|assure|disponible)s?|(?:interruption|suspension) (?:de |du )?service)${AFTER}`;
  // What may stand between the loss and its place. Anything else leaves the place in doubt.
  const between = String.raw`(?:,? (?:d'autobus|de (?:bus|metro|train)|de transport(?: en commun| collectif)?|regulier|(?:ne sera|n'est) (?:offert|assure|disponible)|aujourd'hui|demain|ce (?:matin|soir)|cette nuit|en soiree|actuellement|presentement|temporairement|jusqu'a nouvel ordre|(?:lun|mar|mercre|jeu|vendre|same)di|dimanche|janvier|fevrier|mars|avril|mai|juin|juillet|aout|septembre|octobre|novembre|decembre|noel|\d{1,4}|1er|\d{1,2} ?h(?: ?\d\d)?|le|les|du|au|de|a|des|et))*?`;
  const list = String.raw`${NUMBER}(?:(?: ?, ?| ?/ ?| ?& ?| et | ou |, et )${NUMBER})*`;
  // A place needs a name, as "sur les lignes" alone is all of them.
  const unnamed = String.raw`(?!(?:aujourd'hui|demain|d'autobus|de (?:bus|metro|transport)|du reseau|en|a|pour|par|le|la|les|l'|et|est|sera|du \d|autre|sont|seront|ne|n'est|circul\p{L}*)${AFTER})`;
  const several = "(?:vertes?|oranges?|jaunes?|bleues?|rouges?|de nuit|scolaires?|express)";
  const place = String.raw`(?:(?:la|le|les|cette|ce|cet|ces) |l')?(?:(?:lignes?|circuits?|parcours) (?<numbers>${list})|(?:ligne|circuit|parcours) ${unnamed}(?<name>[\p{L}][^,.;:()]*)|(?:lignes|circuits) (?<names>${several}${AFTER})|(?<stop>(?:arret|(?<area>secteur))s? (?:(?:no|n°|#) ?)?${unnamed}[\p{L}\d]))`;
  return {
    loss: new RegExp(loss, "gu"),
    placed: new RegExp(
      String.raw`^${between},? (?:(?:sur|a|au|aux|dans|pour|de|du|des) )${place}`,
      "u",
    ),
    /** "Ligne 5 : aucun service", or the title "Ligne 5" over it. */
    headed: new RegExp(String.raw`^(?:sur )?${place}(?= ?(?:[,:-]|$))`, "u"),
    bare: new RegExp(String.raw`^(?:(?:avis|alerte)(?: d'| de |[ :-]+))?${loss}$`, "u"),
    wider: new RegExp(
      String.raw`(?<!\p{L})(?:reseau|ailleurs|partout|(?:les |des )?autres (?:lignes|circuits|parcours|arrets|secteurs)|(?:tous|toutes) (?:les |nos )(?!jours)|l'ensemble)(?!\p{L})`,
      "u",
    ),
    runs: /(?<!\p{L})(?:circul\p{L}*|en service|normal\p{L}*|regulier\p{L}*|maintenu\p{L}*|desservi\p{L}*|pas (?:touche|affecte)\p{L}*)/u,
    english: /\bno (?:bus |transit |metro |train )?service\b/gu,
    englishPlaced:
      /^[^:]{0,40}? (?:on|at|in|for|to|along) (?!all\b)(?:the )?(?:[\w-]+ ){0,3}?(?:routes?|lines?|circuits?|stops?|areas?|sectors?)\b/u,
    englishHeaded: /^(?:routes?|lines?|circuits?|stops?) \w+/u,
  };
}
let compiled: ReturnType<typeof compile> | undefined;

const sentencesOf = (text: string) =>
  text
    .split(/[.!?;](?=\s|$)|[\r\n\u2028\u2029]/u)
    .map(unaccented)
    .filter(Boolean);

/**
 * Reads a French notice that says service is lost only on named lines or at named stops. Undefined
 * for any other notice, and where any sentence in either language may lose more than those places.
 */
export function frenchPartialLoss(
  titles: readonly string[],
  texts: readonly string[],
): FrenchPartialLoss | undefined {
  if (
    ![...titles, ...texts].some((text) => /aucun|pas (?:d|offert|assur)|interr|suspen/iu.test(text))
  )
    return undefined;
  const { loss, placed, headed, bare, wider, runs, english, englishPlaced, englishHeaded } =
    (compiled ??= compile());
  const headings = titles.flatMap(sentencesOf);
  const heading = headings.map((title) => headed.exec(title)?.groups).find(Boolean);
  const isEnglishHeaded = headings.some((title) => englishHeaded.test(title));
  const places: Record<string, string | undefined>[] = [];
  for (const [index, sentence] of [...headings, ...texts.flatMap(sentencesOf)].entries()) {
    const isTitle = index < headings.length;
    if (isTitle && (bare.test(sentence) || /^no service$/u.test(sentence))) continue;
    const found = [...sentence.matchAll(loss)];
    for (const [order, match] of found.entries()) {
      const rest = sentence.slice(match.index + match[0].length, found[order + 1]?.index);
      const place = placed.exec(rest)?.groups ?? headed.exec(sentence)?.groups ?? heading;
      if (!place || (wider.test(rest) && !runs.test(rest))) return undefined;
      places.push(place);
    }
    for (const match of sentence.matchAll(english)) {
      const rest = sentence.slice(match.index + match[0].length);
      if (!englishPlaced.test(rest) && !englishHeaded.test(sentence) && !isEnglishHeaded)
        return undefined;
    }
  }
  if (places.length === 0) return undefined;
  const lines = places.flatMap(({ numbers, name, names }) => [
    ...(numbers?.match(/[a-z]{0,2}\d+[a-z]{0,2}/gu) ?? []),
    ...[name, names].filter((label) => label !== undefined),
  ]);
  const hasArea = places.some(({ area }) => area !== undefined);
  return {
    scope: lines.length > 0 || hasArea ? "route" : "station",
    lines: [...new Set(lines)],
    hasArea,
  };
}

/** {@link frenchPartialLoss} of one notice as its feed gives it, with every translation. */
export function noticePartialLoss({
  title,
  description,
  sourceTranslations = [],
}: Pick<GenericAlert, "title" | "description" | "sourceTranslations">):
  | FrenchPartialLoss
  | undefined {
  const copies = (field: "title" | "description") =>
    sourceTranslations.flatMap((copy) => (copy.field === field ? [copy.text] : []));
  return frenchPartialLoss(
    [title, ...copies("title")],
    [description ?? "", ...copies("description")],
  );
}

interface KnownLines {
  readonly lines?: Schematic["lines"];
  /** Other route IDs the agency's stations list. */
  readonly routeIds: readonly string[];
  readonly routeNames?: NonNullable<AgencyManifest["alertInterpretation"]>["routeNames"];
  /** The number or name riders know each seeded route by, under its ID. */
  readonly seeded?: ReadonlyMap<string, string>;
  /** Puts the IDs of one route's variants under one ID. */
  readonly canonical: (id: string) => string;
}

export interface NamedLines {
  readonly ids: readonly string[];
  /** Some label fits no line, or fits several, so the notice may be about any of them. */
  readonly hasUnknown: boolean;
}

const words = (text: string) =>
  unaccented(text)
    .split(/[^\p{L}\d]+/u)
    .filter(Boolean);

/** The agency's lines a notice names. */
export function namedLines(
  labels: readonly string[],
  { lines = [], routeIds, routeNames = {}, seeded = new Map(), canonical }: KnownLines,
): NamedLines {
  const names = [
    ...lines.map(({ id, name }) => ({ id, name })),
    ...Object.entries(routeNames).flatMap(([id, own]) => own.map((name) => ({ id, name }))),
  ];
  const isOne = (ids: readonly string[]) => new Set(ids.map(canonical)).size === 1;
  const drawn = new Set(names.map(({ id }) => id));
  const find = (label: string): readonly string[] => {
    const isNumber = /\d/u.test(label);
    // A name comes first, before when or why: "verte en raison d'un incident".
    const [word] = isNumber ? [label] : words(label);
    if (word === undefined || (!isNumber && word.length <= 3)) return [];
    const numbered = [...seeded].flatMap(([id, name]) => (unaccented(name) === word ? [id] : []));
    // Two routes of one number can't be told apart.
    if (numbered.length > 0 && !isOne(numbered)) return [];
    const own = [...drawn].filter((id) => id.toLowerCase() === word);
    const listed = [...routeIds, ...seeded.keys()].filter(
      // An ID that looks like a number may belong to a route of another number.
      (id) => id.toLowerCase() === word && unaccented(seeded.get(id) || id) === word,
    );
    const exact = [...own, ...numbered, ...listed];
    if (exact.length > 0) return exact;
    const titled = [...names, ...[...seeded].map(([id, name]) => ({ id, name }))].flatMap(
      ({ id, name }) => (words(name).includes(word) ? [id] : []),
    );
    return isOne(titled) ? titled : [];
  };
  const found = labels.map(find);
  return {
    ids: [...new Set(found.flat())],
    hasUnknown: found.some((ids) => ids.length === 0),
  };
}
