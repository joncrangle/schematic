import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { key, sentencesOf } from "./datedSentences";

const mayCloseOffice =
  /\b(?:offices?|lobb(?:y|ies)|customer (?:service|care)|call cent(?:er|re)s?|(?:ticket|information) (?:windows?|counters?|desks?|booths?))\b[\s\S]*\bclosed\b/iu;

/** Built on first use, as module evaluation must stay cheap. */
function compile() {
  // Anything that runs, or that may widen or deny what the sentence says.
  const wider = String.raw`(?:bus(?:es)?|trains?|trams?|ferr(?:y|ies)|vans?|vehicles?|shuttles?|services?|routes?|lines?|trips?|rides?|stops?|stations?|terminals?|transit|rail|metro|system|network|agency|operat\w*|run(?:s|ning)?|drivers?|dispatch\w*|we|everything|everyone|everywhere|all|also|too|else|both|likewise|no|not|nor|neither|nothing|none|only|except|cancel\w*|suspen\w*|strike)`;
  const kind = String.raw`(?:customer (?:service|care)|administrati(?:ve|on)|admin|business|main|ticket|sales|information|billing)`;
  const desk = String.raw`(?:(?:${kind} )?(?:offices?|lobb(?:y|ies)|call cent(?:er|re)s?)|${kind} (?:windows?|counters?|desks?|booths?|cent(?:er|re)s?)|customer (?:service|care))`;
  // An agency's own name may hold a word such as "transit".
  const owner = String.raw`(?:(?!(?:and|or|but|as|so|no|not|bus(?:es)?|trains?|services?|routes?|lines?|trips?|stops?|stations?|terminals?)\b)[\p{L}'&-]+ ){0,4}`;
  const place = String.raw`(?: (?:at|in|on) (?:(?!(?:and|or|but|is|are|will|${wider})\b)[\p{L}\d'-]+ ?){1,5})?`;
  const state = String.raw`:?(?: (?:is|are|will be|will remain|remains?|has been|have been|now|also|currently|temporarily))* closed(?: to (?:the public|customers|riders|visitors|walk-ins))?`;
  const day = String.raw`(?:on (?:(?!${wider}\b)[\p{L}\d'-]+,? ){1,6})?`;
  const rest = String.raw`(?:(?:,| -|:)? (?:(?!\b${wider}\b).)*)?`;
  return {
    office: new RegExp(
      String.raw`^${day}(?:reminder:? )?${owner}${desk}${place}(?:(?:,? (?:and|&)|,) ${owner}${desk}${place})*${state}${rest}$`,
      "u",
    ),
    /** Says that service runs as usual, or only heads or signs off the notice. */
    calm: /^(?:(?:(?:all )?(?:buses|trains|(?:bus |transit |train )?services?|routes) (?:is |are |will (?:be )?|will continue to )?(?:run|running|operate|operating)|we are (?:running|operating)) (?:normally|as (?:normal|usual|scheduled)|on (?:a |the |their |our )?(?:regular|normal|usual) schedules?)(?: today)?|(?:(?:service|rider|public|important|customer|office|holiday) )?(?:notice|alert|update|advisory|announcement|reminder)|(?:lobby|office|holiday|customer service) hours|thank you(?: for your (?:patience|understanding|cooperation))?|we apologi[sz]e for (?:any|the|this) inconvenience)$/u,
    /** Wording that extends the offices' closing to what else the sentence names, or ends a stop. */
    extends:
      /\b(?:too|as well|likewise|neither|nor|same|therefore|resum\w*|reopen\w*|return\w*|back)\b/u,
  };
}
let compiled: ReturnType<typeof compile> | undefined;

/**
 * What a notice says beside its sentences that only close an office, a lobby or customer service,
 * which stop no service. Empty when it says nothing else of service, and undefined when no
 * sentence is one, or another may extend the closing.
 */
export function besideOfficeClosures({
  title,
  description,
  sourceTranslations = [],
}: Pick<GenericAlert, "title" | "description" | "sourceTranslations">): string | undefined {
  const texts = [title, description ?? "", ...sourceTranslations.map(({ text }) => text)];
  if (!texts.some((text) => mayCloseOffice.test(text))) return undefined;
  // A copy in another language may say more.
  if (sourceTranslations.some(({ language }) => language && !/^en\b/iu.test(language)))
    return undefined;
  const { office, calm, extends: extending } = (compiled ??= compile());
  const bare = (sentence: string) => key(sentence).replace(/[\s.!]+$/u, "");
  const sentences = [...new Set(texts)].flatMap(sentencesOf);
  const others = sentences.filter((sentence) => !office.test(bare(sentence)));
  if (others.length === sentences.length) return undefined;
  const beside = others.filter((sentence) => !calm.test(bare(sentence)));
  return beside.some((sentence) => extending.test(bare(sentence))) ? undefined : beside.join("\n");
}
