/** Completeness and scope checks for service page notices. */

const CLOSED_DOCUMENT = /<\/html\s*>(?:\s|<!--[\s\S]*?-->)*$/iu;
/** The category that marks a notice restricting stops while routes keep running. */
export const STOP_NOTICE_CATEGORY = "Stop notice";
const STOP_WORDING = [
  /\bstops?\b[^.!?;:\n]{0,160}?\b(?:closed|closures?|moved|moving|relocated|relocations?|suspended|unavailable|out of service|not (?:be )?(?:served|serviced|in service))\b/giu,
  /\b(?:closed|closure of|temporary|moved|relocated)\b[^.!?;:\n]{0,40}?\bstops?\b/giu,
  /\bno (?:(?:bus )?service|buses) (?:at|to)\b[^.!?;:\n]{0,80}?\b(?:stops?|(?:this|these) locations?)\b/giu,
  /\bno buses (?:will )?(?:be )?stop(?:s|ping)? at\b/giu,
  /\b(?:will not|won['’]t) (?:be )?(?:stop(?:ping)? at\b|serv(?:e|ing|icing)\b[^.!?;:\n]{0,80}?\b(?:stops?|(?:this|these) locations?)\b)/giu,
];
/** Street abbreviations whose period would otherwise end a sentence. */
const ABBREVIATION = /\b(Ave|Blvd|St|Dr|Rd|Mt|Pl|Ct|Pkwy)\./giu;
/** Wording that reaches whole routes, even beside a stop restriction. */
const ROUTE_WIDE =
  /\b(?:detour(?:s|ed|ing)?|re-?rout(?:e|es|ed|ing)|delay(?:s|ed)?|(?:all|any) (?:bus )?stops|stop(?:s|ping)? at (?:all|any)|routes? [0-9]{1,3}[a-z]{0,2} (?:service )?(?:is |are |will be |has been )?(?:suspended|cancell?ed))\b|(?:^|[.!?;,\n]\s*)(?:all )?(?:bus )?service (?:is |will be )?suspended\b/iu;
const OTHER_DISRUPTION =
  /\b(?:closed|closures?|suspend(?:s|ed|ing)?|suspensions?|cancell?(?:s|ed|ing|ations?)|discontinued|no (?:[a-z0-9-]+ ){0,3}(?:service|buses|routes?)|(?:not|won['’]t) (?:be )?(?:operat(?:e|ing)|run(?:ning)?|servicing))\b/iu;
/** Wording that spares or restores service, so no named route can narrow a notice. */
const SPARING =
  /\b(?:except|but|other\s+than|excluding|with\s+the\s+exception\s+of|normally|as\s+(?:usual|normal|scheduled)|regular\s+service|unaffected|not\s+affected)\b/iu;
const ROUTE = "[0-9]{1,3}[a-z]{0,2}\\b";
const ROUTE_FORMS = new RegExp(
  [
    `\\bno\\s+route\\s+(${ROUTE})\\s+service\\b`,
    `\\broute\\s+(${ROUTE})\\s+(?:detour\\b|will\\s+not\\s+stop\\s+at\\b)`,
    `\\broutes\\s+(${ROUTE}(?:(?:\\s*[,&]\\s*(?:and\\s+)?|\\s+and\\s+)${ROUTE})+)`,
  ].join("|"),
  "giu",
);

/** True when the notice must stay systemwide whatever routes it names. */
export function sparesService(text: string): boolean {
  return SPARING.test(text);
}

/** Route labels from unambiguous forms; none when any other wording names a route. */
export function namedRouteLabels(text: string): string[] {
  if (sparesService(text) || /\broutes?\b/iu.test(text.replace(ROUTE_FORMS, " "))) return [];
  return [...text.matchAll(ROUTE_FORMS)].map((match) => (match[1] ?? match[2] ?? match[3])!);
}

/** A page cut off in transit lacks its closing tag and must not read as complete. */
export function assertClosedDocument(html: string): void {
  if (!CLOSED_DOCUMENT.test(html)) throw new Error("Truncated service page");
}

/** True when every disruption the text states is a restriction on stops. */
export function isStopOnlyNotice(text: string): boolean {
  if (ROUTE_WIDE.test(text)) return false;
  const sentences = text.replace(ABBREVIATION, "$1");
  let rest = sentences;
  for (const pattern of STOP_WORDING) rest = rest.replace(pattern, "\n");
  return rest !== sentences && !OTHER_DISRUPTION.test(rest);
}
