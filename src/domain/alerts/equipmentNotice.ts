import { alertEffectName } from "./rules";
import { readNoticeText, statesServiceChange } from "./plainImpact";

/** One published text of a notice, merged copies and translations included. */
export interface NoticeText {
  readonly text: string;
  readonly field?: "title" | "description";
  readonly language?: string | null;
}

export interface EquipmentNotice {
  /** The headline riders see. It must be about the equipment itself. */
  readonly heading: string;
  readonly texts: readonly NoticeText[];
  readonly effects: readonly (string | number | undefined)[];
  readonly category?: string | null;
}

/** Effects that leave the impact unsaid. Any other is the operator's own statement of one. */
const UNSTATED_EFFECTS = new Set([
  "UNKNOWN_EFFECT",
  "OTHER_EFFECT",
  "NO_EFFECT",
  "ACCESSIBILITY_ISSUE",
]);

/** Built on first use, as module evaluation must stay cheap. */
function compile() {
  const unit = String.raw`(?:elevators?|escalators?|lifts?)`;
  const units = String.raw`${unit}(?:(?:,? (?:and|or) |, | & |/)(?:the )?${unit})*`;
  // Where it is. A joined subject would share the state, so "and" may only join directions.
  const place = String.raw`(?: (?:at|in|near|on|to|for|from|inside|that|which|serving|connecting|leading|between)(?: (?!(?:or|but|as|while|so|is|are|was|were|has|have|will|be)\b)(?!and\b(?! [\w/]+ (?:directions?|streets?|st|ave)\b))(?!& (?:the )?(?:stations?|stops?|platforms?|entrances?|trains?|service)\b)[\w&./'#()-]*[\w)&]){1,24})?`;
  const work = String.raw`(?:replacements?|repairs?|maintenance|moderni[sz]ation|upgrades?|refurbishment|renovations?|inspections?)`;
  const state = String.raw`(?:(?: (?:is|are|will|be|been|has|have|remains?|now|both|all|currently|temporarily))* (?:closed|out of (?:service|order)|o/s|unavailable|not (?:working|available|in service|in operation|operating)|inoperable|broken|down|offline))`;
  const unitFr = String.raw`(?:ascenseurs?|elevateurs?|escaliers? (?:mecaniques?|roulants?))`;
  const placeFr = String.raw`(?: (?!(?:et|ou|mais|que|qui|pendant|est|sont|sera|seront)\b)[\w&./'#()-]*[\w)]){0,16}(?: (?:est|sont|sera|seront)(?: (?:actuellement|temporairement))?)?`;
  return {
    /** The equipment itself is out or being worked on. */
    outage: new RegExp(
      [
        // After a reason, the state belongs to whatever the reason explains.
        String.raw`\b(?=[el])(?<!\b(?:due to|because of|owing to|after|following|with|by)\b[^.;:]{0,30})${units}${place}${state}\b(?: to (?:the public|customers|riders)\b)?(?: for (?:[\w-]+ )?${work}\b)?`,
        String.raw`\b${unit}: (?:[\w./'-]+ ){1,8}(?:is )?(?:out of (?:service|order)|unavailable)\b`,
        String.raw`\b${units} (?:outages?|closures?|work|${work})\b`,
        String.raw`\b${units} (?:is |are )?being (?:replaced|repaired|upgraded|moderni[sz]ed)\b`,
        String.raw`\bclosure of (?:the )?${units}\b`,
        String.raw`\b(?:replac(?:e|ing)|repair(?:ing)?|upgrad(?:e|ing)|moderni[sz](?:e|ing)|install(?:ing)?)(?: (?:the|an?|all|its|our|both|one|two|three|four|first|second|third|new|old|aging|ageing|existing)){0,4} ${units}\b`,
        String.raw`\b${unitFr}${placeFr} (?:hors service|en panne|fermee?s?|indisponibles?|non disponibles?|en (?:reparation|entretien))\b`,
      ].join("|"),
      "gu",
    ),
    /** How riders manage without it. */
    advice: new RegExp(
      [
        String.raw`\b(?:no|without) (?:elevator|escalator|lift|step-free|barrier-free|wheelchair|accessible) access\b`,
        String.raw`\b(?:next|nearest) accessible station\b`,
        String.raw`\binaccessible to (?:ada (?:passengers|customers|riders)|(?:people|customers|passengers|riders) (?:using|in|with) (?:wheelchairs?|mobility (?:aids?|devices?)|disabilities))\b`,
        String.raw`\breplace (?:bridge|elevator|escalator|lift|street|overpass) access\b`,
        String.raw`\b(?:during|while) (?:the|this) (?:elevator |escalator )?(?:outage|replacement|closure|work)\b`,
        String.raw`\badditional (?:trip|travel) time to complete detours?\b`,
        String.raw`\balternat(?:e|ive) (?:accessible )?(?:travel )?(?:options?|routes?)\b`,
        String.raw`\b${units}${place} (?:has |have )?resumed (?:operations?|service)\b`,
        String.raw`\bwho (?:require|need) (?:the use of )?(?:an? |the )?${unit}\b(?:(?!\b(?:no|not|clos\w*|skip\w*|bypass\w*)\b)[^.;]){0,200}? instead\b`,
        String.raw`\b(?:one|two|three|\d+) blocks? (?:north|south|east|west|away)`,
        String.raw`\bexcluding (?:holidays|weekends)(?: and (?:holidays|weekends))?\b`,
        String.raw`\b(?:due to|for) (?:[\w-]+ )?${work}\b`,
        String.raw`\b(?:early|late) (?:in )?20\d{2}\b`,
        String.raw`\bpas d'acces par (?:ascenseur|escalier mecanique)\b`,
        String.raw`\bsans obstacles?\b`,
        String.raw`\bjusqu'a nouvel ordre\b`,
      ].join("|"),
      "gu",
    ),
    /** Shuttles run for riders who need the equipment, not in place of trains. */
    accessShuttle:
      /\baccessible (?:shuttle|bus|van)\b|\bshuttles?\b[^.;]{0,60}\b(?:accessible station|(?:bridge|elevator|escalator|lift) access)\b/u,
    shuttle: /\b(?:bus )?shuttles?\b/gu,
    /** Changed service that the shared loss, delay and detour wording leaves out. */
    change: new RegExp(
      [
        String.raw`\b(?:relocat\w*|moved?|moving|reduced|modified|revised|adjusted|limited|express|(?:new|holiday|special|different) (?:schedules?|timetables?)|local|non-?stop|single[- ]track\w*|evacuat\w*)\b`,
        // Any statement of how trains run, other than an access shuttle's.
        String.raw`\b(?:trains?|trams?|streetcars?|buses|(?<!this )service) (?:(?:to|from|towards?) [^.;,]{1,40} )?(?:will|are|is|may|must|run|runs|running|operate|operates|operating|board|boards|use|uses|depart|departs|serve|serves|begin|begins|start|starts)\b`,
        String.raw`\b(?:ferm\w*|interr\w*|suspen\w*|annul\w*|supprim\w*|aucune?s?|sans|pas|retard\w*|detour\w*|devi\w*|navettes?|perturb\w*|ralenti\w*|remplac\w*|deplacee?s?|deplacements?|evacu\w*|greve|limitee?s?|reduite?s?|modifi\w*|(?:non|plus) desservi\w*|hors service|arret (?:de|du) service)\b`,
      ].join("|"),
      "u",
    ),
  };
}
let compiled: ReturnType<typeof compile> | undefined;

const MENTION = /elevator|escalator|lift|ascenseur|[eé]l[eé]vateur|escalier/iu;

const plain = (text: string) =>
  readNoticeText(text)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .toLowerCase()
    .replace(/\s+/gu, " ");

const isRead = ({ language }: NoticeText) => !language || /^(?:en|fr)\b/iu.test(language);

/**
 * Whether a notice is about an elevator, escalator or lift and nothing else. Any wording that may
 * close a stop or change service, in any copy or translation, keeps the notice's own rating, and
 * so does an effect that states an impact or a language this can't read.
 */
export function isEquipmentNotice({ heading, texts, effects, category }: EquipmentNotice): boolean {
  if (!MENTION.test(heading)) return false;
  compiled ??= compile();
  const { outage, advice, accessShuttle, shuttle, change } = compiled;
  const title = plain(heading);
  if (title.search(outage) < 0) return false;
  if (
    effects.some((effect) => {
      const name = alertEffectName(effect);
      return name !== undefined && !UNSTATED_EFFECTS.has(name);
    })
  )
    return false;
  const unread = texts.filter((text) => !isRead(text));
  if (
    unread.some(
      ({ field }) => !texts.some((text) => text.field === field && text.text && isRead(text)),
    )
  )
    return false;
  const read = [
    title,
    ...texts.filter(isRead).map(({ text }) => plain(text)),
    // A category may only label the outage, such as "Out of service".
    plain(category ?? "").replace(/^out of service$/u, ""),
  ];
  const isAccessShuttle = read.some((text) => accessShuttle.test(text));
  return read.every((text) => {
    const equipmentLeft = text.replace(advice, " ").replace(outage, " ");
    const rest = isAccessShuttle ? equipmentLeft.replace(shuttle, " ") : equipmentLeft;
    return !change.test(rest) && !statesServiceChange(rest);
  });
}
