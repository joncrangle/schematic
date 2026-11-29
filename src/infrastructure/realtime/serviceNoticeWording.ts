/** Completeness and stop-scope checks for service page notices. */

const CLOSED_DOCUMENT = /<\/html\s*>(?:\s|<!--[\s\S]*?-->)*$/iu;
/** The category that marks a notice restricting stops while routes keep running. */
export const STOP_NOTICE_CATEGORY = "Stop notice";
const STOP_WORDING = [
  /\bstops?\b[^.!?;:\n]{0,160}?\b(?:closed|closures?|moved|moving|relocated|relocations?|suspended|unavailable|out of service|not (?:be )?(?:served|serviced|in service))\b/giu,
  /\b(?:closed|closure of|temporary|moved|relocated)\b[^.!?;:\n]{0,40}?\bstops?\b/giu,
  /\bno (?:bus )?service (?:at|to)\b[^.!?;:\n]{0,80}?\b(?:stops?|(?:this|these) locations?)\b/giu,
  /\b(?:will not|won't) (?:be )?(?:stop(?:ping)? at|serv(?:e|ing|icing))\b[^.!?;:\n]{0,80}/giu,
];
/** Street abbreviations whose period would otherwise end a sentence. */
const ABBREVIATION = /\b(Ave|Blvd|St|Dr|Rd|Mt|Pl|Ct|Pkwy)\./giu;
const SENTENCE_BREAK = /([.!?])\s+([A-Z])|;/gu;
/** A route said to keep running opens its own clause, punctuated or not. */
const UNAFFECTED_ROUTE =
  /\b(routes?\s+[0-9]{1,3}[a-z]{0,2}\s+(?:will\s+)?(?:operates?|runs?)\s+(?:normally|as\s+(?:usual|normal|scheduled)))/giu;
/** Wording that reaches whole routes, even beside a stop restriction. */
const ROUTE_WIDE =
  /\b(?:detour(?:s|ed|ing)?|re-?rout(?:e|es|ed|ing)|delay(?:s|ed)?|(?:all|any) (?:bus )?stops|routes? [0-9]{1,3}[a-z]{0,2} (?:service )?(?:is |are |will be |has been )?(?:suspended|cancell?ed))\b|(?:^|[.!?;,\n]\s*)(?:all )?(?:bus )?service (?:is |will be )?suspended\b/iu;
const OTHER_DISRUPTION =
  /\b(?:closed|closures?|suspend(?:s|ed|ing)?|suspensions?|cancell?(?:s|ed|ing|ations?)|no (?:[a-z-]+ ){0,3}service|not (?:be )?(?:operate|operating|run|running))\b/iu;

/** A page cut off in transit lacks its closing tag and must not read as complete. */
export function assertClosedDocument(html: string): void {
  if (!CLOSED_DOCUMENT.test(html)) throw new Error("Truncated service page");
}

/** The sentences and unaffected-route asides of a one-line amendment. */
export function amendmentClauses(text: string): string[] {
  return text
    .replace(ABBREVIATION, "$1")
    .replace(UNAFFECTED_ROUTE, "\n$1")
    .replace(SENTENCE_BREAK, "$1\n$2")
    .split("\n");
}

/** True when every disruption the text states is a restriction on stops. */
export function isStopOnlyNotice(text: string): boolean {
  if (ROUTE_WIDE.test(text)) return false;
  const sentences = text.replace(ABBREVIATION, "$1");
  let rest = sentences;
  for (const pattern of STOP_WORDING) rest = rest.replace(pattern, "\n");
  return rest !== sentences && !OTHER_DISRUPTION.test(rest);
}
