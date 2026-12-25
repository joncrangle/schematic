import type { AgencyManifest, Schematic } from "~/agencies/types";
import { unaccented } from "./frenchWording";

/** Where a French notice says service is lost, when that is less than the whole network. */
export interface FrenchPartialLoss {
  /** "route" for named lines, or "station" where every place is a stop or an area. */
  readonly scope: "route" | "station";
  /** What the notice calls the lines, unaccented and in lower case, such as "5" or "verte". */
  readonly lines: readonly string[];
}

const NUMBER = String.raw`(?:(?:no|n°|#) ?)?[a-z]{0,2}\d{1,4}[a-z]{0,2}(?![\p{L}\d])`;
const AFTER = String.raw`(?![\p{L}\d])`;

/** Built on first use, and matched without accents. */
function compile() {
  const service = "(?:service|autobus|bus|metro|train)s?";
  const stopped = "(?:interrompu|suspendu|annule)e?s?";
  const loss = String.raw`(?<![\p{L}'])(?:(?:aucun|pas de|pas d') ?${service}|services? (?:(?:est|sont|sera|seront) )?(?:temporairement )?${stopped}|(?:interruption|suspension) (?:de |du )?service)${AFTER}`;
  // What may stand between the loss and its place. Anything else leaves the place in doubt.
  const between = String.raw`(?:,? (?:d'autobus|de (?:bus|metro|train)|de transport(?: en commun| collectif)?|regulier|(?:ne sera|n'est) (?:offert|assure|disponible)|aujourd'hui|demain|ce (?:matin|soir)|cette nuit|en soiree|actuellement|presentement|temporairement|jusqu'a nouvel ordre|(?:lun|mar|mercre|jeu|vendre|same)di|dimanche|janvier|fevrier|mars|avril|mai|juin|juillet|aout|septembre|octobre|novembre|decembre|noel|\d{1,4}|1er|\d{1,2} ?h(?: ?\d\d)?|le|les|du|au|de|a|des|et))*?`;
  const list = String.raw`${NUMBER}(?:(?: ?, ?| ?/ ?| ?& ?| et | ou |, et )${NUMBER})*`;
  // A place needs a name, as "sur les lignes" alone is all of them.
  const unnamed = String.raw`(?!(?:aujourd'hui|demain|d'autobus|de (?:bus|metro|transport)|du reseau|en|a|pour|par|le|la|les|l'|et|est|sera|du \d|autre|sont|seront|ne|n'est|circul\p{L}*)${AFTER})`;
  const several = "(?:vertes?|oranges?|jaunes?|bleues?|rouges?|de nuit|scolaires?|express)";
  const place = String.raw`(?:(?:la|le|les|cette|ce|cet|ces) |l')?(?:(?:lignes?|circuits?|parcours) (?<numbers>${list})|(?:ligne|circuit|parcours) ${unnamed}(?<name>[\p{L}][^,.;:()]*)|(?:lignes|circuits) (?<names>${several}${AFTER})|(?<stop>(?:arret|secteur)s? (?:(?:no|n°|#) ?)?${unnamed}[\p{L}\d]))`;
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
  if (![...titles, ...texts].some((text) => /aucun|pas d|interr|suspen/iu.test(text)))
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
  return { scope: lines.length > 0 ? "route" : "station", lines: [...new Set(lines)] };
}

interface KnownLines {
  readonly lines?: Schematic["lines"];
  readonly routeIds: ReadonlySet<string>;
  readonly routeNames?: NonNullable<AgencyManifest["alertInterpretation"]>["routeNames"];
}

const words = (text: string) =>
  unaccented(text)
    .split(/[^\p{L}\d]+/u)
    .filter(Boolean);

/** The IDs of the agency's lines a notice names. A name that fits several stands for none. */
export function namedLineIds(
  labels: readonly string[],
  { lines = [], routeIds, routeNames = {} }: KnownLines,
): readonly string[] {
  const named = [
    ...lines.map(({ id, name }) => ({ id, name })),
    ...Object.entries(routeNames).flatMap(([id, names]) => names.map((name) => ({ id, name }))),
  ];
  const ids = [...new Set([...named.map(({ id }) => id), ...routeIds])];
  const only = (found: readonly string[]) => (new Set(found).size === 1 ? found[0] : undefined);
  return [
    ...new Set(
      labels.flatMap((label) => {
        if (/\d/u.test(label)) {
          const byId = ids.find((id) => id.toLowerCase() === label);
          const byName = named.flatMap(({ id, name }) => (words(name).includes(label) ? [id] : []));
          return byId ?? only(byName) ?? [];
        }
        // The name comes first, before when or why: "verte en raison d'un incident".
        const [first] = words(label);
        const isName = first !== undefined && first.length > 3;
        const byName = named.flatMap(({ id, name }) =>
          isName && words(name).includes(first) ? [id] : [],
        );
        return only(byName) ?? [];
      }),
    ),
  ];
}
