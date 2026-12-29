import { MONTH, plain, WEEKDAY } from "./datedSentences";
import { ROUTE_LOSS_TRIP_COUNT } from "./routeLossTrips";

/** Built on first use, as module evaluation must stay cheap. */
function compile() {
  const trip = String.raw`#?(?:\d{1,5}[a-z]{0,2}|[a-z]{1,2}\d{1,4})`;
  const trips = String.raw`(?:trips?|runs?) (?<trips>${trip}(?:(?: ?, ?(?:and |& ?)?| ?(?:and|&|/) ?)${trip})*),?`;
  const state = String.raw`(?:(?:is|are|was|were|has|have|will)(?: (?:been|be|now|currently|temporarily|being))* )?`;
  const lost = String.raw`(?:${state}(?:suspended|cancell?ed)|(?:will|is|are) not (?:be )?(?:run|running|operate|operating))`;
  return {
    /** "340 Chile line trips 2N & 2S has been suspended". */
    after: new RegExp(
      String.raw`^(?:the )?(?<label>.{1,60}? )?${trips} ${lost}(?<rest>\b.*)$`,
      "iu",
    ),
    /** "Trips 1N,1S on the 810 Mora route have been cancelled". */
    before: new RegExp(
      String.raw`^(?:the )?${trips} (?:on|for|of) (?:the )?(?<label>.{1,60}?) ${lost}(?<rest>\b.*)$`,
      "iu",
    ),
    /** Joins something else to the trips, or loses more than them. */
    joined:
      /[,;:/&+()]|\b(?:and|or|nor|plus|with|also|both|as well|trips?|runs?|stops?|stations?)\b/iu,
    beyond:
      /\b(?:routes?|lines?|services?|trips?|runs?|buses|trains|also|both|too|plus|follow(?:ed|ing)?|as (?:is|are|well|will)|along with)\b/iu,
    loss: /\b(?:no|not|none|never|without|cannot|only|except\w*|excluding|unless|clos(?:e|ed|es|ing|ures?)|suspen\w*|cancel\w*|ceas\w*|halt\w*|paus\w*|shut(?!tle)\w*|stop(?:s|ped|ping)|end(?:s|ed|ing)|last|final|earl(?:y|ier)|limited|reduced|some|most|several|many|out of service|unavailable|strikes?|emergency|evacuat\w*|off the roads?)\b|n['\u2019]t\b/iu,
    wide: /\b(?:all|every|entire|whole|other|remaining|rest|system|network)\b|wide\b/iu,
    day: new RegExp(
      String.raw`\b(?:${MONTH}\b|${WEEKDAY}\b|tomorrow|tonight|next|week(?:s|end)?|days?|month|further notice)|\d/\d`,
      "iu",
    ),
    resumes: /\bresum/iu,
    clock: /\b(?:at|by) \d{1,2}(?::\d\d)? ?[ap]\.?m\b/iu,
    runs: /^(?<subject>.{1,80}?) (?:will (?:run|operate|be running|be operating)|(?:is|are) (?:running|operating))(?: (?:as scheduled|on[- ]time|on schedule|normally|as normal))$/iu,
    generic: /^(?:the|on|all|other|remaining|routes?|lines?|service|trips?|runs?|am|pm|and|&)$/iu,
    tripId: /^(?:\d{1,5}[a-z]{1,2}|[a-z]{1,2}\d{1,4})$/iu,
  };
}
let compiled: ReturnType<typeof compile> | undefined;

const wordsOf = (text: string) =>
  text
    .toLowerCase()
    .split(/[\s,/]+/u)
    .filter(Boolean);

/**
 * Whether an English notice loses only trips it names, as in "340 Chile line trips 2N & 2S has been
 * suspended", so its route still runs. False where any other words may lose more, and where it
 * names enough trips to be the whole route without saying that the rest of it runs.
 */
export function losesOnlyNamedTrips(title: string, description = ""): boolean {
  if (!/\b(?:trips?|runs?) #?[a-z]{0,2}\d/iu.test(`${title}\n${description}`)) return false;
  const { after, before, joined, beyond, loss, wide, day, resumes, clock, runs, generic, tripId } =
    (compiled ??= compile());
  // A feed may cut its title short of the text below it.
  const texts = description.startsWith(title.trim()) ? [description] : [title, description];
  const sentences = texts
    .flatMap((text) => text.replace(/https?:\S+/gu, "").split(/[.!?](?=\s|$)|[\r\n]+/u))
    .map(plain)
    .filter(Boolean);
  const lost = new Set<string>();
  const labels = new Set<string>();
  const others: string[] = [];
  for (const sentence of sentences) {
    const found = (before.exec(sentence) ?? after.exec(sentence))?.groups;
    if (!found) {
      others.push(sentence);
      continue;
    }
    const { label = "", rest = "" } = found;
    if ([joined, loss, wide].some((words) => words.test(label))) return false;
    if ([beyond, loss, wide].some((words) => words.test(rest))) return false;
    for (const word of wordsOf(label)) labels.add(word);
    for (const id of found.trips!.toLowerCase().match(/[a-z]*\d+[a-z]*/gu)!) lost.add(id);
  }
  if (lost.size === 0) return false;
  // The rest of the same route, or of its trips, and nothing on another route.
  const runsOn = (sentence: string) => {
    const subject = runs.exec(sentence)?.groups?.subject;
    return (
      subject !== undefined &&
      wordsOf(subject).every(
        (word) => generic.test(word) || labels.has(word) || (tripId.test(word) && !lost.has(word)),
      )
    );
  };
  for (const sentence of others) {
    if (loss.test(sentence)) return false;
    if (wide.test(sentence) && !runsOn(sentence)) return false;
    // Service that is back on a later day is lost until then.
    if (resumes.test(sentence) && (!clock.test(sentence) || day.test(sentence))) return false;
  }
  return lost.size < ROUTE_LOSS_TRIP_COUNT || others.some(runsOn);
}
