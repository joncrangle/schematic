import type { AgencyManifest } from "~/agencies/types";
import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { HOLIDAY, key, MONTH, plain, WEEKDAY } from "./datedSentences";
import { PLACEHOLDER_ALERT_TITLE } from "./placeholderTitle";
import { readNoticeText } from "./plainImpact";

interface UnlistedRouteSources {
  /** Raw route IDs the manifest leaves out of the timetable. */
  readonly excludedRouteIds: readonly string[];
  /** Every route and line the agency lists, by ID and by name. */
  readonly listed: readonly string[];
  readonly manifest?: Partial<Pick<AgencyManifest, "name" | "shortName">>;
}

/** Built on first use, as module evaluation must stay cheap. */
function compile() {
  const label = String.raw`\d{1,4}[a-z]?`;
  const routes = String.raw`(?:bus )?routes? (?<labels>${label}(?:(?:, and |, | and | & |/)${label})*)(?<name>(?:(?: - | )[\p{L}'./ -]{2,50}?)?)`;
  const day = String.raw`(?:${HOLIDAY}|${WEEKDAY}|(?:${WEEKDAY},? )?${MONTH} \d{1,2}(?:st|nd|rd|th)?(?:,? \d{4})?|today|tomorrow)`;
  const when = String.raw`(?:,? until further notice|,? (?:on |from )?${day}(?:(?:,| and| to| through| until|,? and) ${day})*)`;
  const why = String.raw`due to (?:the )?(?:${HOLIDAY}(?: holiday)?|(?:snow|(?:winter |severe |bad )?weather|(?:road|weather|winter driving) conditions|(?:a )?road closures?))`;
  const lost = String.raw`(?:(?:will not|won't) (?:be )?(?:operat(?:e|ing)|run(?:ning)?)|(?:is|are) not (?:operating|running)|(?:is|are|will be|has been|have been) (?:cancell?ed|suspended)|(?:has|have|will have) no service)`;
  const lead = String.raw`(?:please (?:be advised|note) that )?`;
  return {
    loss: new RegExp(
      String.raw`^${lead}(?:${why},? )?${routes} ${lost}(?:${when})?(?: ${why})?(?:${when})?$`,
      "iu",
    ),
    heading: new RegExp(`^${routes}$`, "iu"),
    /** Says nothing of its own about what is lost. */
    asides: [
      new RegExp(
        String.raw`^(?:regular|normal) (?:bus |transit )?service (?:will resume|resumes)${when}$`,
        "iu",
      ),
      /^for (?:more|further|additional) information(?: on schedules)?(?: and to sign up for alerts)?,? (?:please )?visit(?: (?:us at|our website))?$/iu,
    ],
    thanks:
      /^(?<sender>[\p{L}' ]*?) ?(?:thanks?|apologi[sz]es?)(?: you)? for (?:your patience|(?:any|the) inconvenience(?: this may cause)?)(?: and (?:thanks?(?: you)?|apologi[sz]es?) for (?:your patience|(?:any|the) inconvenience(?: this may cause)?))?$/iu,
    /** Destinations are capitalised, so a second subject such as "and all buses" never fits. */
    destination: /^(?:[ /-]+\p{Lu}[\p{Ll}'.]+)*$/u,
    transitWord:
      /\b(?:all|every|any|entire|whole|other|both|each|the|system(?:wide)?|network|regular|local|city|regional|routes?|lines?|bus(?:es)?|trains?|trips?|transit|services?|operations?|handy\w*|para\w*)\b/iu,
  };
}
let compiled: ReturnType<typeof compile> | undefined;

const SUFFIXED_ID = /^(\d+[a-z]?)(-[a-z]+)$/iu;

/** Each excluded route's rider number, for a feed that writes its route 90 as "90-VER". */
function unlistedNumbers({ excludedRouteIds, listed }: UnlistedRouteSources) {
  const names = listed.map((name) => name.toLowerCase());
  // "Route 162" may also mean a listed 162A.
  const taken = new Set(names.flatMap((name) => name.match(/\d+/gu) ?? []));
  return new Map(
    excludedRouteIds.flatMap((id) => {
      const [, number, suffix] = SUFFIXED_ID.exec(id.toLowerCase()) ?? [];
      // Other IDs often differ from the number riders see, so they prove nothing.
      return number &&
        names.some((name) => name.endsWith(suffix!)) &&
        !taken.has(String(Number.parseInt(number, 10)))
        ? [[number, id] as const]
        : [];
    }),
  );
}

/**
 * The excluded routes a notice is wholly about, or undefined where anything it says may reach
 * further. Every sentence must be recognised, and a number that is merely unknown never counts:
 * it may be a renumbered or newer route.
 */
export function onlyUnlistedRoutes(
  { title, description, sourceTranslations = [] }: GenericAlert,
  sources: UnlistedRouteSources,
): readonly string[] | undefined {
  const numbers = unlistedNumbers(sources);
  if (numbers.size === 0) return undefined;
  const { loss, heading, asides, thanks, destination, transitWord } = (compiled ??= compile());
  const { name = "", shortName = "" } = sources.manifest ?? {};
  const senders = new Set(["we", ...key(`${name} ${shortName}`).split(" ")]);
  const found = new Set<string>();
  const namesUnlisted = (groups: Record<string, string> | undefined) => {
    if (!groups || !destination.test(groups.name!) || transitWord.test(groups.name!)) return false;
    const ids = key(groups.labels)
      .split(/[^\da-z]+/u)
      .filter((word) => /\d/u.test(word))
      .map((number) => numbers.get(number));
    for (const id of ids) if (id) found.add(id);
    return ids.every((id) => id !== undefined);
  };
  let statesLoss = false;
  const isRead = (sentence: string) => {
    const lost = loss.exec(sentence);
    if (lost) {
      statesLoss = true;
      return namesUnlisted(lost.groups);
    }
    if (asides.some((pattern) => pattern.test(sentence))) return true;
    const sender = thanks.exec(sentence)?.groups?.sender;
    if (sender !== undefined)
      return key(sender)
        .split(" ")
        .every((word) => !word || senders.has(word));
    return namesUnlisted(heading.exec(sentence)?.groups);
  };
  const isTitleRead =
    title === PLACEHOLDER_ALERT_TITLE ||
    // A board's caption for the effect, which the body limits.
    /^no service$/iu.test(title.trim()) ||
    sentencesOf(title).every(isRead);
  const areRead = [description ?? "", ...sourceTranslations.map(({ text }) => text)]
    .filter((text) => text !== title)
    .flatMap(sentencesOf)
    .every(isRead);
  return isTitleRead && areRead && statesLoss ? [...found] : undefined;
}

const sentencesOf = (text: string): readonly string[] =>
  readNoticeText(text)
    .split(/[\r\n]+|(?<=[.!?;])(?=\s)/u)
    .map((sentence) => plain(sentence.replace(/[\s.!;]+$/u, "")).trim())
    .filter(Boolean);
