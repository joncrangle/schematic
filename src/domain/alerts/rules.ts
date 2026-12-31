import type { AlertInterpretationRule } from "~/agencies/types";

export type AlertDirectionalScope = "eastbound" | "westbound" | "northbound" | "southbound";

export interface AlertDirectionalScopePattern {
  readonly scope: AlertDirectionalScope | "both";
  readonly patterns: readonly RegExp[];
}

export interface AlertStopClosurePattern {
  /** Captures what a whole notice says has no service. */
  readonly closure: RegExp;
  /** A whole text saying only that manifest-identified stops are closed or moved. */
  readonly identifiedClosure: RegExp;
  /** Captured text that identifies a stop without a station lookup. */
  readonly stop: RegExp;
  /** Closing text that adds no further loss of service. */
  readonly harmlessEnding: RegExp;
  /** Noun that may follow a station name. */
  readonly stopNoun: RegExp;
  /** Station keys that are also area words, so need `stopNoun` after them. */
  readonly genericName: RegExp;
}

export interface AlertNetworkLossPattern {
  /** Wording for every route or the whole system. */
  readonly subject: RegExp;
  /** Wording for a route or its service. */
  readonly routeSubject: RegExp;
  /** Wording for single departures, which a named route or service only places. */
  readonly tripSubject: RegExp;
  /** Wording that withdraws service. */
  readonly loss: RegExp;
  /** Negated and fare-only phrases, removed before `loss` is read; global. */
  readonly exempt: RegExp;
  /** A whole text that only denies a loss; a notice of nothing else states none. */
  readonly denial: RegExp;
}

/** Matched against published wording in any case. */
export interface AlertAddedServicePattern {
  /** A sentence that says extra service runs. */
  readonly added: RegExp;
  /** Words in that sentence that withdraw the service, doubt it or make it a replacement. */
  readonly unproven: RegExp;
  /** The words that deny any more of it, removed before a loss is read; global. */
  readonly denial: RegExp;
}

export interface AlertLanguageCatalog {
  readonly baselineRules: readonly AlertInterpretationRule[];
  readonly equipmentKeywords: Readonly<Record<string, readonly string[]>>;
  /** Words after an equipment keyword that describe its status, not its name. */
  readonly equipmentNonIdentifierWords?: readonly string[];
  readonly stationSpanConnectors: readonly {
    readonly between: string;
    readonly separator: string;
  }[];
  /** Words for substitute service, which may reach beyond a notice's own station. */
  readonly shuttleWords?: readonly string[];
  /** Wording that withdraws service at an identified stop and nowhere else. */
  readonly stopClosurePatterns?: readonly AlertStopClosurePattern[];
  /** Matched against one lowercase, unaccented sentence, which needs both halves. */
  readonly networkLossPatterns?: readonly AlertNetworkLossPattern[];
  readonly addedServicePatterns?: readonly AlertAddedServicePattern[];
  /** Optional operator prose patterns used to infer a directional advisory scope. */
  readonly directionalScopePatterns?: readonly AlertDirectionalScopePattern[];
  /** Lowercase, accent-free wording that tells a route badge what a notice says. */
  readonly badgeWording?: AlertBadgeWording;
  /** Lowercase, accent-free wording that tells closed stops from a route that is out. */
  readonly stopChangeWording?: AlertStopChangeWording;
}

export interface AlertStopChangeWording {
  /** Closes, moves or skips stops, or sends the route around them. */
  readonly change: RegExp;
  /** Is a loss beyond those stops, or may be one. */
  readonly widerLoss: RegExp;
  /** Mentions a service, vehicle or line. */
  readonly service: RegExp;
  /** Mentions one while saying only where stops closed, that a route detours or where to board. */
  readonly routine: RegExp;
}

export interface AlertBadgeWording {
  /** Buses run late or take longer. */
  readonly delay: RegExp;
  readonly detour: RegExp;
  /** A stop, schedule or trip change, which on its own makes no bus late. */
  readonly otherChange: RegExp;
}

/** Matches lowercase literals in either case inside an otherwise case-sensitive pattern. */
const anyCase = (source: string): string =>
  source.replace(/\\p\{[^}]+\}|\\.|\[(?:\\.|[^\]\\])*\]|[a-z]/g, (token) =>
    token.length === 1 ? `[${token}${token.toUpperCase()}]` : token,
  );

// A place is bounded to a street shape, so free prose can't hide a wider loss inside it.
const NON_PLACE_WORD = anyCase(
  String.raw`all|and|any|between|bus(?:es)?|cancell?ed|closed|each|entire|every|from|midnight|no|noon|not|on|routes?|service|suspended|through|thru|till|to|until|whole|network|system|subway|trains?|trips?|line|halted|shut|shutdown|down|near|[aApP]m|\d{1,2}(?:[aApP]m|h(?:\d{2})?)`,
);
// Capitals and digits tell a street name from the prose around it.
export const PLACE_WORD = String.raw`(?!(?:${NON_PLACE_WORD})(?![\p{L}\p{N}]))(?:(?:S[tT]|M[tT]|D[rR])\.|(?=[\p{Script=Latin}0-9])[\p{Lu}\p{Lt}0-9][\p{Script=Latin}\p{M}0-9'’-]*)`;
const STREET = String.raw`(?:${PLACE_WORD}[ \t]+){1,4}?(?:${anyCase("st|street|av|ave|avenue|rd|road|dr|drive|blvd|boulevard|way|lane|ln|crescent|cres|court|ct|place|pl|trail|tr|parkway|pkwy|highway|hwy")})(?![\p{L}\p{N}])\.?(?:[ \t]+(?:${anyCase("n|s|e|w|ne|nw|se|sw")})(?![\p{L}\p{N}]))?`;
const PLACE = String.raw`${STREET}(?:[ \t]*(?:${anyCase(String.raw`@|&|/|\b(?:at|before|after|opposite)\b`)})[ \t]*${STREET})?`;
const NUMBERED_STOP = anyCase(
  String.raw`(?:the\s+)?(?:bus\s+)?stops?\s*#?\s*\d+[a-zA-Z]?(?:(?:\s*[,&]|\s+and\b)\s*(?:and\s+)?(?:stop\s*)?#\s*\d+[a-zA-Z]?)*`,
);
const STOP_PLACE = String.raw`(?:${anyCase(String.raw`\s+at\s+`)}${PLACE}|\s*\(\s*${PLACE}\s*\))?`;
const CLOSED = anyCase(
  String.raw`(?:(?:has been|have been|will be|was|were|has|have|is|are)\s+)?(?:(?:temporarily|permanently)\s+)?(?:closed|moved|relocated|removed)`,
);
const IDENTIFIED_CLOSURE_EN = new RegExp(
  `^(?:${anyCase("stop notice:")}\\s*)?(?:${[
    `${NUMBERED_STOP}${STOP_PLACE}\\s+${CLOSED}`,
    // A street on an earlier line is separate prose, not this stop's place.
    `(?:${PLACE}[^\\S\\r\\n\\u2028\\u2029]*)?\\(\\s*\\d+\\s*\\)\\s*${anyCase("stop closure")}`,
    `${anyCase(String.raw`no service at\s+`)}${NUMBERED_STOP}${STOP_PLACE}`,
    anyCase(String.raw`(?:temporary\s+)?(?:bus\s+)?stop (?:closures?|closed)`),
  ].join("|")})$`,
  "u",
);

/** Anything beyond where and when may qualify a denial, so the pattern spans the whole text. */
const wholeDenial = (statement: string, where: string, when: string): RegExp =>
  new RegExp(
    `^(?:(?:${where}),\\s*)?${statement}(?:\\s+(?:${where}))?(?:\\s+(?:${when}))?[.!]?$`,
    "u",
  );
const DENIAL_EN = wholeDenial(
  String.raw`no(?:\s+(?:transit|bus))?\s+(?:routes?|services?|trips?)\s+(?:is|are|has been|have been|will be)\s+(?:suspended|cancell?ed)`,
  String.raw`system[\s-]?wide|on all routes`,
  "today|tonight",
);
const DENIAL_FR = wholeDenial(
  String.raw`aucune?\s+(?:service|circuit|ligne|trajet)\s+n(?:e\s+|['’])(?:est|sera|a ete)\s+(?:suspendue?|annulee?)`,
  String.raw`sur (?:l['’]ensemble du|tout le) reseau`,
  String.raw`aujourd['’]hui`,
);

const LOSS_NOUN =
  "(?:(?:stop )?closure|detour|cancell?ation|suspension|disruption|interruption|service change)s?";
/** Words that may sit between a denial and the loss it denies. */
const DENIAL_FILLER =
  "(?:longer|be|been|being|currently|yet|any|more|further|major|planned|scheduled|expected|anticipated|known|other|new|services?|transit|bus(?:es)?|routes?|trips?|stops?|detour|are|is|was|were|will)";

/** The words that state a loss, for the clauses below. */
const LOSS_TERM =
  "(?:suspend(?:ed|ing)|suspensions?|cancel(?:led|ed|ling|ing)?|cancell?ations?|disruptions?|interruptions?|closed|closures?|halted|paused|shut[\\s-]?down|out of service)";
/** What says service is back, after a loss that ended. */
const RESUMED =
  "(?:resumed|restored|reopened|reinstated|running|operating|back in service|returned to service)";

/** Words that end a stop's name early: a loss, a time or date, or the whole route. */
const NOT_A_STOP_NAME = String.raw`(?:and|or|but|because|due|since|while|until|till|for|on|at|service|services|route|routes|line|lines|all|no|any|last|final|first|terminus|system|network|entire|whole|every|\p{L}*wide|suspended|suspension|cancel\p{L}*|clos\p{L}*|halted|paused|further|notice|end|week\p{L}*|month|(?:mon|tues|wednes|thurs|fri|satur|sun)day|night|today|tonight|tomorrow|noon|midnight|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|\d{1,2}(?:[ap]m|h)?)`;

/**
 * Clauses of lowercased wording that deny a loss or report its end. A `raisesOnly` rule
 * reads a notice without them, so restoring service never raises it.
 */
export const RAISE_EXEMPT_CLAUSES: readonly RegExp[] = [
  // "service is not suspended", "no buses are cancelled", "none paused or halted"
  new RegExp(
    String.raw`\b(?:no|not|never|nothing|none(?: of(?: the)?)?|without|isn['’]t|aren['’]t|wasn['’]t|weren['’]t|won['’]t|hasn['’]t|haven['’]t)(?:\s+${DENIAL_FILLER}){0,4}\s+${LOSS_TERM}(?:(?:\s*,\s*|\s+)(?:or|and|nor)\s+${LOSS_TERM}|\s*,\s*${LOSS_TERM})*\b`,
    "gu",
  ),
  // "after being paused", "following the earlier suspension", "replacing the cancellation"
  new RegExp(
    String.raw`\b(?:after|following|since|replacing|replaced|ending|ended|lifting)\s+(?:(?:being|the|an?|its|their|earlier|previous|prior|brief|short|temporary)\s+)*${LOSS_TERM}\b`,
    "gu",
  ),
  // "was suspended earlier but has resumed", "cancelled earlier; service now running"
  new RegExp(
    String.raw`\b${LOSS_TERM}(?:\s+(?:earlier(?:\s+today)?|previously|yesterday|this morning|last night))?\s*[,;]?\s*(?:(?:but|and)\s+)?(?:(?:service|buses|trips|it|route\s+\S+)\s+)?(?:(?:has|have|is|are|was|were|now|since|been)\s+)*${RESUMED}\b`,
    "gu",
  ),
  // "cancellation of detour"
  new RegExp(
    String.raw`\bcancell?ations?\s+of\s+(?:(?:the|a|this|that)\s+)?(?:detour|stop closure|closure|suspension|disruption|service change)s?\b`,
    "gu",
  ),
  // "the detour has been cancelled", "stop closure lifted"
  new RegExp(
    String.raw`\b${LOSS_NOUN}(?:\s+(?:on|of|for|at)\s+(?:(?:bus )?(?:route|stop)s?\s+)?[\p{L}\p{N}()/]+)?(?:\s*[-:])?(?:\s+(?:has|have|had|is|are|was|were|been|being|will|be|now|officially))*\s+(?:cancell?ed|lifted|removed|ended|over|rescinded|reversed|postponed)\b(?!\s+(?:trips?|bus(?:es)?|services?|routes?|stops?)\b)`,
    "gu",
  ),
  // "Cancelled: stop closure"
  new RegExp(
    String.raw`(?<=^|[.!?]\s*)cancell?ed\s*[-:]?\s+(?:the\s+)?(?:stop closure|detour)\b`,
    "gu",
  ),
  // "buses will not be running past Oak Street stop": a stop's own wording, never the route's.
  // Only a named stop exempts it; a terminal, street, date, loss word or whole-route word still raises.
  new RegExp(
    String.raw`\b(?:(?:will\s+)?not\s+(?:be\s+)?(?:running|operating)|will\s+not\s+(?:run|operate)|(?:buses|trips)\s+do\s+not\s+run)\s+(?:past|beyond)\s+(?:the\s+)?(?:(?!${NOT_A_STOP_NAME}\b)[\p{L}\p{N}'’&-]+\s+){0,4}?stops?\b`,
    "gu",
  ),
];

const NETWORK_LOSS_EN: AlertNetworkLossPattern = {
  subject:
    /\b(?:all|every)(?:\s+(?!stops?\b)[\p{L}\p{N}'’-]+){0,4}?\s+(?:routes?|services?|bus(?:es)?|lines?|trains?|trips?|ferries|transit)\b|\b(?:system|network|service)[\s-]?wide\b|\b(?:entire|whole)(?:\s+[\p{L}'’-]+){0,2}?\s+(?:system|network|fleet|service)\b|\btransit\s+services?\b(?!\s+(?:update|notice|alert|advisory))/u,
  routeSubject: /\b(?:routes?|lines?|services?|buses|trains|ferries)\b/u,
  tripSubject: /\b(?:trips?|departures?|this (?:bus|train|service))\b/u,
  loss: /\b(?:suspen(?:d|ds|ded|ding|sion|sions)|cancel(?:s|ed|led|ing|ling|ation|lation|ations|lations)?|halt(?:s|ed|ing)?|paus(?:e|es|ed|ing)|shut(?:s|ting)?[\s-]?down|ramping down|off the roads?|no buses)\b|\bno(?:\s+[\p{L}-]+){0,2}\s+service\b|(?:\bnot|\bwon['’]t|\baren['’]t|\bisn['’]t)(?:\s+be)?\s+(?:run|running|operate|operating)\b|\bservices?(?:\s+(?:will|is|are))?\s+(?:end|ends|ended|ending|stop|stops|stopped|stopping)\b/u,
  exempt:
    /\bno(?:\s+(?:major|further|planned|scheduled|known|other|new|current|reported|bus|transit|route|trip|service))*\s+(?:cancell?ations?|disruptions?|suspensions?|interruptions?|changes)\b|\b(?:not all(?:\s+[\p{L}'’-]+){0,4}?|none(?:\s+(?:are|is|were|have been|has been|will be))?)\s+(?:suspended|cancell?ed)\b|(?:\bnot|n['’]t|\bno longer)(?:\s+(?:be|been|being|currently|yet))*\s+(?:suspended|cancell?ed|interrupted)\b|(?<!(?:\band|&)\s+(?:[\p{L}-]+\s+){0,2})\bfares?(?:\s+(?:payments?|collection))?(?:\s+(?:is|are|was|were|will be|has been|have been|being))?\s+(?:suspended|cancell?ed|paused|halted)\b|(?<!\b(?:routes?|services?|buses|trips|lines|trains|ferries|all\s+transit|transit(?=\s+(?:is|are|was|were|will|has|have|be|been|remains?)\b)|(?:system|network|service)[\s-]?wide)\s+(?:(?:will|have|has)\s+)?(?:(?:be|been|are|is|was|were|remains?|remained)\s+)?(?:(?:being|now|temporarily|currently|also)\s+)*)\bsuspend(?:s|ed|ing)?(?:\s+all)?(?:\s+bus)?\s+fares?(?![-\p{L}])(?!(?:\s+(?:payments?|collection))?\s+(?:and|&)(?![\p{L}]))(?:\s+(?:payments?|collection))?/gu,
  denial: DENIAL_EN,
};

// Regular service in the same phrase, or an open end, may be a loss of its own.
const ADDED_SERVICE_EN: AlertAddedServicePattern = {
  added:
    /(?:\b(?:has|have|is|are|will|be)|['’]ve)\s+add(?:ed|ing)?(?:\s+[\p{L}\p{N}-]+){0,4}?\s+(?:services?|trains?|bus(?:es)?|trips?)\b|\b(?:special|extra|additional|added)(?:\s+[\p{L}\p{N}-]+){0,3}?\s+(?:services?|trains?|buses|trips?)\s+(?:(?:will|is|are|be)\s+){0,2}(?:runs?|running|departs?|departing|leaves?|leaving|operat(?:es?|ing)|provided|offered|available|added)\b/iu,
  unproven:
    /\b(?:no|not|never|without|cancel\p{L}*|suspen\p{L}*|shuttles?|replac\p{L}*|instead|may|might|if)\b|n['’]t\b/iu,
  denial:
    /\bno\s+(?:additional|extra|added)(?:\s+(?!(?:or|and|nor|regular|scheduled|normal)\b)[\p{L}\p{N}-]+){0,3}?\s+(?:services?|trains?|bus(?:es)?|trips?)\b(?!\s+(?:services?|trains?|bus(?:es)?|trips?)\b)(?!\s*,?\s*(?:(?:or|and|nor)\b|&|\/))(?![^.!?;\r\n]{0,80}?\buntil\s+further\s+notice\b)/giu,
};

const ADDED_SERVICE_FR: AlertAddedServicePattern = {
  added:
    /(?<!\p{L})(?:avons|a|ont|été|sera|seront)\s+ajout[ée]+s?(?:\s+[\p{L}\p{N}'’-]+){0,3}?\s+(?:services?|trains?|autobus|bus|trajets?|départs?)(?!\p{L})|(?<!\p{L})(?:services?|trains?|autobus|bus|trajets?|départs?)(?:\s+[\p{L}\p{N}'’-]+){0,3}?\s+(?:spécia(?:l|ux)|supplémentaires?|additionnels?)\s+(?:partent|partir(?:a|ont)|circulent|circuler(?:a|ont)|roulent|rouler(?:a|ont)|ser(?:a|ont)\s+(?:offerts?|assurés?|ajoutés?|en\s+service))(?!\p{L})/iu,
  unproven:
    /(?<!\p{L})(?:aucune?|pas|ne|sans|annul\p{L}*|suspen\p{L}*|navettes?|remplac\p{L}*|pourrai\p{L}*|si)(?!\p{L})|(?<!\p{L})n['’]/iu,
  denial:
    /(?<!\p{L})(?:aucun|pas\s+de)\s+(?:services?|trains?|autobus|bus|trajets?|départs?)(?:\s+(?:de\s+|d['’])(?:trains?|autobus|bus|transport))?\s+(?:supplémentaires?|additionnels?|ajoutés?)(?!\p{L})(?!\s*,?\s*(?:ni|ou|et)(?!\p{L}))(?![^.!?;\r\n]{0,80}?(?<!\p{L})(?:nouvel\s+(?:ordre|avis)|avis\s+contraire)(?!\p{L}))/giu,
};

const NETWORK_LOSS_FR: AlertNetworkLossPattern = {
  subject:
    /\b(?:tous les|toutes les)(?:\s+[\p{L}'’-]+){0,3}?\s+(?:circuits?|lignes?|parcours|trajets?|services?|autobus|bus|trains?|voyages?|departs?)\b|\b(?:ensemble|totalite) (?:du|des|de la) (?:reseau|service|circuits|lignes)\b|\btout le (?:reseau|service)\b|\bservices? de transport\b/u,
  routeSubject: /\b(?:circuits?|lignes?|parcours|services?|autobus|trains|traversiers?)\b/u,
  tripSubject: /\b(?:departs?|voyages?|trajets?|ce (?:bus|train|service))\b/u,
  loss: /\b(?:suspend(?:s|ons|ez|ent|ra|ront)?|suspendue?s?|suspensions?|annulee?s?|annulations?|interrompue?s?|interruptions?|paralysee?s?)\b|\b(?:aucun|pas de) service\b|\bne (?:circule|circulent|circulera|circuleront|roule|roulent) pas\b/u,
  exempt:
    /\b(?:aucune?|pas de)\s+(?:annulations?|suspensions?|interruptions?)\b|(?:\bne\s+|\bn['’])\p{L}+\s+pas\s+(?:suspendue?s?|annulee?s?|interrompue?s?)\b|\bne\s+suspend\p{L}*\s+pas\b/gu,
  denial: DENIAL_FR,
};

/** Route numbers in a list, such as "1, 5A and 7". */
const ROUTE_NUMBER = String.raw`#?\p{L}{0,3}\d+\p{L}{0,3}(?![\p{L}\p{N}])`;
const ROUTE_NUMBERS = String.raw`${ROUTE_NUMBER}(?:(?:,? (?:and|et|y) |, ?(?:& ?)?| ?[/&] ?)${ROUTE_NUMBER})*`;
const ROUTES_EN = String.raw`(?:routes?|rts?\.?|lines?) ${ROUTE_NUMBERS}`;
const ROUTES_FR = String.raw`(?:circuits?|lignes?) ${ROUTE_NUMBERS}`;
// Interpretation leaves some Spanish notices part English, as in "routes afectadas: 1 and 2".
const ROUTES_ES = String.raw`(?:rutas?|routes?|lineas?|lines?) ${ROUTE_NUMBERS}`;
/** After a route's label, a stop is named before anything is closed. */
const LABELS_STOP = String.raw`(?=(?:(?!clos|ferme|cerrad|cierre|\bdown\b).)*\b(?:stops?|stations?|platforms?|arrets?|quais?|paradas?|estacion(?:es)?)\b)`;

const ROUTINE_EN = new RegExp(
  [
    // Which stop, sign or gate it is.
    String.raw`\bbus(?= (?:stops?|bays?|gates?|shelters?|sign)\b)`,
    String.raw`\btransit(?= (?:cent(?:er|re)|station|plaza)\b)`,
    String.raw`(?<=\bstops?\b[^.,:]{0,40} )(?:out of|removed from) service\b`,
    // Which routes use it.
    String.raw`^(?:affected (?:routes?|lines?)|(?:routes?|lines?)(?: affected)?) ?:|^affected routes (?=${ROUTE_NUMBERS}$)`,
    String.raw`^${ROUTES_EN}(?= [\p{L} ]*\p{L}+bound - .* - stop is closed\b)`,
    String.raw`^(?:rapidride )?\p{L} line$|^${ROUTE_NUMBERS} ${ROUTES_EN}$|^${ROUTE_NUMBER} \p{L}+ route(?: / [\p{L} ]+)?$`,
    String.raw`^(?:${ROUTES_EN}|(?:\p{L}+ line )?\p{L} branch) ?:${LABELS_STOP}`,
    String.raw`(?<=\bstops? clos(?:ed|ures?) |\bstops?\b.* (?:is|are|be) closed |\(\p{L}+bound\) )(?:on|for) ${ROUTES_EN}(?: and \p{L}+ other routes)?`,
    String.raw`^on ${ROUTES_EN}(?=, stop .* will be closed\b)`,
    String.raw`\b${ROUTES_EN}(?=(?: (?:and|&|/|[neswio]b|(?:in|out)bound)|/[neswio]b)* (?:bus )?stops? clos)`,
    String.raw`\b${ROUTES_EN}(?= will have stop closures?\b)`,
    String.raw`\b${ROUTES_EN}(?:['’]s)?(?= .*\bwill not be serving the following (?:bus )?stops?:?$)`,
    String.raw`^${ROUTES_EN} service alert$|^streetcar(?= stops? closed\b)`,
    // "Rt." alone, before the number its full stop cuts off.
    String.raw`^rts?$`,
    // Detours, and one planner's sentence for them.
    String.raw`\b(?:${ROUTES_EN}|\p{L}+ (?:route|line)|connector)(?=(?:,? (?:and|&|/|is|are|will(?: be)?|in|on|(?:routes?|rts?\.?|lines?) ${ROUTE_NUMBER}|${ROUTE_NUMBER}|\p{L}+ route(?! #?\p{L}{0,3}\d)|council bluffs|downtown|-|[neswio]b|\p{L}+bound))* (?:detour|affected by a service disruption$))`,
    String.raw`(?<=^effective .* will be )affected by a service disruption$`,
    String.raw`^this direction is not affected by the service disruption$`,
    String.raw`(?<=\bstops? will be closed during the )service disruption:?$`,
    String.raw`\b(?:resume )?regular route\b|\ball impacted services will travel as follows:?$`,
    String.raw`\bbuses will (?:take(?! over| the place| (?:passengers|customers|riders|people|you)\b)|detour)\b`,
    // Where to board instead.
    String.raw`\b(?:get|board|catch|exit)(?: on/off| on| off)?(?: the| your)?(?: ${ROUTES_EN})? bus(?:es)?(?= (?:at|from)\b)`,
    String.raw`^for (?:\p{L}+bound )?(?:${ROUTES_EN}|rapidride \p{L} line)(?=(?: to [^:]*)?:$|.* get (?:on|off)\b)`,
    String.raw`^for service(?=,?$|,? (?:walk|please|proceed|use|go)\b)|^for service on ${ROUTES_EN}(?=: walk\b)`,
    String.raw`\bbuses(?: on ${ROUTES_EN})? will not (?:stop at|serve (?:this|these|the following) (?:bus )?stops?)\b`,
    String.raw`\bservice (?:notice alert|notice|alert)\b`,
    String.raw`\b(?:start|end) of service\b`,
  ].join("|"),
  "gu",
);
const ROUTINE_FR = new RegExp(
  [
    String.raw`(?<=\barrets? )(?:d['’]autobus|de bus)\b`,
    String.raw`^(?:circuits?|lignes?)(?: (?:touche|affecte|concerne|vise)e?s?)? ?:`,
    String.raw`^${ROUTES_FR} ?:${LABELS_STOP}`,
    String.raw`(?<=\bfermetures? d['’]arrets? |\barrets? fermee?s? |\barrets?\b.* (?:est|sont|sera|seront) fermee?s? )(?:sur|pour) (?:les? |la )?${ROUTES_FR}`,
    String.raw`\b${ROUTES_FR}(?=(?: (?:est|sont|sera|seront|en|-))* (?:devie|deviation|detour))`,
  ].join("|"),
  "gu",
);
const ROUTINE_ES = new RegExp(
  [
    String.raw`(?<=\bparadas? )de (?:autobus(?:es)?|bus)\b`,
    String.raw`^(?:rutas?|routes?|lineas?|lines?)(?: afectadas?)? ?:`,
    String.raw`^${ROUTES_ES} ?:${LABELS_STOP}`,
    String.raw`(?<=\b(?:paradas?|stops?)\b.* (?:cerradas?|closed) )(?:en|para|on|for) (?:las? )?${ROUTES_ES}`,
    String.raw`\b${ROUTES_ES}(?=(?: (?:esta|estan|estara|estaran|sera|seran|en|-))* desv)`,
  ].join("|"),
  "gu",
);

/** Protocol-level GTFS effect names and their normalized alert semantics. */
export const STRUCTURED_ALERT_EFFECTS: Readonly<Record<string, AlertInterpretationRule["result"]>> =
  {
    ACCESSIBILITY_ISSUE: { kind: "accessibility", severity: "normal" },
    NO_SERVICE: { kind: "suspension", severity: "severe" },
    REDUCED_SERVICE: { kind: "slow-service", severity: "degraded" },
    SIGNIFICANT_DELAYS: { kind: "delay", severity: "degraded" },
    DETOUR: { kind: "information", severity: "normal", serviceChange: "detour" },
    MODIFIED_SERVICE: { kind: "delay", severity: "degraded" },
    ADDITIONAL_SERVICE: { kind: "information", severity: "normal" },
  };

/** Numeric GTFS-Realtime effect enum values mapped to canonical names. */
export const NUMERIC_ALERT_EFFECTS: Readonly<Record<number, string>> = {
  1: "NO_SERVICE",
  2: "REDUCED_SERVICE",
  3: "SIGNIFICANT_DELAYS",
  4: "DETOUR",
  5: "ADDITIONAL_SERVICE",
  6: "MODIFIED_SERVICE",
  7: "OTHER_EFFECT",
  8: "UNKNOWN_EFFECT",
  11: "ACCESSIBILITY_ISSUE",
};

/** Reports that service is unaffected. Punctuation or a line between the words may be a real loss. */
export const NO_SERVICE_CHANGE =
  /\bno service (?:changes?|disruptions?|interruptions?|impacts?|delays?|alerts|advisories)\b/giu;

/** The canonical GTFS-RT effect name of a wire value, or undefined when it names none. */
export function alertEffectName(effect: string | number | undefined): string | undefined {
  const name = typeof effect === "number" ? NUMERIC_ALERT_EFFECTS[effect] : effect;
  if (!name) return undefined;
  return name
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "_");
}

/**
 * Operator-language rules live in data keyed by BCP-47 language subtag.
 * Adding a language means registering its vocabulary here; interpretation
 * composes the matching catalogs with the default catalog without branching
 * on specific language names.
 */
export const ALERT_LANGUAGE_CATALOGS: Readonly<Record<string, AlertLanguageCatalog>> = {
  en: {
    networkLossPatterns: [NETWORK_LOSS_EN],
    addedServicePatterns: [ADDED_SERVICE_EN],
    baselineRules: [
      {
        priority: 250,
        match: {
          textIncludes: [
            "detour ended",
            "emergency detour ended",
            "stops have reopened",
            "stop has reopened",
            "road has reopened",
            "road reopened",
            "service resumed",
            "service has resumed",
            "regular service resumed",
          ],
        },
        result: { kind: "information", severity: "normal" },
      },
      {
        priority: 200,
        match: {
          textIncludes: [
            "no service",
            "suspended",
            "suspension",
            "service suspended",
            "route cancelled",
          ],
        },
        result: { kind: "suspension", severity: "severe" },
      },
      {
        priority: 150,
        match: { textIncludes: ["emergency detour", "emergency"] },
        result: { kind: "delay", severity: "degraded", serviceChange: "detour" },
      },
      {
        priority: 100,
        match: {
          textIncludes: [
            "detour",
            "detoured",
            "detouring",
            "bypass",
            "bypassed",
            "reroute",
            "rerouted",
            "rerouting",
            "divert",
            "diverted",
          ],
        },
        result: { kind: "information", severity: "normal", serviceChange: "detour" },
      },
    ],
    equipmentKeywords: {
      escalator: ["escalator"],
      elevator: ["elevator"],
    },
    equipmentNonIdentifierWords: ["out", "unavailable", "closed", "is", "in", "temporarily"],
    stationSpanConnectors: [{ between: "between", separator: "and" }],
    shuttleWords: ["shuttle", "shuttles"],
    // Allowlisted wording only: anything unrecognised may state a wider loss.
    stopClosurePatterns: [
      {
        closure: /^(?:stop notice:\s*)?no service at\s+(.+)$/is,
        identifiedClosure: IDENTIFIED_CLOSURE_EN,
        stop: /^(?:this (?:bus )?(?:stop|station)|(?:the )?(?:bus )?stop\s*#?\s*\d+[a-z]?|(?:(?:this|the) )?(?:(?:(?:north|south|east|west)[\s-]*bound|upper|lower) )?platform(?:\s*#?\s*\d+[a-z]?)?|(?:the )?platforms\s*#?\s*\d+)$/i,
        harmlessEnding:
          /(?:(?:^|[.!;,\n]|\s[-–—])\s*(?:please\s+)?use\s+(?:the\s+)?(?:bus\s+)?stop\s*#?\s*\d+[a-z]?\s+instead|(?:^|\s+)(?:due to|because of)\s+(?:(?:road|utility|sidewalk|water ?main)\s+)?(?:construction|repairs?|maintenance|road ?works?|work|weather)|[.!])$/i,
        stopNoun: /\s+(?:station|stop)$/i,
        genericName:
          /^(?:(?:down|mid|up)town|(?:city )?cent(?:re|er)|(?:the )?mall|airport|campus|college|hospital|terminal|university)$/,
      },
    ],
    badgeWording: {
      delay:
        /(?<!\b(?:no|without|not) (?:\w+ )?)\bdelay(?:s|ed|ing)?\b|\b(?:running|runs?|minutes?|mins?) (?:\w+ )?(?:late|behind)\b|\bbehind schedule\b|\b(?:longer|additional|extra|more) (?:than \w+ )?(?:running|travel|travell?ing|trip|wait|waiting) times?\b/u,
      detour:
        /\b(?:detour(?!(?:s|ed)? (?:has |have |is |are )?(?:been )?(?:ended|over|lifted|cleared))|re-?rout(?:e[sd]?|ing)\b|divert)/u,
      otherChange:
        /\b(?:stops?|stations?|platforms?|bays?|terminals?)\b[^.]{0,80}\b(?:clos(?:ed|es|ing|ures?)|relocat\w*|moved|moving|removed|discontinued|skipp(?:ed|ing)|bypass\w*|missed|not (?:be )?(?:served|serviced))\b|\b(?:clos(?:ed|ing|ures? of)|relocat\w*|moved|moving|temporary|skip(?:s|ping)?|bypass\w*|miss(?:es|ing)?)\b[^.]{0,40}\bstops?\b|\b(?:routes?|schedules?|timetables?|service) (?:changes?|adjustments?)\b|\b(?:holiday|weekday|saturday|sunday|weekend|special|modified|reduced|new) (?:[\w-]+ ){0,2}(?:schedules?|timetables?|service)\b|\bcancel/u,
    },
    stopChangeWording: {
      change:
        /\b(?:stops?|stations?|platforms?|bays?)\b[^.]{0,80}\b(?:clos(?:ed|ures?)|relocat\w*|moved|removed|skipped|bypassed|out of service|not be (?:served|serviced))\b|\b(?:closed|closures? of|relocated|moved|skip(?:s|ping)?|bypass(?:es|ing)?|not (?:be )?(?:serv(?:e|ing)|stop(?:ping)?))\b[^.]{0,40}\b(?:stops?|at)\b|\bdetour(?:s|ed|ing)?\b/u,
      widerLoss:
        /\b(?:unavailable|replac\w*|terminat\w*|withdr[ae]w\w*|strikes?|shut|nothing|turn\w* back|short[- ]?turn\w*|discontinu\w*|interrupt\w*|eliminat\w*|ceas\w*|ended)\b|(?<!\bstops? (?:(?!\b(?:routes?|lines?)\b)[^.,]){0,80})\bout of service\b|\b(?:no|none|zero|without)(?: [\p{L}\p{N}#-]+){0,3} (?:stops?|stations?|buses|bus|trains?|trams?|streetcars?|ferries|trolleys?|routes?|lines?|trips?|services?)\b|\b(?:all|every|any|most|entire|whole)(?: [\p{L}\p{N}#-]+){0,3} (?:stops?|stations?|buses|trains?|trips?|routes?|lines?)\b|\b(?:routes?|lines?|services?|branch|buses|trains?|streetcars?|ferry)(?: (?!(?:bus )?(?:stops?|stations?|platforms?|bays?)\b)[^\s:,]+){0,4} (?:closed|closures?|down)\b|\b(?:not|never)(?: [\p{L}-]+){0,2} (?:run|running|operat\w+|in service|available)\b|n['’]t (?:be )?(?:run|running|operat\w+)\b|\b(?:end(?:s|ing)? (?:at|near)|cut (?:short|back)|truncat\w*|curtail\w*)\b|^(?:(?:is|are|now|currently|temporarily|permanently) )*closed\b(?!.*\bstops?\b)/u,
      service:
        /\b(?:services?|routes?|rts?|lines?|branch(?:es)?|bus(?:es)?|coach(?:es)?|shuttles?|trains?|trams?|streetcars?|trolley(?:s|bus(?:es)?)?|ferry|ferries|boats?|subways?|metro|metrorail|monorail|rail|transit|vehicles?|trips?|departures?|departs?|runs?|running|operat(?:e|es|ed|ing|ions?)|operators?|drivers?|skytrain|lrt|brt|gondola|systems?|networks?|tracks?|tunnels?(?! (?:rd|road)\b))\b/u,
      routine: ROUTINE_EN,
    },
    directionalScopePatterns: [
      {
        scope: "both",
        patterns: [
          /\bboth\s*directions\b/i,
          /\bin\s*both\b/i,
          /\b(?:east|west)\s*(?:[/-]|\band\b)\s*(?:west|east)(?:[\s-]*bound)?\b/i,
          /\b(?:north|south)\s*(?:[/-]|\band\b)\s*(?:south|north)(?:[\s-]*bound)?\b/i,
        ],
      },
      {
        scope: "eastbound",
        patterns: [
          /\beast[\s-]*bound\b/i,
          /\beb\b/i,
          /\b(?:heading|headed|traveling|travelling|moving|proceeding|toward|towards)\s+(?:to\s+)?(?:the\s+)?east\b/i,
          /\bin\s+(?:the\s+)?direction(?:\s+of)?\s+east\b/i,
          /^\s*east\s*[-–—:]\s*(?:(?:route|line)\s*)?\d+\b/i,
        ],
      },
      {
        scope: "westbound",
        patterns: [
          /\bwest[\s-]*bound\b/i,
          /\bwb\b/i,
          /\b(?:heading|headed|traveling|travelling|moving|proceeding|toward|towards)\s+(?:to\s+)?(?:the\s+)?west\b/i,
          /\bin\s+(?:the\s+)?direction(?:\s+of)?\s+west\b/i,
          /^\s*west\s*[-–—:]\s*(?:(?:route|line)\s*)?\d+\b/i,
        ],
      },
      {
        scope: "northbound",
        patterns: [
          /\bnorth[\s-]*bound\b/i,
          /\bnb\b/i,
          /\b(?:heading|headed|traveling|travelling|moving|proceeding|toward|towards)\s+(?:to\s+)?(?:the\s+)?north\b/i,
          /\bin\s+(?:the\s+)?direction(?:\s+of)?\s+north\b/i,
          /^\s*north\s*[-–—:]\s*(?:(?:route|line)\s*)?\d+\b/i,
        ],
      },
      {
        scope: "southbound",
        patterns: [
          /\bsouth[\s-]*bound\b/i,
          /\bsb\b/i,
          /\b(?:heading|headed|traveling|travelling|moving|proceeding|toward|towards)\s+(?:to\s+)?(?:the\s+)?south\b/i,
          /\bin\s+(?:the\s+)?direction(?:\s+of)?\s+south\b/i,
          /^\s*south\s*[-–—:]\s*(?:(?:route|line)\s*)?\d+\b/i,
        ],
      },
    ],
  },
  fr: {
    networkLossPatterns: [NETWORK_LOSS_FR],
    addedServicePatterns: [ADDED_SERVICE_FR],
    baselineRules: [
      {
        priority: 250,
        match: {
          textIncludes: [
            "service rétabli",
            "service rétablie",
            "service repris",
            "service reprise",
            "retour au service normal",
            "arrêt rouvert",
            "arrêts rouverts",
          ],
        },
        result: { kind: "information", severity: "normal" },
      },
      {
        priority: 200,
        match: {
          textIncludes: [
            "aucun service",
            "service interrompu",
            "suspendu",
            "suspendue",
            "suspendus",
            "suspendues",
            "suspension de service",
            "service annulé",
            "trajet annulé",
            "voyage annulé",
            "circuit annulé",
          ],
        },
        result: { kind: "suspension", severity: "severe" },
      },
      {
        priority: 150,
        match: { textIncludes: ["urgence", "déviation d'urgence"] },
        result: { kind: "delay", severity: "degraded", serviceChange: "detour" },
      },
      {
        priority: 125,
        match: { textIncludes: ["déviation", "dévié", "déviée", "déroutement"] },
        // Match the existing English baseline: a routine detour is informational.
        // Agency rules can still refine this for operators with different policy.
        result: { kind: "information", severity: "normal", serviceChange: "detour" },
      },
      {
        priority: 120,
        match: {
          textIncludes: ["retard", "retardé", "retardée", "ralenti", "ralentie", "ralentissement"],
        },
        result: { kind: "delay", severity: "degraded" },
      },
    ],
    equipmentKeywords: {
      // A bare escalier is an ordinary staircase; the qualifier identifies
      // powered equipment and keeps French station-access alerts out of this
      // category.
      escalator: ["escalier mécanique"],
      elevator: ["ascenseur", "élévateur"],
    },
    equipmentNonIdentifierWords: ["fermé", "fermée", "fermés", "fermées", "hors", "service"],
    stationSpanConnectors: [{ between: "entre", separator: "et" }],
    shuttleWords: ["navette", "navettes"],
    badgeWording: {
      delay:
        /(?<!\b(?:aucun|sans|pas de) )\bretard(?:s|e|es|ee|ees)?\b|\btemps (?:de parcours|d['’]attente|de deplacement) (?:\w+ )?(?:plus longs?|prolonges?|supplementaires?)\b/u,
      detour:
        /\bdetour(?!s? (?:est |sont )?(?:termine|leve))|\bdevi(?:e|es|ee|ees|ation|ations)\b/u,
      otherChange:
        /\b(?:arrets?|stations?|quais?|terminus)\b[^.]{0,80}\b(?:ferme\w*|deplace\w*|supprime\w*|non desservie?s?)|\b(?:fermeture|deplacement|relocalisation)\b[^.]{0,40}\barrets?\b|\b(?:horaires?|service) (?:special|modifie|reduit|adapte|des fetes|du (?:samedi|dimanche))|\bannul/u,
    },
    stopChangeWording: {
      change:
        /\b(?:arrets?|stations?|quais?)\b[^.]{0,80}\b(?:fermee?s?|deplacee?s?|supprimee?s?|non desservie?s?)\b|\b(?:fermeture|deplacement|relocalisation)\b[^.]{0,40}\barrets?\b|\b(?:detours?|deviee?s?|deviations?)\b/u,
      widerLoss:
        /\b(?:remplac\w*|greves?|arretee?s?|termine\w*|rebrouss\w*|interromp\w*|interruptions?|hors service|indisponibles?|cess\w*|abandonnee?s?)\b|\b(?:aucune?|sans|pas de|pas d['’])(?: ?[\p{L}\p{N}-]+){0,3} (?:autobus|bus|trains?|circuits?|lignes?|services?|trajets?)\b|\b(?:tous les|toutes les|aucun|chaque|plupart des)(?: [\p{L}\p{N}-]+){0,3} (?:arrets?|stations?|autobus|bus|trains?|circuits?|lignes?|trajets?)\b|(?<!\barrets? d['’])\b(?:circuits?|lignes?|parcours|services?|trains?|autobus)(?: (?!(?:arrets?|stations?|quais?)\b)[^\s:,]+){0,4} (?:fermee?s?|supprimee?s?|retiree?s?)\b|\bne (?:circul|roul|fonctionn|passe)\w* (?:pas|plus)\b/u,
      service:
        /\b(?:services?|circuits?|lignes?|parcours|autobus|bus|trains?|rames?|metros?|rem|trams?|tramways?|navettes?|traversiers?|trajets?|voyages?|departs?|circul\w*|roul(?:e|ent|era|eront))\b/u,
      routine: ROUTINE_FR,
    },
    directionalScopePatterns: [
      {
        scope: "both",
        patterns: [
          /\bdans\s+les\s+deux\s+(?:sens|directions)\b/,
          /\b(?:nord|sud)\s*[-/]\s*(?:sud|nord)\b/,
          /\b(?:est|ouest)\s*[-/]\s*(?:ouest|est)\b/,
        ],
      },
      {
        scope: "eastbound",
        patterns: [
          /\ben\s+direction\s+(?:de\s+l['’])?est\b(?![-\u2010-\u2015]\p{L})/u,
          /\bvers\s+l['’]est\b(?![-\u2010-\u2015]\p{L})/u,
        ],
      },
      {
        scope: "westbound",
        patterns: [
          /\ben\s+direction\s+(?:de\s+l['’])?ouest\b(?![-\u2010-\u2015]\p{L})/u,
          /\bvers\s+l['’]ouest\b(?![-\u2010-\u2015]\p{L})/u,
        ],
      },
      {
        scope: "northbound",
        patterns: [
          /\ben\s+direction\s+(?:du\s+)?nord\b(?![-\u2010-\u2015]\p{L})/u,
          /\bvers\s+le\s+nord\b(?![-\u2010-\u2015]\p{L})/u,
        ],
      },
      {
        scope: "southbound",
        patterns: [
          /\ben\s+direction\s+(?:du\s+)?sud\b(?![-\u2010-\u2015]\p{L})/u,
          /\bvers\s+le\s+sud\b(?![-\u2010-\u2015]\p{L})/u,
        ],
      },
    ],
  },
  // Its ratings come from the wording restated in English; a badge reads what the rider is shown.
  es: {
    baselineRules: [],
    equipmentKeywords: {},
    stationSpanConnectors: [],
    badgeWording: {
      delay: /(?<!\b(?:no hay|sin) )\b(?:retras(?:os?|ad[oa]s?)|demoras?)\b/u,
      detour: /\bdesv(?:ios?|iad[oa]s?|ia(?:n|ra|ran)?)\b(?! (?:ha |han )?(?:terminad|finalizad))/u,
      otherChange:
        /\b(?:paradas?|estacion(?:es)?|andenes)\b[^.]{0,80}\b(?:cerrad[oa]s?|se suspenderan?|no (?:sera|seran|estara|estaran) atendidas?)|\bhorario (?:de fin de semana|del? (?:sabado|domingo)|festivo|reducido)|\bcancelad[oa]s?\b/u,
    },
    stopChangeWording: {
      change:
        /\b(?:paradas?|estacion(?:es)?|andenes)\b[^.]{0,80}\b(?:cerrad[oa]s?|reubicad[oa]s?|no (?:sera|seran|estara|estaran) atendidas?)|\bdesv(?:ios?|iad[oa]s?)\b/u,
      widerLoss:
        /\b(?:reemplaz\w*|sustitu\w*|huelgas?|detenid\w*|retirad\w*|termina(?:n|ra|ran)?|suspen\w*|cancel\w*|interr\w*|discontinu\w*|fuera de servicio|(?:no hay|sin) (?:servicio|autobuses|trenes|rutas?|paradas?)|no (?:circul|oper|funcion|corr)\w*)\b|\b(?:todas?|todos?|ningun[ao]?|cada|mayoria)\b[^.]{0,30}\b(?:paradas?|estacion(?:es)?|rutas?|lineas?|autobuses|trenes)\b|\b(?:rutas?|lineas?|servicio)(?: (?!(?:paradas?|estacion(?:es)?)\b)[^\s:,]+){0,4} cerrad[oa]s?\b/u,
      service:
        /\b(?:servicios?|rutas?|lineas?|autobus(?:es)?|bus(?:es)?|camion(?:es)?|tren(?:es)?|metro|tranvias?|lanzaderas?|viajes?|recorridos?|circul\w*|operan|operar\w*|funcion\w*|corren?|correran?)\b/u,
      routine: ROUTINE_ES,
    },
  },
};

/** Language catalog used when a feed does not identify its content language. */
export const DEFAULT_ALERT_LANGUAGE = "en";

export interface ComposedAlertLanguageData {
  readonly baselineRules: readonly AlertInterpretationRule[];
  readonly equipmentKeywords: Readonly<Record<string, readonly string[]>>;
  readonly equipmentNonIdentifierWords: readonly string[];
  readonly stationSpanConnectors: readonly {
    readonly between: string;
    readonly separator: string;
  }[];
  readonly directionalScopePatterns: readonly AlertDirectionalScopePattern[];
  readonly badgeWording: readonly AlertBadgeWording[];
  readonly stopChangeWording: readonly AlertStopChangeWording[];
  readonly stopClosurePatterns: readonly AlertStopClosurePattern[];
  readonly networkLossPatterns: readonly AlertNetworkLossPattern[];
  readonly shuttleWords: readonly string[];
}

/**
 * Composes every registered alert-language catalog. Operator feeds can return
 * fallback or mixed-language text independently of the rider's UI locale, so
 * every configured vocabulary participates in safety classification.
 */
export function composeAlertLanguageData(): ComposedAlertLanguageData {
  const catalogs = [
    ALERT_LANGUAGE_CATALOGS[DEFAULT_ALERT_LANGUAGE],
    ...Object.entries(ALERT_LANGUAGE_CATALOGS)
      .filter(([language]) => language !== DEFAULT_ALERT_LANGUAGE)
      .map(([, catalog]) => catalog),
  ];
  const equipmentKeywords = new Map<string, string[]>();
  const equipmentNonIdentifierWords = new Set<string>();
  for (const catalog of catalogs) {
    for (const [type, words] of Object.entries(catalog.equipmentKeywords)) {
      const entries = equipmentKeywords.get(type) ?? [];
      for (const word of words) if (!entries.includes(word)) entries.push(word);
      equipmentKeywords.set(type, entries);
    }
    for (const word of catalog.equipmentNonIdentifierWords ?? []) {
      equipmentNonIdentifierWords.add(word);
    }
  }
  return {
    baselineRules: catalogs.flatMap((catalog) => catalog.baselineRules),
    equipmentKeywords: Object.fromEntries(equipmentKeywords),
    equipmentNonIdentifierWords: [...equipmentNonIdentifierWords],
    stationSpanConnectors: catalogs.flatMap((catalog) => catalog.stationSpanConnectors),
    directionalScopePatterns: catalogs.flatMap((catalog) => catalog.directionalScopePatterns ?? []),
    badgeWording: catalogs.flatMap((catalog) => catalog.badgeWording ?? []),
    stopChangeWording: catalogs.flatMap((catalog) => catalog.stopChangeWording ?? []),
    stopClosurePatterns: catalogs.flatMap((catalog) => catalog.stopClosurePatterns ?? []),
    networkLossPatterns: catalogs.flatMap((catalog) => catalog.networkLossPatterns ?? []),
    shuttleWords: catalogs.flatMap((catalog) => catalog.shuttleWords ?? []),
  };
}

/** Default composed set retained for callers that consume baseline rules directly. */
export const BASELINE_ALERT_RULES: readonly AlertInterpretationRule[] =
  composeAlertLanguageData().baselineRules;

/** Default composed equipment vocabulary for callers without locale context. */
export const DEFAULT_EQUIPMENT_KEYWORDS = composeAlertLanguageData().equipmentKeywords;

/** Default composed station-span connectors for callers without locale context. */
export const STATION_SPAN_CONNECTORS = composeAlertLanguageData().stationSpanConnectors;
